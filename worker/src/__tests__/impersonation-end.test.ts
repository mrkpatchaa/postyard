// docs/users-and-api-keys.md#acting-as-a-member: an admin's session as a
// member ends with the admin behind it, lasts one hour at most, and creates
// nothing that outlives it.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { apiKeys } from "../db/api-keys.schema";
import { oauthRefreshTokens, sessions, users } from "../db/auth.schema";
import { pushSubscriptions } from "../db/push-subscriptions.schema";
import { applyMigrations, cleanDb, getDb } from "./helpers";
import {
  BASE_URL,
  type Credentials,
  Jar,
  MCP_AUDIENCE,
  REDIRECT_URI,
  authorizeAndConsent,
  createUserWithPassword,
  exchangeToken,
  pkce,
  registerClient,
  req,
  runFlow,
  signIn,
} from "./mcp-helpers";

const PASSWORD = "correct-horse-battery";
const ADMIN: Credentials = {
  name: "Ada",
  email: "ada@postyard.test",
  password: PASSWORD,
};
const OTHER_ADMIN: Credentials = {
  name: "Olu",
  email: "olu@postyard.test",
  password: PASSWORD,
};
const MEMBER: Credentials = {
  name: "Mia",
  email: "mia@postyard.test",
  password: PASSWORD,
};

/** Anything behind the session check of `/api/*`. */
const APP_PATH = "/api/user/preferences";
/** Anything better-auth answers itself, for a signed-in user. */
const AUTH_PATH = "/api/auth/passkey/generate-register-options";
/** Better-auth's own answer to a signed-out visitor here is 200 with null. */
const SESSION_PATH = "/api/auth/get-session";

async function userId(creds: Credentials): Promise<string> {
  const [row] = await getDb()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, creds.email));
  return row.id;
}

async function signedIn(creds: Credentials): Promise<Jar> {
  const jar = new Jar();
  await signIn(jar, creds);
  return jar;
}

