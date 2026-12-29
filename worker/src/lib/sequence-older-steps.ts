import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lte,
  notInArray,
  sql,
} from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { outboxEmails } from "../db/outbox-emails.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { AUDIT_ACTIONS } from "./audit/events";
import { recordAudit } from "./audit/record";
import { batchSql } from "./cases/batch";
import {
  completeEnrollmentIfDone,
  enrollmentCompletion,
} from "./enrollment-completion";
import { threadKeyForNewMessage } from "./messages/thread-key";
import { queryBudgetLeft } from "./query-budget";
import { WAITING_STEP } from "./sequence-delivery";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;
type Step = typeof sequenceEmails.$inferSelect;
type Enrollment = typeof sequenceEnrollments.$inferSelect;

/**
 * Steps an older version put in the queue. It wrote the outbox row, the Sent
 * row and the step one after the other, so a step it left `queued` may have
 * gone out. Such a step has no `queued_at`: only this version writes it.
 */
const queuedByOlderVersion = and(
  eq(sequenceEmails.status, "queued"),
  isNull(sequenceEmails.queuedAt),
);

/**
 * Finishes the record of a waiting step that an older version took before:
 * its outbox row, or its Sent row, is there. False when there is neither.
 */
export async function recordOlderStep(
  db: Db,
  step: Step,
  enrollment: Enrollment,
): Promise<boolean> {
  // A claim writes the outbox row and the step at once, so a step that waits
  // and has a row is an older one. The outbox owns its retry.
  const [outboxRow] = await db
    .select()
    .from(outboxEmails)
    .where(eq(outboxEmails.sequenceEmailId, step.id))
    .limit(1);
  if (outboxRow) {
    await handToOutbox(db, step, enrollment, outboxRow);
    return true;
  }
  if (!isQueuedByOlderVersion(step)) return false;

  // Its Sent row names the enrollment only. The steps that were recorded name
  // theirs, so it is the first one left that is not older than the step.
  const [sent] = await db
    .select({ id: sentEmails.id, sentAt: sentEmails.sentAt })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.sequenceId, enrollment.sequenceId),
        eq(sentEmails.sequenceEnrollmentId, enrollment.id),
        sql`${sentEmails.sentAt} >= ${step.scheduledAt}`,
        notInArray(sentEmails.status, ["failed", "retrying"]),
        sql`NOT EXISTS (SELECT 1 FROM sequence_emails m
          WHERE m.enrollment_id = ${enrollment.id} AND m.sent_email_id = ${sentEmails.id})`,
      ),
    )
    .orderBy(asc(sentEmails.sentAt))
    .limit(1);
  if (!sent) return false;
  await batchSql(db, [
    db
      .update(sequenceEmails)
      .set({ status: "sent", sentAt: sent.sentAt, sentEmailId: sent.id })
      .where(and(eq(sequenceEmails.id, step.id), queuedByOlderVersion)),
    enrollmentCompletion(db, enrollment.id),
  ]);
  return true;
}

/** Writes what is missing next to the outbox row: the step and the Sent row. */
async function handToOutbox(
  db: Db,
  step: Step,
  enrollment: Enrollment,
  outboxRow: typeof outboxEmails.$inferSelect,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const status = outboxRow.status === "failed" ? "failed" : "retrying";
  const messageId: string | null = outboxRow.headers
    ? (JSON.parse(outboxRow.headers)["Message-ID"] ?? null)
    : null;
  const taken = await db
    .update(sequenceEmails)
    .set({ status })
    .where(
      and(
        eq(sequenceEmails.id, step.id),
        inArray(sequenceEmails.status, WAITING_STEP),
      ),
    )
    .returning({ id: sequenceEmails.id });
  // Another delivery claimed the step since it was read.
  if (taken.length === 0) return;
  await db
    .insert(sentEmails)
    .values({
      id: outboxRow.sentEmailId,
      personId: enrollment.personId,
      fromAddress: outboxRow.fromAddress,
      toAddress: outboxRow.toAddress,
      subject: outboxRow.subject,
      // As it was before the send: an accepted try writes what went out.
      bodyHtml: outboxRow.bodyHtml ?? null,
      bodyText: outboxRow.bodyText ?? null,
      messageId,
      // Each sequence step is its own thread in a headers-mode inbox.
      threadKey: await threadKeyForNewMessage(db, {
        inbox: outboxRow.fromAddress,
        messageId,
      }),
      status,
      sequenceId: enrollment.sequenceId,
      sequenceEnrollmentId: enrollment.id,
      sentAt: now,
      createdAt: now,
    })
    .onConflictDoNothing();
  if (status === "failed") await completeEnrollmentIfDone(db, enrollment.id);
}

