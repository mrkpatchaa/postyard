import { AUDIT_ACTIONS } from "../lib/audit/events";
import { recordAudit } from "../lib/audit/record";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { and, desc, eq, gte, inArray, lt, notExists, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { asyncJobs } from "../db/async-jobs.schema";
import { campaigns, type Campaign } from "../db/campaigns.schema";
import { campaignRecipients } from "../db/campaign-recipients.schema";
import { campaignEvents } from "../db/campaign-events.schema";
import { campaignLinks } from "../db/campaign-links.schema";
import { campaignUnsubscribeAttributions } from "../db/campaign-unsubscribe-attributions.schema";
import { emailTemplates } from "../db/email-templates.schema";
import {
  isBodyError,
  resolveCreateBody,
  resolveUpdateBody,
} from "../lib/template-body";
import { lists } from "../db/lists.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { deliveryEvents } from "../db/delivery-events.schema";
import {
  afterCreatedCursor,
  createdCursorOf,
  parseCreatedCursor,
} from "../lib/created-cursor";
import { json200Response, json201Response } from "../lib/helpers";
import {
  assertInboxAllowed,
  inboxFilter,
  isInboxAllowed,
  type AllowedInboxes,
} from "../lib/inbox-permissions";
import {
  buildV2UnsubscribeUrl,
  checkCampaignCompletion,
  recipientIsInOutbox,
  snapshotCampaign,
  type CampaignFanOutMessage,
  type CampaignSendMessage,
} from "../lib/campaign-sender";
import { resolveMarkersToDestinations } from "../lib/campaign-tracking";
import { canPerform, type CampaignAction } from "../lib/campaign-states";
import { deleteCampaign, updateCampaign } from "../lib/campaign-write";
import { createEmailSender } from "../lib/email-sender";
import { settleStoppedCampaignMail } from "../lib/outbox";
import { formatFromAddress } from "../lib/format-from-address";
import { interpolate } from "../lib/interpolate";
import { sendWithSuppressionCheck } from "../lib/send";
import { activeMemberCount, MAX_LIST_MEMBERS } from "../lib/list-members";
import type { Variables } from "../variables";

export const campaignsRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/** Loosely typed for the same reason as on the templates router: the strict
 *  shape carries `.transform()` sanitization, so publishing it would document
 *  the input rather than what is stored. Validation happens in the handler. */
const BlockDocumentIo = z.record(z.string(), z.unknown());

const CampaignSchema = z.object({
  id: z.string(),
  name: z.string(),
  subject: z.string(),
  templateSlug: z.string().nullable(),
  format: z.enum(["html", "block"]),
  bodyJson: BlockDocumentIo.nullable(),
  bodyHtml: z.string(),
  fromAddress: z.string(),
  listId: z.string(),
  status: z.string(),
  scheduledAt: z.number().nullable(),
  sentAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const StatsSchema = z.object({
  targeted: z.number(),
  delivered: z.number(),
  suppressed: z.number(),
  retryableFailed: z.number(),
  permanentFailed: z.number(),
  unsubscribes: z.number(),
  /**
   * Approximate by nature — Apple Mail Privacy Protection pre-fetches every
   * pixel and some proxies pre-fetch links, so both over-count. The UI labels
   * them "~opens" / "~clicks" rather than pretending otherwise.
   */
  uniqueOpeners: z.number(),
  uniqueClicks: z.number(),
  /** Provider events (docs/suppressions.md): `bounced` and `complained` rows. */
  bounces: z.number(),
  complaints: z.number(),
});

const CampaignDetailSchema = CampaignSchema.extend({
  stats: StatsSchema,
  /** Whether DELETE would accept it now. */
  canDelete: z.boolean(),
});

/**
 * `templateSlug` is optional and means "seed this campaign's content from that
 * template". The content is **copied**, not referenced: a newsletter needs its
 * own words, and pointing every campaign at a template made "template" mean
 * "one throwaway per campaign".
 */
const CreateCampaignSchema = z.object({
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(500),
  templateSlug: z.string().min(1).max(200).optional(),
  listId: z.string().min(1),
  format: z.enum(["html", "block"]).optional(),
  bodyHtml: z.string().optional(),
  bodyJson: BlockDocumentIo.optional(),
});

const UpdateCampaignSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  subject: z.string().min(1).max(500).optional(),
  listId: z.string().min(1).optional(),
  textBodyOverride: z.string().max(100_000).nullable().optional(),
  format: z.enum(["html", "block"]).optional(),
  bodyHtml: z.string().optional(),
  bodyJson: BlockDocumentIo.optional(),
});

const ErrorSchema = z.object({ error: z.string() });

function now() {
  return Math.floor(Date.now() / 1000);
}

function serialize(row: typeof campaigns.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    templateSlug: row.templateSlug,
    format: row.format,
    bodyJson: row.bodyJson ?? null,
    bodyHtml: row.bodyHtml,
    fromAddress: row.fromAddress,
    listId: row.listId,
    status: row.status,
    scheduledAt: row.scheduledAt,
    sentAt: row.sentAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function loadForCaller(
  db: Variables["db"],
  allowed: AllowedInboxes,
  id: string,
) {
  const rows = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  // Same rule as lists: 403 for out-of-scope, 404 for absent, so a scoped
  // member cannot probe for other teams' campaigns.
  assertInboxAllowed(allowed, row.fromAddress);
  return row;
}

/** Reject an action the state machine does not permit, with a useful message. */
function transitionError(action: CampaignAction, status: string) {
  return {
    error: `Cannot ${action.replace("_", "-")} a campaign in status "${status}"`,
  };
}

/**
 * Why a campaign write found nothing: the campaign is no longer what this
 * request read. Answers from what it is now, by the rules of a first request
 * (403 when its inbox is not the caller's).
 */
async function changedMeanwhile(
  db: Variables["db"],
  allowed: AllowedInboxes,
  action: CampaignAction,
  id: string,
): Promise<{ status: 404 | 409; error: string }> {
  const campaign = await loadForCaller(db, allowed, id);
  if (!campaign) return { status: 404, error: "Campaign not found" };
  return {
    status: 409,
    error: canPerform(action, campaign.status)
      ? "This campaign was changed in the meantime. Reload the page and try again."
      : transitionError(action, campaign.status).error,
  };
}

/** No recipient row: nothing was prepared or sent. For a campaigns query. */
function withoutRecipients(db: Variables["db"]) {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaigns.id)),
  );
}

