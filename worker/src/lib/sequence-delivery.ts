import { and, eq, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { outboxEmails } from "../db/outbox-emails.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { batchSql } from "./cases/batch";
import { enrollmentCompletion } from "./enrollment-completion";
import type { EmailSender } from "./email-sender";
import { bracketedMessageId, generateMessageId } from "./message-id";
import { threadKeyForNewMessage } from "./messages/thread-key";
import { queryBudgetLeft } from "./query-budget";
import type { SendOutput } from "./send";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;
type OutboxRow = typeof outboxEmails.$inferSelect;

/**
 * How a sequence step is delivered once. `claimSequenceStep` turns a waiting
 * step into its one outbox row; from then on only that row is sent, by
 * `attemptOutboxRow`, for the first try and for every other. What came of a
 * try is written in one transaction: the Sent row, the step, the enrollment
 * and the outbox row. An accepted try is put on the outbox row first
 * (`bookkeeping_pending`), so if that transaction fails, the hourly
 * `finishAcceptedSequenceMail` repeats it and nothing is sent again.
 */

/** Statuses of a step that no attempt has taken yet. */
export const WAITING_STEP = ["pending", "queued"];

/** The status of the enrollment an outbox row belongs to: null without one. */
const enrollmentStatus = sql`(SELECT e.status
  FROM sequence_emails m JOIN sequence_enrollments e ON e.id = m.enrollment_id
  WHERE m.id = ${outboxEmails.sequenceEmailId})`;

/**
 * Whether an outbox row may still be sent: not when it is a step of an
 * enrollment that was cancelled or is completed. Goes in the same statement as
 * the claim, and is asked again right before the provider call.
 */
export const sequenceMailMaySend = sql`COALESCE(${enrollmentStatus}, 'active') = 'active'`;

/**
 * Whether an outbox row is no step that the provider accepted already: its Sent
 * row is `sent` then, and `recordOlderRetries` ends the row. Goes in the same
 * statement as the claim, and as the delete of a cancel.
 */
export const sequenceMailUnsent = sql`(${outboxEmails.sequenceEmailId} IS NULL OR NOT EXISTS (
  SELECT 1 FROM sent_emails s
  WHERE s.id = ${outboxEmails.sentEmailId} AND s.status = 'sent'))`;

/** Whether the outbox row is a step that the provider accepted already. */
export async function sequenceMailAccepted(
  db: Db,
  outboxId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: outboxEmails.id })
    .from(outboxEmails)
    .where(and(eq(outboxEmails.id, outboxId), sql`NOT ${sequenceMailUnsent}`));
  return rows.length > 0;
}

/** Kept on the row, and answered to a manual retry, once that is so. */
const stoppedMessage = sql<string>`'This message''s sequence enrollment is ' || ${enrollmentStatus} || ', so it is not sent.'`;

/** Why an outbox row may not be sent any more, or null when it may. */
export async function sequenceMailStopped(
  db: Db,
  outboxId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ message: stoppedMessage })
    .from(outboxEmails)
    .where(and(eq(outboxEmails.id, outboxId), sql`NOT ${sequenceMailMaySend}`));
  return row?.message ?? null;
}

/**
 * A sender that asks `stopped` right before each provider call, and answers
 * its message as the error instead of sending.
 */
export function senderUnlessStopped(
  sender: EmailSender,
  stopped: () => Promise<string | null>,
): EmailSender {
  return {
    provider: sender.provider,
    maxAttachmentBytes: () => sender.maxAttachmentBytes(),
    maxMessageBytes: () => sender.maxMessageBytes(),
    ...(sender.recipientSupport
      ? { recipientSupport: () => sender.recipientSupport!() }
      : {}),
    async send(params) {
      const message = await stopped();
      return message
        ? { id: null, error: { message, transient: false } }
        : sender.send(params);
    },
  };
}

/**
 * The outbox row of a step, from which its provider idempotency key comes:
 * the same for every try, whoever makes it.
 */
function stepOutboxId(sequenceEmailId: string): string {
  return `seq-${sequenceEmailId}`;
}

/**
 * Takes a waiting step of an active enrollment, in one transaction: its outbox
 * row is written, due now, and the step becomes `retrying` (the outbox has
 * it). Returns the row's id, or null when another delivery has the step
 * already, or it was cancelled.
 */
