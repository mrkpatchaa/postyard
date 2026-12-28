import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
  withQueryBudget,
  withWriteBefore,
} from "./helpers";
import { createDb } from "../db/client";
import { asyncJobs } from "../db/async-jobs.schema";
import { auditEvents } from "../db/audit-events.schema";
import { campaignEvents } from "../db/campaign-events.schema";
import { campaignLinks } from "../db/campaign-links.schema";
import { campaignRecipients } from "../db/campaign-recipients.schema";
import { campaigns } from "../db/campaigns.schema";
import { campaignUnsubscribeAttributions } from "../db/campaign-unsubscribe-attributions.schema";
import { contacts } from "../db/contacts.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { listMembers } from "../db/list-members.schema";
import { lists } from "../db/lists.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import { sentEmails } from "../db/sent-emails.schema";
import {
  ALLOWED_TRANSITIONS,
  canPerform,
  type CampaignAction,
  type CampaignStatus,
} from "../lib/campaign-states";
import { beginCampaignSend } from "../routers/campaigns-router";
import { runCampaignPass } from "../lib/newsletter-cron";

beforeAll(applyMigrations);
beforeEach(cleanDb);

const FROM = "news@example.com";
const LIST = "list-1";
const ts = () => Math.floor(Date.now() / 1000);
const cfEnv = () => env as unknown as CloudflareBindings;

async function adminKey() {
  const { apiKey } = await createTestUser({
    id: "u-admin",
    role: "admin",
    email: "admin@example.com",
  });
  return apiKey;
}

async function seedListAndTemplate(members = 1) {
  const t = ts();
  await getDb().insert(lists).values({
    id: LIST,
    name: "Weekly",
    description: null,
    fromAddress: FROM,
    archivedAt: null,
    createdAt: t,
    updatedAt: t,
  });
  await getDb().insert(emailTemplates).values({
    id: "tpl-1",
    slug: "weekly",
    name: "Weekly",
    subject: "This week",
    bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
    fromAddress: null,
    createdAt: t,
    updatedAt: t,
  });
  for (let i = 0; i < members; i++) {
    await getDb()
      .insert(contacts)
      .values({
        id: `c-${i}`,
        email: `u${i}@example.com`,
        name: `User ${i}`,
        personId: null,
        createdAt: t,
        updatedAt: t,
      });
    await getDb()
      .insert(listMembers)
      .values({
        id: `m-${i}`,
        listId: LIST,
        contactId: `c-${i}`,
        email: `u${i}@example.com`,
        status: "subscribed",
        source: "api",
        consentSource: "api",
        consentAt: t,
        importJobId: null,
        subscribedAt: t,
        unsubscribedAt: null,
        unsubscribeReason: null,
        createdAt: t,
      });
  }
}

async function createCampaign(apiKey: string, overrides: object = {}) {
  const res = await authFetch("/api/campaigns", {
    apiKey,
    method: "POST",
    body: JSON.stringify({
      name: "Weekly #1",
      subject: "This week",
      templateSlug: "weekly",
      listId: LIST,
      ...overrides,
    }),
  });
  return { res, body: res.status === 201 ? await res.json<any>() : null };
}

async function setStatus(id: string, status: string) {
  await getDb()
    .update(campaigns)
    .set({ status: status as never })
    .where(eq(campaigns.id, id));
}

/** Start a send of the campaign as it is stored now, as an admin or cron. */
async function startSend(e: CloudflareBindings, id: string) {
  const [campaign] = await getDb()
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, id));
  return beginCampaignSend(getDb(), e, campaign, { isAdmin: true });
}

const ALL_STATUSES: CampaignStatus[] = [
  "draft",
  "scheduled",
  "overdue",
  "preparing",
  "sending",
  "sent",
  "completed_with_failures",
  "cancelled",
  "stalled",
];

describe("campaign state machine", () => {
  /**
   * Exhaustive rather than illustrative: this table is the only thing standing
   * between an operator and, say, re-sending a completed campaign. Every
   * (action, status) pair is asserted, so adding a status without deciding what
   * it permits fails here.
   */
  it.each(Object.keys(ALLOWED_TRANSITIONS) as CampaignAction[])(
    "%s permits exactly its listed statuses and no others",
    (action) => {
      const permitted = ALLOWED_TRANSITIONS[action];
      for (const status of ALL_STATUSES) {
        expect(canPerform(action, status)).toBe(permitted.includes(status));
      }
    },
  );

  it("never allows sending a campaign that already sent", () => {
    for (const status of ["sent", "completed_with_failures", "sending"]) {
      expect(canPerform("send", status as CampaignStatus)).toBe(false);
    }
  });

  it("allows retry only from the two stopped-part-way states", () => {
    expect(ALLOWED_TRANSITIONS.retry.sort()).toEqual([
      "completed_with_failures",
      "stalled",
    ]);
  });
});