/** What DELETE checks in its own statement, for the page to offer it. */
async function canDelete(
  db: Variables["db"],
  campaign: Campaign,
): Promise<boolean> {
  if (!canPerform("delete", campaign.status)) return false;
  if (campaign.status !== "cancelled") return true;
  const rows = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaign.id), withoutRecipients(db)));
  return rows.length > 0;
}

/**
 * Live-computed stats.
 *
 * Read from the ledgers rather than the cached `stats*` columns, which are
 * advisory and may lag the hourly rollup. `statsTargeted` is the one exception:
 * it is written once at fan-out start and is authoritative.
 */
async function liveStats(
  db: Variables["db"],
  campaign: typeof campaigns.$inferSelect,
) {
  const byStatus = await db
    .select({ status: campaignRecipients.status, n: sql<number>`count(*)` })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaign.id))
    .groupBy(campaignRecipients.status);
  const count = (s: string) =>
    Number(byStatus.find((r) => r.status === s)?.n ?? 0);

  const unsub = await db
    .select({ n: sql<number>`count(*)` })
    .from(campaignUnsubscribeAttributions)
    .where(eq(campaignUnsubscribeAttributions.campaignId, campaign.id));

  // One row per contact per campaign for opens, and per contact per link for
  // clicks — the partial unique indexes guarantee it — so counting rows *is*
  // counting unique people, with no DISTINCT needed for opens.
  const byType = await db
    .select({ eventType: campaignEvents.eventType, n: sql<number>`count(*)` })
    .from(campaignEvents)
    .where(eq(campaignEvents.campaignId, campaign.id))
    .groupBy(campaignEvents.eventType);
  const events = (t: string) =>
    Number(byType.find((r) => r.eventType === t)?.n ?? 0);

  const byKind = await db
    .select({ kind: deliveryEvents.kind, n: sql<number>`count(*)` })
    .from(deliveryEvents)
    .where(eq(deliveryEvents.campaignId, campaign.id))
    .groupBy(deliveryEvents.kind);
  const reported = (k: string) =>
    Number(byKind.find((r) => r.kind === k)?.n ?? 0);

  return {
    targeted: campaign.statsTargeted,
    delivered: count("sent"),
    suppressed: count("suppressed"),
    retryableFailed: count("retryable_failed"),
    permanentFailed: count("permanent_failed"),
    unsubscribes: Number(unsub[0]?.n ?? 0),
    uniqueOpeners: events("open"),
    uniqueClicks: events("click"),
    bounces: reported("bounced"),
    complaints: reported("complained"),
  };
}

/** Where the 24-hour chart starts: when the campaign actually went out. */
function statsAnchor(campaign: typeof campaigns.$inferSelect): number {
  const anchor =
    campaign.sentAt ?? campaign.contentSnapshotAt ?? campaign.createdAt;
  return Math.floor(anchor / 3600) * 3600;
}

