import { fetchDraftList, type DraftListItem } from "@/lib/api";
import { readTabTexts, type CopyOwner } from "@/lib/draft-copy";
import { isOut } from "@/lib/unsent-text";

export interface UnsentDraft extends DraftListItem {
  /** Its last send got no answer. */
  maybeSent?: boolean;
  /** The server does not have it: closing the tab loses it. */
  tabOnly?: boolean;
}

/** Drafts of a conversation, or made in a mail client, are listed elsewhere. */
const ELSEWHERE = ["reply:", "forward:", "jmap:"];

/** A new message that was not sent: it belongs to no conversation. */
export function isUnsentDraft(draft: Pick<DraftListItem, "contextKey">) {
  return !ELSEWHERE.some((prefix) => draft.contextKey.startsWith(prefix));
}

/** What this tab keeps, as drafts. */
export function tabDrafts(
  owner: CopyOwner | null,
  inbox?: string,
): UnsentDraft[] {
  return readTabTexts(owner)
    .filter(
      ({ slot, values }) =>
        !isOut(slot) &&
        (!inbox || !values.fromAddress || values.fromAddress === inbox),
    )
    .map(({ slot, key, values, at }) => ({
      id: `tab:${key ?? slot}`,
      contextKey: slot,
      fromAddress: values.fromAddress ?? null,
      toAddress: values.to ?? null,
      subject: values.subject ?? null,
      replyToEmailId: values.replyToEmailId ?? null,
      updatedAt: Math.floor(at / 1000),
      maybeSent: !!key,
      tabOnly: true,
    }));
}

const PAGE = 100;

/**
 * The caller's drafts, newest first, with what only this tab has. A message
 * that waits for Undo or is being sent is not a draft.
 */
export async function fetchDrafts(
  owner: CopyOwner | null,
  inbox?: string,
): Promise<UnsentDraft[]> {
  const out = new Map<string, UnsentDraft>();
  for (let offset = 0; ; offset += PAGE) {
    const { drafts } = await fetchDraftList({ inbox, limit: PAGE, offset });
    for (const d of drafts) if (!isOut(d.contextKey)) out.set(d.contextKey, d);
    if (drafts.length < PAGE) break;
  }
  for (const text of tabDrafts(owner, inbox)) {
    const saved = out.get(text.contextKey);
    out.set(
      text.contextKey,
      saved ? { ...saved, maybeSent: text.maybeSent } : text,
    );
  }
  return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The caller's unsent new messages, newest first. A reply is listed with its
 * conversation, but not while only this tab has it.
 */
export async function fetchUnsentDrafts(
  owner: CopyOwner | null,
  inbox?: string,
): Promise<UnsentDraft[]> {
  const drafts = await fetchDrafts(owner, inbox);
  return drafts.filter((draft) => draft.tabOnly || isUnsentDraft(draft));
}
