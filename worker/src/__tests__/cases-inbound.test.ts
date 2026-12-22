// docs/cases.md: in an inbox with cases on, each customer request is a case.
// What received mail does to cases, and what deleting mail leaves behind.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { blocklist } from "../db/blocklist.schema";
import { caseEvents, caseMessages, cases } from "../db/cases.schema";
import { emails } from "../db/emails.schema";
import { mailboxMessageState } from "../db/mailbox-message-state.schema";
import { rules } from "../db/rules.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { handleEmail, ingestParsedEmail } from "../email-handler";
import { repairMissingCases } from "../lib/cases/inbound";
import { deleteEmailWithAttachments } from "../lib/delete-email";
import { parseRawEmail } from "../lib/email-parser";
import { purgeBlockedMail } from "../lib/purge-blocked";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";

const INBOX = "support@postyard.test";
const PLAIN_INBOX = "sales@postyard.test";
const bindings = env as unknown as CloudflareBindings;
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function inbox(
  email: string,
  options: { casesSince?: number | null; spamThreshold?: number } = {},
) {
  await getDb()
    .insert(senderIdentities)
    .values({
      email,
      casesSince: options.casesSince === undefined ? 1 : options.casesSince,
      spamThreshold: options.spamThreshold ?? null,
      createdAt: 1,
      updatedAt: 1,
    });
}

type Mail = {
  messageId: string;
  from?: string;
  to?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: string[];
};

