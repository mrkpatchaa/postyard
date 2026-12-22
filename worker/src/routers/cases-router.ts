import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import {
  CASE_EVENT_TYPES,
  CASE_ORIGINS,
  CASE_STATUSES,
} from "../db/cases.schema";
import {
  MAX_CASE_MESSAGES,
  assertSnoozable,
  setCaseOwner,
  setCaseSnooze,
  setCaseStatus,
  startCase,
} from "../lib/cases/actions";
import { inboxesWithCases } from "../lib/cases/enabled";
import {
  CASE_VIEWS,
  caseEventLines,
  caseMessageRefs,
  casesOfMessages,
  countCases,
  getCase,
  listCases,
  otherCasesOfCustomer,
} from "../lib/cases/query";
import { isInboxAllowed } from "../lib/inbox-permissions";
import {
  assertSnoozeTime,
  assigneeFor,
} from "../lib/messages/conversation-state";
import { InvalidCursorError } from "../lib/messages/cursor";
import { MESSAGE_REFS_PER_QUERY, queryMessages } from "../lib/messages/query";
import {
  InvalidMessageStateError,
  MessageStateAccessError,
  MessageStateConflictError,
} from "../lib/messages/state";
import {
  parseMessageRef,
  type MessageRef,
  type UnifiedMessage,
} from "../lib/messages/types";
import { bearerSecurity } from "../lib/openapi-auth";
import { applyReplyGuard } from "../lib/reply-recipients";
import type { Variables } from "../variables";
import { MessageSchema, serializeMessage } from "./messages-router";

/**
 * Support cases (docs/cases.md): the queue of an inbox that has them on,
 * one case with its messages and history, and what a teammate does to it.
 * A case of an inbox the caller cannot open, or of one with cases off,
 * answers 404 everywhere. Every change goes through lib/cases/actions.ts.
 */
export const casesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

const ErrorSchema = z.object({ error: z.string() });
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});
const conflictResponse = (description: string) => ({
  description,
  content: {
    "application/json": { schema: ErrorSchema.extend({ code: z.string() }) },
  },
});
const NOT_FOUND = "Case not found";

const CaseSchema = z.object({
  id: z.string(),
  inbox: z.string(),
  status: z.enum(CASE_STATUSES),
  statusChangedAt: z.number().int().openapi({
    description:
      "Unix seconds. For an open case: since when the team owes the next step.",
  }),
  revision: z.number().int().openapi({
    description:
      "Goes up with every customer message, manual status change and separation. Send it back with a status change.",
  }),
  assignedUserId: z.string().nullable().openapi({
    description:
      "The owner, or null: nobody, or a user who can no longer open the inbox.",
  }),
  snoozedUntil: z.number().int().nullable().openapi({
    description: "Unix seconds, or null when the case is not snoozed now.",
  }),
  lastMessageAt: z.number().int(),
  createdAt: z.number().int(),
  subject: z.string().nullable(),
  customer: z
    .object({
      personId: z.string(),
      email: z.string(),
      name: z.string().nullable(),
    })
    .nullable(),
  messageCount: z.number().int(),
});

const CaseEventSchema = z.object({
  id: z.number().int(),
  type: z.enum(CASE_EVENT_TYPES),
  from: z.string().nullable(),
  to: z.string().nullable().openapi({
    description:
      "`from` and `to` are statuses, user ids or unix seconds, by `type`. For `created` after a separation, `from` is the case the messages came from; for `separated`, `to` is the new case.",
  }),
  origin: z.enum(CASE_ORIGINS).openapi({
    description:
      "Who did it: the customer, a rule, the system, or the channel a teammate acted through.",
  }),
  actor: z.object({ id: z.string(), name: z.string() }).nullable().openapi({
    description:
      "The teammate, while their account exists; null for the customer, a rule, the system and a removed account.",
  }),
  messageRef: z.string().nullable(),
  at: z.number().int(),
});

