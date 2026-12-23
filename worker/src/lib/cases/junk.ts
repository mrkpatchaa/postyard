// Junk and support cases (docs/cases.md). Mail that is junk when it comes
// in gets no case. This is what a junk mark made later does, whoever makes
// it (the web, the API, MCP, JMAP, the agent), since each goes through
// `setMailboxState`:
//
// - filing as junk the last customer message of a case that is outside Junk
//   resolves the case;
// - taking a customer message of such a case out of Junk puts the case back;
// - taking out of Junk a message that never got a case opens one, if it was
//   received since cases were turned on and is not imported mail.
//
// Only a message that really changes sides counts: a call that names mail
// already where it puts it (a mail client that archives sends "not junk"
// with every message) changes no case.
//
// A status change made by a junk mark carries the message; one made by hand
// carries none. That is how the second point tells them apart. A separation
// that leaves a case with only junk mail resolves it with such a line too.
//
// The statements go in the batch that writes the junk state, before that
// write: they read the state as it was, and they apply with it or not at
// all. They cost an inbox without cases a few index lookups and no query of
// its own.
import { sql, type SQL } from "drizzle-orm";
import { jsonList } from "../inbox-permissions";
import { caseActor } from "./actions";
import { casesOnSql } from "./enabled";

/** The cases these received messages (`emails.id`) are in. */
const casesOf = (emailIds: string[]) => sql`(
  SELECT cm.case_id FROM case_messages cm
  WHERE cm.message_kind = 'received'
    AND cm.message_id IN ${jsonList(emailIds)})`;

const inJunk = (messageId: SQL) => sql`EXISTS (
  SELECT 1 FROM mailbox_message_state m
  WHERE m.message_kind = 'received' AND m.message_id = ${messageId}
    AND m.spam_at IS NOT NULL)`;

/**
 * The newest customer message of case `c` among these that the write moves:
 * one that is in Junk now (`from: "junk"`), or one that is not.
 */
const changingSides = (emailIds: string[], from: "junk" | "inbox") => sql`(
  SELECT cm.message_id FROM case_messages cm
  WHERE cm.case_id = c.id AND cm.message_kind = 'received'
    AND cm.origin = 'customer'
    AND cm.message_id IN ${jsonList(emailIds)}
    AND ${from === "junk" ? sql`` : sql`NOT`} ${inJunk(sql`cm.message_id`)}
  ORDER BY cm.id DESC LIMIT 1)`;

/**
 * For the batch that files these messages as junk, before its write: a case
 * whose last customer messages outside Junk are among them is resolved. Its
 * owner stays and its snooze goes, as when it is resolved by hand.
 */
function resolveCasesLeftToJunk(emailIds: string[], now: number): SQL[] {
  const who = caseActor();
  const filed = changingSides(emailIds, "inbox");
  const left = sql`c.id IN ${casesOf(emailIds)}
    AND c.status <> 'done'
    AND ${casesOnSql(sql`c.inbox`)}
    AND ${filed} IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM case_messages cm
      WHERE cm.case_id = c.id AND cm.origin = 'customer'
        AND cm.message_id NOT IN ${jsonList(emailIds)}
        AND NOT ${inJunk(sql`cm.message_id`)})`;
  return [
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         message_kind, message_id, created_at)
      SELECT c.id, 'status_changed', c.status, 'done', ${who.origin},
             ${who.userSql}, 'received', ${filed}, ${now}
      FROM cases c WHERE ${left}`,
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, origin, actor_user_id, created_at)
      SELECT c.id, 'unsnoozed', CAST(c.snoozed_until AS TEXT), ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c WHERE ${left} AND c.snoozed_until > ${now}`,
    sql`
      UPDATE cases AS c SET
        status = 'done',
        status_changed_at = ${now},
        revision = c.revision + 1,
        snoozed_until = NULL,
        updated_at = ${now}
      WHERE ${left}`,
  ];
}

/**
 * For the batch that takes these messages out of Junk, before its write: a
 * case that a junk mark had resolved, with nothing done to its status since,
 * goes back to the status it had. An open one takes its place in the queue
 * by when the message was received.
 */
