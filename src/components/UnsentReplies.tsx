import { useEffect, useMemo, useState } from "react";
import type { Email } from "@/lib/api";
import { compactTime } from "@/components/mail/MailDraftList";
import { onDraftsChanged } from "@/lib/inbox-events";
import { fetchDrafts, tabDrafts, type UnsentDraft } from "@/lib/unsent-drafts";
import { useCopyOwner } from "@/lib/use-copy-owner";

/**
 * The unsent replies of a conversation, above its reply box. A reply is in one
 * place: these are written, saved and sent in the full editor.
 */
export default function UnsentReplies({
  emails,
  onOpen,
}: {
  emails: Email[];
  onOpen: (slot: string) => void;
}) {
  const [drafts, setDrafts] = useState<UnsentDraft[]>([]);
  const owner = useCopyOwner();
  const userId = owner?.userId;
  useEffect(() => {
    let last = 0;
    const load = () => {
      const id = ++last;
      fetchDrafts(owner)
        .catch(() => tabDrafts(owner))
        .then((list) => {
          if (id === last) setDrafts(list);
        });
    };
    load();
    const off = onDraftsChanged(load);
    return () => {
      last = -1;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const ids = useMemo(() => new Set(emails.map((e) => e.id)), [emails]);
  const here = drafts.filter((draft) => {
    const slot = draft.contextKey;
    const id =
      draft.replyToEmailId ??
      (slot.startsWith("reply:") ? slot.slice("reply:".length) : null);
    return !!id && ids.has(id);
  });
  if (here.length === 0) return null;
  return (
    <ul
      aria-label="Unsent replies"
      className="border-t border-border bg-card px-3 pt-2 text-[13px] text-text-secondary sm:px-5"
    >
      {here.map((draft) => (
        <li key={draft.id} className="flex items-center gap-2 py-1">
          <span className="min-w-0 flex-1">
            Unsent reply · {compactTime(draft.updatedAt)}
            {draft.maybeSent && " · may have been sent"}
            {draft.tabOnly && " · in this browser tab only"}
          </span>
          <button
            type="button"
            data-testid="open-unsent-reply"
            onClick={() => onOpen(draft.contextKey)}
            className="shrink-0 font-medium text-accent hover:underline"
          >
            Open
          </button>
        </li>
      ))}
    </ul>
  );
}
