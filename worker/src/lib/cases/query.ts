// Reads of support cases (docs/cases.md): the queue and its views, one case
// with its history, and the case of a message. A reader sees the cases of
// the inboxes they can open that have cases on, and no other.
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type {
  CaseEventType,
  CaseOrigin,
  CaseStatus,
} from "../../db/cases.schema";
import {
  inboxScopeSql,
  jsonList,
  type AllowedInboxes,
} from "../inbox-permissions";
import { InvalidCursorError } from "../messages/cursor";
import type { MessageRef } from "../messages/types";
import { batchSql } from "./batch";
import { canOpenSql, casesOnSql } from "./enabled";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

export const CASE_VIEWS = [
  "open",
  "mine",
  "unassigned",
  "waiting",
  "snoozed",
  "done",
] as const;
export type CaseView = (typeof CASE_VIEWS)[number];

export const CASES_PER_PAGE = 50;
/** One case is read with its newest messages and history lines, up to these. */
export const CASE_MESSAGES_READ = 200;
export const CASE_EVENTS_READ = 500;
const OTHER_CASES_READ = 20;

export interface CaseSummary {
  id: string;
  inbox: string;
  status: CaseStatus;
  /** For an open case: since when the team owes the next step. */
  statusChangedAt: number;
  /** Send it back with a status change, so it applies to what was seen. */
  revision: number;
  /** Null when nobody has it, or its owner can no longer open the inbox. */
  assignedUserId: string | null;
  /** Null unless the case is snoozed now. */
  snoozedUntil: number | null;
  lastMessageAt: number;
  createdAt: number;
  /** Of its first message. */
  subject: string | null;
  /** Who wrote its first customer message. */
  customer: { personId: string; email: string; name: string | null } | null;
  messageCount: number;
}

type SummaryRow = {
  id: string;
  inbox: string;
  status: CaseStatus;
  status_changed_at: number;
  revision: number;
  owner: string | null;
  snoozed_until: number | null;
  last_message_at: number;
  created_at: number;
  subject: string | null;
  person_id: string | null;
  person_email: string | null;
  person_name: string | null;
  message_count: number;
  /** The case's rowid: what breaks a tie in the lists' order. */
  seq: number;
};

/**
 * The case's owner while that user can open the inbox, else NULL: a case
 * whose owner lost access counts as unassigned. Worked out at each read, so
 * every way of losing access is covered.
 */
const ownerSql = sql`(CASE
  WHEN ${canOpenSql(sql`c.assigned_user_id`, sql`c.inbox`)}
  THEN c.assigned_user_id END)`;

const asleepSql = (now: number) => sql`COALESCE(c.snoozed_until > ${now}, 0)`;

/** The cases a reader may see: inboxes they can open that have cases on. */
const readableSql = (allowed: AllowedInboxes) =>
  sql`${casesOnSql(sql`c.inbox`)} ${inboxScopeSql(allowed, sql`c.inbox`)}`;

/**
 * `from` is what the cases are read from, as `c`: the table, or the table
 * joined to the ids to read.
 */
function summarySelect(now: number, from: SQL = sql`cases c`): SQL {
  return sql`
    SELECT c.id, c.inbox, c.status, c.status_changed_at, c.revision,
      ${ownerSql} AS owner,
      CASE WHEN ${asleepSql(now)} THEN c.snoozed_until END AS snoozed_until,
      c.last_message_at, c.created_at,
      COALESCE(
        (SELECT e.subject FROM case_messages cm
         JOIN emails e ON e.id = cm.message_id
         WHERE cm.case_id = c.id AND cm.message_kind = 'received'
         ORDER BY cm.message_at, cm.id LIMIT 1),
        (SELECT se.subject FROM case_messages cm
         JOIN sent_emails se ON se.id = cm.message_id
         WHERE cm.case_id = c.id AND cm.message_kind = 'sent'
         ORDER BY cm.message_at, cm.id LIMIT 1)) AS subject,
      p.id AS person_id, p.email AS person_email, p.name AS person_name,
      (SELECT COUNT(*) FROM case_messages cm WHERE cm.case_id = c.id)
        AS message_count,
      c.rowid AS seq
    FROM ${from}
    LEFT JOIN people p ON p.id = (
      SELECT e.person_id FROM case_messages cm
      JOIN emails e ON e.id = cm.message_id
      WHERE cm.case_id = c.id AND cm.message_kind = 'received'
        AND cm.origin = 'customer'
      ORDER BY cm.message_at, cm.id LIMIT 1)`;
}

function toSummary(row: SummaryRow): CaseSummary {
  return {
    id: row.id,
    inbox: row.inbox,
    status: row.status,
    statusChangedAt: row.status_changed_at,
    revision: row.revision,
    assignedUserId: row.owner,
    snoozedUntil: row.snoozed_until,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    subject: row.subject,
    customer:
      row.person_id && row.person_email
        ? {
            personId: row.person_id,
            email: row.person_email,
            name: row.person_name,
          }
        : null,
    messageCount: row.message_count,
  };
}