function call(jar: Jar, method: string, path: string, body?: unknown) {
  return req(path, {
    method,
    headers: {
      Cookie: jar.header,
      Origin: BASE_URL,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const get = (jar: Jar, path: string) => call(jar, "GET", path);

/** Signs the admin in and turns the jar into a session as the member. */
async function impersonate(): Promise<Jar> {
  const jar = await signedIn(ADMIN);
  const res = jar.absorb(
    await call(jar, "POST", "/api/auth/admin/impersonate-user", {
      userId: await userId(MEMBER),
    }),
  );
  expect(res.status).toBe(200);
  return jar;
}

const impersonations = async () =>
  (await getDb().select().from(sessions)).filter((row) => row.impersonatedBy);

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDb();
  await createUserWithPassword(ADMIN, "admin");
  await createUserWithPassword(OTHER_ADMIN, "admin");
  await createUserWithPassword(MEMBER, "member");
});

describe("an admin's impersonation ends when the admin is banned, demoted or removed", () => {
  const endings = {
    banned: (by: Jar, id: string) =>
      call(by, "POST", "/api/auth/admin/ban-user", { userId: id }),
    demoted: (by: Jar, id: string) =>
      call(by, "PATCH", `/api/admin/users/${id}/role`, { role: "member" }),
    removed: (by: Jar, id: string) =>
      call(by, "DELETE", `/api/admin/users/${id}`),
  };

  for (const [ending, end] of Object.entries(endings)) {
    it.each([APP_PATH, AUTH_PATH, SESSION_PATH])(
      `${ending}: %s`,
      async (path) => {
        const jar = await impersonate();
        expect((await get(jar, APP_PATH)).status).toBe(200);

        const by = await signedIn(OTHER_ADMIN);
        expect((await end(by, await userId(ADMIN))).status).toBe(200);

        expect((await get(jar, path)).status).toBe(401);
        expect(await impersonations()).toEqual([]);
      },
    );
  }
});

describe("an ended impersonation", () => {
  const ban = async (body: object = {}) => {
    const by = await signedIn(OTHER_ADMIN);
    const id = await userId(ADMIN);
    const res = await call(by, "POST", "/api/auth/admin/ban-user", {
      userId: id,
      ...body,
    });
    expect(res.status).toBe(200);
    return { by, id };
  };

  it("does not come back when the ban or the demotion is undone", async () => {
    const jar = await impersonate();
    const { by, id } = await ban();
    await call(by, "POST", "/api/auth/admin/unban-user", { userId: id });
    expect((await get(jar, APP_PATH)).status).toBe(401);

    for (const [path, method, key] of [
      [`/api/admin/users/${id}/role`, "PATCH", "role"],
      ["/api/auth/admin/set-role", "POST", "role"],
      ["/api/auth/admin/update-user", "POST", "data"],
    ]) {
      const again = await impersonate();
      for (const role of ["member", "admin"]) {
        const res = await call(
          by,
          method,
          path,
          key === "data"
            ? { userId: id, data: { role } }
            : { userId: id, role },
        );
        // better-auth knows "user" where Postyard says "member".
        if (res.status !== 200) {
          await getDb().update(users).set({ role }).where(eq(users.id, id));
        }
      }
      expect((await get(again, APP_PATH)).status, path).toBe(401);
    }
  });

  it("does not come back when the ban runs out", async () => {
    const jar = await impersonate();
    const { id } = await ban({ banExpiresIn: 60 });
    await getDb()
      .update(users)
      .set({ banExpires: new Date(Date.now() - 1000) })
      .where(eq(users.id, id));
    expect((await get(jar, APP_PATH)).status).toBe(401);
  });

  it("cannot be stored for an admin who is not active by then", async () => {
    // A start that read the admin before the change and writes after it.
    const admin = await userId(ADMIN);
    const member = await userId(MEMBER);
    const store = (impersonatedBy: string) =>
      getDb()
        .insert(sessions)
        .values({
          id: crypto.randomUUID(),
          token: crypto.randomUUID(),
          userId: member,
          impersonatedBy,
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        });
    const ago = new Date(Date.now() - 60_000);
    const ahead = new Date(Date.now() + 60_000);
    for (const change of [
      { role: "member", banned: false, banExpires: null },
      { role: "admin", banned: true, banExpires: null },
      { role: "admin", banned: true, banExpires: ahead },
    ]) {
      await getDb().update(users).set(change).where(eq(users.id, admin));
      await expect(store(admin)).rejects.toThrow();
    }
    await expect(store("nobody")).rejects.toThrow();
    expect(await impersonations()).toEqual([]);

    await getDb()
      .update(users)
      .set({ role: "admin", banned: true, banExpires: ago })
      .where(eq(users.id, admin));
    await store(admin);
    expect(await impersonations()).toHaveLength(1);
  });

  it("answers 401 once, also to a password sign-in, then lets the browser sign in", async () => {
    const jar = await impersonate();
    await ban();
    const credentials = { email: MEMBER.email, password: PASSWORD };
    const signInPath = "/api/auth/sign-in/email";
    const ended = await call(jar, "POST", signInPath, credentials);
    expect(ended.status).toBe(401);
    jar.absorb(ended);
    expect((await get(jar, SESSION_PATH)).status).toBe(200);
    expect((await call(jar, "POST", signInPath, credentials)).status).toBe(200);
  });
});

describe("an impersonation cannot be renewed past one hour", () => {
  it.each([APP_PATH, AUTH_PATH, SESSION_PATH])("%s", async (path) => {
    const jar = await impersonate();
    const [{ id }] = await impersonations();
    await getDb()
      .update(sessions)
      .set({
        createdAt: new Date(Date.now() - 61 * 60_000),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
      })
      .where(eq(sessions.id, id));

    expect((await get(jar, path)).status).toBe(401);
    expect(await impersonations()).toEqual([]);
  });
});

describe("a live impersonation", () => {
  const subscription = {
    endpoint: "https://push.example.com/abc",
    keys: { p256dh: "p256dh", auth: "auth" },
  };

  it("an impersonation cannot create lasting access", async () => {
    const jar = await impersonate();
    const attempts: [string, string, unknown?][] = [
      ["POST", "/api/api-keys"],
      ["POST", "/api/api%2Dkeys"],
      ["POST", "/api/notifications/subscribe", subscription],
      ["POST", "/api/notifications/%73ubscribe", subscription],
      ["GET", AUTH_PATH],
      ["GET", AUTH_PATH.replace("generate", "%67enerate")],
      ["POST", "/api/auth/oauth2/consent", { accept: true }],
    ];
    const answers: Record<string, unknown> = {};
    const refused: Record<string, unknown> = {};
    for (const [method, path, body] of attempts) {
      const res = await call(jar, method, path, body);
      const { code } = (await res.json().catch(() => ({}))) as {
        code?: string;
      };
      answers[path] = `${res.status} ${code}`;
      refused[path] = "403 NOT_WHILE_IMPERSONATING";
    }
    expect(answers).toEqual(refused);
    expect(await getDb().select().from(apiKeys)).toEqual([]);
    expect(await getDb().select().from(pushSubscriptions)).toEqual([]);

    // The member's own session does all of it.
    const own = await signedIn(MEMBER);
    expect((await call(own, "POST", "/api/api-keys")).status).toBe(201);
    expect(
      (await call(own, "POST", "/api/notifications/subscribe", subscription))
        .status,
    ).toBe(201);
    expect((await get(own, AUTH_PATH)).status).toBe(200);
    expect((await runFlow(MEMBER, "openid email:read")).code).toBeTruthy();
  });

  it("reads the session and the passkeys, and can sign in or out", async () => {
    const jar = await impersonate();
    const session = await get(jar, SESSION_PATH);
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({
      user: { email: MEMBER.email },
      session: { impersonatedBy: await userId(ADMIN) },
    });
    const passkeys = await get(jar, "/api/auth/passkey/list-user-passkeys");
    expect(passkeys.status).toBe(200);
    expect(await passkeys.json()).toEqual([]);

    await signIn(jar, OTHER_ADMIN);
    expect(await (await get(jar, SESSION_PATH)).json()).toMatchObject({
      user: { email: OTHER_ADMIN.email },
      session: { impersonatedBy: null },
    });

    const other = await impersonate();
    const out = other.absorb(await call(other, "POST", "/api/auth/sign-out"));
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ success: true });
    expect((await get(other, APP_PATH)).status).toBe(401);
  });

  it("authorizes no connected app, not in the request that starts it either", async () => {
    // An app the member allowed before.
    const scope = "openid email:read offline_access";
    const { client_id } = await registerClient(scope);
    const { verifier, challenge } = await pkce();
    const params = {
      client_id,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope,
      resource: MCP_AUDIENCE,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "test-state",
    };
    const own = await signedIn(MEMBER);
    await authorizeAndConsent(own, params);

    // The signed query the sign-in page gets from an authorize request.
    const authorize = `/api/auth/oauth2/authorize?${new URLSearchParams(params)}`;
    const toLogin = await req(authorize, { redirect: "manual" });
    const oauth_query = toLogin.headers.get("location")!.split("?")[1];
    const admin = await signedIn(ADMIN);
    const start = await call(
      admin,
      "POST",
      "/api/auth/admin/impersonate-user",
      { userId: await userId(MEMBER), oauth_query },
    );
    expect(start.status).toBe(403);
    expect(await start.json()).toMatchObject({
      code: "NOT_WHILE_IMPERSONATING",
    });
    expect(await impersonations()).toEqual([]);

    expect((await get(await impersonate(), authorize)).status).toBe(403);

    // A code that belongs to an impersonated session is not exchanged.
    const { location } = await authorizeAndConsent(own, params);
    await getDb()
      .update(sessions)
      .set({ impersonatedBy: await userId(ADMIN) })
      .where(eq(sessions.userId, await userId(MEMBER)));
    const exchanged = await exchangeToken({
      grant_type: "authorization_code",
      code: new URL(location).searchParams.get("code")!,
      redirect_uri: REDIRECT_URI,
      client_id,
      code_verifier: verifier,
      resource: MCP_AUDIENCE,
    });
    expect(exchanged.status).toBe(400);
    expect(await exchanged.json()).toMatchObject({ error: "invalid_grant" });
    expect(await getDb().select().from(oauthRefreshTokens)).toEqual([]);
  });

  it("reaches nothing of the mail agent under /api/agent", async () => {
    const jar = await impersonate();
    for (const [method, path, body] of [
      ["GET", "/api/agent/status"],
      ["GET", "/api/agent/sessions"],
      ["POST", "/api/agent/sessions", { title: "Not mine" }],
      ["PATCH", "/api/agent/sessions/x", { title: "Not mine" }],
      ["DELETE", "/api/agent/sessions/x"],
      ["POST", "/api/agent/approval-summary", {}],
      ["GET", "/api/%61gent/sessions"],
    ] as [string, string, unknown?][]) {
      const res = await call(jar, method, path, body);
      expect([path, res.status]).toEqual([path, 403]);
      expect(await res.json()).toMatchObject({
        code: "NOT_WHILE_IMPERSONATING",
      });
    }
    expect(
      (await get(await signedIn(MEMBER), "/api/agent/sessions")).status,
    ).toBe(200);
  });

  it("goes back to the admin's own session with stop-impersonating", async () => {
    const jar = await impersonate();
    const res = jar.absorb(
      await call(jar, "POST", "/api/auth/admin/stop-impersonating"),
    );
    expect(res.status).toBe(200);
    expect(await impersonations()).toEqual([]);

    const session = (await (
      await get(jar, "/api/auth/get-session")
    ).json()) as {
      user: { email: string };
      session: { impersonatedBy: string | null };
    };
    expect(session.user.email).toBe(ADMIN.email);
    expect(session.session.impersonatedBy).toBeNull();
  });

  it("cannot open the member's live updates, which the member can", async () => {
    const open = (jar: Jar, path: string) =>
      req(path, {
        headers: {
          Cookie: jar.header,
          Origin: BASE_URL,
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      });
    const jar = await impersonate();
    for (const path of ["stream", "%73tream"]) {
      const refused = await open(jar, `/api/notifications/${path}`);
      refused.webSocket?.accept();
      refused.webSocket?.close();
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        code: "NOT_WHILE_IMPERSONATING",
      });
    }

    const opened = await open(
      await signedIn(MEMBER),
      "/api/notifications/stream",
    );
    expect(opened.status).toBe(101);
    opened.webSocket?.accept();
    opened.webSocket?.close();
  });

  it("cannot open the member's agent chat, which the member can", async () => {
    const own = await signedIn(MEMBER);
    const created = await call(own, "POST", "/api/agent/sessions", {
      title: "Mine",
    });
    expect(created.status).toBe(201);
    const { instanceName } = (await created.json()) as {
      instanceName: string;
    };
    const chat = `/agents/mail-agent/${instanceName}/get-messages`;

    const refused = await get(await impersonate(), chat);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: "NOT_WHILE_IMPERSONATING",
    });

    const opened = await get(own, chat);
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual([]);
  });
});
