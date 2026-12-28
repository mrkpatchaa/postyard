import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  authFetch,
  createTestUser,
  createTestPerson,
  createTestEmail,
  getDb,
  applyMigrations,
  cleanDb,
  withoutTable,
} from "./helpers";
import { auditEvents } from "../db/audit-events.schema";
import { blocklist } from "../db/blocklist.schema";
import { emails } from "../db/emails.schema";
import { people } from "../db/people.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { sql } from "drizzle-orm";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { senderIdentities } from "../db/sender-identities.schema";

beforeAll(applyMigrations);
beforeEach(cleanDb);

describe("blocklist router", () => {
  it("POST creates an email rule (lowercased)", async () => {
    const { apiKey } = await createTestUser();
    const r = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "email", value: "SPAM@Evil.com" }),
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as {
      type: string;
      value: string;
      createdBy: string;
    };
    expect(body).toMatchObject({ type: "email", value: "spam@evil.com" });
    expect(body.createdBy).toBe("test@example.com");
  });

  it("POST is idempotent on (type, value)", async () => {
    const { apiKey } = await createTestUser();
    const payload = JSON.stringify({ type: "domain", value: "evil.com" });
    await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: payload,
    });
    const r = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: payload,
    });
    expect([200, 201]).toContain(r.status);
    const rows = await getDb().query.blocklist.findMany();
    expect(rows.filter((x) => x.value === "evil.com")).toHaveLength(1);
  });

  it("POST rejects blocking our own sending domain (self-lockout guard)", async () => {
    const { apiKey } = await createTestUser();
    await getDb().insert(senderIdentities).values({
      email: "me@ourdomain.com",
      createdAt: 1,
      updatedAt: 1,
    });
    const r = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "domain", value: "ourdomain.com" }),
    });
    expect(r.status).toBe(400);
  });

  it("POST rejects blocking our own address", async () => {
    const { apiKey } = await createTestUser();
    await getDb().insert(senderIdentities).values({
      email: "me@ourdomain.com",
      createdAt: 1,
      updatedAt: 1,
    });
    const r = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "email", value: "me@ourdomain.com" }),
    });
    expect(r.status).toBe(400);
  });

  it("POST marks matching unread mail as read (email + domain rules)", async () => {
    const { apiKey } = await createTestUser();
    const { createTestPerson, createTestEmail } = await import("./helpers");
    await createTestPerson({
      id: "p-email",
      email: "spammer@evil.com",
      unreadCount: 1,
    });
    await createTestPerson({
      id: "p-domain",
      email: "other@bad.com",
      unreadCount: 1,
    });
    await createTestPerson({
      id: "p-keep",
      email: "friend@nice.com",
      unreadCount: 1,
    });
    await createTestEmail({
      id: "e-email",
      personId: "p-email",
      isRead: 0,
      messageId: "m1@test.com",
    });
    await createTestEmail({
      id: "e-domain",
      personId: "p-domain",
      isRead: 0,
      messageId: "m2@test.com",
    });
    await createTestEmail({
      id: "e-keep",
      personId: "p-keep",
      isRead: 0,
      messageId: "m3@test.com",
    });

    const emailBlock = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "email", value: "spammer@evil.com" }),
    });
    expect(emailBlock.status).toBe(201);

    const domainBlock = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "domain", value: "bad.com" }),
    });
    expect(domainBlock.status).toBe(201);

    const db = getDb();
    const { emails } = await import("../db/emails.schema");
    const { people } = await import("../db/people.schema");
    const { eq } = await import("drizzle-orm");

    expect(
      (await db.select().from(emails).where(eq(emails.id, "e-email")))[0]
        .isRead,
    ).toBe(1);
    expect(
      (await db.select().from(emails).where(eq(emails.id, "e-domain")))[0]
        .isRead,
    ).toBe(1);
    expect(
      (await db.select().from(emails).where(eq(emails.id, "e-keep")))[0].isRead,
    ).toBe(0);

    expect(
      (await db.select().from(people).where(eq(people.id, "p-email")))[0]
        .unreadCount,
    ).toBe(0);
    expect(
      (await db.select().from(people).where(eq(people.id, "p-domain")))[0]
        .unreadCount,
    ).toBe(0);
    expect(
      (await db.select().from(people).where(eq(people.id, "p-keep")))[0]
        .unreadCount,
    ).toBe(1);

    const stats = await authFetch("/api/stats", { apiKey });
    const body = (await stats.json()) as { unreadCount: number };
    expect(body.unreadCount).toBe(1);
  });

  it("GET lists rules newest first; DELETE removes one", async () => {
    const { apiKey } = await createTestUser();
    await getDb().insert(blocklist).values({
      id: "blk-1",
      type: "email",
      value: "a@evil.com",
      createdAt: 100,
    });
    const list = await authFetch("/api/blocklist", { apiKey });
    const body = (await list.json()) as { items: Array<{ id: string }> };
    expect(body.items.map((i) => i.id)).toContain("blk-1");

    const del = await authFetch("/api/blocklist/blk-1", {
      apiKey,
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(await getDb().query.blocklist.findMany()).toHaveLength(0);
  });

  it("a member cannot delete or drop another inbox's mail", async () => {
    const admin = await createTestUser({ id: "admin" });
    const member = await createTestUser({
      id: "member",
      role: "member",
      email: "member@example.com",
    });
    await getDb().insert(inboxPermissions).values({
      userId: member.userId,
      email: "a@postyard.test",
      createdAt: 1,
      createdBy: null,
    });
    await createTestPerson({
      id: "contact",
      email: "contact@customer.com",
      unreadCount: 1,
    });
    await createTestEmail({
      id: "message",
      personId: "contact",
      recipient: "b@postyard.test",
      isRead: 0,
    });
    const call = (apiKey: string, method: string, path = "", body?: object) =>
      authFetch(`/api/blocklist${path}`, {
        apiKey,
        method,
        body: body && JSON.stringify(body),
      });
    const address = { type: "email", value: "contact@customer.com" };
    const domain = { type: "domain", value: "customer.com" };

    const refused = [
      (await call(member.apiKey, "POST", "", address)).status,
      (await call(member.apiKey, "POST", "", domain)).status,
      (await call(member.apiKey, "DELETE", "/mail")).status,
    ];
    expect(refused).toEqual([403, 403, 403]);
    expect(await getDb().query.blocklist.findMany()).toHaveLength(0);
    expect(await getDb().query.emails.findMany()).toMatchObject([
      { id: "message", isRead: 0 },
    ]);

    const added = await call(admin.apiKey, "POST", "", address);
    expect(added.status).toBe(201);
    const { id } = (await added.json()) as { id: string };
    expect((await call(member.apiKey, "DELETE", `/${id}`)).status).toBe(403);
    expect((await call(member.apiKey, "DELETE", "/mail")).status).toBe(403);
    expect(await getDb().query.blocklist.findMany()).toMatchObject([{ id }]);
    expect(await getDb().query.emails.findMany()).toHaveLength(1);
    expect(await getDb().query.people.findMany()).toHaveLength(1);

    expect((await call(admin.apiKey, "DELETE", `/${id}`)).status).toBe(200);
    expect(await getDb().query.blocklist.findMany()).toHaveLength(0);

    const events = (await getDb().select().from(auditEvents))
      .filter((e) => e.action.startsWith("blocklist."))
      .map((e) => [e.action, e.actorUserId, e.targetType, e.targetId])
      .sort();
    expect(events).toEqual([
      ["blocklist.added", admin.userId, "block_rule", id],
      ["blocklist.removed", admin.userId, "block_rule", id],
    ]);
  });

  it("audits each real rule change once, even when marking the mail read fails", async () => {
    const { apiKey } = await createTestUser();
    const events = async () =>
      (await getDb().select().from(auditEvents))
        .filter((e) => e.action.startsWith("blocklist."))
        .map((e) => [e.action, e.targetId, JSON.parse(e.details!)]);
    const add = () =>
      authFetch("/api/blocklist", {
        apiKey,
        method: "POST",
        body: JSON.stringify({ type: "domain", value: "Evil.com" }),
      });
    const remove = (id: string) =>
      authFetch(`/api/blocklist/${id}`, { apiKey, method: "DELETE" });

    // The rule is in force although the request fails: it must be on record.
    expect((await withoutTable("emails", add)).status).toBe(500);
    const [rule] = await getDb().select().from(blocklist);
    const added = [
      "blocklist.added",
      rule.id,
      { type: "domain", value: "evil.com" },
    ];
    expect(await events()).toEqual([added]);

    // The retry finds the rule, and an unknown id removes nothing.
    expect((await add()).status).toBe(200);
    expect((await remove("no-such-rule")).status).toBe(200);
    expect(await events()).toEqual([added]);

    expect((await remove(rule.id)).status).toBe(200);
    expect((await remove(rule.id)).status).toBe(200);
    expect((await events()).map(([action]) => action).sort()).toEqual([
      "blocklist.added",
      "blocklist.removed",
    ]);
  });

  it("a retry finishes what marking the mail read left undone", async () => {
    const { apiKey } = await createTestUser();
    const db = getDb();
    await createTestPerson({ id: "p1", email: "a@evil.com", unreadCount: 1 });
    await createTestEmail({ id: "e1", personId: "p1", isRead: 0 });
    const add = () =>
      authFetch("/api/blocklist", {
        apiKey,
        method: "POST",
        body: JSON.stringify({ type: "domain", value: "evil.com" }),
      });
    // The mail can be marked, the sender's count cannot be written.
    await db.run(sql`CREATE TRIGGER no_count BEFORE UPDATE ON people
      BEGIN SELECT RAISE(ABORT, 'no'); END`);
    let failed: Response;
    try {
      failed = await add();
    } finally {
      await db.run(sql`DROP TRIGGER no_count`);
    }
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: "MARK_READ_FAILED" });
    expect(await db.select().from(blocklist)).toHaveLength(1);

    expect((await add()).status).toBe(200);
    expect((await db.select().from(emails))[0].isRead).toBe(1);
    expect((await db.select().from(people))[0].unreadCount).toBe(0);
  });

  it.each([
    [
      "right after it is stored",
      sql`CREATE TRIGGER gone AFTER INSERT ON blocklist
        BEGIN DELETE FROM blocklist WHERE id = new.id; END`,
    ],
    [
      "before the mail is marked as read",
      sql`CREATE TRIGGER gone AFTER INSERT ON audit_events
        BEGIN DELETE FROM blocklist; END`,
    ],
  ])(
    "records a rule that somebody removes %s, and marks nothing",
    async (_, trigger) => {
      const { apiKey } = await createTestUser();
      const db = getDb();
      await createTestPerson({ id: "p1", email: "a@evil.com", unreadCount: 1 });
      await createTestEmail({ id: "e1", personId: "p1", isRead: 0 });
      await db.run(trigger);
      try {
        const res = await authFetch("/api/blocklist", {
          apiKey,
          method: "POST",
          body: JSON.stringify({ type: "domain", value: "evil.com" }),
        });
        expect(res.status).toBe(409);
      } finally {
        await db.run(sql`DROP TRIGGER gone`);
      }
      expect(
        (await db.select().from(auditEvents)).filter(
          (e) => e.action === "blocklist.added",
        ),
      ).toHaveLength(1);
      expect((await db.select().from(emails))[0].isRead).toBe(0);
      expect((await db.select().from(people))[0].unreadCount).toBe(1);
    },
  );

  it("blocks a contact stored in other capitals, and purges only what it counts", async () => {
    const { apiKey } = await createTestUser();
    const db = getDb();
    for (const [id, email] of [
      ["p1", "Spam@Evil.com"],
      ["p2", "spam@evil.com"],
    ]) {
      await createTestPerson({ id, email, unreadCount: 1 });
      await createTestEmail({
        id: `e-${id}`,
        personId: id,
        messageId: `m-${id}`,
        isRead: 0,
      });
    }
    await db.insert(sentEmails).values({
      id: "s-p2",
      personId: "p2",
      fromAddress: "me@postyard.test",
      toAddress: "spam@evil.com",
      subject: "Re",
      sentAt: 1,
      createdAt: 1,
    });
    const shown = async () => {
      const res = await authFetch("/api/people/grouped", { apiKey });
      return ((await res.json()) as { data: { id: string }[] }).data;
    };
    expect(await shown()).toHaveLength(2);

    const res = await authFetch("/api/blocklist", {
      apiKey,
      method: "POST",
      body: JSON.stringify({ type: "email", value: "spam@evil.com" }),
    });
    expect(res.status).toBe(201);
    expect((await db.select().from(emails)).map((e) => e.isRead)).toEqual([
      1, 1,
    ]);
    expect((await db.select().from(people)).map((p) => p.unreadCount)).toEqual([
      0, 0,
    ]);
    expect(await shown()).toEqual([]);

    const purge = await authFetch("/api/blocklist/mail", {
      apiKey,
      method: "DELETE",
    });
    expect(await purge.json()).toEqual({
      emailsDeleted: 1,
      sentDeleted: 1,
      peopleDeleted: 1,
    });
    expect((await db.select().from(people)).map((p) => p.id)).toEqual(["p1"]);
    expect((await db.select().from(emails)).map((e) => e.id)).toEqual(["e-p1"]);
  });
});
