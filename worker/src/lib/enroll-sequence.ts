import { AUDIT_ACTIONS } from "./audit/events";
import { recordAudit } from "./audit/record";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { people } from "../db/people.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequences } from "../db/sequences.schema";
import { findPersonIdByEmail } from "./find-person";
import { assertInboxAllowed, type AllowedInboxes } from "./inbox-permissions";
import { isDemoMode } from "./is-dev";
import type { TemplateVariables } from "./interpolate";
import { findOrCreatePersonId } from "./sent-bookkeeping";
import type { SequenceEmailMessage } from "./sequence-processor";
import {
  canUseTemplate,
  templatesBySlug,
  usableSequences,
} from "./template-access";

export type EnrollSequenceInput = {
  personId?: string;
  personEmail?: string;
  fromAddress: string;
  variables: TemplateVariables;
  skipSteps: number[];
  delayOverrides: Record<string, number>;
};

export type EnrollSequenceParams = {
  db: DrizzleD1Database<any>;
  env: CloudflareBindings;
  sequenceId: string;
  input: EnrollSequenceInput;
  allowed: AllowedInboxes;
  /** The user who enrolls, whose `allowed` this is. */
  enrolledBy: string;
};

export type EnrollmentRecord = {
  id: string;
  sequenceId: string;
  personId: string;
  fromAddress: string;
  status: string;
  variables: TemplateVariables;
  enrolledAt: number;
  cancelledAt: number | null;
};

export type ScheduledEmailRecord = {
  id: string;
  enrollmentId: string;
  stepOrder: number;
  templateSlug: string;
  scheduledAt: number;
  status: string;
  sentAt: number | null;
  sentEmailId: string | null;
};

export type EnrollSequenceSuccess = {
  ok: true;
  enrollment: EnrollmentRecord;
  scheduledEmails: ScheduledEmailRecord[];
};

export type EnrollSequenceFailure = {
  ok: false;
  code:
    | "SEQUENCE_NOT_FOUND"
    | "PERSON_NOT_FOUND"
    | "ALREADY_ENROLLED"
    | "NO_STEPS_REMAINING"
    | "TEMPLATE_NOT_FOUND";
  message: string;
};

export type EnrollSequenceResult =
  | EnrollSequenceSuccess
  | EnrollSequenceFailure;

/** Schedules land on hour boundaries so batched steps share a cron tick. */
function snapToNextHour(timestampSeconds: number): number {
  const ms = timestampSeconds * 1000;
  const date = new Date(ms);
  date.setMinutes(0, 0, 0);
  date.setHours(date.getHours() + 1);
  return Math.floor(date.getTime() / 1000);
}

/**
 * Enroll a person into a sequence, computing every scheduled send time upfront.
 *
 * Failure modes callers must surface are returned rather than thrown so this
 * can back both the HTTP route and the MCP tool; only the inbox permission
 * check throws (HTTPException), matching the routers' existing behavior.
 */