// --- GET / ---

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Campaigns"],
  description:
    "List campaigns, newest first. Cursor is the `nextCursor` of the previous page (`<createdAt>_<id>`).",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.string().optional(),
    }),
  },
  responses: {
    ...json200Response(
      z.object({
        items: z.array(CampaignSchema),
        nextCursor: z.string().nullable(),
      }),
      "Campaigns",
    ),
    400: {
      description: "Malformed cursor",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const { cursor, limit: limitRaw } = c.req.valid("query");
  const limit = Math.min(
    Number.parseInt(limitRaw ?? "", 10) || DEFAULT_LIMIT,
    MAX_LIMIT,
  );

  const conditions = [inboxFilter(allowed, campaigns.fromAddress)];
  if (cursor) {
    const after = parseCreatedCursor(cursor);
    if (!after) return c.json({ error: "Invalid cursor" }, 400);
    conditions.push(
      afterCreatedCursor(campaigns.createdAt, campaigns.id, after),
    );
  }

  const rows = await db
    .select()
    .from(campaigns)
    .where(and(...conditions.filter(Boolean)))
    .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return c.json(
    {
      items: page.map(serialize),
      nextCursor:
        rows.length > limit ? createdCursorOf(page[page.length - 1]!) : null,
    },
    200,
  );
});

// --- POST / ---

const createCampaignRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Campaigns"],
  description:
    "Create a draft campaign. The sending identity is inherited from the list, so a campaign can never be sent from an identity the list does not use.",
  request: {
    body: {
      content: { "application/json": { schema: CreateCampaignSchema } },
      required: true,
    },
  },
  responses: {
    ...json201Response(CampaignSchema, "Created campaign"),
    404: {
      description: "List not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(createCampaignRoute, async (c) => {
  const db = c.get("db");
  const allowed = c.get("allowedInboxes")!;
  const body = c.req.valid("json");

  const listRows = await db
    .select()
    .from(lists)
    .where(eq(lists.id, body.listId))
    .limit(1);
  const list = listRows[0];
  if (!list) return c.json({ error: "List not found" }, 404);
  if (list.archivedAt !== null) {
    return c.json({ error: "List is archived" }, 409);
  }
  const fromAddress = list.fromAddress.trim().toLowerCase();
  assertInboxAllowed(allowed, fromAddress);

  // Seeding from a template copies its content in once. After this the
  // campaign owns that content outright — editing or deleting the template
  // cannot reach back into a campaign that was started from it.
  let seeded: {
    format: "html" | "block";
    bodyHtml: string;
    bodyJson: unknown;
  } = { format: "html", bodyHtml: "", bodyJson: null };

  if (body.templateSlug) {
    const rows = await db
      .select()
      .from(emailTemplates)
      .where(eq(emailTemplates.slug, body.templateSlug))
      .limit(1);
    const template = rows[0];
    // A template scoped to an inbox the caller cannot use is as unreadable
    // here as through GET /api/email-templates/{slug}.
    if (
      !template ||
      (template.fromAddress !== null &&
        !isInboxAllowed(allowed, template.fromAddress))
    ) {
      return c.json({ error: "Template not found" }, 404);
    }
    seeded = {
      format: template.format,
      bodyHtml: template.bodyHtml,
      bodyJson: template.bodyJson ?? null,
    };
  } else if (body.bodyHtml !== undefined || body.bodyJson !== undefined) {
    const resolved = resolveCreateBody(body);
    if (isBodyError(resolved)) {
      return c.json({ error: resolved.error }, resolved.status);
    }
    seeded = {
      format: resolved.format,
      bodyHtml: resolved.bodyHtml,
      bodyJson: resolved.bodyJson,
    };
  }

  const ts = now();
  const row = {
    id: nanoid(),
    name: body.name,
    subject: body.subject,
    templateSlug: body.templateSlug ?? null,
    format: seeded.format,
    bodyHtml: seeded.bodyHtml,
    bodyJson: seeded.bodyJson,
    fromAddress,
    listId: list.id,
    status: "draft" as const,
    createdAt: ts,
    updatedAt: ts,
  };
  await db.insert(campaigns).values(row);
  return c.json(serialize(row as typeof campaigns.$inferSelect), 201);
});

// --- GET /:id ---

const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Campaigns"],
  description:
    "Campaign detail with live stats, computed from the recipient and attribution ledgers rather than the advisory cache.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(CampaignDetailSchema, "Campaign"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(getRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  return c.json({
    ...serialize(campaign),
    stats: await liveStats(db, campaign),
    canDelete: await canDelete(db, campaign),
  });
});

// --- PATCH /:id ---

