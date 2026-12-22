// Every change made to a support case after its mail came in
// (docs/cases.md): its owner, its snooze, its status, and starting or
// separating one. One path for every caller (the web, the API, MCP, the
// agent, the rules). Each change is one D1 batch that writes the case's
// history line with it: the events first, because they read the case as it
// was, then the update, with the same condition in each statement.
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import type { CaseStatus } from "../../db/cases.schema";
import { currentAuditActor } from "../audit/context";
import { AUDIT_ACTIONS } from "../audit/events";
import { recordAudit, recordBulkAudit } from "../audit/record";
import {
  isInboxAllowed,
  jsonList,
  type AllowedInboxes,
} from "../inbox-permissions";
import {
  InvalidMessageStateError,
  MessageStateAccessError,
  MessageStateConflictError,
} from "../messages/state";
import type { MessageRef } from "../messages/types";
import { batchSql } from "./batch";
import { canOpenSql, casesOnSql, inboxesWithCases } from "./enabled";
import { replyOriginOf } from "./reply";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** Messages one separation or start takes. */
export const MAX_CASE_MESSAGES = 100;
/**
 * History lines a separation reads, newest first: enough for the lines the
 * messages it moves wrote by coming in or going out (two or three each),
 * whatever the case's age.
 */
const HISTORY_READ = 400;
/**
 * The lines a message writes by arriving or by being delivered, whose
 * `from_value` is the status before them.
 */
const STATUS_LINES = new Set(["customer_replied", "replied"]);

/** Who is acting: the channel for the history line, and the person. */
export function caseActor() {
  const current = currentAuditActor();
  const userId = current.actorUserId;
  return {
    origin: replyOriginOf(current),
    /** NULL for a user deleted since: the line stays, without a name. */
    userSql: sql`(SELECT id FROM users WHERE id = ${userId})`,
    /** A rule and the system are not written to the audit log. */
    audited: userId !== null,
  };
}

const cases = (n: number) => (n === 1 ? "1 case" : `${n} cases`);

function byInbox(rows: { id: string; inbox: string }[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    groups.set(row.inbox, [...(groups.get(row.inbox) ?? []), row.id]);
  }
  return groups;
}

type Changed = { id: string; inbox: string };
type Assignee = { id: string; email: string };
const changedRows = (result: D1Result | undefined): Changed[] =>
  (result?.results ?? []) as Changed[];

/**
 * Sets or clears the owner of these cases. Returns how many changed.
 *
 * `openedBy` is for a rule: it gives the mail the rule ran on, and the
 * owner is then set only on a case that mail opened, or on one that has
 * none. Without it an "assign to Ana" rule would take a case back from Bob
 * at every reply of the customer. An owner who can no longer open the inbox
 * is none, as on every read.
 *
 * A case is given only to a user who can open its inbox at the write: one
 * removed a moment ago gets nothing, and the case keeps the owner it had.
 */
