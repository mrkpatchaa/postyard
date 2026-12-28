import { eq, and, between, inArray, isNotNull, lte, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { createEmailSender, type EmailSender } from "./email-sender";
import { isDemoMode } from "./is-dev";
import { createDb } from "../db/client";
import { users } from "../db/auth.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { people } from "../db/people.schema";
import {
  interpolate,
  TemplateParseError,
  type TemplateVariables,
} from "./interpolate";
import { attemptOutboxRow } from "./outbox";
import { claimSequenceStep, WAITING_STEP } from "./sequence-delivery";
import {
  isQueuedByOlderVersion,
  recordOlderStep,
  settleUnrecorded,
} from "./sequence-older-steps";
import { completeEnrollmentIfDone } from "./enrollment-completion";
import { queryBudgetLeft } from "./query-budget";
import { AUDIT_ACTIONS } from "./audit/events";
import { recordAudit } from "./audit/record";
import {
  resolveAllowedInboxes,
  type AllowedInboxes,
} from "./inbox-permissions";
import { canUseTemplate, type TemplateOwner } from "./template-access";

export interface SequenceEmailMessage {
  sequenceEmailId: string;
}

/** Due emails one run queues at most; the next run takes the rest. */
const DISPATCH_LIMIT = 1100;
/**
 * Emails marked by one statement and pushed by one queue call. D1 (100
 * parameters) and a queue batch (100 messages) would allow more, but a crash
 * between the mark and the push leaves the whole chunk `queued` until a later
 * run: so keep it small.
 */
const DISPATCH_CHUNK = 25;

/** A step still `queued` this long after its time is pushed again. */
const REQUEUE_AFTER = 3600;
const REQUEUE_BEFORE = 24 * 3600;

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

  // Pending emails that are due, and those a crash or a lost message left
  // `queued`. Pushing one that is only slow again is harmless: a step is
  // claimed once. One that is more than a day late is not sent by itself, nor
  // is one an older version queued (no `queued_at`), which claimed nothing.
  const dueEmails = await db
    .select({ id: sequenceEmails.id })
    .from(sequenceEmails)
    .where(
      or(
        and(
          eq(sequenceEmails.status, "pending"),
          lte(sequenceEmails.scheduledAt, now),
        ),
        and(
          eq(sequenceEmails.status, "queued"),
          isNotNull(sequenceEmails.queuedAt),
          between(
            sequenceEmails.scheduledAt,
            now - REQUEUE_BEFORE,
            now - REQUEUE_AFTER,
          ),
        ),
      ),
    )
    .orderBy(sequenceEmails.scheduledAt)
    .limit(DISPATCH_LIMIT);

  if (dueEmails.length === 0) return;

  // Mark as queued first, then push to queue.
  let queued = 0;
  for (let start = 0; start < dueEmails.length; start += DISPATCH_CHUNK) {
    // One query to mark a chunk, and one to give it back if the push fails.
    if (queryBudgetLeft() < 2) break;
    const ids = dueEmails
      .slice(start, start + DISPATCH_CHUNK)
      .map((email) => email.id);
    // Only those still waiting: one cancelled since the read stays cancelled.
    const marked = await db
      .update(sequenceEmails)
      .set({ status: "queued", queuedAt: now })
      .where(
        and(
          inArray(sequenceEmails.id, ids),
          inArray(sequenceEmails.status, WAITING_STEP),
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
      // Due again at the next run, instead of an hour later. Only those this
      // call marked: another run may have queued the others. If some messages
      // did go out, the first delivery claims the step.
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
 *
 * False when another delivery took the step meanwhile: it is left as it is.
 */
async function failStep(
  db: ReturnType<typeof drizzle>,
  sequenceEmailId: string,
  enrollmentId: string,
): Promise<boolean> {
  const failed = await db
    .update(sequenceEmails)
    .set({ status: "failed" })
    .where(
      and(
        eq(sequenceEmails.id, sequenceEmailId),
        inArray(sequenceEmails.status, WAITING_STEP),
      ),
    )
    .returning({ id: sequenceEmails.id });
  await completeEnrollmentIfDone(db, enrollmentId);
  return failed.length > 0;
}

/**
 * Why a step may not send the template its slug names now, or null. The slug
 * of a deleted template can be given to a new one, which goes out only if the
 * person who enrolled may use it. A template that is still the one of the
 * enrollment goes out, also after it moved to another inbox
 * (docs/templates.md), and so does every step from before migration 0105.
 */
async function templateRefusal(
  db: DrizzleD1Database<any>,
  enrollment: { enrolledBy: string | null },
  step: { templateSlug: string; templateId: string | null },
  template: TemplateOwner | undefined,
): Promise<string | null> {
  if (!template) return `its template "${step.templateSlug}" no longer exists`;
  if (step.templateId === null || step.templateId === template.id) return null;

  const [enroller] = enrollment.enrolledBy
    ? await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(eq(users.id, enrollment.enrolledBy))
        .limit(1)
    : [];
  const allowed: AllowedInboxes = enroller
    ? await resolveAllowedInboxes(db, enroller)
    : { isAdmin: false, inboxes: [] };
  return canUseTemplate(allowed, template)
    ? null
    : `the name "${step.templateSlug}" now belongs to another template, which the person who enrolled the contact may not use`;
}

export async function processSequenceEmail(
  db: ReturnType<typeof drizzle>,
  sender: EmailSender,
  env: CloudflareBindings,
  sequenceEmailId: string,
  /** How often the queue delivered this message, this time included. */
  delivery = 1,
): Promise<void> {
  // Fetch the step
  const emailRows = await db
    .select()
    .from(sequenceEmails)
    .where(eq(sequenceEmails.id, sequenceEmailId))
    .limit(1);

  if (emailRows.length === 0) return;
  const seqEmail = emailRows[0];

  // Bail if already taken, cancelled or sent
  if (!WAITING_STEP.includes(seqEmail.status)) return;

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
      .where(
        and(
          eq(sequenceEmails.id, sequenceEmailId),
          inArray(sequenceEmails.status, WAITING_STEP),
        ),
      );
    return;
  }

  if (await recordOlderStep(db, seqEmail, enrollment)) return;
  // An older version queued a step once, so its first delivery was not tried
  // before. A later one may have gone out.
  if (delivery > 1 && isQueuedByOlderVersion(seqEmail)) {
    await settleUnrecorded(db, seqEmail, enrollment);
    return;
  }

  // Fetch the template
  const templateRows = await db
    .select()
    .from(emailTemplates)
    .where(eq(emailTemplates.slug, seqEmail.templateSlug))
    .limit(1);

  const template = templateRows[0];
  const refusal = await templateRefusal(db, enrollment, seqEmail, template);
  if (refusal) {
    if (!(await failStep(db, sequenceEmailId, enrollment.id))) return;
    await recordAudit(db, {
      action: AUDIT_ACTIONS.sequenceStepFailed,
      targetType: "sequence",
      targetId: enrollment.sequenceId,
      inbox: fromAddress,
      summary: `Step ${seqEmail.stepOrder} of an enrollment was not sent: ${refusal}`,
      details: {
        enrollmentId: enrollment.id,
        personId: enrollment.personId,
        template: seqEmail.templateSlug,
      },
    });
    return;
  }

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

  const outboxId = await claimSequenceStep(db, {
    sequenceEmailId,
    fromAddress,
    to: person.email,
    subject: renderedSubject,
    html: renderedHtml,
  });
  // Another delivery of this step got there first, or it was cancelled.
  if (!outboxId) return;
  await attemptOutboxRow(db, env, sender, outboxId);
}