function failure(
  error: unknown,
):
  | { status: 400 | 404; body: { error: string } }
  | { status: 409; body: { error: string; code: string } }
  | null {
  if (error instanceof MessageStateAccessError) {
    return { status: 404, body: { error: NOT_FOUND } };
  }
  if (error instanceof MessageStateConflictError) {
    return { status: 409, body: { error: error.message, code: error.code } };
  }
  if (
    error instanceof InvalidMessageStateError ||
    error instanceof InvalidCursorError
  ) {
    return { status: 400, body: { error: error.message } };
  }
  return null;
}

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Cases"],
  security: bearerSecurity,
  description:
    "One page of a view of the case queue, 50 cases a page. `open` is what the team owes an answer to, longest wait first; `mine` and `unassigned` are parts of it. `waiting`, `snoozed` and `done` are newest change first. Every view but `snoozed` and `done` leaves out snoozed cases. Without `inbox`: every inbox with cases on that the caller can open.",
  request: {
    query: z.object({
      inbox: z.string().min(1).optional(),
      view: z.enum(CASE_VIEWS).optional(),
      cursor: z.string().min(1).optional(),
    }),
  },
  responses: {
    500: { description: "Internal server error" },
    200: {
      description: "Case page",
      content: {
        "application/json": {
          schema: z.object({
            cases: z.array(CaseSchema),
            nextCursor: z.string().nullable(),
          }),
        },
      },
    },
    400: errorResponse("Invalid cursor"),
    404: errorResponse("Inbox not found, not allowed, or without cases"),
  },
});

casesRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const query = c.req.valid("query");
  const inbox = query.inbox?.trim().toLowerCase();
  if (
    inbox !== undefined &&
    (!isInboxAllowed(allowed, inbox) ||
      !(await inboxesWithCases(db, [inbox])).has(inbox))
  ) {
    return c.json({ error: "Inbox not found" }, 404);
  }
  try {
    const page = await listCases(db, allowed, {
      view: query.view ?? "open",
      userId: c.get("user").id,
      inbox,
      cursor: query.cursor,
      now: Math.floor(Date.now() / 1000),
    });
    return c.json(page, 200);
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }
});

const countsRoute = createRoute({
  method: "get",
  path: "/counts",
  tags: ["Cases"],
  security: bearerSecurity,
  description:
    "How many cases each view holds, for each inbox with cases on that the caller can open. An inbox with no case yet is listed with zeros, so this also says which inboxes use cases.",
  responses: {
    500: { description: "Internal server error" },
    200: {
      description: "Counts per inbox",
      content: {
        "application/json": {
          schema: z.object({
            inboxes: z.array(
              z.object({
                inbox: z.string(),
                open: z.number().int(),
                mine: z.number().int(),
                unassigned: z.number().int(),
                waiting: z.number().int(),
                snoozed: z.number().int(),
                done: z.number().int(),
              }),
            ),
          }),
        },
      },
    },
  },
});

casesRouter.openapi(countsRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const inboxes = await countCases(
    db,
    allowed,
    c.get("user").id,
    Math.floor(Date.now() / 1000),
  );
  return c.json({ inboxes }, 200);
});

const MAX_BY_MESSAGE_REFS = 100;

