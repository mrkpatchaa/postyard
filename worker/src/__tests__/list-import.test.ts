import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:workers";
import { applyMigrations, cleanDb, fillList, getDb } from "./helpers";
import { asyncJobs } from "../db/async-jobs.schema";
import { contacts } from "../db/contacts.schema";
import { listMembers } from "../db/list-members.schema";
import { lists } from "../db/lists.schema";
import { people } from "../db/people.schema";
import { parseCsv, readCsvHeader } from "../lib/parse-csv";
import {
  IMPORT_PAGE_SIZE,
  purgeFinishedImports,
  runListImportPage,
  sourceKey,
  stageCsv,
  stagedKey,
} from "../lib/list-import";
import {
  activeMemberCount,
  addListMember,
  MAX_LIST_MEMBERS,
} from "../lib/list-members";

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDb();
  // R2 is shared across tests in this worker; clear the import prefix.
  const listed = await env.R2.list({ prefix: "imports/" });
  for (const o of listed.objects) await env.R2.delete(o.key);
});

const LIST_ID = "list-1";

async function seedList() {
  const ts = Math.floor(Date.now() / 1000);
  await getDb().insert(lists).values({
    id: LIST_ID,
    name: "Weekly",
    description: null,
    fromAddress: "news@example.com",
    archivedAt: null,
    createdAt: ts,
    updatedAt: ts,
  });
}

async function startJob(csv: string, jobId = "job-1") {
  const ts = Math.floor(Date.now() / 1000);
  await env.R2.put(sourceKey(jobId), csv);
  await getDb()
    .insert(asyncJobs)
    .values({
      id: jobId,
      jobType: "list_import",
      refId: LIST_ID,
      status: "running",
      cursor: null,
      storageKey: sourceKey(jobId),
      totalRows: null,
      processedRows: 0,
      importedCount: 0,
      skippedCount: 0,
      errorSummary: null,
      createdAt: ts,
      updatedAt: ts,
    });
  return jobId;
}

async function job(jobId = "job-1") {
  const rows = await getDb()
    .select()
    .from(asyncJobs)
    .where(eq(asyncJobs.id, jobId));
  return rows[0];
}

/** Drive the coordinator to completion the way the queue would. */
async function runToCompletion(jobId = "job-1", maxPages = 200) {
  for (let i = 0; i < maxPages; i++) {
    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      jobId,
    );
    const j = await job(jobId);
    if (j.status !== "running") return j;
  }
  throw new Error("import did not finish within the page budget");
}

/** A database where `other` runs right before each write starting `write`. */
function dbWithRace(write: string, other: () => unknown) {
  const slow = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => slow(statement.bind(...values)),
      run: async () => {
        await other();
        return statement.run();
      },
    }) as unknown as D1PreparedStatement;
  return drizzle({
    prepare: (query: string) => {
      const statement = env.DB.prepare(query);
      return query.trimStart().startsWith(write) ? slow(statement) : statement;
    },
  } as unknown as D1Database);
}

