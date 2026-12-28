import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { schema } from "../db/schema";
import { blocklist } from "../db/blocklist.schema";
import { emails } from "../db/emails.schema";
import { people } from "../db/people.schema";

export type Database = DrizzleD1Database<typeof schema>;

/**
 * Lowercased domain part of an email address (everything after the last "@").
 * Well-formed stored addresses have exactly one "@", so this agrees with the
 * first-"@" `substr(..., instr(..., '@')+1)` expression used in the SQL paths
 * (people-router hiding, purge selection).
 */
export function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

/** True if the sender email (exact) or its domain is on the blocklist. */
export async function isBlocked(db: Database, email: string): Promise<boolean> {
  const addr = email.trim().toLowerCase();
  const domain = domainOf(addr);
  const row = await db.query.blocklist.findFirst({
    where: or(
      and(eq(blocklist.type, "email"), eq(blocklist.value, addr)),
      and(eq(blocklist.type, "domain"), eq(blocklist.value, domain)),
    ),
    columns: { id: true },
  });
  return !!row;
}

/**
 * Mark every unread received email from senders matching a block rule as read,
 * and recompute `people.unread_count`. Keeps the nav unread badge honest once
 * the people list has hidden those senders — without teaching `/api/stats` about
 * the blocklist. One transaction, and safe to repeat after a failure.
 * False, with nothing marked, when the rule does not exist any more.
 */
export async function markBlockedSendersRead(
  db: Database,
  rule: { id: string; type: string; value: string },
): Promise<boolean> {
  const { type, value } = rule;
  const inForce = sql`EXISTS (SELECT 1 FROM blocklist WHERE id = ${rule.id})`;
  const matches =
    type === "email"
      ? sql`lower(${people.email}) = ${value}`
      : sql`lower(substr(${people.email}, instr(${people.email}, '@') + 1)) = ${value}`;
  const unread = sql`(SELECT COUNT(*) FROM emails e
    WHERE e.person_id = ${people.id} AND e.is_read = 0)`;

  const [, , still] = await db.batch([
    db
      .update(emails)
      .set({ isRead: 1 })
      .where(
        and(
          inForce,
          eq(emails.isRead, 0),
          inArray(
            emails.personId,
            db.select({ id: people.id }).from(people).where(matches),
          ),
        ),
      ),
    db
      .update(people)
      .set({ unreadCount: unread })
      .where(and(inForce, matches, sql`${people.unreadCount} <> ${unread}`)),
    db
      .select({ id: blocklist.id })
      .from(blocklist)
      .where(eq(blocklist.id, rule.id)),
  ]);
  return still.length > 0;
}
