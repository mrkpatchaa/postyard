import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { savedReplies, type SavedReply } from "../db/saved-replies.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import {
  inboxFilter,
  isInboxAllowed,
  type AllowedInboxes,
} from "../lib/inbox-permissions";
import { bearerSecurity } from "../lib/openapi-auth";
import {
  MAX_SAVED_REPLY_BODY,
  MAX_SAVED_REPLY_NAME,
  normalizeSavedReply,
  savedReplyProblem,
} from "../lib/saved-reply-text";
import type { Variables } from "../variables";

export const savedRepliesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

const SavedReplySchema = z.object({
  id: z.string(),
  name: z.string(),
  body: z.string().openapi({
    description:
      "Plain text. Variables: {{first_name|fallback}}, {{name|fallback}}, {{email|fallback}}, {{my_name}}.",
  }),
  inbox: z
    .string()
    .nullable()
    .openapi({ description: "The inbox it belongs to; null = everyone." }),
  updatedAt: z.number(),
});

const InputSchema = z.object({
  name: z.string().openapi({
    description: `1 to ${MAX_SAVED_REPLY_NAME} characters.`,
  }),
  body: z.string().openapi({
    description: `Plain text, 1 to ${MAX_SAVED_REPLY_BODY} characters. Variables: {{first_name|fallback}}, {{name|fallback}}, {{email|fallback}}, {{my_name}}.`,
  }),
  inbox: z.string().nullable().openapi({
    description: "An inbox address, or null for everyone (admins only).",
  }),
});

const jsonResponse = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const errorResponse = (description: string) =>
  jsonResponse(z.object({ error: z.string() }), description);

const FORBIDDEN = errorResponse(
  "Not one of your inboxes, or a reply for everyone, which only admins change",
);
const NOT_FOUND = errorResponse("No such saved reply, or not in your inboxes");
const INVALID = errorResponse("Refused; `error` says why");

const ADMINS_ONLY = "Only an admin can change what everyone uses.";

function toDTO(row: SavedReply) {
  const { id, name, body, inbox, updatedAt } = row;
  return { id, name, body, inbox, updatedAt };
}

/**
 * Cleans the given fields up, or says why one of them is refused. `current`
 * is the inbox the reply is in now: it may stay there after the inbox itself
 * was deleted.
 */
async function cleanInput(
  db: DrizzleD1Database<any>,
  input: Partial<z.infer<typeof InputSchema>>,
  current: string | null = null,
): Promise<{
  error: string | null;
  values: Partial<Pick<SavedReply, "name" | "body" | "inbox">>;
}> {
  const values: Partial<Pick<SavedReply, "name" | "body" | "inbox">> = {};
  const refuse = (error: string) => ({ error, values });

  if (input.name !== undefined) {
    values.name = input.name.replace(/\s+/g, " ").trim();
    if (!values.name) return refuse("Give the reply a name.");
    if (values.name.length > MAX_SAVED_REPLY_NAME) {
      return refuse(`The name is over ${MAX_SAVED_REPLY_NAME} characters.`);
    }
  }
  if (input.body !== undefined) {
    values.body = normalizeSavedReply(input.body);
    if (!values.body) return refuse("Write the text of the reply.");
    if (values.body.length > MAX_SAVED_REPLY_BODY) {
      return refuse(`The text is over ${MAX_SAVED_REPLY_BODY} characters.`);
    }
    const problem = savedReplyProblem(values.body);
    if (problem) return refuse(problem);
  }
  if (input.inbox !== undefined) {
    values.inbox = input.inbox?.trim().toLowerCase() ?? null;
    if (values.inbox !== null && values.inbox !== current) {
      const known = await db
        .select({ email: senderIdentities.email })
        .from(senderIdentities)
        .where(sql`lower(${senderIdentities.email}) = ${values.inbox}`)
        .limit(1);
      if (known.length === 0) return refuse("There is no such inbox.");
    }
  }
  return { error: null, values };
}

/** Whether the caller may put a reply in `inbox` (null = everyone). */
function mayPutIn(allowed: AllowedInboxes, inbox: string | null): boolean {
  return inbox === null
    ? allowed.isAdmin
    : isInboxAllowed(allowed, inbox.trim());
}

/** The reply to change, or the status that says why the caller cannot. */
async function findForWrite(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  id: string,
): Promise<{ row: SavedReply | null; status: 403 | 404 }> {
  const row = await db
    .select()
    .from(savedReplies)
    .where(eq(savedReplies.id, id))
    .get();
  if (!row || (row.inbox !== null && !isInboxAllowed(allowed, row.inbox))) {
    return { row: null, status: 404 };
  }
  if (row.inbox === null && !allowed.isAdmin) return { row: null, status: 403 };
  return { row, status: 404 };
}

/**
 * The row as it was checked: one moved to another inbox meanwhile no longer
 * matches, so a write never reaches a reply the caller may not change.
 */
const asChecked = (row: SavedReply) =>
  and(
    eq(savedReplies.id, row.id),
    row.inbox === null
      ? isNull(savedReplies.inbox)
      : eq(savedReplies.inbox, row.inbox),
  );

