// e2e/support/reset-db.ts
import { execFileSync, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Playwright always runs tests from the repo root, so process.cwd() is reliable.
const REPO_ROOT = process.cwd();

/**
 * Read the D1 database name from wrangler.jsonc by scanning for the
 * "database_name" key.  Avoids full JSONC parsing (which is complicated by
 * double-slash sequences inside string values such as URLs).
 * Falls back to "postyard-db" when the file is absent or unparseable.
 */
export function getDbName(): string {
  try {
    const raw = readFileSync(resolve(REPO_ROOT, "wrangler.jsonc"), "utf-8");
    // Match: "database_name": "some-value"
    const match = raw.match(/"database_name"\s*:\s*"([^"]+)"/);
    if (match?.[1]) return match[1];
  } catch {
    // ignore
  }
  return "postyard-db";
}

/**
 * Full reset: drop local D1 state, re-apply migrations, seed SQL.
 * Only safe to call BEFORE the dev server is running (else miniflare holds file locks).
 * Used by globalSetup.
 */
export function wipeAndSeed(): void {
  // Delete the entire local D1 state dir so migrations start from scratch.
  execSync(`rm -rf .wrangler/state/v3/d1`, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });

  const dbName = getDbName();

  execSync(`wrangler d1 migrations apply ${dbName} --local`, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });

  execSync(`wrangler d1 execute ${dbName} --local --file=seeds/e2e.sql`, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

/**
 * Soft reset: re-runs seeds/e2e.sql (which DELETEs then INSERTs) against the
 * live miniflare instance. Safe while the dev server is running.
 * Used by each spec file's beforeAll.
 */
export function truncateAndReseed(): void {
  const dbName = getDbName();
  execSync(`wrangler d1 execute ${dbName} --local --file=seeds/e2e.sql`, {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });
}

/**
 * Run one SQL statement against the live local D1, for a spec that needs a
 * seeded row in a state seeds/e2e.sql doesn't give it. The next
 * truncateAndReseed() puts the seed back. No shell is involved, so the
 * statement needs no quoting.
 */
export function execLocalSql(sql: string): void {
  execFileSync(
    "wrangler",
    ["d1", "execute", getDbName(), "--local", "--command", sql],
    { cwd: REPO_ROOT, stdio: "pipe" },
  );
}

/** More people than one page of the list, newest first: Row 001, Row 002, … */
export function seedManyPeople(count: number): void {
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  const at = "CAST(strftime('%s','now') AS INTEGER) + 1000 - i";
  execLocalSql(
    `INSERT INTO people (id, email, name, last_email_at, unread_count, total_count, created_at, updated_at) ${numbers} SELECT printf('p_row_%03d', i), printf('row%03d@customers.test', i), printf('Row %03d', i), ${at}, 0, 1, ${at}, ${at} FROM n; ` +
      `INSERT INTO emails (id, person_id, recipient, subject, body_text, message_id, is_read, received_at, created_at) ${numbers} SELECT printf('e_row_%03d', i), printf('p_row_%03d', i), 'support@e2e.test', printf('Subject %03d', i), 'hello', printf('mid_row_%03d', i), 1, ${at}, ${at} FROM n`,
  );
}

/**
 * Wipe only BetterAuth user/session/account tables while leaving inboxes,
 * people, and emails intact.  Safe to call while the dev server is running
 * (uses `wrangler d1 execute --local --command`).
 * Used by auth.spec.ts beforeAll to give the setup-wizard a clean slate.
 */
export function wipeUsers(): void {
  const dbName = getDbName();
  // Delete in dependency order: child tables first, then parent tables.
  // `sessions`, `accounts`, `passkeys`, `verifications` all cascade from
  // `users` via ON DELETE CASCADE, but we DELETE them explicitly to be safe
  // and to avoid any FK constraint issues in SQLite's strict mode.
  const sql = [
    "DELETE FROM oauth_access_tokens",
    "DELETE FROM oauth_refresh_tokens",
    "DELETE FROM oauth_consents",
    "DELETE FROM oauth_clients",
    "DELETE FROM passkeys",
    "DELETE FROM verifications",
    "DELETE FROM accounts",
    "DELETE FROM sessions",
    "DELETE FROM users",
    // Also clear any outstanding invitations so no stale tokens linger.
    "DELETE FROM invitations",
  ].join("; ");

  execSync(
    `wrangler d1 execute ${dbName} --local --command="${sql.replace(/"/g, '\\"')}"`,
    { cwd: REPO_ROOT, stdio: "pipe" },
  );
}

/** One query against the live local D1, as rows. */
export function queryLocalSql<T = Record<string, unknown>>(sql: string): T[] {
  const out = execFileSync(
    "wrangler",
    ["d1", "execute", getDbName(), "--local", "--json", "--command", sql],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );
  return (JSON.parse(out) as { results: T[] }[])[0]?.results ?? [];
}