const updateRoute = createRoute({
  method: "patch",
  path: "/{id}",
  tags: ["Campaigns"],
  description:
    "Edit a draft. Only drafts are editable: once a campaign leaves draft its content is snapshotted, and editing afterwards would mean two different emails going out under one name.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: { "application/json": { schema: UpdateCampaignSchema } },
      required: true,
    },
  },
  responses: {
    ...json200Response(CampaignSchema, "Updated campaign"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not editable in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(updateRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("edit", campaign.status)) {
    return c.json(transitionError("edit", campaign.status), 409);
  }

  const patch: Partial<typeof campaigns.$inferInsert> = { updatedAt: now() };
  if (body.name !== undefined) patch.name = body.name;
  if (body.subject !== undefined) patch.subject = body.subject;

  // Body edits go through the same resolver the templates router uses, so a
  // campaign and a template enforce identical rules: a block body is compiled
  // server-side, a client-supplied `bodyHtml` on a block campaign is refused,
  // and `html` → `block` conversion is refused as lossy.
  if (
    body.format !== undefined ||
    body.bodyHtml !== undefined ||
    body.bodyJson !== undefined
  ) {
    const resolved = resolveUpdateBody(body, campaign);
    if (isBodyError(resolved)) {
      return c.json({ error: resolved.error }, resolved.status);
    }
    patch.format = resolved.format;
    patch.bodyHtml = resolved.bodyHtml;
    patch.bodyJson = resolved.bodyJson;
  }
  if (body.textBodyOverride !== undefined) {
    patch.textBodyOverride = body.textBodyOverride;
  }
  if (body.listId !== undefined && body.listId !== campaign.listId) {
    const listRows = await db
      .select()
      .from(lists)
      .where(eq(lists.id, body.listId))
      .limit(1);
    if (!listRows[0]) return c.json({ error: "List not found" }, 404);
    const fromAddress = listRows[0].fromAddress.trim().toLowerCase();
    assertInboxAllowed(c.get("allowedInboxes")!, fromAddress);
    patch.listId = body.listId;
    // The identity follows the list, so the two can never disagree.
    patch.fromAddress = fromAddress;
  }

  const [updated] = await updateCampaign(db, campaign, patch);
  if (!updated) {
    const { status, error } = await changedMeanwhile(
      db,
      c.get("allowedInboxes")!,
      "edit",
      id,
    );
    return c.json({ error }, status);
  }
  return c.json(serialize(updated));
});

// --- DELETE /:id ---

const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Campaigns"],
  description:
    "Delete a draft, or a cancelled campaign that has no recipients. A campaign that has prepared or sent mail is never deleted — its recipient ledger is the record of who received what.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(z.object({ deleted: z.literal(true) }), "Deleted"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description:
        "Not deletable in this state, or a cancelled campaign that has recipients",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(deleteRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("delete", campaign.status)) {
    return c.json(transitionError("delete", campaign.status), 409);
  }
  const [deleted] = await deleteCampaign(
    db,
    campaign,
    campaign.status === "cancelled" ? withoutRecipients(db) : undefined,
  );
  if (deleted) return c.json({ deleted: true as const });

  const { status, error } = await changedMeanwhile(
    db,
    c.get("allowedInboxes")!,
    "delete",
    id,
  );
  // Nothing changes a cancelled campaign, so one that is still there was kept
  // for its recipients.
  if (status === 409 && campaign.status === "cancelled") {
    return c.json(
      {
        error:
          "This campaign has already prepared or sent mail, so it is kept as a record.",
      },
      409,
    );
  }
  return c.json({ error }, status);
});

// --- Shared start-sending path ---

/**
 * Snapshot the content, create the fan-out job and enqueue the coordinator.
 *
 * Shared by `POST /send` and the cron's scheduled trigger so both take exactly
 * the same path — a scheduled send that behaved differently from a manual one
 * would be a bug waiting to happen.
 */
/** `null` when sending started; otherwise why it could not. */
export type BeginSendFailure = { status: 404 | 409 | 422; error: string };

/**
 * `campaign` is the row the caller read and decided on: it is sent only while
 * it still has that state, inbox, list and time. `allowed` is who asks.
 */
