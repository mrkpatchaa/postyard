import { getTableColumns, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";
import { emailTemplates } from "../db/email-templates.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequences } from "../db/sequences.schema";
import {
  isInboxAllowed,
  jsonList,
  type AllowedInboxes,
} from "./inbox-permissions";

type TemplateInbox = { fromAddress: string | null };

/** Global, or of an inbox the caller may use. */
export function canUseTemplate(
  allowed: AllowedInboxes,
  template: TemplateInbox,
): boolean {
  return (
    template.fromAddress === null ||
    isInboxAllowed(allowed, template.fromAddress)
  );
}

/** Only an admin changes a global template: it goes out from every inbox. */
export function canEditTemplate(
  allowed: AllowedInboxes,
  template: TemplateInbox,
): boolean {
  return (
    allowed.isAdmin ||
    (template.fromAddress !== null && canUseTemplate(allowed, template))
  );
}

export type TemplateOwner = { id: string; fromAddress: string | null };

/**
 * The id and inbox of each template that exists, by slug. A slug that is
 * missing from the map has no template.
 */
export async function templatesBySlug(
  db: DrizzleD1Database<any>,
  slugs: string[],
): Promise<Map<string, TemplateOwner>> {
  const rows = await db
    .select({
      slug: emailTemplates.slug,
      id: emailTemplates.id,
      fromAddress: emailTemplates.fromAddress,
    })
    .from(emailTemplates)
    .where(sql`${emailTemplates.slug} IN ${jsonList([...new Set(slugs)])}`);
  return new Map(rows.map(({ slug, ...template }) => [slug, template]));
}

/**
 * Whether the caller may use the template of each of these slugs. A template
 * that is gone could have been anyone's, so only an admin still sees its steps.
 */
function mayUseAll(
  allowed: AllowedInboxes,
  templates: Map<string, TemplateOwner>,
  slugs: string[],
): boolean {
  return (
    allowed.isAdmin ||
    slugs.every((slug) => {
      const template = templates.get(slug);
      return !!template && canUseTemplate(allowed, template);
    })
  );
}

const StoredStepsSchema = z.array(
  z.object({
    order: z.number(),
    templateSlug: z.string(),
    delayHours: z.number(),
  }),
);
export type SequenceStep = z.infer<typeof StoredStepsSchema>[number];

/** The steps of a stored sequence, or null when they cannot be read. */
export function readSequenceSteps(stored: string): SequenceStep[] | null {
  try {
    return StoredStepsSchema.parse(JSON.parse(stored));
  } catch {
    return null;
  }
}

/**
 * The stored sequences the caller may see and use, with their steps read:
 * those with no step on a template hidden from them. A sequence mails its
 * templates' content to whoever is enrolled, so using one is a way to read
 * them. A step whose template was deleted hides the sequence too, from everybody
 * but an admin. A sequence whose steps cannot be read is left out for everybody. One query for all the
 * sequences together.
 */
export async function usableSequences<T extends { steps: string }>(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  stored: T[],
): Promise<Array<Omit<T, "steps"> & { steps: SequenceStep[] }>> {
  const readable = stored.flatMap((row) => {
    const steps = readSequenceSteps(row.steps);
    return steps ? [{ ...row, steps }] : [];
  });
  if (allowed.isAdmin) return readable;
  const slugsOf = (row: { steps: SequenceStep[] }) =>
    row.steps.map((step) => step.templateSlug);
  const templates = await templatesBySlug(db, readable.flatMap(slugsOf));
  return readable.filter((row) => mayUseAll(allowed, templates, slugsOf(row)));
}

// Which template a step was enrolled with, and when it was queued, is for the
// delivery only (lib/sequence-processor.ts): no route returns them.
const {
  templateId: _templateId,
  queuedAt: _queuedAt,
  ...scheduledEmailColumns
} = getTableColumns(sequenceEmails);
type ScheduledEmail = Omit<
  typeof sequenceEmails.$inferSelect,
  "templateId" | "queuedAt"
>;

/**
 * Per enrollment id, the name of its sequence and its scheduled emails. A
 * caller who may not see the sequence gets no name and no emails, and must not
 * be shown the enrollment's variables: the sequence itself is hidden, or a step
 * scheduled for this enrollment is on a hidden or deleted template (the sequence may have
 * been edited since). One round of queries for all the enrollments together.
 */
export async function visibleSchedules(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  enrollments: Array<{ id: string; sequenceId: string }>,
): Promise<
  Map<string, { sequenceName: string | null; emails: ScheduledEmail[] }>
> {
  const usable = await usableSequences(
    db,
    allowed,
    await db
      .select()
      .from(sequences)
      .where(
        sql`${sequences.id} IN ${jsonList([...new Set(enrollments.map((e) => e.sequenceId))])}`,
      ),
  );
  const names = new Map(usable.map(({ id, name }) => [id, name]));

  const scheduled = await db
    .select(scheduledEmailColumns)
    .from(sequenceEmails)
    .where(
      sql`${sequenceEmails.enrollmentId} IN ${jsonList(enrollments.map((e) => e.id))}`,
    )
    .orderBy(sequenceEmails.stepOrder);
  const byEnrollment = new Map<string, ScheduledEmail[]>();
  for (const email of scheduled) {
    const emails = byEnrollment.get(email.enrollmentId);
    if (emails) emails.push(email);
    else byEnrollment.set(email.enrollmentId, [email]);
  }

  const templates: Map<string, TemplateOwner> = allowed.isAdmin
    ? new Map()
    : await templatesBySlug(
        db,
        scheduled.map((email) => email.templateSlug),
      );
  return new Map(
    enrollments.map(({ id, sequenceId }) => {
      const emails = byEnrollment.get(id) ?? [];
      const sequenceName = names.get(sequenceId);
      const visible =
        sequenceName !== undefined &&
        mayUseAll(
          allowed,
          templates,
          emails.map((email) => email.templateSlug),
        );
      return [
        id,
        visible ? { sequenceName, emails } : { sequenceName: null, emails: [] },
      ];
    }),
  );
}
