import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock3,
  LifeBuoy,
  Reply,
  RotateCcw,
  UserRoundCheck,
} from "lucide-react";
import ReplyComposer from "@/components/ReplyComposer";
import SnoozeMenu, {
  snoozeInHours,
  toLocalDateTimeInput,
} from "@/components/mail/SnoozeMenu";
import { refreshMailCounts } from "@/components/shell/useMailCounts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ApiError,
  fetchCase,
  setMessageState,
  startCase,
  updateCase,
  type CaseDetail as CaseDetailData,
  type InboxAssignee,
  type MailMessage,
  type Stats,
} from "@/lib/api";
import { showToast } from "@/lib/toast";
import { refreshCaseLabels } from "@/hooks/useCaseOfMessage";
import { STATUS_LABEL, STATUS_TONE, dateTime, ownerLabel } from "./case-text";
import { buildTimeline } from "./case-timeline";
import CaseHistoryLine from "./CaseHistoryLine";
import CaseMessageCard from "./CaseMessageCard";

/** How many of the newest messages start open; the older ones are one line. */
const OPEN_AT_FIRST = 3;

const ACTION =
  "inline-flex items-center gap-1 rounded-[6px] px-2 py-1.5 text-xs text-text-secondary hover:bg-bg-muted hover:text-text-primary disabled:opacity-50";

interface CaseDetailProps {
  visible: boolean;
  caseId: string | null;
  /** Goes up when mail came in or the window got focus: the case is read again. */
  refreshKey: number;
  /** The inboxes with cases this user reads, joined by commas. */
  readableInboxes: string;
  /** Who a case of each inbox can be given to. */
  assignees: ReadonlyMap<string, InboxAssignee[]>;
  senderIdentities: Stats["senderIdentities"];
  internalDomains: string[];
  onBack: () => void;
  onOpenCase: (id: string) => void;
  /** Something was changed here: the list and the counts are out of date. */
  onChanged: () => void;
}

