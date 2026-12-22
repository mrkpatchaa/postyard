// A teammate's reply and its case (docs/cases.md): which case it joins, who
// sent it and what it sets once it is delivered. The setting itself is done
// by the database when the reply's row says `sent` (migration 0099), so every
// way a send ends is covered.
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { CaseOrigin, CaseStatus } from "../../db/cases.schema";
import type { AuditActor } from "../audit/context";
import { citedCaseSql } from "./match";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** The channel a reply came through. */
export function replyOriginOf(actor: AuditActor): CaseOrigin {
  switch (actor.actorType) {
    case "user":
      return "web";
    case "api_key":
      return "api";
    case "mcp":
      return "mcp";
    case "jmap":
      return "jmap";
    case "agent":
      return "agent";
    case "rule":
      return "rule";
    default:
      return "system";
  }
}

/**
 * A reply a person wrote in a mail client leaves the case waiting for the
 * customer. Postyard cannot tell a person from a script behind an API key,
 * MCP or the agent, so those change nothing unless the call asks.
 */
const WAITS_BY_DEFAULT: ReadonlySet<CaseOrigin> = new Set([
  "web",
  "jmap",
  "mailbox",
]);

/**
 * What a reply sets once it is delivered: what its sender asked for, else
 * the default of its channel. An automatic reply (a rule, the system) never
 * sets anything.
 */
export function statusAfterSend(
  origin: CaseOrigin,
  asked?: CaseStatus | null,
): CaseStatus | null {
  if (origin === "rule" || origin === "system") return null;
  return asked ?? (WAITS_BY_DEFAULT.has(origin) ? "waiting" : null);
}

/** A reply that may belong to a case. */
export interface CaseReply {
  /** The reply's `sent_emails.id`. */
  sentEmailId: string;
  /** The address it is sent from: a reply joins a case of that inbox only. */
  fromAddress: string;
  /** The message it answers, or the Message-IDs it cites, nearest first. */
  answers: { kind: "received" | "sent"; id: string } | { citedIds: string[] };
  origin: CaseOrigin;
  actorUserId: string | null;
  statusAfterSend: CaseStatus | null;
  /**
   * What its sender saw of the case: the revision a client sent or the send
   * read before the message went out, or the revision when the reply joins
   * (`current`, for a send that has not gone out yet).
   *
   * A reply recorded later than it was made has no revision to give. It
   * takes the current one unless the case changed since `acceptedAt`: a
   * customer wrote, or somebody set its status by hand. For a reply Postyard
   * accepted (`unless_changed`), the customer's mail counts from when
   * Postyard recorded it; for one written in the mailbox
   * (`unless_changed_in_mailbox`), from when it reached the mailbox, which
   * is what its writer was looking at.
   */
  revisionSeen:
    | number
    | "current"
    | "unless_changed"
    | "unless_changed_in_mailbox";
  /**
   * When Postyard accepted the reply, or when it was written in the
   * mailbox. Replies set the status in this order, whenever each is
   * delivered or recorded (migration 0099).
   */
  acceptedAt: number;
  /** When the reply was sent, or is to be. */
  sentAt: number;
}

