import { and, eq, isNull, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { asyncJobs } from "../db/async-jobs.schema";
import { findOrCreateContact } from "./contacts";
import {
  activeMemberCount,
  activeMemberCountSql,
  MAX_LIST_MEMBERS,
} from "./list-members";
import { parseCsv, readCsvHeader } from "./parse-csv";

export interface ListImportMessage {
  type: "list_import";
  jobId: string;
}

/** Upload cap. Bounds both the R2 object and the parse cost. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
/** Row cap, matching the per-list member cap. */
export const MAX_IMPORT_ROWS = 10_000;
/** Members written per coordinator invocation, bounding D1 work per page. */
export const IMPORT_PAGE_SIZE = 100;
/** Finished imports purged per hourly run, one D1 query each. */
const PURGE_LIMIT = 50;
/** Error entries kept on the job row; the count is always exact. */
export const MAX_ERROR_SUMMARY = 50;
/**
 * How long a finished job's R2 objects survive, so a failed or cancelled import
 * can still be inspected before the data goes away.
 */
export const IMPORT_RETENTION_SECONDS = 24 * 3600;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type StagedRow = { row: number; email: string; name: string | null };
export type SkippedRow = { row: number; reason: string };

export function sourceKey(jobId: string) {
  return `imports/${jobId}.csv`;
}
export function stagedKey(jobId: string) {
  return `imports/${jobId}.staged.json`;
}

/**
 * Parse the uploaded CSV once into normalized, de-duplicated rows.
 *
 * Validation and in-file de-duplication happen here rather than per page, so
 * each later page is a straight insert and "first occurrence wins" needs no
 * cross-page state.
 */
export function stageCsv(text: string): {
  rows: StagedRow[];
  skipped: SkippedRow[];
  totalRows: number;
} {
  const parsed = parseCsv(text);
  if (parsed.length === 0) {
    return { rows: [], skipped: [], totalRows: 0 };
  }

  const header = readCsvHeader(parsed[0]);
  if (!header) {
    throw new Error("CSV must have an `email` column");
  }

  const rows: StagedRow[] = [];
  const skipped: SkippedRow[] = [];
  const seen = new Set<string>();

  for (let i = 1; i < parsed.length; i++) {
    // 1-based and counting the header, so the number matches what a
    // spreadsheet shows the operator.
    const rowNumber = i + 1;
    const cells = parsed[i];

    // A trailing blank line is not an error worth reporting.
    if (cells.length === 1 && cells[0].trim() === "") continue;

    const email = (cells[header.email] ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 320) {
      skipped.push({ row: rowNumber, reason: "invalid_email" });
      continue;
    }
    if (seen.has(email)) {
      skipped.push({ row: rowNumber, reason: "duplicate_in_file" });
      continue;
    }
    seen.add(email);

    const rawName =
      header.name === null ? null : (cells[header.name] ?? "").trim();
    rows.push({
      row: rowNumber,
      email,
      name: rawName === "" ? null : rawName,
    });
  }

  return { rows, skipped, totalRows: parsed.length - 1 };
}

/**
 * Rows an import left out because the list was full, exact where the job's
 * error list is cut. Kept in the job's `params`; 0 for a job without it.
 */
export function listFullCountOf(job: { params: string | null }): number {
  if (!job.params) return 0;
  const { listFullCount } = JSON.parse(job.params) as {
    listFullCount?: number;
  };
  return listFullCount ?? 0;
}

/** The memberships the addresses of one page have in a list, by address. */
async function pageMemberships(
  db: DrizzleD1Database<any>,
  listId: string,
  page: StagedRow[],
): Promise<Map<string, { importJobId: string | null }>> {
  const rows = await db.all<{ email: string; importJobId: string | null }>(sql`
    SELECT c.email AS email, m.import_job_id AS importJobId
    FROM contacts c
    JOIN list_members m ON m.contact_id = c.id AND m.list_id = ${listId}
    WHERE c.email IN (
      SELECT value FROM json_each(${JSON.stringify(page.map((r) => r.email))})
    )
  `);
  return new Map(rows.map((r) => [r.email, r]));
}

async function finish(
  db: DrizzleD1Database<any>,
  jobId: string,
  status: "completed" | "failed",
  extra: Partial<typeof asyncJobs.$inferInsert> = {},
) {
  await db
    .update(asyncJobs)
    .set({ status, updatedAt: Math.floor(Date.now() / 1000), ...extra })
    .where(eq(asyncJobs.id, jobId));
}

/**
 * Process one page of an import job, then re-enqueue itself if more remain.
 *
 * The first invocation stages the R2 object; later ones page through the staged
 * rows by index. Cancellation is checked before every re-enqueue, so a
 * cancelled job stops after at most one more page.
 */
export async function runListImportPage(
  db: DrizzleD1Database<any>,
  env: CloudflareBindings,
  jobId: string,
): Promise<void> {
  const jobs = await db
    .select()
    .from(asyncJobs)
    .where(eq(asyncJobs.id, jobId))
    .limit(1);
  const job = jobs[0];
  if (!job) throw new Error(`Import job ${jobId} not found`);

  // Cancelled or already finished: stop without touching anything.
  if (job.status !== "running") return;

  const now = Math.floor(Date.now() / 1000);

  // --- First invocation: stage ---
  if (job.cursor === null) {
    const object = await env.R2.get(job.storageKey ?? sourceKey(jobId));
    if (!object) {
      await finish(db, jobId, "failed", {
        errorSummary: JSON.stringify([
          { row: 0, reason: "uploaded_file_missing" },
        ]),
      });
      return;
    }

    let staged;
    try {
      staged = stageCsv(await object.text());
    } catch (err) {
      await finish(db, jobId, "failed", {
        errorSummary: JSON.stringify([
          {
            row: 0,
            reason: err instanceof Error ? err.message : "parse_error",
          },
        ]),
      });
      return;
    }

    if (staged.rows.length > MAX_IMPORT_ROWS) {
      await finish(db, jobId, "failed", {
        errorSummary: JSON.stringify([
          { row: 0, reason: `more than ${MAX_IMPORT_ROWS} rows` },
        ]),
      });
      return;
    }

    await env.R2.put(stagedKey(jobId), JSON.stringify(staged.rows));
    await db
      .update(asyncJobs)
      .set({
        cursor: "0",
        totalRows: staged.totalRows,
        skippedCount: staged.skipped.length,
        errorSummary: JSON.stringify(
          staged.skipped.slice(0, MAX_ERROR_SUMMARY),
        ),
        updatedAt: now,
      })
      // A second delivery of the first message must not rewind the job.
      .where(and(eq(asyncJobs.id, jobId), isNull(asyncJobs.cursor)));
  }

  // --- Page through the staged rows ---
  const stagedObject = await env.R2.get(stagedKey(jobId));
  if (!stagedObject) {
    await finish(db, jobId, "failed", {
      errorSummary: JSON.stringify([{ row: 0, reason: "staged_file_missing" }]),
    });
    return;
  }
  const rows = JSON.parse(await stagedObject.text()) as StagedRow[];

  const fresh = await db
    .select()
    .from(asyncJobs)
    .where(eq(asyncJobs.id, jobId))
    .limit(1);
  const current = fresh[0];
  if (!current || current.cursor === null) return;
  const cursor = Number.parseInt(current.cursor, 10);
  const page = rows.slice(cursor, cursor + IMPORT_PAGE_SIZE);

  // Upsert semantics: an existing membership keeps its status — an import
  // must not silently resurrect someone who unsubscribed. The contact's name
  // is filled in by findOrCreateContact when it was previously unknown.
  const before = await pageMemberships(db, job.refId, page);
  const newRows: StagedRow[] = [];
  for (const staged of page) {
    if (before.has(staged.email)) {
      await findOrCreateContact(db, staged.email, staged.name, now);
    } else {
      newRows.push(staged);
    }
  }

  // Contacts only for the rows that have a place: a refused address leaves
  // nothing behind.
  const free = Math.max(
    0,
    MAX_LIST_MEMBERS - (await activeMemberCount(db, job.refId)),
  );
  const candidates: Array<{ id: string; contactId: string; email: string }> =
    [];
  for (const staged of newRows.slice(0, free)) {
    const contact = await findOrCreateContact(
      db,
      staged.email,
      staged.name,
      now,
    );
    candidates.push({
      id: nanoid(),
      contactId: contact.id,
      email: contact.email,
    });
  }

  if (candidates.length > 0) {
    // One statement counts and inserts, so the limit holds against anything
    // else that adds members meanwhile. A replayed page inserts nothing twice.
    await db.run(sql`
      INSERT INTO list_members
        (id, list_id, contact_id, email, status, source, consent_source,
         consent_at, import_job_id, subscribed_at, created_at)
      SELECT value ->> 'id', ${job.refId}, value ->> 'contactId',
        value ->> 'email', 'subscribed', 'import', 'import',
        ${job.createdAt}, ${jobId}, ${now}, ${now}
      FROM json_each(${JSON.stringify(candidates)})
      WHERE NOT EXISTS (
        SELECT 1 FROM list_members m
        WHERE m.list_id = ${job.refId} AND m.contact_id = value ->> 'contactId'
      )
      ORDER BY key
      LIMIT max(0, ${MAX_LIST_MEMBERS} - ${activeMemberCountSql(job.refId)})
      ON CONFLICT DO NOTHING
    `);
  }

  // Counted from what is stored, not from what this run wrote, so that a page
  // delivered twice gives the same numbers.
  const after = await pageMemberships(db, job.refId, page);
  const imported = page.filter(
    (r) => after.get(r.email)?.importJobId === jobId,
  ).length;
  const refused: SkippedRow[] = page
    .filter((r) => !after.has(r.email))
    .map((r) => ({ row: r.row, reason: "list_full" }));

  const nextCursor = cursor + page.length;
  const done = nextCursor >= rows.length;
  const errors = JSON.parse(current.errorSummary ?? "[]") as SkippedRow[];
  const written = await db
    .update(asyncJobs)
    .set({
      cursor: String(nextCursor),
      processedRows: nextCursor,
      importedCount: current.importedCount + imported,
      skippedCount: current.skippedCount + refused.length,
      errorSummary: JSON.stringify(
        [...errors, ...refused].slice(0, MAX_ERROR_SUMMARY),
      ),
      params: JSON.stringify({
        listFullCount: listFullCountOf(current) + refused.length,
      }),
      updatedAt: Math.floor(Date.now() / 1000),
      ...(done ? { status: "completed" as const } : {}),
    })
    .where(and(eq(asyncJobs.id, jobId), eq(asyncJobs.cursor, current.cursor)));
  // Another delivery did this page, and it queued the next one.
  if (
    Number((written as { meta?: { changes?: number } }).meta?.changes ?? 0) ===
    0
  ) {
    return;
  }
  if (done) return;

  // Re-check cancellation immediately before re-enqueuing: this is the point
  // where a cancel actually takes effect.
  const check = await db
    .select({ status: asyncJobs.status })
    .from(asyncJobs)
    .where(eq(asyncJobs.id, jobId))
    .limit(1);
  if (check[0]?.status !== "running") return;

  const message: ListImportMessage = { type: "list_import", jobId };
  await env.EMAIL_QUEUE.send(message);
}

/**
 * Delete the R2 objects of jobs that finished more than the retention window
 * ago. Called from the hourly cron.
 */
export async function purgeFinishedImports(
  db: DrizzleD1Database<any>,
  env: CloudflareBindings,
  now: number,
): Promise<void> {
  const stale = await db
    .select({ id: asyncJobs.id, storageKey: asyncJobs.storageKey })
    .from(asyncJobs)
    .where(
      and(
        eq(asyncJobs.jobType, "list_import"),
        sql`${asyncJobs.status} != 'running'`,
        sql`${asyncJobs.updatedAt} < ${now - IMPORT_RETENTION_SECONDS}`,
        sql`${asyncJobs.storageKey} IS NOT NULL`,
      ),
    )
    .limit(PURGE_LIMIT);

  for (const job of stale) {
    await env.R2.delete(job.storageKey!);
    await env.R2.delete(stagedKey(job.id));
    // Null the key so the same job is not swept again on every later tick.
    await db
      .update(asyncJobs)
      .set({ storageKey: null, updatedAt: now })
      .where(eq(asyncJobs.id, job.id));
  }
}
