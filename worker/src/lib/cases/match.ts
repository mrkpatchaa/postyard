import { sql, type SQL } from "drizzle-orm";
import { bareMessageId } from "../messages/thread-key";

/** How many cited Message-IDs a message is matched against. */
const MAX_CITED = 20;

/**
 * The case of the first message `citedIds` names (nearest first, as
 * `citedIdsOf` returns them) that is in a case of `inbox`: as received mail,
 * as sent mail, or as a JMAP send by its content's own Message-ID (the
 * provider may have delivered it under another). A scalar subquery, NULL when
 * none is; the ids are bound as one JSON value per arm.
 *
 * By Message-ID only. A case never follows the customer, the subject or the
 * inbox's grouping (`thread_key`, `conversation_id`), so regrouping, linking
 * customers and re-threading cannot move mail between cases, and it works in
 * an inbox grouped by customer, where `thread_key` is null. See docs/cases.md.
 *
 * The join order is fixed (CROSS JOIN): the few cited ids come first and each
 * step is an index lookup. Left to itself SQLite starts from `case_messages`
 * and reads every message of every case. The `+` keeps `from_address` out of
 * the index choice, so sent mail is found by its Message-ID.
 */
export function citedCaseSql(
  inbox: string,
  citedIds: string[],
): SQL<string | null> {
  return citedSql(inbox, citedIds, "case_id");
}

/**
 * The same match as `citedCaseSql`, as the `case_messages.id` of the cited
 * message: the row that says which case that message is in. A separation
 * moves the message by changing that row, so a writer that matched a moment
 * ago can check that the row still names the case it found.
 */
export function citedLinkSql(
  inbox: string,
  citedIds: string[],
): SQL<number | null> {
  return citedSql(inbox, citedIds, "link");
}

/**
 * The nearest received message `citedIds` names in `inbox` whose own case is
 * still to be decided (`case_pending`), as its `emails.id`; NULL when none
 * is. `except` holds the message being decided and those waiting on it.
 *
 * Only one cited nearer than the message `citedCaseSql` matches counts: a
 * message joins the case of the nearest message it cites, so a nearer one
 * that waits is decided first, and one farther away changes nothing. A
 * message decided before the one it answers would get a case of its own,
 * or the case of an older message, and the other might get another.
 */
export function citedPendingSql(
  inbox: string,
  citedIds: string[],
  except: string[],
): SQL<string | null> {
  const cited = citedIds.slice(0, MAX_CITED).map(bareMessageId);
  if (cited.length === 0) return sql<null>`NULL`;
  const box = inbox.trim().toLowerCase();
  return sql<string | null>`(
    SELECT e.id FROM json_each(${JSON.stringify(cited)}) c
    CROSS JOIN emails e
      ON e.message_id IN (c.value, '<' || c.value || '>')
     AND e.recipient = ${box}
    CROSS JOIN case_pending q ON q.email_id = e.id
    WHERE e.id NOT IN (SELECT value FROM json_each(${JSON.stringify(except)}))
      AND c.key < COALESCE(${citedSql<number>(inbox, citedIds, "pos")}, ${MAX_CITED})
    ORDER BY c.key
    LIMIT 1)`;
}

function citedSql<T>(
  inbox: string,
  citedIds: string[],
  column: "case_id" | "link" | "pos",
): SQL<T | null> {
  const cited = citedIds.slice(0, MAX_CITED).map(bareMessageId);
  if (cited.length === 0) return sql<null>`NULL`;
  const json = JSON.stringify(cited);
  const box = inbox.trim().toLowerCase();
  const found = sql.raw(column);
  return sql<T | null>`(SELECT ${found} FROM (
      SELECT c.key AS pos, 0 AS arm, cm.case_id AS case_id, cm.id AS link
      FROM json_each(${json}) c
      CROSS JOIN emails e
        ON e.message_id IN (c.value, '<' || c.value || '>')
       AND e.recipient = ${box}
      CROSS JOIN case_messages cm
        ON cm.message_kind = 'received' AND cm.message_id = e.id
      CROSS JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
      UNION ALL
      SELECT c.key AS pos, 1 AS arm, cm.case_id AS case_id, cm.id AS link
      FROM json_each(${json}) c
      CROSS JOIN sent_emails se
        ON se.message_id IN (c.value, '<' || c.value || '>')
       AND +se.from_address = ${box}
      CROSS JOIN case_messages cm
        ON cm.message_kind = 'sent' AND cm.message_id = se.id
      CROSS JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
      UNION ALL
      SELECT c.key AS pos, 2 AS arm, cm.case_id AS case_id, cm.id AS link
      FROM json_each(${json}) c
      CROSS JOIN jmap_message_content jc ON jc.message_id = c.value
      CROSS JOIN sent_emails se
        ON se.jmap_content_id = jc.id
       AND +se.from_address = ${box}
      CROSS JOIN case_messages cm
        ON cm.message_kind = 'sent' AND cm.message_id = se.id
      CROSS JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
    )
    ORDER BY pos, arm
    LIMIT 1)`;
}
