import { auditSequenceCancelled } from "../lib/audit/crm-events";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { eq, and, getTableColumns, inArray } from "drizzle-orm";
import {
  inboxFilter,
  isInboxAllowed,
  type AllowedInboxes,
} from "../lib/inbox-permissions";
import { nanoid } from "nanoid";
import { sequences } from "../db/sequences.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { people } from "../db/people.schema";
import { json200Response, json201Response } from "../lib/helpers";
import { enrollPersonInSequence } from "../lib/enroll-sequence";
import {
  canUseTemplate,
  readSequenceSteps,
  templatesBySlug,
  usableSequences,
  visibleSchedules,
} from "../lib/template-access";
import {
  ErrorSchema,
  inboxForbiddenResponse,
} from "../lib/openapi-send-errors";
import type { Variables } from "../variables";
import { bearerSecurity } from "../lib/openapi-auth";
import {
  templateValueSchema,
  templateVariablesSchema,
} from "../lib/template-variables-schema";

export const sequencesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

// Who enrolled is for the delivery only (lib/sequence-processor.ts): no route
// returns it.
const { enrolledBy: _enrolledBy, ...enrollmentColumns } =
  getTableColumns(sequenceEnrollments);

// --- Zod Schemas ---

const SequenceStepSchema = z.object({
  order: z.number().int().min(1),
  templateSlug: z.string(),
  delayHours: z.number().int().min(0),
});

const SequenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  steps: z.array(SequenceStepSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const CreateSequenceSchema = z.object({
  name: z.string().min(1),
  steps: z.array(SequenceStepSchema).min(1),
});

const EnrollSchema = z
  .object({
    personId: z.string().optional(),
    personEmail: z.string().email().optional(),
    fromAddress: z.string().email(),
    variables: templateVariablesSchema.optional().default({}),
    skipSteps: z.array(z.number().int()).optional().default([]),
    delayOverrides: z
      .record(z.string(), z.number().int().min(0))
      .optional()
      .default({}),
  })
  .refine((data) => data.personId || data.personEmail, {
    message: "Either personId or personEmail must be provided",
  });

const EnrollmentSchema = z.object({
  id: z.string(),
  sequenceId: z.string(),
  personId: z.string(),
  fromAddress: z.string().email().openapi({
    description: "Sender identity used for all steps in this enrollment.",
  }),
  status: z.string(),
  variables: z.record(z.string(), templateValueSchema).openapi({
    description:
      "Template variables for this enrollment. API responses return a parsed object (stored as JSON in the database). Values may be nested arrays/objects for `{{#section}}` bodies.",
  }),
  enrolledAt: z.number(),
  cancelledAt: z.number().nullable(),
});

const SequenceEmailSchema = z.object({
  id: z.string(),
  enrollmentId: z.string(),
  stepOrder: z.number(),
  templateSlug: z.string(),
  scheduledAt: z.number(),
  status: z.string().openapi({
    description:
      "`pending`, `queued`, `retrying`, `sent`, `suppressed`, `failed`, `cancelled`, or `unconfirmed`: not certain whether this was sent, so nothing sends it by itself",
  }),
  sentAt: z.number().nullable(),
  sentEmailId: z.string().nullable(),
});

const ADMIN_ONLY_ERROR = "Only an admin can change sequences.";

const adminOnlyResponse = {
  403: {
    description: "The caller is a member: only an admin changes sequences.",
    content: { "application/json": { schema: ErrorSchema } },
  },
};

const sequenceNotFoundResponse = {
  404: {
    description:
      "No such sequence, one of its templates belongs to an inbox the caller may not use, or its stored steps cannot be read.",
    content: { "application/json": { schema: ErrorSchema } },
  },
};

const stepTemplateResponse = {
  400: {
    description:
      "The body is invalid, or a step names a template that does not exist.",
    content: { "application/json": { schema: ErrorSchema } },
  },
};

/** The first template the steps name that the caller cannot use, or null. */
async function unusableTemplate(
  db: Variables["db"],
  allowed: AllowedInboxes,
  steps: Array<{ templateSlug: string }>,
): Promise<string | null> {
  const slugs = steps.map((step) => step.templateSlug);
  const templates = await templatesBySlug(db, slugs);
  const unusable = slugs.find((slug) => {
    const template = templates.get(slug);
    return !template || !canUseTemplate(allowed, template);
  });
  return unusable ?? null;
}

// --- LIST sequences ---
const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Sequences"],
  description:
    "List sequences. A member gets the ones whose templates they may all use.",
  responses: {
    ...json200Response(z.array(SequenceSchema), "List of sequences"),
  },
});

sequencesRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const rows = await db.select().from(sequences).orderBy(sequences.createdAt);
  return c.json(await usableSequences(db, c.get("allowedInboxes")!, rows), 200);
});

// --- GET single sequence ---
const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Sequences"],
  description: "Get a sequence by ID.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(SequenceSchema, "Sequence details"),
    ...sequenceNotFoundResponse,
  },
});

sequencesRouter.openapi(getRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const rows = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  const [sequence] = await usableSequences(db, c.get("allowedInboxes")!, rows);
  if (!sequence) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  return c.json(sequence, 200);
});

// --- CREATE sequence ---
const createSequenceRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Sequences"],
  description: "Create a new sequence. Admins only.",
  request: {
    body: {
      content: {
        "application/json": { schema: CreateSequenceSchema },
      },
    },
  },
  responses: {
    ...json201Response(SequenceSchema, "Sequence created"),
    ...stepTemplateResponse,
    ...adminOnlyResponse,
  },
});

sequencesRouter.openapi(createSequenceRoute, async (c) => {
  const allowed = c.get("allowedInboxes")!;
  if (!allowed.isAdmin) return c.json({ error: ADMIN_ONLY_ERROR }, 403);
  const db = c.get("db");
  const { name, steps } = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);

  // Validate that all template slugs exist
  const unusable = await unusableTemplate(db, allowed, steps);
  if (unusable !== null) {
    return c.json({ error: `Template "${unusable}" not found` }, 400);
  }

  const id = nanoid();
  const row = {
    id,
    name,
    steps: JSON.stringify(steps),
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(sequences).values(row);

  return c.json({ ...row, steps }, 201);
});

// --- UPDATE sequence ---
const updateRoute = createRoute({
  method: "put",
  path: "/{id}",
  tags: ["Sequences"],
  description: "Update a sequence. Admins only.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            name: z.string().min(1).optional(),
            steps: z.array(SequenceStepSchema).min(1).optional(),
          }),
        },
      },
    },
  },
  responses: {
    ...json200Response(SequenceSchema, "Sequence updated"),
    ...stepTemplateResponse,
    ...adminOnlyResponse,
    ...sequenceNotFoundResponse,
  },
});

sequencesRouter.openapi(updateRoute, async (c) => {
  const allowed = c.get("allowedInboxes")!;
  if (!allowed.isAdmin) return c.json({ error: ADMIN_ONLY_ERROR }, 403);
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);

  const existing = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  if (existing.length === 0 || !readSequenceSteps(existing[0].steps)) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  // Validate template slugs if steps are being updated
  if (body.steps) {
    const unusable = await unusableTemplate(db, allowed, body.steps);
    if (unusable !== null) {
      return c.json({ error: `Template "${unusable}" not found` }, 400);
    }
  }

  const updates: Record<string, any> = { updatedAt: now };
  if (body.name) updates.name = body.name;
  if (body.steps) updates.steps = JSON.stringify(body.steps);

  await db.update(sequences).set(updates).where(eq(sequences.id, id));

  const updated = await db
    .select()
    .from(sequences)
    .where(eq(sequences.id, id))
    .limit(1);

  return c.json({ ...updated[0], steps: JSON.parse(updated[0].steps) }, 200);
});

// --- DELETE sequence ---
const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Sequences"],
  description:
    "Delete a sequence (only if no active enrollments). Admins only.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(z.object({ success: z.boolean() }), "Sequence deleted"),
    400: {
      description: "Sequence has active enrollments",
      content: { "application/json": { schema: ErrorSchema } },
    },
    ...adminOnlyResponse,
  },
});

