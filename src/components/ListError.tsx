import LoadError from "@/components/LoadError";

/**
 * What the conversation list says when it could not be loaded: in place of
 * the rows, or as one line above the rows that are still shown.
 */
export default function ListError({
  hasRows,
  onRetry,
}: {
  hasRows: boolean;
  onRetry?: () => void;
}) {
  return hasRows ? (
    <p
      role="status"
      className="border-b border-border bg-bg-subtle px-4 py-2 text-[13px] text-text-secondary"
    >
      Couldn't refresh.{" "}
      <button
        type="button"
        onClick={onRetry}
        className="font-medium text-accent-subtle-fg hover:underline"
      >
        Try again
      </button>
    </p>
  ) : (
    <LoadError
      message="Couldn't load your conversations."
      onRetry={onRetry}
      className="py-20"
    />
  );
}