describe("campaigns CRUD", () => {
  it("creates a draft that inherits the list's sending identity", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { res, body } = await createCampaign(apiKey);

    expect(res.status).toBe(201);
    expect(body.status).toBe("draft");
    // Never taken from the request: a campaign cannot be sent from an identity
    // the list does not use.
    expect(body.fromAddress).toBe(FROM);
  });

  it("404s for an unknown list and 409s for an archived one", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();

    const missing = await authFetch("/api/campaigns", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        name: "X",
        subject: "S",
        templateSlug: "weekly",
        listId: "nope",
      }),
    });
    expect(missing.status).toBe(404);

    await getDb()
      .update(lists)
      .set({ archivedAt: ts() })
      .where(eq(lists.id, LIST));
    const { res } = await createCampaign(apiKey);
    expect(res.status).toBe(409);
  });

  it("refuses a list the caller is not scoped to", async () => {
    await adminKey();
    await seedListAndTemplate();
    const { apiKey } = await createTestUser({
      id: "u-m1",
      role: "member",
      email: "m1@example.com",
    });
    await getDb().insert(inboxPermissions).values({
      userId: "u-m1",
      email: "other@example.com",
      createdAt: ts(),
      createdBy: "u-admin",
    });

    const { res } = await createCampaign(apiKey);
    expect(res.status).toBe(403);
  });

  it("seeds only from a template the caller can read", async () => {
    await adminKey();
    await seedListAndTemplate();
    const t = ts();
    await getDb()
      .insert(emailTemplates)
      .values([
        {
          id: "tpl-other",
          slug: "other-inbox",
          name: "Other inbox",
          subject: "Private",
          bodyHtml: "<p>Not yours</p>",
          fromAddress: "other@example.com",
          createdAt: t,
          updatedAt: t,
        },
        {
          id: "tpl-own",
          slug: "own-inbox",
          name: "Own inbox",
          subject: "Mine",
          bodyHtml: "<p>Yours</p>",
          fromAddress: FROM,
          createdAt: t,
          updatedAt: t,
        },
      ]);
    const { apiKey } = await createTestUser({
      id: "u-m1",
      role: "member",
      email: "m1@example.com",
    });
    await getDb().insert(inboxPermissions).values({
      userId: "u-m1",
      email: FROM,
      createdAt: t,
      createdBy: "u-admin",
    });

    // Same answer as GET /api/email-templates/{slug}: the template's content
    // must not be readable through a campaign seeded from it.
    const refused = await createCampaign(apiKey, {
      templateSlug: "other-inbox",
    });
    expect(refused.res.status).toBe(404);
    expect(await getDb().select().from(campaigns)).toHaveLength(0);

    const own = await createCampaign(apiKey, { templateSlug: "own-inbox" });
    expect(own.res.status).toBe(201);
    expect(own.body.bodyHtml).toBe("<p>Yours</p>");
  });

  it("edits a draft and refuses to edit anything else", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    const ok = await authFetch(`/api/campaigns/${body.id}`, {
      apiKey,
      method: "PATCH",
      body: JSON.stringify({ subject: "Changed" }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json<any>()).subject).toBe("Changed");

    await setStatus(body.id, "sending");
    const blocked = await authFetch(`/api/campaigns/${body.id}`, {
      apiKey,
      method: "PATCH",
      body: JSON.stringify({ subject: "Too late" }),
    });
    expect(blocked.status).toBe(409);
    expect((await blocked.json<any>()).error).toContain("sending");
  });

  it("deletes a draft but never a campaign that has sent", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    await setStatus(body.id, "sent");
    const blocked = await authFetch(`/api/campaigns/${body.id}`, {
      apiKey,
      method: "DELETE",
    });
    // The recipient ledger is the record of who received what.
    expect(blocked.status).toBe(409);

    await setStatus(body.id, "draft");
    const ok = await authFetch(`/api/campaigns/${body.id}`, {
      apiKey,
      method: "DELETE",
    });
    expect(ok.status).toBe(200);
    expect(await getDb().select().from(campaigns)).toHaveLength(0);
  });

  it("deletes a cancelled campaign only while it has no recipient", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body: kept } = await createCampaign(apiKey);
    const { body: empty } = await createCampaign(apiKey);
    await setStatus(kept.id, "cancelled");
    await setStatus(empty.id, "cancelled");
    await getDb()
      .insert(campaignRecipients)
      .values({
        id: "cr-kept",
        campaignId: kept.id,
        contactId: "c-0",
        email: "u0@example.com",
        idempotencyKey: `${kept.id}:c-0`,
        queuedAt: ts(),
      });
    // Cancelled after the audience was counted, before anybody was added.
    await getDb().update(campaigns).set({ statsTargeted: 3 });
    const remove = (id: string) =>
      authFetch(`/api/campaigns/${id}`, { apiKey, method: "DELETE" });
    const offered = async (id: string) =>
      (await (await authFetch(`/api/campaigns/${id}`, { apiKey })).json<any>())
        .canDelete;
    expect(await offered(empty.id)).toBe(true);
    expect(await offered(kept.id)).toBe(false);

    expect((await remove(empty.id)).status).toBe(200);
    const refused = await remove(kept.id);
    expect(refused.status).toBe(409);
    expect((await refused.json<any>()).error).toBe(
      "This campaign has already prepared or sent mail, so it is kept as a record.",
    );
    const left = await getDb().select({ id: campaigns.id }).from(campaigns);
    expect(left).toEqual([{ id: kept.id }]);
  });

  it("returns live stats computed from the ledgers", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    await getDb()
      .insert(campaignRecipients)
      .values([
        {
          id: "cr-1",
          campaignId: body.id,
          contactId: "c-0",
          email: "u0@example.com",
          status: "sent",
          idempotencyKey: "k1",
          attempts: 1,
          queuedAt: ts(),
        },
        {
          id: "cr-2",
          campaignId: body.id,
          contactId: "c-x",
          email: "x@example.com",
          status: "permanent_failed",
          idempotencyKey: "k2",
          attempts: 1,
          queuedAt: ts(),
        },
      ]);
    await getDb().insert(campaignUnsubscribeAttributions).values({
      id: "ua-1",
      campaignId: body.id,
      listMemberId: "m-0",
      occurredAt: ts(),
    });

    const detail = await (
      await authFetch(`/api/campaigns/${body.id}`, { apiKey })
    ).json<any>();
    expect(detail.stats.delivered).toBe(1);
    expect(detail.stats.permanentFailed).toBe(1);
    // Derived from the attribution ledger, never an incremented counter.
    expect(detail.stats.unsubscribes).toBe(1);
  });
});