/** The right pane of the Cases page: one case, and what is done to it. */
export default function CaseDetail({
  visible,
  caseId,
  refreshKey,
  readableInboxes,
  assignees,
  senderIdentities,
  internalDomains,
  onBack,
  onOpenCase,
  onChanged,
}: CaseDetailProps) {
  const [detail, setDetail] = useState<CaseDetailData | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The message being answered and the revision the case had then. Kept as
  // they were when Reply was pressed: mail that comes in meanwhile must not
  // swap the composer, and the reply must say what its writer had seen.
  const [replying, setReplying] = useState<{
    message: MailMessage;
    revision: number;
  } | null>(null);
  const [customSnooze, setCustomSnooze] = useState<string | null>(null);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  // The case on screen now. An action that ends after another case was
  // opened must not read its own case back over it.
  const shown = useRef(caseId);
  shown.current = caseId;
  // Gone with the page: nothing that ends later may navigate.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // As the page has it now: an action that ends after the view changed
  // opens the new case in the view on screen then.
  const openCaseNow = useRef(onOpenCase);
  openCaseNow.current = onOpenCase;
  const changedNow = useRef(onChanged);
  changedNow.current = onChanged;
  // The read asked for last: an older answer that comes late is dropped.
  const asked = useRef(0);
  // A first read of the case is on its way: the read that replaces it
  // takes over its spinner and its error.
  const firstPending = useRef(false);
  const seenAsked = useRef(new Set<string>());

  const load = useCallback(
    async (fresh: boolean) => {
      if (!caseId || shown.current !== caseId) return;
      const mine = ++asked.current;
      if (fresh) {
        firstPending.current = true;
        setLoading(true);
        setDetail(null);
        setProblem(null);
      }
      const first = firstPending.current;
      try {
        const read = await fetchCase(caseId);
        if (asked.current !== mine) return;
        setDetail(read);
        setProblem(null);
      } catch (error) {
        if (asked.current !== mine) return;
        if (error instanceof ApiError && error.status === 404) {
          setDetail(null);
          setProblem("This case is not here any more.");
        } else if (first) {
          setProblem(
            error instanceof Error ? error.message : "Couldn’t load the case",
          );
        }
        // A refresh that fails keeps what is shown.
      } finally {
        if (asked.current === mine) {
          firstPending.current = false;
          setLoading(false);
        }
      }
    },
    [caseId],
  );

  useEffect(() => {
    setReplying(null);
    setCustomSnooze(null);
    setToggled(new Set());
    if (caseId) void load(true);
    else {
      asked.current += 1;
      firstPending.current = false;
      setLoading(false);
      setDetail(null);
      setProblem(null);
    }
  }, [caseId, load]);

  const firstRefresh = useRef(true);
  useEffect(() => {
    if (firstRefresh.current) {
      firstRefresh.current = false;
      return;
    }
    void load(false);
    // Only the page's signal reads the case again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // Reading a case reads its mail: what is shown is marked seen, once, and
  // only while the page is in front of someone.
  useEffect(() => {
    if (!detail || document.visibilityState !== "visible") return;
    const unseen = detail.messages
      .filter(
        (message) =>
          message.direction === "inbound" &&
          !message.state.seen &&
          !seenAsked.current.has(message.ref),
      )
      .map((message) => message.ref);
    if (unseen.length === 0) return;
    for (const ref of unseen) seenAsked.current.add(ref);
    setMessageState({ refs: unseen, seen: true })
      .then(refreshMailCounts)
      .catch(() => {
        // The mail stays unread, which is true.
      });
  }, [detail]);

  const people = useMemo(
    () => (detail ? (assignees.get(detail.case.inbox) ?? []) : []),
    [assignees, detail],
  );
  const timeline = useMemo(
    () => (detail ? buildTimeline(detail, people) : []),
    [detail, people],
  );
  // The same array for as long as the inbox is the same: the composer
  // prepares its recipients again whenever this one changes.
  const caseInbox = detail?.case.inbox ?? null;
  const replyFrom = useMemo(() => (caseInbox ? [caseInbox] : []), [caseInbox]);

  if (!caseId) {
    return (
      <section
        className={`${visible ? "flex" : "hidden"} min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-card px-8 text-center md:flex`}
      >
        <LifeBuoy className="h-7 w-7 text-text-tertiary" />
        <p className="max-w-xs text-sm text-text-tertiary">
          Select a case to read it and answer.
        </p>
      </section>
    );
  }

  // A case of an inbox this user does not read any more is not shown, even
  // while the read that would say so is on its way or has failed.
  const unreadable =
    detail !== null &&
    readableInboxes !== "" &&
    !readableInboxes.split(",").includes(detail.case.inbox);
  const item = unreadable ? null : (detail?.case ?? null);
  const received = detail
    ? detail.messages.filter((message) => message.direction === "inbound")
    : [];
  const newestReceived: MailMessage | null =
    received[received.length - 1] ?? null;
  const openByDefault = new Set(
    (detail?.messages ?? [])
      .slice(-OPEN_AT_FIRST)
      .map((message) => message.ref),
  );
  const isOpen = (ref: string) => openByDefault.has(ref) !== toggled.has(ref);

  async function change(
    patch: Parameters<typeof updateCase>[1],
    failure: string,
  ) {
    if (!item) return;
    setBusy(true);
    try {
      await updateCase(item.id, patch);
    } catch (error) {
      if (error instanceof ApiError && error.code === "CASE_CHANGED") {
        showToast({
          kind: "warning",
          message: "The case changed while you were reading it",
          description: "It is up to date now. Check it, then try again.",
        });
      } else {
        showToast({
          kind: "error",
          message: failure,
          description: error instanceof Error ? error.message : undefined,
        });
      }
    } finally {
      await load(false);
      setBusy(false);
      refreshCaseLabels();
      changedNow.current();
    }
  }

  async function separate(message: MailMessage) {
    if (
      !window.confirm(
        "Move this message to a new case?\n\nThe new case is Open and has no owner. Answers to this message will follow it. Two cases cannot be put back together.",
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const from = shown.current;
      const started = await startCase([message.ref], true);
      refreshCaseLabels();
      changedNow.current();
      // Not if another case was opened meanwhile: that one stays.
      if (mounted.current && shown.current === from) {
        openCaseNow.current(started.case.id);
      }
    } catch (error) {
      showToast({
        kind: "error",
        message: "Couldn’t start a separate case",
        description: error instanceof Error ? error.message : undefined,
      });
      await load(false);
    } finally {
      setBusy(false);
    }
  }

  function submitCustomSnooze() {
    const date = customSnooze ? new Date(customSnooze) : null;
    if (!date || Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
      showToast({ kind: "warning", message: "Choose a future snooze time" });
      return;
    }
    setCustomSnooze(null);
    void change(
      { snoozedUntil: Math.floor(date.getTime() / 1000) },
      "Couldn’t snooze the case",
    );
  }

  return (
    <>
      <section
        data-testid="case-detail"
        data-case-id={item?.id}
        className={`${visible ? "flex" : "hidden"} min-w-0 flex-1 flex-col bg-card md:flex`}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-xs text-text-secondary hover:bg-bg-muted md:hidden"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </button>
          {item && (
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
              {newestReceived?.from && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setReplying({
                      message: newestReceived,
                      revision: item.revision,
                    })
                  }
                  data-testid="case-reply"
                  className={ACTION}
                >
                  <Reply className="h-3.5 w-3.5" />
                  Reply
                </button>
              )}
              {item.status !== "done" && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="case-resolve"
                  onClick={() =>
                    void change(
                      { status: "done", revision: item.revision },
                      "Couldn’t resolve the case",
                    )
                  }
                  className={ACTION}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Resolve
                </button>
              )}
              {item.status !== "open" && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="case-reopen"
                  onClick={() =>
                    void change(
                      { status: "open", revision: item.revision },
                      "Couldn’t reopen the case",
                    )
                  }
                  className={ACTION}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {item.status === "done" ? "Reopen" : "Set to Open"}
                </button>
              )}

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="case-owner-menu"
                    aria-label={`Owner: ${ownerLabel(item.assignedUserId, people) ?? "nobody"}. Change the owner`}
                    className={ACTION}
                  >
                    <UserRoundCheck className="h-3.5 w-3.5" />
                    {ownerLabel(item.assignedUserId, people) ?? "Assign"}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    data-testid="case-owner-option"
                    data-user-id=""
                    aria-current={item.assignedUserId === null || undefined}
                    disabled={item.assignedUserId === null}
                    onSelect={() =>
                      void change(
                        { assignedUserId: null },
                        "Couldn’t change the owner",
                      )
                    }
                  >
                    Nobody
                  </DropdownMenuItem>
                  {people.length > 0 && <DropdownMenuSeparator />}
                  {people.map((user) => (
                    <DropdownMenuItem
                      key={user.id}
                      data-testid="case-owner-option"
                      data-user-id={user.id}
                      aria-current={
                        user.id === item.assignedUserId || undefined
                      }
                      onSelect={() =>
                        void change(
                          { assignedUserId: user.id },
                          "Couldn’t change the owner",
                        )
                      }
                    >
                      {user.id === item.assignedUserId ? (
                        <Check className="h-4 w-4" />
                      ) : (
                        <span className="w-4" />
                      )}
                      {user.name || user.email}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>

              {item.status !== "done" &&
                (item.snoozedUntil ? (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="case-wake"
                    onClick={() =>
                      void change(
                        { snoozedUntil: null },
                        "Couldn’t wake the case",
                      )
                    }
                    className={ACTION}
                  >
                    <Clock3 className="h-3.5 w-3.5" />
                    Wake
                  </button>
                ) : (
                  <SnoozeMenu
                    disabled={busy}
                    onSnooze={(until) =>
                      void change(
                        { snoozedUntil: until },
                        "Couldn’t snooze the case",
                      )
                    }
                    onCustom={() =>
                      setCustomSnooze(toLocalDateTimeInput(snoozeInHours(3)))
                    }
                  />
                ))}
            </div>
          )}
        </div>

        {loading ? (
          <p className="p-6 text-sm text-text-tertiary">Loading the case…</p>
        ) : problem || !detail || !item ? (
          <div className="flex flex-1 items-center justify-center px-8 text-center">
            <p role="alert" className="max-w-xs text-sm text-text-tertiary">
              {problem ??
                (unreadable
                  ? "This case is not here any more."
                  : "Couldn’t load the case")}
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {customSnooze !== null && (
              <div className="flex flex-wrap items-end gap-2 border-b border-border bg-bg-subtle px-5 py-3">
                <label className="text-xs text-text-secondary">
                  Snooze until
                  <input
                    type="datetime-local"
                    value={customSnooze}
                    onChange={(event) => setCustomSnooze(event.target.value)}
                    className="mt-1 block rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:border-text-tertiary"
                  />
                </label>
                <button
                  type="button"
                  onClick={submitCustomSnooze}
                  className="rounded-[6px] bg-text-primary px-3 py-1.5 text-xs font-medium text-background"
                >
                  Snooze
                </button>
                <button
                  type="button"
                  onClick={() => setCustomSnooze(null)}
                  className="rounded-[6px] px-2 py-1.5 text-xs text-text-secondary hover:bg-bg-muted"
                >
                  Cancel
                </button>
              </div>
            )}

            <div className="p-5 md:p-7">
              <header className="border-b border-border pb-5">
                <h2 className="text-lg font-semibold text-text-primary">
                  {item.subject || "(no subject)"}
                </h2>
                <p className="mt-1 text-xs text-text-secondary">
                  {item.customer ? (
                    <Link
                      to={`/inbox/${encodeURIComponent(item.inbox)}/${encodeURIComponent(item.customer.personId)}`}
                      className="font-medium text-text-primary hover:underline"
                      title="Open this customer's timeline"
                    >
                      {item.customer.name || item.customer.email}
                    </Link>
                  ) : (
                    "Unknown customer"
                  )}
                  <span className="text-text-tertiary"> · {item.inbox}</span>
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-1">
                  <span
                    data-testid="case-status"
                    data-status={item.status}
                    className={`pt-chip ${STATUS_TONE[item.status]}`}
                  >
                    {STATUS_LABEL[item.status]}
                  </span>
                  <span data-testid="case-owner" className="pt-chip">
                    {ownerLabel(item.assignedUserId, people) ?? "Unassigned"}
                  </span>
                  {item.snoozedUntil && (
                    <span className="pt-chip">
                      <Clock3 aria-hidden="true" />
                      Snoozed until {dateTime(item.snoozedUntil)}
                    </span>
                  )}
                </div>
              </header>

              <div className="space-y-2 py-5">
                {timeline.map((entry) =>
                  entry.kind === "line" ? (
                    <CaseHistoryLine
                      key={entry.line.key}
                      line={entry.line}
                      onOpenCase={onOpenCase}
                    />
                  ) : (
                    <CaseMessageCard
                      key={entry.message.ref}
                      message={entry.message}
                      lines={entry.lines}
                      open={isOpen(entry.message.ref)}
                      onToggle={() =>
                        setToggled((current) => {
                          const next = new Set(current);
                          if (next.has(entry.message.ref)) {
                            next.delete(entry.message.ref);
                          } else next.add(entry.message.ref);
                          return next;
                        })
                      }
                      busy={busy}
                      onOpenCase={onOpenCase}
                      onSeparate={
                        // One received message must stay in the case.
                        entry.message.direction === "inbound" &&
                        received.length > 1
                          ? () => void separate(entry.message)
                          : undefined
                      }
                    />
                  ),
                )}
              </div>

              {detail.otherCases.length > 0 && (
                <aside className="border-t border-border pt-5">
                  <h3 className="text-[10px] font-semibold uppercase tracking-wide text-text-tertiary">
                    Other cases of this customer
                  </h3>
                  <ul className="mt-2 space-y-1">
                    {detail.otherCases.map((other) => (
                      <li key={other.id}>
                        <button
                          type="button"
                          data-testid="case-other"
                          onClick={() => onOpenCase(other.id)}
                          className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-sm hover:bg-bg-muted"
                        >
                          <span
                            className={`pt-chip ${STATUS_TONE[other.status]}`}
                          >
                            {STATUS_LABEL[other.status]}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-text-primary">
                            {other.subject || "(no subject)"}
                          </span>
                          <span className="shrink-0 text-xs text-text-tertiary">
                            {other.inbox}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </aside>
              )}
            </div>
          </div>
        )}
      </section>

      {replying && item && replying.message.from && (
        <ReplyComposer
          key={replying.message.ref}
          emailId={replying.message.ref.slice("received:".length)}
          personName={replying.message.from.name ?? null}
          personEmail={replying.message.from.email}
          // A reply joins the case only from the case's own inbox.
          recipients={replyFrom}
          senderIdentities={senderIdentities}
          internalDomains={internalDomains}
          caseReply={{ revision: replying.revision }}
          onClose={() => setReplying(null)}
          onSent={() => {
            setReplying(null);
            void load(false);
            refreshCaseLabels();
            onChanged();
          }}
        />
      )}
    </>
  );
}
