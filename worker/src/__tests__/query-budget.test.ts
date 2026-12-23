import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { appSettings } from "../db/app-settings.schema";
import { attachments } from "../db/attachments.schema";
import { campaigns } from "../db/campaigns.schema";
import { lists } from "../db/lists.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequences } from "../db/sequences.schema";
import { LAST_CRON_AT_KEY } from "../lib/doctor/cron";
import {
  countingD1,
  createQueryBudget,
  queryBudgetLeft,
} from "../lib/query-budget";
import worker from "../index";
import { applyMigrations, cleanDb, createTestPerson, getDb } from "./helpers";
import { captureQueue } from "./webhook-fixtures";

const bindings = env as unknown as CloudflareBindings;

beforeAll(applyMigrations);
beforeEach(cleanDb);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the query budget", () => {
  it("counts a statement run on its own as one query", async () => {
    const budget = createQueryBudget(bindings, 10);
    const { DB } = budget.env;
    await DB.prepare("SELECT 1").all();
    expect(budget.used()).toBe(1);
    const row = await DB.prepare("SELECT ? AS n")
      .bind(7)
      .first<{ n: number }>();
    expect(row).toEqual({ n: 7 });
    expect(budget.used()).toBe(2);
  });

  it("counts a batch as one query, whatever its length", async () => {
    const budget = createQueryBudget(bindings, 10);
    const { DB } = budget.env;
    const results = await DB.batch<{ n: number }>([
      DB.prepare("SELECT 1 AS n"),
      DB.prepare("SELECT ? AS n").bind(2),
      DB.prepare("SELECT 3 AS n"),
    ]);
    expect(results.map((r) => r.results[0].n)).toEqual([1, 2, 3]);
    expect(budget.used()).toBe(1);
  });

  it("follows the ceiling of the current step, and of the one around it", async () => {
    const budget = createQueryBudget(bindings, 100);
    expect(budget.remaining()).toBe(100);
    await budget.runStep("outer", { max: 10, min: 0 }, async () => {
      expect(budget.remaining()).toBe(10);
      await budget.env.DB.prepare("SELECT 1").all();
      expect(queryBudgetLeft()).toBe(9);
      await budget.runStep("inner", { max: 50, min: 0 }, async () => {
        expect(queryBudgetLeft()).toBe(9);
      });
      await budget.runStep("inner", { max: 2, min: 0 }, async () => {
        expect(queryBudgetLeft()).toBe(2);
      });
    });
    expect(budget.remaining()).toBe(99);
  });

  it("skips and logs a step that has fewer queries left than it needs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const budget = createQueryBudget(bindings, 5);
    const step = vi.fn(async () => "ran");
    expect(await budget.runStep("big", { max: 50, min: 6 }, step)).toBe(
      undefined,
    );
    expect(step).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[cron] big skipped: query budget");
    expect(await budget.runStep("small", { max: 50, min: 5 }, step)).toBe(
      "ran",
    );
  });

  it("is unlimited outside a budgeted run", () => {
    expect(queryBudgetLeft()).toBe(Infinity);
  });
});

/** Inserts rows a few at a time: D1 binds at most 100 parameters. */
async function insertAll(statements: unknown[]) {
  for (let start = 0; start < statements.length; start += 50) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await getDb().batch(statements.slice(start, start + 50) as any);
  }
}

describe("the hourly run", () => {
  it("stays under D1's 1,000 queries and records its tick, however much is due", async () => {
    const db = getDb();
    const now = Math.floor(Date.now() / 1000);
    const old = now - 7200;
    const each = (n: number) => Array.from({ length: n }, (_, i) => i);

    await createTestPerson({ id: "p1", email: "p1@example.com" });
    await db.insert(sequences).values({
      id: "seq",
      name: "Seq",
      steps: "[]",
      createdAt: old,
      updatedAt: old,
    });
    await db.insert(sequenceEnrollments).values({
      id: "enr",
      sequenceId: "seq",
      personId: "p1",
      status: "active",
      variables: "{}",
      fromAddress: "me@postyard.test",
      enrolledAt: old,
    });
    await db.insert(lists).values({
      id: "l1",
      name: "List",
      fromAddress: "news@postyard.test",
      createdAt: old,
      updatedAt: old,
    });
    await insertAll([
      ...each(300).map((i) =>
        db.insert(sequenceEmails).values({
          id: `step-${i}`,
          enrollmentId: "enr",
          stepOrder: i,
          templateSlug: "welcome",
          scheduledAt: old,
          status: "pending",
        }),
      ),
      ...each(150).map((i) =>
        db.insert(outboxEmails).values({
          id: `ob-${i}`,
          sentEmailId: `se-${i}`,
          fromAddress: "me@postyard.test",
          toAddress: "to@example.com",
          subject: "Hi",
          bodyHtml: "<p>Hi</p>",
          transactional: 1,
          status: "pending",
          attempts: 1,
          nextRetryAt: old,
          createdAt: old,
          updatedAt: old,
        }),
      ),
      ...each(100).map((i) =>
        db.insert(campaigns).values({
          id: `c-${i}`,
          name: `Campaign ${i}`,
          subject: "News",
          listId: "l1",
          templateSlug: "welcome",
          fromAddress: "news@postyard.test",
          status: "sent",
          createdAt: old,
          updatedAt: old,
        }),
      ),
      ...each(400).map((i) =>
        db.insert(attachments).values({
          id: `att-${i}`,
          emailId: `gone-${i}`,
          kind: "sent" as const,
          filename: "a.txt",
          contentType: "text/plain",
          size: 1,
          r2Key: `attachments/sent/gone-${i}/a.txt`,
          contentId: null,
          createdAt: old,
        }),
      ),
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: "prov-1" })),
    );
    const queue = captureQueue();

    let queries = 0;
    const waits: Promise<unknown>[] = [];
    try {
      await worker.scheduled!(
        { cron: "0 * * * *", scheduledTime: Date.now() } as ScheduledEvent,
        {
          ...bindings,
          DB: countingD1(env.DB, () => {
            queries += 1;
          }),
        },
        {
          waitUntil: (p: Promise<unknown>) => {
            waits.push(p);
          },
        } as ExecutionContext,
      );
      await Promise.all(waits);
    } finally {
      queue.restore();
    }

    // Enough was due to use up the outbox's share, and nothing went over.
    expect(queries).toBeGreaterThan(400);
    expect(queries).toBeLessThan(1000);
    // What people wait on came first, and the cleanups had their turn.
    expect(queue.sent).toHaveLength(300);
    const retried = 150 - (await db.select().from(outboxEmails)).length;
    expect(retried).toBeGreaterThan(20);
    expect(retried).toBeLessThan(150);
    expect(await db.select().from(attachments)).toHaveLength(0);
    const [tick] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, LAST_CRON_AT_KEY));
    expect(Number(tick?.value)).toBeGreaterThanOrEqual(now);
  });
});