const refusal = (status: 403 | 404) => ({
  error: status === 403 ? ADMINS_ONLY : "Saved reply not found",
});

// --- GET /api/saved-replies ---
const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Saved replies"],
  security: bearerSecurity,
  description:
    "Every saved reply the caller can use: everyone's and those of their inboxes, by name.",
  request: {
    query: z.object({
      inbox: z.string().optional().openapi({
        description: "Keep only this inbox's replies and everyone's.",
      }),
    }),
  },
  responses: {
    500: { description: "Internal server error" },
    200: jsonResponse(z.array(SavedReplySchema), "Saved replies"),
    403: errorResponse("Not one of your inboxes"),
  },
});

savedRepliesRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const inbox = c.req.valid("query").inbox?.trim().toLowerCase();
  if (inbox && !isInboxAllowed(allowed, inbox)) {
    return c.json({ error: "Inbox not allowed" }, 403);
  }
  const scope = inbox
    ? eq(savedReplies.inbox, inbox)
    : inboxFilter(allowed, savedReplies.inbox);
  const rows = await db
    .select()
    .from(savedReplies)
    .where(scope && or(isNull(savedReplies.inbox), scope))
    .orderBy(sql`${savedReplies.name} COLLATE NOCASE`, savedReplies.id);
  return c.json(rows.map(toDTO), 200);
});

// --- POST /api/saved-replies ---
const createReplyRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Saved replies"],
  security: bearerSecurity,
  description: "Create a saved reply for one inbox, or for everyone (admins).",
  request: {
    body: { content: { "application/json": { schema: InputSchema } } },
  },
  responses: {
    500: { description: "Internal server error" },
    201: jsonResponse(SavedReplySchema, "Created"),
    400: INVALID,
    403: FORBIDDEN,
  },
});

savedRepliesRouter.openapi(createReplyRoute, async (c) => {
  const db = c.get("db");
  const input = c.req.valid("json");
  if (!mayPutIn(c.get("allowedInboxes")!, input.inbox)) {
    return c.json(
      { error: input.inbox === null ? ADMINS_ONLY : "Inbox not allowed" },
      403,
    );
  }
  const { error, values } = await cleanInput(db, input);
  if (error !== null) return c.json({ error }, 400);
  const now = Math.floor(Date.now() / 1000);
  const row: SavedReply = {
    id: nanoid(),
    name: values.name!,
    body: values.body!,
    inbox: values.inbox ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(savedReplies).values(row);
  return c.json(toDTO(row), 201);
});

const idParam = z.object({ id: z.string() });

// --- PATCH /api/saved-replies/:id ---
const updateReplyRoute = createRoute({
  method: "patch",
  path: "/{id}",
  tags: ["Saved replies"],
  security: bearerSecurity,
  description:
    "Change a saved reply, or move it to another inbox. Only admins change one that is for everyone, or make one so.",
  request: {
    params: idParam,
    body: {
      content: { "application/json": { schema: InputSchema.partial() } },
    },
  },
  responses: {
    500: { description: "Internal server error" },
    200: jsonResponse(SavedReplySchema, "Updated"),
    400: INVALID,
    403: FORBIDDEN,
    404: NOT_FOUND,
  },
});

savedRepliesRouter.openapi(updateReplyRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const input = c.req.valid("json");
  const { row, status } = await findForWrite(
    db,
    allowed,
    c.req.valid("param").id,
  );
  if (!row) return c.json(refusal(status), status);
  if (input.inbox !== undefined && !mayPutIn(allowed, input.inbox)) {
    return c.json(
      { error: input.inbox === null ? ADMINS_ONLY : "Inbox not allowed" },
      403,
    );
  }
  const { error, values } = await cleanInput(db, input, row.inbox);
  if (error !== null) return c.json({ error }, 400);
  const updated = await db
    .update(savedReplies)
    .set({ ...values, updatedAt: Math.floor(Date.now() / 1000) })
    .where(asChecked(row))
    .returning()
    .get();
  if (!updated) return c.json(refusal(404), 404);
  return c.json(toDTO(updated), 200);
});

// --- DELETE /api/saved-replies/:id ---
const deleteReplyRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Saved replies"],
  security: bearerSecurity,
  description:
    "Delete a saved reply. Only admins delete one that is for everyone.",
  request: { params: idParam },
  responses: {
    500: { description: "Internal server error" },
    200: jsonResponse(z.object({ deleted: z.literal(true) }), "Deleted"),
    403: FORBIDDEN,
    404: NOT_FOUND,
  },
});

savedRepliesRouter.openapi(deleteReplyRoute, async (c) => {
  const db = c.get("db");
  const { row, status } = await findForWrite(
    db,
    c.get("allowedInboxes")!,
    c.req.valid("param").id,
  );
  if (!row) return c.json(refusal(status), status);
  const deleted = await db
    .delete(savedReplies)
    .where(asChecked(row))
    .returning({ id: savedReplies.id })
    .get();
  if (!deleted) return c.json(refusal(404), 404);
  return c.json({ deleted: true as const }, 200);
});
