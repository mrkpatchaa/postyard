import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { userRowPins } from "../../db/user-row-pins.schema";
import { batchSql } from "../cases/batch";
import { jsonList, type AllowedInboxes } from "../inbox-permissions";
import { buildMessageQuerySql, type MessageQuery } from "./query";
import { setSeenStatement } from "./state";
import type { MessageKind } from "./types";

/**
 * The inbox list's rows (`computeGroupedRows` in people-router.ts) read and
 * written through the per-message state: a person row holds that person's
 * mail outside any group conversation, a group row the mail of one
 * conversation. See docs/mailbox-state.md § Rows in the inbox list.
 */

/** Most messages one row-state request may touch (HTTP boundary limit). */
export const MAX_ROW_STATE_MESSAGES = 5000;

export type RowType = "person" | "group";
export type RowRef = { type: RowType; id: string };

export const rowKey = (ref: RowRef) => `${ref.type}:${ref.id}`;

export type RowMailState = {
  starred: boolean;
  pinned: boolean;
  trashedAt: number | null;
  archivedAt: number | null;
  snoozedUntil: number | null;
  inInbox: boolean;
  /** At least one received message not in Trash: archive and snooze apply. */
  hasReceived: boolean;
  /** Unseen eligible received messages. */
  unreadCount: number;
  /** Unseen received messages in Inbox whose conversation is not snoozed. */
  inboxUnreadCount: number;
};

/** A row's message as the row actions need it. */
export type RowMessage = {
  kind: MessageKind;
  id: string;
  inbox: string;
  personId: string | null;
  conversationId: string | null;
  archivedAt: number | null;
  spamAt: number | null;
  trashedAt: number | null;
  starredAt: number | null;
  conversationKey: string | null;
  /** The conversation's wake time while it is snoozed, else null. */
  snoozedUntil: number | null;
  occurredAt: number;
};

/**
 * The message query for some rows: person rows by person (outside any group
 * conversation), group rows by conversation. Each list is bound as one JSON
 * value, so any number of rows stays under D1's 100-parameter limit.
 */
function rowQueries(
  items: RowRef[] | undefined,
): Array<
  Pick<MessageQuery, "personIds" | "conversationId" | "conversationIds">
> {
  if (items === undefined) return [{}];
  const personIds = items.filter((i) => i.type === "person").map((i) => i.id);
  const conversationIds = items
    .filter((i) => i.type === "group")
    .map((i) => i.id);
  const out: Array<
    Pick<MessageQuery, "personIds" | "conversationId" | "conversationIds">
  > = [];
  if (personIds.length > 0) out.push({ personIds, conversationId: null });
  if (conversationIds.length > 0) out.push({ conversationIds });
  return out;
}

/** The row a message belongs to, as SQL over the message query's columns. */
const ROW_TYPE = sql.raw(
  `CASE WHEN conversation_id IS NULL THEN 'person' ELSE 'group' END`,
);
const ROW_ID = sql.raw(`COALESCE(conversation_id, person_id)`);

/**
 * Star, pin, archive, trash, snooze and unread for every row with an eligible
 * (not spam) message in the viewer's inboxes, or only for `items`. A row with
 * no eligible message is absent from the map: it is in no folder of the list.
 */
