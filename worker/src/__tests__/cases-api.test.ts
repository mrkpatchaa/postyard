// docs/cases.md: what a teammate does to a support case (owner, snooze,
// resolve, reopen, start a separate one), through the cases API and through
// the routes that existed before it, and the inbox setting.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { auditEvents } from "../db/audit-events.schema";
import { caseMessages, cases } from "../db/cases.schema";
import { emails } from "../db/emails.schema";
import { inboxConversationState } from "../db/inbox-conversation-state.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { rules } from "../db/rules.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { userActor } from "../lib/audit/actors";
import { runWithAudit } from "../lib/audit/context";
import { startCase } from "../lib/cases/actions";
import { recordCaseInbound } from "../lib/cases/inbound";
import { listCases } from "../lib/cases/query";
import { snoozeConversations } from "../lib/messages/conversation-state";
import { MessageStateConflictError } from "../lib/messages/state";
import type { EmailSender } from "../lib/email-sender";
import { runThreadBackfillSlice } from "../lib/messages/thread-backfill";
import { replyToEmail } from "../lib/send-email";
import {
  INBOX,
  PLAIN_INBOX,
  bindings,
  caseOf,
  counts,
  deliver,
  deliverHistorical,
  emailIdOf,
  eventsOf,
  inbox,
  nowSeconds,
} from "./cases-fixtures";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** Set by a test to stand in for the database of a route's snooze, once. */
const routeSnooze = vi.hoisted(() => ({
  db: null as null | ((db: Db) => Db),
}));

vi.mock("../lib/messages/conversation-state", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../lib/messages/conversation-state")>();
  return {
    ...original,
    snoozeConversations: vi.fn(
      async (...args: Parameters<typeof original.snoozeConversations>) => {
        const wrap = routeSnooze.db;
        routeSnooze.db = null;
        if (wrap) args[0] = wrap(args[0]);
        return original.snoozeConversations(...args);
      },
    ),
  };
});

const OTHER_INBOX = "billing@postyard.test";
const JANE = { id: "jane", email: "jane@postyard.test", name: "Jane" };
const BOB = { id: "bob", email: "bob@postyard.test", name: "Bob" };
const EVE = { id: "eve", email: "eve@postyard.test", name: "Eve" };

type CaseBody = {
  id: string;
  inbox: string;
  status: string;
  statusChangedAt: number;
  revision: number;
  assignedUserId: string | null;
  snoozedUntil: number | null;
  subject: string | null;
  customer: { personId: string; email: string } | null;
  messageCount: number;
};

async function member(user: typeof BOB, inboxes: string[]) {
  const { apiKey } = await createTestUser({ ...user, role: "member" });
  if (inboxes.length > 0) {
    await getDb()
      .insert(inboxPermissions)
      .values(
        inboxes.map((email) => ({ userId: user.id, email, createdAt: 1 })),
      );
  }
  return apiKey;
}

/** Calls the API as the holder of `apiKey`. */
const as = (apiKey: string) => (method: string, path: string, body?: unknown) =>
  authFetch(path, {
    apiKey,
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const idOf = async (messageId: string) => (await caseOf(messageId))!.case.id;
const ref = async (messageId: string) =>
  `received:${await emailIdOf(messageId)}`;

/** The case's history, as `type from>to origin`. */
async function history(caseId: string) {
  return (await eventsOf(caseId)).map(
    (event) =>
      `${event.type} ${event.fromValue ?? ""}>${event.toValue ?? ""} ${event.origin}`,
  );
}

const audited = async (action: string) =>
  getDb().select().from(auditEvents).where(eq(auditEvents.action, action));

/** Answers a received message from the web, delivered at once. */
async function reply(messageId: string) {
  const sender: EmailSender = {
    provider: "none" as const,
    send: async () => ({ id: "provider-1", error: null }),
    maxAttachmentBytes: () => 25 * 1024 * 1024,
    maxMessageBytes: () => 25 * 1024 * 1024,
  };
  const emailId = await emailIdOf(messageId);
  const result = await runWithAudit(userActor(JANE), () =>
    replyToEmail({
      db: getDb(),
      env: bindings,
      emailId,
      payload: { fromAddress: INBOX, bodyHtml: "<p>thanks</p>" },
      files: [],
      allowed: { isAdmin: true },
      sender,
    }),
  );
  expect(result.ok).toBe(true);
}

/**
 * The database, with `between` run once in the middle of the caller's work:
 * after its first read (`all`) or before its first write (`run`). It plays
 * the other request of a race.
 */
function interleaved(
  at: "all" | "run",
  between: () => Promise<unknown>,
  database: Db = getDb(),
) {
  let done = false;
  return new Proxy(database, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop !== at) return value.bind(target);
      return async (...args: unknown[]) => {
        const first = !done;
        done = true;
        if (first && at === "run") await between();
        const result = await value.apply(target, args);
        if (first && at === "all") await between();
        return result;
      };
    },
  });
}