describe("send", () => {
  it("snapshots, creates a fan-out job and moves to preparing", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(2);
    const { body } = await createCampaign(apiKey);

    const res = await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(200);

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, body.id))
    )[0];
    expect(c.status).toBe("preparing");
    expect(c.htmlSnapshot).not.toBeNull();
    expect(c.textSnapshot).not.toBeNull();
    expect(c.fanOutJobId).not.toBeNull();

    const jobs = await getDb().select().from(asyncJobs);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].jobType).toBe("campaign_fan_out");
  });

  it("refuses a list with no subscribers", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(0);
    const { body } = await createCampaign(apiKey);

    const res = await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(422);
  });

  /**
   * An empty body must not leave the campaign stuck in `preparing` with
   * nothing to send — it has to fall back to where it started.
   *
   * This used to be "the template is gone". Deleting the seeding template is
   * now a no-op, because content is copied into the campaign at creation, so
   * the only way to reach the send path with nothing to send is an empty body.
   */
  it("rolls back to draft when the campaign has no content", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const { body } = await createCampaign(apiKey);
    await getDb()
      .update(campaigns)
      .set({ bodyHtml: "" })
      .where(eq(campaigns.id, body.id));

    const res = await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(422);
    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, body.id))
    )[0];
    expect(c.status).toBe("draft");
  });

  /**
   * The point of copy-on-create: templates become genuinely reusable, because
   * a campaign started from one no longer depends on it surviving.
   */
  it("sends fine after the seeding template is deleted", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const { body } = await createCampaign(apiKey);
    await getDb().delete(emailTemplates);

    const res = await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(200);
  });

  it("refuses to send a campaign that is already sending", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "sending");

    const res = await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(409);
  });
});

describe("schedule and cancel", () => {
  it("schedules for the future and refuses the past", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    const past = await authFetch(`/api/campaigns/${body.id}/schedule`, {
      apiKey,
      method: "POST",
      body: JSON.stringify({ scheduledAt: ts() - 60 }),
    });
    // Sending immediately would surprise someone who mistyped a date.
    expect(past.status).toBe(422);

    const ok = await authFetch(`/api/campaigns/${body.id}/schedule`, {
      apiKey,
      method: "POST",
      body: JSON.stringify({ scheduledAt: ts() + 3600 }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json<any>()).status).toBe("scheduled");

    // Cron will start it as the system: this is the row that names a person.
    const audit = await getDb().select().from(auditEvents);
    expect(audit.map((row) => row.action)).toEqual(["campaign.scheduled"]);
    expect(audit[0]).toMatchObject({
      actorType: "api_key",
      targetId: body.id,
      inbox: FROM,
    });
  });

  it("cancels and stops the fan-out job", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const { body } = await createCampaign(apiKey);
    await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });

    const res = await authFetch(`/api/campaigns/${body.id}/cancel`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect((await res.json<any>()).status).toBe("cancelled");

    const job = (await getDb().select().from(asyncJobs))[0];
    expect(job.status).toBe("cancelled");

    // Both are in the audit log, against the campaign and its inbox.
    const audit = await getDb().select().from(auditEvents);
    expect(audit.map((row) => row.action).sort()).toEqual([
      "campaign.cancelled",
      "campaign.started",
    ]);
    expect(audit.every((row) => row.targetId === body.id)).toBe(true);
    expect(audit.every((row) => row.inbox === FROM)).toBe(true);
  });

  it("cancels a stalled campaign, which could go on by itself", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "stalled");

    const res = await authFetch(`/api/campaigns/${body.id}/cancel`, {
      apiKey,
      method: "POST",
    });

    expect(res.status).toBe(200);
    expect((await res.json<any>()).status).toBe("cancelled");
  });

  it("refuses to cancel an already-sent campaign", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "sent");

    const res = await authFetch(`/api/campaigns/${body.id}/cancel`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(409);
  });
});

