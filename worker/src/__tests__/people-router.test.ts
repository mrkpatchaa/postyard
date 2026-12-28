import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  createTestPerson,
  createTestEmail,
  createTestSentEmail,
  authFetch,
  getDb,
  withWriteBefore,
} from "./helpers";
import { blocklist } from "../db/blocklist.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { drafts } from "../db/drafts.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { people } from "../db/people.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";

describe("people router", () => {
  let apiKey: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey } = await createTestUser());
  });

  describe("GET /api/people", () => {
    it("returns empty list when no people", async () => {
      const res = await authFetch("/api/people", { apiKey });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it("returns people sorted by lastEmailAt desc", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com", name: "A" });
      await createTestPerson({ id: "s2", email: "b@test.com", name: "B" });
      await createTestEmail({ id: "e1", personId: "s1" });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch("/api/people", { apiKey });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
    });

    it("searches by name", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com", name: "Alice" });
      await createTestPerson({ id: "s2", email: "b@test.com", name: "Bob" });
      await createTestEmail({ id: "e1", personId: "s1" });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch("/api/people?q=alice", { apiKey });
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe("Alice");
    });

    it("searches by email", async () => {
      await createTestPerson({
        id: "s1",
        email: "alice@test.com",
        name: "Alice",
      });
      await createTestPerson({ id: "s2", email: "bob@test.com", name: "Bob" });
      await createTestEmail({ id: "e1", personId: "s1" });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch("/api/people?q=bob%40test", { apiKey });
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].email).toBe("bob@test.com");
    });

    it("paginates results", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestPerson({ id: "s2", email: "b@test.com" });
      await createTestPerson({ id: "s3", email: "c@test.com" });
      await createTestEmail({ id: "e1", personId: "s1" });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        messageId: "msg-2@example.com",
      });
      await createTestEmail({
        id: "e3",
        personId: "s3",
        messageId: "msg-3@example.com",
      });

      const res = await authFetch("/api/people?page=1&limit=2", {
        apiKey,
      });
      const body = await res.json();
      expect(body.data).toHaveLength(2);
    });

    it("includes latestSubject from most recent email", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "s1",
        subject: "Latest Subject",
      });

      const res = await authFetch("/api/people", { apiKey });
      const body = await res.json();
      expect(body.data[0].latestSubject).toBe("Latest Subject");
    });

    it("filters by recipient", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestPerson({ id: "s2", email: "b@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "s1",
        recipient: "inbox@postyard.test",
      });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        recipient: "other@postyard.test",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch(
        "/api/people?recipient=inbox%40postyard.test",
        {
          apiKey,
        },
      );
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe("s1");
    });
  });

  describe("POST /api/people/mark-read with emailIds", () => {
    it("marks only the named messages, in the caller's inboxes", async () => {
      const { apiKey: memberKey } = await createTestUser({
        id: "reader",
        email: "reader@postyard.test",
        role: "member",
      });
      await getDb().insert(inboxPermissions).values({
        userId: "reader",
        email: "mine@postyard.test",
        createdAt: 1,
        createdBy: null,
      });
      await createTestPerson({ id: "s1", email: "a@test.com" });
      for (const id of ["e1", "e2", "e3"])
        await createTestEmail({
          id,
          personId: "s1",
          recipient: "mine@postyard.test",
          messageId: `${id}@test.com`,
        });
      await createTestEmail({
        id: "private",
        personId: "s1",
        recipient: "other@postyard.test",
        messageId: "private@test.com",
      });
      const markRead = async (emailIds: string[]) => {
        const res = await authFetch("/api/people/mark-read", {
          apiKey: memberKey,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ personIds: ["s1"], emailIds }),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as any).affected;
      };
      const unread = async (key: string) => {
        const res = await authFetch("/api/people/grouped", { apiKey: key });
        return ((await res.json()) as any).data[0].unreadCount;
      };

      expect(await markRead(["e1"])).toBe(1);
      expect(await unread(memberKey)).toBe(2);

      expect(await markRead(["private"])).toBe(0);
      expect(await unread(memberKey)).toBe(2);
      // The admin still has e2, e3 and the private one.
      expect(await unread(apiKey)).toBe(3);
    });
  });

  it("POST /api/people/mark-read names what was unread for the caller, and only that", async () => {
    await createTestPerson({ id: "s1", email: "a@test.com" });
    for (const id of ["seen", "never", "again"])
      await createTestEmail({
        id,
        personId: "s1",
        messageId: `${id}@test.com`,
      });
    const patch = (id: string, isRead: boolean) =>
      authFetch(`/api/emails/${id}`, {
        apiKey,
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isRead }),
      });
    await patch("seen", true);
    // Read, and then marked unread by the caller.
    await patch("again", true);
    await patch("again", false);

    const res = await authFetch("/api/people/mark-read", {
      apiKey,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ personIds: ["s1"] }),
    });
    const { emailIds } = (await res.json()) as { emailIds: string[] };
    expect(emailIds.sort()).toEqual(["again", "never"]);
  });

  it("POST /api/people/mark-read leaves out what was read before it wrote", async () => {
    await createTestPerson({ id: "s1", email: "a@test.com" });
    for (const id of ["mine", "elsewhere"])
      await createTestEmail({
        id,
        personId: "s1",
        messageId: `${id}@test.com`,
      });
    const post = (path: string, method: string, body: object) =>
      authFetch(path, { apiKey, method, body: JSON.stringify(body) });
    // Another window reads one right before this request writes.
    const res = await withWriteBefore(
      /^\s*(update "?emails|insert into "?message_user_state)/i,
      () => post("/api/emails/elsewhere", "PATCH", { isRead: true }),
      () => post("/api/people/mark-read", "POST", { personIds: ["s1"] }),
    );
    expect(await res.json()).toMatchObject({ emailIds: ["mine"] });
  });

  describe("GET /api/people/grouped?personId=", () => {
    it("returns only that person's row, in the caller's inboxes", async () => {
      const { apiKey: memberKey } = await createTestUser({
        id: "reader",
        email: "reader@postyard.test",
        role: "member",
      });
      await getDb().insert(inboxPermissions).values({
        userId: "reader",
        email: "mine@postyard.test",
        createdAt: 1,
        createdBy: null,
      });
      const mail = (
        id: string,
        personId: string,
        recipient: string,
        conversationId?: string,
      ) =>
        createTestEmail({
          id,
          personId,
          recipient,
          conversationId,
          messageId: `${id}@test.com`,
        });
      for (const id of ["s1", "s2", "s3"])
        await createTestPerson({ id, email: `${id}@test.com` });
      await mail("e1", "s1", "mine@postyard.test");
      await mail("e2", "s1", "mine@postyard.test", "group-1");
      await mail("e3", "s2", "mine@postyard.test");
      await mail("e4", "s3", "other@postyard.test");
      const rows = async (personId: string) => {
        const res = await authFetch(
          `/api/people/grouped?personId=${personId}`,
          { apiKey: memberKey },
        );
        return ((await res.json()) as any).data.map(
          (r: any) => `${r.type}:${r.id}`,
        );
      };
      expect(await rows("s1")).toEqual(["person:s1"]);
      expect(await rows("s3")).toEqual([]);
    });
  });

  describe("GET /api/people/grouped — hasReceived", () => {
    it("is false for a row with only sent mail, true with a received one", async () => {
      await createTestPerson({ id: "p-sent", email: "sent@example.com" });
      await createTestPerson({ id: "p-both", email: "both@example.com" });
      await createTestSentEmail({ id: "s-only", personId: "p-sent" });
      await createTestSentEmail({ id: "s-both", personId: "p-both" });
      await createTestEmail({ id: "e-both", personId: "p-both" });

      const res = await authFetch("/api/people/grouped", { apiKey });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as {
        data: { id: string; hasReceived: boolean }[];
      };
      expect(
        Object.fromEntries(data.map((r) => [r.id, r.hasReceived])),
      ).toEqual({ "p-sent": false, "p-both": true });
    });
  });

  describe("GET /api/people/:id", () => {
    it("returns person by id", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com", name: "Alice" });

      const res = await authFetch("/api/people/s1", { apiKey });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.email).toBe("a@test.com");
      expect(data.name).toBe("Alice");
    });

    it("returns 404 for unknown person", async () => {
      const res = await authFetch("/api/people/unknown", { apiKey });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /api/people/grouped — sort direction + aggregates", () => {
    it("returns aggregates over the filtered set, not just the page", async () => {
      // Three people: two unread, one with attachments. Aggregates
      // should reflect the whole set even when limit=1.
      await createTestPerson({
        id: "s1",
        email: "alice@test.com",
        name: "Alice",
      });
      await createTestPerson({ id: "s2", email: "bob@test.com", name: "Bob" });
      await createTestPerson({
        id: "s3",
        email: "carol@test.com",
        name: "Carol",
      });
      await createTestEmail({ id: "e1", personId: "s1", isRead: 0 });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        isRead: 0,
        messageId: "msg-2@example.com",
      });
      await createTestEmail({
        id: "e3",
        personId: "s3",
        isRead: 1,
        messageId: "msg-3@example.com",
      });

      const res = await authFetch("/api/people/grouped?limit=1", { apiKey });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.total).toBe(3);
      expect(body.aggregates.unreadRowCount).toBe(2); // s1 + s2
      expect(body.aggregates.totalUnreadEmails).toBe(2); // one each
      expect(body.aggregates.attachmentRowCount).toBe(0);
      expect(body.aggregates.multiInboxRowCount).toBe(0);
    });

    it("sorts inbox ascending by default (the natural direction)", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestPerson({ id: "s2", email: "b@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "s1",
        recipient: "support@postyard.test",
      });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        recipient: "alpha@postyard.test",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch("/api/people/grouped?sort=inbox", {
        apiKey,
      });
      const body = await res.json();
      expect(body.data[0].recipients?.[0]).toBe("alpha@postyard.test");
      expect(body.data[1].recipients?.[0]).toBe("support@postyard.test");
    });

    it("flips the sort order when direction=desc on inbox sort", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestPerson({ id: "s2", email: "b@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "s1",
        recipient: "support@postyard.test",
      });
      await createTestEmail({
        id: "e2",
        personId: "s2",
        recipient: "alpha@postyard.test",
        messageId: "msg-2@example.com",
      });

      const res = await authFetch(
        "/api/people/grouped?sort=inbox&direction=desc",
        { apiKey },
      );
      const body = await res.json();
      expect(body.data[0].recipients?.[0]).toBe("support@postyard.test");
      expect(body.data[1].recipients?.[0]).toBe("alpha@postyard.test");
    });

    it("excludes blocked senders (email + domain) from grouped results and aggregates", async () => {
      await createTestPerson({
        id: "p-block-email",
        email: "spam@evil.com",
        unreadCount: 1,
      });
      await createTestEmail({
        id: "e-be",
        personId: "p-block-email",
        messageId: "m-be@evil.com",
      });

      await createTestPerson({
        id: "p-block-domain",
        email: "x@bad.com",
        unreadCount: 1,
      });
      await createTestEmail({
        id: "e-bd",
        personId: "p-block-domain",
        messageId: "m-bd@bad.com",
      });

      await createTestPerson({
        id: "p-keep",
        email: "ok@nice.com",
        unreadCount: 1,
      });
      await createTestEmail({
        id: "e-keep",
        personId: "p-keep",
        messageId: "m-keep@nice.com",
      });

      await getDb()
        .insert(blocklist)
        .values([
          { id: "b1", type: "email", value: "spam@evil.com", createdAt: 1 },
          { id: "b2", type: "domain", value: "bad.com", createdAt: 2 },
        ]);

      const r = await authFetch("/api/people/grouped", { apiKey });
      const body = (await r.json()) as {
        data: Array<{ id: string; email: string }>;
        aggregates: { unreadRowCount: number };
      };
      const ids = body.data.map((d) => d.id);
      expect(ids).toContain("p-keep");
      expect(ids).not.toContain("p-block-email");
      expect(ids).not.toContain("p-block-domain");
      expect(body.aggregates.unreadRowCount).toBe(1); // only p-keep counts
    });

    it("flips recency to ascending (oldest first) when direction=asc", async () => {
      // Two persons, second one has the more recent email by default
      // (timestamps assigned at insert time).
      await createTestPerson({ id: "s1", email: "a@test.com" });
      await createTestPerson({ id: "s2", email: "b@test.com" });
      await createTestEmail({ id: "e1", personId: "s1" });
      // Force e2 to be "newer" by waiting a tick — createTestEmail uses
      // floor(Date.now()/1000) so close-together calls can collide.
      await new Promise((r) => setTimeout(r, 1100));
      await createTestEmail({
        id: "e2",
        personId: "s2",
        messageId: "msg-2@example.com",
      });

      const desc = await authFetch("/api/people/grouped", { apiKey }).then(
        (r) => r.json(),
      );
      expect(desc.data[0].id).toBe("s2");

      const asc = await authFetch("/api/people/grouped?direction=asc", {
        apiKey,
      }).then((r) => r.json());
      expect(asc.data[0].id).toBe("s1");
    });

    it("hydrates group participants after pagination when many group threads exist", async () => {
      // Prod bug: hydrating participants for EVERY group before pagination
      // doubled a large IN list and exceeded D1's 100-param cap (~50+
      // groups). Miniflare doesn't enforce the cap; this pins the
      // page-only hydrate path still returns populated group rows.
      const GROUP_COUNT = 55;
      await createTestPerson({ id: "g-person", email: "member@test.com" });
      for (let i = 0; i < GROUP_COUNT; i++) {
        await createTestEmail({
          id: `eg-${i}`,
          personId: "g-person",
          messageId: `group-${i}@example.com`,
          conversationId: `c_bulk_${i}`,
          cc: JSON.stringify([{ email: `cc${i}@example.com`, name: null }]),
        });
      }

      const res = await authFetch("/api/people/grouped?limit=100", { apiKey });
      expect(res.status).toBe(200);
      const body = await res.json();
      const groups = body.data.filter(
        (row: { type: string }) => row.type === "group",
      );
      expect(groups).toHaveLength(GROUP_COUNT);
      expect(groups[0].participants.length).toBeGreaterThan(0);
      expect(groups[0].ccParticipants.length).toBeGreaterThan(0);
    });
  });

  describe("GET /api/people/grouped?drafts=1 — reply-draft filter", () => {
    const replyDraft = (id: string, userId: string, emailId: string) => ({
      id,
      userId,
      contextKey: `reply:${emailId}`,
      replyToEmailId: emailId,
      createdAt: 1,
      updatedAt: 1,
    });

    it("shows only people with a reply draft", async () => {
      await createTestPerson({ id: "p-draft", email: "d@test.com" });
      await createTestEmail({
        id: "e-draft",
        personId: "p-draft",
        messageId: "m-d@test.com",
      });
      await createTestPerson({ id: "p-nodraft", email: "n@test.com" });
      await createTestEmail({
        id: "e-nodraft",
        personId: "p-nodraft",
        messageId: "m-n@test.com",
      });
      await getDb()
        .insert(drafts)
        .values(replyDraft("dr1", "test-user-1", "e-draft"));

      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect(res.status).toBe(200);
      const ids = (await res.json()).data.map((r: { id: string }) => r.id);
      expect(ids).toContain("p-draft");
      expect(ids).not.toContain("p-nodraft");
    });

    it("ignores the new-message compose draft (not a reply)", async () => {
      await createTestPerson({ id: "p1", email: "a@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "p1",
        messageId: "m1@test.com",
      });
      await getDb().insert(drafts).values({
        id: "dc",
        userId: "test-user-1",
        contextKey: "compose",
        replyToEmailId: null,
        createdAt: 1,
        updatedAt: 1,
      });

      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect((await res.json()).data).toHaveLength(0);
    });

    it("does not surface another user's reply draft", async () => {
      await createTestPerson({ id: "p1", email: "a@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "p1",
        messageId: "m1@test.com",
      });
      await createTestUser({ id: "other-user", email: "other@test.com" });
      await getDb()
        .insert(drafts)
        .values(replyDraft("dr-other", "other-user", "e1"));

      // Authenticated as test-user-1 — the other user's draft must not leak.
      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect((await res.json()).data).toHaveLength(0);
    });

    it("shows a group conversation with a reply draft", async () => {
      await createTestPerson({ id: "pg", email: "g@test.com" });
      await createTestEmail({
        id: "eg",
        personId: "pg",
        conversationId: "conv1",
        messageId: "mg@test.com",
      });
      await getDb()
        .insert(drafts)
        .values(replyDraft("drg", "test-user-1", "eg"));

      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      const data = (await res.json()).data as Array<{
        id: string;
        type: string;
      }>;
      const group = data.find((r) => r.id === "conv1");
      expect(group?.type).toBe("group");
    });
  });

  describe("GET /api/people/grouped?drafts=1 — forward drafts", () => {
    // The Gmail inline composer keys a forward as `forward:<emailId>` and
    // leaves reply_to_email_id null.
    const forwardDraft = (id: string, emailId: string) => ({
      id,
      userId: "test-user-1",
      contextKey: `forward:${emailId}`,
      toAddress: "someone@else.test",
      subject: "Fwd: hi",
      replyToEmailId: null,
      createdAt: 1,
      updatedAt: 1,
    });

    it("shows the person whose email is being forwarded", async () => {
      await createTestPerson({ id: "p-fwd", email: "f@test.com" });
      await createTestEmail({
        id: "e-fwd",
        personId: "p-fwd",
        messageId: "m-f@test.com",
      });
      await createTestPerson({ id: "p-other", email: "o@test.com" });
      await createTestEmail({
        id: "e-other",
        personId: "p-other",
        messageId: "m-o@test.com",
      });
      await getDb().insert(drafts).values(forwardDraft("df1", "e-fwd"));

      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { id: string }[];
        total: number;
      };
      expect(body.data.map((r) => r.id)).toEqual(["p-fwd"]);
      // The Drafts folder count reads `total`.
      expect(body.total).toBe(1);
    });

    it("shows the group conversation being forwarded", async () => {
      await createTestPerson({ id: "pg", email: "g@test.com" });
      await createTestEmail({
        id: "eg",
        personId: "pg",
        conversationId: "conv-fwd",
        messageId: "mg@test.com",
      });
      await getDb().insert(drafts).values(forwardDraft("dfg", "eg"));

      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      const data = (await res.json()).data as Array<{
        id: string;
        type: string;
      }>;
      expect(data).toEqual([
        expect.objectContaining({ id: "conv-fwd", type: "group" }),
      ]);
    });

    it("counts a reply and a forward of one thread as one row", async () => {
      await createTestPerson({ id: "p1", email: "a@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "p1",
        messageId: "m1@test.com",
      });
      await getDb()
        .insert(drafts)
        .values([
          forwardDraft("df", "e1"),
          {
            id: "dr",
            userId: "test-user-1",
            contextKey: "reply:e1",
            replyToEmailId: "e1",
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect((await res.json()).total).toBe(1);
    });

    it("ignores a forward draft for an email that no longer exists", async () => {
      await createTestPerson({ id: "p1", email: "a@test.com" });
      await createTestEmail({
        id: "e1",
        personId: "p1",
        messageId: "m1@test.com",
      });
      await getDb().insert(drafts).values(forwardDraft("df", "gone"));
      const res = await authFetch("/api/people/grouped?drafts=1", { apiKey });
      expect((await res.json()).data).toHaveLength(0);
    });
  });

  describe("GET /api/people/grouped?sequenced=1 — sequence filter", () => {
    const enrollment = (id: string, personId: string, status = "active") => ({
      id,
      sequenceId: "seq1",
      personId,
      status,
      fromAddress: "inbox@test.com",
      enrolledAt: 1,
    });

    it("shows only contacts with an active enrollment", async () => {
      await createTestPerson({ id: "p-seq", email: "s@test.com" });
      await createTestEmail({
        id: "e-seq",
        personId: "p-seq",
        messageId: "m-s@test.com",
      });
      await createTestPerson({ id: "p-noseq", email: "n@test.com" });
      await createTestEmail({
        id: "e-noseq",
        personId: "p-noseq",
        messageId: "m-n@test.com",
      });
      await getDb()
        .insert(sequenceEnrollments)
        .values(enrollment("en1", "p-seq"));

      const res = await authFetch("/api/people/grouped?sequenced=1", {
        apiKey,
      });
      expect(res.status).toBe(200);
      const ids = (await res.json()).data.map((r: { id: string }) => r.id);
      expect(ids).toContain("p-seq");
      expect(ids).not.toContain("p-noseq");
    });

    it("ignores cancelled or completed enrollments", async () => {
      await createTestPerson({ id: "p-done", email: "d@test.com" });
      await createTestEmail({
        id: "e-done",
        personId: "p-done",
        messageId: "m-d@test.com",
      });
      await getDb()
        .insert(sequenceEnrollments)
        .values(enrollment("en-done", "p-done", "completed"));

      const res = await authFetch("/api/people/grouped?sequenced=1", {
        apiKey,
      });
      expect((await res.json()).data).toHaveLength(0);
    });

    it("counts only enrollments from the reader's own inboxes", async () => {
      const member = await createTestUser({
        id: "seq-member",
        role: "member",
        email: "seq-member@x.test",
      });
      await getDb().insert(inboxPermissions).values({
        userId: member.userId,
        email: "inbox@test.com",
        createdAt: 1,
        createdBy: null,
      });
      for (const [id, fromAddress] of [
        ["p-mine", "inbox@test.com"],
        ["p-theirs", "other@test.com"],
      ]) {
        await createTestPerson({ id, email: `${id}@test.com` });
        await createTestEmail({
          id: `e-${id}`,
          personId: id,
          recipient: "inbox@test.com",
          messageId: `m-${id}@test.com`,
        });
        await getDb()
          .insert(sequenceEnrollments)
          .values({ ...enrollment(`en-${id}`, id), fromAddress });
      }

      const listed = async (path: string, key: string) => {
        const res = await authFetch(path, { apiKey: key });
        const { data } = (await res.json()) as { data: { id: string }[] };
        return data.map(({ id }) => id).sort();
      };
      const path = "/api/people/grouped?sequenced=1";
      expect(await listed(path, member.apiKey)).toEqual(["p-mine"]);
      expect(await listed(path, apiKey)).toEqual(["p-mine", "p-theirs"]);
    });

    it("excludes group conversations (only contacts are sequenced)", async () => {
      await createTestPerson({ id: "pg", email: "g@test.com" });
      await createTestEmail({
        id: "eg",
        personId: "pg",
        conversationId: "convS",
        messageId: "mg@test.com",
      });

      const res = await authFetch("/api/people/grouped?sequenced=1", {
        apiKey,
      });
      const data = (await res.json()).data as Array<{ type: string }>;
      expect(data.some((r) => r.type === "group")).toBe(false);
    });
  });

  describe("search by name without regard to accents and capitals", () => {
    const INBOX = "inbox@postyard.test";
    const OTHER = "other@postyard.test";

    async function found(path: string, key = apiKey): Promise<string[]> {
      const res = await authFetch(path, { apiKey: key });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: { id: string }[] };
      return data.map((row) => row.id).sort();
    }

    async function memberOf(id: string, inbox: string) {
      const member = await createTestUser({
        id,
        role: "member",
        email: `${id}@x.test`,
      });
      await getDb()
        .insert(inboxPermissions)
        .values({ userId: id, email: inbox, createdAt: 1, createdBy: null });
      return member.apiKey;
    }

    // Zoé has a thread of her own (row p1) and is in a group (row g1), Élan
    // only a thread (row p2), and someone else has mail in the other inbox.
    beforeEach(async () => {
      await createTestPerson({
        id: "p1",
        email: "p1@x.test",
        name: "Zoé Martin",
      });
      await createTestPerson({
        id: "p2",
        email: "p2@x.test",
        name: "Élan Dupont",
      });
      await createTestPerson({ id: "p3", email: "p3@x.test", name: "Other" });
      const mail = [
        { id: "e1", personId: "p1", recipient: INBOX },
        { id: "e2", personId: "p2", recipient: INBOX },
        { id: "e3", personId: "p3", recipient: OTHER },
        { id: "e4", personId: "p1", recipient: INBOX, conversationId: "g1" },
        { id: "e5", personId: "p3", recipient: OTHER, conversationId: "g2" },
      ];
      for (const message of mail) {
        await createTestEmail({
          ...message,
          messageId: `${message.id}@x.test`,
        });
      }
    });

    it.each([
      ["Zoe", ["g1", "p1"]],
      ["ZOÉ", ["g1", "p1"]],
      ["martin zoe", ["g1", "p1"]],
      ["elan", ["p2"]],
      ["ela", ["p2"]],
      ["zoe dupont", []],
      ["-", []],
    ])("finds the right person for %s in the grouped list", async (q, ids) => {
      expect(
        await found(`/api/people/grouped?q=${encodeURIComponent(q)}`),
      ).toEqual(ids);
    });

    it.each([
      [
        "from on both kinds of rows",
        "/api/people/grouped?from=Zoe",
        ["g1", "p1"],
      ],
      ["the list by inbox", "/api/people?q=Zoe", ["p1"]],
    ])("finds the name without its accent: %s", async (_name, path, ids) => {
      expect(await found(path)).toEqual(ids);
    });

    it("takes a long text literally, in q and in from", async () => {
      const name = `100%_${"Long Company Name ".repeat(3)}Ltd`;
      const lookalike = name.replace("%_", "xy");
      expect(name.length).toBeGreaterThanOrEqual(60);
      await getDb().update(people).set({ name }).where(eq(people.id, "p1"));
      await getDb()
        .update(people)
        .set({ name: lookalike })
        .where(eq(people.id, "p2"));
      const text = encodeURIComponent(name.toUpperCase());
      expect(await found(`/api/people/grouped?q=${text}`)).toEqual([
        "g1",
        "p1",
      ]);
      expect(await found(`/api/people/grouped?from=${text}`)).toEqual([
        "g1",
        "p1",
      ]);
      expect(await found(`/api/people?q=${text}`)).toEqual(["p1"]);
    });

    it("follows a new name", async () => {
      await getDb()
        .update(people)
        .set({ name: "Chloé" })
        .where(eq(people.id, "p1"));
      expect(await found("/api/people/grouped?q=zoe")).toEqual([]);
      expect(await found("/api/people/grouped?q=chloe")).toEqual(["g1", "p1"]);
    });

    it("finds only people with mail in the member's own inboxes", async () => {
      const outsider = await memberOf("m1", OTHER);
      const insider = await memberOf("m2", INBOX);
      for (const [path, ids] of [
        ["/api/people/grouped?q=Zoe", ["g1", "p1"]],
        ["/api/people/grouped?from=Zoe", ["g1", "p1"]],
        ["/api/people?q=Zoe", ["p1"]],
      ] as const) {
        expect(await found(path, outsider)).toEqual([]);
        expect(await found(path, insider)).toEqual(ids);
      }
    });

    // Zoé also writes to the other inbox, and conversation g1 also runs there,
    // but only Other takes part in that copy of it.
    it("does not show a member that a group matches by mail in another inbox", async () => {
      await createTestEmail({
        id: "e6",
        personId: "p1",
        recipient: OTHER,
        messageId: "e6@x.test",
      });
      await createTestEmail({
        id: "e7",
        personId: "p3",
        recipient: OTHER,
        messageId: "e7@x.test",
        conversationId: "g1",
      });
      const key = await memberOf("m1", OTHER);
      for (const param of ["q", "from"]) {
        expect(await found(`/api/people/grouped?${param}=Zoe`, key)).toEqual([
          "p1",
        ]);
      }
      const res = await authFetch("/api/people?q=Zoe", { apiKey: key });
      const { data, total } = (await res.json()) as {
        data: { id: string; recipient: string }[];
        total: number;
      };
      expect(data).toMatchObject([{ id: "p1", recipient: OTHER }]);
      expect(total).toBe(1);
    });

    it("keeps the index equal to the names through every kind of write", async () => {
      const db = getDb();
      const upsert = (name: string | null, rename: boolean) =>
        db
          .insert(people)
          .values({
            id: "unused",
            email: "p1@x.test",
            name,
            lastEmailAt: 1,
            unreadCount: 0,
            totalCount: 0,
            createdAt: 1,
            updatedAt: 1,
          })
          .onConflictDoUpdate({
            target: people.email,
            set: { updatedAt: 2, ...(rename ? { name } : {}) },
          });
      const p1 = eq(people.id, "p1");
      const writes = [
        () => upsert("Chloé", true),
        () => upsert("Ignored", false),
        () => db.update(people).set({ unreadCount: 5 }).where(p1),
        () => db.update(people).set({ name: null }).where(p1),
        () => db.update(people).set({ name: "Zoé" }).where(p1),
        () => db.delete(people).where(eq(people.id, "p2")),
      ];
      for (const write of writes) {
        await write();
        // Rank 1 also compares the index with `people`; it throws when they
        // differ.
        await env.DB.prepare(
          "INSERT INTO people_fts(people_fts, rank) VALUES ('integrity-check', 1)",
        ).run();
      }
      expect(await found("/api/people/grouped?from=zoe")).toEqual(["g1", "p1"]);
    });

    it.each(["/api/people/grouped?from=", "/api/people?q="])(
      "answers a search that holds a NUL character: %s",
      async (path) => {
        const res = await authFetch(`${path}zoe%00`, { apiKey });
        expect(res.status).toBe(200);
      },
    );
  });
});
