// docs/cases.md: a teammate's reply joins the case of what it answers, and
// sets the case's status once it is really delivered.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { caseMessages, cases, type CaseStatus } from "../db/cases.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { apiKeyActor, ruleActor, userActor } from "../lib/audit/actors";
import { runWithAudit, type AuditActor } from "../lib/audit/context";
import type {
  EmailSender,
  SendEmailParams,
  SendEmailResult,
} from "../lib/email-sender";
import { caseReplyJoinSql } from "../lib/cases/reply";
import { insertSentRowReplacingEcho } from "../lib/direct-send";
import { parseRawEmail } from "../lib/email-parser";
import { mirrorSentMessage } from "../lib/gmail/sync";
import { attemptOutboxRow } from "../lib/outbox";
import {
  replyToEmail,
  type ReplyEmailFailure,
  type ReplyEmailSuccess,
} from "../lib/send-email";
import { setSendingPaused } from "../lib/sending-controls";
import {
  INBOX,
  bindings,
  caseOf,
  deliver,
  emailIdOf,
  eventsOf,
  inbox,
  nowSeconds,
} from "./cases-fixtures";
import {
  applyMigrations,
  authFetch,
  buildSendForm,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";

const OTHER_INBOX = "billing@postyard.test";
const JANE = { id: "jane", email: "jane@postyard.test" };
const web = userActor(JANE);
const api = apiKeyActor(JANE, { id: "key-1", prefix: "sk_1234" });

/** A provider that answers `results` in turn, then accepts. */
function provider(...results: SendEmailResult[]) {
  const calls: SendEmailParams[] = [];
  const sender: EmailSender = {
    provider: "none" as const,
    async send(params: SendEmailParams) {
      calls.push(params);
      return results.shift() ?? { id: `provider-${calls.length}`, error: null };
    },
    maxAttachmentBytes: () => 25 * 1024 * 1024,
    maxMessageBytes: () => 25 * 1024 * 1024,
  };
  return sender;
}

const TRY_LATER: SendEmailResult = {
  id: null,
  error: { message: "try later", transient: true },
};
const REFUSED: SendEmailResult = {
  id: null,
  error: { message: "no such mailbox", transient: false },
};

type ReplyOptions = {
  as?: AuditActor;
  sender?: EmailSender;
  from?: string;
  case?: { status: CaseStatus; revision?: number };
};

/** Answers a received message. Returns the reply's `sent_emails.id`. */
async function reply(messageId: string, options: ReplyOptions = {}) {
  const emailId = await emailIdOf(messageId);
  const result = await runWithAudit(options.as ?? web, () =>
    replyToEmail({
      db: getDb(),
      env: bindings,
      emailId,
      payload: {
        fromAddress: options.from ?? INBOX,
        bodyHtml: "<p>thanks</p>",
        ...(options.case ? { case: options.case } : {}),
      },
      files: [],
      allowed: { isAdmin: true },
      sender: options.sender ?? provider(),
    }),
  );
  if (!result.ok) {
    throw new Error(`reply failed: ${(result as ReplyEmailFailure).code}`);
  }
  return (result as ReplyEmailSuccess).id;
}

/** Sends a held or retrying reply now. */
async function deliverHeld(sentEmailId: string, sender = provider()) {
  const [row] = await getDb()
    .select({ id: outboxEmails.id })
    .from(outboxEmails)
    .where(eq(outboxEmails.sentEmailId, sentEmailId));
  await getDb()
    .update(outboxEmails)
    .set({ nextRetryAt: nowSeconds() - 1 })
    .where(eq(outboxEmails.id, row!.id));
  return attemptOutboxRow(getDb(), bindings, sender, row!.id);
}

const theCase = async (messageId = "request@example.com") =>
  (await caseOf(messageId))!.case;

async function membership(sentEmailId: string) {
  const [row] = await getDb()
    .select()
    .from(caseMessages)
    .where(eq(caseMessages.messageId, sentEmailId));
  return row ?? null;
}

/** The case's history, as `type from>to origin`. */
async function history(caseId: string) {
  return (await eventsOf(caseId)).map(
    (event) =>
      `${event.type} ${event.fromValue ?? ""}>${event.toValue ?? ""} ${event.origin}`,
  );
}

describe("support cases: replies", () => {
  let apiKey: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDb();
    await inbox(INBOX);
    await getDb()
      .insert(senderIdentities)
      .values({ email: OTHER_INBOX, createdAt: 1, updatedAt: 1 });
    ({ apiKey } = await createTestUser({ id: JANE.id, email: JANE.email }));
    await deliver({ messageId: "request@example.com" });
  });

  it("the reply route takes the status to set", async () => {
    const emailId = await emailIdOf("request@example.com");
    const send = (payload: Record<string, unknown>) =>
      authFetch(`/api/send/reply/${emailId}`, {
        apiKey,
        method: "POST",
        body: buildSendForm({
          fromAddress: INBOX,
          bodyHtml: "<p>thanks</p>",
          ...payload,
        }),
      });

    expect((await send({ case: { status: "closed" } })).status).toBe(400);
    expect((await theCase()).status).toBe("open");

    // Held by the send pause, so that the test can deliver it itself.
    await setSendingPaused(getDb(), true);
    const res = await send({ case: { status: "done", revision: 1 } });
    expect(res.status).toBe(201);
    const sent = (await res.json()) as { id: string; status: string };
    expect(await membership(sent.id)).toMatchObject({
      origin: "api",
      actorUserId: JANE.id,
      statusAfterSend: "done",
      revisionSeen: 1,
    });
    expect(sent.status).toBe("retrying");
    expect((await theCase()).status).toBe("open");
    await setSendingPaused(getDb(), false);
    expect(await deliverHeld(sent.id)).toBe("sent");
    expect((await theCase()).status).toBe("done");
  });

  it("sets the case waiting, or what the sender chose, and keeps its owner", async () => {
    const snoozedUntil = nowSeconds() + 3600;
    const { id } = await theCase();
    await getDb()
      .update(cases)
      .set({ assignedUserId: JANE.id, snoozedUntil })
      .where(eq(cases.id, id));

    const first = await reply("request@example.com");
    expect(await theCase()).toMatchObject({
      status: "waiting",
      assignedUserId: JANE.id,
      snoozedUntil,
      revision: 1,
    });
    expect(await membership(first)).toMatchObject({
      caseId: id,
      origin: "web",
      actorUserId: JANE.id,
      statusAfterSend: "waiting",
      revisionSeen: 1,
    });
    expect((await membership(first))!.settledAt).not.toBeNull();

    // The customer answers our reply, citing only it: the reply is part of
    // the case, so the answer is too. The next reply resolves the case.
    const [sent] = await getDb()
      .select({ messageId: sentEmails.messageId })
      .from(sentEmails)
      .where(eq(sentEmails.id, first));
    await deliver({
      messageId: "more@example.com",
      inReplyTo: sent!.messageId!.replace(/^<|>$/g, ""),
    });
    expect((await caseOf("more@example.com"))!.case.id).toBe(id);
    await getDb().update(cases).set({ snoozedUntil }).where(eq(cases.id, id));
    await reply("more@example.com", { case: { status: "done" } });
    expect(await theCase()).toMatchObject({
      status: "done",
      assignedUserId: JANE.id,
      snoozedUntil: null,
    });

    // "Still on it": a reply that keeps the case with the team.
    await deliver({
      messageId: "again@example.com",
      inReplyTo: "more@example.com",
    });
    await reply("again@example.com", { case: { status: "open" } });
    expect((await theCase()).status).toBe("open");

    expect(await history(id)).toEqual([
      "created >open customer",
      "replied open>waiting web",
      "customer_replied waiting>open customer",
      `unsnoozed ${snoozedUntil}> customer`,
      "replied open>done web",
      `unsnoozed ${snoozedUntil}> web`,
      "customer_replied done>open customer",
      "replied open>open web",
    ]);
  });

  it("changes nothing for an API key unless the call asks, and never for a rule", async () => {
    const { id } = await theCase();

    const plain = await reply("request@example.com", { as: api });
    expect((await theCase()).status).toBe("open");
    expect(await membership(plain)).toMatchObject({
      caseId: id,
      origin: "api",
      statusAfterSend: null,
    });

    await reply("request@example.com", {
      as: runAsRule,
      case: { status: "done" },
    });
    expect((await theCase()).status).toBe("open");

    await reply("request@example.com", {
      as: api,
      case: { status: "waiting" },
    });
    expect((await theCase()).status).toBe("waiting");

    expect(await history(id)).toEqual([
      "created >open customer",
      "replied open>open api",
      "replied open>open rule",
      "replied open>waiting api",
    ]);
  });

  it("joins no case from another address", async () => {
    const other = await reply("request@example.com", { from: OTHER_INBOX });
    expect(await membership(other)).toBeNull();
    expect(await theCase()).toMatchObject({ status: "open", revision: 1 });
  });

  it("changes nothing until the reply is delivered, and nothing if it never is", async () => {
    const { id } = await theCase();

    const retried = await reply("request@example.com", {
      sender: provider(TRY_LATER),
    });
    expect((await theCase()).status).toBe("open");
    expect(await membership(retried)).toMatchObject({
      caseId: id,
      statusAfterSend: "waiting",
      settledAt: null,
    });
    expect(await history(id)).toEqual(["created >open customer"]);

    // Refused for good at the next attempt: still nothing.
    expect(await deliverHeld(retried, provider(REFUSED))).toBe("failed");
    expect((await theCase()).status).toBe("open");
    expect((await membership(retried))!.settledAt).toBeNull();
    expect(await history(id)).toEqual(["created >open customer"]);
  });

  it("a held reply delivered after new customer mail leaves the case open", async () => {
    await setSendingPaused(getDb(), true);
    const held = await reply("request@example.com");
    expect((await theCase()).status).toBe("open");

    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    await setSendingPaused(getDb(), false);
    expect(await deliverHeld(held)).toBe("sent");

    const { id } = await theCase();
    expect(await theCase()).toMatchObject({ status: "open", revision: 2 });
    expect((await membership(held))!.settledAt).not.toBeNull();
    expect(await history(id)).toEqual([
      "created >open customer",
      "customer_replied open>open customer",
      "replied open>open web",
    ]);
  });

  it("a held reply delivered with no new mail sets the case waiting", async () => {
    await setSendingPaused(getDb(), true);
    const held = await reply("request@example.com");
    await setSendingPaused(getDb(), false);
    expect(await deliverHeld(held)).toBe("sent");
    expect((await theCase()).status).toBe("waiting");
  });

  it("leaves the status to the reply accepted last, whichever is delivered last", async () => {
    const first = await reply("request@example.com", {
      sender: provider(TRY_LATER),
    });
    await reply("request@example.com", { case: { status: "done" } });
    expect((await theCase()).status).toBe("done");

    expect(await deliverHeld(first)).toBe("sent");
    expect((await theCase()).status).toBe("done");
    expect(await history((await theCase()).id)).toEqual([
      "created >open customer",
      "replied open>done web",
      "replied done>done web",
    ]);
  });

  it("does not set the status for a sender who had not seen the latest mail", async () => {
    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    // The page showed revision 1; the case is at 2 by now.
    const stale = await reply("request@example.com", {
      case: { status: "done", revision: 1 },
    });
    expect(await theCase()).toMatchObject({ status: "open", revision: 2 });
    expect(await membership(stale)).toMatchObject({ revisionSeen: 1 });
  });
});

