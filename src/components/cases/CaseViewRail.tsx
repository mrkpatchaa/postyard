import {
  CheckCircle2,
  CircleDashed,
  Clock3,
  Hourglass,
  Inbox,
  UserRoundCheck,
} from "lucide-react";
import type { CaseCounts, CaseView } from "@/lib/api";
import { CASE_VIEWS } from "./case-text";

const VIEW_ICON: Record<CaseView, React.ElementType> = {
  open: Inbox,
  mine: UserRoundCheck,
  unassigned: CircleDashed,
  waiting: Hourglass,
  snoozed: Clock3,
  done: CheckCircle2,
};

/** The count a view shows: of one inbox, or of all of them. Done has none. */
function countOf(
  counts: CaseCounts[],
  inbox: string | null,
  view: CaseView,
): number | null {
  if (view === "done") return null;
  return counts
    .filter((entry) => inbox === null || entry.inbox === inbox)
    .reduce((sum, entry) => sum + entry[view], 0);
}

interface CaseViewRailProps {
  visible: boolean;
  /** The inboxes with cases on that the user can open. */
  counts: CaseCounts[];
  /** The inbox shown, or null for all of them. */
  inbox: string | null;
  view: CaseView;
  /** Display names of the inboxes, by address. */
  inboxNames: ReadonlyMap<string, string | null>;
  onInboxChange: (inbox: string | null) => void;
  onViewChange: (view: CaseView) => void;
}

/** The left pane of the Cases page: which inbox, and which view of its queue. */
export default function CaseViewRail({
  visible,
  counts,
  inbox,
  view,
  inboxNames,
  onInboxChange,
  onViewChange,
}: CaseViewRailProps) {
  return (
    <aside
      className={`${visible ? "flex" : "hidden"} w-full shrink-0 flex-col border-r border-border bg-bg-subtle md:flex md:w-56`}
    >
      <div className="border-b border-border p-3">
        <label
          htmlFor="cases-inbox"
          className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-text-tertiary"
        >
          Inbox
        </label>
        <select
          id="cases-inbox"
          data-testid="cases-inbox"
          value={inbox ?? ""}
          onChange={(event) => onInboxChange(event.target.value || null)}
          className="w-full rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:border-text-tertiary"
        >
          {counts.length > 1 && <option value="">All inboxes</option>}
          {counts.map((entry) => (
            <option key={entry.inbox} value={entry.inbox}>
              {inboxNames.get(entry.inbox) || entry.inbox}
            </option>
          ))}
        </select>
      </div>

      <nav
        aria-label="Case views"
        className="min-h-0 flex-1 overflow-y-auto p-2"
      >
        {CASE_VIEWS.map((entry) => {
          const Icon = VIEW_ICON[entry.id];
          const active = view === entry.id;
          const count = countOf(counts, inbox, entry.id);
          return (
            <button
              key={entry.id}
              type="button"
              title={entry.hint}
              aria-current={active ? "page" : undefined}
              data-testid={`cases-view-${entry.id}`}
              onClick={() => onViewChange(entry.id)}
              className={`flex w-full items-center gap-2 rounded-[6px] px-2.5 py-2 text-left text-sm transition-colors ${
                active
                  ? "bg-bg-muted font-medium text-text-primary"
                  : "text-text-secondary hover:bg-bg-muted/70 hover:text-text-primary"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {count !== null && count > 0 && (
                <span
                  data-testid={`cases-count-${entry.id}`}
                  className="text-xs tabular-nums text-text-tertiary"
                >
                  {count.toLocaleString()}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
