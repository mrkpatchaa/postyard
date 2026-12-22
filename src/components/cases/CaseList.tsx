import { ArrowLeft, Clock3, LifeBuoy } from "lucide-react";
import type { CaseView, InboxAssignee, SupportCase } from "@/lib/api";
import {
  STATUS_LABEL,
  STATUS_TONE,
  age,
  dateTime,
  ownerLabel,
} from "./case-text";

/** Views that are the queue: the row shows how long the customer has waited. */
const QUEUE_VIEWS: ReadonlySet<CaseView> = new Set([
  "open",
  "mine",
  "unassigned",
]);

function CaseRow({
  item,
  view,
  selected,
  showInbox,
  assignees,
  onSelect,
}: {
  item: SupportCase;
  view: CaseView;
  selected: boolean;
  showInbox: boolean;
  assignees: InboxAssignee[];
  onSelect: (id: string) => void;
}) {
  const customer = item.customer?.name || item.customer?.email || "Unknown";
  const owner = ownerLabel(item.assignedUserId, assignees);
  return (
    <button
      type="button"
      data-testid="case-row"
      data-case-id={item.id}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(item.id)}
      className={`block w-full border-b border-border px-4 py-3 text-left transition-colors ${
        selected ? "bg-bg-muted" : "hover:bg-bg-subtle"
      }`}
    >
      <div className="flex items-baseline gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
          {item.subject || "(no subject)"}
        </p>
        <time
          className="shrink-0 text-xs tabular-nums text-text-tertiary"
          title={
            QUEUE_VIEWS.has(view)
              ? `Waiting since ${dateTime(item.statusChangedAt)}`
              : `Since ${dateTime(item.statusChangedAt)}`
          }
        >
          {age(item.statusChangedAt)}
        </time>
      </div>
      <p className="mt-0.5 truncate text-xs text-text-secondary">
        {customer}
        {showInbox && (
          <span className="text-text-tertiary"> · {item.inbox}</span>
        )}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span className={`pt-chip ${STATUS_TONE[item.status]}`}>
          {STATUS_LABEL[item.status]}
        </span>
        <span className="pt-chip">{owner ?? "Unassigned"}</span>
        {item.snoozedUntil && (
          <span className="pt-chip">
            <Clock3 aria-hidden="true" />
            Until {dateTime(item.snoozedUntil)}
          </span>
        )}
        {item.messageCount > 1 && (
          <span className="text-[11px] text-text-tertiary">
            {item.messageCount} messages
          </span>
        )}
      </div>
    </button>
  );
}

interface CaseListProps {
  visible: boolean;
  title: string;
  view: CaseView;
  cases: SupportCase[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  nextCursor: string | null;
  selectedId: string | null;
  /** True when the list spans several inboxes: each row names its own. */
  showInbox: boolean;
  /** The people a case of each inbox can be given to. */
  assignees: ReadonlyMap<string, InboxAssignee[]>;
  onBackToViews: () => void;
  onSelect: (id: string) => void;
  onLoadMore: () => void;
}

/** The middle pane of the Cases page: the cases of the chosen view. */
export default function CaseList({
  visible,
  title,
  view,
  cases,
  loading,
  loadingMore,
  error,
  nextCursor,
  selectedId,
  showInbox,
  assignees,
  onBackToViews,
  onSelect,
  onLoadMore,
}: CaseListProps) {
  return (
    <section
      className={`${visible ? "flex" : "hidden"} w-full min-w-0 flex-col border-r border-border md:flex md:w-[360px] md:shrink-0`}
    >
      <div className="flex items-center gap-2 border-b border-border p-3">
        <button
          type="button"
          onClick={onBackToViews}
          className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-xs text-text-secondary hover:bg-bg-muted md:hidden"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Views
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">
          {title}
        </h1>
      </div>

      <div data-testid="case-list" className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <p className="p-4 text-sm text-text-tertiary">Loading cases…</p>
        ) : error ? (
          <p role="alert" className="p-4 text-sm text-destructive">
            {error}
          </p>
        ) : cases.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
            <LifeBuoy className="h-6 w-6 text-text-tertiary" />
            <p className="text-sm text-text-tertiary">
              {QUEUE_VIEWS.has(view)
                ? "Nothing is waiting here."
                : "No cases here."}
            </p>
          </div>
        ) : (
          <>
            {cases.map((item) => (
              <CaseRow
                key={item.id}
                item={item}
                view={view}
                selected={item.id === selectedId}
                showInbox={showInbox}
                assignees={assignees.get(item.inbox) ?? []}
                onSelect={onSelect}
              />
            ))}
            {nextCursor && (
              <div className="p-3">
                <button
                  type="button"
                  disabled={loadingMore}
                  data-testid="cases-load-more"
                  onClick={onLoadMore}
                  className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-subtle hover:text-text-primary disabled:opacity-50"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