export async function setCaseOwner(
  db: Db,
  input: {
    caseIds: string[];
    assignee: Assignee | null;
    openedBy?: string;
    now: number;
  },
): Promise<number> {
  if (input.caseIds.length === 0) return 0;
  const who = caseActor();
  const userId = input.assignee?.id ?? null;
  const ruleGuard =
    input.openedBy === undefined
      ? sql``
      : sql`AND (
          NOT ${canOpenSql(sql`c.assigned_user_id`, sql`c.inbox`)}
          OR EXISTS (
            SELECT 1 FROM case_events opened
            WHERE opened.case_id = c.id AND opened.type = 'created'
              AND opened.message_kind = 'received'
              AND opened.message_id = ${input.openedBy}))`;
  const canTake =
    userId === null
      ? sql``
      : sql`AND ${canOpenSql(sql`${userId}`, sql`c.inbox`)}`;
  const changes = sql`
    c.id IN ${jsonList(input.caseIds)}
    AND c.assigned_user_id IS NOT ${userId}
    AND ${casesOnSql(sql`c.inbox`)}
    ${canTake}
    ${ruleGuard}`;
  const results = await batchSql(db, [
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id, created_at)
      SELECT c.id, 'assigned', c.assigned_user_id, ${userId}, ${who.origin},
             ${who.userSql}, ${input.now}
      FROM cases c WHERE ${changes}`,
    sql`
      UPDATE cases AS c SET
        assigned_user_id = ${userId},
        assigned_at = ${userId === null ? null : input.now},
        updated_at = ${input.now}
      WHERE ${changes}
      RETURNING id, inbox`,
  ]);
  const changed = changedRows(results[1]);
  if (who.audited) await auditOwner(db, changed, input.assignee);
  return changed.length;
}

async function auditOwner(
  db: Db,
  changed: Changed[],
  assignee: Assignee | null,
): Promise<void> {
  for (const [inbox, ids] of byInbox(changed)) {
    await recordBulkAudit(db, {
      action: assignee
        ? AUDIT_ACTIONS.mailAssigned
        : AUDIT_ACTIONS.mailUnassigned,
      targetType: "case",
      inbox,
      refs: ids,
      summary: (n) =>
        assignee
          ? `Assigned ${cases(n)} in ${inbox} to ${assignee.email}`
          : `Unassigned ${cases(n)} in ${inbox}`,
      ...(assignee
        ? {
            details: {
              assigneeUserId: assignee.id,
              assignee: assignee.email,
            },
          }
        : {}),
    });
  }
}

/**
 * Snoozes these cases until `until`, or wakes them (null). A resolved case
 * is not snoozed: the caller refuses it first (`assertSnoozable`), and one
 * resolved in between is left alone. Returns how many changed.
 */
export async function setCaseSnooze(
  db: Db,
  input: { caseIds: string[]; until: number | null; now: number },
): Promise<number> {
  if (input.caseIds.length === 0) return 0;
  const who = caseActor();
  const { until, now } = input;
  const mine = sql`c.id IN ${jsonList(input.caseIds)}
    AND ${casesOnSql(sql`c.inbox`)}`;
  const asleep = sql`c.snoozed_until > ${now}`;
  // A snooze that has run out is no snooze: waking such a case is not a
  // change, and the time it carries is left for the next snooze to replace.
  const changes =
    until === null
      ? sql`${mine} AND ${asleep}`
      : sql`${mine} AND c.status <> 'done' AND c.snoozed_until IS NOT ${until}`;
  const results = await batchSql(db, [
    until === null
      ? sql`
          INSERT INTO case_events
            (case_id, type, from_value, origin, actor_user_id, created_at)
          SELECT c.id, 'unsnoozed', CAST(c.snoozed_until AS TEXT),
                 ${who.origin}, ${who.userSql}, ${now}
          FROM cases c WHERE ${changes}`
      : sql`
          INSERT INTO case_events
            (case_id, type, from_value, to_value, origin, actor_user_id,
             created_at)
          SELECT c.id, 'snoozed',
                 CASE WHEN ${asleep} THEN CAST(c.snoozed_until AS TEXT) END,
                 ${String(until)}, ${who.origin}, ${who.userSql}, ${now}
          FROM cases c WHERE ${changes}`,
    sql`
      UPDATE cases AS c SET snoozed_until = ${until}, updated_at = ${now}
      WHERE ${changes}
      RETURNING id, inbox`,
  ]);
  const changed = changedRows(results[1]);
  if (who.audited) await auditSnooze(db, changed, until);
  return changed.length;
}

async function auditSnooze(
  db: Db,
  changed: Changed[],
  until: number | null,
): Promise<void> {
  for (const [inbox, ids] of byInbox(changed)) {
    await recordBulkAudit(db, {
      action:
        until === null
          ? AUDIT_ACTIONS.mailUnsnoozed
          : AUDIT_ACTIONS.mailSnoozed,
      targetType: "case",
      inbox,
      refs: ids,
      summary: (n) =>
        until === null
          ? `Unsnoozed ${cases(n)} in ${inbox}`
          : `Snoozed ${cases(n)} in ${inbox} until ${new Date(until * 1000).toISOString()}`,
      ...(until === null ? {} : { details: { until } }),
    });
  }
}

/** Refuses to snooze a resolved case, before anything is written. */
export async function assertSnoozable(
  db: Db,
  caseIds: string[],
): Promise<void> {
  if (caseIds.length === 0) return;
  const [done] = await db.all<{ id: string }>(sql`
    SELECT id FROM cases
    WHERE id IN ${jsonList(caseIds)} AND status = 'done' LIMIT 1`);
  if (done) {
    throw new InvalidMessageStateError(
      "A resolved case cannot be snoozed. Reopen it first.",
    );
  }
}

/** What `patchCase` may change; a field left out stays as it is. */
export interface CasePatch {
  status?: Extract<CaseStatus, "open" | "done">;
  /** With `status`: the case's revision as the caller saw it. */
  revision?: number;
  /** null gives the case to nobody. */
  assignee?: Assignee | null;
  /** null wakes the case. */
  snoozedUntil?: number | null;
}

/**
 * Changes one case by hand: its status, its owner, its snooze, or several
 * at once. One batch: all of it applies or none does, and every statement
 * reads the case as it was before the batch.
 *
 * A status change keeps the owner, clears the snooze and raises the
 * revision, so a reply written before it no longer sets the status. With
 * `revision`, the status changes only if that is still the case's revision:
 * nobody resolves past mail they have not seen (`MessageStateConflictError`,
 * CASE_CHANGED). Asking for the status the case has changes nothing.
 *
 * Refused, with nothing written: a snooze on a case that is or becomes
 * resolved (`InvalidMessageStateError`), and an owner who cannot open the
 * inbox (`MessageStateAccessError`), each as things stand at the write.
 */
export async function patchCase(
  db: Db,
  input: { caseId: string; patch: CasePatch; now: number },
): Promise<void> {
  const who = caseActor();
  const { caseId, now } = input;
  const { status, revision, assignee, snoozedUntil: until } = input.patch;
  const ownerId = assignee?.id ?? null;

  const statusChanges =
    status === undefined ? sql`0` : sql`(c.status <> ${status})`;
  const stale =
    status === undefined || revision === undefined
      ? sql`0`
      : sql`(c.status <> ${status} AND c.revision <> ${revision})`;
  const resolved =
    status === undefined
      ? sql`(c.status = 'done')`
      : sql`${status === "done" ? 1 : 0}`;
  const snoozeRefused = typeof until === "number" ? resolved : sql`0`;
  const ownerRefused = assignee
    ? sql`(NOT ${canOpenSql(sql`${assignee.id}`, sql`c.inbox`)})`
    : sql`0`;
  const ok = sql`c.id = ${caseId} AND ${casesOnSql(sql`c.inbox`)}
    AND NOT ${stale} AND NOT ${snoozeRefused} AND NOT ${ownerRefused}`;
  const asleep = sql`COALESCE(c.snoozed_until > ${now}, 0)`;

  // The history lines first; `index` remembers which statement wrote which.
  const statements: SQL[] = [];
  const index: { status?: number; owner?: number; snooze?: number } = {};
  if (status !== undefined) {
    index.status = statements.length;
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id, created_at)
      SELECT c.id, 'status_changed', c.status, ${status}, ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c WHERE ${ok} AND ${statusChanges}`);
  }
  if (assignee !== undefined) {
    index.owner = statements.length;
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id, created_at)
      SELECT c.id, 'assigned', c.assigned_user_id, ${ownerId}, ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c WHERE ${ok} AND c.assigned_user_id IS NOT ${ownerId}`);
  }
  if (typeof until === "number") {
    index.snooze = statements.length;
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         created_at)
      SELECT c.id, 'snoozed',
             CASE WHEN ${asleep} THEN CAST(c.snoozed_until AS TEXT) END,
             ${String(until)}, ${who.origin}, ${who.userSql}, ${now}
      FROM cases c WHERE ${ok} AND c.snoozed_until IS NOT ${until}`);
  } else if (until === null || status !== undefined) {
    // Woken by hand, or by the status change.
    if (until === null) index.snooze = statements.length;
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, origin, actor_user_id, created_at)
      SELECT c.id, 'unsnoozed', CAST(c.snoozed_until AS TEXT), ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c
      WHERE ${ok} AND ${asleep} ${until === null ? sql`` : sql`AND ${statusChanges}`}`);
  }
  const update = statements.length;
  statements.push(sql`
    UPDATE cases AS c SET
      status = CASE WHEN ${statusChanges} THEN ${status ?? null}
                    ELSE c.status END,
      status_changed_at = CASE WHEN ${statusChanges} THEN ${now}
                               ELSE c.status_changed_at END,
      revision = c.revision + ${statusChanges},
      assigned_user_id = ${assignee === undefined ? sql`c.assigned_user_id` : sql`${ownerId}`},
      assigned_at = ${
        assignee === undefined
          ? sql`c.assigned_at`
          : sql`CASE WHEN c.assigned_user_id IS ${ownerId} THEN c.assigned_at
                     ELSE ${ownerId === null ? null : now} END`
      },
      snoozed_until = ${
        until === undefined
          ? sql`CASE WHEN ${statusChanges} THEN NULL ELSE c.snoozed_until END`
          : sql`${until}`
      },
      updated_at = ${now}
    WHERE ${ok}
    RETURNING id, inbox`);

  const results = await batchSql(db, statements);
  const changed = changedRows(results[update]);
  if (changed.length === 0) {
    const [row] = await db.all<{ status: CaseStatus; owner_ok: number }>(sql`
      SELECT c.status,
        ${assignee ? canOpenSql(sql`${assignee.id}`, sql`c.inbox`) : sql`1`}
          AS owner_ok
      FROM cases c
      WHERE c.id = ${caseId} AND ${casesOnSql(sql`c.inbox`)}`);
    if (!row || !row.owner_ok) throw new MessageStateAccessError();
    if (typeof until === "number" && (status ?? row.status) === "done") {
      throw new InvalidMessageStateError(
        "A resolved case cannot be snoozed. Reopen it first.",
      );
    }
    throw new MessageStateConflictError(
      "CASE_CHANGED",
      "The case changed since you opened it. Load it again.",
    );
  }

  if (!who.audited) return;
  const wrote = (statement: number | undefined) =>
    statement !== undefined && (results[statement]?.meta?.changes ?? 0) > 0;
  if (wrote(index.status)) {
    const [{ id, inbox }] = changed;
    await recordAudit(db, {
      action:
        status === "done"
          ? AUDIT_ACTIONS.caseResolved
          : AUDIT_ACTIONS.caseReopened,
      targetType: "case",
      targetId: id,
      inbox,
      summary:
        status === "done"
          ? `Resolved a case in ${inbox}`
          : `Reopened a case in ${inbox}`,
    });
  }
  if (wrote(index.owner)) await auditOwner(db, changed, assignee ?? null);
  if (wrote(index.snooze)) await auditSnooze(db, changed, until ?? null);
}

type Located = {
  ref: MessageRef;
  inbox: string;
  caseId: string | null;
  junk: boolean;
};

const refKey = (ref: MessageRef) => `${ref.kind}:${ref.id}`;

/** Where each message is: its inbox, its case if any, and whether it is junk. */
async function locate(
  db: Db,
  allowed: AllowedInboxes,
  refs: MessageRef[],
): Promise<Located[]> {
  const ids = (kind: MessageRef["kind"]) =>
    refs.filter((ref) => ref.kind === kind).map((ref) => ref.id);
  const rows = await db.all<{
    kind: MessageRef["kind"];
    id: string;
    inbox: string;
    case_id: string | null;
    junk: number;
  }>(sql`
    SELECT 'received' AS kind, e.id AS id, e.recipient AS inbox,
           cm.case_id AS case_id,
           EXISTS (SELECT 1 FROM mailbox_message_state m
                   WHERE m.message_kind = 'received' AND m.message_id = e.id
                     AND m.spam_at IS NOT NULL) AS junk
    FROM emails e
    LEFT JOIN case_messages cm
      ON cm.message_kind = 'received' AND cm.message_id = e.id
    WHERE e.id IN ${jsonList(ids("received"))}
    UNION ALL
    SELECT 'sent', se.id, se.from_address, cm.case_id, 0
    FROM sent_emails se
    LEFT JOIN case_messages cm
      ON cm.message_kind = 'sent' AND cm.message_id = se.id
    WHERE se.id IN ${jsonList(ids("sent"))}`);
  const found = new Map(rows.map((row) => [`${row.kind}:${row.id}`, row]));
  return refs.map((ref) => {
    const row = found.get(refKey(ref));
    if (!row || !isInboxAllowed(allowed, row.inbox)) {
      throw new MessageStateAccessError();
    }
    return {
      ref,
      inbox: row.inbox.trim().toLowerCase(),
      caseId: row.case_id,
      junk: row.junk === 1,
    };
  });
}

export interface StartedCase {
  caseId: string;
  inbox: string;
  /** The case the messages were taken out of; null for mail that had none. */
  separatedFrom: string | null;
}

/**
 * "Start a separate case" (docs/cases.md). Given messages of one case, moves
 * them to a new open case without an owner; mail that cites one of them
 * later follows it. Given received messages that are in no case, opens one
 * for them: how a team brings in mail it still owes an answer to.
 *
 * At least one message must be received, and a separation leaves at least
 * one received message behind. If the first case was only open because a
 * moved message had reopened it, and nothing was done to it since, it goes
 * back to the status it had.
 */
export async function startCase(
  db: Db,
  allowed: AllowedInboxes,
  messages: MessageRef[],
  now: number,
  /**
   * What the caller means: `true` to take messages out of a case, `false`
   * to open one for messages that are in none. Without it, whichever fits.
   */
  separating?: boolean,
): Promise<StartedCase> {
  const refs = [...new Map(messages.map((ref) => [refKey(ref), ref])).values()];
  if (refs.length === 0 || refs.length > MAX_CASE_MESSAGES) {
    throw new InvalidMessageStateError(
      `Choose between 1 and ${MAX_CASE_MESSAGES} messages`,
    );
  }
  const located = await locate(db, allowed, refs);
  const inboxes = new Set(located.map((message) => message.inbox));
  if (inboxes.size > 1) {
    throw new InvalidMessageStateError("The messages are not in one inbox");
  }
  const [inbox] = inboxes;
  if (!(await inboxesWithCases(db, [inbox])).has(inbox)) {
    throw new InvalidMessageStateError("This inbox does not use support cases");
  }
  if (!located.some((message) => message.ref.kind === "received")) {
    throw new InvalidMessageStateError(
      "A case needs at least one received message",
    );
  }
  const from = new Set(located.map((message) => message.caseId));
  if (from.size > 1) {
    throw new InvalidMessageStateError(
      "Choose messages of one case, or messages that are in no case",
    );
  }
  const [separatedFrom] = from;
  // The caller saw the messages in a case, or in none, and they are not
  // any more: what they asked for is not what would be done.
  if (separating !== undefined && separating !== (separatedFrom !== null)) {
    throw new MessageStateConflictError(
      "CASE_CHANGED",
      "The messages or their case changed meanwhile. Load them again.",
    );
  }
  const caseId = nanoid();
  const started =
    separatedFrom === null
      ? await openFor(db, { caseId, inbox, located, now })
      : await separate(db, { caseId, from: separatedFrom, refs, now });
  if (!started) {
    throw new MessageStateConflictError(
      "CASE_CHANGED",
      "The messages or their case changed meanwhile. Load them again.",
    );
  }
  if (caseActor().audited) {
    await recordAudit(db, {
      action:
        separatedFrom === null
          ? AUDIT_ACTIONS.caseStarted
          : AUDIT_ACTIONS.caseSeparated,
      targetType: "case",
      targetId: caseId,
      inbox,
      summary:
        separatedFrom === null
          ? `Started a case in ${inbox}`
          : `Started a separate case in ${inbox}`,
      details: {
        messages: refs.length,
        ...(separatedFrom === null ? {} : { separatedFrom }),
      },
    });
  }
  return { caseId, inbox, separatedFrom };
}

/** Opens a case for received messages that are in none. */
async function openFor(
  db: Db,
  input: { caseId: string; inbox: string; located: Located[]; now: number },
): Promise<boolean> {
  const { caseId, inbox, located, now } = input;
  if (located.some((message) => message.ref.kind !== "received")) {
    throw new InvalidMessageStateError(
      "Only received messages can start a case",
    );
  }
  if (located.some((message) => message.junk)) {
    throw new InvalidMessageStateError(
      "Take the message out of Junk first: that opens its case",
    );
  }
  const who = caseActor();
  const ids = located.map((message) => message.ref.id);
  // Every statement depends on all the messages still being there, out of
  // Junk and in no case; the memberships are written last.
  const fresh = sql`(
    SELECT COUNT(*) FROM emails e
    WHERE e.id IN ${jsonList(ids)}
      AND NOT EXISTS (
        SELECT 1 FROM case_messages cm
        WHERE cm.message_kind = 'received' AND cm.message_id = e.id)
      AND NOT EXISTS (
        SELECT 1 FROM mailbox_message_state m
        WHERE m.message_kind = 'received' AND m.message_id = e.id
          AND m.spam_at IS NOT NULL)
    ) = ${ids.length} AND ${casesOnSql(sql`${inbox}`)}`;
  const newest = sql`(SELECT MAX(e.received_at) FROM emails e
                      WHERE e.id IN ${jsonList(ids)})`;
  const results = await batchSql(db, [
    // Open since its newest message: it takes its place in the queue by how
    // long that customer has waited.
    sql`
      INSERT INTO cases
        (id, inbox, status, status_changed_at, revision, last_message_at,
         created_at, updated_at)
      SELECT ${caseId}, ${inbox}, 'open', ${newest}, 1, ${newest}, ${now},
             ${now}
      WHERE ${fresh}`,
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, actor_user_id, message_kind,
         message_id, created_at)
      SELECT ${caseId}, 'created', 'open', ${who.origin}, ${who.userSql},
             'received', ${ids[0]}, ${now}
      WHERE ${fresh}`,
    sql`DELETE FROM case_pending
        WHERE email_id IN ${jsonList(ids)} AND ${fresh}`,
    sql`
      INSERT INTO case_messages
        (case_id, message_kind, message_id, origin, message_at, created_at)
      SELECT ${caseId}, 'received', e.id, 'customer', e.received_at, ${now}
      FROM emails e
      WHERE e.id IN ${jsonList(ids)} AND ${fresh}`,
  ]);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

