import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  useNavigate,
  useOutletContext,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { nanoid } from "nanoid";
import LoadError from "@/components/LoadError";
import SingleLettersOff from "@/components/SingleLettersOff";
import MailFolderRail, {
  SYSTEM_FOLDERS,
} from "@/components/mail/MailFolderRail";
import MailDraftList from "@/components/mail/MailDraftList";
import JmapDraftPreviewDialog from "@/components/mail/JmapDraftPreview";
import MailMessageList from "@/components/mail/MailMessageList";
import MailReadingPane from "@/components/mail/MailReadingPane";
import MailSelectionBar from "@/components/mail/MailSelectionBar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  deleteDraft,
  fetchDraftList,
  fetchInboxAssignees,
  fetchMailboxes,
  fetchStats,
  fetchAgentStatus,
  fileWithAi,
  cancelScheduledByMessage,
  type DraftListItem,
  type MailMessage,
  type InboxAssignee,
  type Mailbox,
  type Stats,
} from "@/lib/api";
import type { ComposePrefill } from "@/pages/ComposeModal";
import { useAnnounceResults, useAnnounceSelected } from "@/lib/announce";
import { useSingleLetterShortcuts } from "@/lib/default-layout-settings";
import {
  focusRow,
  focusedRowKey,
  isSingleKey,
  keyTargets,
  mailKeysOff,
  pressesControl,
} from "@/lib/shortcuts";
import { showToast } from "@/lib/toast";
import { type SystemFolder, useMailMessages } from "@/hooks/useMailMessages";
import { useCaseInboxes } from "@/hooks/useCaseCounts";
import { useAgentContext } from "@/agent/AgentContext";

type MobilePane = "folders" | "list" | "reader";
const NO_SIDE_FAILED = { folders: false, assignees: false, ai: false };

/** How long the typing in the search field pauses before the search runs. */
const SEARCH_WAIT_MS = 250;

type FolderChange = (folders: Mailbox[]) => Mailbox[];

interface MailOutletContext {
  onCompose: (prefill?: ComposePrefill, contextKey?: string) => void;
}

function isSystemFolder(value: string | undefined): value is SystemFolder {
  return SYSTEM_FOLDERS.some((folder) => folder.id === value);
}

function mailPath(inbox: string, folder: SystemFolder): string {
  return `/mail/${encodeURIComponent(inbox)}/${folder}`;
}

function mailboxPath(inbox: string, mailboxId: string): string {
  return `/mail/${encodeURIComponent(inbox)}/f/${encodeURIComponent(mailboxId)}`;
}