describe("a campaign that changes while an action runs", () => {
  const OTHER = "other@example.com";
  const UPDATE = /^update "campaigns"/i;
  const post = (path: string, body?: object) => (id: string, apiKey: string) =>
    authFetch(`/api/campaigns/${id}/${path}`, {
      apiKey,
      method: "POST",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const edit = (id: string, apiKey: string) =>
    authFetch(`/api/campaigns/${id}`, {
      apiKey,
      method: "PATCH",
      body: JSON.stringify({ subject: "Edited" }),
    });
  const remove = (id: string, apiKey: string) =>
    authFetch(`/api/campaigns/${id}`, { apiKey, method: "DELETE" });
  const ACTIONS = [
    ["edit", edit, UPDATE, "draft"],
    ["delete", remove, /^delete from "campaigns"/i, "draft"],
    ["send", post("send"), UPDATE, "draft"],
    [
      "schedule",
      post("schedule", { scheduledAt: ts() + 3600 }),
      UPDATE,
      "draft",
    ],
    ["cancel", post("cancel"), UPDATE, "draft"],
    ["retry", post("retry"), UPDATE, "stalled"],
  ] as const;

  /** A stored campaign, and a member who may use its inbox only. */
  async function seedForMember(status: CampaignStatus) {
    await seedListAndTemplate(1);
    const { apiKey } = await createTestUser({
      id: "u-m1",
      role: "member",
      email: "m1@example.com",
    });
    await getDb().insert(inboxPermissions).values({
      userId: "u-m1",
      email: FROM,
      createdAt: ts(),
      createdBy: null,
    });
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, status);
    if (status === "stalled") {
      await getDb()
        .insert(campaignRecipients)
        .values({
          id: "cr-1",
          campaignId: body.id,
          contactId: "c-0",
          email: "u0@example.com",
          status: "queued",
          idempotencyKey: `${body.id}:c-0`,
          queuedAt: ts(),
        });
    }
    return { id: body.id as string, apiKey };
  }
  const stored = async (id: string) =>
    (await getDb().select().from(campaigns).where(eq(campaigns.id, id)))[0];
  const running = async () =>
    (await getDb().select().from(asyncJobs)).filter(
      (job) => job.status === "running",
    );

  it.each(ACTIONS)(
    "%s leaves a campaign that moved to another inbox alone",
    async (_name, act, statement, status) => {
      const { id, apiKey } = await seedForMember(status);
      const res = await withWriteBefore(
        statement,
        () =>
          getDb()
            .update(campaigns)
            .set({ fromAddress: OTHER })
            .where(eq(campaigns.id, id)),
        () => act(id, apiKey),
      );
      // What a first request on that campaign answers.
      expect(res.status).toBe(403);
      expect(await stored(id)).toMatchObject({
        fromAddress: OTHER,
        status,
        subject: "This week",
      });
      expect(await getDb().select().from(auditEvents)).toHaveLength(0);
      expect(await running()).toHaveLength(0);
    },
  );

  it.each(ACTIONS)(
    "%s answers 404 for a campaign that was deleted",
    async (_name, act, statement, status) => {
      const { id, apiKey } = await seedForMember(status);
      const res = await withWriteBefore(
        statement,
        () => getDb().delete(campaigns).where(eq(campaigns.id, id)),
        () => act(id, apiKey),
      );
      expect(res.status).toBe(404);
      expect(await getDb().select().from(auditEvents)).toHaveLength(0);
      expect(await running()).toHaveLength(0);
    },
  );

  it.each(ACTIONS)(
    "%s leaves a campaign alone that reached another state",
    async (name, act, statement, status) => {
      const { id, apiKey } = await seedForMember(status);
      const reached = name === "cancel" ? "sent" : "cancelled";
      const res = await withWriteBefore(
        statement,
        () => setStatus(id, reached),
        () => act(id, apiKey),
      );
      expect(res.status).toBe(409);
      expect(await stored(id)).toMatchObject({
        status: reached,
        subject: "This week",
      });
      expect(await getDb().select().from(auditEvents)).toHaveLength(0);
      expect(await running()).toHaveLength(0);
    },
  );

  // The later steps of a send: freezing the content, putting the campaign back
  // when it has none, and handing it to its job.
  it.each([
    ["the snapshot", /^update "campaigns" set "content_snapshot_at"/i, 1, "x"],
    ["the way back", /^update "campaigns" set "status"/i, 2, " "],
    ["the job", /^update "campaigns" set "fan_out_job_id"/i, 1, "x"],
  ])(
    "a cancel or a delete before %s ends the send",
    async (_name, statement, nth, bodyHtml) => {
      const { id, apiKey } = await seedForMember("draft");
      for (const [other, answer] of [
        [() => setStatus(id, "cancelled"), 409],
        [() => getDb().delete(campaigns).where(eq(campaigns.id, id)), 404],
      ] as const) {
        await getDb()
          .update(campaigns)
          .set({ status: "draft", bodyHtml })
          .where(eq(campaigns.id, id));
        const res = await withWriteBefore(
          statement,
          other,
          () => post("send")(id, apiKey),
          nth,
        );
        expect(res.status).toBe(answer);
        if (answer === 409) {
          expect((await stored(id)).status).toBe("cancelled");
        }
        expect(await getDb().select().from(asyncJobs)).toHaveLength(0);
        expect(await getDb().select().from(auditEvents)).toHaveLength(0);
      }
    },
  );

  it("does not start a campaign that was given a later time", async () => {
    const { id, apiKey } = await seedForMember("scheduled");
    const later = ts() + 7 * 24 * 3600;
    const res = await withWriteBefore(
      UPDATE,
      () =>
        getDb()
          .update(campaigns)
          .set({ scheduledAt: later })
          .where(eq(campaigns.id, id)),
      () => post("send")(id, apiKey),
    );
    expect(res.status).toBe(409);
    expect((await res.json<any>()).error).toBe(
      "This campaign was changed in the meantime. Reload the page and try again.",
    );
    expect(await stored(id)).toMatchObject({
      status: "scheduled",
      scheduledAt: later,
    });
  });
});

describe("retry", () => {
  async function seedRecipients(campaignId: string) {
    const statuses = [
      "queued",
      "retrying",
      "retryable_failed",
      "permanent_failed",
      "unknown",
      "sent",
    ];
    await getDb()
      .insert(campaignRecipients)
      .values(
        statuses.map((status, i) => ({
          id: `cr-${i}`,
          campaignId,
          contactId: `c-r${i}`,
          email: `r${i}@example.com`,
          status: status as never,
          idempotencyKey: `k-${i}`,
          attempts: 1,
          queuedAt: ts(),
        })),
      );
  }

  /**
   * The rule that protects subscribers: an address the provider permanently
   * rejected, or one whose outcome is unknown, is never re-sent — not by the
   * cron and not by an operator clicking Retry.
   */
  it("re-enqueues only recoverable recipients", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "completed_with_failures");
    await seedRecipients(body.id);

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(200);
    // queued + retrying + retryable_failed only.
    expect((await res.json<any>()).requeued).toBe(3);
  });

  it("refuses to retry a campaign that is not stopped", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(409);
  });

  it("is a no-op when nothing is recoverable", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "stalled");

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });
    expect((await res.json<any>()).requeued).toBe(0);
  });

  it("carries on with a list that was not finished, with no recipient to retry", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    await setStatus(body.id, "stalled");
    const queued = vi.spyOn(env.EMAIL_QUEUE, "send");

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });

    expect((await res.json<any>()).message).toMatch(/rest of the list/);
    const [c] = await getDb().select().from(campaigns);
    expect(c.status).toBe("sending");
    expect(queued.mock.calls.map(([m]) => m)).toEqual([
      { type: "campaign_fan_out", campaignId: body.id, jobId: c.fanOutJobId },
    ]);
    queued.mockRestore();
  });

  it("can be retried again when the queue refused it", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "completed_with_failures");
    await seedRecipients(body.id);
    const retry = () =>
      authFetch(`/api/campaigns/${body.id}/retry`, { apiKey, method: "POST" });
    const refused = vi
      .spyOn(env.EMAIL_QUEUE, "sendBatch")
      .mockRejectedValueOnce(new Error("queue down"));

    expect((await retry()).status).toBe(500);
    const res = await retry();
    refused.mockRestore();
    expect(res.status).toBe(200);
    expect((await res.json<any>()).requeued).toBe(3);
  });

  it("leaves a message that is in the outbox to the outbox, and says so", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "stalled");
    await getDb().insert(campaignRecipients).values({
      id: "cr-held",
      campaignId: body.id,
      contactId: "c-held",
      email: "held@example.com",
      status: "retrying",
      idempotencyKey: "k-held",
      attempts: 1,
      queuedAt: ts(),
    });
    await getDb().insert(outboxEmails).values({
      id: "ob-held",
      sentEmailId: "se-held",
      campaignRecipientId: "cr-held",
      fromAddress: "news@postyard.test",
      toAddress: "held@example.com",
      subject: "This week",
      transactional: 0,
      status: "pending",
      attempts: 1,
      nextRetryAt: ts(),
      createdAt: ts(),
      updatedAt: ts(),
    });

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });
    const answer = await res.json<any>();
    expect(answer.requeued).toBe(0);
    expect(answer.message).toMatch(/1 recipient has a message in the outbox/i);
  });

  it("marks a stalled campaign that was delivered in full as sent, and says so", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "stalled");
    await getDb().insert(asyncJobs).values({
      id: "job-done",
      jobType: "campaign_fan_out",
      refId: body.id,
      status: "completed",
      createdAt: ts(),
      updatedAt: ts(),
    });

    const res = await authFetch(`/api/campaigns/${body.id}/retry`, {
      apiKey,
      method: "POST",
    });

    expect(await res.json()).toEqual({
      requeued: 0,
      message: "Nothing was left to send. The campaign is now marked as sent.",
    });
    const [c] = await getDb().select().from(campaigns);
    expect(c.status).toBe("sent");
  });
});

