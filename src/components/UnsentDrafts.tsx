import type { DraftListItem } from "@/lib/api";
import { compactTime } from "@/components/mail/MailDraftList";
import type { useUnsentDrafts } from "@/hooks/useUnsentDrafts";

/** "Unsent messages" above the rows of the Drafts view, in every layout. */
export default function UnsentDrafts({
  unsent,
  onOpen,
}: {
  unsent: ReturnType<typeof useUnsentDrafts>;
  onOpen: (draft: DraftListItem) => void;
}) {
  if (unsent.drafts.length === 0 && !unsent.error) return null;
  return (
    <section aria-label="Unsent messages" data-testid="unsent-drafts">
      <h2 className="px-4 pb-1.5 pt-3 text-xs font-semibold text-text-secondary">
        Unsent messages
      </h2>
      {unsent.error && (
        <p className="px-4 pb-2 text-[13px] text-text-secondary">
          Couldn't load your unsent messages.{" "}
          <button
            type="button"
            onClick={unsent.reload}
            className="font-medium text-accent hover:underline"
          >
            Try again
          </button>
        </p>
      )}
      {unsent.drafts.map((draft) => (
        <button
          key={draft.id}
          type="button"
          data-testid="unsent-draft"
          onClick={() => onOpen(draft)}
          className="block w-full border-b border-border-subtle px-4 py-2.5 text-left hover:bg-bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50"
        >
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
              {draft.toAddress ||
                (draft.replyToEmailId ? "Reply" : "(no recipient)")}
            </span>
            <time className="shrink-0 text-xs text-text-tertiary">
              {compactTime(draft.updatedAt)}
            </time>
          </span>
          <span className="mt-0.5 block truncate text-[13px] text-text-secondary">
            {draft.subject || "(no subject)"}
            {draft.maybeSent && " · may have been sent"}
            {draft.tabOnly && " · in this browser tab only"}
          </span>
        </button>
      ))}
    </section>
  );
}
