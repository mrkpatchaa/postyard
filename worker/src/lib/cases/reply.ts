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
   * The case's revision its sender saw: a number the client sent, the
   * revision when the reply joins (`current`), or for a message written
   * outside Postyard and mirrored later, the current one unless the case
   * received mail after it was sent (`unless_mail_since`).
   */
  revisionSeen: number | "current" | "unless_mail_since";
  /** When the reply was sent, or accepted for sending. */
  sentAt: number;
  now: number;
}

/**
 * One statement that puts a reply in its case, if there is one: the case of
 * what it answers, in the inbox it is sent from. Meant for the batch that
 * writes the reply's `sent_emails` row; it does nothing without that row.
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
      : reply.revisionSeen === "unless_mail_since"
        ? sql`CASE WHEN EXISTS (
                SELECT 1 FROM case_messages newer
                WHERE newer.case_id = target.id
                  AND newer.message_kind = 'received'
                  AND newer.message_at > ${reply.sentAt})
              THEN NULL ELSE target.revision END`
        : sql`${reply.revisionSeen}`;
  return sql`
    INSERT INTO case_messages
      (case_id, message_kind, message_id, origin, message_at, actor_user_id,
       status_after_send, revision_seen, created_at)
    SELECT target.id, 'sent', ${reply.sentEmailId}, ${reply.origin},
           ${reply.sentAt},
           (SELECT id FROM users WHERE id = ${reply.actorUserId}),
           ${reply.statusAfterSend}, ${revisionSeen}, ${reply.now}
    FROM cases target
    WHERE target.id = ${target}
      AND target.inbox = ${from}
      AND EXISTS (
        SELECT 1 FROM sent_emails se WHERE se.id = ${reply.sentEmailId})
    ON CONFLICT (message_kind, message_id) DO NOTHING`;
}

/**
 * The case a reply to `message` from `fromAddress` joins, with its revision
 * now. Read when a reply is accepted, before it is sent, so that customer
 * mail arriving during the send is not taken as seen.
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
      AND k.inbox = ${fromAddress.trim().toLowerCase()}`);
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
    WHERE k.id = ${citedCaseSql(from, citedIds)} AND k.inbox = ${from}`);
  return row ?? null;
}
