import { threadKeyForNewMessage } from "./messages/thread-key";
import { eq, and, inArray, lte } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createEmailSender, type EmailSender } from "./email-sender";
import { isDemoMode } from "./is-dev";
import { createDb } from "../db/client";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { people } from "../db/people.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import {
  interpolate,
  TemplateParseError,
  type TemplateVariables,
} from "./interpolate";
import { formatFromAddress } from "./format-from-address";
import { deliveredMessageId, generateMessageId } from "./message-id";
import { sendViaOutbox } from "./outbox";
import { completeEnrollmentIfDone } from "./enrollment-completion";
import { queryBudgetLeft } from "./query-budget";

export interface SequenceEmailMessage {
  sequenceEmailId: string;
}

/** Due emails one run queues at most; the next run takes the rest. */
const DISPATCH_LIMIT = 1100;
/**
 * Emails marked by one statement and pushed by one queue call. D1 (100
 * parameters) and a queue batch (100 messages) would allow more, but a crash
 * between the mark and the push strands the whole chunk in `queued`, as it
 * stranded one email when they were pushed one by one: so keep it small.
 */
const DISPATCH_CHUNK = 25;

/**
 * Cron handler: find due pending emails, those due longest first, and push
 * them onto the queue.
 */
export async function handleScheduled(env: CloudflareBindings): Promise<void> {
  // Demo deploys have no EMAIL_QUEUE binding and no cron trigger, but guard
  // here too so this can't crash if invoked manually.
  if (isDemoMode(env)) {
    console.log("[demo] Skipping scheduled sequence dispatch");
    return;
  }
  const db = createDb(env);
  const now = Math.floor(Date.now() / 1000);

  // Find pending emails that are due
  const dueEmails = await db
    .select({ id: sequenceEmails.id })
    .from(sequenceEmails)
    .where(
      and(
        eq(sequenceEmails.status, "pending"),
        lte(sequenceEmails.scheduledAt, now),
      ),
    )
    .orderBy(sequenceEmails.scheduledAt)
    .limit(DISPATCH_LIMIT);

  if (dueEmails.length === 0) return;

  // Mark as queued first (prevents re-pickup on crash), then push to queue.
  let queued = 0;
  for (let start = 0; start < dueEmails.length; start += DISPATCH_CHUNK) {
    // One query to mark a chunk, and one to give it back if the push fails.
    if (queryBudgetLeft() < 2) break;
    const ids = dueEmails
      .slice(start, start + DISPATCH_CHUNK)
      .map((email) => email.id);
    // Only those still pending: one cancelled since the read stays cancelled.
    const marked = await db
      .update(sequenceEmails)
      .set({ status: "queued" })
      .where(
        and(
          inArray(sequenceEmails.id, ids),
          eq(sequenceEmails.status, "pending"),
        ),
      )
      .returning({ id: sequenceEmails.id });
    if (marked.length === 0) continue;

    try {
      await env.EMAIL_QUEUE.sendBatch(
        marked.map(({ id }) => {
          const body: SequenceEmailMessage = { sequenceEmailId: id };
          return { body };
        }),
      );
    } catch (err) {
      // Nobody else looks at a queued email, so a whole chunk would be lost.
      // Only those this call marked: another run may have queued the others.
      // If some messages did go out, the consumer drops them (the email is
      // not queued) and the next run queues it again.
      await db
        .update(sequenceEmails)
        .set({ status: "pending" })
        .where(
          and(
            inArray(
              sequenceEmails.id,
              marked.map(({ id }) => id),
            ),
            eq(sequenceEmails.status, "queued"),
          ),
        );
      throw err;
    }
    queued += marked.length;
  }

  console.log(`Queued ${queued}/${dueEmails.length} due sequence emails`);
}

/**
 * Queue consumer: process a batch of sequence email messages.
 */
/**
 * Mark a step terminally failed and settle the enrollment.
 *
 * Every terminal branch must go through here rather than updating the row and
 * returning. `completeEnrollmentIfDone` lives at the very end of
 * `processSequenceEmail`, so an early return skips it and leaves the
 * enrollment `active` with no outstanding steps — and since
 * `enrollPersonInSequence` refuses to enroll anyone who already has an active
 * enrollment, that contact can never be enrolled in any sequence again. A
 * failed final step should end the drip, not wedge the person.
 */