export async function rowMailState(
  db: DrizzleD1Database<any>,
  viewer: { userId: string },
  allowed: AllowedInboxes,
  now: number,
  items?: RowRef[],
): Promise<Map<string, RowMailState>> {
  const out = new Map<string, RowMailState>();
  for (const filter of rowQueries(items)) {
    const built = buildMessageQuerySql(allowed, {
      ...filter,
      viewer,
      withState: true,
      limit: null,
      now,
    });
    if (!built) continue;
    const rows = await db.all<{
      type: RowType;
      id: string;
      starred: number;
      untrashed: number;
      last_trashed: number | null;
      inbox_state: number;
      inbox_awake: number;
      inbox_snoozed: number;
      earliest_wake: number | null;
      archived: number;
      last_archived: number | null;
      received: number;
      unseen: number;
      inbox_unseen: number;
    }>(sql`
      SELECT
        type,
        id,
        MAX(starred_at IS NOT NULL) AS starred,
        SUM(trashed_at IS NULL) AS untrashed,
        MAX(trashed_at) AS last_trashed,
        SUM(in_inbox) AS inbox_state,
        SUM(in_inbox AND snoozed_until IS NULL) AS inbox_awake,
        SUM(in_inbox AND snoozed_until IS NOT NULL) AS inbox_snoozed,
        MIN(CASE WHEN in_inbox THEN snoozed_until END) AS earliest_wake,
        SUM(kind = 'received' AND archived_at IS NOT NULL AND trashed_at IS NULL) AS archived,
        MAX(CASE WHEN kind = 'received' AND trashed_at IS NULL THEN archived_at END) AS last_archived,
        SUM(kind = 'received' AND trashed_at IS NULL) AS received,
        SUM(unseen) AS unseen,
        SUM(unseen AND in_inbox AND snoozed_until IS NULL) AS inbox_unseen
      FROM (
        SELECT
          ${ROW_TYPE} AS type,
          ${ROW_ID} AS id,
          kind,
          starred_at,
          archived_at,
          trashed_at,
          snoozed_until,
          (kind = 'received' AND archived_at IS NULL AND trashed_at IS NULL) AS in_inbox,
          (kind = 'received' AND CASE WHEN user_state_present = 1
            THEN seen_at IS NULL ELSE is_read = 0 END) AS unseen
        FROM (${built.statement})
        WHERE spam_at IS NULL
      )
      WHERE id IS NOT NULL
      GROUP BY type, id
    `);
    for (const r of rows) {
      const trashed = r.untrashed === 0;
      out.set(rowKey(r), {
        starred: r.starred === 1,
        pinned: false,
        trashedAt: trashed ? r.last_trashed : null,
        archivedAt:
          !trashed && r.inbox_state === 0 && r.archived > 0
            ? r.last_archived
            : null,
        snoozedUntil:
          r.inbox_state > 0 && r.inbox_snoozed === r.inbox_state
            ? r.earliest_wake
            : null,
        inInbox: r.inbox_awake > 0,
        hasReceived: r.received > 0,
        unreadCount: r.unseen,
        inboxUnreadCount: r.inbox_unseen,
      });
    }
  }

  const pinWhere = [eq(userRowPins.userId, viewer.userId)];
  if (items !== undefined) {
    pinWhere.push(
      sql`(${userRowPins.itemType} || ':' || ${userRowPins.itemId}) IN ${jsonList(items.map(rowKey))}`,
    );
  }
  const pins = await db
    .select({ type: userRowPins.itemType, id: userRowPins.itemId })
    .from(userRowPins)
    .where(and(...pinWhere));
  for (const pin of pins) {
    // A pin whose row has no eligible message left is never shown.
    const state = out.get(`${pin.type}:${pin.id}`);
    if (state) state.pinned = true;
  }
  return out;
}

/**
 * The messages of some rows in the caller's inboxes, with the viewer's state,
 * newest first, at most `limit` of them (callers pass one over their cap to
 * tell "at the cap" from "over it").
 */
export async function rowMessages(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  viewer: { userId: string },
  items: RowRef[],
  now: number,
  limit: number,
): Promise<RowMessage[]> {
  const out: RowMessage[] = [];
  for (const filter of rowQueries(items)) {
    const built = buildMessageQuerySql(allowed, {
      ...filter,
      viewer,
      withState: true,
      limit: null,
      now,
    });
    if (!built) continue;
    const rows = await db.all<{
      kind: MessageKind;
      id: string;
      inbox: string;
      person_id: string | null;
      conversation_id: string | null;
      archived_at: number | null;
      spam_at: number | null;
      trashed_at: number | null;
      starred_at: number | null;
      conversation_key: string | null;
      snoozed_until: number | null;
      occurred_at: number;
    }>(sql`
      SELECT kind, id, inbox, person_id, conversation_id, archived_at, spam_at,
        trashed_at, starred_at, conversation_key, snoozed_until, occurred_at
      FROM (${built.statement})
      LIMIT ${limit - out.length}
    `);
    for (const r of rows) {
      out.push({
        kind: r.kind,
        id: r.id,
        inbox: r.inbox,
        personId: r.person_id,
        conversationId: r.conversation_id,
        archivedAt: r.archived_at,
        spamAt: r.spam_at,
        trashedAt: r.trashed_at,
        starredAt: r.starred_at,
        conversationKey: r.conversation_key,
        snoozedUntil: r.snoozed_until,
        occurredAt: r.occurred_at,
      });
    }
    if (out.length >= limit) break;
  }
  return out;
}

/** Which of `items` have at least one message in the caller's inboxes. */
export async function visibleRows(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  items: RowRef[],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const filter of rowQueries(items)) {
    const built = buildMessageQuerySql(allowed, { ...filter, limit: null });
    if (!built) continue;
    const rows = await db.all<{ type: RowType; id: string }>(sql`
      SELECT DISTINCT ${ROW_TYPE} AS type, ${ROW_ID} AS id
      FROM (${built.statement})
    `);
    for (const r of rows) if (r.id !== null) out.add(rowKey(r));
  }
  return out;
}

