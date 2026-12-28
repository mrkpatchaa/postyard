import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/**
 * The statement that marks an active enrollment completed once no outstanding
 * steps remain, for a batch that settles a step. `retrying` counts as
 * outstanding, so an enrollment isn't completed while the outbox is still
 * re-attempting one of its steps. A cancelled enrollment stays cancelled.
 */
export function enrollmentCompletion(db: Db, enrollmentId: string | SQL) {
  return db
    .update(sequenceEnrollments)
    .set({ status: "completed" })
    .where(
      and(
        eq(sequenceEnrollments.id, enrollmentId),
        eq(sequenceEnrollments.status, "active"),
        sql`NOT EXISTS (SELECT 1 FROM sequence_emails m
          WHERE m.enrollment_id = ${sequenceEnrollments.id}
            AND m.status IN ('pending', 'queued', 'retrying'))`,
      ),
    );
}

/** Mark the enrollment completed once no outstanding steps remain. */
export async function completeEnrollmentIfDone(
  db: Db,
  enrollmentId: string,
): Promise<void> {
  await enrollmentCompletion(db, enrollmentId);
}