async function failStep(
  db: ReturnType<typeof drizzle>,
  sequenceEmailId: string,
  enrollmentId: string,
): Promise<void> {
  await db
    .update(sequenceEmails)
    .set({ status: "failed" })
    .where(eq(sequenceEmails.id, sequenceEmailId));
  await completeEnrollmentIfDone(db, enrollmentId);
}

export async function processSequenceEmail(
  db: ReturnType<typeof drizzle>,
  sender: EmailSender,
  env: CloudflareBindings,
  sequenceEmailId: string,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  // Fetch the outbox row
  const emailRows = await db
    .select()
    .from(sequenceEmails)
    .where(eq(sequenceEmails.id, sequenceEmailId))
    .limit(1);

  if (emailRows.length === 0) return;
  const seqEmail = emailRows[0];

  // Bail if not queued (already cancelled or sent)
  if (seqEmail.status !== "queued") return;

  // Fetch enrollment — bail if not active
  const enrollmentRows = await db
    .select()
    .from(sequenceEnrollments)
    .where(eq(sequenceEnrollments.id, seqEmail.enrollmentId))
    .limit(1);

  if (enrollmentRows.length === 0) return;
  const enrollment = enrollmentRows[0];

  // Enrollment rows created before canonicalization may still carry casing.
  // Normalize on read so every downstream outbox/sent write is scoped to the
  // same canonical inbox key even before migration 0051 has run.
  const fromAddress = enrollment.fromAddress.trim().toLowerCase();

  if (enrollment.status !== "active") {
    // Enrollment was cancelled while queued — mark email as cancelled
    await db
      .update(sequenceEmails)
      .set({ status: "cancelled" })
      .where(eq(sequenceEmails.id, sequenceEmailId));
    return;
  }

  // Crash-redelivery guard: if the queue message is redelivered after a crash
  // mid-bookkeeping (e.g. the sentEmails insert threw), an outbox row may already
  // exist for this step even though the step status is still "queued". Sending again
  // would insert a second outbox row and generate a duplicate email. Instead, repair:
  // insert the missing sentEmails row (no-op if it already exists) and flip the step
  // to "retrying" so the outbox owns the retry from here.
  const existingOutboxRows = await db
    .select()
    .from(outboxEmails)
    .where(eq(outboxEmails.sequenceEmailId, sequenceEmailId))
    .limit(1);
  if (existingOutboxRows.length > 0) {
    const outboxRow = existingOutboxRows[0];
    const repairNow = Math.floor(Date.now() / 1000);
    const repairMessageId: string | null = outboxRow.headers
      ? (JSON.parse(outboxRow.headers)["Message-ID"] ?? null)
      : null;
    await db
      .insert(sentEmails)
      .values({
        id: outboxRow.sentEmailId,
        personId: enrollment.personId,
        fromAddress,
        toAddress: outboxRow.toAddress,
        subject: outboxRow.subject,
        bodyHtml: outboxRow.bodyHtml ?? null,
        bodyText: outboxRow.bodyText ?? null,
        messageId: repairMessageId,
        // Each sequence step is its own thread in a headers-mode inbox.
        threadKey: await threadKeyForNewMessage(db, {
          inbox: fromAddress,
          messageId: repairMessageId,
        }),
        status: "retrying" as const,
        sequenceId: enrollment.sequenceId,
        sequenceEnrollmentId: enrollment.id,
        sentAt: repairNow,
        createdAt: repairNow,
      })
      .onConflictDoNothing();
    await db
      .update(sequenceEmails)
      .set({ status: "retrying" })
      .where(eq(sequenceEmails.id, sequenceEmailId));
    return;
  }

  // Fetch the template
  const templateRows = await db
    .select()
    .from(emailTemplates)
    .where(eq(emailTemplates.slug, seqEmail.templateSlug))
    .limit(1);

  if (templateRows.length === 0) {
    await failStep(db, sequenceEmailId, enrollment.id);
    return;
  }

  const template = templateRows[0];

  // Fetch person for auto-variables
  const personRows = await db
    .select()
    .from(people)
    .where(eq(people.id, enrollment.personId))
    .limit(1);

  if (personRows.length === 0) {
    await failStep(db, sequenceEmailId, enrollment.id);
    return;
  }

  const person = personRows[0];

  // Merge variables: person auto-vars + enrollment custom vars (custom wins)
  const customVars: TemplateVariables = JSON.parse(enrollment.variables);
  const mergedVars: TemplateVariables = {
    name: person.name ?? "",
    email: person.email,
    ...customVars,
  };

  // Interpolate template. The subject is a plain-text header, so it renders
  // without HTML escaping; the body is HTML and stays escaped.
  //
  // A malformed template (unbalanced sections, unknown filter) throws
  // TemplateParseError. Without this catch the throw would reach the queue
  // handler, which retries — leaving the row stuck on "queued" forever and
  // the enrollment never completing. Treat it as final, exactly like a
  // missing template or missing person above.
  let renderedSubject: string;
  let renderedHtml: string;
  try {
    renderedSubject = interpolate(template.subject, mergedVars, {
      escape: false,
    });
    renderedHtml = interpolate(template.bodyHtml, mergedVars);
  } catch (err) {
    if (err instanceof TemplateParseError) {
      console.error(
        "[sequence] template parse error",
        JSON.stringify({
          sequenceEmailId,
          templateSlug: seqEmail.templateSlug,
          error: err.message,
        }),
      );
      await failStep(db, sequenceEmailId, enrollment.id);
      return;
    }
    throw err;
  }

  const messageId = generateMessageId(fromAddress);
  const formattedFrom = await formatFromAddress(db, fromAddress);
  const sentId = nanoid();
  const { outcome, send: sendResult } = await sendViaOutbox({
    db,
    env,
    sender,
    sentEmailId: sentId,
    sequenceEmailId,
    fromAddress,
    from: formattedFrom,
    to: person.email,
    subject: renderedSubject,
    html: renderedHtml,
    headers: { "Message-ID": messageId },
  });

  if (outcome === "suppressed") {
    // Recipient is on the suppression list — skip transport, mark suppressed,
    // do NOT retry. Suppression is a final state. sentAt's semantic is "time
    // the transport was called" — no transport call happened, so it stays null.
    console.log(
      "[sequence] recipient suppressed",
      JSON.stringify({
        sequenceEmailId,
        from: fromAddress,
        suppressed: sendResult.suppressed,
      }),
    );
    await db
      .update(sequenceEmails)
      .set({ status: "suppressed" })
      .where(eq(sequenceEmails.id, sequenceEmailId));
  } else {
    const result = sendResult.result!;

    // Store sent email record. The helper may have mutated the body to
    // interpolate {{unsubscribe_url}} or auto-append a footer — record
    // exactly what was on the wire, not the pre-helper template render.
    const storedMessageId = deliveredMessageId(messageId, result);
    await db.insert(sentEmails).values({
      id: sentId,
      personId: person.id,
      fromAddress,
      toAddress: person.email,
      subject: renderedSubject,
      bodyHtml: sendResult.renderedHtml ?? renderedHtml,
      bodyText: sendResult.renderedText ?? null,
      messageId: storedMessageId,
      threadKey: await threadKeyForNewMessage(db, {
        inbox: fromAddress,
        messageId: storedMessageId,
      }),
      resendId: result.id,
      status: outcome,
      sequenceId: enrollment.sequenceId,
      sequenceEnrollmentId: enrollment.id,
      sentAt: now,
      createdAt: now,
    });

    if (outcome === "retrying") {
      // The outbox owns the retry from here; the queue message is ACKed.
      await db
        .update(sequenceEmails)
        .set({ status: "retrying" })
        .where(eq(sequenceEmails.id, sequenceEmailId));
      return;
    }

    if (outcome === "failed") {
      await db
        .update(sequenceEmails)
        .set({ status: "failed" })
        .where(eq(sequenceEmails.id, sequenceEmailId));
    } else {
      await db
        .update(sequenceEmails)
        .set({ status: "sent", sentAt: now, sentEmailId: sentId })
        .where(eq(sequenceEmails.id, sequenceEmailId));
    }
  }

  await completeEnrollmentIfDone(db, enrollment.id);
}
