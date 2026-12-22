// What the support-case tests share: an inbox with cases on, mail delivered
// through the Email Worker entry point, and reads of the case tables.
import { env } from "cloudflare:workers";
import { and, eq, inArray } from "drizzle-orm";
import {
  caseEvents,
  caseMessages,
  casePending,
  cases,
} from "../db/cases.schema";
import { emails } from "../db/emails.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { handleEmail, ingestParsedEmail } from "../email-handler";
import { parseRawEmail } from "../lib/email-parser";
import { getDb } from "./helpers";

export const INBOX = "support@postyard.test";
export const PLAIN_INBOX = "sales@postyard.test";
export const bindings = env as unknown as CloudflareBindings;
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function inbox(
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

export type Mail = {
  messageId: string;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: string[];
};

export function rawMail(mail: Mail) {
  const from = mail.from ?? "alice@example.com";
  const to = mail.to ?? INBOX;
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${mail.subject ?? mail.messageId}`,
    `Message-ID: <${mail.messageId}>`,
    ...(mail.inReplyTo ? [`In-Reply-To: <${mail.inReplyTo}>`] : []),
    ...(mail.references
      ? [`References: ${mail.references.map((id) => `<${id}>`).join(" ")}`]
      : []),
    ...(mail.headers ?? []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    mail.body ?? "hello",
  ];
  return { bytes: new TextEncoder().encode(lines.join("\r\n")), from, to };
}

export function executionContext() {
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
export async function deliver(mail: Mail) {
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

/**
 * Delivers live mail the way a mailbox sync does: it reached the mailbox
 * `ago` seconds before the sync brings it in.
 */
export async function deliverSynced(mail: Mail, ago: number) {
  const { bytes, from, to } = rawMail(mail);
  const { ctx, settle } = executionContext();
  const parsed = await parseRawEmail(bytes, { from, to });
  await ingestParsedEmail(getDb(), parsed, bindings, ctx, {
    arrivedAt: nowSeconds() - ago,
  });
  await settle();
}

/** Stores old mail the way a mailbox backfill does. */
export async function deliverHistorical(
  mail: Mail,
  receivedAt: number,
  gmailMessageId?: string,
) {
  const { bytes, from, to } = rawMail(mail);
  const { ctx, settle } = executionContext();
  const parsed = await parseRawEmail(bytes, { from, to });
  await ingestParsedEmail(getDb(), parsed, bindings, ctx, {
    historical: { receivedAt },
    ...(gmailMessageId ? { gmailMessageId } : {}),
  });
  await settle();
  return parsed;
}

/** The case a received message is in, with how it joined. */
export async function caseOf(messageId: string) {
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

export async function eventsOf(caseId: string) {
  return getDb()
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseId))
    .orderBy(caseEvents.id);
}

export async function emailIdOf(messageId: string): Promise<string> {
  const [row] = await getDb()
    .select({ id: emails.id })
    .from(emails)
    .where(inArray(emails.messageId, [messageId, `<${messageId}>`]));
  return row!.id;
}

/** `pending`: stored messages whose case is still to be decided. */
export async function counts() {
  const db = getDb();
  return {
    cases: (await db.select().from(cases)).length,
    messages: (await db.select().from(caseMessages)).length,
    events: (await db.select().from(caseEvents)).length,
    pending: (await db.select().from(casePending)).length,
  };
}

export const NOTHING = { cases: 0, messages: 0, events: 0, pending: 0 };

export const storedMail = async () =>
  (await getDb().select().from(emails)).length;