/**
 * Which cases a view holds. Open is the queue: what the team owes an answer
 * to and has not put off. Mine and Unassigned are parts of it.
 */
function viewSql(view: CaseView, userId: string, now: number): SQL {
  const asleep = asleepSql(now);
  switch (view) {
    case "open":
      return sql`c.status = 'open' AND NOT ${asleep}`;
    case "mine":
      return sql`c.status = 'open' AND NOT ${asleep}
        AND c.assigned_user_id = ${userId} AND ${ownerSql} = ${userId}`;
    case "unassigned":
      return sql`c.status = 'open' AND NOT ${asleep} AND ${ownerSql} IS NULL`;
    case "waiting":
      return sql`c.status = 'waiting' AND NOT ${asleep}`;
    case "snoozed":
      return sql`c.status IN ('open', 'waiting') AND ${asleep}`;
    case "done":
      return sql`c.status = 'done'`;
  }
}

/** The queue is read longest wait first; every other view newest first. */
const oldestFirst = (view: CaseView) =>
  view === "open" || view === "mine" || view === "unassigned";

type Cursor = { at: number; seq: number };

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify([cursor.at, cursor.seq]));
}

function decodeCursor(value: string): Cursor {
  try {
    const [at, seq] = JSON.parse(atob(value)) as unknown[];
    if (Number.isInteger(at) && Number.isInteger(seq)) {
      return { at: at as number, seq: seq as number };
    }
  } catch {
    // Falls through.
  }
  throw new InvalidCursorError("Invalid case cursor");
}

/** The inboxes with cases on that the reader can open, lowercased. */
export async function readableCaseInboxes(
  db: Db,
  allowed: AllowedInboxes,
): Promise<string[]> {
  const rows = await db.all<{ inbox: string }>(sql`
    SELECT DISTINCT lower(trim(s.email)) AS inbox FROM sender_identities s
    WHERE s.cases_since IS NOT NULL
      ${inboxScopeSql(allowed, sql`lower(trim(s.email))`)}
    ORDER BY 1`);
  return rows.map((row) => row.inbox);
}

export interface CasePage {
  cases: CaseSummary[];
  nextCursor: string | null;
}

/**
 * The most inboxes a list over several is read from one at a time. Beyond
 * that it is read in one pass by `cases_status_changed_idx`.
 */
const INBOXES_READ_APART = 20;

/**
 * One page of a view, over one inbox or every inbox the reader can open.
 * Null for an inbox the reader cannot open or that has cases off.
 *
 * Read in index order (`cases_inbox_status_idx`), one inbox at a time: a
 * list over several inboxes takes the head of each, in one batch, keeps
 * the first page of them all and reads those cases by id. So a page of a
 * view of one status costs about a page per inbox, however many cases the
 * other inboxes hold. Reading them together by time would step over every
 * case of that status in the inboxes the reader cannot open, and resolved
 * cases only grow. `snoozed` spans two statuses: it reads the inbox's
 * unresolved cases and sorts the snoozed ones, which is what the counts
 * read too.
 *
 * A reader with more inboxes than `INBOXES_READ_APART` gets the one pass by
 * time after all, with the inboxes as a filter. The `+` keeps SQLite off
 * the inbox index there, which would read every case of the view and sort
 * them.
 *
 * Ties in time follow the order the cases were stored in (the rowid both
 * indexes end with). The inboxes are read first and bound: asking "is this
 * inbox's setting on" for each case would be turned into a join that loses
 * the order.
 */
