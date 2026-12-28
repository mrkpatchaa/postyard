import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { desc, eq, and } from "drizzle-orm";
import { nanoid } from "nanoid";
import { blocklist } from "../db/blocklist.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { AUDIT_ACTIONS } from "../lib/audit/events";
import { recordAudit } from "../lib/audit/record";
import { domainOf, markBlockedSendersRead } from "../lib/blocklist";
import {
  afterCreatedCursor,
  createdCursorOf,
  parseCreatedCursor,
} from "../lib/created-cursor";
import { json200Response, json201Response } from "../lib/helpers";
import { purgeBlockedMail } from "../lib/purge-blocked";
import type { Variables } from "../variables";

export const blocklistRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const BlockRuleSchema = z.object({
  id: z.string(),
  type: z.enum(["email", "domain"]),
  value: z.string(),
  note: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.number(),
});

const ListResponseSchema = z.object({
  items: z.array(BlockRuleSchema),
  nextCursor: z.string().nullable(),
});

const CreateSchema = z.object({
  type: z.enum(["email", "domain"]),
  value: z.string().min(1),
  note: z.string().optional(),
});

const DeleteResponseSchema = z.object({ deleted: z.literal(true) });
const ErrorSchema = z.object({ error: z.string() });

/** "address x@y.com" / "domain y.com", for the audit log's sentence. */
function ruleLabel(rule: { type: "email" | "domain"; value: string }) {
  return `${rule.type === "email" ? "address" : "domain"} ${rule.value}`;
}

function toDTO(r: {
  id: string;
  type: "email" | "domain";
  value: string;
  note: string | null;
  createdBy: string | null;
  createdAt: number;
}) {
  return {
    id: r.id,
    type: r.type,
    value: r.value,
    note: r.note,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
  };
}