/** Moves messages of `from` to a new case. */
async function separate(
  db: Db,
  input: { caseId: string; from: string; refs: MessageRef[]; now: number },
): Promise<boolean> {
  const { caseId, from, refs, now } = input;
  const moved = refs.map(refKey);
  const movedSet = new Set(moved);
  // A customer message of case `c` that stays and is not in Junk.
  const stayingOutsideJunk = sql`
    SELECT 1 FROM case_messages cm
    WHERE cm.case_id = c.id AND cm.origin = 'customer'
      AND cm.message_kind || ':' || cm.message_id NOT IN ${jsonList(moved)}
      AND NOT EXISTS (
        SELECT 1 FROM mailbox_message_state m
        WHERE m.message_kind = 'received' AND m.message_id = cm.message_id
          AND m.spam_at IS NOT NULL)`;
  const [old] = await db.all<{
    status: CaseStatus;
    revision: number;
    staying: number;
    outside: number;
  }>(sql`
    SELECT c.status, c.revision,
      (SELECT COUNT(*) FROM case_messages cm
       WHERE cm.case_id = c.id AND cm.message_kind = 'received'
         AND cm.message_kind || ':' || cm.message_id
             NOT IN ${jsonList(moved)}) AS staying,
      EXISTS (${stayingOutsideJunk}) AS outside
    FROM cases c WHERE c.id = ${from}`);
  if (!old) return false;
  if (old.staying === 0) {
    throw new InvalidMessageStateError(
      "At least one received message must stay in the case",
    );
  }

  // Back to the status it had, when it is open only because of the moved
  // messages: the newest lines of its history are all theirs, and before the
  // first of them it was waiting or done. Read newest first, as far as that
  // run goes. A status set since ends the run, by hand or by a junk mark: a
  // junk mark's line names one message and speaks for every message the
  // mark moved, so it says nothing about the moved ones alone. Anything
  // written to the history after this read stops the batch (`intact`): an
  // owner, a snooze or a delivered reply does not raise the revision.
  //
  // One junk mark's line does belong to the run: the one that put the case
  // back when mail left Junk, if no customer message outside Junk stays.
  // The mail it spoke for is then all leaving, and what stays is the case
  // the junk mark had resolved.
  const recent = await db.all<{
    id: number;
    type: string;
    from_value: string | null;
    to_value: string | null;
    message_kind: string | null;
    message_id: string | null;
  }>(sql`
    SELECT id, type, from_value, to_value, message_kind, message_id
    FROM case_events
    WHERE case_id = ${from} ORDER BY id DESC LIMIT ${HISTORY_READ}`);
  const newestEvent = recent[0]?.id ?? null;
  let before: string | null = null;
  let run = 0;
  // What the case was before a junk mark resolved it, when the "done"
  // before the run is that mark's doing.
  let beforeMark: string | null = null;
  for (const event of recent) {
    if (
      !old.outside &&
      event.type === "status_changed" &&
      event.message_id !== null &&
      event.to_value !== "done"
    ) {
      run++;
      before = event.from_value;
      // The line put back what the mark had found.
      beforeMark = event.to_value;
      continue;
    }
    if (
      event.type === "status_changed" ||
      event.message_id === null ||
      !movedSet.has(`${event.message_kind}:${event.message_id}`)
    ) {
      break;
    }
    run++;
    // The oldest line of the run that carries a status says what the status
    // was before it. A run that reaches the case's first line has none.
    if (event.type === "created") before = null;
    else if (STATUS_LINES.has(event.type)) before = event.from_value;
  }
  // "Done" before the run may be a junk mark's doing: the line that said so
  // names a message. Whether that still holds depends on the mail that
  // stays, not on the history.
  // - Customer mail outside Junk stays (it left Junk while the case was
  //   open for the moved mail): the mark's resolution is over, and the case
  //   goes back to what it was before the mark.
  // - None stays: the case is resolved again, with a line like the mark's:
  //   it names the newest customer message left in Junk and the status from
  //   before the mark. Taking that mail out of Junk later puts the case
  //   back to that status (`junkCaseStatements`).
  if (before === "done" && beforeMark === null) {
    // The line that said "done": the newest before the run that sets a
    // status. Beyond the lines read, it is looked up by itself.
    let said = recent
      .slice(run)
      .find(
        (event) =>
          event.type === "created" ||
          event.type === "status_changed" ||
          event.type === "customer_replied" ||
          (event.type === "replied" && event.to_value !== event.from_value),
      );
    if (!said && recent.length === HISTORY_READ) {
      [said] = await db.all<(typeof recent)[number]>(sql`
        SELECT id, type, from_value, to_value, message_kind, message_id
        FROM case_events
        WHERE case_id = ${from} AND id < ${recent[recent.length - 1]!.id}
          AND (type IN ('created', 'status_changed', 'customer_replied')
            OR (type = 'replied' AND to_value IS NOT from_value))
        ORDER BY id DESC LIMIT 1`);
    }
    if (
      said?.type === "status_changed" &&
      said.to_value === "done" &&
      said.message_id !== null
    ) {
      beforeMark = said.from_value;
    }
  }
  const byJunkMark = before === "done" && beforeMark !== null;
  let restoreTo: CaseStatus | null = null;
  let leftToJunk = false;
  if (old.status === "open" && run < recent.length) {
    if (byJunkMark && old.outside) {
      restoreTo = beforeMark === "waiting" ? "waiting" : null;
    } else if (before === "waiting" || before === "done") {
      restoreTo = before;
      leftToJunk = byJunkMark;
    }
  }

  const who = caseActor();
  // The first statement checks that the case is as it was read, with every
  // chosen message in it, a received one staying, and the mail that stays
  // on the same side of Junk (a junk mark on it need not change the case).
  // The others apply only if it did: the new case exists.
  const intact = sql`c.revision = ${old.revision}
    AND (SELECT MAX(ev.id) FROM case_events ev WHERE ev.case_id = c.id)
        IS ${newestEvent}
    AND (SELECT COUNT(*) FROM case_messages cm
         WHERE cm.case_id = c.id
           AND cm.message_kind || ':' || cm.message_id IN ${jsonList(moved)}
        ) = ${moved.length}
    AND EXISTS (
      SELECT 1 FROM case_messages cm
      WHERE cm.case_id = c.id AND cm.message_kind = 'received'
        AND cm.message_kind || ':' || cm.message_id
            NOT IN ${jsonList(moved)})
    AND EXISTS (${stayingOutsideJunk}) = ${old.outside}
    AND ${casesOnSql(sql`c.inbox`)}`;
  const made = sql`EXISTS (SELECT 1 FROM cases WHERE id = ${caseId})`;
  // When the earlier status is restored.
  const restorable = sql`c.status = 'open'`;
  const movedMessages = sql`
    FROM case_messages cm
    WHERE cm.case_id = ${from}
      AND cm.message_kind || ':' || cm.message_id IN ${jsonList(moved)}`;
  const statements: SQL[] = [
    // Open since its newest received message. One revision above the old
    // case's, so a reply still on its way that moved with it sets nothing.
    sql`
      INSERT INTO cases
        (id, inbox, status, status_changed_at, revision, last_message_at,
         created_at, updated_at)
      SELECT ${caseId}, c.inbox, 'open',
        (SELECT MAX(cm.message_at) ${movedMessages}
           AND cm.message_kind = 'received'),
        c.revision + 1,
        (SELECT MAX(cm.message_at) ${movedMessages}),
        ${now}, ${now}
      FROM cases c WHERE c.id = ${from} AND ${intact}`,
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         created_at)
      SELECT ${caseId}, 'created', ${from}, 'open', ${who.origin},
             ${who.userSql}, ${now}
      WHERE ${made}`,
    sql`
      INSERT INTO case_events
        (case_id, type, to_value, origin, actor_user_id, created_at)
      SELECT ${from}, 'separated', ${caseId}, ${who.origin}, ${who.userSql},
             ${now}
      WHERE ${made}`,
  ];
  if (restoreTo) {
    // Read before the messages move: the moved ones are still in the case.
    const leftInJunk = leftToJunk
      ? sql`(SELECT cm.message_id FROM case_messages cm
             WHERE cm.case_id = c.id AND cm.message_kind = 'received'
               AND cm.origin = 'customer'
               AND cm.message_kind || ':' || cm.message_id
                   NOT IN ${jsonList(moved)}
             ORDER BY cm.message_at DESC, cm.id DESC LIMIT 1)`
      : sql`NULL`;
    // A junk mark's line says what the case was before the mark: that is
    // what it goes back to when the mail leaves Junk.
    const was = leftToJunk ? sql`${beforeMark}` : sql`c.status`;
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         message_kind, message_id, created_at)
      SELECT c.id, 'status_changed', ${was}, ${restoreTo}, ${who.origin},
             ${who.userSql},
             CASE WHEN ${leftInJunk} IS NOT NULL THEN 'received' END,
             ${leftInJunk}, ${now}
      FROM cases c
      WHERE c.id = ${from} AND ${restorable} AND ${made}`);
  }
  statements.push(
    sql`
      UPDATE case_messages SET case_id = ${caseId}
      WHERE case_id = ${from}
        AND message_kind || ':' || message_id IN ${jsonList(moved)}
        AND ${made}`,
    sql`
      UPDATE cases AS c SET
        status = CASE WHEN ${restoreTo} IS NOT NULL AND ${restorable}
                      THEN ${restoreTo} ELSE c.status END,
        status_changed_at = CASE
          WHEN ${restoreTo} IS NOT NULL AND ${restorable}
          THEN ${now} ELSE c.status_changed_at END,
        snoozed_until = CASE
          WHEN ${restoreTo} = 'done' AND ${restorable}
          THEN NULL ELSE c.snoozed_until END,
        revision = c.revision + 1,
        last_message_at = (SELECT MAX(cm.message_at) FROM case_messages cm
                           WHERE cm.case_id = c.id),
        updated_at = ${now}
      WHERE c.id = ${from} AND ${made}`,
  );
  const results = await batchSql(db, statements);
  return (results[0]?.meta?.changes ?? 0) > 0;
}
