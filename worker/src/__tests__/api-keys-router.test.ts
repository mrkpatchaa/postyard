import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  authFetch,
  getDb,
} from "./helpers";
import { apiKeys } from "../db/api-keys.schema";
import { users } from "../db/auth.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { eq } from "drizzle-orm";

describe("api-keys router", () => {
  let apiKey: string;
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey, userId } = await createTestUser());
  });

  describe("GET /api/api-keys", () => {
    it("returns key info (key already exists from test setup)", async () => {
      const res = await authFetch("/api/api-keys", { apiKey });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.key).not.toBeNull();
      expect(data.key.prefix).toMatch(/^sk_/);
    });
  });

  describe("POST /api/api-keys", () => {
    it("generates a new api key (replaces existing)", async () => {
      const res = await authFetch("/api/api-keys", {
        apiKey,
        method: "POST",
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.key).toMatch(/^sk_[0-9a-f]{32}$/);
      expect(data.prefix).toMatch(/^sk_.*\.\.\.$/);

      // Verify only one key exists for the user
      const db = getDb();
      const rows = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.userId, userId));
      expect(rows).toHaveLength(1);
    });
  });

  describe("DELETE /api/api-keys", () => {
    it("revokes the key", async () => {
      const res = await authFetch("/api/api-keys", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);

      // Verify key is gone in DB
      const db = getDb();
      const rows = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.userId, userId));
      expect(rows).toHaveLength(0);
    });
  });

  describe("API key authentication", () => {
    it("authenticates via Bearer sk_ token", async () => {
      const res = await authFetch("/api/people", { apiKey });
      expect(res.status).toBe(200);
    });

    it("rejects invalid api key", async () => {
      const res = await authFetch("/api/people", {
        apiKey: "sk_invalid_key_here_1234567890ab",
      });
      expect(res.status).toBe(401);
    });

    it("a banned user's key is refused", async () => {
      const db = getDb();
      const member = await createTestUser({
        id: "banned-member",
        email: "banned-member@example.com",
        role: "member",
      });
      const setBan = (banned: boolean, banExpires: Date | null) =>
        db
          .update(users)
          .set({ banned, banExpires })
          .where(eq(users.id, member.userId));
      const read = async () =>
        (await authFetch("/api/stats", { apiKey: member.apiKey })).status;
      await db.insert(inboxPermissions).values({
        userId: member.userId,
        email: "team@example.com",
        createdAt: Math.floor(Date.now() / 1000),
        createdBy: null,
      });
      const write = () =>
        authFetch("/api/email-templates", {
          apiKey: member.apiKey,
          method: "POST",
          body: JSON.stringify({
            slug: "hello",
            name: "Hello",
            subject: "Hi",
            bodyHtml: "<p>Hi</p>",
            fromAddress: "team@example.com",
          }),
        });

      expect(await read()).toBe(200);

      await setBan(true, null);
      expect(await read()).toBe(401);
      expect((await write()).status).toBe(401);
      expect(await db.select().from(emailTemplates)).toHaveLength(0);
      const jmap = await authFetch("/.well-known/jmap", {
        apiKey: member.apiKey,
      });
      expect(jmap.status).toBe(401);

      await setBan(true, new Date(Date.now() + 60 * 60_000));
      expect(await read()).toBe(401);

      // An ended ban gives the same key back: it was refused, not deleted.
      await setBan(true, new Date(Date.now() - 60_000));
      expect(await read()).toBe(200);
      expect((await write()).status).toBe(201);
    });
  });
});
