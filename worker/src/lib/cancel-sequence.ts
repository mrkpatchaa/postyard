import { eq, and, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { batchSql } from "./cases/batch";
import { inboxFilter, type AllowedInboxes } from "./inbox-permissions";

/**
 * Cancel all active sequence enrollments for a given person.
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
  const now = Math.floor(Date.now() / 1000);
  const activeEnrollments = await db
    .select({ id: sequenceEnrollments.id })
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.personId, personId),
        eq(sequenceEnrollments.status, "active"),
        allowed
          ? inboxFilter(allowed, sequenceEnrollments.fromAddress)
          : undefined,
      ),
    );
  if (activeEnrollments.length === 0) return 0;

  const enrollmentIds = activeEnrollments.map((e) => e.id);
  for (const enrollmentId of enrollmentIds) {
    await db
      .update(sequenceEnrollments)
      .set({ status: "cancelled", cancelledAt: now })
      .where(eq(sequenceEnrollments.id, enrollmentId));
  }
  for (const enrollmentId of enrollmentIds) {
    await db
      .update(sequenceEmails)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(sequenceEmails.enrollmentId, enrollmentId),
          inArray(sequenceEmails.status, ["pending", "queued"]),
        ),
      );
  }
  return enrollmentIds.length;
}

/**
 * A stored received message stops its sender's sequences: the enrollments
 * that were running when it was received, and their mail not yet sent.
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
  const answered = sql`(
    SELECT se.id FROM sequence_enrollments se
    JOIN emails e ON e.person_id = se.person_id
    WHERE e.id = ${emailId}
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
