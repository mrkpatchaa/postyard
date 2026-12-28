import { env, exports } from "cloudflare:workers";
import {
  applyD1Migrations,
  introspectWorkflow,
  type D1Migration,
} from "cloudflare:test";
import { createDb } from "../db/client";
import { users } from "../db/auth.schema";
import { sessions } from "../db/auth.schema";
import { people } from "../db/people.schema";
import { emails } from "../db/emails.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { attachments } from "../db/attachments.schema";
import { emailTemplates } from "../db/email-templates.schema";
import { sequences } from "../db/sequences.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { apiKeys } from "../db/api-keys.schema";
import { invitations } from "../db/invitations.schema";
import {
  passkeys,
  oauthClients,
  oauthConsents,
  oauthAccessTokens,
  oauthRefreshTokens,
} from "../db/auth.schema";
import { hashKey } from "../lib/crypto";
import { createQueryBudget } from "../lib/query-budget";

export function getDb() {
  return createDb(env);
}

/**
 * Build the D1 schema by applying the real `migrations/*.sql` files, in
 * order, the same SQL production runs (`vitest.config.test.ts` reads them
 * into the `TEST_MIGRATIONS` binding). Applied names are recorded in
 * `d1_migrations`, as wrangler does, so a second call in the same storage
 * only applies what is missing.
 */
export async function applyMigrations() {
  const { TEST_MIGRATIONS } = env as unknown as {
    TEST_MIGRATIONS: D1Migration[];
  };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
}

/**
 * Run `fn` while `table` is missing, so a query on it fails the way a real
 * database fault would, then put the table back with its rows, indexes and
 * the foreign keys that point at it. Renamed aside rather than dropped, since
 * the schema comes from the migrations and cannot be re-created on its own.
 */
export async function withoutTable<T>(
  table: string,
  fn: () => Promise<T>,
): Promise<T> {
  await env.DB.exec(`ALTER TABLE "${table}" RENAME TO "${table}_off"`);
  try {
    return await fn();
  } finally {
    await env.DB.exec(`ALTER TABLE "${table}_off" RENAME TO "${table}"`);
  }
}

/** Insert a test user with an API key for auth. Returns userId and apiKey. */
export async function createTestUser(
  opts: { id?: string; role?: string; name?: string; email?: string } = {},
) {
  const db = getDb();
  const userId = opts.id ?? "test-user-1";
  const now = Date.now();

  await db.insert(users).values({
    id: userId,
    name: opts.name ?? "Test User",
    email: opts.email ?? "test@example.com",
    emailVerified: false,
    createdAt: new Date(now),
    updatedAt: new Date(now),
    role: opts.role ?? "admin",
  });

  // Create API key for auth in tests (BetterAuth sessions require token hashing we can't easily replicate)
  const rawKey = `sk_${userId
    .replace(/[^a-f0-9]/g, "0")
    .padEnd(32, "0")
    .slice(0, 32)}`;
  const keyHash = await hashKey(rawKey);

  await db.insert(apiKeys).values({
    id: `api-key-${userId}`,
    userId,
    keyHash,
    keyPrefix: rawKey.slice(0, 8) + "...",
    createdAt: Math.floor(now / 1000),
  });

  return { userId, apiKey: rawKey };
}

