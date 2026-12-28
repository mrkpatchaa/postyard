// docs/users-and-api-keys.md: sign-in rate limits that hold across
// Worker isolates.
import { passkeys, users } from "../db/auth.schema";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import {
  d1RateLimitStorage,
  pruneAuthRateLimits,
} from "../auth/rate-limit-storage";
import worker from "../index";
import { applyMigrations, cleanDb, getDb } from "./helpers";
import { createUserWithPassword } from "./mcp-helpers";

const RULE = { window: 10, max: 3 };
/** As if better-auth served every path these tests use. */
const served = () => true;

describe("the D1 rate-limit storage", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
  });

  it("admits max requests in a window and refuses the next, with the wait", async () => {
    const storage = d1RateLimitStorage(getDb(), served);
    for (let i = 0; i < RULE.max; i++) {
      expect(await storage.consume("1.2.3.4|/sign-in/email", RULE)).toEqual({
        allowed: true,
        retryAfter: null,
      });
    }
    const refused = await storage.consume("1.2.3.4|/sign-in/email", RULE);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfter).toBeGreaterThan(0);
    expect(refused.retryAfter).toBeLessThanOrEqual(RULE.window);

    // Another address, or another path, has its own count.
    expect(
      (await storage.consume("5.6.7.8|/sign-in/email", RULE)).allowed,
    ).toBe(true);
    expect(
      (await storage.consume("1.2.3.4|/passkey/verify-authentication", RULE))
        .allowed,
    ).toBe(true);
  });

  it("starts the count again once the window has closed", async () => {
    const storage = d1RateLimitStorage(getDb(), served);
    for (let i = 0; i <= RULE.max; i++) {
      await storage.consume("k", RULE);
    }
    expect((await storage.consume("k", RULE)).allowed).toBe(false);
    // Close the window as if 10 seconds had passed.
    await getDb().run(
      sql`UPDATE auth_rate_limits SET expires_at = ${Date.now() - 1}`,
    );
    expect((await storage.consume("k", RULE)).allowed).toBe(true);
    const [row] = await getDb().all<{ count: number }>(
      sql`SELECT count FROM auth_rate_limits WHERE key = 'k'`,
    );
    expect(Number(row.count)).toBe(1);
  });

  it("counts every one of many concurrent requests", async () => {
    const storage = d1RateLimitStorage(getDb(), served);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => storage.consume("k", RULE)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(RULE.max);
    const [row] = await getDb().all<{ count: number }>(
      sql`SELECT count FROM auth_rate_limits WHERE key = 'k'`,
    );
    expect(Number(row.count)).toBe(10);
  });

  it("reads a live counter, and nothing once it expired", async () => {
    const storage = d1RateLimitStorage(getDb(), served);
    await storage.consume("k", RULE);
    await storage.consume("k", RULE);
    expect(await storage.get("k")).toMatchObject({ key: "k", count: 2 });
    await getDb().run(
      sql`UPDATE auth_rate_limits SET expires_at = ${Date.now() - 1}`,
    );
    expect(await storage.get("k")).toBeNull();
  });

  it("counts made-up paths in one shared row per address", async () => {
    const storage = d1RateLimitStorage(getDb(), (path) => path === "/real");
    await storage.consume("9.9.9.9|/made-up-1", RULE);
    await storage.consume("9.9.9.9|/made-up-2", RULE);
    await storage.consume("9.9.9.9|/real", RULE);
    const rows = await getDb().all<{ key: string; count: number }>(
      sql`SELECT key, count FROM auth_rate_limits ORDER BY key`,
    );
    expect(rows.map((row) => [row.key, Number(row.count)])).toEqual([
      ["9.9.9.9|/real", 1],
      ["9.9.9.9|other", 2],
    ]);
  });

  it("prunes expired counters only", async () => {
    const storage = d1RateLimitStorage(getDb(), served);
    await storage.consume("old", RULE);
    await storage.consume("live", RULE);
    await getDb().run(
      sql`UPDATE auth_rate_limits SET expires_at = ${Date.now() - 1} WHERE key = 'old'`,
    );
    expect(await pruneAuthRateLimits(getDb(), Date.now())).toBe(1);
    const keys = await getDb().all<{ key: string }>(
      sql`SELECT key FROM auth_rate_limits`,
    );
    expect(keys.map((row) => row.key)).toEqual(["live"]);
  });
});

