import { eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { appSettings } from "../../db/app-settings.schema";
import { citedIdsOf } from "../messages/thread-key";
import { batchSql } from "./batch";
import { findCitedCase } from "./match";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

function headerValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * True for mail a machine sent in answer to another message: an
 * out-of-office or other automatic reply, a bounce or a delivery report.
 * Such mail joins the case it cites without changing it, and opens none.
 *
 * Narrower than `isAutomatedInbound` on purpose. That one also matches list
 * mail, `no-reply@` senders and anything `Auto-Submitted`, which is right
 * for "never auto-answer this" but would keep a contact form, a monitoring
 * alert or a Google Group in front of the inbox from ever opening a case.
 * Here a missed request costs more than an extra case.
 */
export function isAutoResponse(
  headers: Record<string, string>,
  senderAddress?: string,
): boolean {
  // RFC 3834: `auto-replied`, possibly with parameters after a semicolon.
  const autoSubmitted = headerValue(headers, "auto-submitted")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (autoSubmitted === "auto-replied") return true;

  // A null return path marks a bounce or an automatic reply.
  if (headerValue(headers, "return-path")?.trim() === "<>") return true;

  if (
    headerValue(headers, "content-type")
      ?.trim()
      .toLowerCase()
      .startsWith("multipart/report")
  ) {
    return true;
  }

  if (
    headerValue(headers, "x-autoreply") !== undefined ||
    headerValue(headers, "x-autorespond") !== undefined
  ) {
    return true;
  }

  const localPart = senderAddress
    ?.trim()
    .toLowerCase()
    .split("@", 1)[0]
    ?.split("+", 1)[0];
  return localPart === "mailer-daemon" || localPart === "postmaster";
}

export interface CaseInboundInput {
  /** Canonical (lowercased) inbox address. */
  inbox: string;
  /** The stored message, `emails.id`. */
  emailId: string;
  /** The Message-IDs it cites, nearest first (`citedIdsOf`). */
  citedIds: string[];
  receivedAt: number;
  now: number;
  /** `isAutoResponse` of the message. */
  autoResponse: boolean;
}

export interface CaseInboundResult {
  caseId: string;
  /** True when this call opened the case for this message. */
  opened: boolean;
}

/**
 * Puts a received message of an inbox with cases on into its case: the case
 * of the nearest message it cites, else a new open one. Customer mail in an
 * existing case sets it Open, clears its snooze and raises its revision; an
 * automatic answer joins without changing anything, and opens no case (null).
 *
 * Each outcome is one D1 batch whose writes all depend on the message not
 * being in a case yet, so a second call for the same message changes nothing
 * and returns the case it is in. The caller decides whether the message
 * counts at all (live, not junk); see `ingestParsedEmail`.
 */
export async function recordCaseInbound(
  db: Db,
  input: CaseInboundInput,
): Promise<CaseInboundResult | null> {
  const { emailId, receivedAt, now } = input;
  const inbox = input.inbox.trim().toLowerCase();
  const joined = sql`EXISTS (
    SELECT 1 FROM case_messages
    WHERE message_kind = 'received' AND message_id = ${emailId})`;
  const caseOf = async (): Promise<string | null> => {
    const [row] = await db.all<{ case_id: string }>(sql`
      SELECT case_id FROM case_messages
      WHERE message_kind = 'received' AND message_id = ${emailId}`);
    return row?.case_id ?? null;
  };
  const join = (caseId: string, origin: "customer" | "auto_response"): SQL =>
    sql`
      INSERT INTO case_messages
        (case_id, message_kind, message_id, origin, created_at)
      VALUES (${caseId}, 'received', ${emailId}, ${origin}, ${now})
      ON CONFLICT (message_kind, message_id) DO NOTHING`;

  const already = await caseOf();
  if (already) return { caseId: already, opened: false };

  const matched = await findCitedCase(db, inbox, input.citedIds);
  if (matched) {
    if (input.autoResponse) {
      await batchSql(db, [
        sql`
          UPDATE cases SET
            last_message_at = MAX(last_message_at, ${receivedAt}),
            updated_at = ${now}
          WHERE id = ${matched} AND NOT ${joined}`,
        join(matched, "auto_response"),
      ]);
      return { caseId: matched, opened: false };
    }
    await batchSql(db, [
      // The events read the case as it was, so they come before its update.
      sql`
        INSERT INTO case_events
          (case_id, type, from_value, to_value, origin, message_kind,
           message_id, dedupe_key, created_at)
        SELECT id, 'customer_replied', status, 'open', 'customer', 'received',
               ${emailId}, ${`customer_replied:${emailId}`}, ${now}
        FROM cases WHERE id = ${matched} AND NOT ${joined}
        ON CONFLICT (dedupe_key) DO NOTHING`,
      sql`
        INSERT INTO case_events
          (case_id, type, from_value, origin, message_kind, message_id,
           dedupe_key, created_at)
        SELECT id, 'unsnoozed', CAST(snoozed_until AS TEXT), 'customer',
               'received', ${emailId}, ${`unsnoozed:${emailId}`}, ${now}
        FROM cases
        WHERE id = ${matched} AND snoozed_until > ${now} AND NOT ${joined}
        ON CONFLICT (dedupe_key) DO NOTHING`,
      sql`
        UPDATE cases SET
          status = 'open',
          status_changed_at = CASE
            WHEN status = 'open' THEN status_changed_at ELSE ${receivedAt} END,
          revision = revision + 1,
          snoozed_until = NULL,
          last_message_at = MAX(last_message_at, ${receivedAt}),
          updated_at = ${now}
        WHERE id = ${matched} AND NOT ${joined}`,
      join(matched, "customer"),
    ]);
    return { caseId: matched, opened: false };
  }

  if (input.autoResponse) return null;

  const caseId = nanoid();
  const results = await batchSql(db, [
    sql`
      INSERT INTO cases
        (id, inbox, status, status_changed_at, revision, last_message_at,
         created_at, updated_at)
      SELECT ${caseId}, ${inbox}, 'open', ${receivedAt}, 1, ${receivedAt},
             ${now}, ${now}
      WHERE NOT ${joined}`,
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, message_kind, message_id,
         dedupe_key, created_at)
      SELECT ${caseId}, 'created', 'open', 'customer', 'received', ${emailId},
             ${`created:${emailId}`}, ${now}
      WHERE NOT ${joined}
      ON CONFLICT (dedupe_key) DO NOTHING`,
    join(caseId, "customer"),
  ]);
  if ((results[2]?.meta?.changes ?? 0) > 0) return { caseId, opened: true };
  // A concurrent call put the message in a case first.
  const actual = await caseOf();
  return actual ? { caseId: actual, opened: false } : null;
}

/** How far back the hourly repair looks for a message without a case. */
const REPAIR_WINDOW_SECONDS = 48 * 60 * 60;
/** Mail this recent may still be in the inbound handler. */
const REPAIR_GRACE_SECONDS = 10 * 60;
/**
 * Messages looked at per run, at most four statements each: a Worker
 * invocation may run 1,000 D1 queries, shared by the whole cron chain.
 */
const REPAIR_BATCH = 25;
/** `app_settings` key: the last message the repair looked at. */
const REPAIR_CURSOR_KEY = "cases_repair_cursor";
/** Sorts after every message id. */
const LAST_ID = "\uffff";

type RepairCursor = { at: number; id: string };

function parseCursor(value: string | null | undefined): RepairCursor | null {
  try {
    const parsed = JSON.parse(value ?? "null") as Partial<RepairCursor> | null;
    return parsed &&
      typeof parsed.at === "number" &&
      typeof parsed.id === "string"
      ? { at: parsed.at, id: parsed.id }
      : null;
  } catch {
    return null;
  }
}

/**
 * Opens the case the inbound handler owed and did not record: a live
 * message of an inbox with cases on, received since they were turned on and
 * in the last 48 hours, that is not junk and is in no case. The handler
 * records the case after storing the message, so a crash between the two
 * (the redelivery is then dropped as a duplicate) would otherwise lose the
 * request.
 *
 * Each message is looked at once, oldest first, at most 25 a run: a cursor
 * in `app_settings` remembers the last one, so mail that is owed no case (an
 * automatic answer to nothing we know) is not read again every hour. A
 * message that fails stops the run and is tried again at the next, until it
 * is 48 hours old. Returns how many messages it put in a case; each is
 * logged, because none should be found.
 */
export async function repairMissingCases(db: Db, now: number): Promise<number> {
  const [anyInbox] = await db.all<{ found: number }>(
    sql`SELECT 1 AS found FROM sender_identities
        WHERE cases_since IS NOT NULL LIMIT 1`,
  );
  if (!anyInbox) return 0;

  const [saved] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, REPAIR_CURSOR_KEY))
    .limit(1);
  const floor = now - REPAIR_WINDOW_SECONDS;
  const until = now - REPAIR_GRACE_SECONDS;
  let cursor = parseCursor(saved?.value) ?? { at: floor, id: "" };
  if (cursor.at < floor) cursor = { at: floor, id: "" };

  const rows = await db.all<{
    id: string;
    inbox: string;
    in_reply_to: string | null;
    references_header: string | null;
    raw_headers: string | null;
    received_at: number;
    sender: string | null;
  }>(
    // Live mail only (`created_at = received_at`, no import job): history is
    // stored at its own date, an import under its job. CROSS JOIN keeps the
    // few inboxes outside and the `(recipient, received_at)` index inside.
    sql`
      SELECT e.id, e.recipient AS inbox, e.in_reply_to, e.references_header,
             e.raw_headers, e.received_at, p.email AS sender
      FROM sender_identities s
      CROSS JOIN emails e
      LEFT JOIN people p ON p.id = e.person_id
      WHERE s.cases_since IS NOT NULL
        AND e.recipient = lower(trim(s.email))
        AND e.received_at >= s.cases_since
        AND e.received_at >= ${cursor.at}
        AND e.received_at <= ${until}
        AND (e.received_at, e.id) > (${cursor.at}, ${cursor.id})
        AND e.created_at = e.received_at
        AND e.import_job_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM case_messages cm
          WHERE cm.message_kind = 'received' AND cm.message_id = e.id)
        AND NOT EXISTS (
          SELECT 1 FROM mailbox_message_state m
          WHERE m.message_kind = 'received' AND m.message_id = e.id
            AND m.spam_at IS NOT NULL)
      ORDER BY e.received_at, e.id
      LIMIT ${REPAIR_BATCH}`,
  );

  let repaired = 0;
  let failed = false;
  for (const row of rows) {
    let headers: Record<string, string> = {};
    try {
      headers = JSON.parse(row.raw_headers ?? "{}") ?? {};
    } catch {
      // Unreadable headers: treated as a person's mail.
    }
    try {
      const result = await recordCaseInbound(db, {
        inbox: row.inbox,
        emailId: row.id,
        citedIds: citedIdsOf(row.in_reply_to, row.references_header),
        receivedAt: row.received_at,
        now,
        autoResponse: isAutoResponse(headers, row.sender ?? undefined),
      });
      if (result) {
        repaired++;
        console.warn(
          `[cases] repaired: message ${row.id} of ${row.inbox} had no case, now in ${result.caseId}`,
        );
      }
    } catch (error) {
      console.error(`[cases] repair failed for message ${row.id}:`, error);
      failed = true;
      break;
    }
    cursor = { at: row.received_at, id: row.id };
  }
  // Nothing left up to `until`: the next run starts after it.
  if (!failed && rows.length < REPAIR_BATCH)
    cursor = { at: until, id: LAST_ID };

  const value = JSON.stringify(cursor);
  await db
    .insert(appSettings)
    .values({ key: REPAIR_CURSOR_KEY, value, updatedAt: now })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: now },
    });
  return repaired;
}
