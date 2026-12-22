// docs/cases.md: in an inbox with cases on, each customer request is a case.
// What received mail does to cases, and what deleting mail leaves behind.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { blocklist } from "../db/blocklist.schema";
import { caseMessages, casePending, cases } from "../db/cases.schema";
import { emails } from "../db/emails.schema";
import { mailboxMessageState } from "../db/mailbox-message-state.schema";
import { rules } from "../db/rules.schema";
import {
  isAutoResponse,
  oweStoredMessageCase,
  recordCaseInbound,
  repairMissingCases,
} from "../lib/cases/inbound";
import { citedCaseSql } from "../lib/cases/match";
import { deleteEmailWithAttachments } from "../lib/delete-email";
import { MAX_IMPORTED_BODY_CHARS } from "../lib/inbound/store-received";
import { purgeBlockedMail } from "../lib/purge-blocked";
import { setSpamFilterEnabled, trainMessage } from "../lib/spam/filter";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";
import {
  INBOX,
  NOTHING,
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
  storedMail,
  type Mail,
} from "./cases-fixtures";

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
    expect(await counts()).toEqual({
      cases: 1,
      messages: 1,
      events: 1,
      pending: 0,
    });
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
      // Once for the one message.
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
    const now = nowSeconds();
    // Junk never waits for a case either: the hourly repair gives one to
    // every message it finds waiting, so a handler that stopped before
    // filing the message would leave junk with a case.
    await bindings.DB.exec(
      "CREATE TRIGGER never_waits BEFORE INSERT ON case_pending BEGIN SELECT RAISE(ABORT, 'junk does not wait for a case'); END",
    );
    try {
      await deliver({
        messageId: "junk-score@example.com",
        headers: ["X-Spam-Score: 9"],
      });
      expect(await storedMail()).toBe(1);
      expect(await counts()).toEqual(NOTHING);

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
    } finally {
      await bindings.DB.exec("DROP TRIGGER never_waits");
    }
    expect(await storedMail()).toBe(2);
    expect(await counts()).toEqual(NOTHING);
    const filed = await getDb()
      .select({ spamAt: mailboxMessageState.spamAt })
      .from(mailboxMessageState);
    expect(filed).toHaveLength(2);
    for (const { spamAt } of filed) expect(spamAt).not.toBeNull();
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
    expect(await storedMail()).toBe(3);
    expect(await counts()).toEqual({
      cases: 1,
      messages: 1,
      events: 1,
      pending: 0,
    });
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
    expect(await storedMail()).toBe(3);
    expect(await counts()).toEqual({
      cases: 1,
      messages: 2,
      events: 1,
      pending: 0,
    });
  });

  it("reads an automatic-answer header that says no, or carries a comment", () => {
    // A contact form or a mail client stating that it is not an auto-reply.
    expect(isAutoResponse({ "X-Autoreply": "no" })).toBe(false);
    expect(isAutoResponse({ "x-autorespond": "False" })).toBe(false);
    expect(isAutoResponse({ "X-Autoreply": "yes" })).toBe(true);
    // RFC 5322 comments are allowed in both.
    expect(
      isAutoResponse({ "Auto-Submitted": "auto-replied (vacation)" }),
    ).toBe(true);
    expect(isAutoResponse({ "Return-Path": "<> (bounce)" })).toBe(true);
    expect(
      isAutoResponse({ "Auto-Submitted": "auto-replied (out \\) of office)" }),
    ).toBe(true);
    expect(isAutoResponse({ "Auto-Submitted": "auto-generated" })).toBe(false);
    // An empty header says nothing either way.
    expect(isAutoResponse({ "X-Autoreply": "" })).toBe(false);
  });

  it("gives no case to a message that is gone or filed as junk by the time it is recorded", async () => {
    await inbox(INBOX);
    await deliver({ messageId: "first@example.com" });
    const first = (await caseOf("first@example.com"))!.case;
    const now = nowSeconds();
    const record = (emailId: string, citedIds: string[]) =>
      recordCaseInbound(getDb(), {
        inbox: INBOX,
        emailId,
        citedIds,
        receivedAt: now,
        now,
        autoResponse: false,
      });

    // Deleted between being read and being recorded: nothing is written,
    // as new mail or as an answer in an existing case.
    expect(await record("deleted-meanwhile", [])).toBeNull();
    expect(await record("deleted-meanwhile", ["first@example.com"])).toBeNull();

    // Filed as junk in between.
    await getDb().insert(emails).values({
      id: "junk-meanwhile",
      personId: "p1",
      recipient: INBOX,
      subject: "junk",
      messageId: "<junk-meanwhile@example.com>",
      receivedAt: now,
      createdAt: now,
    });
    await getDb().insert(mailboxMessageState).values({
      inbox: INBOX,
      messageKind: "received",
      messageId: "junk-meanwhile",
      spamAt: now,
      updatedAt: now,
    });
    expect(await record("junk-meanwhile", ["first@example.com"])).toBeNull();

    expect((await caseOf("first@example.com"))!.case).toEqual(first);
    expect(await counts()).toEqual({
      cases: 1,
      messages: 1,
      events: 1,
      pending: 0,
    });
  });

  it("finds the cited case by index lookups, starting from the cited ids", async () => {
    const plan = await getDb().all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN
          SELECT ${citedCaseSql(INBOX, ["first@example.com"])} AS case_id`,
    );
    const steps = plan.map((row) => row.detail);
    // A case message is looked up by the message it belongs to. Read by its
    // kind alone, every reply would walk every message of every case.
    const memberships = steps.filter((step) => / cm /.test(step));
    expect(memberships).toHaveLength(3);
    for (const step of memberships) expect(step).toContain("message_id=?");
    // Mail is found by its Message-ID, never by reading an inbox's mail.
    for (const step of steps.filter((step) => / (e|se|jc) /.test(step))) {
      expect(step).toMatch(/\((message_id|jmap_content_id)=\?/);
    }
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
    const firstId = await emailIdOf("first@example.com");
    const secondId = await emailIdOf("second@example.com");
    // Both arrived within the test's second: give them times a day apart.
    const at = (emailId: string, messageAt: number) =>
      getDb()
        .update(caseMessages)
        .set({ messageAt })
        .where(eq(caseMessages.messageId, emailId));
    await at(firstId, 1000);
    await at(secondId, 90_000);
    await getDb().update(cases).set({ lastMessageAt: 90_000 });

    // The newest goes: the case shows the time of the one it still has.
    await deleteEmailWithAttachments(getDb(), bindings.R2, secondId, admin);
    expect(await counts()).toMatchObject({ cases: 1, messages: 1 });
    expect((await getDb().select().from(cases))[0]!.lastMessageAt).toBe(1000);

    await deleteEmailWithAttachments(getDb(), bindings.R2, firstId, admin);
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

describe("support cases: live mail a mailbox import stored first", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDb);

  /** Stores a message as the import does, then meets it as the live sync does. */
  async function importedThenSeenLive(
    mail: Mail,
    options: { receivedAt?: number; seenAs?: string } = {},
  ) {
    const gmailId = `g-${mail.messageId}`;
    const parsed = await deliverHistorical(
      mail,
      options.receivedAt ?? nowSeconds() - 60,
      gmailId,
    );
    const seen = () =>
      emailIdOf(mail.messageId).then((emailId) =>
        oweStoredMessageCase(getDb(), {
          emailId,
          inbox: INBOX,
          provider: { kind: "gmail", id: options.seenAs ?? gmailId },
          parsed,
          now: nowSeconds(),
        }),
      );
    await seen();
    return seen;
  }

  it("gets its case, unless it is not owed one or the inbox would file it as junk", async () => {
    await inbox(INBOX, { casesSince: 1000, spamThreshold: 5 });
    const one = { cases: 1, messages: 1, events: 1, pending: 0 };

    const seenAgain = await importedThenSeenLive({
      messageId: "request@example.com",
    });
    expect((await caseOf("request@example.com"))!.case).toMatchObject({
      status: "open",
      revision: 1,
    });
    expect(await counts()).toEqual(one);
    await seenAgain();
    expect(await counts()).toEqual(one);

    // Over the inbox's spam threshold, which history is not held to.
    await importedThenSeenLive({
      messageId: "spam@example.com",
      headers: ["X-Spam-Score: 9"],
    });
    // Received before cases were turned on.
    await importedThenSeenLive(
      { messageId: "old@example.com" },
      { receivedAt: 500 },
    );
    // Stored from elsewhere under the same Message-ID: not the mailbox's.
    await importedThenSeenLive(
      { messageId: "elsewhere@example.com" },
      { seenAs: "g-another-message" },
    );
    // A rule would file it as junk: one that reads the learning filter's
    // score, which the import does not store.
    const now = nowSeconds();
    const rule = (
      id: string,
      position: number,
      values: Pick<typeof rules.$inferInsert, "conditions" | "actions"> & {
        stopProcessing?: number;
      },
    ) =>
      getDb()
        .insert(rules)
        .values({
          id,
          name: id,
          inbox: INBOX,
          trigger: "message.received",
          position,
          stopProcessing: 0,
          enabled: 1,
          matchCount: 0,
          createdAt: now,
          updatedAt: now,
          ...values,
        });
    const pills = {
      fromAddress: "bob@spam.example",
      subject: "Cheap pills",
      bodyText: "buy cheap pills discount pharmacy offer now",
    };
    const invoice = {
      fromAddress: "carol@customer.example",
      subject: "Invoice question",
      bodyText: "could you resend the invoice for our account please",
    };
    await setSpamFilterEnabled(getDb(), INBOX, true);
    for (let i = 0; i < 20; i++) {
      for (const [label, message] of [
        ["spam", pills],
        ["ham", invoice],
      ] as const) {
        await trainMessage(getDb(), {
          inbox: INBOX,
          emailId: `${label}-${i}`,
          label,
          userId: "u1",
          message: { ...message, bodyHtml: null, hasAttachments: false },
        });
      }
    }
    await rule("filter-rule", 1, {
      conditions: [{ field: "spam_probability", operator: "gte", value: 0.9 }],
      actions: [{ type: "mark_spam" }],
    });
    await importedThenSeenLive({
      messageId: "pills@spam.example",
      from: pills.fromAddress,
      subject: pills.subject,
      body: pills.bodyText,
    });
    // Or any other rule.
    await rule("junk-rule", 2, {
      conditions: [],
      actions: [{ type: "mark_spam" }],
    });
    await importedThenSeenLive({ messageId: "ruled@example.com" });
    expect(await storedMail()).toBe(6);
    expect(await counts()).toEqual(one);

    // The rules read the message whole, as they do for live mail: an import
    // stores only the start of a long body, and the words that keep this
    // one from the junk rule come after it.
    await rule("keep-rule", 0, {
      conditions: [
        { field: "body", operator: "contains", value: "order-ref-7741" },
      ],
      actions: [{ type: "archive" }],
      stopProcessing: 1,
    });
    const longBody = [
      ...Array<string>(26_000).fill("lorem ipsum"),
      "order-ref-7741",
    ].join("\r\n");
    expect(longBody.indexOf("order-ref-7741")).toBeGreaterThan(
      MAX_IMPORTED_BODY_CHARS,
    );
    await importedThenSeenLive({
      messageId: "long@example.com",
      body: longBody,
    });
    expect(await caseOf("long@example.com")).not.toBeNull();
    const two = { cases: 2, messages: 2, events: 2, pending: 0 };
    expect(await counts()).toEqual(two);
    await getDb().delete(rules).where(eq(rules.id, "keep-rule"));

    // And the score keeps mail from a rule, as it does for live mail.
    await rule("ham-rule", 0, {
      conditions: [{ field: "spam_probability", operator: "lte", value: 0.5 }],
      actions: [{ type: "archive" }],
      stopProcessing: 1,
    });
    await importedThenSeenLive({
      messageId: "invoice@customer.example",
      from: invoice.fromAddress,
      subject: invoice.subject,
      body: invoice.bodyText,
    });
    expect(await caseOf("invoice@customer.example")).not.toBeNull();
    expect(await counts()).toEqual({
      cases: 3,
      messages: 3,
      events: 3,
      pending: 0,
    });
    // The case is decided without a rule running: nothing is filed.
    expect(await getDb().select().from(mailboxMessageState)).toHaveLength(0);
  });

  it("leaves the message to the next sync when the inbox's rules cannot be read", async () => {
    await inbox(INBOX, { casesSince: 1000 });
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
    const parsed = await deliverHistorical(
      { messageId: "unread-rules@example.com" },
      now - 60,
      "g-unread-rules",
    );
    const seen = async () =>
      oweStoredMessageCase(getDb(), {
        emailId: await emailIdOf("unread-rules@example.com"),
        inbox: INBOX,
        provider: { kind: "gmail", id: "g-unread-rules" },
        parsed,
        now: nowSeconds(),
      });

    // The sync stops at a message that throws and meets it again at its
    // next run. Deciding without the rules would give junk a case for good.
    await bindings.DB.exec("ALTER TABLE rules RENAME TO rules_away");
    try {
      await expect(seen()).rejects.toThrow();
    } finally {
      await bindings.DB.exec("ALTER TABLE rules_away RENAME TO rules");
    }
    expect(await counts()).toEqual(NOTHING);

    await seen();
    expect(await counts()).toEqual(NOTHING);
  });
});

describe("support cases: hourly repair", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDb);

  it("decides the messages the handler stored and did not finish, once", async () => {
    const now = nowSeconds();
    const minutes = (n: number) => now - n * 60;
    await inbox(INBOX);
    await inbox(PLAIN_INBOX, { casesSince: null });

    // The handler stores a message and cannot record its case.
    await bindings.DB.exec(
      "CREATE TRIGGER cases_down BEFORE INSERT ON cases BEGIN SELECT RAISE(ABORT, 'cases are down'); END",
    );
    try {
      await deliver({ messageId: "crashed@example.com" });
    } finally {
      await bindings.DB.exec("DROP TRIGGER cases_down");
    }
    expect(await storedMail()).toBe(1);
    expect(await counts()).toEqual({ ...NOTHING, pending: 1 });
    // Still within the handler's time: left alone.
    expect(await repairMissingCases(getDb(), nowSeconds() + 60)).toBe(0);
    expect(await counts()).toEqual({ ...NOTHING, pending: 1 });
    await getDb().delete(emails);

    // The same state, older, in every variant.
    const stored = async (
      id: string,
      receivedAt: number,
      extra: Partial<typeof emails.$inferInsert> = {},
    ) => {
      await getDb()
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
      await getDb()
        .insert(casePending)
        .values({ emailId: id, createdAt: receivedAt });
    };
    await stored("missed", minutes(20));
    await stored("missed-reply", minutes(15), {
      inReplyTo: "<missed@example.com>",
    });
    await stored("in-flight", minutes(1));
    // None of these is owed a case: they only stop waiting for one.
    await stored("vacation", minutes(20), {
      rawHeaders: JSON.stringify({ "auto-submitted": "auto-replied" }),
    });
    await stored("cases-off", minutes(20), { recipient: PLAIN_INBOX });
    await stored("junk", minutes(20));
    await getDb().insert(mailboxMessageState).values({
      inbox: INBOX,
      messageKind: "received",
      messageId: "junk",
      spamAt: now,
      updatedAt: now,
    });
    // A rule added since the mail arrived does not reach back: the inbox's
    // junk policy let these messages through when they came in.
    await getDb()
      .insert(rules)
      .values({
        id: "added-since",
        name: "added-since",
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
    expect(await counts()).toMatchObject({ cases: 1, messages: 2, pending: 1 });

    expect(await repairMissingCases(getDb(), now)).toBe(0);
    expect((await getDb().select().from(cases))[0]!.revision).toBe(2);

    // Ten minutes on, the message that was still in flight has its case.
    expect(await repairMissingCases(getDb(), now + 600)).toBe(1);
    expect(await counts()).toMatchObject({ cases: 2, messages: 3, pending: 0 });
  });

  it("decides waiting mail in the order it answers itself, and counts every message", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const waiting = async (
      id: string,
      receivedAt: number,
      cites?: string,
      tries = 0,
    ) => {
      await getDb()
        .insert(emails)
        .values({
          id,
          personId: "p1",
          recipient: INBOX,
          subject: id,
          rawHeaders: "{}",
          messageId: `<${id}@example.com>`,
          inReplyTo: cites ? `<${cites}@example.com>` : null,
          receivedAt,
          createdAt: receivedAt,
        });
      await getDb()
        .insert(casePending)
        .values({ emailId: id, createdAt: now - 60, tries });
    };
    // A request and three follow-ups, each answering the one before, taken
    // out of Junk a minute ago with more mail than is decided at once.
    await waiting("request", now - 500);
    await waiting("more-1", now - 400, "request");
    await waiting("more-2", now - 300, "more-1");
    await waiting("more-3", now - 200, "more-2");
    // Then the customer writes again.
    await deliver({
      messageId: "latest@example.com",
      inReplyTo: "more-3@example.com",
    });
    // Too long a chain to decide at once: nothing is decided out of order.
    expect(await counts()).toMatchObject({ cases: 0, pending: 5 });

    // Two messages that cite each other, and an answer the queue puts
    // ahead of its request, which failed once.
    await waiting("loop-a", now - 150, "loop-b");
    await waiting("loop-b", now - 140, "loop-a");
    await waiting("late-request", now - 120, undefined, 1);
    await waiting("early-answer", now - 110, "late-request");

    expect(await repairMissingCases(getDb(), now + 3600)).toBe(9);
    expect(await counts()).toMatchObject({ cases: 3, messages: 9, pending: 0 });
    const thread = (await caseOf("request@example.com"))!.case.id;
    for (const id of ["more-1", "more-2", "more-3", "latest"]) {
      expect((await caseOf(`${id}@example.com`))!.case.id).toBe(thread);
    }
    expect((await caseOf("loop-a@example.com"))!.case.id).toBe(
      (await caseOf("loop-b@example.com"))!.case.id,
    );
    expect((await caseOf("early-answer@example.com"))!.case.id).toBe(
      (await caseOf("late-request@example.com"))!.case.id,
    );
  });

  it("does not decide a reply before a nearer message it cites that still waits", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const waiting = async (
      id: string,
      receivedAt: number,
      extra: Partial<typeof emails.$inferInsert> = {},
    ) => {
      await getDb()
        .insert(emails)
        .values({
          id,
          personId: "p1",
          recipient: INBOX,
          subject: id,
          rawHeaders: "{}",
          messageId: `<${id}@example.com>`,
          receivedAt,
          createdAt: receivedAt,
          ...extra,
        });
      await getDb()
        .insert(casePending)
        .values({ emailId: id, createdAt: now - 60 });
    };
    // Two requests, each with its case, and a follow-up to the second that
    // still waits for its own.
    await deliver({ messageId: "first@example.com" });
    await deliver({ messageId: "second@example.com", from: "bob@example.com" });
    await waiting("follow-up", now - 100, {
      inReplyTo: "<second@example.com>",
    });
    // The answer to the follow-up cites the first request too.
    await deliver({
      messageId: "latest@example.com",
      inReplyTo: "follow-up@example.com",
      references: ["first@example.com", "follow-up@example.com"],
    });
    const second = (await caseOf("second@example.com"))!.case.id;
    expect((await caseOf("follow-up@example.com"))!.case.id).toBe(second);
    expect((await caseOf("latest@example.com"))!.case.id).toBe(second);

    // A reply that cites two waiting messages: the nearer is an automatic
    // answer to nothing known, which gets no case, and the other a request.
    await waiting("request", now - 90);
    await waiting("vacation", now - 80, {
      rawHeaders: JSON.stringify({ "auto-submitted": "auto-replied" }),
    });
    await deliver({
      messageId: "reply@example.com",
      inReplyTo: "vacation@example.com",
      references: ["request@example.com", "vacation@example.com"],
    });
    await repairMissingCases(getDb(), now + 3600);
    expect((await caseOf("reply@example.com"))!.case.id).toBe(
      (await caseOf("request@example.com"))!.case.id,
    );
    expect(await counts()).toMatchObject({ cases: 3, pending: 0 });
  });

  it("gives the case it opens the owner and the snooze a rule asked for meanwhile", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const { userId } = await createTestUser();
    await getDb()
      .insert(rules)
      .values({
        id: "triage",
        name: "triage",
        inbox: INBOX,
        trigger: "message.received",
        conditions: [],
        actions: [
          { type: "assign", userId },
          { type: "snooze", hours: 48 },
        ],
        position: 0,
        stopProcessing: 0,
        enabled: 1,
        matchCount: 0,
        createdAt: now,
        updatedAt: now,
      });
    // The case cannot be recorded, before the rules or after them.
    await bindings.DB.exec(
      "CREATE TRIGGER cases_down BEFORE INSERT ON cases BEGIN SELECT RAISE(ABORT, 'cases are down'); END",
    );
    try {
      await deliver({ messageId: "request@example.com" });
    } finally {
      await bindings.DB.exec("DROP TRIGGER cases_down");
    }
    expect(await counts()).toEqual({ ...NOTHING, pending: 1 });

    expect(await repairMissingCases(getDb(), nowSeconds() + 3600)).toBe(1);
    const found = (await caseOf("request@example.com"))!;
    expect(found.case.assignedUserId).toBe(userId);
    expect(found.case.snoozedUntil).toBeGreaterThan(now + 47 * 3600);
    expect(await eventsOf(found.case.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "assigned",
          toValue: userId,
          origin: "rule",
        }),
        expect.objectContaining({ type: "snoozed", origin: "rule" }),
      ]),
    );
    // A second run finds nothing left to decide.
    expect(await repairMissingCases(getDb(), nowSeconds() + 7200)).toBe(0);
    expect(await counts()).toMatchObject({ cases: 1, events: 3, pending: 0 });
  });

  it("gives a case opened after the rules ran what they asked for, at once", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const { userId } = await createTestUser();
    await getDb()
      .insert(rules)
      .values({
        id: "junk-and-assign",
        name: "junk-and-assign",
        inbox: INBOX,
        trigger: "message.received",
        conditions: [],
        actions: [{ type: "mark_spam" }, { type: "assign", userId }],
        position: 0,
        stopProcessing: 0,
        enabled: 1,
        matchCount: 0,
        createdAt: now,
        updatedAt: now,
      });
    // The rule cannot file the message as junk, so it is owed a case after
    // all, decided once the rules have run.
    await bindings.DB.exec(
      "CREATE TRIGGER junk_down BEFORE INSERT ON mailbox_message_state WHEN NEW.spam_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'junk is down'); END",
    );
    try {
      await deliver({ messageId: "request@example.com" });
    } finally {
      await bindings.DB.exec("DROP TRIGGER junk_down");
    }
    const found = (await caseOf("request@example.com"))!;
    expect(found.case.assignedUserId).toBe(userId);
    expect(await eventsOf(found.case.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "assigned", origin: "rule" }),
      ]),
    );
    expect(await counts()).toMatchObject({ cases: 1, pending: 0 });
  });

  it("leaves mail it could neither file as junk nor give a case to the hourly job", async () => {
    await inbox(INBOX, { spamThreshold: 5 });
    await bindings.DB.exec(
      "CREATE TRIGGER junk_down BEFORE INSERT ON mailbox_message_state WHEN NEW.spam_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'junk is down'); END",
    );
    await bindings.DB.exec(
      "CREATE TRIGGER cases_down BEFORE INSERT ON cases BEGIN SELECT RAISE(ABORT, 'cases are down'); END",
    );
    try {
      await deliver({
        messageId: "request@example.com",
        headers: ["X-Spam-Score: 9"],
      });
    } finally {
      await bindings.DB.exec("DROP TRIGGER junk_down");
      await bindings.DB.exec("DROP TRIGGER cases_down");
    }
    // Not in Junk, so owed a case, and noted as such.
    expect(await counts()).toEqual({ ...NOTHING, pending: 1 });
    expect(await repairMissingCases(getDb(), nowSeconds() + 3600)).toBe(1);
    expect((await caseOf("request@example.com"))!.case.status).toBe("open");
  });

  it("does not leave a message that failed once behind newer mail", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const waiting = async (id: string, createdAt: number, tries = 0) => {
      await getDb()
        .insert(emails)
        .values({
          id,
          personId: "p1",
          recipient: INBOX,
          subject: id,
          rawHeaders: "{}",
          messageId: `<${id}@example.com>`,
          receivedAt: createdAt,
          createdAt,
        });
      await getDb()
        .insert(casePending)
        .values({ emailId: id, createdAt, tries });
    };
    await waiting("failed-once", now - 3 * 3600, 1);
    // A full run's worth of newer mail that has not been tried yet.
    for (let i = 0; i < 25; i++) await waiting(`newer-${i}`, now - 1200 - i);

    expect(await repairMissingCases(getDb(), now)).toBe(25);

    const members = await getDb()
      .select({ messageId: caseMessages.messageId })
      .from(caseMessages);
    expect(members.map((row) => row.messageId)).toContain("failed-once");
    expect(await counts()).toMatchObject({ cases: 25, pending: 1 });
  });

  it("does not let messages that keep failing hold up the others", async () => {
    const now = nowSeconds();
    await inbox(INBOX);
    const waiting = async (id: string, createdAt: number) => {
      await getDb()
        .insert(emails)
        .values({
          id,
          personId: "p1",
          recipient: INBOX,
          subject: id,
          rawHeaders: "{}",
          messageId: `<${id}@example.com>`,
          receivedAt: createdAt,
          createdAt,
        });
      await getDb().insert(casePending).values({ emailId: id, createdAt });
    };
    // A full run's worth of messages whose case cannot be recorded, ahead
    // of one that is fine.
    for (let i = 0; i < 25; i++) await waiting(`failing-${i}`, now - 2700 - i);
    await waiting("fine", now - 1200);
    await bindings.DB.exec(
      "CREATE TRIGGER failing BEFORE INSERT ON case_messages WHEN NEW.message_id LIKE 'failing-%' BEGIN SELECT RAISE(ABORT, 'cannot be recorded'); END",
    );
    try {
      expect(await repairMissingCases(getDb(), now)).toBe(0);
      expect(await repairMissingCases(getDb(), now)).toBe(1);
    } finally {
      await bindings.DB.exec("DROP TRIGGER failing");
    }
    const members = await getDb()
      .select({ messageId: caseMessages.messageId })
      .from(caseMessages);
    expect(members.map((row) => row.messageId)).toEqual(["fine"]);
    expect(await counts()).toMatchObject({ cases: 1, pending: 25 });
  });
});
