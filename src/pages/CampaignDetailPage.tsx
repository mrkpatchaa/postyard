import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AlertTriangle, ChevronLeft } from "lucide-react";
import {
  ApiError,
  cancelCampaign,
  deleteCampaign,
  fetchCampaign,
  fetchCampaignLinks,
  fetchCampaignPreview,
  fetchCampaignTimeseries,
  fetchList,
  retryCampaign,
  scheduleCampaign,
  sendCampaign,
  testSendCampaign,
  updateCampaign,
  type Campaign,
  type CampaignDetail,
  type CampaignLinkStat,
  type CampaignTimeseriesPoint,
} from "@/lib/api";
import { useSession } from "@/lib/auth-client";
import { serverErrorMessage } from "@/lib/error-message";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { PageContainer } from "@/components/PageHeader";
import BlockEditor from "@/components/blocks/BlockEditor";
import HtmlCodeEditor from "@/components/HtmlCodeEditor";
import type { BlockDocument } from "@worker/lib/blocks/schema";
import {
  CampaignLinksTable,
  CampaignStatsGrid,
  CampaignTimeseriesChart,
} from "@/components/CampaignStatsCard";
import { STATUS_STYLE, statusLabel } from "./CampaignsPage";
import { Button } from "@/components/ui/button";

/**
 * Statuses that mean "this needs a human to look at it".
 *
 * Each gets a banner rather than only a status chip: an overdue or stalled
 * campaign is a send that did not happen, and the only thing worse than one is
 * one nobody noticed.
 */
const BANNERS: Partial<Record<CampaignDetail["status"], string>> = {
  overdue:
    "This campaign was scheduled more than 24 hours ago and did not fire. It was held rather than sent, so nothing went out on a schedule everyone had forgotten. Send it now if it is still relevant.",
  stalled:
    "This campaign stopped part-way and has not moved in 24 hours. Retry goes on with the rest of the list and re-attempts the recoverable recipients — nobody who already received it will get it twice.",
  completed_with_failures:
    "The campaign finished, but some recipients were permanently rejected. Retry re-attempts only the recoverable ones.",
};

/** The server's reason; a network failure's own message explains nothing. */
function reasonFrom(e: unknown): string | null {
  return e instanceof ApiError ? serverErrorMessage(e) : null;
}

/**
 * The editor's fields as one comparable value. The HTML editor turns CRLF into
 * LF as soon as it opens, which is not an edit.
 */
function snapshot(
  subject: string,
  bodyJson: BlockDocument | null,
  bodyHtml: string,
): string {
  return JSON.stringify({
    subject,
    bodyJson,
    bodyHtml: bodyHtml.replace(/\r\n?/g, "\n"),
  });
}

/**
 * A campaign's text and its list as the server gave them, to compare with a
 * later answer.
 */
function serverText(c: Campaign): string {
  return JSON.stringify([
    c.listId,
    c.subject,
    c.format,
    c.bodyJson,
    c.bodyHtml,
  ]);
}

export default function CampaignDetailPage() {
  const { id = "" } = useParams();
  // Keyed, so another campaign starts from a clean page: neither the text nor
  // an answer still on its way can end up in the wrong one.
  return <CampaignView key={id} id={id} />;
}