export async function beginCampaignSend(
  db: Variables["db"],
  env: CloudflareBindings,
  campaign: Campaign,
  allowed: AllowedInboxes,
): Promise<BeginSendFailure | null> {
  const campaignId = campaign.id;
  if (!canPerform("send", campaign.status)) {
    return {
      status: 409,
      error: transitionError("send", campaign.status).error,
    };
  }

  const target = await activeMemberCount(db, campaign.listId);
  if (target === 0) {
    return { status: 422, error: "The list has no subscribers" };
  }
  if (target > MAX_LIST_MEMBERS) {
    return {
      status: 422,
      error: `The list exceeds the ${MAX_LIST_MEMBERS} member cap`,
    };
  }

  // Every campaign email carries a signed per-list unsubscribe link, so an
  // unset secret is not a degraded send — it is no send at all. Checked here
  // rather than left to fail per recipient: the signing happens *after* the
  // recipient is claimed, and a claimed recipient is not re-claimable, so the
  // crash strands the whole campaign in `sending` until the stall sweep runs
  // 24 hours later. Found exactly that way on a real deployment.
  if (!env.UNSUBSCRIBE_SECRET) {
    return {
      status: 422,
      error:
        "UNSUBSCRIBE_SECRET is not set. Campaign mail must carry a signed unsubscribe link; set it with `wrangler secret put UNSUBSCRIBE_SECRET` before sending.",
    };
  }

  const capacity = await providerCapacityError(
    db,
    env,
    campaign.fromAddress.trim().toLowerCase(),
    target,
  );
  if (capacity) return { status: 422, error: capacity };

  const ts = now();
  const [started] = await updateCampaign(
    db,
    campaign,
    { status: "preparing", updatedAt: ts },
    // The checks above were about this list, and a campaign scheduled for
    // another time is not due.
    sql`${campaigns.listId} = ${campaign.listId} AND ${campaigns.scheduledAt} IS ${campaign.scheduledAt}`,
  );
  if (!started) return changedMeanwhile(db, allowed, "send", campaignId);

  const snapshotError = await snapshotCampaign(db, campaignId, ts);
  if (snapshotError !== null) {
    // Put it back rather than stranding it in `preparing` with nothing to send.
    const [restored] = await updateCampaign(db, started, {
      status: campaign.status,
      updatedAt: ts,
    });
    if (!restored) return changedMeanwhile(db, allowed, "send", campaignId);
    return { status: 422, error: snapshotError };
  }

  // Together, so there is never a running job for a campaign that was
  // cancelled or deleted: the cancel stops the job it finds.
  const jobId = nanoid();
  const [[attached]] = await db.batch([
    updateCampaign(db, started, { fanOutJobId: jobId, updatedAt: ts }),
    // Every column, in the table's order.
    db.insert(asyncJobs).select(
      sql`SELECT ${jobId}, 'campaign_fan_out', id, 'running', NULL, NULL, NULL,
            0, 0, 0, NULL, NULL, NULL, ${ts}, ${ts}
          FROM campaigns WHERE id = ${campaignId} AND fan_out_job_id = ${jobId}`,
    ),
  ]);
  if (!attached) return changedMeanwhile(db, allowed, "send", campaignId);

  const message: CampaignFanOutMessage = {
    type: "campaign_fan_out",
    campaignId,
    jobId,
  };
  await env.EMAIL_QUEUE.send(message);
  // Started by a person, or by cron for a scheduled campaign.
  await recordAudit(db, {
    action: AUDIT_ACTIONS.campaignStarted,
    targetType: "campaign",
    targetId: campaignId,
    inbox: campaign.fromAddress,
    summary: `Started sending the campaign '${campaign.name}' to ${target} subscribers`,
    details: { listId: campaign.listId, recipients: target },
  });
  return null;
}

/**
 * Optional provider preflight.
 *
 * Skipped entirely when `PROVIDER_DAILY_SEND_LIMIT` is unset, which is the
 * default — so this commits no operator to configuring anything. The day's
 * count is scoped to the sending identity: that uses the existing
 * `sent_emails_from_sent_idx` (there is no index on `sent_at` alone), and a
 * provider quota is per-domain anyway.
 */
async function providerCapacityError(
  db: Variables["db"],
  env: CloudflareBindings,
  fromAddress: string,
  target: number,
): Promise<string | null> {
  const raw = (env as Record<string, unknown>)["PROVIDER_DAILY_SEND_LIMIT"];
  if (raw === undefined || raw === null || raw === "") return null;
  const limit = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(limit) || limit <= 0) return null;

  const since = Math.floor(Date.now() / 1000) - 24 * 3600;
  const sent = await db
    .select({ n: sql<number>`count(*)` })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.fromAddress, fromAddress),
        sql`${sentEmails.sentAt} >= ${since}`,
      ),
    );
  const already = Number(sent[0]?.n ?? 0);
  if (already + target > limit) {
    return `This send would exceed the configured daily provider limit of ${limit}`;
  }
  return null;
}

// --- POST /:id/send ---

