import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import type { ParsedEmail } from "../email-parser";
import { jsonList } from "../inbox-permissions";
import { citedIdsOf } from "../messages/thread-key";
import { queryBudgetLeft } from "../query-budget";
import { filesAsJunk, loadInboundRules, matchRules } from "../rules/evaluate";
import { scoreInbound } from "../spam/filter";
import { batchSql } from "./batch";
import { canOpenSql } from "./enabled";
import { citedLinkSql, citedPendingSql } from "./match";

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

/** A header's value in lowercase, without its RFC 5322 comments. */
function bare(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // A quoted pair (`\(`) is not a parenthesis.
  let text = value.replace(/\\./g, "");
  // Comments nest; a few passes strip any real one.
  for (let pass = 0; pass < 4; pass++) {
    const next = text.replace(/\([^()]*\)/g, " ");
    if (next === text) break;
    text = next;
  }
  return text.trim().toLowerCase();
}

/**
 * Values of `X-Autoreply` and `X-Autorespond` that do not say "automatic":
 * an explicit no, or nothing at all.
 */
const NOT_AUTOMATIC = new Set(["", "no", "false", "0", "off"]);

/**
 * True for mail a machine sent in answer to another message: an
 * out-of-office or other automatic reply, a bounce or a delivery report.
 * Such mail joins the case it cites without changing it, and opens none.
 *
 * Narrower than `isAutomatedInbound` on purpose. That one also matches list
 * mail, `no-reply@` senders and anything `Auto-Submitted`, which is right
 * for "never auto-answer this" but would keep a contact form, a monitoring
 * alert or a Google Group in front of the inbox from ever opening a case.
 * Here a missed request costs more than an extra case, so a header that
 * could be read either way counts as a person's mail.
 */