export async function listCases(
  db: Db,
  allowed: AllowedInboxes,
  query: {
    view: CaseView;
    userId: string;
    inbox?: string;
    cursor?: string;
    now: number;
  },
): Promise<CasePage | null> {
  const { view, now } = query;
  const ascending = oldestFirst(view);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const asked = query.inbox?.trim().toLowerCase();
  const readable = await readableCaseInboxes(db, allowed);
  const inboxes =
    asked === undefined
      ? readable
      : readable.filter((inbox) => inbox === asked);
  if (inboxes.length === 0) {
    return asked === undefined ? { cases: [], nextCursor: null } : null;
  }

  const inView = viewSql(view, query.userId, now);
  const after = !cursor
    ? sql``
    : ascending
      ? sql`AND (c.status_changed_at, c.rowid) > (${cursor.at}, ${cursor.seq})`
      : sql`AND (c.status_changed_at, c.rowid) < (${cursor.at}, ${cursor.seq})`;
  const order = ascending
    ? sql`c.status_changed_at, c.rowid`
    : sql`c.status_changed_at DESC, c.rowid DESC`;
  const limit = CASES_PER_PAGE + 1;

  let rows: SummaryRow[];
  let more: boolean;
  let end: Cursor | null;
  if (inboxes.length === 1 || inboxes.length > INBOXES_READ_APART) {
    const scope =
      inboxes.length === 1
        ? sql`c.inbox = ${inboxes[0]}`
        : sql`+c.inbox IN ${jsonList(inboxes)}`;
    const read = await db.all<SummaryRow>(sql`
      ${summarySelect(now)}
      WHERE ${inView} AND ${scope} ${after}
      ORDER BY ${order}
      LIMIT ${limit}`);
    rows = read.slice(0, CASES_PER_PAGE);
    more = read.length > CASES_PER_PAGE;
    const last = rows[rows.length - 1];
    end = last ? { at: last.status_changed_at, seq: last.seq } : null;
  } else {
    const heads = await batchSql(
      db,
      inboxes.map(
        (inbox) => sql`
          SELECT c.id, c.status_changed_at AS at, c.rowid AS seq
          FROM cases c
          WHERE ${inView} AND c.inbox = ${inbox} ${after}
          ORDER BY ${order}
          LIMIT ${limit}`,
      ),
    );
    const merged = heads
      .flatMap((head) => head.results as (Cursor & { id: string })[])
      .sort((a, b) =>
        ascending ? a.at - b.at || a.seq - b.seq : b.at - a.at || b.seq - a.seq,
      );
    const kept = merged.slice(0, CASES_PER_PAGE);
    more = merged.length > CASES_PER_PAGE;
    const last = kept[kept.length - 1];
    end = last ? { at: last.at, seq: last.seq } : null;
    // A case that left the view since the heads were read is left out.
    // Read by id, one lookup a case (CROSS JOIN fixes that order): left to
    // itself SQLite reads every case of the view's status and keeps these.
    const ids = JSON.stringify(kept.map((item) => item.id));
    const found =
      kept.length === 0
        ? []
        : await db.all<SummaryRow>(sql`
            ${summarySelect(
              now,
              sql`json_each(${ids}) k CROSS JOIN cases c ON c.id = k.value`,
            )}
            WHERE ${inView}`);
    const byId = new Map(found.map((row) => [row.id, row]));
    rows = kept.flatMap((item) => byId.get(item.id) ?? []);
  }
  return {
    cases: rows.map(toSummary),
    nextCursor: more && end ? encodeCursor(end) : null,
  };
}

/** The views that are counted: every one but Done, which only grows. */
export const COUNTED_VIEWS = [
  "open",
  "mine",
  "unassigned",
  "waiting",
  "snoozed",
] as const satisfies readonly CaseView[];
export type CaseCounts = { inbox: string } & Record<
  (typeof COUNTED_VIEWS)[number],
  number
>;

/**
 * How many cases each view holds, for each inbox with cases on that the
 * reader can open. An inbox with no case yet is listed too: the list is also
 * how a client learns which inboxes use cases. Reads the cases that are not
 * resolved and no other, so the cost follows the work in hand, not the age
 * of the inbox; that is why Done has no count.
 */
export async function countCases(
  db: Db,
  allowed: AllowedInboxes,
  userId: string,
  now: number,
): Promise<CaseCounts[]> {
  const count = (view: CaseView) =>
    sql`COUNT(CASE WHEN ${viewSql(view, userId, now)} THEN 1 END)`;
  return db.all<CaseCounts>(sql`
    SELECT s.inbox AS inbox,
      ${count("open")} AS open, ${count("mine")} AS mine,
      ${count("unassigned")} AS unassigned, ${count("waiting")} AS waiting,
      ${count("snoozed")} AS snoozed
    FROM (
      SELECT DISTINCT lower(trim(email)) AS inbox FROM sender_identities
      WHERE cases_since IS NOT NULL) s
    LEFT JOIN cases c
      ON c.inbox = s.inbox AND c.status IN ('open', 'waiting')
    WHERE 1 ${inboxScopeSql(allowed, sql`s.inbox`)}
    GROUP BY s.inbox
    ORDER BY s.inbox`);
}

/** One case, or null when the reader may not see it. */
export async function getCase(
  db: Db,
  allowed: AllowedInboxes,
  caseId: string,
  now: number,
): Promise<CaseSummary | null> {
  const [row] = await db.all<SummaryRow>(sql`
    ${summarySelect(now)}
    WHERE c.id = ${caseId} AND ${readableSql(allowed)}`);
  return row ? toSummary(row) : null;
}

/** The case's newest messages, oldest first, as refs. */
export async function caseMessageRefs(
  db: Db,
  caseId: string,
): Promise<MessageRef[]> {
  const rows = await db.all<{ kind: MessageRef["kind"]; id: string }>(sql`
    SELECT message_kind AS kind, message_id AS id FROM case_messages
    WHERE case_id = ${caseId}
    ORDER BY message_at DESC, id DESC
    LIMIT ${CASE_MESSAGES_READ}`);
  return rows.reverse();
}