const sendRoute = createRoute({
  method: "post",
  path: "/{id}/send",
  tags: ["Campaigns"],
  description:
    "Start sending now. Also the explicit confirmation required to fire an `overdue` campaign.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(z.object({ status: z.string() }), "Sending started"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not sendable in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
    422: {
      description: "Preflight failed",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(sendRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);

  const failure = await beginCampaignSend(
    db,
    c.env,
    campaign,
    c.get("allowedInboxes")!,
  );
  if (failure !== null) {
    return c.json({ error: failure.error }, failure.status);
  }
  return c.json({ status: "preparing" });
});

// --- POST /:id/schedule ---

const scheduleRoute = createRoute({
  method: "post",
  path: "/{id}/schedule",
  tags: ["Campaigns"],
  description:
    "Schedule a send. Granularity is the hourly cron window, so a campaign scheduled for 12:01 goes out at the next tick — up to ~59 minutes later.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({ scheduledAt: z.number().int().positive() }),
        },
      },
      required: true,
    },
  },
  responses: {
    ...json200Response(CampaignSchema, "Scheduled"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not schedulable in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
    422: {
      description: "Schedule is in the past",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(scheduleRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { scheduledAt } = c.req.valid("json");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("schedule", campaign.status)) {
    return c.json(transitionError("schedule", campaign.status), 409);
  }
  if (scheduledAt <= now()) {
    // Silently sending immediately would surprise an operator who mistyped a
    // date; make them say so with /send.
    return c.json({ error: "scheduledAt must be in the future" }, 422);
  }

  const [scheduled] = await updateCampaign(db, campaign, {
    status: "scheduled",
    scheduledAt,
    updatedAt: now(),
  });
  if (!scheduled) {
    const { status, error } = await changedMeanwhile(
      db,
      c.get("allowedInboxes")!,
      "schedule",
      id,
    );
    return c.json({ error }, status);
  }
  // Cron starts it later as the system; this row says who decided it.
  await recordAudit(db, {
    action: AUDIT_ACTIONS.campaignScheduled,
    targetType: "campaign",
    targetId: id,
    inbox: campaign.fromAddress,
    summary: `Scheduled the campaign '${campaign.name}' for ${new Date(scheduledAt * 1000).toISOString()}`,
    details: { scheduledAt },
  });
  return c.json(serialize(scheduled));
});

// --- POST /:id/cancel ---

const cancelRoute = createRoute({
  method: "post",
  path: "/{id}/cancel",
  tags: ["Campaigns"],
  description:
    "Cancel a campaign. This stops further fan-out and sending, retries waiting in the outbox included. A message whose send was already under way may still go out, and mail the provider accepted cannot be recalled.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(CampaignSchema, "Cancelled"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not cancellable in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(cancelRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("cancel", campaign.status)) {
    return c.json(transitionError("cancel", campaign.status), 409);
  }

  const ts = now();
  const [cancelled] = await updateCampaign(db, campaign, {
    status: "cancelled",
    updatedAt: ts,
  });
  if (!cancelled) {
    const { status, error } = await changedMeanwhile(
      db,
      c.get("allowedInboxes")!,
      "cancel",
      id,
    );
    return c.json({ error }, status);
  }
  // Stop the coordinator at its next cancellation check.
  await db
    .update(asyncJobs)
    .set({ status: "cancelled", updatedAt: ts })
    .where(
      and(
        eq(asyncJobs.jobType, "campaign_fan_out"),
        eq(asyncJobs.refId, id),
        eq(asyncJobs.status, "running"),
      ),
    );
  await recordAudit(db, {
    action: AUDIT_ACTIONS.campaignCancelled,
    targetType: "campaign",
    targetId: id,
    inbox: campaign.fromAddress,
    summary: `Cancelled the campaign '${campaign.name}' (it was ${campaign.status})`,
    details: { previousStatus: campaign.status },
  });
  // Nothing waits for this: no claim takes the rows now, and the hourly run
  // ends whatever is left.
  await settleStoppedCampaignMail(db).catch((err) =>
    console.error(`[campaign] waiting mail of ${id} not settled:`, err),
  );
  return c.json(serialize(cancelled));
});

// --- POST /:id/retry ---

/** Why a retry had nobody to send to. */
function nothingToRetry(campaign: Campaign, inOutbox: number): string {
  if (campaign.status === "sent") {
    return "Nothing was left to send. The campaign is now marked as sent.";
  }
  if (inOutbox > 0) {
    return `${inOutbox} ${inOutbox === 1 ? "recipient has" : "recipients have"} a message in the Outbox. One that waits there is sent by itself, one that failed can be sent again there.`;
  }
  if (campaign.status === "completed_with_failures") {
    return "Nobody is left to send to again: the other recipients were permanently rejected.";
  }
  if (!campaign.fanOutJobId) {
    return "This campaign stopped before it reached anybody and cannot be retried. Create it again to send it.";
  }
  return "Nothing was sent again: it is not known whether the remaining recipients got the campaign, and nobody gets it twice.";
}