describe("preview and test-send", () => {
  it("previews with sample values and creates nothing", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    const res = await authFetch(`/api/campaigns/${body.id}/preview`, {
      apiKey,
    });
    expect(res.status).toBe(200);
    const preview = await res.json<any>();
    expect(preview.html).toContain("Sample Subscriber");
    expect(preview.subject).toBe("This week");

    // A preview must never look like delivery.
    expect(await getDb().select().from(campaignRecipients)).toHaveLength(0);
  });

  it("test-send creates no recipients and no stats", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);

    const res = await authFetch(`/api/campaigns/${body.id}/test-send`, {
      apiKey,
      method: "POST",
      body: JSON.stringify({ to: "me@example.com" }),
    });
    expect(res.status).toBe(200);

    expect(await getDb().select().from(campaignRecipients)).toHaveLength(0);
    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, body.id))
    )[0];
    expect(c.statsTargeted).toBe(0);
    expect(c.status).toBe("draft");
  });

  it("does not report a test-send held by the pause as sent", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    const { setSendingPaused } = await import("../lib/sending-controls");
    (env as any).DEMO_MODE = "1";
    try {
      const testSend = () =>
        authFetch(`/api/campaigns/${body.id}/test-send`, {
          apiKey,
          method: "POST",
          body: JSON.stringify({ to: "me@example.com" }),
        });
      const sentAudits = async () =>
        (await getDb().select().from(auditEvents)).filter(
          (event) => event.action === "mail.sent",
        );

      await setSendingPaused(getDb(), true);
      expect(await (await testSend()).json()).toEqual({ sent: false });
      expect(await sentAudits()).toHaveLength(0);

      await setSendingPaused(getDb(), false);
      expect(await (await testSend()).json()).toEqual({ sent: true });
      expect(await sentAudits()).toHaveLength(1);
    } finally {
      (env as any).DEMO_MODE = "0";
    }
  });

  it("refuses a test-send once the campaign is sending", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate();
    const { body } = await createCampaign(apiKey);
    await setStatus(body.id, "sending");

    const res = await authFetch(`/api/campaigns/${body.id}/test-send`, {
      apiKey,
      method: "POST",
      body: JSON.stringify({ to: "me@example.com" }),
    });
    expect(res.status).toBe(409);
  });
});