const runAsRule = ruleActor({ id: "rule-1", name: "Auto-reply" });

describe("support cases: replies written in the mailbox", () => {
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDb();
    await inbox(INBOX);
    await createTestUser({ id: JANE.id, email: JANE.email });
    await deliver({ messageId: "request@example.com" });
  });

  type SentCopy = {
    gmailId: string;
    inReplyTo: string;
    /** Seconds before now it was written; the sync's own time without it. */
    writtenAgo?: number;
    headers?: string[];
    historical?: boolean;
  };

  /** The sync meets a message in the mailbox's Sent folder. */
  async function mirrored(copy: SentCopy) {
    const date =
      copy.writtenAgo === undefined
        ? []
        : [
            `Date: ${new Date((nowSeconds() - copy.writtenAgo) * 1000).toUTCString()}`,
          ];
    const raw = [
      `From: Support <${INBOX}>`,
      "To: alice@example.com",
      ...date,
      `In-Reply-To: <${copy.inReplyTo}>`,
      `Message-ID: <${copy.gmailId}@postyard.test>`,
      "Subject: Re: request",
      ...(copy.headers ?? []),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "typed in Gmail",
    ].join("\r\n");
    const parsed = await parseRawEmail(new TextEncoder().encode(raw), {
      from: INBOX,
      to: "alice@example.com",
    });
    expect(
      await mirrorSentMessage(getDb(), {
        env: bindings,
        ids: { provider: "gmail", messageId: copy.gmailId, threadId: "t-1" },
        parsed,
        inbox: INBOX,
        internalDomains: ["postyard.test"],
        historical: copy.historical ?? false,
        cases: true,
      }),
    ).toBe(true);
    const [row] = await getDb()
      .select({ id: sentEmails.id })
      .from(sentEmails)
      .where(eq(sentEmails.gmailMessageId, copy.gmailId));
    return row!.id;
  }

  it("leaves the case waiting, unless the customer wrote since or the reply is automatic", async () => {
    const { id } = await theCase();

    const live = await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
    });
    expect((await theCase()).status).toBe("waiting");
    expect(await membership(live)).toMatchObject({
      caseId: id,
      origin: "mailbox",
      actorUserId: null,
    });

    // Written an hour ago and synced only now, after the customer's answer.
    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    const late = await mirrored({
      gmailId: "g-2",
      inReplyTo: "request@example.com",
      writtenAgo: 3600,
    });
    expect((await theCase()).status).toBe("open");
    expect(await membership(late)).toMatchObject({ caseId: id });

    // The mailbox's vacation notice.
    await mirrored({
      gmailId: "g-3",
      inReplyTo: "more@example.com",
      headers: ["Auto-Submitted: auto-replied"],
    });
    expect((await theCase()).status).toBe("open");

    // Old mail an import brings in is no reply to the case as it is now.
    const imported = await mirrored({
      gmailId: "g-4",
      inReplyTo: "more@example.com",
      historical: true,
    });
    expect(await membership(imported)).toBeNull();

    expect(await history(id)).toEqual([
      "created >open customer",
      "replied open>waiting mailbox",
      "customer_replied waiting>open customer",
      "replied open>open mailbox",
      "replied open>open mailbox",
    ]);
  });

  it("counts our own reply once when the sync mirrored it first", async () => {
    const { id } = await theCase();
    await mirrored({ gmailId: "g-1", inReplyTo: "request@example.com" });
    expect((await theCase()).status).toBe("waiting");

    // The send that produced that Sent copy now writes its own row.
    const now = nowSeconds();
    const gmail: EmailSender = { ...provider(), provider: "gmail" as const };
    await insertSentRowReplacingEcho(
      getDb(),
      bindings,
      gmail,
      {
        id: "our-reply",
        fromAddress: INBOX,
        toAddress: "alice@example.com",
        subject: "Re: request",
        messageId: "<g-1@postyard.test>",
        gmailMessageId: "g-1",
        status: "sent",
        sentAt: now,
        createdAt: now,
      },
      caseReplyJoinSql({
        sentEmailId: "our-reply",
        fromAddress: INBOX,
        answers: {
          kind: "received",
          id: await emailIdOf("request@example.com"),
        },
        origin: "web",
        actorUserId: JANE.id,
        statusAfterSend: "done",
        revisionSeen: 1,
        sentAt: now,
        now,
      }),
    );

    expect(await getDb().select().from(sentEmails)).toHaveLength(1);
    const members = await getDb()
      .select({
        messageId: caseMessages.messageId,
        origin: caseMessages.origin,
      })
      .from(caseMessages)
      .where(eq(caseMessages.messageKind, "sent"));
    expect(members).toEqual([{ messageId: "our-reply", origin: "web" }]);
    expect((await theCase()).status).toBe("done");
    expect(await history(id)).toEqual([
      "created >open customer",
      "replied waiting>done web",
    ]);
  });
});