export default function MailPage() {
  const navigate = useNavigate();
  const outlet = useOutletContext<MailOutletContext | null>();
  const onCompose = outlet?.onCompose ?? (() => {});
  const params = useParams<{
    inbox?: string;
    folder?: string;
    mailboxId?: string;
  }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsFailed, setStatsFailed] = useState(false);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  // The folder changes made here since the open inbox's list was asked for: its
  // answer may be older than they are.
  const folderChanges = useRef<{ inbox?: string; made: FolderChange[] }>({
    made: [],
  });
  // Whether `mailboxes` is an answer: empty may be a failed load.
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  const [assignees, setAssignees] = useState<InboxAssignee[]>([]);
  // Whether a model is configured, for "File with AI"; null until known.
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null);
  // What the page could not load besides the messages, and how often each was
  // asked for again.
  const [sideFailed, setSideFailed] = useState(NO_SIDE_FAILED);
  const [sideAttempts, setSideAttempts] = useState({
    folders: 0,
    assignees: 0,
    ai: 0,
  });
  const markSide = (part: keyof typeof NO_SIDE_FAILED, failed: boolean) =>
    setSideFailed((current) => ({ ...current, [part]: failed }));
  const [drafts, setDrafts] = useState<DraftListItem[]>([]);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftsFailed, setDraftsFailed] = useState(false);
  // Bumped by "Try again".
  const [draftsAttempt, setDraftsAttempt] = useState(0);
  // A mail-client draft shown read-only.
  const [previewDraft, setPreviewDraft] = useState<DraftListItem | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>(
    searchParams.get("m") ? "reader" : "list",
  );
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(new Set());
  const [keyboardRef, setKeyboardRef] = useState<string | null>(
    searchParams.get("m"),
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const singleLetters = useSingleLetterShortcuts();
  const [replyRequestKey, setReplyRequestKey] = useState(0);
  const { publish: publishAgentContext, clear: clearAgentContext } =
    useAgentContext();

  const inbox = params.inbox;
  const folder = params.folder;
  const mailboxId = params.mailboxId;
  const selectedRef = searchParams.get("m");
  const query = searchParams.get("q") ?? "";
  const systemFolder = isSystemFolder(folder) ? folder : undefined;

  useEffect(() => {
    publishAgentContext({
      inbox,
      folder: systemFolder ?? (mailboxId ? `mailbox:${mailboxId}` : undefined),
      selectedMessageRef: selectedRef ?? undefined,
    });
    return clearAgentContext;
  }, [
    clearAgentContext,
    inbox,
    mailboxId,
    publishAgentContext,
    selectedRef,
    systemFolder,
  ]);

  const allowedInboxes = useMemo(
    () => stats?.senderIdentities.map((identity) => identity.email) ?? [],
    [stats],
  );

  const internalDomains = useMemo(
    () =>
      stats?.senderIdentities
        .map((identity) => identity.email.split("@")[1]?.toLowerCase())
        .filter((domain): domain is string => Boolean(domain)) ?? [],
    [stats],
  );

  function loadStats() {
    setStatsFailed(false);
    fetchStats()
      .then(setStats)
      .catch(() => setStatsFailed(true));
  }

  useEffect(loadStats, []);

  useEffect(() => {
    if (!stats) return;
    const firstInbox = allowedInboxes[0];

    if (!inbox) {
      if (firstInbox) {
        navigate(mailPath(firstInbox, "inbox"), { replace: true });
      }
      return;
    }

    if (!allowedInboxes.includes(inbox)) {
      if (firstInbox) {
        navigate(mailPath(firstInbox, "inbox"), { replace: true });
      }
      return;
    }

    if (!mailboxId && !systemFolder) {
      navigate(mailPath(inbox, "inbox"), { replace: true });
    }
  }, [allowedInboxes, inbox, mailboxId, navigate, stats, systemFolder]);

  useEffect(() => {
    if (!inbox || !allowedInboxes.includes(inbox)) return;
    let cancelled = false;
    // The rail must not offer another inbox's folders while this one loads.
    // "Try again" keeps the ones made here since.
    if (folderChanges.current.inbox !== inbox) setMailboxes([]);
    folderChanges.current = { inbox, made: [] };
    setFoldersLoaded(false);
    const show = (rows: Mailbox[]) => {
      setMailboxes(
        folderChanges.current.made.reduce((list, change) => change(list), rows),
      );
    };
    fetchMailboxes(inbox)
      .then((rows) => {
        if (cancelled) return;
        show(rows);
        setFoldersLoaded(true);
        markSide("folders", false);
      })
      .catch(() => {
        if (!cancelled) markSide("folders", true);
      });
    return () => {
      cancelled = true;
    };
  }, [allowedInboxes, inbox, sideAttempts.folders]);

  function changeFolders(change: FolderChange) {
    // A request can end after the person has opened another inbox.
    if (folderChanges.current.inbox !== inbox) return;
    folderChanges.current.made.push(change);
    setMailboxes(change);
  }

  useEffect(() => {
    if (!inbox || !allowedInboxes.includes(inbox)) {
      setAssignees([]);
      return;
    }
    let cancelled = false;
    fetchInboxAssignees(inbox)
      .then((rows) => {
        if (cancelled) return;
        setAssignees(rows);
        markSide("assignees", false);
      })
      .catch(() => {
        if (cancelled) return;
        setAssignees([]);
        markSide("assignees", true);
      });
    return () => {
      cancelled = true;
    };
  }, [allowedInboxes, inbox, sideAttempts.assignees]);

  useEffect(() => {
    if (selectedRef) setMobilePane("reader");
  }, [selectedRef]);

  useEffect(() => {
    if (systemFolder !== "drafts" || !inbox) return;
    let cancelled = false;
    setDraftsLoading(true);
    setDraftsFailed(false);
    fetchDraftList({ inbox, includeMailClient: true })
      .then((result) => {
        if (!cancelled) setDrafts(result.drafts);
      })
      .catch(() => {
        if (cancelled) return;
        setDrafts([]);
        setDraftsFailed(true);
      })
      .finally(() => {
        if (!cancelled) setDraftsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inbox, systemFolder, draftsAttempt]);

  function updateSearch(value: string) {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set("q", value);
        else next.delete("q");
        next.delete("m");
        return next;
      },
      { replace: true },
    );
  }

  function selectMessage(ref: string, reply = false) {
    setKeyboardRef(ref);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set("m", ref);
        if (reply) next.set("reply", "1");
        return next;
      },
      { replace: true },
    );
    setMobilePane("reader");
  }

  function clearSelection() {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("m");
        return next;
      },
      { replace: true },
    );
    setMobilePane("list");
  }

  useEffect(() => {
    setSelectedRefs(new Set());
    setKeyboardRef(null);
  }, [inbox, mailboxId, systemFolder]);

  function openSystemFolder(nextFolder: SystemFolder) {
    if (!inbox) return;
    navigate({
      pathname: mailPath(inbox, nextFolder),
      search: query ? `?q=${encodeURIComponent(query)}` : "",
    });
    setMobilePane("list");
  }

  function openMailbox(nextMailboxId: string) {
    if (!inbox) return;
    navigate({
      pathname: mailboxPath(inbox, nextMailboxId),
      search: query ? `?q=${encodeURIComponent(query)}` : "",
    });
    setMobilePane("list");
  }

  function openDraft(draft: DraftListItem) {
    // A draft written in a mail client: shown read-only.
    if (draft.contextKey.startsWith("jmap:")) {
      setPreviewDraft(draft);
      return;
    }
    if (draft.contextKey.startsWith("reply:")) {
      const emailId =
        draft.replyToEmailId ?? draft.contextKey.slice("reply:".length);
      if (!emailId || !inbox) return;
      navigate({
        pathname: mailPath(inbox, "inbox"),
        search: `?m=${encodeURIComponent(`received:${emailId}`)}&reply=1`,
      });
      setMobilePane("reader");
      return;
    }

    onCompose(undefined, draft.contextKey);
  }

  async function removeDraft(draft: DraftListItem) {
    if (!window.confirm(`Delete draft "${draft.subject || "(no subject)"}"?`)) {
      return;
    }
    try {
      await deleteDraft(draft.contextKey);
      setDrafts((current) => current.filter((item) => item.id !== draft.id));
      setPreviewDraft((current) => (current?.id === draft.id ? null : current));
    } catch (error) {
      showToast({
        kind: "error",
        message: "Couldn’t delete draft",
        description: error instanceof Error ? error.message : undefined,
      });
    }
  }

  const caseInboxes = useCaseInboxes();
  // The search that is asked for: what is typed, once the typing pauses. In
  // another folder it is asked for at once.
  const view = [inbox, mailboxId, systemFolder].join("|");
  const [searched, setSearched] = useState({ view, query });
  if (searched.view !== view) setSearched({ view, query });
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setSearched((current) =>
          current.query === query ? current : { ...current, query },
        ),
      SEARCH_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, [query]);
  const mail = useMailMessages({
    inbox,
    allowedInboxes,
    mailboxId,
    systemFolder,
    query: searched.query,
    selectedRef,
    onClearSelected: clearSelection,
  });

  useEffect(() => {
    fetchAgentStatus()
      .then((status) => {
        setAiConfigured(status.configured);
        markSide("ai", false);
      })
      .catch(() => markSide("ai", true));
  }, [sideAttempts.ai]);

  const sideMissing = [
    sideFailed.folders && "folders",
    sideFailed.assignees && "people to assign",
    sideFailed.ai && "AI setting",
  ].filter(Boolean);

  function retrySide() {
    setSideAttempts((current) => ({
      folders: current.folders + Number(sideFailed.folders),
      assignees: current.assignees + Number(sideFailed.assignees),
      ai: current.ai + Number(sideFailed.ai),
    }));
  }

  // Why "File with AI" cannot run here, or null when it can.
  const aiFileUnavailable =
    aiConfigured === null
      ? "The AI setting is not loaded"
      : !aiConfigured
        ? "No AI model is configured on this server"
        : mailboxes.some((mailbox) => mailbox.aiDescription)
          ? null
          : !foldersLoaded
            ? "The folders are not loaded"
            : "Describe what belongs in a folder first (edit a folder)";

  async function fileMessagesWithAi(refs: string[]) {
    const received = refs.filter((ref) => ref.startsWith("received:"));
    if (received.length === 0) {
      showToast({
        kind: "warning",
        message: "Only received mail can be filed",
      });
      return;
    }
    try {
      const { queued, skipped } = await fileWithAi(received.slice(0, 50));
      const notes = [
        "Folders appear in a few seconds.",
        received.length > 50 ? "Only the first 50 were sent." : null,
        skipped > 0
          ? `${skipped} in Junk or Trash ${skipped === 1 ? "was" : "were"} skipped.`
          : null,
      ].filter(Boolean);
      showToast({
        kind: "success",
        message: `Filing ${queued} ${queued === 1 ? "message" : "messages"} with AI`,
        description: notes.join(" "),
      });
    } catch (error) {
      showToast({
        kind: "error",
        message: "Couldn’t file with AI",
        description: error instanceof Error ? error.message : undefined,
      });
    }
  }

  const selectedMessages = mail.messages.filter((message) =>
    selectedRefs.has(message.ref),
  );
  useAnnounceSelected(selectedMessages.length);
  useAnnounceResults(
    query.trim(),
    mail.loading || mail.loadFailed || searched.query !== query,
    mail.messages.length,
    !!mail.nextCursor,
  );
  const allSelected =
    mail.messages.length > 0 &&
    mail.messages.every((message) => selectedRefs.has(message.ref));
  const canArchiveSpam =
    selectedMessages.length > 0 &&
    selectedMessages.every((message) => message.direction === "inbound");
  const markSeen =
    selectedMessages.length > 0 &&
    !selectedMessages.every((message) => message.state.seen);
  const star =
    selectedMessages.length > 0 &&
    !selectedMessages.every((message) => message.state.starredAt !== null);
  const archive =
    selectedMessages.length > 0 &&
    !selectedMessages.every((message) => message.state.archivedAt !== null);
  const spam =
    selectedMessages.length > 0 &&
    !selectedMessages.every((message) => message.state.spamAt !== null);
  const trash =
    selectedMessages.length > 0 &&
    !selectedMessages.every((message) => message.state.trashedAt !== null);

  function toggleSelected(ref: string) {
    setKeyboardRef(ref);
    setSelectedRefs((current) => {
      const next = new Set(current);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  }

  function toggleSelectAll() {
    setSelectedRefs((current) => {
      const next = new Set(current);
      if (allSelected) {
        for (const message of mail.messages) next.delete(message.ref);
      } else {
        for (const message of mail.messages) next.add(message.ref);
      }
      return next;
    });
  }

  async function runBulk(action: () => Promise<boolean>) {
    if (await action()) setSelectedRefs(new Set());
  }

  /**
   * Trashing never cancels a scheduled send by itself (RFC 8621 keeps the two
   * apart). Before trashing, offer to cancel any still-scheduled message:
   * cancel first, then trash only what was canceled. Returns the messages to
   * trash, or null when the user backed out.
   */
  async function prepareTrash(
    messages: MailMessage[],
  ): Promise<MailMessage[] | null> {
    const scheduled = messages.filter(
      (message) =>
        message.ref.startsWith("sent:") &&
        message.delivery?.status === "scheduled",
    );
    if (scheduled.length === 0) return messages;
    const question =
      scheduled.length === 1 && messages.length === 1
        ? "This message is scheduled to be sent. Cancel the scheduled send and move it to Trash?"
        : `${scheduled.length} of these messages are scheduled to be sent. Cancel their scheduled sends and move them to Trash?`;
    if (!window.confirm(question)) return null;
    const kept = new Set<string>();
    for (const message of scheduled) {
      let outcome: Awaited<ReturnType<typeof cancelScheduledByMessage>>;
      try {
        outcome = await cancelScheduledByMessage(
          message.ref.slice("sent:".length),
        );
      } catch {
        outcome = "cannotUnsend";
      }
      if (outcome === "canceled") continue;
      kept.add(message.ref);
      const subject = message.subject || "(no subject)";
      showToast({
        kind: "error",
        message:
          outcome === "notYours"
            ? `Only its sender can cancel “${subject}”, so it wasn’t moved to Trash.`
            : `“${subject}” has already started sending, so it wasn’t canceled or moved to Trash.`,
      });
    }
    return messages.filter((message) => !kept.has(message.ref));
  }

  async function trashWithPrompt(message: MailMessage) {
    // Restoring from Trash needs no prompt.
    if (message.state.trashedAt !== null) {
      await mail.toggleTrash(message);
      return;
    }
    const toTrash = await prepareTrash([message]);
    if (toTrash && toTrash.length > 0) await mail.toggleTrash(message);
  }

  useEffect(() => {
    if (
      searchParams.get("reply") !== "1" ||
      !mail.selectedMessage ||
      mail.selectedMessage.direction !== "inbound"
    ) {
      return;
    }

    setReplyRequestKey((current) => current + 1);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("reply");
        return next;
      },
      { replace: true },
    );
  }, [mail.selectedMessage, searchParams, setSearchParams]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (mailKeysOff(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.shiftKey && event.key !== "?" && event.key !== "#") return;
      if (isSingleKey(event) && !singleLetters.current) return;
      if (pressesControl(event)) return;

      const { one: targetMessage } = keyTargets(
        mail.messages,
        (message) => message.ref,
        mail.selectedMessage,
      );

      // Where j and k go on from. Never what a key acts on.
      const currentRef = focusedRowKey() ?? keyboardRef ?? selectedRef;
      const currentIndex = currentRef
        ? mail.messages.findIndex((message) => message.ref === currentRef)
        : -1;

      if (event.key === "j" || event.key === "k") {
        if (mail.messages.length === 0) return;
        event.preventDefault();
        const nextIndex =
          event.key === "j"
            ? Math.min(
                currentIndex < 0 ? 0 : currentIndex + 1,
                mail.messages.length - 1,
              )
            : Math.max(
                currentIndex < 0 ? mail.messages.length - 1 : currentIndex - 1,
                0,
              );
        const nextRef = mail.messages[nextIndex]!.ref;
        // On a phone the list may be hidden until now.
        flushSync(() => {
          setKeyboardRef(nextRef);
          setMobilePane("list");
        });
        focusRow(nextRef);
        return;
      }

      if (event.key === "Enter" || event.key === "o") {
        if (!targetMessage) return;
        event.preventDefault();
        selectMessage(targetMessage.ref);
        return;
      }
      if (event.key === "u") {
        if (!selectedRef) return;
        event.preventDefault();
        clearSelection();
        return;
      }
      if (event.key === "x") {
        if (!targetMessage) return;
        event.preventDefault();
        toggleSelected(targetMessage.ref);
        return;
      }
      if (event.key === "e") {
        if (!targetMessage || targetMessage.direction !== "inbound") return;
        event.preventDefault();
        void mail.toggleArchive(targetMessage);
        return;
      }
      if (event.key === "s") {
        if (!targetMessage) return;
        event.preventDefault();
        void mail.toggleStar(targetMessage);
        return;
      }
      if (event.key === "#") {
        if (!targetMessage) return;
        event.preventDefault();
        void trashWithPrompt(targetMessage);
        return;
      }
      if (event.key === "r") {
        if (!targetMessage || targetMessage.direction !== "inbound") return;
        event.preventDefault();
        selectMessage(targetMessage.ref, true);
        return;
      }
      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    keyboardRef,
    mail.messages,
    mail.selectedMessage,
    selectedRef,
    singleLetters,
  ]);

  // A link or the browser's Back can drop the message without clearSelection().
  // The list is also where a failed load says so.
  const pane =
    mobilePane === "reader" &&
    (!selectedRef || systemFolder === "drafts" || mail.loadFailed)
      ? "list"
      : mobilePane;
  const currentMailbox = mailboxId
    ? (mailboxes.find((mailbox) => mailbox.id === mailboxId) ?? null)
    : null;
  const currentFolderLabel =
    currentMailbox?.name ??
    SYSTEM_FOLDERS.find((entry) => entry.id === systemFolder)?.label ??
    "Mail";

  if (statsFailed) {
    return (
      <LoadError
        message="Your inboxes could not be loaded."
        onRetry={loadStats}
        className="flex-1"
      />
    );
  }

  if (stats && allowedInboxes.length === 0) {
    return (
      <div className="mx-auto flex w-full max-w-[1600px] flex-1 items-center justify-center px-4 py-16 md:px-6">
        <div className="rounded-[8px] bg-card p-10 text-center ring-1 ring-border">
          <h2 className="text-base font-semibold text-text-primary">
            No inboxes assigned yet
          </h2>
          <p className="mt-2 text-sm text-text-secondary">
            Ask an admin to grant you access to an inbox.
          </p>
        </div>
      </div>
    );
  }

  if (!inbox || !stats) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
        Loading mail…
      </div>
    );
  }

  return (
    <>
      {sideMissing.length > 0 && (
        <LoadError
          message={`Could not be loaded: ${sideMissing.join(", ")}.`}
          onRetry={retrySide}
          inline
          className="mx-auto w-full max-w-[1600px]"
        />
      )}
      <div
        data-reading={pane === "reader" ? "" : undefined}
        className="mx-auto flex min-h-0 w-full max-w-[1600px] flex-1 px-0 pb-3 pt-2 sm:px-4 md:px-6"
      >
        <div className="flex min-h-[420px] flex-1 overflow-hidden bg-card sm:rounded-[8px] sm:ring-1 sm:ring-border">
          <MailFolderRail
            visible={pane === "folders"}
            inbox={inbox}
            senderIdentities={stats.senderIdentities}
            mailboxes={mailboxes}
            mailboxesLoaded={foldersLoaded}
            mailboxId={mailboxId}
            systemFolder={systemFolder}
            onInboxChange={(nextInbox) => {
              navigate(mailPath(nextInbox, "inbox"));
              setMobilePane("list");
            }}
            onNewMessage={() => onCompose({ from: inbox }, `draft:${nanoid()}`)}
            onOpenSystemFolder={openSystemFolder}
            onOpenMailbox={openMailbox}
            onMailboxCreated={(mailbox) =>
              changeFolders((current) => [
                ...current.filter((item) => item.id !== mailbox.id),
                mailbox,
              ])
            }
            onMailboxUpdated={(mailbox) =>
              changeFolders((current) =>
                current.map((item) =>
                  item.id === mailbox.id ? mailbox : item,
                ),
              )
            }
            onMailboxDeleted={(deletedId) => {
              const removed = new Set([deletedId]);
              let changed = true;
              while (changed) {
                changed = false;
                for (const mailbox of mailboxes) {
                  if (
                    mailbox.parentId &&
                    removed.has(mailbox.parentId) &&
                    !removed.has(mailbox.id)
                  ) {
                    removed.add(mailbox.id);
                    changed = true;
                  }
                }
              }
              changeFolders((current) =>
                current.filter((mailbox) => !removed.has(mailbox.id)),
              );
              if (mailboxId && removed.has(mailboxId)) {
                navigate(mailPath(inbox, "inbox"));
                setMobilePane("list");
              }
            }}
          />

          {systemFolder === "drafts" ? (
            <>
              <MailDraftList
                visible={pane === "list"}
                drafts={drafts}
                loading={draftsLoading}
                loadFailed={draftsFailed}
                onRetry={() => setDraftsAttempt((n) => n + 1)}
                onBackToFolders={() => setMobilePane("folders")}
                onOpenDraft={openDraft}
                onDeleteDraft={(draft) => void removeDraft(draft)}
              />
              <JmapDraftPreviewDialog
                contextKey={previewDraft?.contextKey ?? null}
                subject={previewDraft?.subject}
                onMissing={() => {
                  // Sent, deleted or trashed in the mail client: off the list.
                  const gone = previewDraft;
                  if (gone) {
                    setDrafts((current) =>
                      current.filter((item) => item.id !== gone.id),
                    );
                  }
                }}
                onClose={() => setPreviewDraft(null)}
                onDelete={() => {
                  if (previewDraft) void removeDraft(previewDraft);
                }}
              />
            </>
          ) : (
            <MailMessageList
              visible={pane === "list"}
              currentFolderLabel={currentFolderLabel}
              systemFolder={systemFolder}
              query={query}
              showCampaignSends={mail.showCampaignSends}
              onShowCampaignSendsChange={mail.setShowCampaignSends}
              showNewMessages={mail.showNewMessages}
              listScrollRef={mail.listScrollRef}
              loading={mail.loading || searched.query !== query}
              loadFailed={mail.loadFailed}
              onRetry={() => void mail.loadMessages(null, false)}
              loadingMore={mail.loadingMore}
              messages={mail.messages}
              assignees={assignees}
              folders={mailboxes}
              nextCursor={mail.nextCursor}
              selectedRef={selectedRef}
              activeRef={keyboardRef}
              actionBusyRef={mail.actionBusyRef}
              selectedRefs={selectedRefs}
              selectionBar={
                <MailSelectionBar
                  count={selectedMessages.length}
                  busy={mail.bulkBusy}
                  canArchiveSpam={canArchiveSpam}
                  markSeen={markSeen}
                  star={star}
                  archive={archive}
                  spam={spam}
                  trash={trash}
                  mailboxes={mailboxes}
                  assignees={assignees}
                  onSeen={() =>
                    void runBulk(() =>
                      mail.bulkSetSeen(selectedMessages, markSeen),
                    )
                  }
                  onStar={() =>
                    void runBulk(() =>
                      mail.bulkSetStarred(selectedMessages, star),
                    )
                  }
                  onArchive={() =>
                    void runBulk(() =>
                      mail.bulkSetArchived(selectedMessages, archive),
                    )
                  }
                  onSpam={() =>
                    void runBulk(() => mail.bulkSetSpam(selectedMessages, spam))
                  }
                  onTrash={() =>
                    void runBulk(async () => {
                      const targets = trash
                        ? await prepareTrash(selectedMessages)
                        : selectedMessages;
                      if (!targets || targets.length === 0) return false;
                      return mail.bulkSetTrashed(targets, trash);
                    })
                  }
                  caseOwned={selectedMessages.some((message) =>
                    caseInboxes.has(message.inbox.toLowerCase()),
                  )}
                  onSnooze={(until) =>
                    void runBulk(() => mail.bulkSnooze(selectedMessages, until))
                  }
                  onMove={(targetId) =>
                    void runBulk(() =>
                      mail.bulkMoveToMailbox(selectedMessages, targetId),
                    )
                  }
                  onAssign={(userId) =>
                    void runBulk(() =>
                      mail.bulkAssign(selectedMessages, userId),
                    )
                  }
                  onClear={() => setSelectedRefs(new Set())}
                  aiFile={{
                    unavailable: aiFileUnavailable,
                    onFile: () =>
                      void fileMessagesWithAi(
                        selectedMessages.map((message) => message.ref),
                      ),
                  }}
                />
              }
              onBackToFolders={() => setMobilePane("folders")}
              onSearch={updateSearch}
              onReachedTop={() => mail.setShowNewMessages(false)}
              onRefreshNewMessages={() => {
                mail.listScrollRef.current?.scrollTo({ top: 0 });
                void mail.loadMessages(null, false);
              }}
              onSelectMessage={selectMessage}
              onToggleSelected={toggleSelected}
              onToggleSelectAll={toggleSelectAll}
              onToggleStar={(message) => void mail.toggleStar(message)}
              onLoadMore={(cursor) => void mail.loadMessages(cursor, true)}
            />
          )}

          {systemFolder !== "drafts" && (
            <MailReadingPane
              visible={pane === "reader"}
              selectedRef={selectedRef}
              selectedMessage={mail.selectedMessage}
              actionBusyRef={mail.actionBusyRef}
              replyRequestKey={replyRequestKey}
              mailboxes={mailboxes}
              assignees={assignees}
              mailboxId={mailboxId}
              currentMailboxName={currentMailbox?.name}
              senderIdentities={stats.senderIdentities}
              internalDomains={internalDomains}
              onBack={clearSelection}
              onToggleStar={(message) => void mail.toggleStar(message)}
              onToggleArchive={(message) => void mail.toggleArchive(message)}
              onToggleSpam={(message) => void mail.toggleSpam(message)}
              onToggleTrash={(message) => void trashWithPrompt(message)}
              onSnooze={(message, until) =>
                void mail.snoozeMessage(message, until)
              }
              onAssign={(message, userId) =>
                void mail.assignMessage(message, userId)
              }
              onMoveToMailbox={(message, targetId) =>
                void mail.moveToMailbox(message, targetId)
              }
              onRemoveFromCurrentMailbox={(message) =>
                void mail.removeFromCurrentMailbox(message)
              }
              onOpenCustomer={(message) => {
                if (!message.personId) return;
                navigate(
                  `/inbox/${encodeURIComponent(message.inbox)}/${encodeURIComponent(message.personId)}`,
                );
              }}
              onRefresh={() => void mail.loadMessages(null, false)}
              aiFile={{
                unavailable: aiFileUnavailable,
                onFile: (message) => void fileMessagesWithAi([message.ref]),
              }}
            />
          )}
        </div>
      </div>

      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent data-testid="mail-shortcuts-dialog" className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Mail keyboard shortcuts</DialogTitle>
            <DialogDescription>
              Shortcuts work while focus is outside form fields and editors.
            </DialogDescription>
          </DialogHeader>
          <SingleLettersOff onNavigate={() => setShortcutsOpen(false)} />
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            {[
              ["j / k", "Next / previous message"],
              ["Enter or o", "Open message"],
              ["u", "Back to list"],
              ["x", "Toggle selection"],
              ["e", "Archive"],
              ["s", "Star"],
              ["#", "Trash"],
              ["r", "Reply"],
              ["?", "Show shortcuts"],
            ].map(([keys, label]) => (
              <div key={keys} className="contents">
                <dt className="font-mono text-xs font-semibold text-text-primary">
                  {keys}
                </dt>
                <dd className="text-text-secondary">{label}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </>
  );
}