sequencesRouter.openapi(deleteRoute, async (c) => {
  if (!c.get("allowedInboxes")!.isAdmin) {
    return c.json({ error: ADMIN_ONLY_ERROR }, 403);
  }
  const db = c.get("db");
  const { id } = c.req.valid("param");

  // Check for active enrollments
  const active = await db
    .select({ id: sequenceEnrollments.id })
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.sequenceId, id),
        eq(sequenceEnrollments.status, "active"),
      ),
    )
    .limit(1);

  if (active.length > 0) {
    return c.json(
      { error: "Cannot delete sequence with active enrollments" },
      400,
    );
  }

  await db.delete(sequences).where(eq(sequences.id, id));
  return c.json({ success: true }, 200);
});

// --- ENROLL a person ---
const enrollRoute = createRoute({
  method: "post",
  path: "/{id}/enroll",
  tags: ["Sequences"],
  security: bearerSecurity,
  description:
    "Enroll a person into a sequence. Computes all scheduled send times upfront.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": { schema: EnrollSchema },
      },
    },
  },
  responses: {
    ...json201Response(
      z.object({
        enrollment: EnrollmentSchema,
        scheduledEmails: z.array(SequenceEmailSchema),
      }),
      "Person enrolled",
    ),
    400: {
      description:
        "Person already in an active sequence, all steps were skipped, or the template of a step no longer exists",
      content: { "application/json": { schema: ErrorSchema } },
    },
    ...inboxForbiddenResponse,
    404: {
      description:
        "Person not found, no such sequence, one of its templates belongs to an inbox the caller may not use, or its stored steps cannot be read",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

sequencesRouter.openapi(enrollRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const input = c.req.valid("json");

  const result = await enrollPersonInSequence({
    db,
    env: c.env,
    sequenceId: id,
    input,
    allowed: c.get("allowedInboxes")!,
    enrolledBy: c.get("user").id,
  });

  if (!result.ok) {
    const status =
      result.code === "SEQUENCE_NOT_FOUND" || result.code === "PERSON_NOT_FOUND"
        ? 404
        : 400;
    return c.json({ error: result.message }, status);
  }

  return c.json(
    {
      enrollment: result.enrollment,
      scheduledEmails: result.scheduledEmails,
    },
    201,
  );
});

// --- GET enrollment for a person ---
const getEnrollmentRoute = createRoute({
  method: "get",
  path: "/people/{personId}/enrollment",
  tags: ["Sequences"],
  description:
    "Get active enrollment and scheduled emails for a person. For an enrollment in a sequence the caller may not see, only what it takes to cancel it: no name, variables or scheduled emails.",
  request: {
    params: z.object({ personId: z.string() }),
  },
  responses: {
    ...json200Response(
      z.object({
        enrollment: EnrollmentSchema.nullable(),
        scheduledEmails: z.array(SequenceEmailSchema),
        sequenceName: z.string().nullable(),
      }),
      "Enrollment details",
    ),
  },
});

sequencesRouter.openapi(getEnrollmentRoute, async (c) => {
  const db = c.get("db");
  const { personId } = c.req.valid("param");
  const allowed = c.get("allowedInboxes")!;

  const enrollments = await db
    .select(enrollmentColumns)
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.personId, personId),
        eq(sequenceEnrollments.status, "active"),
        inboxFilter(allowed, sequenceEnrollments.fromAddress),
      ),
    )
    .limit(1);

  if (enrollments.length === 0) {
    return c.json(
      { enrollment: null, scheduledEmails: [], sequenceName: null },
      200,
    );
  }

  const enrollment = enrollments[0];

  const { sequenceName, emails } = (
    await visibleSchedules(db, allowed, [enrollment])
  ).get(enrollment.id)!;
  if (sequenceName === null) {
    return c.json(
      {
        enrollment: { ...enrollment, variables: {} },
        scheduledEmails: [],
        sequenceName: null,
      },
      200,
    );
  }

  return c.json(
    {
      enrollment: {
        ...enrollment,
        variables: JSON.parse(enrollment.variables),
      },
      scheduledEmails: emails,
      sequenceName,
    },
    200,
  );
});

