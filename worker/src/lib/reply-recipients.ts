import type { DrizzleD1Database } from "drizzle-orm/d1";
import { gmailAccounts } from "../db/gmail-accounts.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { outlookAccounts } from "../db/outlook-accounts.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { fallbackInbox, mappedAddresses } from "./gmail/route-inbox";
import { splitSubaddress, takesPlusMail } from "./inbound/subaddress";
import type { MailAddress, UnifiedMessage } from "./messages/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** Every inbox address of this instance, lowercased. */
export async function ownInboxAddresses(db: Db): Promise<Set<string>> {
  const rows = await db
    .select({ email: senderIdentities.email })
    .from(senderIdentities);
  return new Set(
    rows.map((row: { email: string }) => row.email.trim().toLowerCase()),
  );
}

/**
 * The Reply-To addresses a reply may be sent to: the message's list without
 * our own inboxes and without the inbox the reply goes out from. This is the
 * loop guard: a Reply-To that points back at us never makes us mail
 * ourselves. Empty means the reply goes to the sender.
 */
export function replyCandidates(
  replyTo: MailAddress[],
  ownInboxes: ReadonlySet<string>,
  fromInbox?: string,
): MailAddress[] {
  const from = fromInbox?.trim().toLowerCase();
  return replyTo.filter((entry) => {
    const email = entry.email.trim().toLowerCase();
    return !ownInboxes.has(email) && email !== from;
  });
}

/**
 * Every address a reply would be sent to when it follows Reply-To: the first
 * is To, the others are copied. Empty when that is nobody but the sender,
 * i.e. when following Reply-To changes nothing.
 */
export function replyRecipients(
  candidates: MailAddress[],
  senderEmail: string | null | undefined,
): MailAddress[] {
  const sender = senderEmail?.trim().toLowerCase();
  const onlySender =
    candidates.length === 1 &&
    candidates[0].email.trim().toLowerCase() === sender;
  return candidates.length === 0 || onlySender ? [] : candidates;
}

/**
 * The one address the `Email`-shaped routes report as `replyTo`: the first
 * candidate, unless that is the sender anyway.
 */
export function replyTarget(
  candidates: MailAddress[],
  senderEmail: string | null | undefined,
): string | null {
  const first = candidates[0]?.email.trim().toLowerCase();
  if (!first) return null;
  return first === senderEmail?.trim().toLowerCase() ? null : first;
}

/**
 * Replaces each message's Reply-To list (as read with `withReplyTo`) by the
 * addresses a reply would use (`replyRecipients`), so an HTTP response says
 * where a reply would go. A browser cannot do this itself: a member only
 * knows the inboxes they were granted. The inbox a message arrived at is
 * what a reply is sent from, so it is never offered either.
 * Reads the identities once, and not at all when no message has a Reply-To.
 */
export async function applyReplyGuard(
  db: Db,
  messages: UnifiedMessage[],
): Promise<void> {
  if (!messages.some((message) => (message.replyTo?.length ?? 0) > 0)) return;
  const own = await ownInboxAddresses(db);
  for (const message of messages) {
    if (!message.replyTo) continue;
    message.replyTo = replyRecipients(
      replyCandidates(message.replyTo, own, message.inbox),
      message.from?.email,
    );
  }
}

/**
 * Whether mail to a (lowercased) address comes back to an inbox of this
 * instance, as inbound routing decides it: the address of an inbox, one with
 * members, a plus address that an inbox takes, or the own address of a
 * connected mailbox whose mail lands in an inbox.
 */
async function ownAddressTest(db: Db): Promise<(address: string) => boolean> {
  const [identities, members, gmail, outlook] = await Promise.all([
    db.select().from(senderIdentities),
    db.selectDistinct({ email: inboxPermissions.email }).from(inboxPermissions),
    db
      .select({ id: gmailAccounts.id, address: gmailAccounts.emailAddress })
      .from(gmailAccounts),
    db
      .select({ id: outlookAccounts.id, address: outlookAccounts.emailAddress })
      .from(outlookAccounts),
  ]);
  const normal = (address: string) => address.trim().toLowerCase();
  const byAddress = new Map(identities.map((row) => [normal(row.email), row]));
  const own = new Set([
    ...byAddress.keys(),
    ...members.map((row) => normal(row.email)),
  ]);
  for (const { id, address } of [...gmail, ...outlook]) {
    const mapped = mappedAddresses(
      identities.filter(
        (row) => row.gmailAccountId === id || row.outlookAccountId === id,
      ),
    );
    if (fallbackInbox(mapped, address)) own.add(normal(address));
  }
  return (address) =>
    own.has(address) ||
    takesPlusMail(byAddress.get(splitSubaddress(address).base));
}

/**
 * The To addresses of a sent message, then its Cc. `to` is the address the
 * message is filed under: with no To and no Cc it is a blind recipient, which
 * is never named here.
 */
function visibleRecipients(message: UnifiedMessage): MailAddress[] {
  const others = [...(message.additionalTo ?? []), ...message.cc];
  const filedUnder = message.to.email.trim().toLowerCase();
  const blind =
    others.length === 0 &&
    (message.bcc ?? []).some(
      ({ email }) => email.trim().toLowerCase() === filedUnder,
    );
  return blind ? [] : [message.to, ...others];
}

/**
 * Sets `followUpRecipients` on the sent messages that went out: who a further
 * message to the same people goes to, without our own addresses. A browser
 * cannot work this out: a member only knows the inboxes they were granted.
 */
export async function addFollowUpRecipients(
  db: Db,
  messages: UnifiedMessage[],
): Promise<void> {
  const sent = messages.filter(
    (message) =>
      message.ref.kind === "sent" && message.delivery?.status === "sent",
  );
  if (sent.length === 0) return;
  const isOwn = await ownAddressTest(db);
  for (const message of sent) {
    const seen = new Set([message.inbox.trim().toLowerCase()]);
    message.followUpRecipients = visibleRecipients(message).filter(
      ({ email }) => {
        const address = email.trim().toLowerCase();
        if (seen.has(address) || isOwn(address)) return false;
        seen.add(address);
        return true;
      },
    );
  }
}