/** Create a test person. */
export async function createTestPerson(
  opts: {
    id?: string;
    email?: string;
    name?: string;
    unreadCount?: number;
    totalCount?: number;
  } = {},
) {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const person = {
    id: opts.id ?? "sender-1",
    email: opts.email ?? "alice@example.com",
    name: opts.name ?? "Alice",
    lastEmailAt: now,
    unreadCount: opts.unreadCount ?? 1,
    totalCount: opts.totalCount ?? 1,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(people).values(person);
  return person;
}

/** Create a test received email. */
export async function createTestEmail(
  opts: {
    id?: string;
    personId?: string;
    recipient?: string;
    subject?: string;
    bodyText?: string;
    messageId?: string;
    isRead?: number;
    rawHeaders?: string;
    inReplyTo?: string | null;
    referencesHeader?: string | null;
    conversationId?: string | null;
    cc?: string | null;
    replyTo?: string | null;
    injectionVerdict?: "safe" | "flagged" | null;
  } = {},
) {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const email = {
    id: opts.id ?? "email-1",
    personId: opts.personId ?? "sender-1",
    recipient: opts.recipient ?? "inbox@postyard.test",
    subject: opts.subject ?? "Test Subject",
    bodyHtml: "<p>Hello</p>",
    bodyText: opts.bodyText ?? "Hello",
    rawHeaders: opts.rawHeaders ?? "{}",
    messageId: opts.messageId ?? "msg-1@example.com",
    inReplyTo: opts.inReplyTo ?? null,
    referencesHeader: opts.referencesHeader ?? null,
    isRead: opts.isRead ?? 0,
    conversationId: opts.conversationId ?? null,
    cc: opts.cc ?? null,
    replyTo: opts.replyTo ?? null,
    injectionVerdict: opts.injectionVerdict ?? null,
    receivedAt: now,
    createdAt: now,
  };
  await db.insert(emails).values(email);
  return email;
}

/** Create a test sent email. */
export async function createTestSentEmail(
  opts: {
    id?: string;
    personId?: string | null;
    fromAddress?: string;
    toAddress?: string;
    subject?: string;
    bodyHtml?: string | null;
    bodyText?: string | null;
    inReplyTo?: string | null;
    messageId?: string | null;
    status?: string;
    cc?: string | null;
    conversationId?: string | null;
    campaignId?: string | null;
    sentAt?: number;
  } = {},
) {
  const db = getDb();
  const now = opts.sentAt ?? Math.floor(Date.now() / 1000);
  const email = {
    id: opts.id ?? "sent-email-1",
    personId: opts.personId ?? null,
    fromAddress: opts.fromAddress ?? "inbox@postyard.test",
    toAddress: opts.toAddress ?? "alice@example.com",
    subject: opts.subject ?? "Test Subject",
    bodyHtml: opts.bodyHtml ?? "<p>Hello</p>",
    bodyText: opts.bodyText ?? "Hello",
    inReplyTo: opts.inReplyTo ?? null,
    messageId: opts.messageId ?? null,
    status: opts.status ?? "sent",
    cc: opts.cc ?? null,
    conversationId: opts.conversationId ?? null,
    campaignId: opts.campaignId ?? null,
    sentAt: now,
    createdAt: now,
  };
  await db.insert(sentEmails).values(email);
  return email;
}

/** Create a test attachment for an inbound or sent message. */
export async function createTestAttachment(
  opts: {
    id?: string;
    emailId?: string;
    kind?: "inbound" | "sent";
    filename?: string;
    contentType?: string;
    size?: number;
    r2Key?: string;
    contentId?: string | null;
    createdAt?: number;
  } = {},
) {
  const db = getDb();
  const createdAt = opts.createdAt ?? Math.floor(Date.now() / 1000);
  const attachment = {
    id: opts.id ?? "attachment-1",
    emailId: opts.emailId ?? "email-1",
    kind: opts.kind ?? "inbound",
    filename: opts.filename ?? "file.txt",
    contentType: opts.contentType ?? "text/plain",
    size: opts.size ?? 1,
    r2Key: opts.r2Key ?? "attachments/file.txt",
    contentId: opts.contentId ?? null,
    createdAt,
  };
  await db.insert(attachments).values(attachment);
  return attachment;
}

/** Create a test email template. */
export async function createTestTemplate(
  opts: {
    id?: string;
    slug?: string;
    name?: string;
    subject?: string;
    bodyHtml?: string;
    /** Its inbox; omit for a global template. */
    fromAddress?: string | null;
  } = {},
) {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const template = {
    id: opts.id ?? `tmpl-${opts.slug ?? "welcome"}`,
    slug: opts.slug ?? "welcome",
    name: opts.name ?? "Welcome",
    subject: opts.subject ?? "Hello {{name}}",
    bodyHtml: opts.bodyHtml ?? "<p>Hi {{name}}, welcome!</p>",
    fromAddress: opts.fromAddress ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(emailTemplates).values(template);
  return template;
}

/** Make an authenticated API request. */
export async function authFetch(
  path: string,
  opts: RequestInit & { apiKey?: string } = {},
) {
  const { apiKey, ...init } = opts;

  const headers = new Headers(init.headers);

  if (apiKey) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }

  if (typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return exports.default.fetch(`http://localhost${path}`, {
    ...init,
    headers,
  });
}

/**
 * Build a multipart/form-data body for POST /api/send.
 * The JSON payload goes in the `payload` field; files go in `files` fields.
 */
export function buildSendForm(
  payload: Record<string, unknown>,
  files: Array<{ name: string; type?: string; bytes: Uint8Array }> = [],
): FormData {
  const fd = new FormData();
  fd.append("payload", JSON.stringify(payload));
  for (const f of files) {
    fd.append(
      "files",
      new File([f.bytes], f.name, {
        type: f.type ?? "application/octet-stream",
      }),
    );
  }
  return fd;
}

/**
 * Delete every row of every table the migrations created, between tests.
 * The list comes from `sqlite_master`, so a table a new migration adds is
 * cleaned without touching this function. Left alone: `d1_migrations` (what
 * was applied), `oauth_resources` and `jwkss` (better-auth seeds the MCP
 * audience and creates the signing key once per isolate, in
 * `worker/src/auth/index.ts`, and keeps using them, so deleting the rows
 * breaks every later OAuth test in the file), SQLite's and D1's own tables,
 * and FTS5 tables, whose rows the `emails` triggers delete.
 * Foreign keys are checked at the end of the batch, so the order of the
 * deletes does not matter.
 */
export async function cleanDb() {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table'
       AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
       AND name NOT IN ('d1_migrations', 'oauth_resources', 'jwkss')`,
    )
    .all<{ name: string; sql: string | null }>();
  const virtual = results
    .filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? ""))
    .map((t) => t.name);
  const tables = results
    .map((t) => t.name)
    .filter(
      (name) => !virtual.some((v) => name === v || name.startsWith(`${v}_`)),
    );
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = ON"),
    ...tables.map((name) => db.prepare(`DELETE FROM "${name}"`)),
  ]);
}

/**
 * Runs `fn` with the import Workflow intercepted: every job it starts stops
 * at its first chunk instead of calling Gmail, and is awaited and disposed
 * before this returns, so no job outlives the test that started it.
 */
export async function withImportJobs<T>(fn: () => Promise<T>): Promise<T> {
  const introspector = await introspectWorkflow(env.GMAIL_BACKFILL);
  try {
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.mockStepResult(
        { name: "chunk 0" },
        { status: "stopped", handled: 0, reason: "complete" },
      );
    });
    const result = await fn();
    for (const instance of await introspector.get()) {
      await instance.waitForStatus("complete");
    }
    return result;
  } finally {
    await introspector.dispose();
  }
}

/** Runs `fn` as one step of a run that has `total` D1 queries (docs/architecture.md). */
export async function withQueryBudget<T>(
  total: number,
  fn: (env: CloudflareBindings) => Promise<T>,
): Promise<{ result: T; used: number }> {
  const budget = createQueryBudget(env as unknown as CloudflareBindings, total);
  const result = await budget.runStep("test", { max: total, min: 0 }, () =>
    fn(budget.env),
  );
  return { result: result as T, used: budget.used() };
}

/**
 * Give a list `count` subscribed members, in two statements: row by row,
 * filling a list to its limit would take minutes.
 */
export async function fillList(listId: string, count: number) {
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)`;
  await env.DB.batch([
    env.DB.prepare(
      `${numbers} INSERT INTO contacts (id, email, created_at, updated_at)
       SELECT 'fill-c-' || i, 'fill' || i || '@example.com', 1, 1 FROM n`,
    ).bind(count),
    env.DB.prepare(
      `${numbers} INSERT INTO list_members
         (id, list_id, contact_id, email, status, source, consent_source, created_at)
       SELECT 'fill-m-' || i, ?2, 'fill-c-' || i, 'fill' || i || '@example.com',
         'subscribed', 'api', 'api', 1 FROM n`,
    ).bind(count, listId),
  ]);
}

/**
 * Runs `fn` while another write lands right before the `nth` statement that
 * matches `pattern`: after everything the code read for it, and before it runs.
 * Fails when no such statement ran.
 */
export async function withWriteBefore<T>(
  pattern: RegExp,
  other: () => Promise<unknown>,
  fn: () => Promise<T>,
  nth = 1,
): Promise<T> {
  const real = env.DB;
  const originals = new WeakMap<object, D1PreparedStatement>();
  const matching = new WeakSet<object>();
  let seen = 0;
  const before = async (statement: object) => {
    if (!matching.has(statement)) return;
    seen += 1;
    if (seen === nth) await other();
  };
  const wrap = (statement: D1PreparedStatement, matches: boolean) => {
    const proxy: D1PreparedStatement = new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(target.bind(...args), matches);
        }
        return async (...args: unknown[]) => {
          await before(proxy);
          return value.apply(target, args);
        };
      },
    });
    originals.set(proxy, statement);
    if (matches) matching.add(proxy);
    return proxy;
  };
  const target = env as { DB: D1Database };
  target.DB = new Proxy(real, {
    get(db, prop) {
      const value = Reflect.get(db, prop, db);
      if (prop === "prepare") {
        return (query: string) => wrap(db.prepare(query), pattern.test(query));
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          for (const statement of statements) await before(statement);
          return db.batch(statements.map((s) => originals.get(s) ?? s));
        };
      }
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  try {
    const result = await fn();
    if (seen < nth) throw new Error(`No statement matched ${pattern}`);
    return result;
  } finally {
    target.DB = real;
  }
}