export interface CaseEventLine {
  id: number;
  type: CaseEventType;
  /** A status, a user id or a unix time, by `type`. */
  from: string | null;
  to: string | null;
  /** The customer, a rule, or the channel a teammate acted through. */
  origin: CaseOrigin;
  /** The teammate, while their account exists. Never an audit label. */
  actor: { id: string; name: string } | null;
  messageRef: string | null;
  at: number;
}

/** The case's newest history lines, oldest first. */
export async function caseEventLines(
  db: Db,
  caseId: string,
): Promise<CaseEventLine[]> {
  const rows = await db.all<{
    id: number;
    type: CaseEventType;
    from_value: string | null;
    to_value: string | null;
    origin: CaseOrigin;
    actor_id: string | null;
    actor_name: string | null;
    message_kind: string | null;
    message_id: string | null;
    created_at: number;
  }>(sql`
    SELECT ev.id, ev.type, ev.from_value, ev.to_value, ev.origin,
           u.id AS actor_id, u.name AS actor_name,
           ev.message_kind, ev.message_id, ev.created_at
    FROM case_events ev
    LEFT JOIN users u ON u.id = ev.actor_user_id
    WHERE ev.case_id = ${caseId}
    ORDER BY ev.id DESC
    LIMIT ${CASE_EVENTS_READ}`);
  return rows.reverse().map((row) => ({
    id: row.id,
    type: row.type,
    from: row.from_value,
    to: row.to_value,
    origin: row.origin,
    actor:
      row.actor_id !== null
        ? { id: row.actor_id, name: row.actor_name ?? "" }
        : null,
    messageRef:
      row.message_kind && row.message_id
        ? `${row.message_kind}:${row.message_id}`
        : null,
    at: row.created_at,
  }));
}

/**
 * The other cases of this case's customer that are not resolved, newest
 * mail first: the cases with customer mail from the same person, or from a
 * person linked to the same customer. Only cases the reader may see.
 */
export async function otherCasesOfCustomer(
  db: Db,
  allowed: AllowedInboxes,
  caseId: string,
  now: number,
): Promise<CaseSummary[]> {
  const rows = await db.all<SummaryRow>(sql`
    WITH writers AS (
      SELECT DISTINCT e.person_id AS id
      FROM case_messages cm JOIN emails e ON e.id = cm.message_id
      WHERE cm.case_id = ${caseId} AND cm.message_kind = 'received'
        AND cm.origin = 'customer'),
    linked AS (
      SELECT id FROM writers
      UNION
      SELECT other.person_id
      FROM customer_people own
      JOIN customer_people other ON other.customer_id = own.customer_id
      WHERE own.person_id IN (SELECT id FROM writers))
    ${summarySelect(now)}
    WHERE c.id <> ${caseId} AND c.status <> 'done'
      AND c.id IN (
        SELECT cm.case_id
        FROM linked l
        CROSS JOIN emails e ON e.person_id = l.id
        CROSS JOIN case_messages cm
          ON cm.message_kind = 'received' AND cm.message_id = e.id
        WHERE cm.origin = 'customer')
      AND ${readableSql(allowed)}
    ORDER BY c.last_message_at DESC, c.id
    LIMIT ${OTHER_CASES_READ}`);
  return rows.map(toSummary);
}

export interface MessageCase {
  ref: string;
  caseId: string;
  status: CaseStatus;
  assignedUserId: string | null;
}

/**
 * The case of each of these messages that has one the reader may see. A
 * message without one, or of an inbox the reader cannot open, is left out.
 */
export async function casesOfMessages(
  db: Db,
  allowed: AllowedInboxes,
  refs: MessageRef[],
): Promise<MessageCase[]> {
  if (refs.length === 0) return [];
  const rows = await db.all<{
    kind: string;
    id: string;
    case_id: string;
    status: CaseStatus;
    owner: string | null;
  }>(sql`
    SELECT cm.message_kind AS kind, cm.message_id AS id, c.id AS case_id,
           c.status, ${ownerSql} AS owner
    FROM json_each(${JSON.stringify(refs.map((ref) => [ref.kind, ref.id]))}) ref
    JOIN case_messages cm
      ON cm.message_kind = json_extract(ref.value, '$[0]')
      AND cm.message_id = json_extract(ref.value, '$[1]')
    JOIN cases c ON c.id = cm.case_id
    WHERE ${readableSql(allowed)}`);
  return rows.map((row) => ({
    ref: `${row.kind}:${row.id}`,
    caseId: row.case_id,
    status: row.status,
    assignedUserId: row.owner,
  }));
}
