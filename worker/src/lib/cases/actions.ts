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
import { casesOnSql, inboxesWithCases } from "./enabled";
import { replyOriginOf } from "./reply";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/** Messages one separation or start takes. */
export const MAX_CASE_MESSAGES = 100;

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
const changedRows = (result: D1Result | undefined): Changed[] =>
  (result?.results ?? []) as Changed[];

/**
 * Sets or clears the owner of these cases. Returns how many changed.
 *
 * `openedBy` is for a rule: it gives the mail the rule ran on, and the
 * owner is then set only on a case that mail opened, or on one that has
 * none. Without it an "assign to Ana" rule would take a case back from Bob
 * at every reply of the customer.
 */
export async function setCaseOwner(
  db: Db,
  input: {
    caseIds: string[];
    assignee: { id: string; email: string } | null;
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
      : sql`AND (c.assigned_user_id IS NULL OR EXISTS (
          SELECT 1 FROM case_events opened
          WHERE opened.case_id = c.id AND opened.type = 'created'
            AND opened.message_kind = 'received'
            AND opened.message_id = ${input.openedBy}))`;
  const changes = sql`
    c.id IN ${jsonList(input.caseIds)}
    AND c.assigned_user_id IS NOT ${userId}
    AND ${casesOnSql(sql`c.inbox`)}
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
        assigned_user_id = (SELECT id FROM users WHERE id = ${userId}),
        assigned_at = ${userId === null ? null : input.now},
        updated_at = ${input.now}
      WHERE ${changes}
      RETURNING id, inbox`,
  ]);
  const changed = changedRows(results[1]);
  if (who.audited) {
    for (const [inbox, ids] of byInbox(changed)) {
      await recordBulkAudit(db, {
        action: input.assignee
          ? AUDIT_ACTIONS.mailAssigned
          : AUDIT_ACTIONS.mailUnassigned,
        targetType: "case",
        inbox,
        refs: ids,
        summary: (n) =>
          input.assignee
            ? `Assigned ${cases(n)} in ${inbox} to ${input.assignee.email}`
            : `Unassigned ${cases(n)} in ${inbox}`,
        ...(input.assignee
          ? {
              details: {
                assigneeUserId: input.assignee.id,
                assignee: input.assignee.email,
              },
            }
          : {}),
      });
    }
  }
  return changed.length;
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
  if (who.audited) {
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
  return changed.length;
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

/**
 * Resolves a case, or reopens it, by hand. The owner stays, the snooze goes,
 * and the revision goes up, so a reply written before the change no longer
 * sets the status.
 *
 * With `revision`, the change is made only if that is still the case's
 * revision: nobody resolves past mail they have not seen
 * (`MessageStateConflictError`, CASE_CHANGED). A case already in that status
 * is left as it is. Returns whether anything changed.
 */
export async function setCaseStatus(
  db: Db,
  input: {
    caseId: string;
    status: Extract<CaseStatus, "open" | "done">;
    revision?: number;
    now: number;
  },
): Promise<boolean> {
  const who = caseActor();
  const { caseId, status, now } = input;
  const seen =
    input.revision === undefined
      ? sql``
      : sql`AND c.revision = ${input.revision}`;
  const changes = sql`c.id = ${caseId} AND c.status <> ${status}
    AND ${casesOnSql(sql`c.inbox`)} ${seen}`;
  const results = await batchSql(db, [
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id, created_at)
      SELECT c.id, 'status_changed', c.status, ${status}, ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c WHERE ${changes}`,
    sql`
      INSERT INTO case_events
        (case_id, type, from_value, origin, actor_user_id, created_at)
      SELECT c.id, 'unsnoozed', CAST(c.snoozed_until AS TEXT), ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c WHERE ${changes} AND c.snoozed_until > ${now}`,
    sql`
      UPDATE cases AS c SET
        status = ${status},
        status_changed_at = ${now},
        revision = c.revision + 1,
        snoozed_until = NULL,
        updated_at = ${now}
      WHERE ${changes}
      RETURNING id, inbox`,
  ]);
  const [changed] = changedRows(results[2]);
  if (!changed) {
    const [row] = await db.all<{ status: CaseStatus }>(sql`
      SELECT c.status FROM cases c
      WHERE c.id = ${caseId} AND ${casesOnSql(sql`c.inbox`)}`);
    if (!row) throw new MessageStateAccessError();
    if (row.status === status) return false;
    throw new MessageStateConflictError(
      "CASE_CHANGED",
      "The case changed since you opened it. Load it again.",
    );
  }
  if (who.audited) {
    await recordAudit(db, {
      action:
        status === "done"
          ? AUDIT_ACTIONS.caseResolved
          : AUDIT_ACTIONS.caseReopened,
      targetType: "case",
      targetId: changed.id,
      inbox: changed.inbox,
      summary:
        status === "done"
          ? `Resolved a case in ${changed.inbox}`
          : `Reopened a case in ${changed.inbox}`,
    });
  }
  return true;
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
  const [old] = await db.all<{
    status: CaseStatus;
    revision: number;
    staying: number;
  }>(sql`
    SELECT c.status, c.revision,
      (SELECT COUNT(*) FROM case_messages cm
       WHERE cm.case_id = c.id AND cm.message_kind = 'received'
         AND cm.message_kind || ':' || cm.message_id
             NOT IN ${jsonList(moved)}) AS staying
    FROM cases c WHERE c.id = ${from}`);
  if (!old) return false;
  if (old.staying === 0) {
    throw new InvalidMessageStateError(
      "At least one received message must stay in the case",
    );
  }

  // Back to the status it had, when it is open only because a moved message
  // reopened it and nothing else has happened to it since.
  let restoreTo: CaseStatus | null = null;
  if (old.status === "open") {
    const history = await db.all<{
      type: string;
      from_value: string | null;
      message_kind: string | null;
      message_id: string | null;
    }>(sql`
      SELECT type, from_value, message_kind, message_id FROM case_events
      WHERE case_id = ${from} ORDER BY id`);
    const ofMoved = (event: (typeof history)[number]) =>
      event.message_id !== null &&
      movedSet.has(`${event.message_kind}:${event.message_id}`);
    const reopened = history.findIndex(
      (event) => event.type === "customer_replied" && ofMoved(event),
    );
    if (
      reopened !== -1 &&
      history.slice(reopened).every(ofMoved) &&
      (history[reopened].from_value === "waiting" ||
        history[reopened].from_value === "done")
    ) {
      restoreTo = history[reopened].from_value as CaseStatus;
    }
  }

  const who = caseActor();
  // The first statement checks that the case is as it was read, with every
  // chosen message in it and a received one staying. The others apply only
  // if it did: the new case exists.
  const intact = sql`c.revision = ${old.revision}
    AND (SELECT COUNT(*) FROM case_messages cm
         WHERE cm.case_id = c.id
           AND cm.message_kind || ':' || cm.message_id IN ${jsonList(moved)}
        ) = ${moved.length}
    AND EXISTS (
      SELECT 1 FROM case_messages cm
      WHERE cm.case_id = c.id AND cm.message_kind = 'received'
        AND cm.message_kind || ':' || cm.message_id
            NOT IN ${jsonList(moved)})
    AND ${casesOnSql(sql`c.inbox`)}`;
  const made = sql`EXISTS (SELECT 1 FROM cases WHERE id = ${caseId})`;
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
    statements.push(sql`
      INSERT INTO case_events
        (case_id, type, from_value, to_value, origin, actor_user_id,
         created_at)
      SELECT c.id, 'status_changed', c.status, ${restoreTo}, ${who.origin},
             ${who.userSql}, ${now}
      FROM cases c
      WHERE c.id = ${from} AND c.status = 'open' AND ${made}`);
  }
  statements.push(
    sql`
      UPDATE case_messages SET case_id = ${caseId}
      WHERE case_id = ${from}
        AND message_kind || ':' || message_id IN ${jsonList(moved)}
        AND ${made}`,
    sql`
      UPDATE cases AS c SET
        status = CASE WHEN ${restoreTo} IS NOT NULL AND c.status = 'open'
                      THEN ${restoreTo} ELSE c.status END,
        status_changed_at = CASE
          WHEN ${restoreTo} IS NOT NULL AND c.status = 'open'
          THEN ${now} ELSE c.status_changed_at END,
        revision = c.revision + 1,
        last_message_at = (SELECT MAX(cm.message_at) FROM case_messages cm
                           WHERE cm.case_id = c.id),
        updated_at = ${now}
      WHERE c.id = ${from} AND ${made}`,
  );
  const results = await batchSql(db, statements);
  return (results[0]?.meta?.changes ?? 0) > 0;
}
