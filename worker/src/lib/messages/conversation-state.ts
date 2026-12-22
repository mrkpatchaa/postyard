import {
  auditAssign,
  auditSnooze,
  conversationStateBefore,
} from "../audit/mail-events";
import { and, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { emails } from "../../db/emails.schema";
import { inboxConversationState } from "../../db/inbox-conversation-state.schema";
import { sentEmails } from "../../db/sent-emails.schema";
import {
  isInboxAllowed,
  jsonList,
  resolveAllowedInboxes,
  type AllowedInboxes,
} from "../inbox-permissions";
import { users } from "../../db/auth.schema";
import { assertSnoozable, setCaseOwner, setCaseSnooze } from "../cases/actions";
import { casesOnSql, inboxesWithCases } from "../cases/enabled";
import {
  InvalidMessageStateError,
  MessageStateAccessError,
  MessageStateConflictError,
} from "./state";
import type { MessageRef, UnifiedMessage } from "./types";

const LOOKUP_BATCH_SIZE = 40;
export const MAX_SNOOZE_SECONDS = 366 * 24 * 60 * 60;

type ConversationSource = {
  conversationId: string | null;
  personId: string | null;
};

type ResolvedConversation = {
  inbox: string;
  conversationKey: string;
};

const refKey = (ref: MessageRef) => `${ref.kind}:${ref.id}`;

/**
 * The conversation key: a headers-mode inbox's thread (`thread_key`), else
 * the group conversation (`conversation_id`), else the customer
 * (`p:<person_id>`). Callers that only have the last two pass
 * `COALESCE(thread_key, conversation_id)` as `conversationId`.
 */
export function conversationKeySql(alias: {
  threadKey?: SQLWrapper;
  conversationId: SQLWrapper;
  personId: SQLWrapper;
}): SQL<string | null> {
  return alias.threadKey
    ? sql<
        string | null
      >`COALESCE(${alias.threadKey}, ${alias.conversationId}, 'p:' || ${alias.personId})`
    : sql<
        string | null
      >`COALESCE(${alias.conversationId}, 'p:' || ${alias.personId})`;
}

export function conversationKeyOf(
  message: (
    | Pick<UnifiedMessage, "conversationId" | "personId">
    | ConversationSource
  ) & { threadKey?: string | null },
): string | null {
  if (message.threadKey) return message.threadKey;
  if (message.conversationId) return message.conversationId;
  if (message.personId) return `p:${message.personId}`;
  return null;
}

function dedupeRefs(refs: MessageRef[]): MessageRef[] {
  const seen = new Set<string>();
  const result: MessageRef[] = [];
  for (const ref of refs) {
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

/**
 * What a change of owner or snooze applies to. In an inbox with support
 * cases on, the case holds the only owner and snooze (docs/cases.md), so
 * each message stands for its case; elsewhere, for its conversation.
 */
type Targets = { conversations: ResolvedConversation[]; caseIds: string[] };

/**
 * Resolves and checks every message before anything is written: a message
 * the caller may not open, one without a conversation, or one of an inbox
 * with cases that is in no case refuses the whole call.
 *
 * `arrived` is for a rule acting on mail that has just come in: a message
 * that got no case (a machine's answer to nothing we know) is left alone
 * instead.
 */
async function resolveTargets(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  refs: MessageRef[],
  arrived: boolean,
): Promise<Targets> {
  const unique = dedupeRefs(refs);
  if (unique.length === 0) return { conversations: [], caseIds: [] };

  const receivedIds = unique
    .filter((ref) => ref.kind === "received")
    .map((ref) => ref.id);
  const sentIds = unique
    .filter((ref) => ref.kind === "sent")
    .map((ref) => ref.id);

  const byRef = new Map<
    string,
    ConversationSource & { inbox: string; threadKey: string | null }
  >();

  for (let start = 0; start < receivedIds.length; start += LOOKUP_BATCH_SIZE) {
    const batch = receivedIds.slice(start, start + LOOKUP_BATCH_SIZE);
    const rows = await db
      .select({
        id: emails.id,
        inbox: emails.recipient,
        threadKey: emails.threadKey,
        conversationId: emails.conversationId,
        personId: emails.personId,
      })
      .from(emails)
      .where(inArray(emails.id, batch));
    for (const row of rows) byRef.set(`received:${row.id}`, row);
  }

  for (let start = 0; start < sentIds.length; start += LOOKUP_BATCH_SIZE) {
    const batch = sentIds.slice(start, start + LOOKUP_BATCH_SIZE);
    const rows = await db
      .select({
        id: sentEmails.id,
        inbox: sentEmails.fromAddress,
        threadKey: sentEmails.threadKey,
        conversationId: sentEmails.conversationId,
        personId: sentEmails.personId,
      })
      .from(sentEmails)
      .where(inArray(sentEmails.id, batch));
    for (const row of rows) byRef.set(`sent:${row.id}`, row);
  }

  for (const ref of unique) {
    const row = byRef.get(refKey(ref));
    if (!row || !isInboxAllowed(allowed, row.inbox)) {
      throw new MessageStateAccessError();
    }
  }

  const withCases = await inboxesWithCases(
    db,
    [...byRef.values()].map((row) => row.inbox),
  );
  const usesCases = (ref: MessageRef) =>
    withCases.has(byRef.get(refKey(ref))!.inbox.trim().toLowerCase());

  const distinct = new Map<string, ResolvedConversation>();
  for (const ref of unique) {
    if (usesCases(ref)) continue;
    const row = byRef.get(refKey(ref))!;
    const conversationKey = conversationKeyOf(row);
    if (!conversationKey) {
      throw new InvalidMessageStateError(
        "Message has no conversation and cannot be snoozed",
      );
    }
    distinct.set(`${row.inbox}\u0000${conversationKey}`, {
      inbox: row.inbox,
      conversationKey,
    });
  }

  const inCases = unique.filter(usesCases);
  const caseIds = new Set<string>();
  if (inCases.length > 0) {
    const rows = await db.all<{ kind: string; id: string; case_id: string }>(
      sql`
        SELECT cm.message_kind AS kind, cm.message_id AS id, cm.case_id
        FROM json_each(${JSON.stringify(
          inCases.map((ref) => [ref.kind, ref.id]),
        )}) ref
        JOIN case_messages cm
          ON cm.message_kind = json_extract(ref.value, '$[0]')
          AND cm.message_id = json_extract(ref.value, '$[1]')`,
    );
    const caseOf = new Map(
      rows.map((row) => [`${row.kind}:${row.id}`, row.case_id]),
    );
    for (const ref of inCases) {
      const caseId = caseOf.get(refKey(ref));
      if (caseId) caseIds.add(caseId);
      else if (!arrived) {
        throw new MessageStateConflictError(
          "MESSAGE_HAS_NO_CASE",
          "This inbox uses support cases and the message is in none. Start a case for it first.",
        );
      }
    }
  }

  return { conversations: [...distinct.values()], caseIds: [...caseIds] };
}

/**
 * True while `inbox` keeps its owners and snoozes on conversations. Part of
 * each conversation write: cases may have been turned on since the targets
 * were resolved, which clears the inbox's conversation state, and a row
 * written after that would hide mail that no case snoozes.
 */
const keepsConversationState = (inbox: string) =>
  sql`NOT ${casesOnSql(sql`${inbox.trim().toLowerCase()}`)}`;

/**
 * The conversations of `asked` that `written` lacks were left alone by
 * their write: their inbox started using support cases after the targets
 * were read. Says so, once everything else is done.
 */
function assertAllWritten(
  asked: ResolvedConversation[],
  written: ResolvedConversation[],
  cases: number,
): void {
  if (written.length === asked.length) return;
  const skipped = new Set(
    asked.filter((c) => !written.includes(c)).map((c) => c.inbox),
  );
  throw new MessageStateConflictError(
    "INBOX_USES_CASES",
    `${[...skipped].join(", ")} has just started using support cases. Nothing was changed there: try again`,
    written.length + cases,
  );
}

/**
 * Refuses what `snoozeConversations` would refuse for these messages,
 * without writing: for a caller that changes other state in the same call
 * and must not be left half done. `junked` says that call also files the
 * messages as junk, which can resolve their case: with a snooze that is
 * refused for mail of a case, since a resolved case is not snoozed.
 *
 * It reads the state as it is now. A change made by someone else before
 * the caller's own writes can still refuse the snooze after them.
 */
export async function assertCanSnooze(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  refs: MessageRef[],
  until: number | null,
  junked = false,
): Promise<void> {
  assertSnoozeTime(until, Math.floor(Date.now() / 1000));
  const { caseIds } = await resolveTargets(db, allowed, refs, false);
  if (until === null) return;
  if (junked && caseIds.length > 0) {
    throw new InvalidMessageStateError(
      "Mail of a support case cannot be filed as junk and snoozed in one call: junk can resolve its case, and a resolved case is not snoozed",
    );
  }
  await assertSnoozable(db, caseIds);
}

/** Refuses a snooze time that is past or more than 366 days away. */
export function assertSnoozeTime(until: number | null, now: number): void {
  if (
    until !== null &&
    (!Number.isInteger(until) ||
      until <= now ||
      until > now + MAX_SNOOZE_SECONDS)
  ) {
    throw new InvalidMessageStateError(
      "Snooze time must be in the future and no more than 366 days away",
    );
  }
}

/**
 * The user to give conversations or cases of these inboxes to, or null for
 * nobody. Refuses a user who does not exist or cannot open one of them.
 */
export async function assigneeFor(
  db: DrizzleD1Database<any>,
  userId: string | null,
  inboxes: Iterable<string>,
): Promise<{ id: string; email: string } | null> {
  if (userId === null) return null;
  const [user] = await db
    .select({ id: users.id, role: users.role, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new MessageStateAccessError();
  const assigneeAllowed = await resolveAllowedInboxes(db, user);
  for (const inbox of inboxes) {
    if (!isInboxAllowed(assigneeAllowed, inbox)) {
      throw new MessageStateAccessError();
    }
  }
  return { id: user.id, email: user.email };
}

/**
 * Snoozes the conversation of each message until `until`, or wakes it
 * (null); in an inbox with support cases on, its case. Returns how many
 * conversations and cases that is.
 *
 * `arrived` is set by a rule acting on mail that has just come in.
 */
export async function snoozeConversations(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  userId: string | null,
  refs: MessageRef[],
  until: number | null,
  arrived = false,
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  assertSnoozeTime(until, now);

  const { conversations, caseIds } = await resolveTargets(
    db,
    allowed,
    refs,
    arrived,
  );
  // A rule's snooze passes over a resolved case; a person's is refused.
  if (until !== null && !arrived) await assertSnoozable(db, caseIds);

  const before = await conversationStateBefore(db, userId, conversations);
  const written: ResolvedConversation[] = [];
  for (const conversation of conversations) {
    const result = await db.run(sql`
      INSERT INTO inbox_conversation_state
        (inbox, conversation_key, snoozed_until, snoozed_by, updated_at)
      SELECT ${conversation.inbox}, ${conversation.conversationKey}, ${until},
             ${userId}, ${now}
      WHERE ${keepsConversationState(conversation.inbox)}
      ON CONFLICT (inbox, conversation_key) DO UPDATE SET
        snoozed_until = excluded.snoozed_until,
        snoozed_by = excluded.snoozed_by,
        updated_at = excluded.updated_at`);
    if ((result.meta?.changes ?? 0) > 0) written.push(conversation);
  }

  // The audit and the answer speak of what was written, not of what was asked.
  await auditSnooze(db, userId, written, until, before);
  await setCaseSnooze(db, { caseIds, until, now });
  assertAllWritten(conversations, written, caseIds.length);
  return conversations.length + caseIds.length;
}

/**
 * Gives the conversation of each message to `userId`, or to nobody (null);
 * in an inbox with support cases on, its case. Returns how many
 * conversations and cases that is.
 *
 * `arrivedEmailId` is set by a rule, to the mail it runs on: a case is then
 * given only if that mail opened it or it has no owner.
 */
export async function assignConversations(
  db: DrizzleD1Database<any>,
  allowed: AllowedInboxes,
  _actorUserId: string | null,
  refs: MessageRef[],
  userId: string | null,
  arrivedEmailId?: string,
): Promise<number> {
  const { conversations, caseIds } = await resolveTargets(
    db,
    allowed,
    refs,
    arrivedEmailId !== undefined,
  );
  const inboxes = new Set(conversations.map((c) => c.inbox));
  if (userId !== null && caseIds.length > 0) {
    const rows = await db.all<{ inbox: string }>(sql`
      SELECT DISTINCT inbox FROM cases WHERE id IN ${jsonList(caseIds)}`);
    for (const row of rows) inboxes.add(row.inbox);
  }
  const assignee = await assigneeFor(db, userId, inboxes);

  const before = await conversationStateBefore(db, _actorUserId, conversations);
  const now = Math.floor(Date.now() / 1000);
  const written: ResolvedConversation[] = [];
  for (const conversation of conversations) {
    const result = await db.run(sql`
      INSERT INTO inbox_conversation_state
        (inbox, conversation_key, assigned_user_id, assigned_at, updated_at)
      SELECT ${conversation.inbox}, ${conversation.conversationKey}, ${userId},
             ${userId === null ? null : now}, ${now}
      WHERE ${keepsConversationState(conversation.inbox)}
      ON CONFLICT (inbox, conversation_key) DO UPDATE SET
        assigned_user_id = excluded.assigned_user_id,
        assigned_at = excluded.assigned_at,
        updated_at = excluded.updated_at`);
    if ((result.meta?.changes ?? 0) > 0) written.push(conversation);
  }

  await auditAssign(db, _actorUserId, written, assignee, before);
  await setCaseOwner(db, {
    caseIds,
    assignee,
    openedBy: arrivedEmailId,
    now,
  });
  assertAllWritten(conversations, written, caseIds.length);
  return conversations.length + caseIds.length;
}

export async function wakeConversation(
  db: DrizzleD1Database<any>,
  inbox: string,
  conversationKey: string,
): Promise<void> {
  await db
    .update(inboxConversationState)
    .set({
      snoozedUntil: null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(
      and(
        eq(inboxConversationState.inbox, inbox),
        eq(inboxConversationState.conversationKey, conversationKey),
      ),
    );
}

export type PersonGroupConversation = {
  inbox: string;
  conversationId: string;
};

export async function collectPersonGroupConversations(
  db: DrizzleD1Database<any>,
  personId: string,
): Promise<PersonGroupConversation[]> {
  // Group conversations and, in headers-mode inboxes, threads: both are
  // conversation keys that may hold snooze or assignment state.
  const rows = await db.all<{ inbox: string; conversation_id: string }>(sql`
    SELECT DISTINCT recipient AS inbox, conversation_id
    FROM ${emails}
    WHERE person_id = ${personId} AND conversation_id IS NOT NULL
    UNION
    SELECT DISTINCT from_address AS inbox, conversation_id
    FROM ${sentEmails}
    WHERE person_id = ${personId} AND conversation_id IS NOT NULL
    UNION
    SELECT DISTINCT recipient AS inbox, thread_key
    FROM ${emails}
    WHERE person_id = ${personId} AND thread_key IS NOT NULL
    UNION
    SELECT DISTINCT from_address AS inbox, thread_key
    FROM ${sentEmails}
    WHERE person_id = ${personId} AND thread_key IS NOT NULL
  `);
  return rows.map((row) => ({
    inbox: row.inbox,
    conversationId: row.conversation_id,
  }));
}

export async function deletePersonConversationState(
  db: DrizzleD1Database<any>,
  personId: string,
  groupConversations: PersonGroupConversation[] = [],
): Promise<void> {
  await db
    .delete(inboxConversationState)
    .where(eq(inboxConversationState.conversationKey, `p:${personId}`));

  const byInbox = new Map<string, Set<string>>();
  for (const conversation of groupConversations) {
    const ids = byInbox.get(conversation.inbox) ?? new Set<string>();
    ids.add(conversation.conversationId);
    byInbox.set(conversation.inbox, ids);
  }

  for (const [inbox, ids] of byInbox) {
    const allIds = [...ids];
    for (let start = 0; start < allIds.length; start += LOOKUP_BATCH_SIZE) {
      const chunk = allIds.slice(start, start + LOOKUP_BATCH_SIZE);
      // The keys are bound once per arm as JSON (`jsonList`): eight
      // parameters whatever the chunk.
      const remaining = await db.all<{ conversation_id: string }>(sql`
        SELECT conversation_id FROM ${emails}
        WHERE recipient = ${inbox} AND conversation_id IN ${jsonList(chunk)}
        UNION
        SELECT conversation_id FROM ${sentEmails}
        WHERE from_address = ${inbox} AND conversation_id IN ${jsonList(chunk)}
        UNION
        SELECT thread_key FROM ${emails}
        WHERE recipient = ${inbox} AND thread_key IN ${jsonList(chunk)}
        UNION
        SELECT thread_key FROM ${sentEmails}
        WHERE from_address = ${inbox} AND thread_key IN ${jsonList(chunk)}
      `);
      const live = new Set(remaining.map((row) => row.conversation_id));
      const orphaned = chunk.filter(
        (conversationId) => !live.has(conversationId),
      );
      if (orphaned.length === 0) continue;
      await db
        .delete(inboxConversationState)
        .where(
          and(
            eq(inboxConversationState.inbox, inbox),
            inArray(inboxConversationState.conversationKey, orphaned),
          ),
        );
    }
  }
}
