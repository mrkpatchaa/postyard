// docs/users-and-api-keys.md#request-limits: how many calls an API key, and an
// address on the public setup and invitation routes, may make a minute.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { passkeys, users } from "../db/auth.schema";
import worker from "../index";
import { parseRequestLimit } from "../lib/api-rate-limit";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
  withoutTable,
} from "./helpers";
import { BASE_URL, Jar, createUserWithPassword, signIn } from "./mcp-helpers";

// The limits are off in local development and tests; on here.
const limitedEnv = {
  ...env,
  DISABLE_PASSKEY_GATE: "false",
  API_RATE_LIMIT_PER_MINUTE: "3",
} as unknown as CloudflareBindings;

const call = (path: string, init?: RequestInit, callEnv = limitedEnv) =>
  worker.fetch(new Request(`${BASE_URL}${path}`, init), callEnv, {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);

/** Anything behind the session check of `/api/*`. */
const APP_PATH = "/api/user/preferences";
const withKey = (apiKey: string) =>
  call(APP_PATH, { headers: { Authorization: `Bearer ${apiKey}` } });
/** Opens a chat (not counted) and returns its mail agent address. */
async function openChat(apiKey: string) {
  const res = await authFetch("/api/agent/sessions", {
    method: "POST",
    apiKey,
    body: "{}",
  });
  const { instanceName } = (await res.json()) as { instanceName: string };
  return `/agents/mail-agent/${instanceName}`;
}
const from = (ip: string, path: string, method = "GET") =>
  call(path, { method, headers: { "cf-connecting-ip": ip } });

async function expectLimited(res: Response) {
  expect(res.status).toBe(429);
  const wait = Number(res.headers.get("Retry-After"));
  expect(wait).toBeGreaterThan(0);
  expect(wait).toBeLessThanOrEqual(60);
  expect(await res.json()).toEqual({
    error: `Too many requests. Try again in ${wait} seconds.`,
    code: "RATE_LIMITED",
  });
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDb();
});

describe("calls with an API key", () => {
  it("refuses the fourth in a minute, also with the user's next key", async () => {
    const { apiKey } = await createTestUser({ id: "a1" });
    for (let i = 0; i < 3; i++) {
      expect((await withKey(apiKey)).status).toBe(200);
    }
    await expectLimited(await withKey(apiKey));

    // A user has one key at a time: a new one replaces it, not its count.
    const created = await authFetch("/api/api-keys", {
      apiKey,
      method: "POST",
    });
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as { key: string };
    await expectLimited(await withKey(key));

    const other = await createTestUser({ id: "b2", email: "b@acme.com" });
    expect((await withKey(other.apiKey)).status).toBe(200);
  });

  it("share the count with the mail agent's connections", async () => {
    const { apiKey } = await createTestUser();
    const chat = await openChat(apiKey);
    const read = () =>
      call(`${chat}/get-messages`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    const connect = () =>
      call(chat, {
        headers: { Authorization: `Bearer ${apiKey}`, Upgrade: "websocket" },
      });

    expect((await withKey(apiKey)).status).toBe(200);
    expect((await read()).status).toBe(200);
    const opened = await connect();
    expect(opened.status).toBe(101);
    opened.webSocket!.accept();
    opened.webSocket!.close();

    const refused = await connect();
    expect(refused.webSocket).toBeFalsy();
    await expectLimited(refused);
    await expectLimited(await read());
    await expectLimited(await withKey(apiKey));
  });

  it("are not counted at all with the limit set to 0", async () => {
    const { apiKey } = await createTestUser();
    const unlimitedEnv = { ...limitedEnv, API_RATE_LIMIT_PER_MINUTE: "0" };
    for (let i = 0; i < 5; i++) {
      const res = await call(
        APP_PATH,
        { headers: { Authorization: `Bearer ${apiKey}` } },
        unlimitedEnv as unknown as CloudflareBindings,
      );
      expect(res.status).toBe(200);
    }
  });

  it("does not limit the same user's browser session", async () => {
    const creds = {
      name: "Jane",
      email: "jane@acme.com",
      password: "correct-horse-battery",
    };
    await createUserWithPassword(creds, "admin");
    const jar = new Jar();
    await signIn(jar, creds);
    const [user] = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, creds.email));
    await getDb().insert(passkeys).values({
      id: "pk-jane",
      name: "Laptop",
      publicKey: "pk",
      userId: user.id,
      credentialID: "cred-jane",
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    });
    const created = await authFetch("/api/api-keys", {
      method: "POST",
      headers: { Cookie: jar.header },
    });
    const { key } = (await created.json()) as { key: string };
    for (let i = 0; i < 3; i++) await withKey(key);
    await expectLimited(await withKey(key));

    const chat = await openChat(key);
    for (const path of [APP_PATH, `${chat}/get-messages`]) {
      for (let i = 0; i < 5; i++) {
        const res = await call(path, { headers: { Cookie: jar.header } });
        expect(res.status).toBe(200);
      }
    }
  });
});