type SeenFilter = Pick<
  MessageQuery,
  "personIds" | "conversationIds" | "inboxes" | "messageRefs"
>;

/** `people.unread_count` of the people of these messages, from the messages. */
const recountPeople = (messages: SQL) => sql`
  UPDATE people SET unread_count = (
    SELECT COUNT(*) FROM emails e WHERE e.person_id = people.id AND e.is_read = 0)
  WHERE id IN (SELECT person_id FROM emails WHERE ${messages})`;

/**
 * Mark received mail read: some people's or conversations' messages for one
 * user, and `shared` (a condition on `emails`) in `emails.is_read`. A message
 * the user never touched follows `is_read`, so their own state is written
 * first. It is one transaction, so `changed`, the messages that were unread
 * for the user, is exactly what it changed for them.
 */
export async function markRowsRead(
  db: DrizzleD1Database<any>,
  userId: string | undefined,
  allowed: AllowedInboxes,
  filter: SeenFilter,
  shared: SQL,
): Promise<{ affected: number; changed: string[] }> {
  const built =
    userId === undefined
      ? null
      : buildMessageQuerySql(allowed, {
          ...filter,
          viewer: { userId },
          unseen: true,
          limit: null,
        });
  const results = await batchSql(db, [
    ...(userId !== undefined && built
      ? [setSeenStatement(userId, built.statement, true)]
      : []),
    sql`UPDATE emails SET is_read = 1 WHERE ${shared} AND is_read = 0
      RETURNING id`,
    recountPeople(shared),
  ]);
  return {
    affected: results.at(-2)!.results.length,
    changed: built ? messageIds(results[0]) : [],
  };
}

const messageIds = (result: D1Result) =>
  (result.results as { id: string }[]).map((row) => row.id);

/** The folders whose rows "mark unread" looks in; `all` is all but Trash. */
export const UNREAD_FOLDERS = [
  "all",
  "inbox",
  "archive",
  "snoozed",
  "trash",
] as const;

/**
 * Mark the newest received message of each row unread for one user, and in
 * `emails.is_read`: of the row's own messages in this folder and, when one is
 * given, this inbox. `rows` are the rows that have such a message, `changed`
 * the messages that were read for the user before, read in the transaction
 * that changes them.
 */
export async function markRowsUnread(
  db: DrizzleD1Database<any>,
  userId: string,
  allowed: AllowedInboxes,
  items: RowRef[],
  scope: { folder: (typeof UNREAD_FOLDERS)[number]; inbox?: string },
): Promise<{ rows: RowRef[]; changed: string[] }> {
  const newest: Array<RowRef & { message: string }> = [];
  for (const filter of rowQueries(items)) {
    const built = buildMessageQuerySql(allowed, {
      ...filter,
      ...(scope.inbox === undefined ? {} : { inboxes: [scope.inbox] }),
      ...(scope.folder === "all"
        ? { includeTrashed: false }
        : { folder: scope.folder }),
      direction: "inbound",
      withState: true,
      limit: null,
    });
    if (!built) continue;
    newest.push(
      ...(await db.all<RowRef & { message: string }>(sql`
        SELECT type, id, message FROM (
          SELECT ${ROW_TYPE} AS type, ${ROW_ID} AS id, id AS message,
            ROW_NUMBER() OVER (
              PARTITION BY ${ROW_TYPE}, ${ROW_ID}
              ORDER BY occurred_at DESC, id DESC) AS nth
          FROM (${built.statement})
          WHERE kind = 'received' AND spam_at IS NULL
        ) WHERE nth = 1`)),
    );
  }
  if (newest.length === 0) return { rows: [], changed: [] };
  const ids = jsonList(newest.map((row) => row.message));
  const [before] = await batchSql(db, [
    sql`SELECT e.id AS id FROM emails e
      LEFT JOIN message_user_state mus ON mus.user_id = ${userId}
        AND mus.message_kind = 'received' AND mus.message_id = e.id
      WHERE e.id IN ${ids} AND CASE WHEN mus.message_id IS NULL
        THEN e.is_read = 1 ELSE mus.seen_at IS NOT NULL END`,
    setSeenStatement(
      userId,
      sql`SELECT id FROM emails WHERE id IN ${ids}`,
      false,
    ),
    sql`UPDATE emails SET is_read = 0 WHERE id IN ${ids}`,
    recountPeople(sql`id IN ${ids}`),
  ]);
  return {
    rows: newest.map(({ type, id }) => ({ type, id })),
    changed: messageIds(before),
  };
}

/** The row a message belongs to. */
export function rowOf(message: RowMessage): RowRef | null {
  if (message.conversationId)
    return { type: "group", id: message.conversationId };
  if (message.personId) return { type: "person", id: message.personId };
  return null;
}
