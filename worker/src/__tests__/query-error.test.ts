// What the Worker prints must not hold credentials: neither the values bound
// to a query that failed, nor the tokens in a request's address.
import { env } from "cloudflare:workers";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { invitations } from "../db/invitations.schema";
import { sessions } from "../db/auth.schema";
import { buildClickUrl, buildOpenPixelUrl } from "../lib/campaign-tracking";
import { signToken } from "../lib/unsubscribe-token";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
  withoutTable,
} from "./helpers";
import {
  type Credentials,
  Jar,
  createUserWithPassword,
  signIn,
} from "./mcp-helpers";

// workerd runs node:util (nodejs_compat); the worker build has no Node
// types, so it is imported by name.
const util = "node:util";
const { inspect } = (await import(/* @vite-ignore */ util)) as {
  inspect: (value: unknown, options: { depth: null }) => string;
};

const PERSON: Credentials = {
  name: "Owner",
  email: "owner@postyard.test",
  password: "correct-horse-battery",
};

// better-auth stores `<salt>:<key>`, both in hex. No statement or D1 message
// holds a run of hex this long, so either half alone is caught as well.
const SALT_OR_HASH = /[0-9a-f]{32,}/i;

// Vitest formats `error.stack` when it is read, from the message at that time.
// The deployed runtime has no such hook: its stack keeps the text the error was
// made with, and that is what `console.error(error)` prints. Without the hook
// these tests see the stack a deployed Worker prints.
const stackFormat = Error as unknown as { prepareStackTrace?: unknown };
const vitestStackTrace = stackFormat.prepareStackTrace;

let lines: string[];

/** Everything printed, with an error's message, stack, properties and cause. */
const logged = () => lines.join("\n");

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDb();
  stackFormat.prepareStackTrace = undefined;
  lines = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(
        args
          .map((arg) =>
            typeof arg === "string" ? arg : inspect(arg, { depth: null }),
          )
          .join(" "),
      );
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  stackFormat.prepareStackTrace = vitestStackTrace;
});

async function createInvite() {
  const { userId } = await createTestUser();
  const token = crypto.randomUUID();
  await getDb()
    .insert(invitations)
    .values({
      id: crypto.randomUUID(),
      token,
      role: "member",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdBy: userId,
      createdAt: new Date(),
    });
  return token;
}

async function signedIn() {
  await createUserWithPassword(PERSON, "admin");
  const jar = new Jar();
  await signIn(jar, PERSON);
  const [session] = await getDb()
    .select({ token: sessions.token })
    .from(sessions);
  // The cookie carries this very token, so a lookup binds it.
  expect(jar.header).toContain(session.token);
  lines = [];
  return { cookie: jar.header, token: session.token };
}

describe("a failed query in the log", () => {
  it("holds no password hash when the first admin cannot be stored", async () => {
    await withoutTable("accounts", async () => {
      const res = await authFetch("/api/setup", {
        method: "POST",
        body: JSON.stringify(PERSON),
      });
      expect(res.status).toBe(400);
    });

    expect(logged()).toContain('Failed query: insert into "accounts"');
    expect(logged()).not.toMatch(SALT_OR_HASH);
    expect(logged()).toMatch(/\[setup\].*Failed query.*no such table/);
  });

  it("holds no password hash when an invited person cannot be stored", async () => {
    const token = await createInvite();
    await withoutTable("accounts", async () => {
      const res = await authFetch("/api/invites/accept", {
        method: "POST",
        body: JSON.stringify({ ...PERSON, token }),
      });
      expect(res.status).toBe(400);
    });

    expect(logged()).toContain('Failed query: insert into "accounts"');
    expect(logged()).not.toMatch(SALT_OR_HASH);
    expect(logged()).toMatch(/\[invites\].*Failed query.*no such table/);
    // `accept` is a route, not a token.
    expect(logged()).toContain("--> POST /api/invites/accept ");
  });

  it("holds no password hash when a new password cannot be stored", async () => {
    const { cookie } = await signedIn();
    // Only the write fails: without the table, the read before it would.
    await env.DB.exec(
      "CREATE TRIGGER accounts_update_fails BEFORE UPDATE ON accounts BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
    );
    try {
      const res = await authFetch("/api/auth/change-password", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "http://localhost:8080" },
        body: JSON.stringify({
          currentPassword: PERSON.password,
          newPassword: "another-pass-123",
        }),
      });
      expect(res.status).toBe(500);
    } finally {
      await env.DB.exec("DROP TRIGGER accounts_update_fails");
    }

    expect(logged()).toContain('Failed query: update "accounts" set');
    expect(logged()).toContain("forced failure");
    expect(logged()).not.toMatch(SALT_OR_HASH);
  });

  it("holds no session token when the session cannot be read", async () => {
    const { cookie, token } = await signedIn();
    await withoutTable("sessions", async () => {
      const res = await authFetch("/api/people", {
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(500);
    });

    expect(logged()).toMatch(/Failed query: select .* from "sessions"/);
    expect(logged()).toContain("no such table");
    expect(logged()).not.toContain(token);
  });

  it("holds no invitation token when the invitation cannot be read", async () => {
    const token = await createInvite();
    await withoutTable("invitations", async () => {
      const res = await authFetch(`/api/invites/${token}`);
      expect(res.status).toBe(500);
    });

    expect(logged()).toMatch(/Failed query: select .* from "invitations"/);
    expect(logged()).toContain("no such table");
    expect(logged()).not.toContain(token);
  });
});

