import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { batchSql } from "./cases/batch";
import { inboxFilter, type AllowedInboxes } from "./inbox-permissions";

/**
 * Ends the active enrollments of the people in `personIds` (a subquery) and
 * their steps not yet taken, in one transaction. A step that waits for a
 * retry is ended by the outbox (`settleStoppedSequenceMail`).
 */
async function cancelActive(
  db: DrizzleD1Database<any>,
  personIds: SQL,
  allowed?: AllowedInboxes,
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const scope = allowed
    ? inboxFilter(allowed, sequenceEnrollments.fromAddress)
    : undefined;
  const active = sql`${sequenceEnrollments.status} = 'active'
    AND ${sequenceEnrollments.personId} IN (${personIds})
    ${scope ? sql`AND ${scope}` : sql``}`;
  // The mail first: the second statement changes what the first one selects.
  const [, enrollments] = await batchSql(db, [
    sql`UPDATE sequence_emails SET status = 'cancelled'
        WHERE status IN ('pending', 'queued')
          AND enrollment_id IN (SELECT id FROM sequence_enrollments WHERE ${active})`,
    sql`UPDATE sequence_enrollments
        SET status = 'cancelled', cancelled_at = ${now}
        WHERE ${active}`,
  ]);
  return enrollments!.meta.changes;
}

/**
 * Cancel all active sequence enrollments for a given person, and for every
 * other contact with the same address in other capitals: older contacts were
 * stored as they were typed.
 * Called when any email exchange occurs (inbound or outbound).
 *
 * Agent callers pass `allowed` so a permission change made while an approval
 * is pending takes effect before cancellation. Existing automatic callers omit
 * it and retain the historical all-inboxes behavior.
 */
export async function cancelSequencesForPerson(
  db: DrizzleD1Database<any>,
  personId: string,
  allowed?: AllowedInboxes,
): Promise<number> {
  return cancelActive(
    db,
    sql`SELECT ${personId} UNION ${sameAddressAs(sql`${personId}`)}`,
    allowed,
  );
}

/** The same, for mail to an address that may have no contact of its own. */
export async function cancelSequencesForAddress(
  db: DrizzleD1Database<any>,
  email: string,
): Promise<number> {
  return cancelActive(
    db,
    sql`SELECT id FROM people WHERE lower(email) = ${email.trim().toLowerCase()}`,
  );
}

/** The contacts that share the address of a person. */
function sameAddressAs(personId: SQL): SQL {
  return sql`SELECT o.id FROM people p JOIN people o ON lower(o.email) = lower(p.email) WHERE p.id = ${personId}`;
}

/**
 * A stored received message stops its sender's sequences: the enrollments
 * that were running when it was received, of any contact with that address,
 * and their mail not yet sent.
 * An enrollment that began after the message is left alone, so mail
 * brought in later (an import, a mailbox's history) only counts as the
 * reply it was. Mail to a test inbox stops nothing. One batch, and safe to
 * run again for the same message.
 */
export async function cancelSequencesForReceivedEmail(
  db: DrizzleD1Database<any>,
  emailId: string,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  // The enrollments the message answers. Read by both statements, so the
  // mail goes first: the second one changes what this selects.
  const sender = sql`(SELECT person_id FROM emails WHERE id = ${emailId})`;
  const answered = sql`(
    SELECT se.id FROM sequence_enrollments se
    JOIN emails e ON e.id = ${emailId}
    WHERE se.person_id IN (SELECT ${sender} UNION ${sameAddressAs(sender)})
      AND se.status = 'active'
      AND se.enrolled_at <= e.received_at
      AND NOT EXISTS (
        SELECT 1 FROM sender_identities si
        WHERE si.email = e.recipient AND si.purpose = 'test'))`;
  await batchSql(db, [
    sql`UPDATE sequence_emails SET status = 'cancelled'
        WHERE status IN ('pending', 'queued')
          AND enrollment_id IN ${answered}`,
    sql`UPDATE sequence_enrollments
        SET status = 'cancelled', cancelled_at = ${now}
        WHERE id IN ${answered}`,
  ]);
}

/**
 * The same, for a caller whose message is already stored: a failure is
 * logged and not thrown, since the next sight of the message would be a
 * duplicate and the mail must not be lost over it. A sequence that keeps
 * running is worth an operator's attention.
 */
export async function stopSequencesAnsweredBy(
  db: DrizzleD1Database<any>,
  emailId: string,
): Promise<void> {
  try {
    await cancelSequencesForReceivedEmail(db, emailId);
  } catch (err) {
    console.error(
      `Stored received message ${emailId}, but cancelling its sender's sequences failed; they may keep receiving automated follow-ups:`,
      err instanceof Error ? err.message : "unknown error",
    );
  }
}
