import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  authFetch,
  getDb,
} from "./helpers";
import { drafts } from "../db/drafts.schema";
import { and, eq } from "drizzle-orm";

const q = (contextKey: string) =>
  `/api/drafts?contextKey=${encodeURIComponent(contextKey)}`;

function save(apiKey: string, body: Record<string, unknown>) {
  return authFetch("/api/drafts", {
    apiKey,
    method: "PUT",
    body: JSON.stringify(body),
  });
}

describe("drafts router", () => {
  let apiKey: string;
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey, userId } = await createTestUser());
  });

  describe("PUT /api/drafts", () => {
    it("creates a draft and returns it", async () => {
      const res = await save(apiKey, {
        contextKey: "compose",
        to: "alice@example.com",
        subject: "Hi there",
        bodyHtml: "<p>Half an email…</p>",
        bodyText: "Half an email…",
        cc: [{ email: "cc@example.com", name: "Cc Person" }],
        fromAddress: "support@givefeedback.dev",
      });
      expect(res.status).toBe(200);
      const { draft } = await res.json();
      expect(draft.contextKey).toBe("compose");
      expect(draft.toAddress).toBe("alice@example.com");
      expect(draft.subject).toBe("Hi there");
      expect(draft.bodyHtml).toBe("<p>Half an email…</p>");
      expect(draft.cc).toEqual([
        { email: "cc@example.com", name: "Cc Person" },
      ]);
      expect(draft.replyToEmailId).toBeNull();
    });

    it("tells an emptied Cc from one that nobody chose", async () => {
      const draft = async () => {
        const [row] = await getDb().select().from(drafts);
        return row;
      };
      const reply = { contextKey: "reply:email-1", bodyText: "Hi" };
      const ccAfter = async (body: object) => {
        const res = await save(apiKey, { ...reply, ...body });
        return ((await res.json()) as { draft: { cc: unknown } }).draft.cc;
      };
      expect(await ccAfter({})).toBeNull();
      await getDb().update(drafts).set({ dirty: 0 });
      expect(await ccAfter({ cc: [] })).toEqual([]);
      // Nobody was added or removed: mail clients need no new revision.
      expect((await draft()).dirty).toBe(0);
      expect(
        await ccAfter({ cc: [{ email: "carol@example.com" }] }),
      ).toHaveLength(1);
      expect((await draft()).dirty).toBe(1);
      expect(await ccAfter({ cc: [] })).toEqual([]);
    });

    it("upserts by (user, contextKey) — a second save updates, not duplicates", async () => {
      await save(apiKey, { contextKey: "compose", subject: "First" });
      await save(apiKey, { contextKey: "compose", subject: "Second" });

      const db = getDb();
      const rows = await db
        .select()
        .from(drafts)
        .where(eq(drafts.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0].subject).toBe("Second");
    });

    it("keeps compose and reply drafts as separate rows", async () => {
      await save(apiKey, { contextKey: "compose", subject: "New message" });
      await save(apiKey, {
        contextKey: "reply:email-1",
        replyToEmailId: "email-1",
        bodyHtml: "<p>My reply</p>",
      });

      const db = getDb();
      const rows = await db
        .select()
        .from(drafts)
        .where(eq(drafts.userId, userId));
      expect(rows).toHaveLength(2);
    });

    it("accepts a partial/incomplete To while typing (no email validation)", async () => {
      const res = await save(apiKey, { contextKey: "compose", to: "ali" });
      expect(res.status).toBe(200);
      const { draft } = await res.json();
      expect(draft.toAddress).toBe("ali");
    });
  });

  describe("GET /api/drafts/list", () => {
    it("lists only the caller's drafts newest-first with inbox, limit, and offset filters", async () => {
      await save(apiKey, {
        contextKey: "draft:support",
        fromAddress: "support@example.com",
        to: "alice@example.com",
        subject: "Support draft",
        bodyText: "not returned in list",
      });
      await save(apiKey, {
        contextKey: "draft:unassigned",
        to: "bob@example.com",
        subject: "Unassigned draft",
      });
      await save(apiKey, {
        contextKey: "draft:marketing",
        fromAddress: "marketing@example.com",
        subject: "Marketing draft",
      });

      const { apiKey: apiKeyB } = await createTestUser({
        id: "user-b-list",
        email: "b-list@example.com",
      });
      await save(apiKeyB, {
        contextKey: "draft:other-user",
        fromAddress: "support@example.com",
        subject: "Other user's secret",
      });

      const db = getDb();
      await db
        .update(drafts)
        .set({ updatedAt: 300 })
        .where(
          and(
            eq(drafts.userId, userId),
            eq(drafts.contextKey, "draft:support"),
          ),
        );
      await db
        .update(drafts)
        .set({ updatedAt: 200 })
        .where(
          and(
            eq(drafts.userId, userId),
            eq(drafts.contextKey, "draft:unassigned"),
          ),
        );
      await db
        .update(drafts)
        .set({ updatedAt: 100 })
        .where(
          and(
            eq(drafts.userId, userId),
            eq(drafts.contextKey, "draft:marketing"),
          ),
        );

      const res = await authFetch(
        "/api/drafts/list?inbox=%20Support%40Example.COM%20&limit=1&offset=1",
        { apiKey },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.drafts).toEqual([
        expect.objectContaining({
          contextKey: "draft:unassigned",
          fromAddress: null,
          subject: "Unassigned draft",
          updatedAt: 200,
        }),
      ]);
      expect(body.drafts[0]).not.toHaveProperty("bodyText");

      const all = await authFetch("/api/drafts/list", { apiKey });
      expect(
        (await all.json()).drafts.map(
          (draft: { contextKey: string }) => draft.contextKey,
        ),
      ).toEqual(["draft:support", "draft:unassigned", "draft:marketing"]);
    });

    it("never includes another user's drafts", async () => {
      await save(apiKey, { contextKey: "compose", subject: "Mine" });
      const { apiKey: apiKeyB } = await createTestUser({
        id: "user-b-isolation",
        email: "b-isolation@example.com",
      });
      await save(apiKeyB, {
        contextKey: "draft:secret",
        subject: "Other user's secret",
      });

      const res = await authFetch("/api/drafts/list", { apiKey });
      expect(res.status).toBe(200);
      expect((await res.json()).drafts).toEqual([
        expect.objectContaining({ contextKey: "compose", subject: "Mine" }),
      ]);
    });
  });

  describe("GET /api/drafts", () => {
    it("returns the draft for a contextKey", async () => {
      await save(apiKey, { contextKey: "compose", subject: "Saved" });
      const res = await authFetch(q("compose"), { apiKey });
      expect(res.status).toBe(200);
      const { draft } = await res.json();
      expect(draft.subject).toBe("Saved");
    });

    it("returns null when no draft exists for that surface", async () => {
      const res = await authFetch(q("reply:missing"), { apiKey });
      expect(res.status).toBe(200);
      const { draft } = await res.json();
      expect(draft).toBeNull();
    });
  });

  describe("DELETE /api/drafts", () => {
    it("deletes the draft for a contextKey", async () => {
      await save(apiKey, { contextKey: "compose", subject: "To discard" });
      const del = await authFetch(q("compose"), { apiKey, method: "DELETE" });
      expect(del.status).toBe(200);
      expect((await del.json()).success).toBe(true);

      const res = await authFetch(q("compose"), { apiKey });
      expect((await res.json()).draft).toBeNull();
    });
  });

  describe("POST /api/drafts/delete-version", () => {
    const remove = async (key: string, draft: Record<string, unknown>) => {
      const res = await authFetch("/api/drafts/delete-version", {
        apiKey: key,
        method: "POST",
        body: JSON.stringify(draft),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { deleted: boolean }).deleted;
    };
    const written = {
      contextKey: "compose",
      fromAddress: " Support@Example.com",
      to: "alice@example.com",
      cc: [{ email: "carol@example.com", name: null }],
      subject: "Quote",
      bodyHtml: "<p>First</p>",
      bodyText: "",
    };

    const saved = async () => {
      const res = await save(apiKey, written);
      return ((await res.json()) as { draft: { updatedAt: number } }).draft;
    };

    it("deletes the draft while it is that version", async () => {
      const draft = await saved();
      const { apiKey: other } = await createTestUser({
        id: "user-b-version",
        email: "b-version@example.com",
      });
      expect(await remove(other, draft)).toBe(false);
      expect(await remove(apiKey, draft)).toBe(true);
      expect(await remove(apiKey, draft)).toBe(false);
    });

    it("keeps a draft saved over it within the same second", async () => {
      const draft = await saved();
      await save(apiKey, { ...written, bodyHtml: "<p>Second</p>" });
      await getDb().update(drafts).set({ updatedAt: draft.updatedAt });
      expect(await remove(apiKey, draft)).toBe(false);
      const [kept] = await getDb().select().from(drafts);
      expect(kept.bodyHtml).toBe("<p>Second</p>");
    });
  });

  describe("a draft by its people", () => {
    it("is the same version however its Cc is written", async () => {
      await save(apiKey, {
        contextKey: "compose",
        cc: [
          { name: "Carol", email: "carol@example.com" },
          { email: "d@x.co" },
        ],
      });
      const res = await authFetch(q("compose"), { apiKey });
      const { draft } = (await res.json()) as any;
      const same = {
        ...draft,
        cc: [
          { email: "carol@example.com", name: "Carol" },
          { email: "d@x.co", name: null },
        ],
      };
      const removed = async (version: unknown) => {
        const answer = await authFetch("/api/drafts/delete-version", {
          apiKey,
          method: "POST",
          body: JSON.stringify(version),
        });
        return ((await answer.json()) as { deleted: boolean }).deleted;
      };
      const other = { ...draft, cc: [{ email: "carol@example.com" }] };
      expect(await removed(other)).toBe(false);
      expect(await removed(same)).toBe(true);
    });
  });

  describe("PUT /api/drafts with the draft it replaces", () => {
    const replace = async (bodyText: string, replaces: unknown) => {
      const res = await save(apiKey, {
        contextKey: "compose",
        bodyText,
        replaces,
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const texts = async () =>
      (await getDb().select().from(drafts)).map((row) => row.bodyText);

    it("saves over that version, and over no other text", async () => {
      const first = await replace("one", null);
      expect(first.status).toBe(200);
      const second = await replace("one, longer", first.body.draft);
      expect(second.status).toBe(200);

      for (const stale of [first.body.draft, null]) {
        const refused = await replace("another text", stale);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe("DRAFT_CHANGED");
      }
      expect(await texts()).toEqual(["one, longer"]);
    });

    it("takes the same text again: its first answer was lost", async () => {
      const { body } = await replace("one", null);
      expect((await replace("one", null)).status).toBe(200);
      expect((await replace("two", body.draft)).status).toBe(200);
      expect((await replace("two", body.draft)).status).toBe(200);
      expect(await texts()).toEqual(["two"]);
    });

    it("does not bring back a draft that is gone", async () => {
      const { body } = await replace("one", null);
      await authFetch(q("compose"), { apiKey, method: "DELETE" });
      expect((await replace("two", body.draft)).status).toBe(409);
      expect(await texts()).toEqual([]);
    });

    it("lets one of two saves at the same time through", async () => {
      const { body } = await replace("one", null);
      const answers = await Promise.all([
        replace("from here", body.draft),
        replace("from there", body.draft),
      ]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const [saved] = answers.filter((a) => a.status === 200);
      expect(await texts()).toEqual([saved.body.draft.bodyText]);
    });
  });

  // The page's user signed out, and another one in, in another tab.
  it("refuses a request that names another user", async () => {
    const as = (user: string) =>
      authFetch("/api/drafts", {
        apiKey,
        method: "PUT",
        headers: { "X-Expected-User": user },
        body: JSON.stringify({ contextKey: "compose", bodyText: "mine" }),
      });
    const refused = await as("somebody-else");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).code).toBe("OTHER_SIGN_IN");
    expect(await getDb().select().from(drafts)).toEqual([]);
    expect((await as(userId)).status).toBe(200);
  });

  describe("per-user isolation", () => {
    it("does not leak one user's draft to another", async () => {
      await save(apiKey, { contextKey: "compose", subject: "User A secret" });

      const { apiKey: apiKeyB } = await createTestUser({
        id: "user-b",
        email: "b@example.com",
      });

      // User B sees no draft on the same contextKey…
      const bGet = await authFetch(q("compose"), { apiKey: apiKeyB });
      expect((await bGet.json()).draft).toBeNull();

      // …and B's own save doesn't touch A's row.
      await save(apiKeyB, { contextKey: "compose", subject: "User B draft" });
      const aGet = await authFetch(q("compose"), { apiKey });
      expect((await aGet.json()).draft.subject).toBe("User A secret");
    });
  });

  describe("auth", () => {
    it("rejects unauthenticated requests", async () => {
      const res = await authFetch(q("compose"));
      expect(res.status).toBe(401);
    });
  });
});