const retryRoute = createRoute({
  method: "post",
  path: "/{id}/retry",
  tags: ["Campaigns"],
  description:
    "Re-enqueue recoverable recipients, and carry on through the list when the campaign stopped before its end. Only `queued`, `retrying` and `retryable_failed` rows are re-sent — `permanent_failed` and `unknown` are excluded and never resent, automatically or manually. `message` says in words what was done, or why there was nothing to do.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(
      z.object({ requeued: z.number(), message: z.string() }),
      "Retry started, or there was nothing to retry",
    ),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not retryable in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(retryRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("retry", campaign.status)) {
    return c.json(transitionError("retry", campaign.status), 409);
  }

  const recoverable = await db
    .select({ id: campaignRecipients.id })
    .from(campaignRecipients)
    .where(
      and(
        eq(campaignRecipients.campaignId, id),
        sql`${campaignRecipients.status} IN ('queued', 'retrying', 'retryable_failed')`,
        sql`NOT ${recipientIsInOutbox}`,
      ),
    );

  // Still running: part of the list was never prepared, and the message that
  // would have gone on with it may be lost.
  const [fanOut] = await db
    .select({ id: asyncJobs.id })
    .from(asyncJobs)
    .where(
      and(
        eq(asyncJobs.jobType, "campaign_fan_out"),
        eq(asyncJobs.refId, id),
        eq(asyncJobs.status, "running"),
      ),
    )
    .limit(1);

  if (recoverable.length === 0 && !fanOut) {
    await checkCampaignCompletion(db, id);
    const after = await loadForCaller(db, c.get("allowedInboxes")!, id);
    const [inOutbox] = await db
      .select({ n: sql<number>`count(*)` })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, id),
          inArray(campaignRecipients.status, ["processing", "retrying"]),
          recipientIsInOutbox,
        ),
      );
    return c.json({
      requeued: 0,
      message: nothingToRetry(after ?? campaign, Number(inOutbox?.n ?? 0)),
    });
  }

  const [resumed] = await updateCampaign(db, campaign, {
    status: "sending",
    updatedAt: now(),
  });
  if (!resumed) {
    const { status, error } = await changedMeanwhile(
      db,
      c.get("allowedInboxes")!,
      "retry",
      id,
    );
    return c.json({ error }, status);
  }

  try {
    if (fanOut) {
      await c.env.EMAIL_QUEUE.send({
        type: "campaign_fan_out",
        campaignId: id,
        jobId: fanOut.id,
      } satisfies CampaignFanOutMessage);
    }
    // Chunked to the same limit the coordinator uses.
    for (let i = 0; i < recoverable.length; i += 100) {
      await c.env.EMAIL_QUEUE.sendBatch(
        recoverable.slice(i, i + 100).map((r) => ({
          body: {
            type: "campaign_send",
            campaignId: id,
            campaignRecipientId: r.id,
          } satisfies CampaignSendMessage,
        })),
      );
    }
  } catch (err) {
    // Not queued, or only in part. As `stalled` it can be retried at once, and
    // what did get into the queue still goes on; nobody is claimed twice.
    await updateCampaign(db, resumed, { status: "stalled", updatedAt: now() });
    throw err;
  }
  return c.json({
    requeued: recoverable.length,
    message: fanOut
      ? "Sending goes on with the rest of the list."
      : `Sending again to ${recoverable.length} ${recoverable.length === 1 ? "recipient" : "recipients"}.`,
  });
});

// --- GET /:id/preview ---

const previewRoute = createRoute({
  method: "get",
  path: "/{id}/preview",
  tags: ["Campaigns"],
  description:
    "Render the campaign with sample values. Never sends and never creates recipients.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(
      z.object({ subject: z.string(), html: z.string() }),
      "Rendered preview",
    ),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(previewRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);

  // A sent campaign previews its frozen copy; a draft previews its own live
  // body, which is what the operator is still editing.
  const snapshot = campaign.htmlSnapshot ?? campaign.bodyHtml;
  if (!snapshot.trim())
    return c.json({ error: "Campaign has no content yet" }, 404);
  const html = await resolveMarkersToDestinations(db, campaign.id, snapshot);

  const vars = {
    unsubscribe_url: `${c.env.BASE_URL.replace(/\/+$/, "")}/unsubscribe?token=preview`,
    subscriber_name: "Sample Subscriber",
    subscriber_email: "sample@example.com",
  };
  return c.json({
    subject: interpolate(campaign.subjectSnapshot ?? campaign.subject, vars, {
      escape: false,
    }),
    html: interpolate(html, vars),
  });
});

// --- POST /:id/test-send ---

