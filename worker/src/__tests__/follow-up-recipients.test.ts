// docs/inboxes.md, "Writing again before an answer": who a further message in
// a conversation with only sent mail goes to, as both timelines return it.
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gmailAccounts } from "../db/gmail-accounts.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { parseRawEmail } from "../lib/email-parser";
import { storeSentMessage } from "../lib/inbound/store-sent";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestPerson,
  createTestUser,
  getDb,
} from "./helpers";

const INBOX = "support@postyard.test";
const NOW = 1_790_000_000;
const list = (...emails: string[]) =>
  JSON.stringify(emails.map((email) => ({ email, name: null })));

describe("followUpRecipients", () => {
  let apiKey: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDb();
    ({ apiKey } = await createTestUser());
    await createTestPerson({ id: "p1", email: "alice@example.com" });
    await identity(INBOX);
  });

  const identity = (
    email: string,
    values: Partial<typeof senderIdentities.$inferInsert> = {},
  ) =>
    getDb()
      .insert(senderIdentities)
      .values({ email, createdAt: NOW, updatedAt: NOW, ...values });

  let count = 0;
  const sent = (values: Partial<typeof sentEmails.$inferInsert>) =>
    getDb()
      .insert(sentEmails)
      .values({
        id: `s${++count}`,
        personId: "p1",
        fromAddress: INBOX,
        toAddress: "alice@example.com",
        subject: "Quote",
        conversationId: "conv-1",
        sentAt: NOW,
        createdAt: NOW,
        ...values,
      });

  type Row = {
    subject: string;
    followUpRecipients?: { email: string }[];
  };
  /** By subject; both endpoints must say the same. */
  async function read(key = apiKey) {
    const [person, group] = await Promise.all(
      ["/api/emails/by-person/p1", "/api/conversations/conv-1/emails"].map(
        async (path) => {
          const res = await authFetch(path, { apiKey: key });
          expect(res.status).toBe(200);
          const { emails } = (await res.json()) as { emails: Row[] };
          return Object.fromEntries(
            emails.map((email) => [
              email.subject,
              email.followUpRecipients?.map((entry) => entry.email) ?? null,
            ]),
          );
        },
      ),
    );
    expect(group).toEqual(person);
    return person;
  }

  it("names every To address, then Cc, once", async () => {
    await sent({
      additionalTo: list("dan@example.com"),
      cc: list("carol@example.com", "Alice@example.com"),
      bcc: list("hidden@example.com"),
    });
    expect(await read()).toEqual({
      Quote: ["alice@example.com", "dan@example.com", "carol@example.com"],
    });
  });

  it("is there only on messages that went out", async () => {
    for (const status of [
      "sent",
      "scheduled",
      "canceled",
      "failed",
      "retrying",
    ])
      await sent({ subject: status, status });
    await sent({ subject: "campaign", campaignId: "c1" });
    await sent({ subject: "sequence", sequenceId: "q1" });
    const out = ["alice@example.com"];
    expect(await read()).toEqual({
      sent: out,
      scheduled: null,
      canceled: null,
      failed: null,
      retrying: null,
      campaign: out,
      sequence: out,
    });
  });

  it("leaves out every address that comes back to an inbox here", async () => {
    await identity("sales@postyard.test", { plusAddresses: 1 });
    await identity("e2e@postyard.test", { purpose: "test" });
    await getDb().insert(gmailAccounts).values({
      id: "g1",
      emailAddress: "Team@postyard.test",
      refreshTokenEncrypted: "x",
      createdAt: NOW,
      updatedAt: NOW,
    });
    await identity("alias@postyard.test", {
      source: "gmail",
      gmailAccountId: "g1",
    });
    const member = await createTestUser({
      id: "member",
      email: "member@example.com",
      role: "member",
    });
    await getDb()
      .insert(inboxPermissions)
      .values(
        [INBOX, "shared@postyard.test"].map((email) => ({
          userId: member.userId,
          email,
          createdAt: NOW,
          createdBy: null,
        })),
      );
    await sent({
      toAddress: "Support@postyard.test",
      additionalTo: list(
        "alias@postyard.test",
        "team@postyard.test",
        "sales+june@postyard.test",
        "e2e+run1@postyard.test",
        "shared@postyard.test",
        "bob@example.com",
      ),
      // This inbox takes no plus addresses, so that is somebody else's.
      cc: list("support+june@postyard.test"),
    });
    await sent({ subject: "To us only", toAddress: "alias@postyard.test" });
    const expected = {
      Quote: ["bob@example.com", "support+june@postyard.test"],
      "To us only": [],
    };
    expect(await read()).toEqual(expected);
    expect(await read(member.apiKey)).toEqual(expected);
  });

  it("never names an address that was only in Bcc", async () => {
    const store = async (subject: string, headers: string[]) => {
      const parsed = await parseRawEmail(
        new TextEncoder().encode(
          [
            `From: ${INBOX}`,
            ...headers,
            `Subject: ${subject}`,
            `Message-ID: <${++count}@postyard.test>`,
            "",
            "Hello",
          ].join("\r\n"),
        ),
      );
      const stored = await storeSentMessage(getDb(), env, {
        parsed,
        inbox: INBOX,
        sentAt: NOW,
        now: NOW,
        ourDomains: ["postyard.test"],
      });
      await getDb()
        .update(sentEmails)
        .set({ personId: "p1", conversationId: "conv-1" })
        .where(eq(sentEmails.id, stored!.sentId));
    };
    await store("Blind", ["Bcc: hidden@example.com, second@example.com"]);
    await store("Copied", ["Cc: carol@example.com", "Bcc: hidden@example.com"]);
    await store("Both", [
      "To: bob@example.com, dan@example.com",
      "Bcc: bob@example.com, hidden@example.com",
    ]);
    expect(await read()).toEqual({
      Blind: [],
      Copied: ["carol@example.com"],
      Both: ["bob@example.com", "dan@example.com"],
    });
  });
});