describe("hourly campaign pass", () => {
  async function seedCampaign(status: string, extra: object = {}) {
    const t = ts();
    await getDb()
      .insert(campaigns)
      .values({
        id: "camp-x",
        name: "X",
        subject: "S",
        templateSlug: "weekly",
        bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
        fromAddress: FROM,
        listId: LIST,
        status: status as never,
        createdAt: t,
        updatedAt: t,
        ...extra,
      });
  }

  it("fires a campaign whose schedule has passed", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("scheduled", { scheduledAt: ts() - 60 });

    await runCampaignPass(getDb(), cfEnv(), ts());

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
    )[0];
    expect(c.status).toBe("preparing");
  });

  /**
   * Neither fired nor dropped. A day-old announcement may no longer be correct,
   * so it becomes visible and waits for a human.
   */
  it("moves a long-overdue campaign to overdue instead of firing it", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("scheduled", { scheduledAt: ts() - 25 * 3600 });

    await runCampaignPass(getDb(), cfEnv(), ts());

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
    )[0];
    expect(c.status).toBe("overdue");
    expect(c.htmlSnapshot).toBeNull();
  });

  it("marks a campaign stuck mid-flight as stalled", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending");
    await getDb()
      .update(campaigns)
      .set({ updatedAt: ts() - 25 * 3600 })
      .where(eq(campaigns.id, "camp-x"));

    await runCampaignPass(getDb(), cfEnv(), ts());

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
    )[0];
    expect(c.status).toBe("stalled");
  });

  it("still finds a stuck campaign stalled after hourly passes refreshed its statistics", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending");
    await getDb()
      .update(campaigns)
      .set({ updatedAt: ts() - 23 * 3600 })
      .where(eq(campaigns.id, "camp-x"));
    const status = async () =>
      (
        await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
      )[0].status;

    // Not yet a day: the pass only refreshes its statistics.
    await runCampaignPass(getDb(), cfEnv(), ts());
    expect(await status()).toBe("sending");
    // Two hours on, it has not moved for 25.
    await runCampaignPass(getDb(), cfEnv(), ts() + 2 * 3600);
    expect(await status()).toBe("stalled");
  });

  it("does not call a long send stalled while it still delivers", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending");
    await getDb()
      .update(campaigns)
      .set({ updatedAt: ts() - 25 * 3600 })
      .where(eq(campaigns.id, "camp-x"));
    await getDb()
      .insert(campaignRecipients)
      .values({
        id: "cr-1",
        campaignId: "camp-x",
        contactId: "c-0",
        email: "u0@example.com",
        status: "sent",
        idempotencyKey: "k",
        attempts: 1,
        queuedAt: ts() - 26 * 3600,
        processedAt: ts() - 600,
      });

    await runCampaignPass(getDb(), cfEnv(), ts());
    const [c] = await getDb()
      .select()
      .from(campaigns)
      .where(eq(campaigns.id, "camp-x"));
    expect(c.status).toBe("sending");
  });

  it("does not call a campaign stalled while held sends wait for their bookkeeping", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending", { updatedAt: ts() - 25 * 3600 });
    for (let i = 0; i < 5; i++) {
      await getDb()
        .insert(outboxEmails)
        .values({
          id: `held-${i}`,
          sentEmailId: `se-${i}`,
          campaignRecipientId: `gone-${i}`,
          fromAddress: FROM,
          toAddress: "u0@example.com",
          subject: "S",
          transactional: 0,
          status: "bookkeeping_pending",
          attempts: 1,
          nextRetryAt: ts(),
          createdAt: ts(),
          updatedAt: ts(),
        });
    }
    const pass = (e: CloudflareBindings) =>
      runCampaignPass(createDb(e), e, ts());
    const status = async () =>
      (await getDb().select().from(campaigns))[0].status;

    // Too few queries for all five: the campaign may be waiting on the rest.
    await withQueryBudget(57, pass);
    expect((await getDb().select().from(outboxEmails)).length).toBeGreaterThan(
      0,
    );
    expect(await status()).toBe("sending");

    await withQueryBudget(150, pass);
    expect(await status()).toBe("stalled");
  });

  it("leaves a recently active campaign alone", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending");

    await runCampaignPass(getDb(), cfEnv(), ts());

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
    )[0];
    expect(c.status).toBe("sending");
  });

  it("refreshes the advisory stats cache", async () => {
    await seedListAndTemplate(1);
    await seedCampaign("sending");
    await getDb().insert(campaignRecipients).values({
      id: "cr-1",
      campaignId: "camp-x",
      contactId: "c-0",
      email: "u0@example.com",
      status: "sent",
      idempotencyKey: "k",
      attempts: 1,
      queuedAt: ts(),
    });

    await runCampaignPass(getDb(), cfEnv(), ts());

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, "camp-x"))
    )[0];
    expect(c.statsDelivered).toBe(1);
  });
});