describe("rate-limited sign-in", () => {
  // The limiter is off in local development and tests; on here. Its own env
  // object: the auth instance is cached per env and reads the flag once.
  const limitedEnv = {
    ...env,
    DISABLE_PASSKEY_GATE: "false",
  } as unknown as CloudflareBindings;
  const fetchLimited = (url: string, init?: RequestInit) =>
    worker.fetch(new Request(url, init), limitedEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
  const signIn = (
    ip: string,
    password = "wrong-password",
    headers: Record<string, string> = {},
    email = "jane@acme.com",
  ) =>
    fetchLimited("http://localhost/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": ip,
        ...headers,
      },
      body: JSON.stringify({ email, password }),
    });

  const addPasskey = async () => {
    const [user] = await getDb().select({ id: users.id }).from(users);
    await getDb().insert(passkeys).values({
      id: "pk",
      publicKey: "pk",
      userId: user.id,
      credentialID: "cred",
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    });
  };

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    await createUserWithPassword(
      { name: "Jane", email: "jane@acme.com", password: "right-password-1" },
      "member",
    );
  });

  it("refuses the fourth attempt from one address within 10 seconds, even with the right password", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await signIn("203.0.113.7")).status).toBe(401);
    }
    const limited = await signIn("203.0.113.7", "right-password-1");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("X-Retry-After"))).toBeGreaterThan(0);
    // Counted in D1, where every isolate sees it.
    const [row] = await getDb().all<{ count: number }>(
      sql`SELECT count FROM auth_rate_limits WHERE key LIKE '203.0.113.7%sign-in/email'`,
    );
    expect(Number(row.count)).toBe(4);

    // Another address is not held back by the first one's attempts.
    expect((await signIn("198.51.100.4", "right-password-1")).status).toBe(200);
  });

  it.each([
    ["without a passkey", false],
    ["with a passkey", true],
  ])("counts an account %s by the client's own address", async (_, passkey) => {
    if (passkey) await addPasskey();
    const refused = passkey ? 403 : 401;
    const attempt = (ip: string, ipv6: string) =>
      signIn(ip, undefined, { "cf-connecting-ipv6": ipv6 });

    // An address Cloudflare made up for an IPv6 client: its network counts.
    for (let i = 0; i < 3; i++) {
      const res = await attempt(`240.0.0.${i}`, `2001:db8:0:7::${i}`);
      expect(res.status).toBe(refused);
    }
    expect((await attempt("240.0.0.9", "2001:db8:0:7::9")).status).toBe(429);
    expect((await attempt("240.0.0.9", "2001:db8:0:8::1")).status).toBe(
      refused,
    );

    // An ordinary IPv4 client: the other header does not count.
    for (let i = 0; i < 3; i++) {
      const res = await attempt("203.0.113.7", `2001:db8:1:${i}::1`);
      expect(res.status).toBe(refused);
    }
    expect((await attempt("203.0.113.7", "2001:db8:1:9::1")).status).toBe(429);
  });

  it("counts accounts with and without a passkey together", async () => {
    await addPasskey();
    await createUserWithPassword(
      { name: "Ann", email: "ann@acme.com", password: "right-password-2" },
      "member",
    );
    const attempt = (host: number, email: string) =>
      signIn(`2001:db8:0:7::${host}`, undefined, {}, email);
    expect((await attempt(1, "jane@acme.com")).status).toBe(403);
    expect((await attempt(2, "ann@acme.com")).status).toBe(401);
    expect((await attempt(3, "jane@acme.com")).status).toBe(403);
    expect((await attempt(4, "ann@acme.com")).status).toBe(429);
    expect((await attempt(5, "jane@acme.com")).status).toBe(429);
  });

  it("keeps requests to paths better-auth does not serve in one row", async () => {
    for (let i = 0; i < 5; i++) {
      await fetchLimited(`http://localhost/api/auth/no-such-endpoint-${i}`, {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.9" },
      });
    }
    const rows = await getDb().all<{ key: string; count: number }>(
      sql`SELECT key, count FROM auth_rate_limits WHERE key LIKE '203.0.113.9%'`,
    );
    expect(rows.map((row) => [row.key, Number(row.count)])).toEqual([
      ["203.0.113.9|other", 5],
    ]);
  });

  it("does not count reading the session", async () => {
    for (let i = 0; i < 5; i++) {
      await fetchLimited("http://localhost/api/auth/get-session", {
        headers: { "cf-connecting-ip": "203.0.113.7" },
      });
    }
    expect(
      await getDb().all(
        sql`SELECT key FROM auth_rate_limits WHERE key LIKE '%get-session%'`,
      ),
    ).toEqual([]);
  });
});
