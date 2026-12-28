import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { drafts } from "../db/drafts.schema";
import { sha256Hex } from "./send-idempotency";

export type DraftCcEntry = {
  email: string;
  name?: string | null;
};

export type DraftUpsertInput = {
  id?: string;
  contextKey: string;
  fromAddress?: string;
  to?: string;
  cc?: DraftCcEntry[];
  subject?: string;
  bodyHtml?: string;
  bodyText?: string;
  replyToEmailId?: string | null;
};

export async function getDraft(
  db: DrizzleD1Database<any>,
  userId: string,
  contextKey: string,
): Promise<typeof drafts.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(drafts)
    .where(and(eq(drafts.userId, userId), eq(drafts.contextKey, contextKey)))
    .limit(1);
  return row ?? null;
}

/** Empty text is no value: '' and null compare equal after this. */
function textOrNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === "" ? null : value;
}

/** What the draft's columns hold for this input. */
function storedAs(input: DraftUpsertInput) {
  return {
    from: textOrNull(input.fromAddress?.trim().toLowerCase()),
    to: textOrNull(input.to),
    // `[]` is a Cc that somebody emptied; null is one that nobody chose, as in
    // a reply that the assistant drafted, which opens with the message's own.
    cc: input.cc ? JSON.stringify(input.cc) : null,
    subject: textOrNull(input.subject),
    html: textOrNull(input.bodyHtml),
    text: textOrNull(input.bodyText),
    replyTo: textOrNull(input.replyToEmailId),
  };
}

type DraftRow = typeof drafts.$inferSelect;

/** The Cc by its people: how it is written, or a missing name, is no change. */
function ccOf(json: string | null): string {
  try {
    const list = JSON.parse(json ?? "[]") as DraftCcEntry[];
    return JSON.stringify(list.map((c) => [c.email, c.name || null]));
  } catch {
    return json ?? "";
  }
}

/** Whether the draft holds this content. */
function holds(row: DraftRow, input: DraftUpsertInput): boolean {
  const want = storedAs(input);
  return (
    row.fromAddress === want.from &&
    row.toAddress === want.to &&
    ccOf(row.cc) === ccOf(want.cc) &&
    row.subject === want.subject &&
    row.bodyHtml === want.html &&
    row.bodyText === want.text &&
    row.replyToEmailId === want.replyTo
  );
}

/** The draft is still what was read: no save landed since. */
const unchanged = (row: DraftRow) => sql`
  ${drafts.updatedAt} = ${row.updatedAt}
  AND ${drafts.fromAddress} IS ${row.fromAddress}
  AND ${drafts.toAddress} IS ${row.toAddress}
  AND ${drafts.cc} IS ${row.cc}
  AND ${drafts.subject} IS ${row.subject}
  AND ${drafts.bodyHtml} IS ${row.bodyHtml}
  AND ${drafts.bodyText} IS ${row.bodyText}
  AND ${drafts.replyToEmailId} IS ${row.replyToEmailId}`;

/** Names what the draft holds now, for a send that is made from it. */
export function draftVersion(row: DraftRow): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      row.id,
      row.updatedAt,
      row.fromAddress,
      row.toAddress,
      row.cc,
      row.subject,
      row.bodyHtml,
      row.bodyText,
      row.replyToEmailId,
    ]),
  );
}

/** The draft, when it is that version. */
export async function draftAt(
  db: DrizzleD1Database<any>,
  userId: string,
  { contextKey, version }: { contextKey: string; version: string },
): Promise<DraftRow | null> {
  const row = await getDraft(db, userId, contextKey);
  return row && (await draftVersion(row)) === version ? row : null;
}

/** The statement that deletes the draft while it is as it was read. */
export const deleteUnchanged = (db: DrizzleD1Database<any>, row: DraftRow) =>
  db.delete(drafts).where(and(eq(drafts.id, row.id), unchanged(row)));

/**
 * Deletes the draft only while it still is exactly this version. Its text is
 * compared too: `updated_at` is in whole seconds, and a slot can be saved
 * twice within one.
 */