function CampaignView({ id }: { id: string }) {
  const { data: session } = useSession();
  const navigate = useNavigate();
  const [campaign, setCampaign] = useState<CampaignDetail | null>(null);

  // Draft body editing. Held locally and saved explicitly rather than on every
  // keystroke: each save recompiles server-side, and a campaign is not a
  // document people expect to autosave mid-sentence.
  const [draftSubject, setDraftSubject] = useState("");
  const [draftJson, setDraftJson] = useState<BlockDocument | null>(null);
  const [draftHtml, setDraftHtml] = useState("");
  const [savingBody, setSavingBody] = useState(false);
  const [bodyError, setBodyError] = useState("");
  const [bodySaved, setBodySaved] = useState(false);
  const [series, setSeries] = useState<CampaignTimeseriesPoint[]>([]);
  const [links, setLinks] = useState<CampaignLinkStat[]>([]);
  const [preview, setPreview] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);

  // The preview renders at the bottom of a long page, so on anything but a
  // tall screen "Preview" appeared to do nothing at all. Scroll it into view
  // when it opens rather than leaving the operator to guess there is
  // something below the fold.
  useEffect(() => {
    if (preview === null) return;
    previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [preview]);
  const [loading, setLoading] = useState(true);
  // The first load failed for another reason than "not there" or "not yours".
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scheduleAt, setScheduleAt] = useState("");

  const [listName, setListName] = useState<string | null>(null);
  // The address field of a test send; null while it is closed.
  const [testTo, setTestTo] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // What was last loaded or saved, to tell when there are unsaved edits.
  const [saved, setSaved] = useState("");
  const onScreen = snapshot(draftSubject, draftJson, draftHtml);
  const dirty = campaign?.status === "draft" && onScreen !== saved;
  const { release } = useUnsavedGuard(dirty);
  const working = busy || savingBody;

  // The server's text this page's editor is based on. A refresh leaves it
  // alone, so a text saved elsewhere still reads as different.
  const knownText = useRef("");

  // True while a request that takes the campaign out of draft is under way:
  // the editor goes away with the answer, and what is typed then with it.
  const [frozen, setFrozen] = useState(false);

  // For code that runs after an await, when the render it started in is old.
  const onScreenRef = useRef(onScreen);
  onScreenRef.current = onScreen;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Refresh the campaign and its numbers. Never touches the editor's fields. */
  const refresh = useCallback(async () => {
    const [c, t, l] = await Promise.all([
      fetchCampaign(id),
      fetchCampaignTimeseries(id).catch(() => ({ data: [] })),
      fetchCampaignLinks(id).catch(() => ({ data: [] })),
    ]);
    setCampaign(c);
    setSeries(t.data);
    setLinks(l.data);
    return c;
  }, [id]);

  /**
   * False, with a message, when a draft was changed elsewhere since the server
   * last gave this page its text. The server would send that text, and saving
   * over it is for the person to decide. Only a draft can be changed.
   */
  async function unchangedElsewhere(): Promise<boolean> {
    if (campaign?.status !== "draft") return true;
    if (serverText(await fetchCampaign(id)) === knownText.current) return true;
    setError(
      "This campaign was changed somewhere else since you opened it. Reload the page to see that text, or press Save to keep the text on this screen.",
    );
    return false;
  }

  /** Save the text on the screen. Answers whether it worked. */
  async function saveBody(): Promise<boolean> {
    if (!campaign) return false;
    setSavingBody(true);
    setError(null);
    setBodyError("");
    setBodySaved(false);
    try {
      // A block campaign never sends `bodyHtml` — the server compiles it, and
      // the API refuses a client-supplied one so the two cannot drift.
      const updated = await updateCampaign(campaign.id, {
        subject: draftSubject,
        ...(campaign.format === "block"
          ? { format: "block" as const, bodyJson: draftJson ?? undefined }
          : { bodyHtml: draftHtml }),
      });
      knownText.current = serverText(updated);
      setCampaign((prev) => prev && { ...prev, ...updated });
      // What was sent is what is saved. The fields stay as they are: they may
      // hold text typed since, which is then still unsaved.
      setSaved(onScreen);
      setBodySaved(true);
      return true;
    } catch (e) {
      setBodyError(
        reasonFrom(e) ?? "Could not save. Check the content and try again.",
      );
      return false;
    } finally {
      setSavingBody(false);
    }
  }

  /** Turn a blank campaign into a block campaign. Only offered while empty. */
  async function useBlocks() {
    if (!campaign) return;
    setSavingBody(true);
    setError(null);
    setBodyError("");
    try {
      if (!(await unchangedElsewhere())) return;
      const updated = await updateCampaign(campaign.id, {
        format: "block",
        bodyJson: { version: 1, blocks: [] } as BlockDocument,
      });
      knownText.current = serverText(updated);
      setCampaign((prev) => prev && { ...prev, ...updated });
      // The body only: a subject typed before this click is still unsaved.
      const json = updated.bodyJson ?? null;
      const html = updated.bodyHtml ?? "";
      setDraftJson(json);
      setDraftHtml(html);
      setSaved(snapshot(updated.subject, json, html));
    } catch (e) {
      setBodyError(reasonFrom(e) ?? "Could not switch to blocks.");
    } finally {
      setSavingBody(false);
    }
  }

  useEffect(() => {
    let stale = false;
    refresh()
      .then((c) => {
        if (stale) return;
        knownText.current = serverText(c);
        const json = c.bodyJson ?? null;
        const html = c.bodyHtml ?? "";
        setDraftSubject(c.subject);
        setDraftJson(json);
        setDraftHtml(html);
        setSaved(snapshot(c.subject, json, html));
        setLoading(false);
      })
      .catch((e) => {
        if (stale) return;
        setCampaign(null);
        setLoadFailed(
          !(e instanceof ApiError && (e.status === 404 || e.status === 403)),
        );
        setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [refresh, attempt]);

  // Only a name in the header: the page works without it.
  const listId = campaign?.listId;
  useEffect(() => {
    if (!listId) return;
    let stale = false;
    fetchList(listId)
      .then((list) => {
        if (!stale) setListName(list.name);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [listId]);

  // A campaign in flight changes underneath the page; anything terminal does
  // not, so polling stops rather than running forever on a finished send. A
  // stalled one can go on by itself.
  useEffect(() => {
    if (!campaign) return;
    if (!["preparing", "sending", "stalled"].includes(campaign.status)) return;
    const timer = setInterval(() => void refresh().catch(() => {}), 30_000);
    return () => clearInterval(timer);
  }, [campaign, refresh]);

  /**
   * Run one action, then refresh the page. `fn` answers `false` when it stopped
   * without doing anything. With `saveFirst`, unsaved text of a draft is saved
   * before it, and a save that fails ends it there, with the save's own error.
   * So does a text that was changed elsewhere.
   */
  async function act(
    fn: () => Promise<unknown>,
    failure: string,
    { saveFirst = false } = {},
  ) {
    setBusy(true);
    setError(null);
    setBodyError("");
    setNotice(null);
    try {
      try {
        if (saveFirst) {
          if (!(await unchangedElsewhere())) return;
          if (dirty && !(await saveBody())) return;
        }
        if ((await fn()) === false) return;
      } catch (e) {
        setError(reasonFrom(e) ?? failure);
        return;
      }
      // The action itself worked, so this must not read as its failure.
      await refresh().catch(() =>
        setError("Done, but this page could not refresh. Reload it."),
      );
    } finally {
      setBusy(false);
      setFrozen(false);
    }
  }

  /** Close the editor at once, right before the campaign leaves draft. */
  function freeze() {
    flushSync(() => setFrozen(true));
  }

  /**
   * False, with a message, when the text changed after the save. Going on would
   * send the older text, and a campaign that leaves draft drops the newer one.
   */
  function textIsSaved(): boolean {
    if (onScreenRef.current === onScreen) return true;
    setError(
      "The text changed after you pressed the button, so nothing was sent or scheduled. Press it again.",
    );
    return false;
  }

  async function sendNow() {
    if (!campaign) return false;
    let list: { name: string; count: number };
    try {
      const { name, memberCounts } = await fetchList(campaign.listId);
      if (!memberCounts) throw new Error("no member counts");
      // `subscribed` is exactly who a send goes to.
      list = { name, count: memberCounts.subscribed };
    } catch (e) {
      setError(
        reasonFrom(e) ?? "Could not load the list, so nothing was sent.",
      );
      return false;
    }
    if (!mounted.current || !textIsSaved()) return false;
    const subject =
      campaign.status === "draft" ? draftSubject : campaign.subject;
    const people =
      list.count === 1
        ? "1 person"
        : `${list.count.toLocaleString("en-US")} people`;
    if (
      !confirm(
        `Send "${subject}" to ${people} in "${list.name}"? This cannot be undone once it starts.`,
      )
    ) {
      return false;
    }
    freeze();
    // The question can stay open for minutes: look again before the send.
    if (!(await unchangedElsewhere())) return false;
    return sendCampaign(id);
  }

  if (loading) {
    return (
      <PageContainer>
        <p className="text-sm font-light text-text-tertiary">Loading…</p>
      </PageContainer>
    );
  }

  if (!campaign && loadFailed) {
    return (
      <PageContainer>
        <p role="alert" className="text-sm text-text-secondary">
          This campaign could not be loaded.
        </p>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            setAttempt((n) => n + 1);
          }}
          className="mt-3 rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted"
        >
          Try again
        </button>
      </PageContainer>
    );
  }

  if (!campaign) {
    return (
      <PageContainer>
        <p className="text-sm text-text-tertiary">
          This campaign doesn't exist, or you don't have access to it.
        </p>
      </PageContainer>
    );
  }

  const isDraft = campaign.status === "draft";
  const canSend = ["draft", "scheduled", "overdue"].includes(campaign.status);
  const canCancel = [
    "draft",
    "scheduled",
    "overdue",
    "preparing",
    "sending",
    "stalled",
  ].includes(campaign.status);
  const canRetry = ["stalled", "completed_with_failures"].includes(
    campaign.status,
  );
  const banner = BANNERS[campaign.status];

  return (
    <PageContainer>
      <Link
        to="/campaigns"
        className="mb-4 inline-flex items-center gap-1 text-xs font-medium text-text-tertiary hover:text-text-primary"
      >
        <ChevronLeft size={12} />
        Campaigns
      </Link>

      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="min-w-0 wrap-anywhere text-xl font-semibold tracking-tight text-text-primary">
              {campaign.name}
            </h1>
            <span
              data-testid="campaign-status"
              className={`pt-chip shrink-0 ${STATUS_STYLE[campaign.status]}`}
            >
              {statusLabel(campaign.status)}
            </span>
          </div>
          <p className="mt-1 wrap-anywhere text-sm font-light text-text-tertiary">
            {campaign.subject}
            {listName ? ` · to ${listName}` : ""}
            {campaign.templateSlug ? ` · from ${campaign.templateSlug}` : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            onClick={() =>
              act(
                async () => {
                  const p = await fetchCampaignPreview(id);
                  setPreview(p.html);
                },
                "Could not render a preview.",
                { saveFirst: true },
              )
            }
            disabled={working}
            className="pointer-coarse:min-h-11 rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted disabled:opacity-50"
          >
            Preview
          </button>
          {canSend && (
            <button
              onClick={() => {
                setNotice(null);
                setTestTo((open) => open ?? session?.user?.email ?? "");
              }}
              disabled={working}
              className="pointer-coarse:min-h-11 rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted disabled:opacity-50"
            >
              Test send
            </button>
          )}
          {canSend && (
            <Button
              data-testid="campaign-send"
              onClick={() =>
                act(sendNow, "Could not start the send.", { saveFirst: true })
              }
              disabled={working}
              size="sm"
            >
              Send now
            </Button>
          )}
          {canRetry && (
            <Button
              onClick={() =>
                act(async () => {
                  setNotice((await retryCampaign(id)).message);
                }, "Could not retry the campaign.")
              }
              disabled={working}
              size="sm"
            >
              Retry failures
            </Button>
          )}
          {canCancel && (
            <button
              onClick={() => {
                if (
                  dirty &&
                  !confirm(
                    "Cancel this campaign? The text you have not saved will be lost.",
                  )
                ) {
                  return;
                }
                void act(() => {
                  freeze();
                  return cancelCampaign(id);
                }, "Could not cancel the campaign.");
              }}
              disabled={working}
              className="pointer-coarse:min-h-11 rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted disabled:opacity-50"
            >
              Cancel campaign
            </button>
          )}
          {campaign.canDelete && (
            <button
              onClick={() => {
                if (
                  !confirm(
                    isDraft ? "Delete this draft?" : "Delete this campaign?",
                  )
                ) {
                  return;
                }
                void act(async () => {
                  await deleteCampaign(id);
                  release();
                  navigate("/campaigns");
                }, "Could not delete the campaign.");
              }}
              disabled={working}
              className="pointer-coarse:min-h-11 rounded-[6px] px-3 py-2 text-xs font-medium text-destructive ring-1 ring-border hover:bg-destructive-subtle disabled:opacity-50"
            >
              Delete
            </button>
          )}
        </div>
      </div>

      {canSend && testTo !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const to = testTo.trim();
            void act(
              async () => {
                if (!textIsSaved()) return false;
                // Not sent (sending paused, the address suppressed, or the
                // provider refused it) is a failure here too.
                const { sent } = await testSendCampaign(id, to);
                if (!sent) throw new Error("not sent");
                setNotice(`Test sent to ${to}.`);
                setTestTo(null);
              },
              "The test copy was not sent. Outbound sending may be paused, or your address is suppressed.",
              { saveFirst: true },
            );
          }}
          className="mb-4 flex flex-wrap items-center justify-end gap-1.5"
        >
          <input
            type="email"
            required
            aria-label="Send the test to"
            value={testTo}
            onChange={(e) => setTestTo(e.target.value)}
            className="w-64 max-w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
          />
          <Button type="submit" disabled={working} size="sm">
            Send test
          </Button>
          <button
            type="button"
            onClick={() => setTestTo(null)}
            className="pointer-coarse:min-h-11 rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted"
          >
            Close
          </button>
        </form>
      )}

      {banner && (
        <div className="mb-4 flex items-start gap-2 rounded-[8px] bg-warning-bg p-3 text-xs text-warning-text">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <p>{banner}</p>
        </div>
      )}

      {error && (
        <p role="alert" className="mb-4 text-xs text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 text-xs text-text-secondary">
          {notice}
        </p>
      )}

      {(isDraft || campaign.status === "scheduled") && (
        <div className="mb-5 flex flex-wrap items-end gap-2 rounded-[8px] bg-card p-3 ring-1 ring-border">
          <label className="block">
            <span className="mb-1 block text-[11px] uppercase tracking-wide text-text-tertiary">
              Schedule for
            </span>
            <input
              type="datetime-local"
              aria-describedby="schedule-hint"
              value={scheduleAt}
              onChange={(e) => setScheduleAt(e.target.value)}
              className="rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
            />
          </label>
          <button
            disabled={working || scheduleAt === ""}
            onClick={() =>
              act(
                async () => {
                  if (!textIsSaved()) return false;
                  freeze();
                  return scheduleCampaign(
                    id,
                    Math.floor(new Date(scheduleAt).getTime() / 1000),
                  );
                },
                "Could not schedule. A time in the past is refused — a mistyped date should not send a list.",
                { saveFirst: true },
              )
            }
            className="rounded-[6px] px-3 py-2 text-xs font-medium text-text-secondary ring-1 ring-border hover:bg-bg-muted disabled:opacity-50"
          >
            Schedule
          </button>
          {campaign.scheduledAt && (
            <p className="text-xs text-text-tertiary">
              Currently scheduled for{" "}
              {new Date(campaign.scheduledAt * 1000).toLocaleString()}
            </p>
          )}
          <p
            id="schedule-hint"
            className="basis-full text-xs text-text-tertiary"
          >
            Goes out at the next full hour after this time. Times are in your
            time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
          </p>
        </div>
      )}

      {isDraft && (
        <section
          inert={frozen}
          className="mb-5 overflow-hidden rounded-[8px] bg-card ring-1 ring-border"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-text-primary">
                Content
              </h2>
              <p className="mt-0.5 text-xs font-light text-text-secondary">
                This campaign's own copy. Frozen when it sends.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {dirty ? (
                <span className="text-[11px] text-text-tertiary">
                  Unsaved changes
                </span>
              ) : (
                bodySaved &&
                !savingBody && (
                  <span className="text-[11px] text-text-tertiary">Saved</span>
                )
              )}
              <Button
                type="button"
                onClick={() => void saveBody()}
                disabled={working}
                size="sm"
              >
                {savingBody ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>

          {bodyError && (
            <p
              role="alert"
              className="border-b border-border bg-destructive-subtle px-5 py-2 text-xs text-destructive"
            >
              {bodyError}
            </p>
          )}

          <div className="border-b border-border px-5 py-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-text-secondary">
                Subject line
              </span>
              <input
                value={draftSubject}
                onChange={(e) => setDraftSubject(e.target.value)}
                className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
              />
            </label>
          </div>

          {campaign.format === "block" ? (
            <div className="flex min-h-[420px] flex-col">
              <BlockEditor value={draftJson} onChange={setDraftJson} />
            </div>
          ) : draftHtml.trim() === "" ? (
            /* A blank campaign has nothing to lose, so this is the one moment
               the choice is open — the server refuses html → block once there
               is content, because parsing it back would be lossy. */
            <div className="px-5 py-8 text-center">
              <p className="mb-3 text-sm text-text-secondary">
                How do you want to write this campaign?
              </p>
              <div className="flex items-center justify-center gap-2">
                <Button
                  type="button"
                  onClick={() => void useBlocks()}
                  disabled={working}
                  size="sm"
                >
                  Use blocks
                </Button>
                <button
                  type="button"
                  onClick={() => setDraftHtml("<p></p>")}
                  disabled={working}
                  className="pointer-coarse:min-h-11 rounded-[6px] border border-border px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-muted disabled:opacity-50"
                >
                  Write HTML
                </button>
              </div>
            </div>
          ) : (
            <div className="h-[420px]">
              <HtmlCodeEditor value={draftHtml} onChange={setDraftHtml} />
            </div>
          )}
        </section>
      )}

      <div className="space-y-5">
        <CampaignStatsGrid stats={campaign.stats} />
        <CampaignTimeseriesChart data={series} />
        <div>
          <p className="mb-2 text-[11px] uppercase tracking-wide text-text-tertiary">
            Links
          </p>
          <CampaignLinksTable links={links} />
        </div>
      </div>

      {preview !== null && (
        <div ref={previewRef} className="mt-5 scroll-mt-4">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-[11px] uppercase tracking-wide text-text-tertiary">
              Preview
            </p>
            <button
              onClick={() => setPreview(null)}
              className="text-xs text-text-tertiary hover:text-text-primary"
            >
              Close
            </button>
          </div>
          {/* Rendered in a sandboxed frame: this is operator-authored HTML, but
              it is still a whole document being injected into the admin app. */}
          <iframe
            title="Campaign preview"
            sandbox=""
            srcDoc={preview}
            className="h-[600px] w-full rounded-[8px] bg-white ring-1 ring-border"
          />
        </div>
      )}
    </PageContainer>
  );
}