export function isAutoResponse(
  headers: Record<string, string>,
  senderAddress?: string,
): boolean {
  // RFC 3834: `auto-replied`, possibly with parameters after a semicolon.
  const autoSubmitted = bare(headerValue(headers, "auto-submitted"))
    ?.split(";", 1)[0]
    ?.trim();
  if (autoSubmitted === "auto-replied") return true;

  // A null return path marks a bounce or an automatic reply.
  if (bare(headerValue(headers, "return-path"))?.replace(/\s+/g, "") === "<>")
    return true;

  if (
    headerValue(headers, "content-type")
      ?.trim()
      .toLowerCase()
      .startsWith("multipart/report")
  ) {
    return true;
  }

  for (const name of ["x-autoreply", "x-autorespond"]) {
    const value = bare(headerValue(headers, name));
    if (value !== undefined && !NOT_AUTOMATIC.has(value)) return true;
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
  /** True when this call put the message in the case. */
  joined: boolean;
  /** True when this call opened the case for this message. */
  opened: boolean;
}

/**
 * Decides the case of a received message of an inbox with cases on: the case
 * of the nearest message it cites, else a new open one. Customer mail in an
 * existing case sets it Open, clears its snooze and raises its revision; an
 * automatic answer joins without changing anything, and opens no case (null).
 *
 * Each outcome is one D1 batch, and every write in it depends on the message
 * still being there, in this inbox, not junk and in no case. So a second call
 * changes nothing and returns the case the message is in, and a message
 * deleted or filed as junk a moment ago gets none. The batch also removes the
 * message's `case_pending` row: the decision is made. The caller decides
 * whether the message counts at all (live mail); see `ingestParsedEmail`.
 *
 * A write to a matched case also depends on the cited message still being
 * in it. If a teammate moved that message to a case of its own between the
 * match and the write, nothing is written and the match is made again, once
 * (`again`); after that the message keeps its `case_pending` row and the
 * hourly repair decides it.
 *
 * A message that cites one that is itself waiting for its case (a request
 * whose decision failed, or one taken out of Junk by an earlier call),
 * nearer than any cited message that is in a case, has that one decided
 * first, then is matched again. In any other order the two could end up in
 * different cases, and nothing joins two cases.
 *
 * That goes `MAX_WAITING_CHAIN` messages deep. A message at the end of a
 * longer chain is not decided, and neither is one that still cites a
 * waiting message after the first was decided: this throws, the message
 * keeps its `case_pending` row, and the hourly repair comes to them oldest
 * first. Messages that cite each other in a loop wait for each other once.
 * The caller makes sure the message has that row (`oweCase`).
 *
 * `attempt` is for the calls this function makes to itself, and for
 * `decidePending`.
 */
export async function recordCaseInbound(
  db: Db,
  input: CaseInboundInput,
  attempt: CaseAttempt = {},
): Promise<CaseInboundResult | null> {
  const { again = false, ahead = [], waited = false, alone = false } = attempt;
  const { emailId, receivedAt, now } = input;
  const inbox = input.inbox.trim().toLowerCase();
  const membership = sql`
    SELECT case_id FROM case_messages
    WHERE message_kind = 'received' AND message_id = ${emailId}`;
  const owed = sql`(
    EXISTS (SELECT 1 FROM emails WHERE id = ${emailId} AND recipient = ${inbox})
    AND NOT EXISTS (
      SELECT 1 FROM mailbox_message_state
      WHERE message_kind = 'received' AND message_id = ${emailId}
        AND spam_at IS NOT NULL)
    AND NOT EXISTS (${membership}))`;
  const join = (
    caseId: string,
    origin: "customer" | "auto_response",
    when: SQL,
  ): SQL =>
    sql`
      INSERT INTO case_messages
        (case_id, message_kind, message_id, origin, message_at, created_at)
      SELECT ${caseId}, 'received', ${emailId}, ${origin}, ${receivedAt}, ${now}
      WHERE ${when}
      ON CONFLICT (message_kind, message_id) DO NOTHING`;
  // Runs a batch that ends with the join and the removal of the pending
  // row (`decided`). The message's case is `caseId` if the join took; else
  // whatever case it is in, if any.
  const settle = async (
    caseId: string,
    opened: boolean,
    statements: SQL[],
    decided = sql`DELETE FROM case_pending WHERE email_id = ${emailId}`,
  ): Promise<CaseInboundResult | null> => {
    const results = await batchSql(db, [...statements, decided]);
    const joined = results[statements.length - 1]?.meta?.changes ?? 0;
    if (joined > 0) return { caseId, joined: true, opened };
    const [row] = await db.all<{ case_id: string }>(membership);
    return row ? { caseId: row.case_id, joined: false, opened: false } : null;
  };

  let matched: string | null = null;
  // The cited message's `case_messages` row: the one that names `matched`.
  let link: number | null = null;
  // A cited message whose own case is still to be decided, nearer than the
  // one that matched.
  let waits: string | null = null;
  if (input.citedIds.length > 0) {
    const pending = alone
      ? sql`NULL`
      : citedPendingSql(inbox, input.citedIds, [emailId, ...ahead]);
    const [found] = await db.all<{
      joined: string | null;
      matched: string | null;
      link: number | null;
      waits: string | null;
    }>(
      sql`SELECT (${membership}) AS joined, m.case_id AS matched, m.id AS link,
                 ${pending} AS waits
          FROM (SELECT 1) one
          LEFT JOIN case_messages m
            ON m.id = ${citedLinkSql(inbox, input.citedIds)}`,
    );
    if (found?.joined) {
      // In a case already, by an earlier call or by a teammate: decided.
      await dropCasePending(db, emailId);
      return { caseId: found.joined, joined: false, opened: false };
    }
    matched = found?.matched ?? null;
    link = found?.link ?? null;
    waits = found?.waits ?? null;
  }

  if (waits) {
    // What it answers comes first, then this message is matched again. If
    // something it cites still waits after that, or the chain is too long
    // to decide at once, it keeps waiting too.
    if (waited || ahead.length >= MAX_WAITING_CHAIN) {
      throw new Error(
        `message ${emailId} answers ${waits}, which still waits for its case`,
      );
    }
    const [first] = await pendingRows(db, sql`q.email_id = ${waits}`, 1);
    if (first) {
      await decidePending(db, first, now, {
        ahead: [...ahead, emailId],
        placed: attempt.placed,
      });
    }
    return recordCaseInbound(db, input, { ...attempt, waited: true });
  }

  if (matched) {
    // The cited message is still in the case that was matched.
    const still = sql`EXISTS (
      SELECT 1 FROM case_messages
      WHERE id = ${link} AND case_id = ${matched})`;
    const when = sql`${owed} AND ${still}`;
    const settled = await settle(
      matched,
      false,
      input.autoResponse
        ? [
            sql`
              UPDATE cases SET
                last_message_at = MAX(last_message_at, ${receivedAt}),
                updated_at = ${now}
              WHERE id = ${matched} AND ${when}`,
            join(matched, "auto_response", when),
          ]
        : [
            // The events read the case as it was, so they come before its
            // update.
            sql`
              INSERT INTO case_events
                (case_id, type, from_value, to_value, origin, message_kind,
                 message_id, dedupe_key, created_at)
              SELECT id, 'customer_replied', status, 'open', 'customer',
                     'received', ${emailId},
                     ${`customer_replied:${emailId}`}, ${now}
              FROM cases WHERE id = ${matched} AND ${when}
              ON CONFLICT (dedupe_key) DO NOTHING`,
            sql`
              INSERT INTO case_events
                (case_id, type, from_value, origin, message_kind, message_id,
                 dedupe_key, created_at)
              SELECT id, 'unsnoozed', CAST(snoozed_until AS TEXT), 'customer',
                     'received', ${emailId}, ${`unsnoozed:${emailId}`}, ${now}
              FROM cases
              WHERE id = ${matched} AND snoozed_until > ${now} AND ${when}
              ON CONFLICT (dedupe_key) DO NOTHING`,
            sql`
              UPDATE cases SET
                status = 'open',
                status_changed_at = CASE
                  WHEN status = 'open' THEN status_changed_at
                  ELSE ${receivedAt} END,
                revision = revision + 1,
                snoozed_until = NULL,
                last_message_at = MAX(last_message_at, ${receivedAt}),
                updated_at = ${now}
              WHERE id = ${matched} AND ${when}`,
            join(matched, "customer", when),
          ],
      // A match that no longer holds decides nothing: the row stays.
      sql`DELETE FROM case_pending WHERE email_id = ${emailId} AND ${still}`,
    );
    // No case: the message is gone or junk by now, or the cited message was
    // moved. Matching again tells which, and finds the case it moved to.
    if (settled || again) return settled;
    return recordCaseInbound(db, input, { ...attempt, again: true });
  }

  if (input.autoResponse) {
    // A machine's answer to nothing we know: no case is owed.
    await dropCasePending(db, emailId);
    return null;
  }

  const caseId = nanoid();
  // What a rule asked for this case while the message had none, read from
  // its pending row: an owner who can still open the inbox, and a snooze
  // that has not run out.
  const ruleOwner = sql`(
    SELECT q.rule_owner_id FROM case_pending q
    WHERE q.email_id = ${emailId}
      AND ${canOpenSql(sql`q.rule_owner_id`, sql`${inbox}`)})`;
  const ruleSnooze = sql`(
    SELECT q.rule_snoozed_until FROM case_pending q
    WHERE q.email_id = ${emailId} AND q.rule_snoozed_until > ${now})`;
  return settle(caseId, true, [
    sql`
      INSERT INTO cases
        (id, inbox, status, status_changed_at, revision, last_message_at,
         assigned_user_id, assigned_at, snoozed_until, created_at, updated_at)
      SELECT ${caseId}, ${inbox}, 'open', ${receivedAt}, 1, ${receivedAt},
             ${ruleOwner}, CASE WHEN ${ruleOwner} IS NOT NULL THEN ${now} END,
             ${ruleSnooze}, ${now}, ${now}
      WHERE ${owed}`,
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, message_kind, message_id,
         dedupe_key, created_at)
      SELECT ${caseId}, 'created', 'open', 'customer', 'received', ${emailId},
             ${`created:${emailId}`}, ${now}
      WHERE ${owed}
      ON CONFLICT (dedupe_key) DO NOTHING`,
    // The case exists only if this call opened it, so these two write
    // nothing on a second call.
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, message_kind, message_id,
         dedupe_key, created_at)
      SELECT id, 'assigned', assigned_user_id, 'rule', 'received', ${emailId},
             ${`assigned:${emailId}`}, ${now}
      FROM cases WHERE id = ${caseId} AND assigned_user_id IS NOT NULL
      ON CONFLICT (dedupe_key) DO NOTHING`,
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, message_kind, message_id,
         dedupe_key, created_at)
      SELECT id, 'snoozed', CAST(snoozed_until AS TEXT), 'rule', 'received',
             ${emailId}, ${`snoozed:${emailId}`}, ${now}
      FROM cases WHERE id = ${caseId} AND snoozed_until IS NOT NULL
      ON CONFLICT (dedupe_key) DO NOTHING`,
    join(caseId, "customer", owed),
  ]);
}

/** How one decision was reached, for the decisions it leads to. */
interface CaseAttempt {
  /** The match was made again after the cited message moved. */
  again?: boolean;
  /**
   * The messages waiting on this decision, each citing the next. None of
   * them is waited for in turn, which ends a loop of messages that cite
   * each other.
   */
  ahead?: string[];
  /** The cited message that waited has been decided: matched again. */
  waited?: boolean;
  /** Decided without waiting for any cited message (`MAX_WAITING_TRIES`). */
  alone?: boolean;
  /** Collects the waiting messages put in a case (`decidePending`). */
  placed?: PlacedMessage[];
}

type PlacedMessage = { id: string; inbox: string; caseId: string };

/**
 * How many waiting messages, each citing the next, are decided ahead of the
 * one that cites them. It bounds the queries of one decision.
 */
const MAX_WAITING_CHAIN = 3;
/**
 * After this many failed attempts a waiting message is decided without
 * waiting for the one it cites. A chain or a loop that cannot be decided in
 * order then ends in cases apart, not in mail that never gets one.
 */
const MAX_WAITING_TRIES = 3;

/**
 * Puts a stored message on the list of those whose case is still to be
 * decided, for the caller that decides it next. Mail the junk policy lets
 * through gets its row with the message (`storeReceivedMessage`).
 */
export async function oweCase(
  db: Db,
  emailId: string,
  now: number,
): Promise<void> {
  await db.run(sql`
    INSERT INTO case_pending (email_id, created_at) VALUES (${emailId}, ${now})
    ON CONFLICT (email_id) DO NOTHING`);
}

/**
 * The same, with what a rule asked for the case while the message had
 * none: the owner and the snooze go to the case the message opens
 * (`recordCaseInbound`). A message that is in a case by now gets no row:
 * this returns false, and the caller gives the case what was asked.
 */
export async function oweCaseWithWish(
  db: Db,
  emailId: string,
  now: number,
  wish: { ownerId: string | null; snoozedUntil: number | null },
): Promise<boolean> {
  const result = await db.run(sql`
    INSERT INTO case_pending
      (email_id, rule_owner_id, rule_snoozed_until, created_at)
    SELECT ${emailId}, ${wish.ownerId}, ${wish.snoozedUntil}, ${now}
    WHERE NOT EXISTS (
      SELECT 1 FROM case_messages
      WHERE message_kind = 'received' AND message_id = ${emailId})
    ON CONFLICT (email_id) DO UPDATE SET
      rule_owner_id = excluded.rule_owner_id,
      rule_snoozed_until = excluded.rule_snoozed_until`);
  return (result.meta?.changes ?? 0) > 0;
}

/** Ends a message's wait for a case when none is owed. */
async function dropCasePending(db: Db, emailId: string): Promise<void> {
  await db.run(sql`DELETE FROM case_pending WHERE email_id = ${emailId}`);
}

type PendingRow = {
  id: string;
  inbox: string;
  in_reply_to: string | null;
  references_header: string | null;
  raw_headers: string | null;
  received_at: number;
  sender: string | null;
  cases_on: number | null;
  tries: number;
};

/**
 * How far back in the queue one failed attempt puts a message. Sorting by
 * failures first would leave it behind every newer message for ever.
 */
const RETRY_DELAY_SECONDS = 60 * 60;

/**
 * The waiting messages `where` selects, with what deciding one needs: those
 * waiting longest first, or (`byMail`) the oldest mail first. Either way
 * mail waiting equally long comes in the order it was received, so that an
 * answer finds the case of what it answers.
 */
function pendingRows(
  db: Db,
  where: SQL,
  limit: number,
  byMail = false,
): Promise<PendingRow[]> {
  const waiting = byMail
    ? sql``
    : sql`q.created_at + q.tries * ${RETRY_DELAY_SECONDS},`;
  return db.all<PendingRow>(sql`
    SELECT e.id, e.recipient AS inbox, e.in_reply_to, e.references_header,
           e.raw_headers, e.received_at, p.email AS sender, q.tries,
           (SELECT 1 FROM sender_identities s
            WHERE lower(trim(s.email)) = e.recipient
              AND s.cases_since IS NOT NULL) AS cases_on
    FROM case_pending q
    JOIN emails e ON e.id = q.email_id
    LEFT JOIN people p ON p.id = e.person_id
    WHERE ${where}
    ORDER BY ${waiting} e.received_at, e.rowid
    LIMIT ${limit}`);
}

/**
 * Decides a waiting message from its stored row. The inbox's junk policy is
 * not read again: a message is put on the list only once the policy let it
 * through, read from the whole message when it came in (the inbound handler,
 * `oweStoredMessageCase`). So a rule added since, or a filter trained since,
 * takes no case away. Junk by its state still gets none (`recordCaseInbound`).
 *
 * A message this puts in a case is added to `attempt.placed`, whether it is
 * the one asked for or one decided ahead of it.
 */
async function decidePending(
  db: Db,
  row: PendingRow,
  now: number,
  attempt: CaseAttempt = {},
): Promise<CaseInboundResult | null> {
  if (!row.cases_on) {
    // Cases were turned off for the inbox since.
    await dropCasePending(db, row.id);
    return null;
  }
  let headers: Record<string, string> = {};
  try {
    headers = JSON.parse(row.raw_headers ?? "{}") ?? {};
  } catch {
    // Unreadable headers: treated as a person's mail.
  }
  const result = await recordCaseInbound(
    db,
    {
      inbox: row.inbox,
      emailId: row.id,
      citedIds: citedIdsOf(row.in_reply_to, row.references_header),
      receivedAt: row.received_at,
      now,
      autoResponse: isAutoResponse(headers, row.sender ?? undefined),
    },
    { ...attempt, alone: row.tries >= MAX_WAITING_TRIES },
  );
  if (result?.joined) {
    attempt.placed?.push({
      id: row.id,
      inbox: row.inbox,
      caseId: result.caseId,
    });
  }
  return result;
}

/**
 * Whether one of the inbox's rules would file the message as junk, read as
 * the inbound handler reads them: from the whole parsed message, with the
 * learning filter's score. Nothing is filed and no rule runs.
 *
 * Throws when the rules or the filter cannot be read. The inbound handler
 * goes on without them, because it must not lose the mail; here the mail is
 * stored already, and a sync stops at a message that throws and meets it
 * again at its next run. Deciding without the policy would give junk a case
 * for good.
 */
async function ruleFilesAsJunk(
  db: Db,
  inbox: string,
  parsed: ParsedEmail,
): Promise<boolean> {
  const candidates = await loadInboundRules(db, inbox);
  if (candidates.length === 0) return false;
  const message = {
    fromAddress: parsed.from.address.trim().toLowerCase(),
    subject: parsed.subject,
    bodyText: parsed.bodyText,
    bodyHtml: parsed.bodyHtml,
    hasAttachments: parsed.attachments.length > 0,
  };
  return filesAsJunk(
    matchRules(candidates, {
      ...message,
      spamScore: parsed.spamScore,
      spamProbability: await scoreInbound(db, inbox, message),
      headers: parsed.headers,
    }),
  );
}

/** Live mail a mailbox sync found already stored. */
export interface StoredLiveMail {
  /** The stored message, `emails.id`. */
  emailId: string;
  /** Canonical (lowercased) inbox address. */
  inbox: string;
  /** The mailbox's own id of the message, which the stored row must carry. */
  provider: { kind: "gmail" | "outlook"; id: string };
  /**
   * The message as the sync parsed it, for the inbox's rules: the stored
   * copy of an imported message has only the start of a long body.
   */
  parsed: ParsedEmail;
  now: number;
}

/**
 * For a mailbox sync that meets, as live mail, a message the one-year import
 * stored first. The import's window ends when it first runs, which is after
 * live sync began, so both reach the mail from in between; the import stores
 * it as history, without a case, and the sync then drops it as a duplicate.
 * Live mail of an inbox with cases on is owed a case whoever stored it.
 *
 * A case is owed when cases are on, the message was received since, is the
 * mailbox's own message (an unrelated import can share a Message-ID), is in
 * no case and is not junk. History skips the inbox's junk policy, so it is
 * applied here for the case alone: the spam threshold, and a rule that would
 * file the message as junk (`ruleFilesAsJunk`).
 *
 * "Received since" is what keeps a mailbox that lists its old mail again
 * from opening a case for each. Live mail stored by the handler has no such
 * test: mail that reaches Postyard after cases were turned on gets a case
 * even if it reached the mailbox a little before.
 *
 * The message is put on the pending list and decided at once; if deciding
 * fails, the hourly repair does it. If the policy itself cannot be read,
 * this throws and the sync comes back to the message. A message listed again
 * that was decided "none" (junk by the policy, or a machine's answer to
 * nothing we know) is decided again, which is a few queries for the few
 * messages a sync ever lists twice.
 */
export async function oweStoredMessageCase(
  db: Db,
  mail: StoredLiveMail,
): Promise<void> {
  const { emailId, parsed, now } = mail;
  const inbox = mail.inbox.trim().toLowerCase();
  const providerId =
    mail.provider.kind === "gmail"
      ? sql`e.gmail_message_id`
      : sql`e.outlook_message_id`;
  const owed = sql`
    FROM emails e
    JOIN sender_identities s ON lower(trim(s.email)) = e.recipient
    WHERE e.id = ${emailId}
      AND e.recipient = ${inbox}
      AND ${providerId} = ${mail.provider.id}
      AND s.cases_since IS NOT NULL
      AND e.received_at >= s.cases_since
      AND NOT (s.spam_threshold IS NOT NULL AND e.spam_score IS NOT NULL
               AND e.spam_score >= s.spam_threshold)
      AND NOT EXISTS (
        SELECT 1 FROM case_messages cm
        WHERE cm.message_kind = 'received' AND cm.message_id = e.id)
      AND NOT EXISTS (
        SELECT 1 FROM mailbox_message_state m
        WHERE m.message_kind = 'received' AND m.message_id = e.id
          AND m.spam_at IS NOT NULL)`;
  const [candidate] = await db.all<{ found: number }>(
    sql`SELECT 1 AS found ${owed}`,
  );
  if (!candidate) return;
  if (await ruleFilesAsJunk(db, inbox, parsed)) return;

  const added = await db.run(sql`
    INSERT INTO case_pending (email_id, created_at)
    SELECT e.id, ${now} ${owed}
    ON CONFLICT (email_id) DO NOTHING`);
  if ((added.meta?.changes ?? 0) === 0) return;
  try {
    const [row] = await pendingRows(db, sql`q.email_id = ${emailId}`, 1);
    if (row) await decidePending(db, row, now);
  } catch (error) {
    console.warn(
      `[cases] the case of stored message ${emailId} is left to the hourly repair:`,
      error,
    );
  }
}

/**
 * Decides at once the case of messages just put on the pending list (mail a
 * teammate took out of Junk), oldest mail first so that an answer finds the
 * case of what it answers. At most one repair batch; what is left, or
 * fails, is the hourly repair's.
 */
export async function decidePendingNow(
  db: Db,
  emailIds: string[],
  now: number,
): Promise<void> {
  if (emailIds.length === 0) return;
  const rows = await pendingRows(
    db,
    sql`q.email_id IN ${jsonList(emailIds)}`,
    REPAIR_BATCH,
    true,
  );
  for (const row of rows) {
    try {
      await decidePending(db, row, now);
    } catch (error) {
      console.warn(
        `[cases] the case of message ${row.id} is left to the hourly repair:`,
        error,
      );
    }
  }
}

/** Mail this recent may still be in the inbound handler. */
const REPAIR_GRACE_SECONDS = 10 * 60;
/**
 * Messages put in a case per run. Each takes three or four queries, and a
 * run stops once it has placed this many, those decided ahead of their turn
 * included (`MAX_WAITING_CHAIN` for one message at most). A message that
 * fails costs up to those of the chain it read. A Worker invocation may run
 * 1,000 D1 queries, shared by the whole cron chain.
 */
const REPAIR_BATCH = 25;
/**
 * The most queries one message takes: itself and `MAX_WAITING_CHAIN` more
 * ahead of it, each read, matched and written.
 */
const REPAIR_QUERIES = 20;

/**
 * Decides the case of every message the inbound handler stored and did not
 * finish: the `case_pending` rows older than ten minutes. The handler writes
 * that row with the message and removes it with the decision, so a crash in
 * between (the redelivery is then dropped as a duplicate) leaves one behind.
 * It writes none for a message the inbox's junk policy files as junk, so
 * every row here is a message that policy let through (`decidePending`).
 *
 * At most 25 a run (fewer when the hourly job is short of queries), oldest
 * first, where each failed attempt counts as an hour
 * of age less: a message that keeps failing moves back and never holds up
 * the others, and one that failed once is not left behind newer mail for
 * ever. Nothing ages out: a row stays until it is decided or its message is
 * deleted. One query when there is nothing to do, which is every run that
 * follows a healthy hour. Returns how many messages it put in a case, those
 * decided ahead of the message that answers them included; each is logged,
 * because none should be found.
 */
export async function repairMissingCases(db: Db, now: number): Promise<number> {
  const rows = await pendingRows(
    db,
    sql`q.created_at <= ${now - REPAIR_GRACE_SECONDS}`,
    REPAIR_BATCH,
  );

  const placed: PlacedMessage[] = [];
  let logged = 0;
  for (const row of rows) {
    // Messages decided ahead of their turn count: the rest waits a run.
    if (placed.length >= REPAIR_BATCH) break;
    if (queryBudgetLeft() < REPAIR_QUERIES) break;
    try {
      await decidePending(db, row, now, { placed });
    } catch (error) {
      console.error(`[cases] repair failed for message ${row.id}:`, error);
      try {
        await db.run(
          sql`UPDATE case_pending SET tries = tries + 1
              WHERE email_id = ${row.id}`,
        );
      } catch {
        // Tried again first at the next run, which is no worse.
      }
    }
    // A message decided ahead of this one stays decided if this one failed.
    for (; logged < placed.length; logged++) {
      const message = placed[logged]!;
      console.warn(
        `[cases] repaired: message ${message.id} of ${message.inbox} had no case, now in ${message.caseId}`,
      );
    }
  }
  return placed.length;
}