export async function enrollPersonInSequence(
  params: EnrollSequenceParams,
): Promise<EnrollSequenceResult> {
  const { db, env, sequenceId, input, allowed, enrolledBy } = params;
  const {
    personId: inputPersonId,
    personEmail,
    fromAddress: rawFromAddress,
    variables,
    skipSteps,
    delayOverrides,
  } = input;
  const now = Math.floor(Date.now() / 1000);
  const fromAddress = rawFromAddress.trim().toLowerCase();

  // Check inbox permission before any other work
  assertInboxAllowed(allowed, fromAddress);

  // Validate sequence exists
  const seqRows = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, sequenceId))
    .limit(1);

  // Every step counts, skipped ones too: the caller sees all of a sequence or
  // none of it. Before the contact below is created.
  const [sequence] = await usableSequences(db, allowed, seqRows);
  if (!sequence) {
    return {
      ok: false,
      code: "SEQUENCE_NOT_FOUND",
      message: "Sequence not found",
    };
  }

  // Filter out skipped steps
  const activeSteps = sequence.steps.filter(
    (s) => !skipSteps.includes(s.order),
  );

  if (activeSteps.length === 0) {
    return {
      ok: false,
      code: "NO_STEPS_REMAINING",
      message: "At least one step must remain after skipping",
    };
  }

  // A step whose template was deleted could never send.
  const templates = await templatesBySlug(
    db,
    activeSteps.map((s) => s.templateSlug),
  );
  const missing = activeSteps.find(({ templateSlug }) => {
    const template = templates.get(templateSlug);
    return !template || !canUseTemplate(allowed, template);
  });
  if (missing) {
    return {
      ok: false,
      code: "TEMPLATE_NOT_FOUND",
      message: `Template "${missing.templateSlug}" not found`,
    };
  }

  // Resolve person: by ID, or by email (create if needed). Last of the checks,
  // so a refused call leaves no new contact behind.
  let personId: string;
  let email: string;
  if (inputPersonId) {
    const personRows = await db
      .select({ email: people.email })
      .from(people)
      .where(eq(people.id, inputPersonId))
      .limit(1);
    if (personRows.length === 0) {
      return {
        ok: false,
        code: "PERSON_NOT_FOUND",
        message: "Person not found",
      };
    }
    personId = inputPersonId;
    email = personRows[0].email.toLowerCase();
  } else {
    // personEmail is guaranteed by the schema refinement
    email = personEmail!.trim().toLowerCase();
    // The lowercase row first: an older one may differ from it by capitals.
    const exact = await db
      .select({ id: people.id })
      .from(people)
      .where(eq(people.email, email))
      .limit(1);
    personId =
      exact[0]?.id ??
      (await findPersonIdByEmail(db, email)) ??
      (await findOrCreatePersonId(db, email, now));
  }

  const enrollmentId = nanoid();
  const enrollment = {
    id: enrollmentId,
    sequenceId,
    personId,
    fromAddress,
    status: "active",
    variables: JSON.stringify(variables),
    enrolledAt: now,
    cancelledAt: null,
  };

  // Outbox emails with computed schedule
  // First email sends immediately; subsequent emails accumulate delays from
  // snapToNextHour(now) so each step fires delayHours after the previous one.
  const baseTime = snapToNextHour(now);
  let cumulativeHours = 0;
  const scheduledEmails = activeSteps.map((step, index) => {
    const delayHours =
      step.order.toString() in delayOverrides
        ? delayOverrides[step.order.toString()]
        : step.delayHours;

    const isFirstEmail = index === 0;
    if (!isFirstEmail) cumulativeHours += delayHours;
    return {
      id: nanoid(),
      enrollmentId,
      stepOrder: step.order,
      templateSlug: step.templateSlug,
      scheduledAt: isFirstEmail ? now : baseTime + cumulativeHours * 3600,
      // The first one too: if its push below fails, the hourly run takes it.
      status: "pending",
      sentAt: null,
      sentEmailId: null,
    };
  });

  // What the delivery checks; it stays out of the answer to the caller.
  const storedEmails = scheduledEmails.map((email) => ({
    ...email,
    templateId: templates.get(email.templateSlug)!.id,
  }));

  // One batch, with the check inside the write, so calls that arrive together
  // enroll once. The person is matched by id as well as by address: SQLite's
  // lower() folds ASCII only. The emails travel as one JSON parameter to stay
  // under D1's limit of 100 bound parameters. Both selects list every column
  // in schema order.
  const [inserted] = await db.batch([
    db.insert(sequenceEnrollments).select(
      sql`SELECT ${enrollmentId}, ${sequenceId}, ${personId}, ${enrollment.status},
            ${enrollment.variables}, ${fromAddress}, ${now}, NULL, ${enrolledBy}
          WHERE NOT EXISTS (
            SELECT 1 FROM sequence_enrollments e
            JOIN people p ON p.id = e.person_id
            WHERE e.status = 'active'
              AND (e.person_id = ${personId} OR lower(p.email) = ${email})
          )`,
    ),
    db.insert(sequenceEmails).select(
      sql`SELECT value ->> 'id', value ->> 'enrollmentId', value ->> 'stepOrder',
            value ->> 'templateSlug', value ->> 'scheduledAt',
            value ->> 'status', value ->> 'sentAt', value ->> 'sentEmailId',
            value ->> 'templateId', NULL
          FROM json_each(${JSON.stringify(storedEmails)})
          WHERE EXISTS (
            SELECT 1 FROM sequence_enrollments WHERE id = ${enrollmentId}
          )`,
    ),
  ]);

  if (inserted.meta.changes === 0) {
    return {
      ok: false,
      code: "ALREADY_ENROLLED",
      message: "Person is already in an active sequence",
    };
  }

  // Immediately queue the first email so it sends without waiting for cron.
  // Skipped in demo mode where no EMAIL_QUEUE binding exists.
  if (!isDemoMode(env)) {
    const firstEmail = scheduledEmails[0];
    const message: SequenceEmailMessage = { sequenceEmailId: firstEmail.id };
    try {
      await env.EMAIL_QUEUE.send(message);
      await db
        .update(sequenceEmails)
        .set({ status: "queued", queuedAt: now })
        .where(
          and(
            eq(sequenceEmails.id, firstEmail.id),
            // The consumer may have sent it already.
            eq(sequenceEmails.status, "pending"),
          ),
        );
      firstEmail.status = "queued";
    } catch (error) {
      // The person is enrolled: the step stays due, for the hourly run.
      console.error(
        `[sequence] first step ${firstEmail.id} waits for the hourly run:`,
        error,
      );
    }
  }

  await recordAudit(db, {
    action: AUDIT_ACTIONS.sequenceEnrolled,
    targetType: "sequence",
    targetId: sequenceId,
    inbox: fromAddress,
    summary: `Enrolled a contact in a sequence from ${fromAddress}`,
    details: {
      enrollmentId,
      personId,
      steps: scheduledEmails.length,
    },
  });

  return {
    ok: true,
    enrollment: { ...enrollment, variables },
    scheduledEmails,
  };
}