export async function deleteDraftVersion(
  db: DrizzleD1Database<any>,
  userId: string,
  version: DraftUpsertInput & { updatedAt: number },
) {
  const row = await getDraft(db, userId, version.contextKey);
  if (!row || row.updatedAt !== version.updatedAt || !holds(row, version))
    return [];
  return deleteUnchanged(db, row).returning({
    jmapDraftId: drafts.jmapDraftId,
    userId: drafts.userId,
  });
}

/**
 * Saves the draft only while the slot holds the version that this text
 * replaces (null: no draft). The same text there already is fine too: a save
 * whose answer was lost. Null when another text is there: nothing is written.
 */
export async function replaceDraft(
  db: DrizzleD1Database<any>,
  userId: string,
  input: DraftUpsertInput,
  replaces: DraftUpsertInput | null,
): Promise<DraftRow | null> {
  const row = await getDraft(db, userId, input.contextKey);
  if (
    row ? !holds(row, input) && !(replaces && holds(row, replaces)) : replaces
  )
    return null;
  return upsertDraft(db, userId, input, row);
}

export async function upsertDraft(
  db: DrizzleD1Database<any>,
  userId: string,
  input: DraftUpsertInput,
): Promise<DraftRow>;
/** With `over`, only while that is what is stored; null when it is not. */
export async function upsertDraft(
  db: DrizzleD1Database<any>,
  userId: string,
  input: DraftUpsertInput,
  over: DraftRow | null,
): Promise<DraftRow | null>;
export async function upsertDraft(
  db: DrizzleD1Database<any>,
  userId: string,
  input: DraftUpsertInput,
  over?: DraftRow | null,
): Promise<DraftRow | null> {
  const now = Math.floor(Date.now() / 1000);
  // Normalised ('' stores as null), so a save that repeats what the
  // draft already holds changes nothing.
  const row = storedAs(input);

  // Shared drafts: `dirty` (the next publish makes a new JMAP revision) only
  // when a field really changed, so opening and closing a draft, or a save
  // with the same values, makes no revision. One statement: `drafts.*` is
  // the old row, `excluded.*` the new values.
  const onlyOver =
    over === undefined
      ? sql``
      : over
        ? sql`WHERE ${unchanged(over)}`
        : sql`WHERE 0`;
  const { meta } = await db.run(sql`
    INSERT INTO drafts (id, user_id, context_key, from_address, to_address, cc, subject,
                        body_html, body_text, reply_to_email_id, dirty, created_at, updated_at)
    VALUES (${input.id ?? nanoid()}, ${userId}, ${input.contextKey}, ${row.from},
            ${row.to}, ${row.cc}, ${row.subject},
            ${row.html}, ${row.text},
            ${row.replyTo}, 1, ${now}, ${now})
    ON CONFLICT (user_id, context_key) DO UPDATE SET
      from_address = excluded.from_address,
      to_address = excluded.to_address,
      cc = excluded.cc,
      subject = excluded.subject,
      body_html = excluded.body_html,
      body_text = excluded.body_text,
      reply_to_email_id = excluded.reply_to_email_id,
      dirty = CASE WHEN drafts.from_address IS excluded.from_address
                    AND drafts.to_address IS excluded.to_address
                    AND NULLIF(drafts.cc, '[]') IS NULLIF(excluded.cc, '[]')
                    AND drafts.subject IS excluded.subject
                    AND drafts.body_html IS excluded.body_html
                    AND drafts.body_text IS excluded.body_text
                    AND drafts.reply_to_email_id IS excluded.reply_to_email_id
               THEN drafts.dirty ELSE 1 END,
      updated_at = excluded.updated_at
    ${onlyOver}
  `);
  if (over !== undefined && meta.changes === 0) return null;

  const saved = await getDraft(db, userId, input.contextKey);
  if (!saved) {
    throw new Error("Draft upsert did not return a row");
  }
  return saved;
}