function reopenCasesOutOfJunk(emailIds: string[], now: number): SQL[] {
  const who = caseActor();
  const restored = changingSides(emailIds, "junk");
  // The newest event that says what the status is.
  const last = (column: "type" | "from_value" | "to_value" | "message_id") =>
    sql`(SELECT ${sql.raw(`ev.${column}`)} FROM case_events ev
         WHERE ev.case_id = c.id
           AND (ev.type IN ('created', 'status_changed', 'customer_replied')
             OR (ev.type = 'replied' AND ev.to_value IS NOT ev.from_value))
         ORDER BY ev.id DESC LIMIT 1)`;
  const byJunkMark = sql`c.id IN ${casesOf(emailIds)}
    AND ${casesOnSql(sql`c.inbox`)}
    AND ${restored} IS NOT NULL
    AND ${last("type")} = 'status_changed'
    AND ${last("to_value")} = 'done'
    AND ${last("message_id")} IS NOT NULL
    AND ${last("from_value")} IN ('open', 'waiting')`;
  return [
    sql`
      UPDATE cases AS c SET
        status = ${last("from_value")},
        status_changed_at = CASE WHEN ${last("from_value")} = 'open'
          THEN MIN(${now}, (
            SELECT cm.message_at FROM case_messages cm
            WHERE cm.case_id = c.id AND cm.message_kind = 'received'
              AND cm.message_id = ${restored}))
          ELSE ${now} END,
        revision = c.revision + 1,
        updated_at = ${now}
      WHERE ${byJunkMark} AND c.status = 'done'`,
    // The history still ends with the junk mark, so this finds the cases
    // the statement above has just put back, and no other: a case is only
    // ever resolved with a line that says so.
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         message_kind, message_id, created_at)
      SELECT c.id, 'status_changed', 'done', c.status, ${who.origin},
             ${who.userSql}, 'received', ${restored}, ${now}
      FROM cases c WHERE ${byJunkMark} AND c.status <> 'done'`,
  ];
}

/**
 * For the batch that takes these messages out of Junk, before its write:
 * those that never got a case, of an inbox with cases on and received since,
 * are put on the pending list and returned, for `decidePendingNow` once the
 * batch is done. If deciding fails, the hourly repair finds them there.
 *
 * One that waits there already is returned too (the update changes
 * nothing): a request left waiting by an earlier call is decided with its
 * answer, before it.
 *
 * Older mail and imported mail get no case this way: a teammate starts one.
 * What a rule asked for the case before the message was filed as junk is
 * dropped.
 */
function oweCasesOutOfJunk(emailIds: string[], now: number): SQL {
  return sql`
    INSERT INTO case_pending (email_id, created_at)
    SELECT e.id, ${now}
    FROM emails e
    JOIN sender_identities s ON lower(trim(s.email)) = e.recipient
    WHERE e.id IN ${jsonList(emailIds)}
      AND e.import_job_id IS NULL
      AND s.cases_since IS NOT NULL
      AND e.received_at >= s.cases_since
      AND ${inJunk(sql`e.id`)}
      AND NOT EXISTS (
        SELECT 1 FROM case_messages cm
        WHERE cm.message_kind = 'received' AND cm.message_id = e.id)
    ON CONFLICT (email_id) DO UPDATE SET
      created_at = case_pending.created_at,
      rule_owner_id = NULL,
      rule_snoozed_until = NULL
    RETURNING email_id AS id`;
}

/** The most statements `junkCaseStatements` returns. */
export const JUNK_CASE_STATEMENTS = 3;

/**
 * What a junk mark on these received messages (`emails.id`) means for their
 * cases: the statements to run in the batch that writes the mark, before it.
 * Taking mail out of Junk starts with the statement that returns the
 * messages now owed a case (`owedCases`).
 */
export function junkCaseStatements(
  emailIds: string[],
  spam: boolean,
  now: number,
): SQL[] {
  if (emailIds.length === 0) return [];
  return spam
    ? resolveCasesLeftToJunk(emailIds, now)
    : [
        oweCasesOutOfJunk(emailIds, now),
        ...reopenCasesOutOfJunk(emailIds, now),
      ];
}

/** The messages `junkCaseStatements(ids, false, now)` left on the pending list. */
export function owedCases(results: D1Result[]): string[] {
  return ((results[0]?.results ?? []) as { id: string }[]).map((row) => row.id);
}