function rawMail(mail: Mail) {
  const from = mail.from ?? "alice@example.com";
  const to = mail.to ?? INBOX;
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${mail.messageId}`,
    `Message-ID: <${mail.messageId}>`,
    ...(mail.inReplyTo ? [`In-Reply-To: <${mail.inReplyTo}>`] : []),
    ...(mail.references
      ? [`References: ${mail.references.map((id) => `<${id}>`).join(" ")}`]
      : []),
    ...(mail.headers ?? []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "hello",
  ];
  return { bytes: new TextEncoder().encode(lines.join("\r\n")), from, to };
}

function executionContext() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.allSettled(pending) };
}

/** Delivers live mail through the Email Worker entry point. */
async function deliver(mail: Mail) {
  const { bytes, from, to } = rawMail(mail);
  const { ctx, settle } = executionContext();
  await handleEmail(
    {
      from,
      to,
      raw: new Response(bytes).body!,
      rawSize: bytes.byteLength,
      headers: new Headers(),
      setReject() {},
      async forward() {},
      async reply() {},
    } as unknown as ForwardableEmailMessage,
    bindings,
    ctx,
  );
  await settle();
}

/** Stores old mail the way a mailbox backfill does. */
async function deliverHistorical(mail: Mail, receivedAt: number) {
  const { bytes, from, to } = rawMail(mail);
  const { ctx, settle } = executionContext();
  await ingestParsedEmail(
    getDb(),
    await parseRawEmail(bytes, { from, to }),
    bindings,
    ctx,
    { historical: { receivedAt } },
  );
  await settle();
}

/** The case a received message is in, with how it joined. */
async function caseOf(messageId: string) {
  const [row] = await getDb()
    .select({ case: cases, origin: caseMessages.origin })
    .from(emails)
    .innerJoin(
      caseMessages,
      and(
        eq(caseMessages.messageKind, "received"),
        eq(caseMessages.messageId, emails.id),
      ),
    )
    .innerJoin(cases, eq(cases.id, caseMessages.caseId))
    .where(inArray(emails.messageId, [messageId, `<${messageId}>`]));
  return row ?? null;
}

async function eventsOf(caseId: string) {
  return getDb()
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseId))
    .orderBy(caseEvents.id);
}

async function emailIdOf(messageId: string): Promise<string> {
  const [row] = await getDb()
    .select({ id: emails.id })
    .from(emails)
    .where(inArray(emails.messageId, [messageId, `<${messageId}>`]));
  return row!.id;
}

async function counts() {
  const db = getDb();
  return {
    cases: (await db.select().from(cases)).length,
    messages: (await db.select().from(caseMessages)).length,
    events: (await db.select().from(caseEvents)).length,
  };
}

const NOTHING = { cases: 0, messages: 0, events: 0 };

describe("support cases: received mail", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDb);

  it("opens an open, unassigned case for new customer mail", async () => {
    await inbox(INBOX);
    const before = nowSeconds();
    await deliver({ messageId: "first@example.com" });

    const found = await caseOf("first@example.com");
    expect(found).toMatchObject({
      origin: "customer",
      case: {
        inbox: INBOX,
        status: "open",
        assignedUserId: null,
        snoozedUntil: null,
        revision: 1,
      },
    });
    expect(found!.case.statusChangedAt).toBeGreaterThanOrEqual(before);
    expect(await eventsOf(found!.case.id)).toEqual([
      expect.objectContaining({
        type: "created",
        toValue: "open",
        origin: "customer",
        messageKind: "received",
      }),
    ]);
    expect(await counts()).toEqual({ cases: 1, messages: 1, events: 1 });
  });

  it("a customer reply reopens its case, keeps the owner and clears the snooze", async () => {
    await inbox(INBOX);
    const { userId } = await createTestUser();
    await deliver({ messageId: "first@example.com" });
    const caseId = (await caseOf("first@example.com"))!.case.id;
    const set = (values: Partial<typeof cases.$inferInsert>) =>
      getDb().update(cases).set(values).where(eq(cases.id, caseId));
    const read = async () =>
      (await getDb().select().from(cases).where(eq(cases.id, caseId)))[0]!;

    // Waiting on the customer, owned and snoozed.
    const snoozedUntil = nowSeconds() + 3600;
    await set({
      status: "waiting",
      statusChangedAt: 100,
      assignedUserId: userId,
      assignedAt: 100,
      snoozedUntil,
    });
    await deliver({
      messageId: "second@example.com",
      inReplyTo: "first@example.com",
    });
    expect((await caseOf("second@example.com"))!.case.id).toBe(caseId);
    let current = await read();
    expect(current).toMatchObject({
      status: "open",
      assignedUserId: userId,
      snoozedUntil: null,
      // Once, although the handler records the case before and after the rules.
      revision: 2,
    });
    expect(current.statusChangedAt).toBeGreaterThan(100);
    expect(
      (await eventsOf(caseId)).map(({ type, fromValue, toValue }) => ({
        type,
        fromValue,
        toValue,
      })),
    ).toEqual([
      { type: "created", fromValue: null, toValue: "open" },
      { type: "customer_replied", fromValue: "waiting", toValue: "open" },
      { type: "unsnoozed", fromValue: String(snoozedUntil), toValue: null },
    ]);

    // Done, however long ago: the customer's answer reopens it.
    await set({ status: "done", statusChangedAt: 100 });
    await deliver({
      messageId: "third@example.com",
      inReplyTo: "unknown-reply-of-ours@postyard.test",
      references: ["first@example.com", "second@example.com"],
    });
    current = await read();
    expect(current).toMatchObject({ status: "open", revision: 3 });
    expect(current.statusChangedAt).toBeGreaterThan(100);

    // Already open: the team has owed an answer since the earlier time.
    await set({ statusChangedAt: 100 });
    await deliver({
      messageId: "fourth@example.com",
      inReplyTo: "third@example.com",
    });
    current = await read();
    expect(current).toMatchObject({
      status: "open",
      statusChangedAt: 100,
      revision: 4,
      assignedUserId: userId,
    });
    expect(await counts()).toMatchObject({ cases: 1, messages: 4 });
  });

  it("matches by the message answered, never by the customer", async () => {
    await inbox(INBOX);
    await deliver({ messageId: "billing@example.com" });
    // The same customer about something else: a case of its own.
    await deliver({ messageId: "login@example.com" });
    // A colleague of the customer answering on the first thread: the same case.
    await deliver({
      messageId: "colleague@example.com",
      from: "bob@example.com",
      references: ["billing@example.com"],
    });

    const billing = (await caseOf("billing@example.com"))!.case.id;
    expect((await caseOf("login@example.com"))!.case.id).not.toBe(billing);
    expect((await caseOf("colleague@example.com"))!.case.id).toBe(billing);
    expect(await counts()).toMatchObject({ cases: 2, messages: 3 });
  });

  it("opens no case for junk, by the inbox's threshold or by a rule", async () => {
    await inbox(INBOX, { spamThreshold: 5 });
    await deliver({
      messageId: "junk-score@example.com",
      headers: ["X-Spam-Score: 9"],
    });
    expect(await counts()).toEqual(NOTHING);

    const now = nowSeconds();
    await getDb()
      .insert(rules)
      .values({
        id: "junk-rule",
        name: "junk-rule",
        inbox: INBOX,
        trigger: "message.received",
        conditions: [],
        actions: [{ type: "mark_spam" }],
        position: 0,
        stopProcessing: 0,
        enabled: 1,
        matchCount: 0,
        createdAt: now,
        updatedAt: now,
      });
    await deliver({ messageId: "junk-rule@example.com" });
    expect(await counts()).toEqual(NOTHING);
  });

  it("leaves cases alone for historical mail", async () => {
    await inbox(INBOX);
    await deliver({ messageId: "first@example.com" });
    const monthAgo = nowSeconds() - 30 * 86400;
    await deliverHistorical(
      { messageId: "old-reply@example.com", inReplyTo: "first@example.com" },
      monthAgo,
    );
    await deliverHistorical({ messageId: "old-new@example.com" }, monthAgo);

    expect(await caseOf("old-reply@example.com")).toBeNull();
    expect(await caseOf("old-new@example.com")).toBeNull();
    expect((await caseOf("first@example.com"))!.case.revision).toBe(1);
    expect(await counts()).toEqual({ cases: 1, messages: 1, events: 1 });
  });

  it("an automatic answer joins the case it cites without changing it, and opens none", async () => {
    await inbox(INBOX);
    await deliver({ messageId: "first@example.com" });
    const caseId = (await caseOf("first@example.com"))!.case.id;
    const snoozedUntil = nowSeconds() + 3600;
    await getDb()
      .update(cases)
      .set({ status: "waiting", statusChangedAt: 100, snoozedUntil })
      .where(eq(cases.id, caseId));

    await deliver({
      messageId: "vacation@example.com",
      inReplyTo: "first@example.com",
      headers: ["Auto-Submitted: auto-replied"],
    });
    expect(await caseOf("vacation@example.com")).toMatchObject({
      origin: "auto_response",
      case: {
        id: caseId,
        status: "waiting",
        statusChangedAt: 100,
        snoozedUntil,
        revision: 1,
      },
    });

    // A bounce about a message we know nothing of.
    await deliver({
      messageId: "bounce@mx.example",
      from: "Mail Delivery <MAILER-DAEMON@mx.example>",
    });
    expect(await caseOf("bounce@mx.example")).toBeNull();
    expect(await counts()).toEqual({ cases: 1, messages: 2, events: 1 });
  });

  it("opens a case for list mail and for a no-reply sender", async () => {
    await inbox(INBOX);
    await deliver({
      messageId: "group@example.com",
      headers: ["List-Id: <support.groups.example.com>", "Precedence: list"],
    });
    await deliver({
      messageId: "form@example.com",
      from: "no-reply@forms.example",
      headers: ["Auto-Submitted: auto-generated"],
    });
    expect((await caseOf("group@example.com"))!.case.status).toBe("open");
    expect((await caseOf("form@example.com"))!.case.status).toBe("open");
    expect(await counts()).toMatchObject({ cases: 2 });
  });

  it("writes nothing for an inbox without cases", async () => {
    await inbox(PLAIN_INBOX, { casesSince: null });
    await deliver({ messageId: "plain@example.com", to: PLAIN_INBOX });
    await deliver({
      messageId: "no-identity@example.com",
      to: "hello@postyard.test",
    });
    expect((await getDb().select().from(emails)).length).toBe(2);
    expect(await counts()).toEqual(NOTHING);
  });
});

describe("support cases: deleted mail", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDb);

  it("a case loses a deleted message, and goes with its last one", async () => {
    await inbox(INBOX);
    await deliver({ messageId: "first@example.com" });
    await deliver({
      messageId: "second@example.com",
      inReplyTo: "first@example.com",
    });
    const admin = { isAdmin: true } as const;

    await deleteEmailWithAttachments(
      getDb(),
      bindings.R2,
      await emailIdOf("first@example.com"),
      admin,
    );
    expect(await counts()).toMatchObject({ cases: 1, messages: 1 });

    await deleteEmailWithAttachments(
      getDb(),
      bindings.R2,
      await emailIdOf("second@example.com"),
      admin,
    );
    expect(await counts()).toEqual(NOTHING);
  });

  it("deleting a person or purging a blocked sender leaves no case rows", async () => {
    await inbox(INBOX);
    const { apiKey } = await createTestUser();
    await deliver({ messageId: "alice@example.com" });
    await deliver({
      messageId: "carol@example.com",
      from: "carol@example.com",
    });
    expect(await counts()).toMatchObject({ cases: 2, messages: 2 });

    const [alice] = await getDb()
      .select({ personId: emails.personId })
      .from(emails)
      .where(eq(emails.id, await emailIdOf("alice@example.com")));
    const response = await authFetch(`/api/people/${alice!.personId}`, {
      apiKey,
      method: "DELETE",
    });
    expect(response.status).toBe(200);
    expect(await counts()).toMatchObject({ cases: 1, messages: 1 });

    await getDb().insert(blocklist).values({
      id: "block-carol",
      type: "email",
      value: "carol@example.com",
      createdAt: nowSeconds(),
    });
    await purgeBlockedMail(getDb(), bindings.R2);
    expect(await counts()).toEqual(NOTHING);
  });
});

describe("support cases: hourly repair", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDb);

  it("opens the case of a live message that has none, once", async () => {
    const now = nowSeconds();
    const minutes = (n: number) => now - n * 60;
    await inbox(INBOX, { casesSince: minutes(300) });
    await inbox(PLAIN_INBOX, { casesSince: null });
    const stored = async (
      id: string,
      receivedAt: number,
      extra: Partial<typeof emails.$inferInsert> = {},
    ) =>
      getDb()
        .insert(emails)
        .values({
          id,
          personId: "p1",
          recipient: INBOX,
          subject: id,
          bodyText: id,
          rawHeaders: "{}",
          messageId: `<${id}@example.com>`,
          receivedAt,
          createdAt: receivedAt,
          ...extra,
        });
    await stored("missed", minutes(20));
    await stored("missed-reply", minutes(15), {
      inReplyTo: "<missed@example.com>",
    });
    // None of these is owed a case.
    await stored("in-flight", minutes(1));
    await stored("before-cases", minutes(400));
    await stored("imported", minutes(20), { importJobId: "job-1" });
    await stored("history", minutes(20), { createdAt: minutes(12) });
    await stored("vacation", minutes(20), {
      rawHeaders: JSON.stringify({ "auto-submitted": "auto-replied" }),
    });
    await stored("other-inbox", minutes(20), { recipient: PLAIN_INBOX });
    await stored("junk", minutes(20));
    await getDb().insert(mailboxMessageState).values({
      inbox: INBOX,
      messageKind: "received",
      messageId: "junk",
      spamAt: now,
      updatedAt: now,
    });

    expect(await repairMissingCases(getDb(), now)).toBe(2);

    const members = await getDb()
      .select({ messageId: caseMessages.messageId })
      .from(caseMessages)
      .orderBy(caseMessages.id);
    expect(members.map((row) => row.messageId)).toEqual([
      "missed",
      "missed-reply",
    ]);
    const [repaired] = await getDb().select().from(cases);
    expect(repaired).toMatchObject({
      inbox: INBOX,
      status: "open",
      statusChangedAt: minutes(20),
      lastMessageAt: minutes(15),
      revision: 2,
    });
    expect(await counts()).toMatchObject({ cases: 1, messages: 2 });

    expect(await repairMissingCases(getDb(), now)).toBe(0);
    expect((await getDb().select().from(cases))[0]!.revision).toBe(2);

    // An hour on, the message that was still in flight has no case either.
    expect(await repairMissingCases(getDb(), now + 3600)).toBe(1);
    expect(await counts()).toMatchObject({ cases: 2, messages: 3 });
  });
});
