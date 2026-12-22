import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { bareMessageId } from "../messages/thread-key";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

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
 */
export function citedCaseSql(
  inbox: string,
  citedIds: string[],
): SQL<string | null> {
  const cited = citedIds.slice(0, MAX_CITED).map(bareMessageId);
  if (cited.length === 0) return sql<null>`NULL`;
  const json = JSON.stringify(cited);
  const box = inbox.trim().toLowerCase();
  return sql<string | null>`(SELECT case_id FROM (
      SELECT c.key AS pos, 0 AS arm, cm.case_id AS case_id
      FROM json_each(${json}) c
      JOIN emails e
        ON e.message_id IN (c.value, '<' || c.value || '>')
       AND e.recipient = ${box}
      JOIN case_messages cm
        ON cm.message_kind = 'received' AND cm.message_id = e.id
      JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
      UNION ALL
      SELECT c.key AS pos, 1 AS arm, cm.case_id AS case_id
      FROM json_each(${json}) c
      JOIN sent_emails se
        ON se.message_id IN (c.value, '<' || c.value || '>')
       AND se.from_address = ${box}
      JOIN case_messages cm
        ON cm.message_kind = 'sent' AND cm.message_id = se.id
      JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
      UNION ALL
      SELECT c.key AS pos, 2 AS arm, cm.case_id AS case_id
      FROM json_each(${json}) c
      JOIN jmap_message_content jc ON jc.message_id = c.value
      JOIN sent_emails se
        ON se.jmap_content_id = jc.id
       AND se.from_address = ${box}
      JOIN case_messages cm
        ON cm.message_kind = 'sent' AND cm.message_id = se.id
      JOIN cases k ON k.id = cm.case_id AND k.inbox = ${box}
    )
    ORDER BY pos, arm
    LIMIT 1)`;
}

/** The case a message citing `citedIds` belongs to in `inbox`, or null. */
export async function findCitedCase(
  db: Db,
  inbox: string,
  citedIds: string[],
): Promise<string | null> {
  if (citedIds.length === 0) return null;
  const [found] = await db.all<{ case_id: string | null }>(
    sql`SELECT ${citedCaseSql(inbox, citedIds)} AS case_id`,
  );
  return found?.case_id ?? null;
}
