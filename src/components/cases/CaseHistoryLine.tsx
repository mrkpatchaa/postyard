import { dateTime } from "./case-text";
import type { TimelineLine } from "./case-timeline";

/** One line of a case's history, between its messages. */
export default function CaseHistoryLine({
  line,
  onOpenCase,
}: {
  line: TimelineLine;
  onOpenCase: (id: string) => void;
}) {
  return (
    <p
      data-testid="case-history-line"
      className="flex flex-wrap items-baseline gap-x-2 px-4 py-1.5 text-xs text-text-tertiary"
    >
      <span>{line.text}</span>
      {line.linkCaseId && (
        <button
          type="button"
          onClick={() => onOpenCase(line.linkCaseId!)}
          className="text-accent-subtle-fg hover:underline"
        >
          Open that case
        </button>
      )}
      <time className="tabular-nums">{dateTime(line.at)}</time>
    </p>
  );
}