const testSendRoute = createRoute({
  method: "post",
  path: "/{id}/test-send",
  tags: ["Campaigns"],
  description:
    "Send one real copy to a chosen address. Creates no campaign_recipients rows and does not affect stats, so a test cannot be mistaken for delivery.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({ to: z.string().email() }),
        },
      },
      required: true,
    },
  },
  responses: {
    ...json200Response(z.object({ sent: z.boolean() }), "Test sent"),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Not available in this state",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(testSendRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { to } = c.req.valid("json");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);
  if (!canPerform("test_send", campaign.status)) {
    return c.json(transitionError("test_send", campaign.status), 409);
  }

  const snapshot = campaign.htmlSnapshot ?? campaign.bodyHtml;
  if (!snapshot.trim())
    return c.json({ error: "Campaign has no content yet" }, 404);
  const html = await resolveMarkersToDestinations(db, campaign.id, snapshot);

  // A real per-list token, so the tester can verify the actual unsubscribe
  // behaviour rather than a placeholder.
  const unsubscribeUrl = await buildV2UnsubscribeUrl(c.env, {
    campaignId: campaign.id,
    listId: campaign.listId,
    contactId: "test-send",
    email: to,
  });
  const vars = {
    unsubscribe_url: unsubscribeUrl,
    subscriber_name: "Sample Subscriber",
    subscriber_email: to,
  };

  const result = await sendWithSuppressionCheck({
    db,
    env: c.env,
    sender: createEmailSender(c.env),
    from: await formatFromAddress(db, campaign.fromAddress),
    to,
    subject: `[TEST] ${interpolate(campaign.subject, vars, { escape: false })}`,
    html: interpolate(html, vars),
    transactional: false,
    unsubscribeContext: { url: unsubscribeUrl },
  });

  // No campaign_recipients row, no stats change: a test must never look like
  // delivery in the numbers. It is still mail sent under the list's identity,
  // once the provider took it (not while sending is paused, say).
  const sent = result.delivered.length > 0 && !result.result?.error;
  if (sent) {
    await recordAudit(db, {
      action: AUDIT_ACTIONS.mailSent,
      targetType: "campaign",
      targetId: campaign.id,
      inbox: campaign.fromAddress,
      summary: `Sent a test of the campaign '${campaign.name}' to ${to} from ${campaign.fromAddress}`,
      details: { to, test: true },
    });
  }
  return c.json({ sent });
});

// --- GET /:id/stats/timeseries ---

const timeseriesRoute = createRoute({
  method: "get",
  path: "/{id}/stats/timeseries",
  tags: ["Campaigns"],
  description:
    "24 hourly buckets of opens and clicks anchored to send time, computed live from the event ledger. Empty hours are included with zero counts.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(
      z.object({
        data: z.array(
          z.object({
            hour: z.number(),
            opens: z.number(),
            clicks: z.number(),
          }),
        ),
      }),
      "Hourly engagement",
    ),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(timeseriesRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);

  const start = statsAnchor(campaign);
  const end = start + 24 * 3600;

  // Bucketed in SQL rather than by reading every event: a 10,000-member
  // campaign can produce far more event rows than a chart needs.
  const rows = await db
    .select({
      hour: sql<number>`(${campaignEvents.occurredAt} / 3600) * 3600`,
      eventType: campaignEvents.eventType,
      n: sql<number>`count(*)`,
    })
    .from(campaignEvents)
    .where(
      and(
        eq(campaignEvents.campaignId, campaign.id),
        gte(campaignEvents.occurredAt, start),
        lt(campaignEvents.occurredAt, end),
      ),
    )
    .groupBy(sql`1`, campaignEvents.eventType);

  const counts = new Map<string, number>();
  for (const r of rows) {
    counts.set(`${Number(r.hour)}:${r.eventType}`, Number(r.n));
  }

  // Zero-filled, so the chart has a continuous x-axis instead of collapsing
  // quiet hours and misrepresenting the shape of the curve.
  const data = Array.from({ length: 24 }, (_, i) => {
    const hour = start + i * 3600;
    return {
      hour,
      opens: counts.get(`${hour}:open`) ?? 0,
      clicks: counts.get(`${hour}:click`) ?? 0,
    };
  });

  return c.json({ data });
});

// --- GET /:id/links ---

const linksRoute = createRoute({
  method: "get",
  path: "/{id}/links",
  tags: ["Campaigns"],
  description:
    "Per-URL click counts for the campaign, sorted by clicks descending. Links with no clicks are included, so a dead link is distinguishable from a missing one.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    ...json200Response(
      z.object({
        data: z.array(
          z.object({
            url: z.string(),
            clicks: z.number(),
            clickRate: z.number(),
          }),
        ),
      }),
      "Per-link clicks",
    ),
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

campaignsRouter.openapi(linksRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const campaign = await loadForCaller(db, c.get("allowedInboxes")!, id);
  if (!campaign) return c.json({ error: "Campaign not found" }, 404);

  const rows = await db
    .select({
      url: campaignLinks.url,
      clicks: sql<number>`count(${campaignEvents.id})`,
    })
    .from(campaignLinks)
    .leftJoin(
      campaignEvents,
      and(
        eq(campaignEvents.campaignLinkId, campaignLinks.id),
        eq(campaignEvents.eventType, "click"),
      ),
    )
    .where(eq(campaignLinks.campaignId, campaign.id))
    .groupBy(campaignLinks.id)
    .orderBy(desc(sql`count(${campaignEvents.id})`));

  // Rate is against delivered, not targeted: targeted includes suppressed and
  // failed recipients, who never had the chance to click.
  const delivered = (await liveStats(db, campaign)).delivered;

  return c.json({
    data: rows.map((r) => ({
      url: r.url,
      clicks: Number(r.clicks),
      clickRate: delivered > 0 ? Number(r.clicks) / delivered : 0,
    })),
  });
});