describe("campaign engagement endpoints", () => {
  const CAMPAIGN = "camp-stats";

  async function seedStatsCampaign(sentAt = ts()) {
    await getDb().insert(campaigns).values({
      id: CAMPAIGN,
      name: "Stats",
      subject: "S",
      templateSlug: "weekly",
      bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
      fromAddress: FROM,
      listId: LIST,
      status: "sent",
      sentAt,
      createdAt: sentAt,
      updatedAt: sentAt,
    });
  }

  async function seedRecipient(contactId: string, status = "sent") {
    await getDb()
      .insert(campaignRecipients)
      .values({
        id: `cr-${contactId}`,
        campaignId: CAMPAIGN,
        contactId,
        email: `${contactId}@example.com`,
        status: status as never,
        idempotencyKey: `${CAMPAIGN}:${contactId}`,
        attempts: 1,
        queuedAt: ts(),
      });
  }

  async function seedLink(id: string, url: string) {
    await getDb()
      .insert(campaignLinks)
      .values({ id, campaignId: CAMPAIGN, url, createdAt: ts() });
  }

  async function seedEvent(
    id: string,
    contactId: string,
    eventType: "open" | "click",
    occurredAt: number,
    campaignLinkId: string | null = null,
  ) {
    await getDb()
      .insert(campaignEvents)
      .values({
        id,
        campaignId: CAMPAIGN,
        contactId,
        email: `${contactId}@example.com`,
        eventType,
        campaignLinkId,
        occurredAt,
      });
  }

  it("reports unique opens and clicks in the detail stats", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    await seedStatsCampaign();
    await seedRecipient("c-0");
    await seedLink("l-1", "https://example.com/a");
    await seedEvent("e-1", "c-0", "open", ts());
    await seedEvent("e-2", "c-0", "click", ts(), "l-1");

    const res = await authFetch(`/api/campaigns/${CAMPAIGN}`, { apiKey });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.stats.uniqueOpeners).toBe(1);
    expect(body.stats.uniqueClicks).toBe(1);
    expect(body.stats.delivered).toBe(1);
  });

  it("returns 24 zero-filled hourly buckets anchored to send time", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const sentAt = Math.floor(ts() / 3600) * 3600;
    await seedStatsCampaign(sentAt);
    await seedRecipient("c-0");
    await seedEvent("e-1", "c-0", "open", sentAt + 60);
    await seedEvent("e-2", "c-1", "open", sentAt + 2 * 3600 + 5);
    await seedEvent("e-3", "c-0", "click", sentAt + 2 * 3600 + 9, "l-1");

    const res = await authFetch(`/api/campaigns/${CAMPAIGN}/stats/timeseries`, {
      apiKey,
    });
    expect(res.status).toBe(200);
    const { data } = await res.json<any>();

    expect(data).toHaveLength(24);
    expect(data[0]).toEqual({ hour: sentAt, opens: 1, clicks: 0 });
    // The quiet hour is present with zeros rather than skipped — otherwise the
    // chart's x-axis silently compresses and misreports the curve.
    expect(data[1]).toEqual({ hour: sentAt + 3600, opens: 0, clicks: 0 });
    expect(data[2]).toEqual({
      hour: sentAt + 2 * 3600,
      opens: 1,
      clicks: 1,
    });
  });

  it("excludes events outside the 24-hour window", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    const sentAt = Math.floor(ts() / 3600) * 3600;
    await seedStatsCampaign(sentAt);
    await seedEvent("e-late", "c-0", "open", sentAt + 25 * 3600);
    await seedEvent("e-early", "c-1", "open", sentAt - 3600);

    const res = await authFetch(`/api/campaigns/${CAMPAIGN}/stats/timeseries`, {
      apiKey,
    });
    const { data } = await res.json<any>();
    expect(data.every((d: any) => d.opens === 0 && d.clicks === 0)).toBe(true);
  });

  it("returns per-link clicks sorted desc with rate over delivered", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    await seedStatsCampaign();
    for (const c of ["c-0", "c-1", "c-2", "c-3"]) await seedRecipient(c);
    await seedLink("l-1", "https://example.com/popular");
    await seedLink("l-2", "https://example.com/quiet");

    await seedEvent("e-1", "c-0", "click", ts(), "l-1");
    await seedEvent("e-2", "c-1", "click", ts(), "l-1");
    await seedEvent("e-3", "c-2", "click", ts(), "l-2");

    const res = await authFetch(`/api/campaigns/${CAMPAIGN}/links`, { apiKey });
    expect(res.status).toBe(200);
    const { data } = await res.json<any>();

    expect(data).toHaveLength(2);
    expect(data[0]).toEqual({
      url: "https://example.com/popular",
      clicks: 2,
      clickRate: 0.5,
    });
    expect(data[1].clicks).toBe(1);
  });

  it("includes links nobody clicked, so a dead link is not a missing one", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    await seedStatsCampaign();
    await seedRecipient("c-0");
    await seedLink("l-1", "https://example.com/ignored");

    const { data } = await (
      await authFetch(`/api/campaigns/${CAMPAIGN}/links`, { apiKey })
    ).json<any>();
    expect(data).toEqual([
      { url: "https://example.com/ignored", clicks: 0, clickRate: 0 },
    ]);
  });

  it("reports a zero click rate rather than dividing by zero", async () => {
    const apiKey = await adminKey();
    await seedListAndTemplate(1);
    await seedStatsCampaign();
    await seedLink("l-1", "https://example.com/a");
    await seedEvent("e-1", "c-0", "click", ts(), "l-1");

    const { data } = await (
      await authFetch(`/api/campaigns/${CAMPAIGN}/links`, { apiKey })
    ).json<any>();
    expect(data[0].clicks).toBe(1);
    expect(data[0].clickRate).toBe(0);
  });

  it("404s both endpoints for an unknown campaign", async () => {
    const apiKey = await adminKey();
    for (const path of ["/stats/timeseries", "/links"]) {
      const res = await authFetch(`/api/campaigns/nope${path}`, { apiKey });
      expect(res.status).toBe(404);
    }
  });
});

describe("preview and test-send show real destinations", () => {
  const LINKED_BODY =
    '<p><a href="https://example.com/read">Read</a></p>' +
    "<p>{{unsubscribe_url}}</p>";

  async function snapshottedCampaign(apiKey: string) {
    await seedListAndTemplate(1);
    await getDb()
      .update(emailTemplates)
      .set({ bodyHtml: LINKED_BODY })
      .where(eq(emailTemplates.id, "tpl-1"));
    const { body } = await createCampaign(apiKey);
    await authFetch(`/api/campaigns/${body.id}/send`, {
      apiKey,
      method: "POST",
    });
    return body.id as string;
  }

  it("preview resolves click markers back to the destination", async () => {
    const apiKey = await adminKey();
    const id = await snapshottedCampaign(apiKey);

    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, id))
    )[0];
    // The snapshot really does hold a marker — otherwise this test proves
    // nothing about the resolution.
    expect(c.htmlSnapshot).toContain("click.invalid");

    const res = await authFetch(`/api/campaigns/${id}/preview`, { apiKey });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.html).toContain("https://example.com/read");
    expect(body.html).not.toContain("click.invalid");
  });
});

