import type { Draft, DraftInput, SentDraft } from "@/lib/api";

/**
 * The server's drafts table for the tests of the composers: one row per slot,
 * a version is a whole second, and a save or a delete that names a version
 * leaves any other alone (worker/src/lib/drafts.ts).
 */
export function draftTable() {
  const rows = new Map<string, Draft>();
  /** The keys of the messages that the server accepted. */
  const sent = new Set<string>();
  let saves = 0;
  const content = ({ id: _i, updatedAt: _u, version: _v, ...row }: Draft) =>
    JSON.stringify(Object.entries(row).sort());
  const same = (a: Draft, b: Draft) => content(a) === content(b);

  const put = (input: DraftInput): Draft => {
    const row: Draft = {
      id: rows.get(input.contextKey)?.id ?? `row${++saves}`,
      contextKey: input.contextKey,
      fromAddress: input.fromAddress || null,
      toAddress: input.to || null,
      cc: input.cc?.length ? input.cc : null,
      subject: input.subject || null,
      bodyHtml: input.bodyHtml || null,
      bodyText: input.bodyText || null,
      replyToEmailId: input.replyToEmailId ?? null,
      updatedAt: Math.floor(Date.now() / 1000),
      version: `v${++saves}`,
    };
    rows.set(row.contextKey, row);
    return row;
  };
  return {
    rows,
    put,
    texts: () => [...rows.values()].map((row) => row.bodyText).sort(),
    fetchDraft: async (slot: string) => rows.get(slot) ?? null,
    fetchDraftList: async () => ({ drafts: [...rows.values()] }),
    /** The message is accepted: its draft goes, when it is that version. */
    accept: (send: { idempotencyKey?: string; draft?: SentDraft }) => {
      sent.add(send.idempotencyKey!);
      const { contextKey, version } = send.draft ?? {};
      if (contextKey && rows.get(contextKey)?.version === version)
        rows.delete(contextKey);
    },
    saveDraft: async ({ replaces, sentWith, ...input }: DraftInput) => {
      if (sentWith && sent.has(sentWith))
        throw Object.assign(new Error("This message was sent."), {
          status: 409,
          code: "MESSAGE_SENT",
        });
      const there = rows.get(input.contextKey);
      if (
        replaces !== undefined &&
        (there ? !replaces || !same(there, replaces) : replaces)
      )
        throw Object.assign(new Error("Another draft was saved there."), {
          status: 409,
          code: "DRAFT_CHANGED",
        });
      return put(input);
    },
    deleteDraft: async (slot: string, onlyIf?: Draft) => {
      const there = rows.get(slot);
      if (
        onlyIf &&
        there &&
        (there.updatedAt !== onlyIf.updatedAt || !same(there, onlyIf))
      )
        return false;
      return rows.delete(slot);
    },
  };
}
