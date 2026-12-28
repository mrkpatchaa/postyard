import type { OlderState } from "@/hooks/useTimeline";

/** Loads the next older page of a conversation, where the older messages are. */
export default function OlderMessages({
  state,
  onLoad,
  buttonClassName = "inline-flex h-8 items-center rounded-lg border border-border bg-card px-3 text-[13px] font-medium text-text-secondary shadow-card transition-colors hover:text-text-primary",
}: {
  state: OlderState;
  onLoad: () => void;
  buttonClassName?: string;
}) {
  const loading = state === "loading";
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-3">
      {state === "error" && (
        <p role="alert" className="text-[13px] text-text-secondary">
          Couldn't load older messages
        </p>
      )}
      {/* Not `disabled`: that would take the keyboard focus away. */}
      <button
        type="button"
        data-testid="older-messages"
        aria-disabled={loading}
        onClick={() => !loading && onLoad()}
        className={buttonClassName}
      >
        {loading ? "Loading…" : "Show older messages"}
      </button>
    </div>
  );
}