describe("provider daily send limit", () => {
  const CAMPAIGN = "camp-limit";

  async function draftCampaign() {
    await seedListAndTemplate(3);
    const t = ts();
    await getDb().insert(campaigns).values({
      id: CAMPAIGN,
      name: "Limited",
      subject: "S",
      templateSlug: "weekly",
      bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
      fromAddress: FROM,
      listId: LIST,
      status: "draft",
      createdAt: t,
      updatedAt: t,
    });
  }

  async function seedSentToday(count: number, fromAddress = FROM) {
    const t = ts();
    for (let i = 0; i < count; i++) {
      await getDb()
        .insert(sentEmails)
        .values({
          id: `se-${fromAddress}-${i}`,
          personId: null,
          fromAddress,
          toAddress: `x${i}@example.com`,
          subject: "prior",
          status: "sent",
          sentAt: t - 60,
          createdAt: t - 60,
        });
    }
  }

  const envWithLimit = (limit: string | undefined) =>
    ({ ...cfEnv(), PROVIDER_DAILY_SEND_LIMIT: limit }) as CloudflareBindings;

  it("refuses a send that would exceed the day's quota", async () => {
    await draftCampaign();
    await seedSentToday(9);

    // 9 already sent + 3 targeted = 12, past a limit of 10.
    const failure = await startSend(envWithLimit("10"), CAMPAIGN);
    expect(failure).not.toBeNull();

    // Refused up front: the campaign stays a draft rather than going out
    // half-delivered and stopping when the provider starts rejecting.
    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, CAMPAIGN))
    )[0];
    expect(c.status).toBe("draft");
    expect(await getDb().select().from(campaignRecipients)).toHaveLength(0);
  });

  it("allows a send that fits", async () => {
    await draftCampaign();
    await seedSentToday(5);

    expect(await startSend(envWithLimit("100"), CAMPAIGN)).toBeNull();
    const c = (
      await getDb().select().from(campaigns).where(eq(campaigns.id, CAMPAIGN))
    )[0];
    expect(c.status).toBe("preparing");
  });

  it("is skipped entirely when the limit is unset", async () => {
    await draftCampaign();
    await seedSentToday(500);

    // Unset is the default, and must commit no operator to configuring it.
    expect(await startSend(envWithLimit(undefined), CAMPAIGN)).toBeNull();
  });

  it("counts only the sending identity's own recent mail", async () => {
    await draftCampaign();
    // Another identity's traffic is another provider quota; it must not
    // consume this one's.
    await seedSentToday(50, "other@example.com");

    expect(await startSend(envWithLimit("10"), CAMPAIGN)).toBeNull();
  });

  it("ignores mail older than the 24-hour window", async () => {
    await draftCampaign();
    const old = ts() - 25 * 3600;
    for (let i = 0; i < 50; i++) {
      await getDb()
        .insert(sentEmails)
        .values({
          id: `se-old-${i}`,
          personId: null,
          fromAddress: FROM,
          toAddress: `x${i}@example.com`,
          subject: "yesterday",
          status: "sent",
          sentAt: old,
          createdAt: old,
        });
    }

    expect(await startSend(envWithLimit("10"), CAMPAIGN)).toBeNull();
  });
});

describe("unsubscribe secret preflight", () => {
  /**
   * Regression guard from a real deployment. With no `UNSUBSCRIBE_SECRET`,
   * signing threw *after* `claimRecipient` had already moved the row to
   * `processing` — which is not a claimable state, so the queue retry found
   * nothing to do and the campaign sat in `sending` until the 24-hour stall
   * sweep. The send must refuse up front instead.
   */
  it("refuses to start a send when the secret is missing", async () => {
    await seedListAndTemplate(2);
    const t = ts();
    await getDb().insert(campaigns).values({
      id: "camp-nosecret",
      name: "No secret",
      subject: "S",
      templateSlug: "weekly",
      bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
      fromAddress: FROM,
      listId: LIST,
      status: "draft",
      createdAt: t,
      updatedAt: t,
    });

    const failure = await startSend(
      { ...cfEnv(), UNSUBSCRIBE_SECRET: "" } as CloudflareBindings,
      "camp-nosecret",
    );

    expect(failure).not.toBeNull();
    expect(failure!.status).toBe(422);
    expect(failure!.error).toMatch(/UNSUBSCRIBE_SECRET/);

    // Nothing started: no recipients stranded, campaign still editable.
    const c = (
      await getDb()
        .select()
        .from(campaigns)
        .where(eq(campaigns.id, "camp-nosecret"))
    )[0];
    expect(c.status).toBe("draft");
    expect(await getDb().select().from(campaignRecipients)).toHaveLength(0);
  });

  it("proceeds when the secret is present", async () => {
    await seedListAndTemplate(2);
    const t = ts();
    await getDb().insert(campaigns).values({
      id: "camp-secret",
      name: "Has secret",
      subject: "S",
      templateSlug: "weekly",
      bodyHtml: "<p>Hi {{subscriber_name}}</p><p>{{unsubscribe_url}}</p>",
      fromAddress: FROM,
      listId: LIST,
      status: "draft",
      createdAt: t,
      updatedAt: t,
    });

    expect(await startSend(cfEnv(), "camp-secret")).toBeNull();
  });
});
