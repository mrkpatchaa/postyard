// Junk and support cases (docs/cases.md). Mail that is junk when it comes
// in gets no case. This is what a junk mark made later does, whoever makes
// it (the web, the API, MCP, JMAP, the agent), since each goes through
// `setMailboxState`:
//
// - filing as junk the last customer message of a case that is outside Junk
//   resolves the case;
// - taking a message of such a case out of Junk puts the case back;
// - taking out of Junk a message that never got a case opens one, if it was
//   received since cases were turned on.
//
// A status change made by a junk mark carries the message; one made by hand
// carries none. That is how the second point tells them apart.
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { jsonList } from "../inbox-permissions";
import { caseActor } from "./actions";
import { batchSql } from "./batch";
import { casesOnSql } from "./enabled";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** The cases these received messages (`emails.id`) are in. */
const casesOf = (emailIds: string[]) => sql`(
  SELECT cm.case_id FROM case_messages cm
  WHERE cm.message_kind = 'received'
    AND cm.message_id IN ${jsonList(emailIds)})`;

/** The newest of these messages in case `c`. */
const messageOf = (emailIds: string[]) => sql`(
  SELECT cm.message_id FROM case_messages cm
  WHERE cm.case_id = c.id AND cm.message_kind = 'received'
    AND cm.message_id IN ${jsonList(emailIds)}
  ORDER BY cm.id DESC LIMIT 1)`;

/**
 * After these messages were filed as junk: a case with no customer message
 * left outside Junk is resolved. Its owner stays and its snooze goes, as
 * when it is resolved by hand.
 */
export async function resolveCasesLeftToJunk(
  db: Db,
  emailIds: string[],
  now: number,
): Promise<void> {
  if (emailIds.length === 0) return;
  const who = caseActor();
  const left = sql`c.id IN ${casesOf(emailIds)}
    AND c.status <> 'done'
    AND ${casesOnSql(sql`c.inbox`)}
    AND NOT EXISTS (
      SELECT 1 FROM case_messages cm
      WHERE cm.case_id = c.id AND cm.origin = 'customer'
        AND NOT EXISTS (
          SELECT 1 FROM mailbox_message_state m
          WHERE m.message_kind = 'received' AND m.message_id = cm.message_id
            AND m.spam_at IS NOT NULL))`;
  await batchSql(db, [
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         message_kind, message_id, created_at)
      SELECT c.id, 'status_changed', c.status, 'done', ${who.origin},
             ${who.userSql}, 'received', ${messageOf(emailIds)}, ${now}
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
  ]);
}

/**
 * After these messages were taken out of Junk: a case that a junk mark had
 * resolved, with nothing done to its status since, goes back to the status
 * it had. An open one takes its place in the queue by when the message was
 * received.
 */
export async function reopenCasesOutOfJunk(
  db: Db,
  emailIds: string[],
  now: number,
): Promise<void> {
  if (emailIds.length === 0) return;
  const who = caseActor();
  // The newest event that says what the status is.
  const last = (column: "type" | "from_value" | "to_value" | "message_id") =>
    sql`(SELECT ${sql.raw(`ev.${column}`)} FROM case_events ev
         WHERE ev.case_id = c.id
           AND (ev.type IN ('created', 'status_changed', 'customer_replied')
             OR (ev.type = 'replied' AND ev.to_value IS NOT ev.from_value))
         ORDER BY ev.id DESC LIMIT 1)`;
  const byJunkMark = sql`c.id IN ${casesOf(emailIds)}
    AND ${casesOnSql(sql`c.inbox`)}
    AND ${last("type")} = 'status_changed'
    AND ${last("to_value")} = 'done'
    AND ${last("message_id")} IS NOT NULL
    AND ${last("from_value")} IN ('open', 'waiting')`;
  await batchSql(db, [
    sql`
      UPDATE cases AS c SET
        status = ${last("from_value")},
        status_changed_at = CASE WHEN ${last("from_value")} = 'open'
          THEN MIN(${now}, (
            SELECT cm.message_at FROM case_messages cm
            WHERE cm.case_id = c.id AND cm.message_kind = 'received'
              AND cm.message_id = ${messageOf(emailIds)}))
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
             ${who.userSql}, 'received', ${messageOf(emailIds)}, ${now}
      FROM cases c WHERE ${byJunkMark} AND c.status <> 'done'`,
  ]);
}

/**
 * Before these messages are taken out of Junk: those that never got a case,
 * of an inbox with cases on and received since, are put on the pending list.
 * Returns them, for `decidePendingNow` once they are out of Junk. Written
 * first so that a failure in between leaves the hourly repair a message to
 * decide, and not mail without a case for good.
 *
 * Older mail gets no case this way: a teammate starts one for it.
 */
export async function oweCasesOutOfJunk(
  db: Db,
  emailIds: string[],
  now: number,
): Promise<string[]> {
  if (emailIds.length === 0) return [];
  const rows = await db.all<{ id: string }>(sql`
    INSERT INTO case_pending (email_id, created_at)
    SELECT e.id, ${now}
    FROM emails e
    JOIN sender_identities s ON lower(trim(s.email)) = e.recipient
    WHERE e.id IN ${jsonList(emailIds)}
      AND s.cases_since IS NOT NULL
      AND e.received_at >= s.cases_since
      AND EXISTS (
        SELECT 1 FROM mailbox_message_state m
        WHERE m.message_kind = 'received' AND m.message_id = e.id
          AND m.spam_at IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM case_messages cm
        WHERE cm.message_kind = 'received' AND cm.message_id = e.id)
    ON CONFLICT (email_id) DO NOTHING
    RETURNING email_id AS id`);
  return rows.map((row) => row.id);
}
