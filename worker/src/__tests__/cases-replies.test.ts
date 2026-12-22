// docs/cases.md: a teammate's reply joins the case of what it answers, and
// sets the case's status once it is really delivered.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  caseEvents,
  caseMessages,
  cases,
  type CaseStatus,
} from "../db/cases.schema";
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
import { generateMessageId } from "../lib/message-id";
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
  deliverSynced,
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

  it("takes no revision the case had not reached when the reply was accepted", async () => {
    await setSendingPaused(getDb(), true);
    const held = await reply("request@example.com", {
      case: { status: "done", revision: 2 },
    });
    expect(await membership(held)).toMatchObject({ revisionSeen: 1 });

    // The customer's next message takes the case to the revision named.
    await deliver({
      messageId: "more@example.com",
      inReplyTo: "request@example.com",
    });
    await setSendingPaused(getDb(), false);
    expect(await deliverHeld(held)).toBe("sent");
    expect(await theCase()).toMatchObject({ status: "open", revision: 2 });
  });
});

const runAsRule = ruleActor({ id: "rule-1", name: "Auto-reply" });

describe("support cases: replies written in the mailbox", () => {
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDb();
    await inbox(INBOX);
    await createTestUser({ id: JANE.id, email: JANE.email });
    // The request reached the mailbox two hours ago.
    await deliverSynced({ messageId: "request@example.com" }, 7200);
  });

  type SentCopy = {
    gmailId: string;
    inReplyTo: string;
    /** Seconds before now it was written; the sync's own time without it. */
    writtenAgo?: number;
    headers?: string[];
    historical?: boolean;
    from?: string;
    /** Its Message-ID; one a mail client would write without it. */
    messageId?: string;
  };

  /** The sync meets a message in the mailbox's Sent folder. */
  async function sync(copy: SentCopy) {
    const date =
      copy.writtenAgo === undefined
        ? []
        : [
            `Date: ${new Date((nowSeconds() - copy.writtenAgo) * 1000).toUTCString()}`,
          ];
    const from = copy.from ?? INBOX;
    const raw = [
      `From: Support <${from}>`,
      "To: alice@example.com",
      ...date,
      `In-Reply-To: <${copy.inReplyTo}>`,
      `Message-ID: ${copy.messageId ?? `<${copy.gmailId}@mail.example.com>`}`,
      "Subject: Re: request",
      ...(copy.headers ?? []),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "typed in Gmail",
    ].join("\r\n");
    const parsed = await parseRawEmail(new TextEncoder().encode(raw), {
      from,
      to: "alice@example.com",
    });
    return mirrorSentMessage(getDb(), {
      env: bindings,
      ids: { provider: "gmail", messageId: copy.gmailId, threadId: "t-1" },
      parsed,
      inbox: INBOX,
      internalDomains: ["postyard.test"],
      historical: copy.historical ?? false,
      cases: true,
    });
  }

  const sentIdOf = async (gmailId: string) =>
    (
      await getDb()
        .select({ id: sentEmails.id })
        .from(sentEmails)
        .where(eq(sentEmails.gmailMessageId, gmailId))
    )[0]!.id;

  /** The sync stores a message of the Sent folder. Returns its row's id. */
  async function mirrored(copy: SentCopy) {
    expect(await sync(copy)).toBe(true);
    return sentIdOf(copy.gmailId);
  }

  it("leaves the case waiting, unless the customer wrote since or the reply is automatic", async () => {
    const { id } = await theCase();

    // Written 100 minutes ago, after the request reached the mailbox; the
    // sync brings both in only now.
    const live = await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 6000,
    });
    expect((await theCase()).status).toBe("waiting");
    expect(await membership(live)).toMatchObject({
      caseId: id,
      origin: "mailbox",
      actorUserId: null,
    });

    // Written an hour ago and synced only now, after the customer's answer
    // of 20 minutes ago.
    await deliverSynced(
      { messageId: "more@example.com", inReplyTo: "request@example.com" },
      1200,
    );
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

  it("does not take a machine's answer for the customer writing", async () => {
    // The customer's out-of-office, 10 minutes after the reply was written.
    await deliverSynced(
      {
        messageId: "away@example.com",
        inReplyTo: "request@example.com",
        headers: ["Auto-Submitted: auto-replied"],
      },
      600,
    );
    await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 1200,
    });
    expect((await theCase()).status).toBe("waiting");
  });

  it("keeps a status set by hand after the reply was written", async () => {
    const { id } = await theCase();
    const setByHand = async (status: CaseStatus, ago: number) => {
      const before = await theCase();
      await getDb()
        .update(cases)
        .set({ status, revision: before.revision + 1 })
        .where(eq(cases.id, id));
      await getDb()
        .insert(caseEvents)
        .values({
          caseId: id,
          type: "status_changed",
          fromValue: before.status,
          toValue: status,
          origin: "web",
          actorUserId: JANE.id,
          createdAt: nowSeconds() - ago,
        });
    };

    await setByHand("done", 600);
    await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 1200,
    });
    expect((await theCase()).status).toBe("done");

    // A reply written after the change is an answer to the case as it is.
    await mirrored({
      gmailId: "g-2",
      inReplyTo: "request@example.com",
      writtenAgo: 300,
    });
    expect((await theCase()).status).toBe("waiting");
  });

  it("does not take the status back from a reply accepted after it was written", async () => {
    await reply("request@example.com", { case: { status: "done" } });
    await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 1200,
    });
    expect((await theCase()).status).toBe("done");
    expect(await history((await theCase()).id)).toEqual([
      "created >open customer",
      "replied open>done web",
      "replied done>done mailbox",
    ]);
  });

  it("joins no case from an address that is not the inbox's", async () => {
    // Filed under this inbox only because its mailbox sent it.
    const other = await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      from: "someone@postyard.test",
    });
    expect(await membership(other)).toBeNull();
    expect((await theCase()).status).toBe("open");
  });

  it("joins no case once the inbox has cases off", async () => {
    await getDb()
      .update(senderIdentities)
      .set({ casesSince: null })
      .where(eq(senderIdentities.email, INBOX));

    const typed = await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
    });
    expect(await membership(typed)).toBeNull();
    const sent = await reply("request@example.com");
    expect(await membership(sent)).toBeNull();
    expect((await theCase()).status).toBe("open");
  });

  it("joins a reply the import stored first when the live sync meets it", async () => {
    const copy = {
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 1200,
    };
    const imported = await mirrored({ ...copy, historical: true });
    expect(await membership(imported)).toBeNull();

    expect(await sync(copy)).toBe(false);
    expect(await membership(imported)).toMatchObject({ origin: "mailbox" });
    expect((await theCase()).status).toBe("waiting");

    // A row Postyard's own send wrote is no reply typed in the mailbox.
    const now = nowSeconds();
    await getDb().insert(sentEmails).values({
      id: "our-own",
      fromAddress: INBOX,
      toAddress: "alice@example.com",
      subject: "Re: request",
      gmailMessageId: "g-2",
      resendId: "g-2",
      status: "sent",
      sentAt: now,
      createdAt: now,
    });
    expect(
      await sync({ gmailId: "g-2", inReplyTo: "request@example.com" }),
    ).toBe(false);
    expect(await membership("our-own")).toBeNull();
  });

  it("gives a reply joined at a later run the time its row was stored", async () => {
    // No Date header: the time of the run that stores it stands in.
    const copy = { gmailId: "g-1", inReplyTo: "request@example.com" };
    const stored = await mirrored({ ...copy, historical: true });
    // Stored an hour ago; the customer wrote again half an hour ago.
    const hourAgo = nowSeconds() - 3600;
    await getDb()
      .update(sentEmails)
      .set({ sentAt: hourAgo, createdAt: hourAgo })
      .where(eq(sentEmails.id, stored));
    await deliverSynced(
      { messageId: "more@example.com", inReplyTo: "request@example.com" },
      1800,
    );

    expect(await sync(copy)).toBe(false);
    expect(await membership(stored)).toMatchObject({
      origin: "mailbox",
      revisionSeen: null,
    });
    expect((await theCase()).status).toBe("open");
  });

  it("joins the row an import stored while the sync was storing its own", async () => {
    // The import's insert lands between the sync's read and its insert.
    await bindings.DB.exec(
      "CREATE TRIGGER import_first BEFORE INSERT ON sent_emails WHEN NEW.gmail_message_id = 'g-1' AND NEW.id <> 'imported' BEGIN INSERT INTO sent_emails (id, from_address, to_address, subject, status, gmail_message_id, sent_at, created_at) VALUES ('imported', NEW.from_address, NEW.to_address, NEW.subject, 'sent', NEW.gmail_message_id, NEW.sent_at, NEW.created_at); END",
    );
    try {
      expect(
        await sync({
          gmailId: "g-1",
          inReplyTo: "request@example.com",
          writtenAgo: 1200,
        }),
      ).toBe(false);
    } finally {
      await bindings.DB.exec("DROP TRIGGER import_first");
    }
    expect(await getDb().select().from(sentEmails)).toHaveLength(1);
    expect(await membership("imported")).toMatchObject({ origin: "mailbox" });
    expect((await theCase()).status).toBe("waiting");
  });

  it("stops at a reply whose case cannot be written, and joins it at the next run", async () => {
    const copy = {
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      writtenAgo: 1200,
    };
    await bindings.DB.exec(
      "CREATE TRIGGER no_reply_joins BEFORE INSERT ON case_messages WHEN NEW.message_kind = 'sent' BEGIN SELECT RAISE(ABORT, 'no reply joins'); END",
    );
    try {
      await expect(sync(copy)).rejects.toThrow();
    } finally {
      await bindings.DB.exec("DROP TRIGGER no_reply_joins");
    }
    // The row is stored all the same: the next run must not store it twice.
    const stored = await sentIdOf("g-1");
    expect(await membership(stored)).toBeNull();

    expect(await sync(copy)).toBe(false);
    expect(await getDb().select().from(sentEmails)).toHaveLength(1);
    expect(await membership(stored)).toMatchObject({ origin: "mailbox" });
    expect((await theCase()).status).toBe("waiting");
  });

  it("sets nothing for the Sent copy of a reply Postyard is sending", async () => {
    const { id } = await theCase();
    // The copy carries the Message-ID Postyard wrote.
    const messageId = generateMessageId(INBOX);
    await mirrored({
      gmailId: "g-1",
      inReplyTo: "request@example.com",
      messageId,
    });
    expect((await theCase()).status).toBe("open");

    // The send then writes its own row: an API reply that names no status.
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
        messageId,
        gmailMessageId: "g-1",
        resendId: "g-1",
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
        origin: "api",
        actorUserId: JANE.id,
        statusAfterSend: null,
        revisionSeen: 1,
        acceptedAt: now,
        sentAt: now,
      }),
    );
    expect((await theCase()).status).toBe("open");
    expect(await history(id)).toEqual([
      "created >open customer",
      "replied open>open api",
    ]);
  });

  it("counts our own reply once when the sync mirrored a copy it could not tell", async () => {
    // A mailbox that gave the message an id of its own.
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
        acceptedAt: now,
        sentAt: now,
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