describe("the request line in the log", () => {
  it("holds no invitation token when an invitation is opened", async () => {
    const token = await createInvite();
    const res = await authFetch(`/api/invites/${token}`);
    expect(await res.json()).toMatchObject({ valid: true });

    expect(logged()).toContain("<-- GET /api/invites/");
    expect(logged()).not.toContain(token);
    expect(logged()).toMatch(/--> GET \/api\/invites\/:token .*200.* \d+m?s/);
  });

  it("holds no invitation token when the invitation page is opened", async () => {
    // The link an admin sends is this page. The Worker serves pages too.
    const token = await createInvite();
    await authFetch(`/invite/${token}`);

    expect(logged()).toContain("<-- GET /invite/");
    expect(logged()).not.toContain(token);
  });

  it("holds no token of a tracking or unsubscribe address", async () => {
    const bindings = env as unknown as CloudflareBindings;
    const recipient = { campaignId: "campaign-1", contactId: "contact-1" };
    const unsubscribe = await signToken(
      "person@example.com",
      bindings.UNSUBSCRIBE_SECRET,
    );
    for (const [address, route, printed] of [
      [await buildOpenPixelUrl(bindings, recipient), "/track/open/", ":token"],
      [
        await buildClickUrl(bindings, { ...recipient, linkId: "link-1" }),
        "/track/click/",
        ":token",
      ],
      [
        `${bindings.BASE_URL}/unsubscribe?token=${unsubscribe}`,
        "/unsubscribe",
        "?…",
      ],
    ]) {
      const { pathname, search } = new URL(address);
      const token = search.slice("?token=".length) || pathname.split("/")[3];
      expect(token.length).toBeGreaterThan(20);
      lines = [];
      await authFetch(pathname + search);

      expect(logged()).toContain(`<-- GET ${route}`);
      // Soft, so one address that leaks does not hide the next.
      expect.soft(logged()).not.toContain(token);
      expect.soft(logged()).toContain(`--> GET ${route}${printed} `);
    }
  });

  it.each([
    ["/api/%69nvites/", "/api/invites/:token"],
    ["/%69nvite/", "/invite/:token"],
    ["/INVITE%2F", "/invite/:token"],
    ["/tr%61ck/open/", "/track/open/:token"],
    ["/track/cl%69ck/", "/track/click/:token"],
    ["/track/cl%69ck/%ff", "(unreadable path)"],
  ])("holds no token of an address written as %s", async (start, printed) => {
    const token = crypto.randomUUID();
    await authFetch(`${start}${token}?again=${token}`);

    expect(logged()).not.toContain(token);
    expect(logged()).toContain(`<-- GET ${printed}`);
    expect(logged()).toContain(`--> GET ${printed} `);
  });
});
