import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { nanoid } from "nanoid";
import { contacts } from "../db/contacts.schema";
import { listMembers, type ListMember } from "../db/list-members.schema";
import { auditListMember } from "./audit/crm-events";
import { findOrCreateContact } from "./contacts";

type Db = DrizzleD1Database<any>;

/**
 * Hard cap per list. Bounds campaign fan-out to 100 coordinator pages of 100
 * recipients. Enforced on every path that adds a member, import included; the
 * one exception is `undoListUnsubscribe`.
 */
export const MAX_LIST_MEMBERS = 10_000;

export const LIST_FULL_ERROR = `List has reached the ${MAX_LIST_MEMBERS} member limit`;

/**
 * How many members count against `MAX_LIST_MEMBERS`: everything not
 * unsubscribed. As an expression, so a write can carry the check in its own
 * statement, where no concurrent writer fits in between.
 */
export function activeMemberCountSql(listId: string): SQL {
  return sql`(SELECT count(*) FROM list_members WHERE list_id = ${listId} AND status != 'unsubscribed')`;
}

export async function activeMemberCount(
  db: Db,
  listId: string,
): Promise<number> {
  const row = await db.get<{ n: number }>(
    sql`SELECT ${activeMemberCountSql(listId)} AS n`,
  );
  return Number(row?.n ?? 0);
}

async function findMember(
  db: Db,
  listId: string,
  email: string,
): Promise<ListMember | null> {
  const rows = await db
    .select({ member: listMembers })
    .from(contacts)
    .innerJoin(listMembers, eq(listMembers.contactId, contacts.id))
    .where(and(eq(contacts.email, email), eq(listMembers.listId, listId)))
    .limit(1);
  return rows[0]?.member ?? null;
}

const changed = (result: unknown) =>
  Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;

/** Nullable `error`: the worker is not `strict`, so a union would not narrow. */
export type AddListMemberResult = {
  /** `null` when the address is subscribed now. */
  error: "full" | "unsubscribed" | null;
  /** Set when `error` is `null`. */
  member: ListMember | null;
  /** False when the address was subscribed already. */
  added: boolean;
};

/**
 * Subscribe one address to a list, within `MAX_LIST_MEMBERS`.
 *
 * Idempotent: an address that is subscribed already is a success, also on a
 * full list. The count is read first so that a refused address leaves no
 * contact behind, and again inside the write, which is what makes the limit
 * hold when two calls run at once.
 */
export async function addListMember(
  db: Db,
  input: {
    listId: string;
    /** For the audit log. */
    listName: string;
    email: string;
    name: string | null;
    /** Whether a former member may be subscribed again. */
    resubscribe: boolean;
  },
): Promise<AddListMemberResult> {
  const { listId, name } = input;
  const email = input.email.trim().toLowerCase();
  const now = Math.floor(Date.now() / 1000);

  const existing = await findMember(db, listId, email);
  if (existing?.status === "subscribed") {
    // Fills in the contact's name when it was unknown.
    await findOrCreateContact(db, email, name, now);
    return { error: null, member: existing, added: false };
  }
  if (existing && !input.resubscribe) {
    return { error: "unsubscribed", member: null, added: false };
  }
  if ((await activeMemberCount(db, listId)) >= MAX_LIST_MEMBERS) {
    return { error: "full", member: null, added: false };
  }

  const contact = await findOrCreateContact(db, email, name, now);
  const hasRoom = sql`${activeMemberCountSql(listId)} < ${MAX_LIST_MEMBERS}`;
  const write = existing
    ? await db
        .update(listMembers)
        .set({
          status: "subscribed",
          subscribedAt: now,
          unsubscribedAt: null,
          unsubscribeReason: null,
        })
        .where(
          and(
            eq(listMembers.id, existing.id),
            sql`${listMembers.status} != 'subscribed'`,
            hasRoom,
          ),
        )
    : await db.run(sql`
        INSERT INTO list_members
          (id, list_id, contact_id, email, status, source, consent_source,
           consent_at, subscribed_at, created_at)
        SELECT ${nanoid()}, ${listId}, ${contact.id}, ${email}, 'subscribed',
          'api', 'api', ${now}, ${now}, ${now}
        WHERE ${hasRoom}
        ON CONFLICT DO NOTHING
      `);

  const added = changed(write);
  // Without a changed row, another call subscribed the address or took the
  // last place.
  const member = await findMember(db, listId, email);
  if (!added && member?.status !== "subscribed") {
    return { error: "full", member: null, added: false };
  }
  if (added) {
    await auditListMember(db, "added", {
      listId,
      listName: input.listName,
      memberId: member!.id,
      email: member!.email,
    });
  }
  return { error: null, member, added };
}
