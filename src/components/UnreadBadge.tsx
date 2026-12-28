import type { ReactNode } from "react";
import { useKeyHint } from "@/lib/default-layout-settings";
import { withKey } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

const SHAPE =
  "tabular h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold";

/** Inside the row's button: says how many are unread and keeps the place free. */
export function UnreadBadgeSpace({ count }: { count: number }) {
  return (
    <>
      <span className="sr-only">{count} unread</span>
      <span aria-hidden className={cn(SHAPE, "invisible flex")}>
        {count}
      </span>
    </>
  );
}

/**
 * The unread count of a conversation row: a press marks it read. It sits
 * beside the row's button, over the space kept in its second line.
 */
export default function UnreadBadge({
  count,
  onMarkRead,
  testId,
  className,
  children,
}: {
  count: number;
  onMarkRead: () => void;
  testId?: string;
  className?: string;
  children?: ReactNode;
}) {
  const keyHint = useKeyHint();
  return (
    <button
      type="button"
      data-testid={testId}
      title={withKey("Mark all as read", keyHint("Shift+I"))}
      aria-label={`${count} unread. Mark all as read`}
      onClick={onMarkRead}
      className={cn(
        SHAPE,
        "absolute bottom-[calc(var(--sm-row-pad)+1.75px)] right-3 flex bg-accent text-accent-foreground",
        className,
      )}
    >
      {children ?? count}
    </button>
  );
}