describe("parseCsv", () => {
  it("parses a simple file", () => {
    expect(parseCsv("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("handles CRLF and a trailing newline", () => {
    expect(parseCsv("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("strips a UTF-8 BOM so the first header still matches", () => {
    const rows = parseCsv("﻿email,name\na@b.com,A");
    expect(rows[0][0]).toBe("email");
    expect(readCsvHeader(rows[0])).toEqual({ email: 0, name: 1 });
  });

  /** The case that makes byte-offset resumption unsafe. */
  it("keeps a newline inside a quoted field", () => {
    expect(parseCsv('a,b\n"line1\nline2",x')).toEqual([
      ["a", "b"],
      ["line1\nline2", "x"],
    ]);
  });

  it("unescapes doubled quotes", () => {
    expect(parseCsv('a\n"say ""hi"""')).toEqual([["a"], ['say "hi"']]);
  });

  it("keeps a comma inside a quoted field", () => {
    expect(parseCsv('a,b\n"x,y",z')).toEqual([
      ["a", "b"],
      ["x,y", "z"],
    ]);
  });

  it("preserves empty trailing cells", () => {
    expect(parseCsv("a,b,c\n1,,3")).toEqual([
      ["a", "b", "c"],
      ["1", "", "3"],
    ]);
  });
});

describe("readCsvHeader", () => {
  it("matches case-insensitively and trims", () => {
    expect(readCsvHeader([" Email ", "NAME"])).toEqual({ email: 0, name: 1 });
  });

  it("returns null without an email column", () => {
    expect(readCsvHeader(["first", "last"])).toBeNull();
  });

  it("allows a missing name column", () => {
    expect(readCsvHeader(["email"])).toEqual({ email: 0, name: null });
  });
});

describe("stageCsv", () => {
  it("normalizes addresses and keeps names", () => {
    const { rows } = stageCsv("email,name\n A@B.com ,Alice\n");
    expect(rows).toEqual([{ row: 2, email: "a@b.com", name: "Alice" }]);
  });

  it("skips invalid addresses with a row number an operator can find", () => {
    const { rows, skipped } = stageCsv("email\na@b.com\nnope\n");
    expect(rows).toHaveLength(1);
    // Row 3 = the third line of the file, counting the header.
    expect(skipped).toEqual([{ row: 3, reason: "invalid_email" }]);
  });

  it("keeps the first occurrence of a duplicate and reports the rest", () => {
    const { rows, skipped } = stageCsv(
      "email,name\na@b.com,First\na@b.com,Second\n",
    );
    expect(rows).toEqual([{ row: 2, email: "a@b.com", name: "First" }]);
    expect(skipped).toEqual([{ row: 3, reason: "duplicate_in_file" }]);
  });

  it("ignores blank trailing lines rather than reporting them as errors", () => {
    const { rows, skipped } = stageCsv("email\na@b.com\n\n");
    expect(rows).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  it("throws when there is no email column", () => {
    expect(() => stageCsv("first,last\nA,B")).toThrow(/email/);
  });
});

describe("runListImportPage", () => {
  it("imports a small file and completes", async () => {
    await seedList();
    await startJob("email,name\na@example.com,A\nb@example.com,B\n");

    const finished = await runToCompletion();
    expect(finished.status).toBe("completed");
    expect(finished.importedCount).toBe(2);
    expect(finished.totalRows).toBe(2);

    const members = await getDb().select().from(listMembers);
    expect(members).toHaveLength(2);
    expect(members[0].source).toBe("import");
    expect(members[0].consentSource).toBe("import");
    expect(members[0].status).toBe("subscribed");
    expect(members[0].importJobId).toBe("job-1");

    // Import must not manufacture correspondents.
    expect(await getDb().select().from(people)).toHaveLength(0);
  });

  it("pages through a file larger than one page", async () => {
    await seedList();
    const n = IMPORT_PAGE_SIZE * 2 + 25;
    const lines = ["email"];
    for (let i = 0; i < n; i++) lines.push(`u${i}@example.com`);
    await startJob(lines.join("\n"));

    // One page is not enough...
    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );
    const afterFirst = await job();
    expect(afterFirst.status).toBe("running");
    expect(afterFirst.processedRows).toBe(IMPORT_PAGE_SIZE);

    const finished = await runToCompletion();
    expect(finished.status).toBe("completed");
    expect(finished.importedCount).toBe(n);
    expect(await getDb().select().from(listMembers)).toHaveLength(n);
  });

  /**
   * The reason rows are staged up front. If resumption used a raw byte offset,
   * a page boundary landing inside this quoted field would split it and corrupt
   * every later row.
   */
  it("keeps a multiline quoted field intact across a page boundary", async () => {
    await seedList();
    const lines = ["email,name"];
    for (let i = 0; i < IMPORT_PAGE_SIZE - 1; i++) {
      lines.push(`u${i}@example.com,U${i}`);
    }
    // Lands exactly on the boundary between page 1 and page 2.
    lines.push('boundary@example.com,"Multi\nLine Name"');
    for (let i = 0; i < 10; i++) lines.push(`v${i}@example.com,V${i}`);
    await startJob(lines.join("\n"));

    const finished = await runToCompletion();
    expect(finished.status).toBe("completed");
    expect(finished.importedCount).toBe(IMPORT_PAGE_SIZE + 10);

    const boundary = await getDb()
      .select()
      .from(contacts)
      .where(eq(contacts.email, "boundary@example.com"));
    expect(boundary).toHaveLength(1);
    // The control character is stripped at ingestion, but both words survive.
    expect(boundary[0].name).toBe("Multi Line Name");
  });

  it("stops after a cancel and keeps what it already imported", async () => {
    await seedList();
    const lines = ["email"];
    for (let i = 0; i < IMPORT_PAGE_SIZE * 3; i++) {
      lines.push(`u${i}@example.com`);
    }
    await startJob(lines.join("\n"));

    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );
    await getDb()
      .update(asyncJobs)
      .set({ status: "cancelled" })
      .where(eq(asyncJobs.id, "job-1"));

    // A further invocation is a no-op rather than an error.
    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );

    const j = await job();
    expect(j.status).toBe("cancelled");
    // Rows already written stay: they may already have been mailed.
    expect(await getDb().select().from(listMembers)).toHaveLength(
      IMPORT_PAGE_SIZE,
    );
  });

  it("does not resurrect an unsubscribed member", async () => {
    await seedList();
    const ts = Math.floor(Date.now() / 1000);
    await getDb().insert(contacts).values({
      id: "c-1",
      email: "gone@example.com",
      name: null,
      personId: null,
      createdAt: ts,
      updatedAt: ts,
    });
    await getDb().insert(listMembers).values({
      id: "m-1",
      listId: LIST_ID,
      contactId: "c-1",
      email: "gone@example.com",
      status: "unsubscribed",
      source: "api",
      consentSource: "api",
      consentAt: ts,
      importJobId: null,
      subscribedAt: ts,
      unsubscribedAt: ts,
      unsubscribeReason: null,
      createdAt: ts,
    });

    await startJob("email\ngone@example.com\n");
    const finished = await runToCompletion();

    expect(finished.status).toBe("completed");
    expect(finished.importedCount).toBe(0);
    const members = await getDb().select().from(listMembers);
    expect(members).toHaveLength(1);
    // An import is not consent to re-subscribe someone who opted out.
    expect(members[0].status).toBe("unsubscribed");
  });

  it("fills the list to its limit and counts every row it left out", async () => {
    await seedList();
    await fillList(LIST_ID, MAX_LIST_MEMBERS - 2);
    const lines = ["email", "fill1@example.com"];
    for (let i = 0; i < 60; i++) lines.push(`new${i}@example.com`);
    await startJob(lines.join("\n"));

    const finished = await runToCompletion();

    expect(finished.status).toBe("completed");
    expect(await activeMemberCount(getDb(), LIST_ID)).toBe(MAX_LIST_MEMBERS);
    expect(finished.importedCount).toBe(2);
    expect(finished.skippedCount).toBe(58);
    expect(JSON.parse(finished.params!).listFullCount).toBe(58);
    const errors = JSON.parse(finished.errorSummary!);
    expect(errors).toHaveLength(50);
    // The first new addresses of the file got the places.
    expect(errors[0]).toEqual({ row: 5, reason: "list_full" });
  });

  it("gives the same numbers when a page is run twice", async () => {
    await seedList();
    await fillList(LIST_ID, MAX_LIST_MEMBERS - 2);
    await startJob(
      "email\nnope\nfill1@example.com\na@example.com\nb@example.com\nc@example.com\n",
    );
    const numbers = (j: Awaited<ReturnType<typeof job>>) => ({
      status: j.status,
      cursor: j.cursor,
      importedCount: j.importedCount,
      skippedCount: j.skippedCount,
      params: j.params,
      errorSummary: j.errorSummary,
    });
    const first = numbers(await runToCompletion());
    expect(first).toMatchObject({ importedCount: 2, skippedCount: 2 });

    // As if the first run had died before it wrote the job, and the queue then
    // delivered the message twice.
    await getDb()
      .update(asyncJobs)
      .set({
        status: "running",
        cursor: "0",
        importedCount: 0,
        skippedCount: 1,
        params: null,
        errorSummary: JSON.stringify([{ row: 2, reason: "invalid_email" }]),
      })
      .where(eq(asyncJobs.id, "job-1"));
    const run = () =>
      runListImportPage(getDb(), env as unknown as CloudflareBindings, "job-1");
    await Promise.all([run(), run()]);

    expect(numbers(await job())).toEqual(first);
    expect(await activeMemberCount(getDb(), LIST_ID)).toBe(MAX_LIST_MEMBERS);
  });

  it("adds up the totals of several pages when a slow delivery comes late", async () => {
    await seedList();
    // 150 places, with a former member who must keep that status.
    await fillList(LIST_ID, MAX_LIST_MEMBERS - 149);
    await getDb()
      .update(listMembers)
      .set({ status: "unsubscribed" })
      .where(eq(listMembers.id, "fill-m-1"));
    const lines = ["email", "nope", "fill1@example.com", "fill2@example.com"];
    for (let i = 0; i < 250; i++) lines.push(`new${i}@example.com`);
    lines.push("new0@example.com");
    await startJob(lines.join("\n"));

    // The slow delivery stages the file after another one did the first page,
    // and writes its page after another one finished the job.
    const others = [
      () =>
        runListImportPage(
          getDb(),
          env as unknown as CloudflareBindings,
          "job-1",
        ),
      () => runToCompletion(),
    ];
    const slowDb = dbWithRace('update "async_jobs"', () => others.shift()?.());
    await runListImportPage(
      slowDb,
      env as unknown as CloudflareBindings,
      "job-1",
    );

    expect(others).toHaveLength(0);
    const finished = await job();
    expect(finished).toMatchObject({
      status: "completed",
      totalRows: 254,
      processedRows: 252,
      importedCount: 150,
      // 100 without a place, one invalid address and one duplicate.
      skippedCount: 102,
    });
    expect(JSON.parse(finished.params!).listFullCount).toBe(100);
    expect(await activeMemberCount(getDb(), LIST_ID)).toBe(MAX_LIST_MEMBERS);
  });

  it("holds the limit when the last place goes just before the write", async () => {
    await seedList();
    await fillList(LIST_ID, MAX_LIST_MEMBERS);
    const setStatus = (id: string, status: "subscribed" | "unsubscribed") =>
      getDb().update(listMembers).set({ status }).where(eq(listMembers.id, id));
    await setStatus("fill-m-1", "unsubscribed");
    await setStatus("fill-m-2", "unsubscribed");

    // Two places when the import counts, one when it inserts.
    await startJob("email\na@example.com\nb@example.com\n");
    await runListImportPage(
      dbWithRace("INSERT INTO list_members", () =>
        setStatus("fill-m-2", "subscribed"),
      ),
      env as unknown as CloudflareBindings,
      "job-1",
    );
    expect(await job()).toMatchObject({ importedCount: 1, skippedCount: 1 });
    expect(await activeMemberCount(getDb(), LIST_ID)).toBe(MAX_LIST_MEMBERS);

    // One place when a former member asks, none when the row is updated.
    await setStatus("fill-m-2", "unsubscribed");
    const result = await addListMember(
      dbWithRace('update "list_members"', () =>
        setStatus("fill-m-2", "subscribed"),
      ),
      {
        listId: LIST_ID,
        listName: "Weekly",
        email: "fill1@example.com",
        name: null,
        resubscribe: true,
      },
    );
    expect(result.error).toBe("full");
    expect(await activeMemberCount(getDb(), LIST_ID)).toBe(MAX_LIST_MEMBERS);
  });

  it("records skip reasons on the job, capped but counted in full", async () => {
    await seedList();
    const lines = ["email"];
    for (let i = 0; i < 60; i++) lines.push("not-an-email");
    lines.push("ok@example.com");
    await startJob(lines.join("\n"));

    const finished = await runToCompletion();
    expect(finished.importedCount).toBe(1);
    expect(finished.skippedCount).toBe(60);
    // The list is capped so the row does not grow without bound...
    const errors = JSON.parse(finished.errorSummary!);
    expect(errors).toHaveLength(50);
    // ...but the count is exact.
    expect(errors[0]).toEqual({ row: 2, reason: "invalid_email" });
  });

  it("fails the job when the uploaded object is gone", async () => {
    await seedList();
    await startJob("email\na@example.com\n");
    await env.R2.delete(sourceKey("job-1"));

    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );
    const j = await job();
    expect(j.status).toBe("failed");
    expect(j.errorSummary).toContain("uploaded_file_missing");
  });

  it("fails the job when the CSV has no email column", async () => {
    await seedList();
    await startJob("first,last\nA,B\n");
    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );
    expect((await job()).status).toBe("failed");
  });

  it("throws for an unknown job so the queue retries it", async () => {
    await expect(
      runListImportPage(
        getDb(),
        env as unknown as CloudflareBindings,
        "no-such-job",
      ),
    ).rejects.toThrow(/not found/);
  });
});

describe("purgeFinishedImports", () => {
  it("deletes the R2 objects of jobs finished past the retention window", async () => {
    await seedList();
    await startJob("email\na@example.com\n");
    await runToCompletion();

    const now = Math.floor(Date.now() / 1000);
    // Age the job past the window.
    await getDb()
      .update(asyncJobs)
      .set({ updatedAt: now - 25 * 3600 })
      .where(eq(asyncJobs.id, "job-1"));

    await purgeFinishedImports(
      getDb(),
      env as unknown as CloudflareBindings,
      now,
    );

    expect(await env.R2.get(sourceKey("job-1"))).toBeNull();
    expect(await env.R2.get(stagedKey("job-1"))).toBeNull();
    // The key is nulled so later ticks do not re-sweep the same job.
    expect((await job()).storageKey).toBeNull();
  });

  it("leaves a recently finished job alone", async () => {
    await seedList();
    await startJob("email\na@example.com\n");
    await runToCompletion();

    await purgeFinishedImports(
      getDb(),
      env as unknown as CloudflareBindings,
      Math.floor(Date.now() / 1000),
    );
    expect(await env.R2.get(sourceKey("job-1"))).not.toBeNull();
  });

  it("never touches a running job's file", async () => {
    await seedList();
    const lines = ["email"];
    for (let i = 0; i < IMPORT_PAGE_SIZE * 2; i++) {
      lines.push(`u${i}@example.com`);
    }
    await startJob(lines.join("\n"));
    await runListImportPage(
      getDb(),
      env as unknown as CloudflareBindings,
      "job-1",
    );

    const now = Math.floor(Date.now() / 1000);
    await getDb()
      .update(asyncJobs)
      .set({ updatedAt: now - 25 * 3600 })
      .where(eq(asyncJobs.id, "job-1"));

    await purgeFinishedImports(
      getDb(),
      env as unknown as CloudflareBindings,
      now,
    );
    expect(await env.R2.get(stagedKey("job-1"))).not.toBeNull();
  });
});