describe("support cases: the API", () => {
  let jane: ReturnType<typeof as>;
  let bob: ReturnType<typeof as>;
  let eve: ReturnType<typeof as>;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDb();
    await inbox(INBOX);
    await inbox(OTHER_INBOX);
    await inbox(PLAIN_INBOX, { casesSince: null });
    jane = as((await createTestUser(JANE)).apiKey);
    bob = as(await member(BOB, [INBOX]));
    eve = as(await member(EVE, [OTHER_INBOX]));
  });

  const read = async (caseId: string, who = jane) =>
    (
      (await (await who("GET", `/api/cases/${caseId}`)).json()) as {
        case: CaseBody;
        messages: { ref: string }[];
        events: { type: string; actor: { name: string } | null }[];
        otherCases: CaseBody[];
      }
    ).case;
  const view = async (name: string, who = jane, inboxAddress = INBOX) =>
    (
      (await (
        await who("GET", `/api/cases?inbox=${inboxAddress}&view=${name}`)
      ).json()) as { cases: CaseBody[] }
    ).cases.map((item) => item.id);
  const patch = (caseId: string, body: unknown, who = jane) =>
    who("PATCH", `/api/cases/${caseId}`, body);

  it("two cases of one customer stay apart through a resolve, a link, two regroupings and an import", async () => {
    await deliver({ messageId: "invoice@example.com", subject: "Invoice" });
    await deliver({
      messageId: "login@example.com",
      subject: "Login",
      inReplyTo: "parent@example.com",
    });
    const invoice = await idOf("invoice@example.com");
    const login = await idOf("login@example.com");
    expect(login).not.toBe(invoice);
    expect((await patch(invoice, { assignedUserId: JANE.id })).status).toBe(
      200,
    );
    expect((await patch(login, { assignedUserId: BOB.id })).status).toBe(200);

    const resolved = await patch(invoice, { status: "done", revision: 1 });
    expect(resolved.status).toBe(200);
    const histories = [await history(invoice), await history(login)];
    expect(histories).toEqual([
      [
        "created >open customer",
        "assigned >jane api",
        "status_changed open>done api",
      ],
      ["created >open customer", "assigned >bob api"],
    ]);

    // Another address of the same customer, with a case of its own.
    await deliver({
      messageId: "work@example.com",
      from: "alice@work.example",
      subject: "From work",
    });
    const people = await getDb()
      .select({ id: emails.personId, messageId: emails.messageId })
      .from(emails);
    const personOf = (messageId: string) =>
      people.find((row) => row.messageId?.includes(messageId))!.id;
    const linked = await jane("POST", "/api/customers/link", {
      personId: personOf("login@example.com"),
      otherPersonId: personOf("work@example.com"),
    });
    expect(linked.status).toBe(200);

    for (const threadingMode of ["headers", "relationship"]) {
      const res = await jane("PATCH", `/api/admin/inboxes/${INBOX}`, {
        threadingMode,
      });
      expect(res.status).toBe(200);
      const { threadBackfill } = (await res.json()) as {
        threadBackfill: { id: string };
      };
      let slice: number | null = 0;
      while (slice !== null) {
        slice = await runThreadBackfillSlice(
          getDb(),
          bindings,
          threadBackfill.id,
          slice,
        );
      }
    }

    // The older message the open case answers comes in with an import.
    await deliverHistorical(
      { messageId: "parent@example.com", subject: "Login" },
      nowSeconds() - 86_400,
    );

    expect(await read(login)).toMatchObject({
      status: "open",
      assignedUserId: BOB.id,
      subject: "Login",
      messageCount: 1,
      customer: { email: "alice@example.com" },
    });
    expect(await read(invoice)).toMatchObject({
      status: "done",
      assignedUserId: JANE.id,
    });
    const work = await idOf("work@example.com");
    // Both opened within the same second: no order to expect between them.
    expect((await view("open")).sort()).toEqual([login, work].sort());
    expect(await view("mine", bob)).toEqual([login]);
    expect(await view("done")).toEqual([invoice]);
    expect([await history(invoice), await history(login)]).toEqual(histories);

    // The customer's other cases: the linked address's, not the resolved one.
    const detail = (await (await bob("GET", `/api/cases/${login}`)).json()) as {
      messages: { ref: string }[];
      events: { type: string; actor: { name: string } | null }[];
      otherCases: CaseBody[];
    };
    expect(detail.otherCases.map((item) => item.id)).toEqual([work]);
    expect(detail.messages.map((message) => message.ref)).toEqual([
      await ref("login@example.com"),
    ]);
    expect(detail.events).toMatchObject([
      { type: "created", actor: null },
      { type: "assigned", actor: { name: "Jane" } },
    ]);
  });

  it("a member without the inbox gets 404 on every case route", async () => {
    await deliver({ messageId: "request@example.com" });
    await deliver({ messageId: "bill@example.com", to: OTHER_INBOX });
    const mine = await idOf("request@example.com");
    const theirs = await idOf("bill@example.com");
    const message = await ref("request@example.com");

    expect((await eve("GET", `/api/cases?inbox=${INBOX}`)).status).toBe(404);
    expect((await eve("GET", `/api/cases/${mine}`)).status).toBe(404);
    expect((await patch(mine, { status: "done" }, eve)).status).toBe(404);
    expect((await patch(mine, { assignedUserId: EVE.id }, eve)).status).toBe(
      404,
    );
    expect(
      (await eve("POST", "/api/cases", { messages: [message] })).status,
    ).toBe(404);
    expect(
      await (await eve("GET", `/api/cases/by-message?refs=${message}`)).json(),
    ).toEqual({ cases: [] });
    expect(
      (
        (await (await eve("GET", "/api/cases/counts")).json()) as {
          inboxes: { inbox: string }[];
        }
      ).inboxes.map((row) => row.inbox),
    ).toEqual([OTHER_INBOX]);
    expect(
      (
        (await (await eve("GET", "/api/cases")).json()) as {
          cases: CaseBody[];
        }
      ).cases.map((item) => item.id),
    ).toEqual([theirs]);
    expect(await read(mine)).toMatchObject({ status: "open", revision: 1 });

    // "Other cases of this customer" leaves out the inbox a reader lacks.
    const others = async (who: typeof jane) =>
      (
        (await (await who("GET", `/api/cases/${mine}`)).json()) as {
          otherCases: CaseBody[];
        }
      ).otherCases.map((item) => item.id);
    expect(await others(bob)).toEqual([]);
    expect(await others(jane)).toEqual([theirs]);

    // An inbox with cases off hides its cases, and shows them again when on.
    await getDb()
      .update(senderIdentities)
      .set({ casesSince: null })
      .where(eq(senderIdentities.email, INBOX));
    expect((await jane("GET", `/api/cases/${mine}`)).status).toBe(404);
    expect((await jane("GET", `/api/cases?inbox=${INBOX}`)).status).toBe(404);
    expect((await patch(mine, { status: "done" })).status).toBe(404);
    await getDb()
      .update(senderIdentities)
      .set({ casesSince: nowSeconds() })
      .where(eq(senderIdentities.email, INBOX));
    expect(await read(mine)).toMatchObject({ status: "open" });
  });

  it("lists a member the cases of their inboxes only, in order and a page at a time", async () => {
    const third = "returns@postyard.test";
    await inbox(third);
    const dan = as(
      await member({ id: "dan", email: "dan@postyard.test", name: "Dan" }, [
        INBOX,
        OTHER_INBOX,
      ]),
    );
    // 55 open cases over Dan's two inboxes and 10 in one he cannot open,
    // mixed in time, some at the same second.
    const stored = Array.from({ length: 65 }, (_, n) => ({
      id: `case-${String(n).padStart(2, "0")}`,
      inbox: n % 6 === 5 ? third : n % 2 === 0 ? INBOX : OTHER_INBOX,
      status: "open" as const,
      statusChangedAt: 1000 + Math.floor(n / 3),
      lastMessageAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    }));
    for (let start = 0; start < stored.length; start += 10) {
      await getDb()
        .insert(cases)
        .values(stored.slice(start, start + 10));
    }
    const list = async (who: typeof dan, cursor?: string) =>
      (await (
        await who(
          "GET",
          `/api/cases?view=open${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        )
      ).json()) as { cases: CaseBody[]; nextCursor: string | null };

    const his = stored
      .filter((item) => item.inbox !== third)
      .map((item) => item.id);
    const first = await list(dan);
    expect(first.cases.map((item) => item.id)).toEqual(his.slice(0, 50));
    expect(first.nextCursor).not.toBeNull();
    const second = await list(dan, first.nextCursor!);
    expect(second.cases.map((item) => item.id)).toEqual(his.slice(50));
    expect(second.nextCursor).toBeNull();

    // Newest first for the other views, with the same ties.
    await getDb().update(cases).set({ status: "done" });
    const done = (await (await dan("GET", "/api/cases?view=done")).json()) as {
      cases: CaseBody[];
    };
    expect(done.cases.map((item) => item.id)).toEqual(
      [...his].reverse().slice(0, 50),
    );
  });

  it("reads the cases of a page over several inboxes by their ids", async () => {
    await getDb()
      .insert(cases)
      .values(
        [INBOX, OTHER_INBOX].map((address, n) => ({
          id: `case-${n}`,
          inbox: address,
          status: "done" as const,
          statusChangedAt: 1000 + n,
          lastMessageAt: 1000,
          createdAt: 1000,
          updatedAt: 1000,
        })),
      );
    const read: SQL[] = [];
    const db = new Proxy(getDb(), {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop !== "all") return value.bind(target);
        return (query: SQL) => {
          read.push(query);
          return value.call(target, query);
        };
      },
    });
    const page = await listCases(
      db,
      { isAdmin: false, inboxes: [INBOX, OTHER_INBOX] },
      { view: "done", userId: BOB.id, now: nowSeconds() },
    );
    expect(page!.cases.map((item) => item.id)).toEqual(["case-1", "case-0"]);

    // Resolved cases only grow, and most are in inboxes the reader cannot
    // open: no read may step over the cases of a status to find its own.
    const steps: string[] = [];
    for (const query of read) {
      const plan = await getDb().all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN ${query}`,
      );
      steps.push(...plan.map((row) => row.detail));
    }
    const ofCases = steps.filter((step) => /^(SEARCH|SCAN) c /.test(step));
    expect(ofCases).toHaveLength(1);
    expect(ofCases[0]).toContain("(id=?)");
  });

  it("assigning changes the owner and nothing else, by the case and by its messages", async () => {
    await deliver({ messageId: "request@example.com" });
    const id = await idOf("request@example.com");
    const message = await ref("request@example.com");

    const given = await patch(id, { assignedUserId: BOB.id });
    expect(((await given.json()) as { case: CaseBody }).case).toMatchObject({
      status: "open",
      revision: 1,
      assignedUserId: BOB.id,
      snoozedUntil: null,
    });
    // The route that assigns a conversation assigns the message's case.
    const byMessage = await jane("POST", "/api/messages/assign", {
      refs: [message],
      userId: JANE.id,
    });
    expect(byMessage.status).toBe(200);
    expect(await read(id)).toMatchObject({ assignedUserId: JANE.id });
    expect(await getDb().select().from(inboxConversationState)).toEqual([]);
    expect(
      await (await jane("GET", `/api/cases/by-message?refs=${message}`)).json(),
    ).toEqual({
      cases: [
        { ref: message, caseId: id, status: "open", assignedUserId: JANE.id },
      ],
    });

    // Somebody who cannot open the inbox is no owner.
    expect((await patch(id, { assignedUserId: EVE.id })).status).toBe(404);
    expect((await patch(id, { assignedUserId: "nobody" })).status).toBe(404);
    expect(await read(id)).toMatchObject({ assignedUserId: JANE.id });

    expect((await patch(id, { assignedUserId: BOB.id })).status).toBe(200);
    expect(await history(id)).toEqual([
      "created >open customer",
      "assigned >bob api",
      "assigned bob>jane api",
      "assigned jane>bob api",
    ]);
    expect(await audited("mail.assigned")).toMatchObject([
      { targetType: "case", targetId: id, inbox: INBOX },
      { targetType: "case", targetId: id },
      { targetType: "case", targetId: id },
    ]);

    // An owner who loses the inbox: the case reads as unassigned.
    expect(await view("unassigned")).toEqual([]);
    await getDb()
      .delete(inboxPermissions)
      .where(eq(inboxPermissions.userId, BOB.id));
    expect(await read(id)).toMatchObject({ assignedUserId: null });
    expect(await view("unassigned")).toEqual([id]);

    expect((await patch(id, { assignedUserId: null })).status).toBe(200);
    expect((await history(id)).at(-1)).toBe("assigned bob> api");
  });

  it("snoozes an open or waiting case, never a resolved one", async () => {
    await deliver({ messageId: "request@example.com" });
    const id = await idOf("request@example.com");
    const message = await ref("request@example.com");
    const until = nowSeconds() + 3600;

    expect((await patch(id, { snoozedUntil: nowSeconds() - 5 })).status).toBe(
      400,
    );
    const snoozed = await patch(id, { snoozedUntil: until });
    expect(((await snoozed.json()) as { case: CaseBody }).case).toMatchObject({
      status: "open",
      revision: 1,
      snoozedUntil: until,
    });
    expect(await view("open")).toEqual([]);
    expect(await view("unassigned")).toEqual([]);
    expect(await view("snoozed")).toEqual([id]);
    expect(
      (
        (await (await jane("GET", "/api/cases/counts")).json()) as {
          inboxes: Record<string, unknown>[];
        }
      ).inboxes,
    ).toEqual([
      {
        inbox: OTHER_INBOX,
        open: 0,
        mine: 0,
        unassigned: 0,
        waiting: 0,
        snoozed: 0,
      },
      {
        inbox: INBOX,
        open: 0,
        mine: 0,
        unassigned: 0,
        waiting: 0,
        snoozed: 1,
      },
    ]);

    // The route that wakes a conversation wakes the message's case.
    const woken = await jane("POST", "/api/messages/snooze", {
      refs: [message],
      until: null,
    });
    expect(woken.status).toBe(200);
    expect(await read(id)).toMatchObject({ snoozedUntil: null });
    expect(await view("open")).toEqual([id]);
    expect(await getDb().select().from(inboxConversationState)).toEqual([]);
    expect(await history(id)).toEqual([
      "created >open customer",
      `snoozed >${until} api`,
      `unsnoozed ${until}> api`,
    ]);

    // Resolving and snoozing in one call is refused whole.
    expect(
      (await patch(id, { status: "done", snoozedUntil: until })).status,
    ).toBe(400);
    expect(await read(id)).toMatchObject({ status: "open" });

    expect((await patch(id, { status: "done" })).status).toBe(200);
    expect((await patch(id, { snoozedUntil: until })).status).toBe(400);
    expect(
      (await jane("POST", "/api/messages/snooze", { refs: [message], until }))
        .status,
    ).toBe(400);
    expect(await read(id)).toMatchObject({
      status: "done",
      snoozedUntil: null,
    });
    // Reopening and snoozing in one call is one change after the other.
    expect(
      (await patch(id, { status: "open", snoozedUntil: until })).status,
    ).toBe(200);
    expect(await read(id)).toMatchObject({
      status: "open",
      snoozedUntil: until,
    });
  });

  it("resolves and reopens by hand: the owner stays, the snooze goes, unseen mail is not resolved", async () => {
    await deliver({ messageId: "request@example.com" });
    const id = await idOf("request@example.com");
    const until = nowSeconds() + 3600;
    await patch(id, { assignedUserId: BOB.id, snoozedUntil: until });

    const done = await patch(id, { status: "done", revision: 1 }, bob);
    expect(((await done.json()) as { case: CaseBody }).case).toMatchObject({
      status: "done",
      revision: 2,
      assignedUserId: BOB.id,
      snoozedUntil: null,
    });
    // Again: nothing to change.
    expect((await patch(id, { status: "done", revision: 1 })).status).toBe(200);
    expect(await read(id)).toMatchObject({ status: "done", revision: 2 });

    const stale = await patch(id, { status: "open", revision: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CASE_CHANGED" });
    expect(await read(id)).toMatchObject({ status: "done", revision: 2 });

    expect((await patch(id, { status: "open", revision: 2 })).status).toBe(200);
    expect(await read(id)).toMatchObject({
      status: "open",
      revision: 3,
      assignedUserId: BOB.id,
    });

    // The customer writes while a teammate looks at the case.
    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    const unseen = await patch(id, { status: "done", revision: 3 });
    expect(unseen.status).toBe(409);
    expect(await read(id)).toMatchObject({ status: "open", revision: 4 });

    expect(await history(id)).toEqual([
      "created >open customer",
      "assigned >bob api",
      `snoozed >${until} api`,
      "status_changed open>done api",
      `unsnoozed ${until}> api`,
      "status_changed done>open api",
      "customer_replied open>open customer",
    ]);
    expect(await audited("case.resolved")).toMatchObject([
      { targetType: "case", targetId: id, actorUserId: BOB.id },
    ]);
    expect(await audited("case.reopened")).toHaveLength(1);
  });

  it("refuses an owner or a snooze for mail without a case, and a snooze of a customer's row", async () => {
    await deliverHistorical({ messageId: "old@example.com" }, 500);
    await deliver({ messageId: "request@example.com" });
    await deliver({ messageId: "plain@example.com", to: PLAIN_INBOX });
    const old = await ref("old@example.com");
    const until = nowSeconds() + 3600;

    const assign = await jane("POST", "/api/messages/assign", {
      refs: [await ref("plain@example.com"), old],
      userId: JANE.id,
    });
    expect(assign.status).toBe(409);
    expect(await assign.json()).toMatchObject({ code: "MESSAGE_HAS_NO_CASE" });
    const snooze = await jane("POST", "/api/messages/snooze", {
      refs: [old],
      until,
    });
    expect(snooze.status).toBe(409);
    expect(await getDb().select().from(inboxConversationState)).toEqual([]);

    // One call over both kinds of inbox: each message to what holds its owner.
    const both = await jane("POST", "/api/messages/assign", {
      refs: [await ref("plain@example.com"), await ref("request@example.com")],
      userId: JANE.id,
    });
    expect(await both.json()).toEqual({ conversations: 2 });
    expect(await getDb().select().from(inboxConversationState)).toMatchObject([
      { inbox: PLAIN_INBOX, assignedUserId: JANE.id },
    ]);
    expect(await read(await idOf("request@example.com"))).toMatchObject({
      assignedUserId: JANE.id,
    });

    // A row of the inbox list is a customer, not a request.
    const [person] = await getDb()
      .select({ id: emails.personId })
      .from(emails)
      .limit(1);
    const row = await jane("PATCH", "/api/mail-state", {
      items: [{ type: "person", id: person!.id }],
      snoozedUntil: until,
    });
    expect(row.status).toBe(409);
    expect(await row.json()).toMatchObject({ code: "INBOX_USES_CASES" });
    expect(
      (await getDb().select().from(inboxConversationState)).map(
        (state) => state.snoozedUntil,
      ),
    ).toEqual([null]);
  });

  it("a rule gives a case to its owner when the mail opens it, and never takes it back", async () => {
    const now = nowSeconds();
    await getDb()
      .insert(rules)
      .values({
        id: "to-bob",
        name: "to-bob",
        inbox: INBOX,
        trigger: "message.received",
        conditions: [],
        actions: [
          { type: "assign", userId: BOB.id },
          { type: "snooze", hours: 2 },
        ],
        position: 0,
        stopProcessing: 0,
        enabled: 1,
        matchCount: 0,
        createdAt: now,
        updatedAt: now,
      });

    await deliver({ messageId: "request@example.com" });
    const id = await idOf("request@example.com");
    const opened = await read(id);
    expect(opened).toMatchObject({ status: "open", assignedUserId: BOB.id });
    expect(opened.snoozedUntil).toBeGreaterThan(now + 7000);
    expect(await history(id)).toEqual([
      "created >open customer",
      "assigned >bob rule",
      `snoozed >${opened.snoozedUntil} rule`,
    ]);

    // Jane takes it; the customer's next mail leaves it with her.
    await patch(id, { assignedUserId: JANE.id });
    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    const kept = await read(id);
    expect(kept).toMatchObject({ assignedUserId: JANE.id, revision: 2 });
    // The rule's snooze applies to each mail it runs on.
    expect(kept.snoozedUntil).toBeGreaterThan(now + 7000);

    // A case nobody has is the rule's to give again.
    await patch(id, { assignedUserId: null });
    await deliver({
      messageId: "again@example.com",
      inReplyTo: "more@example.com",
    });
    expect(await read(id)).toMatchObject({ assignedUserId: BOB.id });
    expect(await audited("mail.assigned")).toHaveLength(1);

    // So is the case of an owner who can no longer open the inbox.
    const access = { userId: EVE.id, email: INBOX };
    await getDb()
      .insert(inboxPermissions)
      .values({ ...access, createdAt: 1 });
    expect((await patch(id, { assignedUserId: EVE.id })).status).toBe(200);
    await getDb()
      .delete(inboxPermissions)
      .where(
        and(
          eq(inboxPermissions.userId, access.userId),
          eq(inboxPermissions.email, access.email),
        ),
      );
    expect(await read(id)).toMatchObject({ assignedUserId: null });
    await deliver({
      messageId: "third@example.com",
      inReplyTo: "again@example.com",
    });
    expect(await read(id)).toMatchObject({ assignedUserId: BOB.id });
  });

  it("starts a separate case from messages of a case", async () => {
    await deliver({ messageId: "request@example.com", subject: "Invoice" });
    await reply("request@example.com");
    const first = await idOf("request@example.com");
    expect(await read(first)).toMatchObject({ status: "waiting" });
    await patch(first, { assignedUserId: BOB.id });
    await deliver({
      messageId: "other@example.com",
      subject: "Another thing",
      inReplyTo: "request@example.com",
    });
    expect(await read(first)).toMatchObject({
      status: "open",
      revision: 2,
      messageCount: 3,
    });
    const request = await ref("request@example.com");
    const other = await ref("other@example.com");
    const [sent] = await getDb()
      .select({ id: caseMessages.messageId })
      .from(caseMessages)
      .where(eq(caseMessages.messageKind, "sent"));

    // A received message must move, and one must stay.
    for (const messages of [[request, other], [`sent:${sent!.id}`]]) {
      const refused = await jane("POST", "/api/cases", { messages });
      expect(refused.status).toBe(400);
    }
    expect(await read(first)).toMatchObject({ revision: 2, messageCount: 3 });

    const started = await bob("POST", "/api/cases", { messages: [other] });
    expect(started.status).toBe(201);
    const body = (await started.json()) as {
      case: CaseBody;
      separatedFrom: string;
    };
    expect(body.separatedFrom).toBe(first);
    expect(body.case).toMatchObject({
      status: "open",
      revision: 3,
      assignedUserId: null,
      subject: "Another thing",
      messageCount: 1,
    });
    const second = body.case.id;
    // The first case was open only because of the moved mail.
    expect(await read(first)).toMatchObject({
      status: "waiting",
      revision: 3,
      assignedUserId: BOB.id,
      messageCount: 2,
    });
    expect((await history(first)).slice(-2)).toEqual([
      `separated >${second} api`,
      "status_changed open>waiting api",
    ]);
    expect(await history(second)).toEqual([`created ${first}>open api`]);
    expect(await audited("case.separated")).toMatchObject([
      { targetType: "case", targetId: second, actorUserId: BOB.id },
    ]);

    // Mail that answers the moved message follows it.
    await deliver({
      messageId: "follow@example.com",
      inReplyTo: "other@example.com",
    });
    expect(await idOf("follow@example.com")).toBe(second);
    expect(await read(first)).toMatchObject({ status: "waiting" });

    // Messages of two cases are not one request.
    const mixed = await jane("POST", "/api/cases", {
      messages: [request, other],
    });
    expect(mixed.status).toBe(400);
  });

  it("puts the first case back when the mail that reopened it moves with older mail", async () => {
    await deliver({ messageId: "request@example.com" });
    await deliver({
      messageId: "also@example.com",
      inReplyTo: "request@example.com",
    });
    await reply("request@example.com");
    const first = await idOf("request@example.com");
    expect(await read(first)).toMatchObject({ status: "waiting" });
    await deliver({
      messageId: "other@example.com",
      inReplyTo: "request@example.com",
    });
    expect(await read(first)).toMatchObject({ status: "open" });

    const started = await jane("POST", "/api/cases", {
      messages: [await ref("also@example.com"), await ref("other@example.com")],
    });
    expect(started.status).toBe(201);
    // Without the two, the last thing in the first case is the reply.
    expect(await read(first)).toMatchObject({
      status: "waiting",
      messageCount: 2,
    });
  });

  it("mail that answers a message moved a moment ago follows it to its new case", async () => {
    await deliver({ messageId: "request@example.com" });
    await deliver({
      messageId: "other@example.com",
      inReplyTo: "request@example.com",
    });
    const first = await idOf("request@example.com");
    const before = await read(first);
    const now = nowSeconds();
    await bindings.DB.prepare(
      `INSERT INTO emails
         (id, person_id, recipient, received_at, created_at, message_id)
       VALUES ('answer', 'someone', ?1, ?2, ?2, '<answer@example.com>')`,
    )
      .bind(INBOX, now)
      .run();

    // The separation lands between the match and the write.
    const moved = await ref("other@example.com");
    const db = interleaved("all", async () => {
      const started = await jane("POST", "/api/cases", { messages: [moved] });
      expect(started.status).toBe(201);
    });
    const decided = await recordCaseInbound(db, {
      inbox: INBOX,
      emailId: "answer",
      citedIds: ["other@example.com"],
      receivedAt: now,
      now,
      autoResponse: false,
    });

    const second = await idOf("other@example.com");
    expect(second).not.toBe(first);
    expect(decided).toMatchObject({ caseId: second, joined: true });
    // The first case got the separation and nothing of the answer: its
    // history is its two messages coming in, then the separation.
    expect(await read(first)).toMatchObject({
      status: before.status,
      revision: before.revision + 1,
      messageCount: 1,
    });
    expect((await history(first)).map((line) => line.split(" ")[0])).toEqual([
      "created",
      "customer_replied",
      "separated",
    ]);
  });

  it("says so when an inbox started using cases while its conversation was being snoozed", async () => {
    await deliver({ messageId: "plain@example.com", to: PLAIN_INBOX });
    const message = await emailIdOf("plain@example.com");
    // The admin's switch lands between reading the targets and the write.
    const db = interleaved("run", () =>
      getDb()
        .update(senderIdentities)
        .set({ casesSince: nowSeconds() })
        .where(eq(senderIdentities.email, PLAIN_INBOX)),
    );
    const snoozed = runWithAudit(userActor(JANE), () =>
      snoozeConversations(
        db,
        { isAdmin: true },
        JANE.id,
        [{ kind: "received", id: message }],
        nowSeconds() + 3600,
      ),
    );
    await expect(snoozed).rejects.toBeInstanceOf(MessageStateConflictError);
    expect(await getDb().select().from(inboxConversationState)).toEqual([]);
    expect(await audited("mail.snoozed")).toEqual([]);
  });

  it("answers a row's snooze with the plain refusal when cases were turned on as it was written", async () => {
    await deliver({ messageId: "plain@example.com", to: PLAIN_INBOX });
    const [person] = await getDb()
      .select({ id: emails.personId })
      .from(emails)
      .limit(1);
    // The admin's switch lands after the route's own check and after the
    // snooze read its targets: the write finds cases on and leaves the
    // conversation alone.
    routeSnooze.db = (database) =>
      interleaved(
        "run",
        () =>
          getDb()
            .update(senderIdentities)
            .set({ casesSince: nowSeconds() })
            .where(eq(senderIdentities.email, PLAIN_INBOX)),
        database,
      );
    const row = await jane("PATCH", "/api/mail-state", {
      items: [{ type: "person", id: person!.id }],
      snoozedUntil: nowSeconds() + 3600,
    });
    // Nothing was saved, so this is no partial result.
    expect(row.status).toBe(409);
    expect(await row.json()).toMatchObject({ code: "INBOX_USES_CASES" });
    expect(await getDb().select().from(inboxConversationState)).toEqual([]);
  });

  it("refuses to take a message out of a case for a caller who saw it in none", async () => {
    await deliver({ messageId: "request@example.com", subject: "Invoice" });
    await deliver({
      messageId: "more@example.com",
      subject: "Re: Invoice",
      inReplyTo: "request@example.com",
    });
    const first = await idOf("request@example.com");
    const more = await ref("more@example.com");

    // "Start a case", pressed on a label read before the message had one.
    const refused = await jane("POST", "/api/cases", {
      messages: [more],
      separate: false,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "CASE_CHANGED" });
    expect(await read(first)).toMatchObject({ messageCount: 2 });

    const separated = await jane("POST", "/api/cases", {
      messages: [more],
      separate: true,
    });
    expect(separated.status).toBe(201);
    expect(await read(first)).toMatchObject({ messageCount: 1 });
  });

  it("starts a case for mail from before cases were turned on", async () => {
    const at = nowSeconds() - 86_400;
    await deliverHistorical(
      { messageId: "old@example.com", subject: "Old" },
      at,
    );
    await deliverHistorical({ messageId: "older@example.com" }, at - 60);
    expect(await caseOf("old@example.com")).toBeNull();
    const old = await ref("old@example.com");

    const started = await jane("POST", "/api/cases", {
      messages: [old, await ref("older@example.com")],
    });
    expect(started.status).toBe(201);
    const body = (await started.json()) as {
      case: CaseBody;
      separatedFrom: string | null;
    };
    expect(body.separatedFrom).toBeNull();
    // Open since its newest message: its place in the queue.
    expect(body.case).toMatchObject({
      status: "open",
      statusChangedAt: at,
      revision: 1,
      assignedUserId: null,
      messageCount: 2,
    });
    expect(await history(body.case.id)).toEqual(["created >open api"]);
    expect(await audited("case.started")).toHaveLength(1);
    // The customer's answer finds it.
    await deliver({
      messageId: "answer@example.com",
      inReplyTo: "old@example.com",
    });
    expect(await idOf("answer@example.com")).toBe(body.case.id);

    // Junk gets no case this way.
    await deliverHistorical({ messageId: "junk@example.com" }, at);
    const junk = await ref("junk@example.com");
    await jane("POST", "/api/messages/mailbox-state", {
      refs: [junk],
      spam: true,
    });
    expect(
      (await jane("POST", "/api/cases", { messages: [junk] })).status,
    ).toBe(400);
    // Nor does mail of an inbox without cases.
    await deliver({ messageId: "plain@example.com", to: PLAIN_INBOX });
    expect(
      (
        await jane("POST", "/api/cases", {
          messages: [await ref("plain@example.com")],
        })
      ).status,
    ).toBe(400);
    expect((await counts()).cases).toBe(1);
  });

  describe("junk marked later", () => {
    const junk = (messageId: string, spam: boolean) =>
      ref(messageId).then((message) =>
        jane("POST", "/api/messages/mailbox-state", { refs: [message], spam }),
      );

    it("resolves the case when its last customer mail outside Junk is filed there, and puts it back", async () => {
      await deliver({ messageId: "request@example.com" });
      const id = await idOf("request@example.com");
      const opened = (await read(id)).statusChangedAt;
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });

      expect((await junk("request@example.com", true)).status).toBe(200);
      expect(await read(id)).toMatchObject({ status: "open", revision: 2 });
      await junk("more@example.com", true);
      expect(await read(id)).toMatchObject({ status: "done", revision: 3 });
      const [resolved] = (await eventsOf(id)).slice(-1);
      expect(resolved).toMatchObject({
        type: "status_changed",
        toValue: "done",
        origin: "api",
        actorUserId: JANE.id,
        messageId: await emailIdOf("more@example.com"),
      });

      // Any of its mail taken out of Junk puts it back where it was.
      await junk("request@example.com", false);
      const back = await read(id);
      expect(back).toMatchObject({ status: "open", revision: 4 });
      expect(back.statusChangedAt).toBeLessThanOrEqual(opened);
      expect((await history(id)).slice(-2)).toEqual([
        "status_changed open>done api",
        "status_changed done>open api",
      ]);
    });

    it("leaves a case resolved by hand as it is", async () => {
      await deliver({ messageId: "request@example.com" });
      const id = await idOf("request@example.com");
      await patch(id, { status: "done" });
      await junk("request@example.com", true);
      await junk("request@example.com", false);
      expect(await read(id)).toMatchObject({ status: "done", revision: 2 });
      expect(await history(id)).toEqual([
        "created >open customer",
        "status_changed open>done api",
      ]);
    });

    it("changes no case for mail that is already where the mark puts it", async () => {
      await deliver({ messageId: "request@example.com" });
      const id = await idOf("request@example.com");
      await deliver({
        messageId: "away@example.com",
        inReplyTo: "request@example.com",
        headers: ["Auto-Submitted: auto-replied"],
      });
      await junk("request@example.com", true);
      expect(await read(id)).toMatchObject({ status: "done", revision: 2 });

      // A mail client that archives a message says "not junk" with it. The
      // automatic answer was not junk, and the customer's mail still is.
      await junk("away@example.com", false);
      expect(await read(id)).toMatchObject({ status: "done", revision: 2 });

      // Reopened by hand; the mark repeated on mail that is junk already.
      await patch(id, { status: "open" });
      await junk("request@example.com", true);
      expect(await read(id)).toMatchObject({ status: "open", revision: 3 });
    });

    it("opens the case that mail filed as junk on arrival never got", async () => {
      await getDb()
        .update(senderIdentities)
        .set({ spamThreshold: 5, casesSince: nowSeconds() - 3600 })
        .where(eq(senderIdentities.email, INBOX));
      await deliver({
        messageId: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      // Junk from before cases were turned on, and junk an import brought.
      await deliverHistorical({ messageId: "old@example.com" }, 500);
      await junk("old@example.com", true);
      await deliver({
        messageId: "imported@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      await getDb()
        .update(emails)
        .set({ importJobId: "job-1" })
        .where(eq(emails.id, await emailIdOf("imported@example.com")));
      expect(await counts()).toMatchObject({ cases: 0, pending: 0 });

      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: [
          await ref("more@example.com"),
          await ref("request@example.com"),
          await ref("old@example.com"),
          await ref("imported@example.com"),
        ],
        spam: false,
      });
      expect(out.status).toBe(200);
      // One case for the request and its follow-up; none for the old mail
      // or the imported mail.
      const id = await idOf("request@example.com");
      expect(await idOf("more@example.com")).toBe(id);
      expect(await caseOf("old@example.com")).toBeNull();
      expect(await caseOf("imported@example.com")).toBeNull();
      expect(await counts()).toMatchObject({
        cases: 1,
        messages: 2,
        pending: 0,
      });
      expect(await history(id)).toEqual([
        "created >open customer",
        "customer_replied open>open customer",
      ]);
    });

    it("leaves the first case open when mail taken out of Junk with its request moves to a case of its own", async () => {
      await deliver({ messageId: "request@example.com" });
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      const first = await idOf("request@example.com");
      await junk("more@example.com", true);
      await junk("request@example.com", true);
      expect(await read(first)).toMatchObject({ status: "done" });

      // Both out in one call: the line that reopens the case names one.
      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: [await ref("request@example.com"), await ref("more@example.com")],
        spam: false,
      });
      expect(out.status).toBe(200);
      expect(await read(first)).toMatchObject({ status: "open" });

      const started = await jane("POST", "/api/cases", {
        messages: [await ref("more@example.com")],
      });
      expect(started.status).toBe(201);
      // The request is out of Junk and unanswered: its case stays open.
      expect(await read(first)).toMatchObject({
        status: "open",
        messageCount: 1,
      });
    });

    it("resolves the first case again when the only mail taken out of Junk moves to a case of its own", async () => {
      await deliver({ messageId: "request@example.com" });
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      const first = await idOf("request@example.com");
      await junk("more@example.com", true);
      await junk("request@example.com", true);
      await junk("more@example.com", false);
      expect(await read(first)).toMatchObject({ status: "open" });

      const started = await jane("POST", "/api/cases", {
        messages: [await ref("more@example.com")],
      });
      expect(started.status).toBe(201);
      const second = ((await started.json()) as { case: CaseBody }).case.id;
      // What stays is the request, still in Junk: nothing is owed there.
      expect(await read(first)).toMatchObject({
        status: "done",
        messageCount: 1,
      });
      expect((await history(first)).slice(-2)).toEqual([
        `separated >${second} api`,
        "status_changed open>done api",
      ]);

      // Resolved because of Junk, not by hand: the request taken out of
      // Junk is owed an answer again.
      await junk("request@example.com", false);
      expect(await read(first)).toMatchObject({
        status: "open",
        messageCount: 1,
      });
    });

    it("leaves a request to its side of Junk when the reply that reopened its case moves out", async () => {
      // The request is in Junk when its reply moves: resolved again, until
      // it leaves Junk.
      await deliver({ messageId: "request@example.com" });
      const first = await idOf("request@example.com");
      await junk("request@example.com", true);
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      expect(await read(first)).toMatchObject({ status: "open" });
      const started = await jane("POST", "/api/cases", {
        messages: [await ref("more@example.com")],
      });
      expect(started.status).toBe(201);
      expect(await read(first)).toMatchObject({ status: "done" });
      await junk("request@example.com", false);
      expect(await read(first)).toMatchObject({ status: "open" });

      // The request is out of Junk again when its reply moves: it is still
      // owed an answer.
      await deliver({
        messageId: "other@example.com",
        from: "bob@example.com",
      });
      const second = await idOf("other@example.com");
      await junk("other@example.com", true);
      await deliver({
        messageId: "other-more@example.com",
        from: "bob@example.com",
        inReplyTo: "other@example.com",
      });
      await junk("other@example.com", false);
      const moved = await jane("POST", "/api/cases", {
        messages: [await ref("other-more@example.com")],
      });
      expect(moved.status).toBe(201);
      expect(await read(second)).toMatchObject({
        status: "open",
        messageCount: 1,
      });
    });

    it("goes back to what the case was before the junk mark, once the reply that reopened it has moved out", async () => {
      await deliver({ messageId: "request@example.com" });
      const first = await idOf("request@example.com");
      await reply("request@example.com");
      expect(await read(first)).toMatchObject({ status: "waiting" });
      await junk("request@example.com", true);
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      const started = await jane("POST", "/api/cases", {
        messages: [await ref("more@example.com")],
      });
      expect(started.status).toBe(201);
      expect(await read(first)).toMatchObject({ status: "done" });

      // Answered before it was filed as junk: nothing is owed.
      await junk("request@example.com", false);
      expect(await read(first)).toMatchObject({ status: "waiting" });
    });

    it("finds the junk mark that resolved a case beyond the history lines it reads", async () => {
      const fill = (caseId: string) =>
        bindings.DB.prepare(
          `INSERT INTO case_events (case_id, type, to_value, origin, created_at)
           SELECT ?1, 'assigned', 'somebody', 'api', 1 FROM json_each(?2)`,
        )
          .bind(caseId, JSON.stringify(Array.from({ length: 400 }, () => 0)))
          .run();
      const separate = async (messageId: string) => {
        const started = await jane("POST", "/api/cases", {
          messages: [await ref(messageId)],
        });
        expect(started.status).toBe(201);
      };

      // Open again for mail taken out of Junk, a long history later.
      await deliver({ messageId: "request@example.com" });
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      const first = await idOf("request@example.com");
      await junk("more@example.com", true);
      await junk("request@example.com", true);
      await fill(first);
      await junk("more@example.com", false);
      expect(await read(first)).toMatchObject({ status: "open" });
      await separate("more@example.com");
      expect(await read(first)).toMatchObject({ status: "done" });
      await junk("request@example.com", false);
      expect(await read(first)).toMatchObject({ status: "open" });

      // Open again for a new reply, a long history later.
      await deliver({
        messageId: "other@example.com",
        from: "bob@example.com",
      });
      const second = await idOf("other@example.com");
      await junk("other@example.com", true);
      await fill(second);
      await deliver({
        messageId: "other-more@example.com",
        from: "bob@example.com",
        inReplyTo: "other@example.com",
      });
      await separate("other-more@example.com");
      expect(await read(second)).toMatchObject({ status: "done" });
      await junk("other@example.com", false);
      expect(await read(second)).toMatchObject({ status: "open" });
    });

    it("refuses a separation when the mail that stays was filed as junk as it was read", async () => {
      await deliver({ messageId: "request@example.com" });
      await deliver({
        messageId: "more@example.com",
        inReplyTo: "request@example.com",
      });
      const first = await idOf("request@example.com");
      const both = [
        await ref("request@example.com"),
        await ref("more@example.com"),
      ];
      for (const spam of [true, false]) {
        await jane("POST", "/api/messages/mailbox-state", { refs: both, spam });
      }
      expect(await read(first)).toMatchObject({ status: "open" });

      // The junk mark lands after the separation read which mail stays
      // outside Junk. The reply is still outside, so the mark changes
      // nothing of the case by itself.
      let marked = false;
      const db = new Proxy(getDb(), {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "all") return value.bind(target);
          return async (...args: unknown[]) => {
            const rows = (await value.apply(target, args)) as object[];
            if (!marked && rows[0] && "outside" in rows[0]) {
              marked = true;
              await junk("request@example.com", true);
            }
            return rows;
          };
        },
      });
      const started = runWithAudit(userActor(JANE), () =>
        startCase(
          db,
          { isAdmin: true },
          [{ kind: "received", id: both[1]!.slice("received:".length) }],
          nowSeconds(),
        ),
      );
      await expect(started).rejects.toBeInstanceOf(MessageStateConflictError);
      expect(marked).toBe(true);
      expect(await idOf("more@example.com")).toBe(first);
    });

    it("changes a case only with the batch that writes its message's mark", async () => {
      await deliver({ messageId: "request@example.com" });
      const id = await idOf("request@example.com");
      const request = await emailIdOf("request@example.com");
      // More mail than one batch marks, and the request last: its mark is
      // in the second batch, which fails.
      const fillers = Array.from({ length: 407 }, (_, n) => `filler-${n}`);
      await bindings.DB.prepare(
        `INSERT INTO emails
           (id, person_id, recipient, received_at, created_at)
         SELECT value, 'someone', ?1, 1, 1 FROM json_each(?2)`,
      )
        .bind(INBOX, JSON.stringify(fillers))
        .run();
      await bindings.DB.exec(
        `CREATE TRIGGER mark_fails BEFORE INSERT ON mailbox_message_state WHEN NEW.message_id = '${request}' BEGIN SELECT RAISE(ABORT, 'the mark fails'); END`,
      );
      try {
        const marked = await jane("POST", "/api/messages/mailbox-state", {
          refs: [...fillers, request].map((item) => `received:${item}`),
          spam: true,
        });
        expect(marked.status).toBe(500);
      } finally {
        await bindings.DB.exec("DROP TRIGGER mark_fails");
      }
      // The request is not in Junk, so its case is as it was.
      expect(await read(id)).toMatchObject({ status: "open", revision: 1 });
    });

    it("decides a request that was already waiting before the answer taken out of Junk with it", async () => {
      await getDb()
        .update(senderIdentities)
        .set({ spamThreshold: 5, casesSince: nowSeconds() - 3600 })
        .where(eq(senderIdentities.email, INBOX));
      await deliver({
        messageId: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      await deliver({
        messageId: "answer@example.com",
        inReplyTo: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      const request = await emailIdOf("request@example.com");
      const answer = await emailIdOf("answer@example.com");
      // An earlier "not junk" stopped before deciding the request, and the
      // request went back to Junk: it is still on the waiting list.
      await bindings.DB.prepare(
        "INSERT INTO case_pending (email_id, created_at) VALUES (?1, ?2)",
      )
        .bind(request, nowSeconds())
        .run();

      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: [`received:${answer}`, `received:${request}`],
        spam: false,
      });
      expect(out.status).toBe(200);
      const placed = await getDb()
        .select({ id: caseMessages.messageId, caseId: caseMessages.caseId })
        .from(caseMessages);
      const caseOfEmail = (id: string) =>
        placed.find((row) => row.id === id)?.caseId;
      expect(caseOfEmail(request)).toBeDefined();
      expect(caseOfEmail(answer)).toBe(caseOfEmail(request));
    });

    it("drops what a rule asked for a message's case once the message has been junk", async () => {
      await getDb()
        .update(senderIdentities)
        .set({ spamThreshold: 5, casesSince: nowSeconds() - 3600 })
        .where(eq(senderIdentities.email, INBOX));
      await deliver({
        messageId: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      const request = await emailIdOf("request@example.com");
      // It waited for its case, with a rule's owner and snooze, when it was
      // filed as junk.
      await bindings.DB.prepare(
        "INSERT INTO case_pending (email_id, rule_owner_id, rule_snoozed_until, created_at) VALUES (?1, ?2, ?3, ?4)",
      )
        .bind(request, JANE.id, nowSeconds() + 86_400, nowSeconds())
        .run();

      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: [`received:${request}`],
        spam: false,
      });
      expect(out.status).toBe(200);
      const [opened] = await getDb().select().from(cases);
      expect(opened).toMatchObject({
        assignedUserId: null,
        snoozedUntil: null,
      });
    });

    it("keeps a request and its answer in one case when the call that took the request out of Junk is made again", async () => {
      await getDb()
        .update(senderIdentities)
        .set({ spamThreshold: 5, casesSince: nowSeconds() - 3600 })
        .where(eq(senderIdentities.email, INBOX));
      await deliver({
        messageId: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      await deliver({
        messageId: "answer@example.com",
        inReplyTo: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      const request = await emailIdOf("request@example.com");
      const answer = await emailIdOf("answer@example.com");
      // A first "not junk" for both wrote the request's batch and failed at
      // the answer's: the request is out of Junk and waits for its case,
      // the answer is as it was.
      await bindings.DB.batch([
        bindings.DB.prepare(
          "INSERT INTO case_pending (email_id, created_at) VALUES (?1, ?2)",
        ).bind(request, nowSeconds()),
        bindings.DB.prepare(
          "UPDATE mailbox_message_state SET spam_at = NULL WHERE message_id = ?1",
        ).bind(request),
      ]);

      const again = await jane("POST", "/api/messages/mailbox-state", {
        refs: [`received:${request}`, `received:${answer}`],
        spam: false,
      });
      expect(again.status).toBe(200);
      const placed = await getDb()
        .select({ id: caseMessages.messageId, caseId: caseMessages.caseId })
        .from(caseMessages);
      const caseOfEmail = (id: string) =>
        placed.find((row) => row.id === id)?.caseId;
      expect(caseOfEmail(request)).toBeDefined();
      expect(caseOfEmail(answer)).toBe(caseOfEmail(request));
      expect((await counts()).pending).toBe(0);
    });

    it("keeps a request and its answer in one case when more mail leaves Junk than is decided at once", async () => {
      await getDb()
        .update(senderIdentities)
        .set({ spamThreshold: 5, casesSince: nowSeconds() - 3600 })
        .where(eq(senderIdentities.email, INBOX));
      const total = 27;
      for (let n = 0; n < total; n++) {
        await deliver({
          messageId: `junk-${n}@example.com`,
          from: `sender-${n}@example.com`,
          headers: ["X-Spam-Score: 9"],
        });
      }
      // The answer has the lowest id and the request the highest: by id,
      // the answer would be decided in the first lot and the request not.
      const stored = await getDb()
        .select({ id: emails.id, messageId: emails.messageId })
        .from(emails)
        .orderBy(emails.id);
      const answer = stored[0]!;
      const request = stored[total - 1]!;
      const at = nowSeconds() - 600;
      await getDb()
        .update(emails)
        .set({ receivedAt: at })
        .where(eq(emails.id, request.id));
      await getDb()
        .update(emails)
        .set({ receivedAt: at + 60, inReplyTo: request.messageId })
        .where(eq(emails.id, answer.id));

      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: stored.map((row) => `received:${row.id}`),
        spam: false,
      });
      expect(out.status).toBe(200);
      const placed = await getDb()
        .select({ id: caseMessages.messageId, caseId: caseMessages.caseId })
        .from(caseMessages);
      const caseOfEmail = (id: string) =>
        placed.find((row) => row.id === id)?.caseId;
      expect(caseOfEmail(request.id)).toBeDefined();
      expect(caseOfEmail(answer.id)).toBe(caseOfEmail(request.id));
    });
  });

  describe("the inbox setting", () => {
    const setting = (email: string, body: unknown) =>
      jane("PATCH", `/api/admin/inboxes/${email}`, body);
    const since = async (email: string) =>
      (
        await getDb()
          .select({ since: senderIdentities.casesSince })
          .from(senderIdentities)
          .where(eq(senderIdentities.email, email))
      )[0]?.since;

    it("turns cases on, clearing the inbox's conversation owners and snoozes", async () => {
      const now = nowSeconds();
      await getDb()
        .insert(inboxConversationState)
        .values([
          {
            inbox: PLAIN_INBOX,
            conversationKey: "p:1",
            assignedUserId: JANE.id,
            updatedAt: now,
          },
          {
            inbox: PLAIN_INBOX,
            conversationKey: "p:2",
            snoozedUntil: now + 600,
            updatedAt: now,
          },
          {
            inbox: PLAIN_INBOX,
            conversationKey: "p:3",
            snoozedUntil: now - 600,
            updatedAt: now,
          },
          {
            // Mail stored before addresses were lowercased keeps its spelling.
            inbox: PLAIN_INBOX.toUpperCase(),
            conversationKey: "p:4",
            snoozedUntil: now + 600,
            updatedAt: now,
          },
          {
            inbox: "other@postyard.test",
            conversationKey: "p:1",
            assignedUserId: JANE.id,
            updatedAt: now,
          },
        ]);
      const counted = await jane(
        "GET",
        `/api/admin/inboxes/${PLAIN_INBOX}/conversation-state`,
      );
      expect(await counted.json()).toEqual({ assigned: 1, snoozed: 2 });
      expect(
        (
          await bob("PATCH", `/api/admin/inboxes/${PLAIN_INBOX}`, {
            casesEnabled: true,
          })
        ).status,
      ).toBe(403);

      const on = await setting(PLAIN_INBOX, { casesEnabled: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ casesEnabled: true });
      const started = await since(PLAIN_INBOX);
      expect(started).toBeGreaterThanOrEqual(now);
      expect(
        (await getDb().select().from(inboxConversationState)).map(
          (state) => state.inbox,
        ),
      ).toEqual(["other@postyard.test"]);
      const [recorded] = await audited("inbox.updated");
      expect(JSON.parse(recorded!.details!)).toEqual({
        casesEnabled: { from: false, to: true },
        clearedForCases: 4,
      });
      const listed = (await (
        await jane("GET", "/api/admin/inboxes")
      ).json()) as { email: string; casesEnabled: boolean }[];
      expect(
        listed.filter((row) => row.casesEnabled).map((row) => row.email),
      ).toEqual([OTHER_INBOX, PLAIN_INBOX, INBOX].sort());

      // On again changes nothing: the time cases started is kept.
      await getDb()
        .update(senderIdentities)
        .set({ casesSince: 1000 })
        .where(eq(senderIdentities.email, PLAIN_INBOX));
      await setting(PLAIN_INBOX, { casesEnabled: true, displayName: "Sales" });
      expect(await since(PLAIN_INBOX)).toBe(1000);

      // Off keeps the cases, hidden; the row goes back to its defaults.
      await deliver({ messageId: "sale@example.com", to: PLAIN_INBOX });
      const id = await idOf("sale@example.com");
      const off = await setting(PLAIN_INBOX, {
        casesEnabled: false,
        displayName: null,
      });
      expect(await off.json()).toMatchObject({ casesEnabled: false });
      expect(await since(PLAIN_INBOX)).toBeNull();
      expect((await jane("GET", `/api/cases/${id}`)).status).toBe(404);
      expect(await getDb().select().from(cases)).toHaveLength(1);

      // The setting alone keeps the inbox's row; off, the row goes.
      const FRESH = "fresh@postyard.test";
      await setting(FRESH, { casesEnabled: true });
      await setting(FRESH, { displayName: null });
      expect(await since(FRESH)).toBeGreaterThanOrEqual(now);
      await setting(FRESH, { casesEnabled: false });
      expect(await since(FRESH)).toBeUndefined();
    });

    it("keeps cases and a test inbox apart", async () => {
      const TEST_INBOX = "qa@postyard.test";
      await setting(TEST_INBOX, { purpose: "test" });
      const refused = await setting(TEST_INBOX, { casesEnabled: true });
      expect(refused.status).toBe(409);
      expect(await since(TEST_INBOX)).toBeNull();

      const EMPTY = "empty@postyard.test";
      await setting(EMPTY, { casesEnabled: true });
      expect((await setting(EMPTY, { purpose: "test" })).status).toBe(409);
      const [row] = await getDb()
        .select()
        .from(senderIdentities)
        .where(and(eq(senderIdentities.email, EMPTY)));
      expect(row).toMatchObject({ purpose: "mail" });
      expect(row!.casesSince).not.toBeNull();
      // Both in one request: off and test.
      expect(
        (await setting(EMPTY, { casesEnabled: false, purpose: "test" })).status,
      ).toBe(200);
      expect(await since(EMPTY)).toBeNull();
    });
  });
});
