import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestEmail,
  createTestPerson,
  createTestTemplate,
  createTestUser,
  getDb,
  buildSendForm,
} from "./helpers";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { emails } from "../db/emails.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import { people } from "../db/people.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequences } from "../db/sequences.schema";

const MINE = "mine@x.com";
const OTHER = "other@x.com";

/** Insert a sent email attributable to a given inbox. */
async function insertSentEmail(id: string, fromAddress: string) {
  const now = Math.floor(Date.now() / 1000);
  await getDb()
    .insert(sentEmails)
    .values({
      id,
      personId: "sender-1",
      fromAddress,
      toAddress: "alice@example.com",
      subject: "Outgoing",
      bodyHtml: "<p>Outgoing</p>",
      bodyText: "Outgoing",
      messageId: `${id}@postyard.test`,
      status: "sent",
      sentAt: now,
      createdAt: now,
    });
}

/**
 * A member scoped to a single inbox. Inbox-permission enforcement is only
 * meaningful for non-admins — `allowed.isAdmin` short-circuits every check.
 */
async function createScopedMember() {
  const { apiKey } = await createTestUser({
    id: "u-member",
    role: "member",
    email: "member@x.com",
  });
  await getDb()
    .insert(inboxPermissions)
    .values({
      userId: "u-member",
      email: MINE,
      createdAt: Math.floor(Date.now() / 1000),
      createdBy: null,
    });
  return apiKey;
}