/**
 * An older version wrote the Sent row of an accepted retry first and deleted
 * the outbox row last: one left next to a `sent` row went out.
 */
export async function recordOlderRetries(db: Db): Promise<void> {
  const accepted = await db
    .select({
      id: outboxEmails.id,
      stepId: sequenceEmails.id,
      enrollmentId: sequenceEmails.enrollmentId,
      sentEmailId: sentEmails.id,
      sentAt: sentEmails.sentAt,
    })
    .from(outboxEmails)
    .innerJoin(
      sequenceEmails,
      eq(sequenceEmails.id, outboxEmails.sequenceEmailId),
    )
    .innerJoin(sentEmails, eq(sentEmails.id, outboxEmails.sentEmailId))
    .where(
      and(
        inArray(outboxEmails.status, ["pending", "failed"]),
        eq(sentEmails.status, "sent"),
      ),
    )
    .limit(SETTLE_LIMIT);
  for (const row of accepted) {
    if (queryBudgetLeft() < SETTLE_QUERIES) return;
    await batchSql(db, [
      db
        .update(sequenceEmails)
        .set({
          status: "sent",
          sentAt: row.sentAt,
          sentEmailId: row.sentEmailId,
        })
        .where(eq(sequenceEmails.id, row.stepId)),
      db.delete(outboxEmails).where(eq(outboxEmails.id, row.id)),
      enrollmentCompletion(db, row.enrollmentId),
    ]);
  }
}

/** Whether an older version queued this step. */
export const isQueuedByOlderVersion = (step: Step) =>
  step.status === "queued" && step.queuedAt === null;

/** Ends a step of an older version that left no record, without sending it. */
export async function settleUnrecorded(
  db: Db,
  step: Step,
  enrollment: Enrollment,
): Promise<void> {
  const settled = await db
    .update(sequenceEmails)
    .set({ status: "unconfirmed" })
    .where(and(eq(sequenceEmails.id, step.id), queuedByOlderVersion))
    .returning({ id: sequenceEmails.id });
  // Another delivery took it since the read.
  if (settled.length === 0) return;
  await completeEnrollmentIfDone(db, enrollment.id);
  await recordAudit(db, {
    action: AUDIT_ACTIONS.sequenceStepUnconfirmed,
    targetType: "sequence",
    targetId: enrollment.sequenceId,
    inbox: enrollment.fromAddress.trim().toLowerCase(),
    summary: `Step ${step.stepOrder} of an enrollment: not certain whether this was sent. An older version had queued it and left no record, so it is not sent by itself`,
    details: {
      enrollmentId: enrollment.id,
      personId: enrollment.personId,
      template: step.templateSlug,
    },
  });
}

/** Steps one hourly run settles at most, and the queries each can take. */
const SETTLE_LIMIT = 100;
const SETTLE_QUERIES = 8;
/** Its queue message had this long to arrive, retries included. */
const SETTLE_AFTER_SECONDS = 3600;

/**
 * Hourly: ends the steps an older version left in the queue. Nothing is sent
 * here. One without any record becomes `unconfirmed`: a second email is worse
 * than a missing one, and nobody can tell which it would be.
 */
export async function settleOlderSteps(db: Db): Promise<void> {
  const steps = await db
    .select({ step: sequenceEmails, enrollment: sequenceEnrollments })
    .from(sequenceEmails)
    .innerJoin(
      sequenceEnrollments,
      eq(sequenceEnrollments.id, sequenceEmails.enrollmentId),
    )
    .where(
      and(
        queuedByOlderVersion,
        lte(
          sequenceEmails.scheduledAt,
          Math.floor(Date.now() / 1000) - SETTLE_AFTER_SECONDS,
        ),
        eq(sequenceEnrollments.status, "active"),
      ),
    )
    .orderBy(asc(sequenceEmails.scheduledAt), asc(sequenceEmails.stepOrder))
    .limit(SETTLE_LIMIT);

  for (const { step, enrollment } of steps) {
    if (queryBudgetLeft() < SETTLE_QUERIES) return;
    try {
      if (await recordOlderStep(db, step, enrollment)) continue;
      await settleUnrecorded(db, step, enrollment);
    } catch (error) {
      console.error(`[sequence] older step ${step.id} not settled:`, error);
    }
  }
}
