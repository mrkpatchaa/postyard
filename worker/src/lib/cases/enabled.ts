// Which inboxes have support cases on (docs/cases.md): the inboxes whose
// `sender_identities.cases_since` is set.
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { jsonList } from "../inbox-permissions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** True when `inbox` (a column or a value, lowercased) has cases on. */
export const casesOnSql = (inbox: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM sender_identities s
  WHERE lower(trim(s.email)) = ${inbox} AND s.cases_since IS NOT NULL)`;

/** Those of `inboxes` that have cases on, lowercased. One query. */
export async function inboxesWithCases(
  db: Db,
  inboxes: Iterable<string>,
): Promise<Set<string>> {
  const asked = [...new Set([...inboxes].map((i) => i.trim().toLowerCase()))];
  if (asked.length === 0) return new Set();
  const rows = await db.all<{ inbox: string }>(sql`
    SELECT lower(trim(s.email)) AS inbox FROM sender_identities s
    WHERE s.cases_since IS NOT NULL
      AND lower(trim(s.email)) IN ${jsonList(asked)}`);
  return new Set(rows.map((row) => row.inbox));
}

/**
 * True when user `userId` exists and can open `inbox` (each a column or a
 * value): an admin, or a member with the inbox.
 */
export const canOpenSql = (userId: SQL, inbox: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM users u
  WHERE u.id = ${userId}
    AND (u.role = 'admin' OR EXISTS (
      SELECT 1 FROM inbox_permissions ip
      WHERE ip.user_id = u.id AND lower(ip.email) = ${inbox})))`;