describe("inbox permission enforcement", () => {
  let apiKey: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    apiKey = await createScopedMember();
    await createTestPerson();
    // DemoSender so the reply path completes without hitting Resend.
    (env as any).DEMO_MODE = "1";
  });

  afterEach(() => {
    (env as any).DEMO_MODE = "0";
  });

  describe("DELETE /api/emails/{id}", () => {
    it("refuses to delete a sent email belonging to another inbox", async () => {
      await insertSentEmail("sent-other", OTHER);

      const res = await authFetch("/api/emails/sent-other", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);

      // The row must survive — this delete is irreversible.
      const rows = await getDb()
        .select()
        .from(sentEmails)
        .where(eq(sentEmails.id, "sent-other"));
      expect(rows).toHaveLength(1);
    });

    it("deletes a sent email belonging to an allowed inbox", async () => {
      await insertSentEmail("sent-mine", MINE);

      const res = await authFetch("/api/emails/sent-mine", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);

      const rows = await getDb()
        .select()
        .from(sentEmails)
        .where(eq(sentEmails.id, "sent-mine"));
      expect(rows).toHaveLength(0);
    });

    it("refuses to delete a received email addressed to another inbox", async () => {
      await createTestEmail({ id: "rcv-other", recipient: OTHER });

      const res = await authFetch("/api/emails/rcv-other", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);

      const rows = await getDb()
        .select()
        .from(emails)
        .where(eq(emails.id, "rcv-other"));
      expect(rows).toHaveLength(1);
    });

    it("deletes a received email addressed to an allowed inbox", async () => {
      await createTestEmail({ id: "rcv-mine", recipient: MINE });

      const res = await authFetch("/api/emails/rcv-mine", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);

      const rows = await getDb()
        .select()
        .from(emails)
        .where(eq(emails.id, "rcv-mine"));
      expect(rows).toHaveLength(0);
    });

    it("still 404s for an id that matches nothing", async () => {
      const res = await authFetch("/api/emails/does-not-exist", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);
    });
  });

  describe("POST /api/send/reply/{emailId}", () => {
    it("refuses to reply to an email received at another inbox", async () => {
      await createTestEmail({ id: "rcv-other", recipient: OTHER });

      const res = await authFetch("/api/send/reply/rcv-other", {
        apiKey,
        method: "POST",
        body: buildSendForm({
          fromAddress: MINE,
          bodyHtml: "<p>reply</p>",
        }),
      });
      expect(res.status).toBe(403);

      // Nothing may be queued for delivery.
      const rows = await getDb().select().from(sentEmails);
      expect(rows).toHaveLength(0);
    });

    it("allows a reply to an email received at an allowed inbox", async () => {
      await createTestEmail({ id: "rcv-mine", recipient: MINE });

      const res = await authFetch("/api/send/reply/rcv-mine", {
        apiKey,
        method: "POST",
        body: buildSendForm({
          fromAddress: MINE,
          bodyHtml: "<p>reply</p>",
        }),
      });
      expect(res.status).toBe(201);
    });

    it("refuses to reply to a sent email belonging to another inbox", async () => {
      await insertSentEmail("sent-other", OTHER);

      const res = await authFetch("/api/send/reply/sent-other", {
        apiKey,
        method: "POST",
        body: buildSendForm({
          fromAddress: MINE,
          bodyHtml: "<p>reply</p>",
        }),
      });
      expect(res.status).toBe(403);
    });
  });

  describe("email templates", () => {
    const templateRow = async (slug: string) =>
      (
        await getDb()
          .select()
          .from(emailTemplates)
          .where(eq(emailTemplates.slug, slug))
      )[0];

    async function call(method: string, path: string, body?: unknown) {
      const res = await authFetch(path, {
        apiKey,
        method,
        ...(body === undefined
          ? {}
          : {
              body: body instanceof FormData ? body : JSON.stringify(body),
            }),
      });
      return { status: res.status, body: await res.text() };
    }

    it("a member cannot use or change another inbox's template", async () => {
      const SECRET = "confidential-offer";
      await createTestTemplate({
        slug: "theirs",
        name: SECRET,
        subject: SECRET,
        bodyHtml: `<p>${SECRET}</p>`,
        fromAddress: OTHER,
      });
      const before = await templateRow("theirs");
      const steps = [{ order: 1, templateSlug: "theirs", delayHours: 0 }];
      await getDb()
        .insert(sequences)
        .values({
          id: "seq-theirs",
          name: "Admin's",
          steps: JSON.stringify(steps),
          createdAt: 1,
          updatedAt: 1,
        });
      await createTestEmail({ id: "rcv-mine", recipient: MINE });

      // The same requests on a template (or sequence) that exists or not.
      const attempt = async (slug: string, sequenceId: string) => {
        const path = `/api/email-templates/${slug}`;
        return {
          variables: await call("GET", `${path}/variables`),
          send: await call("POST", `${path}/send`, {
            to: "me@example.com",
            fromAddress: MINE,
          }),
          reply: await call(
            "POST",
            "/api/send/reply/rcv-mine",
            buildSendForm({ fromAddress: MINE, templateSlug: slug }),
          ),
          enroll: await call("POST", `/api/sequences/${sequenceId}/enroll`, {
            personEmail: "new-contact@example.com",
            fromAddress: MINE,
          }),
          putEmpty: await call("PUT", path, {}),
          putBody: await call("PUT", path, { bodyHtml: "<p>changed</p>" }),
          putInbox: await call("PUT", path, { fromAddress: MINE }),
          delete: await call("DELETE", path),
        };
      };

      const created = await call("POST", "/api/sequences", {
        name: "Mine",
        steps,
      });
      const hidden = await attempt("theirs", "seq-theirs");

      expect(
        Object.fromEntries(
          Object.entries(hidden).map(([name, answer]) => [name, answer.status]),
        ),
      ).toEqual({
        variables: 404,
        send: 404,
        reply: 404,
        enroll: 404,
        putEmpty: 404,
        putBody: 404,
        putInbox: 404,
        delete: 404,
      });
      expect(JSON.stringify(hidden)).not.toContain(SECRET);
      // Nothing tells a hidden template from one that does not exist.
      expect(hidden).toEqual(await attempt("missing", "missing"));
      expect(created.status).toBe(403);

      expect(await templateRow("theirs")).toEqual(before);
      expect(await getDb().select().from(sequences)).toHaveLength(1);
      expect(await getDb().select().from(sentEmails)).toHaveLength(0);
      expect(await getDb().select().from(outboxEmails)).toHaveLength(0);
      expect(await getDb().select().from(sequenceEnrollments)).toHaveLength(0);
      expect(await getDb().select().from(people)).toHaveLength(1);
    });

    it("a member can use a global template but not change it", async () => {
      await createTestTemplate({ slug: "shared" });
      const before = await templateRow("shared");
      const path = "/api/email-templates/shared";

      expect((await call("GET", `${path}/variables`)).status).toBe(200);
      expect((await call("PUT", path, { subject: "Changed" })).status).toBe(
        403,
      );
      expect((await call("DELETE", path)).status).toBe(403);
      expect(await templateRow("shared")).toEqual(before);
    });

    it("a member changes, moves and deletes a template of their inboxes", async () => {
      const SECOND = "second@x.com";
      await getDb()
        .insert(inboxPermissions)
        .values({
          userId: "u-member",
          email: SECOND,
          createdAt: Math.floor(Date.now() / 1000),
          createdBy: null,
        });
      await createTestTemplate({ slug: "own", fromAddress: MINE });
      const path = "/api/email-templates/own";

      const changed = await call("PUT", path, { subject: "Changed" });
      expect(changed.status).toBe(200);
      expect(JSON.parse(changed.body).subject).toBe("Changed");

      expect((await call("PUT", path, { fromAddress: null })).status).toBe(403);
      expect((await templateRow("own")).fromAddress).toBe(MINE);

      const moved = await call("PUT", path, { fromAddress: SECOND });
      expect(moved.status).toBe(200);
      expect(JSON.parse(moved.body).fromAddress).toBe(SECOND);

      expect((await call("DELETE", path)).status).toBe(200);
      expect(await templateRow("own")).toBeUndefined();
    });
  });
});