// --- GET /api/blocklist ---
const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Blocklist"],
  description:
    "List block rules, newest first. Cursor is the nextCursor of the previous page (`<createdAt>_<id>`).",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.string().optional(),
    }),
  },
  responses: {
    ...json200Response(ListResponseSchema, "List of block rules"),
    400: {
      description: "Malformed cursor",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

blocklistRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const { cursor, limit: limitRaw } = c.req.valid("query");

  let limit = DEFAULT_LIMIT;
  if (limitRaw) {
    const parsed = Number.parseInt(limitRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0)
      limit = Math.min(parsed, MAX_LIMIT);
  }

  const after = cursor ? parseCreatedCursor(cursor) : null;
  if (cursor && !after) return c.json({ error: "Invalid cursor" }, 400);
  const whereClause = after
    ? afterCreatedCursor(blocklist.createdAt, blocklist.id, after)
    : undefined;
  const rows = await db
    .select()
    .from(blocklist)
    .where(whereClause)
    .orderBy(desc(blocklist.createdAt), desc(blocklist.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && items.length > 0
      ? createdCursorOf(items[items.length - 1])
      : null;

  return c.json({ items: items.map(toDTO), nextCursor }, 200);
});

// --- POST /api/blocklist ---
const createRouteDef = createRoute({
  method: "post",
  path: "/",
  tags: ["Blocklist"],
  description:
    "Add a block rule. Admin only. Applies to every inbox. Idempotent on (type, value). Rejects rules that would block our own sending identities. Marks matching unread mail as read so the inbox badge stays in sync with the hidden list; when only that fails, the rule is in force and the same request again finishes it.",
  request: {
    body: { content: { "application/json": { schema: CreateSchema } } },
  },
  responses: {
    ...json200Response(BlockRuleSchema, "Existing rule returned"),
    ...json201Response(BlockRuleSchema, "Rule created"),
    400: {
      description: "Invalid request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Not an admin",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "The same rule was removed at this moment: try again",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description:
        "The rule is in force, but matching unread mail was not marked as read (`MARK_READ_FAILED`): the same request again finishes it",
      content: {
        "application/json": {
          schema: ErrorSchema.extend({ code: z.string() }),
        },
      },
    },
  },
});

// A rule has no inbox: it drops and hides mail for everyone, so only an admin
// may add or remove one, or purge what the rules hide.
blocklistRouter.openapi(createRouteDef, async (c) => {
  if (!c.get("allowedInboxes")!.isAdmin) {
    return c.json({ error: "Only an admin can change the blocklist." }, 403);
  }
  const db = c.get("db");
  const user = c.get("user");
  const { type, value: rawValue, note } = c.req.valid("json");

  const value = rawValue.trim().toLowerCase();
  if (!value) return c.json({ error: "Value is required." }, 400);
  if (type === "email" && !value.includes("@")) {
    return c.json({ error: "Enter a valid email address." }, 400);
  }
  if (type === "domain" && (value.includes("@") || !value.includes("."))) {
    return c.json({ error: "Enter a bare domain, e.g. spammer.com." }, 400);
  }

  // Self-lockout guard: never let a rule block one of our own sender identities.
  const identities = await db
    .select({ email: senderIdentities.email })
    .from(senderIdentities);
  const ownEmails = new Set(identities.map((i) => i.email.toLowerCase()));
  const ownDomains = new Set(
    Array.from(ownEmails)
      .map((e) => domainOf(e))
      .filter(Boolean),
  );
  if (type === "email" && ownEmails.has(value)) {
    return c.json({ error: "You can't block one of your own addresses." }, 400);
  }
  if (type === "domain" && ownDomains.has(value)) {
    return c.json({ error: "You can't block your own sending domain." }, 400);
  }

  const [added] = await db
    .insert(blocklist)
    .values({
      id: nanoid(),
      type,
      value,
      note: note ?? null,
      createdBy: user.email,
      createdAt: Math.floor(Date.now() / 1000),
    })
    .onConflictDoNothing()
    .returning();
  if (added) {
    await recordAudit(db, {
      action: AUDIT_ACTIONS.blocklistAdded,
      targetType: "block_rule",
      targetId: added.id,
      summary: `Blocked the ${ruleLabel(added)}`,
      details: { type, value },
    });
  }
  const row =
    added ??
    (
      await db
        .select()
        .from(blocklist)
        .where(and(eq(blocklist.type, type), eq(blocklist.value, value)))
        .limit(1)
    )[0];
  const removed = () =>
    c.json({ error: "Somebody else just removed this rule. Try again." }, 409);
  if (!row) return removed();

  // For a rule that was there too: a retry finishes what failed before.
  try {
    if (!(await markBlockedSendersRead(db, row))) return removed();
  } catch (error) {
    const [still] = await db
      .select({ id: blocklist.id })
      .from(blocklist)
      .where(eq(blocklist.id, row.id));
    if (!still) return removed();
    console.error(`[blocklist] rule ${row.id}: mail not marked read:`, error);
    return c.json(
      {
        error: `${value} is blocked, but its unread mail could not be marked as read. Block it again to finish.`,
        code: "MARK_READ_FAILED",
      },
      500,
    );
  }

  return c.json(toDTO(row), added ? 201 : 200);
});

// --- DELETE /api/blocklist/mail (purge hidden mail) ---
const PurgeResponseSchema = z.object({
  emailsDeleted: z.number().openapi({ description: "Received messages" }),
  sentDeleted: z
    .number()
    .openapi({ description: "Messages your team sent to them" }),
  peopleDeleted: z.number().openapi({ description: "Contacts" }),
});

const purgeRouteDef = createRoute({
  method: "delete",
  path: "/mail",
  tags: ["Blocklist"],
  description:
    "Permanently delete the contacts that match a block rule, with the mail received from them and the mail sent to them. Mail sent to a blocked address that has no contact, or that has it only in Cc, stays. So does a contact stored with capitals in its address, unless its domain is blocked. Admin only. Applies to every inbox.",
  responses: {
    ...json200Response(PurgeResponseSchema, "Purge result"),
    403: {
      description: "Not an admin",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

blocklistRouter.openapi(purgeRouteDef, async (c) => {
  if (!c.get("allowedInboxes")!.isAdmin) {
    return c.json({ error: "Only an admin can delete blocked mail." }, 403);
  }
  const db = c.get("db");
  const result = await purgeBlockedMail(db, c.env.R2);
  return c.json(result, 200);
});

// --- DELETE /api/blocklist/:id ---
const deleteRouteDef = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Blocklist"],
  description: "Remove a block rule (unblock). Admin only. Idempotent.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(DeleteResponseSchema, "Rule deleted (or absent)"),
    403: {
      description: "Not an admin",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

blocklistRouter.openapi(deleteRouteDef, async (c) => {
  if (!c.get("allowedInboxes")!.isAdmin) {
    return c.json({ error: "Only an admin can change the blocklist." }, 403);
  }
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const [removed] = await db
    .delete(blocklist)
    .where(eq(blocklist.id, id))
    .returning();
  if (removed) {
    await recordAudit(db, {
      action: AUDIT_ACTIONS.blocklistRemoved,
      targetType: "block_rule",
      targetId: id,
      summary: `Unblocked the ${ruleLabel(removed)}`,
      details: { type: removed.type, value: removed.value },
    });
  }
  return c.json({ deleted: true as const }, 200);
});