const byMessageRoute = createRoute({
  method: "get",
  path: "/by-message",
  tags: ["Cases"],
  security: bearerSecurity,
  description:
    "The case of each of these messages, for a label next to the message. `refs` is a comma-separated list of up to 100 message refs (`received:<id>`, `sent:<id>`). A message without a case, or one the caller cannot see, is left out.",
  request: {
    query: z.object({ refs: z.string().min(1) }),
  },
  responses: {
    500: { description: "Internal server error" },
    200: {
      description: "The cases found",
      content: {
        "application/json": {
          schema: z.object({
            cases: z.array(
              z.object({
                ref: z.string(),
                caseId: z.string(),
                status: z.enum(CASE_STATUSES),
                assignedUserId: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    400: errorResponse("An invalid ref, or more than 100"),
  },
});

function parseRefs(values: string[]): MessageRef[] {
  return values.map((value) => {
    const ref = parseMessageRef(value);
    if (!ref) {
      throw new InvalidMessageStateError(`Invalid message ref: ${value}`);
    }
    return ref;
  });
}

casesRouter.openapi(byMessageRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const values = [
    ...new Set(
      c.req
        .valid("query")
        .refs.split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (values.length === 0 || values.length > MAX_BY_MESSAGE_REFS) {
    return c.json(
      { error: `Give between 1 and ${MAX_BY_MESSAGE_REFS} refs` },
      400,
    );
  }
  try {
    const cases = await casesOfMessages(db, allowed, parseRefs(values));
    return c.json({ cases }, 200);
  } catch (error) {
    if (error instanceof InvalidMessageStateError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }
});

const CaseParams = z.object({ id: z.string().min(1) });

const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Cases"],
  security: bearerSecurity,
  description:
    "One case: its messages as GET /api/messages returns them (the newest 200, oldest first, junk and trash included), its history (the newest 500 lines, oldest first) and the other cases of its customer that are not resolved, in inboxes the caller can open.",
  request: { params: CaseParams },
  responses: {
    500: { description: "Internal server error" },
    200: {
      description: "The case",
      content: {
        "application/json": {
          schema: z.object({
            case: CaseSchema,
            messages: z.array(MessageSchema),
            events: z.array(CaseEventSchema),
            otherCases: z.array(CaseSchema),
          }),
        },
      },
    },
    404: errorResponse(NOT_FOUND),
  },
});

casesRouter.openapi(getRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const { id } = c.req.valid("param");
  const now = Math.floor(Date.now() / 1000);
  const found = await getCase(db, allowed, id, now);
  if (!found) return c.json({ error: NOT_FOUND }, 404);

  const refs = await caseMessageRefs(db, id);
  const messages: UnifiedMessage[] = [];
  for (let start = 0; start < refs.length; start += MESSAGE_REFS_PER_QUERY) {
    const page = await queryMessages(db, allowed, {
      messageRefs: refs.slice(start, start + MESSAGE_REFS_PER_QUERY),
      limit: null,
      // A case shows all its mail, wherever each message is filed.
      includeArchived: true,
      includeTrashed: true,
      includeSpam: true,
      ignoreSnooze: true,
      viewer: { userId: c.get("user").id },
      withState: true,
      withAttachmentCounts: true,
      withReplyTo: true,
      withDelivery: true,
      now,
    });
    messages.push(...page.messages);
  }
  await applyReplyGuard(db, messages);
  const order = new Map(
    refs.map((ref, index) => [`${ref.kind}:${ref.id}`, index]),
  );
  const position = (message: UnifiedMessage) =>
    order.get(`${message.ref.kind}:${message.ref.id}`) ?? 0;
  messages.sort((a, b) => position(a) - position(b));

  return c.json(
    {
      case: found,
      messages: messages.map(serializeMessage),
      events: await caseEventLines(db, id),
      otherCases: await otherCasesOfCustomer(db, allowed, id, now),
    },
    200,
  );
});

const patchRoute = createRoute({
  method: "patch",
  path: "/{id}",
  tags: ["Cases"],
  security: bearerSecurity,
  description:
    "Resolve or reopen a case (`status`), give it to a teammate or to nobody (`assignedUserId`), snooze it or wake it (`snoozedUntil`, unix seconds, at most 366 days away). Everything is checked before anything is written, and the status is written first. With `revision`, the status changes only if that is still the case's revision: otherwise 409 `CASE_CHANGED` and nothing is written, so nobody resolves past mail they have not seen. Resolving or reopening keeps the owner and clears the snooze. A resolved case cannot be snoozed.",
  request: {
    params: CaseParams,
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              status: z.enum(["open", "done"]).optional(),
              assignedUserId: z.string().min(1).nullable().optional(),
              snoozedUntil: z.number().int().nullable().optional(),
              revision: z.number().int().optional(),
            })
            .refine(
              (body) =>
                body.status !== undefined ||
                body.assignedUserId !== undefined ||
                body.snoozedUntil !== undefined,
              "must change status, assignedUserId or snoozedUntil",
            ),
        },
      },
    },
  },
  responses: {
    500: { description: "Internal server error" },
    200: {
      description: "The case after the change",
      content: {
        "application/json": { schema: z.object({ case: CaseSchema }) },
      },
    },
    400: errorResponse("Invalid snooze time, or a snooze on a resolved case"),
    404: errorResponse("Case or assignee not found or not allowed"),
    409: conflictResponse(
      "`CASE_CHANGED`: the case changed since `revision`. Nothing was written",
    ),
  },
});

casesRouter.openapi(patchRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);
  try {
    const before = await getCase(db, allowed, id, now);
    if (!before) return c.json({ error: NOT_FOUND }, 404);

    // Checked first, so that a refusal leaves the case as it was.
    const assignee =
      body.assignedUserId === undefined
        ? undefined
        : await assigneeFor(db, body.assignedUserId, [before.inbox]);
    if (body.snoozedUntil !== undefined && body.snoozedUntil !== null) {
      assertSnoozeTime(body.snoozedUntil, now);
      if ((body.status ?? before.status) === "done") {
        throw new InvalidMessageStateError(
          "A resolved case cannot be snoozed. Reopen it first.",
        );
      }
    }

    if (body.status !== undefined) {
      await setCaseStatus(db, {
        caseId: id,
        status: body.status,
        revision: body.revision,
        now,
      });
    }
    if (assignee !== undefined) {
      await setCaseOwner(db, { caseIds: [id], assignee, now });
    }
    if (body.snoozedUntil !== undefined) {
      // Again, at the write: the case may have been resolved meanwhile.
      if (body.snoozedUntil !== null) await assertSnoozable(db, [id]);
      await setCaseSnooze(db, {
        caseIds: [id],
        until: body.snoozedUntil,
        now,
      });
    }

    const after = await getCase(db, allowed, id, now);
    if (!after) return c.json({ error: NOT_FOUND }, 404);
    return c.json({ case: after }, 200);
  } catch (error) {
    const failed = failure(error);
    if (!failed) throw error;
    if (failed.status === 409) return c.json(failed.body, 409);
    return c.json(failed.body, failed.status);
  }
});

const startRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Cases"],
  security: bearerSecurity,
  description: `Start a separate case. Given messages of one case, moves them to a new open case without an owner: at least one must be received, and a received message must stay in the first case. Mail that cites a moved message later follows it. Given received messages that are in no case and not in Junk, opens a case for them: how a team brings in mail from before cases were turned on. At most ${MAX_CASE_MESSAGES} messages, all of one inbox with cases on.`,
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            messages: z.array(z.string()).min(1).max(MAX_CASE_MESSAGES),
          }),
        },
      },
    },
  },
  responses: {
    500: { description: "Internal server error" },
    201: {
      description: "The new case",
      content: {
        "application/json": {
          schema: z.object({
            case: CaseSchema,
            separatedFrom: z.string().nullable().openapi({
              description:
                "The case the messages came from; null for mail that had none.",
            }),
          }),
        },
      },
    },
    400: errorResponse("The messages cannot make a case"),
    404: errorResponse("Message not found or not allowed"),
    409: conflictResponse(
      "`CASE_CHANGED`: the messages or their case changed meanwhile. Nothing was written",
    ),
  },
});

casesRouter.openapi(startRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const body = c.req.valid("json");
  const now = Math.floor(Date.now() / 1000);
  try {
    const started = await startCase(db, allowed, parseRefs(body.messages), now);
    const created = await getCase(db, allowed, started.caseId, now);
    if (!created) return c.json({ error: NOT_FOUND }, 404);
    return c.json({ case: created, separatedFrom: started.separatedFrom }, 201);
  } catch (error) {
    const failed = failure(error);
    if (!failed) throw error;
    if (failed.status === 409) return c.json(failed.body, 409);
    return c.json(
      failed.status === 404
        ? { error: "Message not found or not allowed" }
        : failed.body,
      failed.status,
    );
  }
});