export async function claimSequenceStep(
  db: Db,
  mail: {
    sequenceEmailId: string;
    fromAddress: string;
    to: string;
    subject: string;
    html: string;
  },
): Promise<string | null> {
  const id = stepOutboxId(mail.sequenceEmailId);
  const now = Math.floor(Date.now() / 1000);
  const headers = JSON.stringify({
    "Message-ID": generateMessageId(mail.fromAddress),
  });
  const [inserted] = await batchSql(db, [
    sql`INSERT INTO outbox_emails
          (id, sent_email_id, sequence_email_id, from_address, to_address, subject,
           body_html, headers, status, attempts, next_retry_at, created_at, updated_at)
        SELECT ${id}, ${nanoid()}, m.id, ${mail.fromAddress}, ${mail.to},
               ${mail.subject}, ${mail.html}, ${headers}, 'pending', 0, ${now}, ${now}, ${now}
        FROM sequence_emails m
        JOIN sequence_enrollments e ON e.id = m.enrollment_id
        WHERE m.id = ${mail.sequenceEmailId}
          AND m.status IN ('pending', 'queued')
          AND e.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM outbox_emails o WHERE o.sequence_email_id = m.id)`,
    sql`UPDATE sequence_emails SET status = 'retrying'
        WHERE id = ${mail.sequenceEmailId}
          AND status IN ('pending', 'queued')
          AND EXISTS (SELECT 1 FROM outbox_emails WHERE id = ${id})`,
  ]);
  return inserted!.meta.changes > 0 ? id : null;
}

/** What a try left to record on the Sent row. */
interface TryResult {
  html: string | null;
  text: string | null;
  providerMessageId: string | null;
  deliveredMessageId: string | null;
  at: number;
}

/**
 * The statement that records a try on the Sent row, writing it if needed. As
 * SQL: a query builder would run as soon as it is awaited.
 */
async function sentRowWrite(
  db: Db,
  row: OutboxRow,
  status: "sent" | "retrying" | "failed",
  result: TryResult,
): Promise<SQL> {
  const submitted = row.headers
    ? ((JSON.parse(row.headers) as Record<string, string>)["Message-ID"] ??
      null)
    : null;
  const messageId = result.deliveredMessageId
    ? bracketedMessageId(result.deliveredMessageId)
    : submitted;
  // Each step is its own thread in a headers-mode inbox.
  const threadKey = await threadKeyForNewMessage(db, {
    inbox: row.fromAddress,
    messageId,
  });
  // An earlier try's row takes all that belongs to the accepted message: the
  // answers cite its Message-ID, and find the thread by it.
  const outcome = {
    status,
    ...(status === "sent"
      ? {
          resendId: result.providerMessageId,
          sentAt: result.at,
          messageId,
          threadKey,
          bodyHtml: result.html,
          bodyText: result.text,
        }
      : {}),
  };
  const [enrollment] = await db
    .select({
      id: sequenceEnrollments.id,
      sequenceId: sequenceEnrollments.sequenceId,
      personId: sequenceEnrollments.personId,
    })
    .from(sequenceEmails)
    .innerJoin(
      sequenceEnrollments,
      eq(sequenceEnrollments.id, sequenceEmails.enrollmentId),
    )
    .where(eq(sequenceEmails.id, row.sequenceEmailId!))
    .limit(1);
  if (!enrollment) {
    // Deleted during the send, with the person: write no new row for them.
    return db
      .update(sentEmails)
      .set(outcome)
      .where(eq(sentEmails.id, row.sentEmailId))
      .getSQL();
  }
  return db
    .insert(sentEmails)
    .values({
      id: row.sentEmailId,
      personId: enrollment.personId,
      fromAddress: row.fromAddress,
      toAddress: row.toAddress,
      subject: row.subject,
      bodyHtml: result.html,
      bodyText: result.text,
      messageId,
      threadKey,
      resendId: result.providerMessageId,
      status,
      sequenceId: enrollment.sequenceId,
      sequenceEnrollmentId: enrollment.id,
      sentAt: result.at,
      createdAt: result.at,
    })
    .onConflictDoUpdate({ target: sentEmails.id, set: outcome })
    .getSQL();
}

/** An accepted try: the Sent row, the step and the enrollment, then done. */
async function recordAccepted(
  db: Db,
  row: OutboxRow,
  result: TryResult,
): Promise<void> {
  await batchSql(db, [
    await sentRowWrite(db, row, "sent", result),
    db
      .update(sequenceEmails)
      .set({ status: "sent", sentAt: result.at, sentEmailId: row.sentEmailId })
      .where(eq(sequenceEmails.id, row.sequenceEmailId!)),
    db.delete(outboxEmails).where(eq(outboxEmails.id, row.id)),
    enrollmentCompletion(db, enrollmentOf(row)),
  ]);
}

const enrollmentOf = (row: OutboxRow): SQL =>
  sql`(SELECT enrollment_id FROM sequence_emails WHERE id = ${row.sequenceEmailId})`;

/**
 * Records what came of one try of a claimed row. Returns whether the message
 * has a Sent row: one suppressed at its first try gets none.
 */