describe("calls to the public routes from one address", () => {
  it.each(["/api/invites/no-such-token", "/api/setup/status"])(
    "refuses call 31 in a minute: %s",
    async (path) => {
      for (let i = 0; i < 30; i++) {
        expect((await from("203.0.113.7", path)).status).not.toBe(429);
      }
      await expectLimited(await from("203.0.113.7", path));
      // The two families share the count, on their bare paths too.
      await expectLimited(await from("203.0.113.7", "/api/setup", "POST"));
      await expectLimited(await from("203.0.113.7", "/api/invites"));

      expect((await from("198.51.100.4", path)).status).not.toBe(429);
    },
  );

  it("counts an IPv6 line as one address, however it is written", async () => {
    const path = "/api/setup/status";
    const sameLine = [
      "2001:db8:0:7::1",
      "2001:DB8:0:7::1",
      "2001:0db8:0000:0007:ffff:ffff:ffff:ffff",
      "2001:db8::7:0:0:0:9",
    ];
    for (let i = 0; i < 30; i++) {
      const res = await from(sameLine[i % sameLine.length], path);
      expect(res.status).toBe(200);
    }
    for (const ip of sameLine) await expectLimited(await from(ip, path));

    expect((await from("2001:db8:0:8::1", path)).status).toBe(200);
    expect((await from("2001:db8::7", path)).status).toBe(200);
  });

  it("counts the IPv6 line, not the IPv4 address Cloudflare makes up for it", async () => {
    // "Pseudo IPv4: overwrite headers", with another address each time.
    const pseudo = (i: number) =>
      call("/api/setup/status", {
        headers: {
          "cf-connecting-ip": `240.0.0.${i}`,
          "cf-connecting-ipv6": `2001:db8:0:7::${i}`,
        },
      });
    for (let i = 0; i < 30; i++) expect((await pseudo(i)).status).toBe(200);
    await expectLimited(await pseudo(31));
  });

  it("counts an ordinary IPv4 client by that address, whatever else is sent", async () => {
    const other = (i: number) =>
      call("/api/setup/status", {
        headers: {
          "cf-connecting-ip": "203.0.113.7",
          "cf-connecting-ipv6": `2001:db8:0:${i}::1`,
        },
      });
    for (let i = 0; i < 30; i++) expect((await other(i)).status).toBe(200);
    await expectLimited(await other(31));
  });

  it("never refuses an unsubscribe", async () => {
    for (let i = 0; i < 35; i++) {
      const res = await from(
        "203.0.113.7",
        "/api/unsubscribe?token=bad",
        "POST",
      );
      expect(res.status).toBe(401);
    }
  });
});

it("lets every call through while the counter cannot be written", async () => {
  const { apiKey } = await createTestUser();
  await withoutTable("auth_rate_limits", async () => {
    for (let i = 0; i < 4; i++) {
      expect((await withKey(apiKey)).status).toBe(200);
    }
    for (let i = 0; i < 31; i++) {
      const res = await from("203.0.113.7", "/api/setup/status");
      expect(res.status).toBe(200);
    }
  });
});

describe("API_RATE_LIMIT_PER_MINUTE", () => {
  it.each([
    [undefined, 1200],
    ["", 1200],
    ["  ", 1200],
    ["0", null],
    ["50", 50],
    ["1000000", 1_000_000],
    ["1000001", 1200],
    ["-1", 1200],
    ["1.5", 1200],
    ["abc", 1200],
  ])("%j allows %j", (raw, limit) => {
    expect(parseRequestLimit(raw, "API_RATE_LIMIT_PER_MINUTE", 1200)).toBe(
      limit,
    );
  });
});
