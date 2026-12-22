// docs/cases.md: what a teammate does to a support case (owner, snooze,
// resolve, reopen, start a separate one), through the cases API and through
// the routes that existed before it, and the inbox setting.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents } from "../db/audit-events.schema";
import { caseMessages, cases } from "../db/cases.schema";
import { emails } from "../db/emails.schema";
import { inboxConversationState } from "../db/inbox-conversation-state.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { rules } from "../db/rules.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { userActor } from "../lib/audit/actors";
import { runWithAudit } from "../lib/audit/context";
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
        done: 0,
      },
      {
        inbox: INBOX,
        open: 0,
        mine: 0,
        unassigned: 0,
        waiting: 0,
        snoozed: 1,
        done: 0,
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
      // Junk from before cases were turned on.
      await deliverHistorical({ messageId: "old@example.com" }, 500);
      await junk("old@example.com", true);
      expect(await counts()).toMatchObject({ cases: 0, pending: 0 });

      const out = await jane("POST", "/api/messages/mailbox-state", {
        refs: [
          await ref("more@example.com"),
          await ref("request@example.com"),
          await ref("old@example.com"),
        ],
        spam: false,
      });
      expect(out.status).toBe(200);
      // One case for the request and its follow-up; none for the old mail.
      const id = await idOf("request@example.com");
      expect(await idOf("more@example.com")).toBe(id);
      expect(await caseOf("old@example.com")).toBeNull();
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
      expect(await counted.json()).toEqual({ assigned: 1, snoozed: 1 });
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
        clearedForCases: 3,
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