export async function recordSequenceTry(
  db: Db,
  row: OutboxRow,
  outcome: "sent" | "suppressed" | "retrying" | "failed",
  send: SendOutput | null,
): Promise<boolean> {
  const at = Math.floor(Date.now() / 1000);
  const provider = send?.result;
  const result: TryResult = {
    html: send?.renderedHtml ?? row.bodyHtml,
    text: send?.renderedText ?? row.bodyText,
    providerMessageId: provider?.id ?? null,
    deliveredMessageId: provider?.deliveredMessageId?.trim() || null,
    at,
  };

  if (outcome === "sent") {
    let held = false;
    try {
      // The bodies as they went out: this row is never sent again.
      await db
        .update(outboxEmails)
        .set({
          status: "bookkeeping_pending",
          bodyHtml: result.html,
          bodyText: result.text,
          providerMessageId: result.providerMessageId,
          deliveredMessageId: result.deliveredMessageId,
          updatedAt: at,
        })
        .where(eq(outboxEmails.id, row.id));
      held = true;
    } catch (error) {
      console.error(`[sequence] accepted row ${row.id} not held:`, error);
    }
    try {
      await recordAccepted(db, row, result);
    } catch (error) {
      // Unheld, the row would be sent again: let the caller see the failure.
      if (!held) throw error;
      console.error(
        `[sequence] ${row.id} was sent; the hourly run records it:`,
        error,
      );
    }
    return true;
  }

  const step = (status: string) =>
    db
      .update(sequenceEmails)
      .set({ status })
      .where(eq(sequenceEmails.id, row.sequenceEmailId!));

  if (outcome === "suppressed") {
    // The Sent row of an earlier try becomes `failed`, the one final status
    // that does not claim a delivery; the step keeps the reason.
    const [sent] = await batchSql(db, [
      db
        .update(sentEmails)
        .set({ status: "failed" })
        .where(eq(sentEmails.id, row.sentEmailId)),
      step("suppressed"),
      db.delete(outboxEmails).where(eq(outboxEmails.id, row.id)),
      enrollmentCompletion(db, enrollmentOf(row)),
    ]);
    return sent!.meta.changes > 0;
  }

  const error = provider?.error;
  await batchSql(db, [
    await sentRowWrite(db, row, outcome, result),
    step(outcome),
    db
      .update(outboxEmails)
      .set({
        lastError: error?.message ?? null,
        updatedAt: at,
        ...(outcome === "failed"
          ? { status: "failed" }
          : {
              nextRetryAt: at,
              // Held by the pause: nothing was tried.
              ...(error?.paused
                ? { attempts: sql`MAX(${outboxEmails.attempts} - 1, 0)` }
                : {}),
            }),
      })
      .where(eq(outboxEmails.id, row.id)),
    ...(outcome === "failed"
      ? [enrollmentCompletion(db, enrollmentOf(row))]
      : []),
  ]);
  return true;
}

/** Accepted rows one run finishes at most, and the queries each can take. */
const FINISH_LIMIT = 100;
const FINISH_QUERIES = 4;
/** An accepted row this young may still be with the consumer that sent it. */
const FINISH_AFTER_SECONDS = 60;

/** Records the steps a provider accepted when that failed at the time. */
export async function finishAcceptedSequenceMail(db: Db): Promise<void> {
  const accepted = await db
    .select()
    .from(outboxEmails)
    .where(
      and(
        eq(outboxEmails.status, "bookkeeping_pending"),
        sql`${outboxEmails.sequenceEmailId} IS NOT NULL`,
        lte(
          outboxEmails.updatedAt,
          Math.floor(Date.now() / 1000) - FINISH_AFTER_SECONDS,
        ),
      ),
    )
    .limit(FINISH_LIMIT);
  for (const row of accepted) {
    if (queryBudgetLeft() < FINISH_QUERIES) return;
    try {
      await recordAccepted(db, row, {
        html: row.bodyHtml,
        text: row.bodyText,
        providerMessageId: row.providerMessageId,
        deliveredMessageId: row.deliveredMessageId,
        at: row.updatedAt,
      });
    } catch (error) {
      console.error(`[sequence] ${row.id} still not recorded:`, error);
    }
  }
}

/**
 * Ends the waiting retries of enrollments that stopped: the message becomes
 * `failed` with the reason, its step `cancelled`. A row that an attempt holds
 * is not due, so it is left to that attempt, which passes its `outboxId`.
 */
export async function settleStoppedSequenceMail(
  db: Db,
  outboxId?: string,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const stopped = and(
    eq(outboxEmails.status, "pending"),
    outboxId
      ? eq(outboxEmails.id, outboxId)
      : lte(outboxEmails.nextRetryAt, now),
    sql`NOT ${sequenceMailMaySend}`,
  );
  // The outbox row last: the others are found through it.
  await db.batch([
    db
      .update(sentEmails)
      .set({ status: "failed" })
      .where(
        and(
          inArray(
            sentEmails.id,
            db
              .select({ id: outboxEmails.sentEmailId })
              .from(outboxEmails)
              .where(stopped),
          ),
          ne(sentEmails.status, "sent"),
        ),
      ),
    db
      .update(sequenceEmails)
      .set({ status: "cancelled" })
      .where(
        and(
          inArray(
            sequenceEmails.id,
            db
              .select({ id: outboxEmails.sequenceEmailId })
              .from(outboxEmails)
              .where(stopped),
          ),
          // A step that had failed for good stays so.
          inArray(sequenceEmails.status, [...WAITING_STEP, "retrying"]),
        ),
      ),
    db
      .update(outboxEmails)
      .set({
        status: "failed",
        lastError: stoppedMessage,
        updatedAt: now,
      })
      .where(stopped),
  ]);
}