// --- CANCEL enrollment ---
const cancelEnrollmentRoute = createRoute({
  method: "delete",
  path: "/enrollments/{enrollmentId}",
  tags: ["Sequences"],
  description: "Manually cancel an enrollment.",
  request: {
    params: z.object({ enrollmentId: z.string() }),
  },
  responses: {
    ...json200Response(
      z.object({ success: z.boolean() }),
      "Enrollment cancelled",
    ),
    400: {
      description: "Enrollment is not active",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description:
        "No such enrollment, or it sends from an inbox the caller may not use",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

sequencesRouter.openapi(cancelEnrollmentRoute, async (c) => {
  const db = c.get("db");
  const { enrollmentId } = c.req.valid("param");
  const now = Math.floor(Date.now() / 1000);

  const rows = await db
    .select()
    .from(sequenceEnrollments)
    .where(eq(sequenceEnrollments.id, enrollmentId))
    .limit(1);

  if (
    rows.length === 0 ||
    !isInboxAllowed(c.get("allowedInboxes")!, rows[0].fromAddress)
  ) {
    return c.json({ error: "Enrollment not found" }, 404);
  }

  if (rows[0].status !== "active") {
    return c.json({ error: "Enrollment is not active" }, 400);
  }

  // The last step may complete it, or a reply cancel it, since the read above.
  const cancelled = await db
    .update(sequenceEnrollments)
    .set({ status: "cancelled", cancelledAt: now })
    .where(
      and(
        eq(sequenceEnrollments.id, enrollmentId),
        eq(sequenceEnrollments.status, "active"),
      ),
    )
    .returning({ id: sequenceEnrollments.id });
  if (cancelled.length === 0) {
    return c.json({ error: "Enrollment is not active" }, 400);
  }

  await db
    .update(sequenceEmails)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(sequenceEmails.enrollmentId, enrollmentId),
        inArray(sequenceEmails.status, ["pending", "queued"]),
      ),
    );
  await auditSequenceCancelled(db, {
    enrollmentId,
    sequenceId: rows[0].sequenceId,
    personId: rows[0].personId,
    count: 1,
  });

  return c.json({ success: true }, 200);
});

// --- LIST enrollments for a sequence ---
const listEnrollmentsRoute = createRoute({
  method: "get",
  path: "/{id}/enrollments",
  tags: ["Sequences"],
  description:
    "List the enrollments of a sequence that send from the caller's inboxes. One with a scheduled step on a template the caller may not use comes without variables and with 0 steps.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    ...json200Response(
      z.array(
        EnrollmentSchema.extend({
          personEmail: z.string(),
          personName: z.string().nullable(),
          totalSteps: z.number(),
          sentSteps: z.number(),
          unconfirmedSteps: z.number().openapi({
            description: "Steps of which it is not certain that they were sent",
          }),
        }),
      ),
      "Enrollment list",
    ),
    ...sequenceNotFoundResponse,
  },
});

sequencesRouter.openapi(listEnrollmentsRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const allowed = c.get("allowedInboxes")!;

  const [sequence] = await usableSequences(
    db,
    allowed,
    await db.select().from(sequences).where(eq(sequences.id, id)),
  );
  if (!sequence) {
    return c.json({ error: "Sequence not found" }, 404);
  }

  const enrollments = await db
    .select(enrollmentColumns)
    .from(sequenceEnrollments)
    .where(
      and(
        eq(sequenceEnrollments.sequenceId, id),
        inboxFilter(allowed, sequenceEnrollments.fromAddress),
      ),
    )
    .orderBy(sequenceEnrollments.enrolledAt);

  const schedules = await visibleSchedules(db, allowed, enrollments);
  const result = [];
  for (const enrollment of enrollments) {
    // Get person info
    const personRow = await db
      .select({ email: people.email, name: people.name })
      .from(people)
      .where(eq(people.id, enrollment.personId))
      .limit(1);

    const { sequenceName, emails } = schedules.get(enrollment.id)!;

    result.push({
      ...enrollment,
      variables: sequenceName === null ? {} : JSON.parse(enrollment.variables),
      personEmail: personRow[0]?.email ?? "unknown",
      personName: personRow[0]?.name ?? null,
      totalSteps: emails.length,
      // 'suppressed' is a completed-but-not-delivered terminal state —
      // count it toward sentSteps so completed-via-suppression enrollments
      // show full progress in the UI.
      sentSteps: emails.filter(
        (e) => e.status === "sent" || e.status === "suppressed",
      ).length,
      unconfirmedSteps: emails.filter((e) => e.status === "unconfirmed").length,
    });
  }

  return c.json(result, 200);
});
