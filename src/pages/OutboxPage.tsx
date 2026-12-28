import { useEffect, useRef, useState } from "react";
import { CalendarClock, Clock, RefreshCw, Send, X } from "lucide-react";
import {
  cancelOutboxItem,
  cancelScheduledSend,
  fetchOutbox,
  fetchScheduledSends,
  retryOutboxItem,
} from "@/lib/api";
import type { OutboxItem, ScheduledSend } from "@/lib/api";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import LoadError from "@/components/LoadError";
import { SectionHeader } from "@/components/PageForm";
import { appendById, cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

function relativeTime(ts: number): string {
  const diff = ts - Date.now() / 1000;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "from now" : "ago";
  if (abs < 60) return diff >= 0 ? "any moment" : "just now";
  if (abs < 3600) return `${Math.floor(abs / 60)}m ${suffix}`;
  if (abs < 86400) return `${Math.floor(abs / 3600)}h ${suffix}`;
  return `${Math.floor(abs / 86400)}d ${suffix}`;
}

function StatusChip({ status }: { status: OutboxItem["status"] }) {
  return (
    <span className={cn("pt-chip", status === "pending" ? "warn" : "bad")}>
      {status === "pending" ? <Clock /> : <X />}
      {status === "pending" ? "Retrying" : "Failed"}
    </span>
  );
}

function scheduledTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function OutboxPage() {
  const [scheduled, setScheduled] = useState<ScheduledSend[]>([]);
  const [scheduledFailed, setScheduledFailed] = useState(false);
  const [items, setItems] = useState<OutboxItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Whether `items` is an answer: an empty list may be a failed load.
  const [loaded, setLoaded] = useState(false);
  // The last reload failed: the rows on screen may be old.
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Which first page is on screen: an answer that belongs to an earlier one
  // is dropped.
  const run = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadInitial() {
    const current = ++run.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    try {
      const res = await fetchOutbox();
      if (run.current !== current) return;
      setItems(res.items);
      setNextCursor(res.nextCursor);
      setLoaded(true);
      setLoadFailed(false);
    } catch {
      if (run.current === current) setLoadFailed(true);
    } finally {
      if (run.current === current) setLoading(false);
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const current = run.current;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await fetchOutbox(nextCursor);
      if (run.current !== current) return;
      setItems((prev) => appendById(prev, res.items));
      setNextCursor(res.nextCursor);
    } catch {
      if (run.current === current) setError("Failed to load more.");
    } finally {
      if (run.current === current) setLoadingMore(false);
    }
  }

  async function loadScheduled() {
    try {
      const res = await fetchScheduledSends();
      setScheduled(res.items);
      setScheduledFailed(false);
    } catch {
      setScheduledFailed(true);
    }
  }

  useEffect(() => {
    loadInitial();
    loadScheduled();
  }, []);

  async function handleCancelScheduled(item: ScheduledSend) {
    setBusyId(item.id);
    setNotice(null);
    try {
      const res = await cancelScheduledSend(item.id);
      setScheduled((prev) => prev.filter((i) => i.id !== item.id));
      const subject = item.subject || "(no subject)";
      setNotice(
        res.movedToDrafts
          ? `Canceled — "${subject}" is back in Drafts.`
          : res.willMove
            ? `Canceled — "${subject}" won't be sent. It will move back to Drafts shortly.`
            : `Canceled — "${subject}" won't be sent.`,
      );
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Cancel failed — the message may already be on its way.",
      );
      await loadScheduled();
    } finally {
      setBusyId(null);
    }
  }

  async function handleRetry(item: OutboxItem) {
    setBusyId(item.id);
    setNotice(null);
    try {
      const res = await retryOutboxItem(item.id);
      if (res.outcome === "sent" || res.outcome === "suppressed") {
        setItems((prev) => prev.filter((i) => i.id !== item.id));
        setNotice(
          res.outcome === "sent"
            ? `Sent to ${item.toAddress}.`
            : `${item.toAddress} is suppressed — send cancelled.`,
        );
      } else {
        setNotice(
          res.outcome === "failed"
            ? `Still failing — the provider rejected the send again.`
            : `Retry attempted — still waiting on the provider.`,
        );
        await loadInitial();
      }
    } catch {
      setError("Retry failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancel(item: OutboxItem) {
    setBusyId(item.id);
    setNotice(null);
    try {
      await cancelOutboxItem(item.id);
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      setNotice(`Cancelled the send to ${item.toAddress}.`);
    } catch {
      setError("Cancel failed.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Outbox"
        subtitle="Scheduled sends waiting for their time, and sends the provider rejected. Retrying items are re-attempted every hour; failed items gave up and need a manual retry."
      />

      <div className="max-w-4xl space-y-6">
        {scheduledFailed && (
          <LoadError
            message="The scheduled sends could not be loaded."
            onRetry={loadScheduled}
            className="pt-card"
            inline={scheduled.length > 0}
          />
        )}
        {scheduled.length > 0 && (
          <section
            className="overflow-hidden rounded-2xl bg-card border border-border shadow-card"
            data-testid="outbox-scheduled"
          >
            <div className="border-b border-border px-5 py-4">
              <SectionHeader
                icon={CalendarClock}
                title={`Scheduled (${scheduled.length})`}
                subtitle="Held until their send time. Cancel moves the message back to Drafts."
              />
            </div>
            <ul className="divide-y divide-border/60">
              {scheduled.map((item) => (
                <li key={item.id} className="flex items-start gap-3 px-5 py-3">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-bg-muted">
                    <CalendarClock size={14} className="text-text-tertiary" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-medium text-text-primary">
                        {item.subject || "(no subject)"}
                      </p>
                      <span className="pt-chip warn">
                        <Clock size={10} />
                        Scheduled for {scheduledTime(item.sendAt)}
                      </span>
                    </div>
                    <p className="truncate text-xs font-light text-text-tertiary">
                      To {item.toAddress} · from {item.fromAddress} · sends{" "}
                      {relativeTime(item.sendAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      onClick={() => handleCancelScheduled(item)}
                      disabled={busyId === item.id}
                      className="inline-flex h-8 items-center gap-1 rounded-[6px] px-2 text-xs font-medium text-text-tertiary transition-colors hover:bg-destructive-subtle hover:text-destructive disabled:opacity-60"
                    >
                      <X size={12} />
                      Cancel
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="overflow-hidden rounded-2xl bg-card border border-border shadow-card">
          <div className="border-b border-border px-5 py-4">
            <SectionHeader
              icon={Send}
              title={
                loaded
                  ? `Outbox (${items.length}${nextCursor ? "+" : ""})`
                  : "Outbox"
              }
              subtitle="Successful sends never appear here."
            />
          </div>

          {loaded && loadFailed && (
            <LoadError
              message="The outbox could not be loaded again."
              onRetry={loadInitial}
              inline
              className="border-b border-border"
            />
          )}
          {error && (
            <div
              role="alert"
              className="border-b border-border bg-destructive-subtle px-5 py-2 text-xs font-medium text-destructive"
            >
              {error}
            </div>
          )}
          {notice && (
            <div className="border-b border-border bg-bg-muted px-5 py-2 text-xs font-medium text-text-secondary">
              {notice}
            </div>
          )}

          {loading ? (
            <div className="space-y-3 px-5 py-5" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <span key={i} className="pt-skel block h-4 w-full" />
              ))}
            </div>
          ) : !loaded ? (
            <LoadError
              message="The outbox could not be loaded."
              onRetry={loadInitial}
            />
          ) : items.length === 0 && !nextCursor ? (
            <div className="pt-empty">
              <span className="ic">
                <Send size={18} />
              </span>
              <p>No send is retrying or failed.</p>
            </div>
          ) : (
            <>
              <ul className="divide-y divide-border-subtle">
                {items.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-start gap-3 px-5 py-3.5 sm:flex-nowrap"
                  >
                    <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-bg-muted">
                      <Send size={15} className="text-text-secondary" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-[14px] font-medium text-text-primary">
                          {item.subject}
                        </p>
                        <StatusChip status={item.status} />
                      </div>
                      <p className="mt-0.5 truncate text-[13px] text-text-tertiary">
                        To {item.toAddress} · from {item.fromAddress} ·{" "}
                        {item.attempts} attempt{item.attempts === 1 ? "" : "s"}
                        {item.status === "pending" && item.nextRetryAt
                          ? ` · next retry ${relativeTime(item.nextRetryAt)}`
                          : ""}
                      </p>
                      {item.lastError && (
                        <p className="font-code mt-1 truncate text-xs text-destructive">
                          {item.lastError}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1 max-sm:ml-12">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleRetry(item)}
                        disabled={busyId === item.id}
                      >
                        <RefreshCw
                          className={busyId === item.id ? "animate-spin" : ""}
                        />
                        Retry now
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleCancel(item)}
                        disabled={busyId === item.id}
                        className="hover:bg-destructive-subtle hover:text-destructive"
                      >
                        <X />
                        Cancel
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
              {nextCursor && (
                <div className="border-t border-border px-5 py-3">
                  <Button
                    variant="outline"
                    onClick={loadMore}
                    disabled={loadingMore}
                    className="w-full"
                  >
                    {loadingMore ? "Loading…" : "Load more"}
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </PageContainer>
  );
}