/** The inbox still has cases on. */
const casesOnSql = (inbox: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM sender_identities s
  WHERE lower(trim(s.email)) = ${inbox} AND s.cases_since IS NOT NULL)`;

/**
 * The case's revision, or NULL when it changed since `since`: a customer
 * wrote, or somebody set its status by hand, started it by hand or
 * separated it.
 *
 * For a reply written in the mailbox (`inMailbox`), customer mail counts
 * from when it reached the mailbox, which is what its writer was looking
 * at. Otherwise it counts from when Postyard recorded it, and the history
 * is read as well: it still says the customer wrote when that message has
 * been deleted since.
 */
function revisionUnlessChangedSql(since: number, inMailbox: boolean): SQL {
  const customerMailAt = inMailbox
    ? sql`newer.message_at`
    : sql`newer.created_at`;
  const customerWrote = inMailbox
    ? sql`0`
    : sql`changed.type = 'customer_replied'`;
  return sql`CASE WHEN EXISTS (
        SELECT 1 FROM case_messages newer
        WHERE newer.case_id = target.id
          AND newer.origin = 'customer'
          AND ${customerMailAt} >= ${since})
      OR EXISTS (
        SELECT 1 FROM case_events changed
        WHERE changed.case_id = target.id
          AND (${customerWrote}
            OR (changed.type IN ('created', 'status_changed', 'separated')
              AND changed.origin <> 'customer'))
          AND changed.created_at >= ${since})
    THEN NULL ELSE target.revision END`;
}

/**
 * One statement that puts a reply in its case, if there is one: the case of
 * what it answers, in the inbox it is sent from, while that inbox has cases
 * on. Meant for the batch that writes the reply's `sent_emails` row; it does
 * nothing without that row.
 */
export function caseReplyJoinSql(reply: CaseReply): SQL {
  const from = reply.fromAddress.trim().toLowerCase();
  const target =
    "citedIds" in reply.answers
      ? citedCaseSql(from, reply.answers.citedIds)
      : sql`(SELECT cm.case_id FROM case_messages cm
             WHERE cm.message_kind = ${reply.answers.kind}
               AND cm.message_id = ${reply.answers.id})`;
  const revisionSeen =
    reply.revisionSeen === "current"
      ? sql`target.revision`
      : reply.revisionSeen === "unless_changed"
        ? revisionUnlessChangedSql(reply.acceptedAt, false)
        : reply.revisionSeen === "unless_changed_in_mailbox"
          ? revisionUnlessChangedSql(reply.acceptedAt, true)
          : sql`${reply.revisionSeen}`;
  return sql`
    INSERT INTO case_messages
      (case_id, message_kind, message_id, origin, message_at, actor_user_id,
       status_after_send, revision_seen, created_at)
    SELECT target.id, 'sent', ${reply.sentEmailId}, ${reply.origin},
           ${reply.sentAt},
           (SELECT id FROM users WHERE id = ${reply.actorUserId}),
           ${reply.statusAfterSend}, ${revisionSeen}, ${reply.acceptedAt}
    FROM cases target
    WHERE target.id = ${target}
      AND target.inbox = ${from}
      AND ${casesOnSql(sql`target.inbox`)}
      AND EXISTS (
        SELECT 1 FROM sent_emails se WHERE se.id = ${reply.sentEmailId})
    ON CONFLICT (message_kind, message_id) DO NOTHING`;
}

/**
 * The case a reply to `message` from `fromAddress` joins, with its revision
 * now: none once the inbox has cases off. Read when a reply is accepted,
 * before it is sent, so that customer mail arriving during the send is not
 * taken as seen.
 */
export async function caseAnswered(
  db: Db,
  message: { kind: "received" | "sent"; id: string },
  fromAddress: string,
): Promise<{ id: string; revision: number } | null> {
  const [row] = await db.all<{ id: string; revision: number }>(sql`
    SELECT k.id, k.revision
    FROM case_messages cm
    JOIN cases k ON k.id = cm.case_id
    WHERE cm.message_kind = ${message.kind} AND cm.message_id = ${message.id}
      AND k.inbox = ${fromAddress.trim().toLowerCase()}
      AND ${casesOnSql(sql`k.inbox`)}`);
  return row ?? null;
}

/**
 * The same for a reply known only by the Message-IDs it cites (a mail
 * client's send).
 */
export async function caseCited(
  db: Db,
  citedIds: string[],
  fromAddress: string,
): Promise<{ id: string; revision: number } | null> {
  if (citedIds.length === 0) return null;
  const from = fromAddress.trim().toLowerCase();
  const [row] = await db.all<{ id: string; revision: number }>(sql`
    SELECT k.id, k.revision FROM cases k
    WHERE k.id = ${citedCaseSql(from, citedIds)} AND k.inbox = ${from}
      AND ${casesOnSql(sql`k.inbox`)}`);
  return row ?? null;
}
