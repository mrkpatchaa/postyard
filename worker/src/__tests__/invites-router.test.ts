import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import { eq, ne } from "drizzle-orm";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  authFetch,
  getDb,
  withoutTable,
} from "./helpers";
import { users } from "../db/auth.schema";
import { invitations } from "../db/invitations.schema";

describe("invites router", () => {
  let apiKey: string;
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey, userId } = await createTestUser({ role: "admin" }));
  });

  async function createInvite(
    opts: { email?: string; expired?: boolean } = {},
  ) {
    const db = getDb();
    const now = new Date();
    const expiresAt = opts.expired
      ? new Date(now.getTime() - 86400000) // expired
      : new Date(now.getTime() + 86400000 * 7); // 7 days

    const invite = {
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      role: "member",
      email: opts.email ?? null,
      expiresAt,
      usedBy: null,
      usedAt: null,
      createdBy: userId,
      createdAt: now,
    };
    await db.insert(invitations).values(invite);
    return invite;
  }

  function accept(token: string, email: string) {
    return authFetch("/api/invites/accept", {
      method: "POST",
      body: JSON.stringify({
        token,
        name: "New User",
        email,
        password: "securepassword123",
      }),
    });
  }

  /** Everyone except the admin who made the invitations. */
  function joinedUsers() {
    return getDb().select().from(users).where(ne(users.id, userId));
  }

  function storedInvite(id: string) {
    return getDb()
      .select()
      .from(invitations)
      .where(eq(invitations.id, id))
      .get();
  }

  describe("GET /api/invites/:token", () => {
    it("returns valid=true for valid invitation", async () => {
      const invite = await createInvite();
      const res = await authFetch(`/api/invites/${invite.token}`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(true);
      expect(data.role).toBe("member");
    });

    it("returns valid=false for nonexistent token", async () => {
      const res = await authFetch("/api/invites/nonexistent");
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });

    it("returns valid=false for expired token", async () => {
      const invite = await createInvite({ expired: true });
      const res = await authFetch(`/api/invites/${invite.token}`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });

    it("returns valid=false for used token", async () => {
      const db = getDb();
      const invite = await createInvite();
      // Mark as used
      await db
        .update(invitations)
        .set({
          usedBy: userId,
          usedAt: new Date(),
        })
        .where(
          (await import("drizzle-orm")).eq(invitations.token, invite.token),
        );

      const res = await authFetch(`/api/invites/${invite.token}`);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });
  });

  describe("POST /api/invites/accept", () => {
    it("creates a user from valid invitation", async () => {
      const invite = await createInvite();
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "New User",
          email: "newuser@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.userId).toBeDefined();
    });

    it("makes one account per invitation, even after that account is deleted", async () => {
      const invite = await createInvite();
      const answers = await Promise.all(
        ["one", "two", "three"].map((name) =>
          accept(invite.token, `${name}@example.com`),
        ),
      );
      expect(answers.map((res) => res.status).sort()).toEqual([200, 400, 400]);

      const joined = await joinedUsers();
      expect(joined).toHaveLength(1);
      expect((await storedInvite(invite.id))?.usedBy).toBe(joined[0].id);

      const deleted = await authFetch(`/api/admin/users/${joined[0].id}`, {
        method: "DELETE",
        apiKey,
      });
      expect(deleted.status).toBe(200);

      const check = await authFetch(`/api/invites/${invite.token}`);
      expect(await check.json()).toEqual({ valid: false });
      const again = await accept(invite.token, "four@example.com");
      expect(again.status).toBe(400);
      expect(await joinedUsers()).toHaveLength(0);
    });

    it("refuses an invitation someone else took after it was checked", async () => {
      // Requests sent together rarely interleave here, so play the other
      // request: it claims the invitation right after this one read it.
      const invite = await createInvite();
      const statement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
      const read = statement.raw;
      let taken = false;
      const raw = vi.spyOn(statement, "raw").mockImplementation(async function (
        this: unknown,
        ...args
      ) {
        const rows = await read.apply(this, args);
        if (!taken && JSON.stringify(rows).includes(invite.token)) {
          taken = true;
          await getDb()
            .update(invitations)
            .set({ usedAt: new Date() })
            .where(eq(invitations.id, invite.id));
        }
        return rows;
      });
      try {
        const res = await accept(invite.token, "late@example.com");
        expect(taken).toBe(true);
        expect(res.status).toBe(400);
      } finally {
        raw.mockRestore();
      }
      expect(await joinedUsers()).toHaveLength(0);
    });

    it("rejects invalid token", async () => {
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: "invalid-token",
          name: "User",
          email: "user@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects expired invitation", async () => {
      const invite = await createInvite({ expired: true });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "user@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects email mismatch when invite has email", async () => {
      const invite = await createInvite({ email: "specific@example.com" });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "different@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("tells an unauthenticated visitor nothing about an internal failure", async () => {
      // This route is public. Dropping a table better-auth writes to makes
      // account creation throw a raw D1 error instead of its own APIError —
      // and a D1 error's message names the statement it was running, on a
      // path whose bound parameters are the credentials being registered.
      const invite = await createInvite();
      await withoutTable("accounts", async () => {
        const res = await authFetch("/api/invites/accept", {
          method: "POST",
          body: JSON.stringify({
            token: invite.token,
            name: "User",
            email: "Leaky@Example.com",
            password: "securepassword123",
          }),
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).not.toMatch(/no such table/i);
        expect(body.error).not.toMatch(/accounts/i);
        expect(body.error).not.toMatch(/insert|select|sql|d1_error/i);
        // Still says what happened, in the visitor's terms.
        expect(body.error).toMatch(/try again/i);
      });

      // better-auth had already stored the user when the password failed, so
      // the invitation is spent: it must not make a second account.
      expect((await storedInvite(invite.id))?.usedAt).not.toBeNull();
      const retry = await accept(invite.token, "other@example.com");
      expect(retry.status).toBe(400);
      expect(((await retry.json()) as { error: string }).error).toMatch(
        /already been used/i,
      );
      expect((await joinedUsers()).map((user) => user.email)).toEqual([
        "leaky@example.com",
      ]);
    });

    it("forwards better-auth's own message for an address already registered", async () => {
      // The other half of the rule: the text written for the person filling
      // the form must survive, or every failure becomes "try again".
      const invite = await createInvite();
      await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "First",
          email: "taken@example.com",
          password: "securepassword123",
        }),
      });

      const second = await createInvite();
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: second.token,
          name: "Second",
          email: "taken@example.com",
          password: "securepassword123",
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/already exist/i);
      expect(body.error).not.toMatch(/try again/i);

      // Nothing was created, so the invitation is still good.
      const free = await accept(second.token, "free@example.com");
      expect(free.status).toBe(200);
    });

    it("accepts when email matches invite email", async () => {
      const invite = await createInvite({ email: "specific@example.com" });
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({
          token: invite.token,
          name: "User",
          email: "specific@example.com",
          password: "securepassword123",
        }),
      });
      expect(res.status).toBe(200);
    });
  });
});
