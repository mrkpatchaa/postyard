import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth.schema";
import { emails } from "./emails.schema";

export const CASE_STATUSES = ["open", "waiting", "done"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

/**
 * Who a case message or event came from: the customer, a machine answering
 * for them, a rule, or the channel a teammate acted through.
 */
export const CASE_ORIGINS = [
  "customer",
  "auto_response",
  "web",
  "jmap",
  "mailbox",
  "api",
  "mcp",
  "agent",
  "rule",
  "system",
] as const;
export type CaseOrigin = (typeof CASE_ORIGINS)[number];

export const CASE_EVENT_TYPES = [
  "created",
  "customer_replied",
  "replied",
  "status_changed",
  "assigned",
  "snoozed",
  "unsnoozed",
  "separated",
] as const;
export type CaseEventType = (typeof CASE_EVENT_TYPES)[number];

/**
 * One customer request in an inbox that has cases on (docs/cases.md). It
 * holds no subject, customer or text: those are read from its messages.
 */
export const cases = sqliteTable(
  "cases",
  {
    id: text("id").primaryKey(),
    inbox: text("inbox").notNull(),
    status: text("status", { enum: CASE_STATUSES }).notNull(),
    /** For an open case: since when the team owes the next step. */
    statusChangedAt: integer("status_changed_at").notNull(),
    assignedUserId: text("assigned_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedAt: integer("assigned_at"),
    snoozedUntil: integer("snoozed_until"),
    /**
     * Goes up with every customer message, manual status change and
     * separation. A reply changes the status only if the revision its sender
     * saw is still the current one.
     */
    revision: integer("revision").notNull().default(1),
    /**
     * `case_messages.id` of the reply that last set the status. A reply
     * accepted before that one (by its `created_at`, then its id) never sets
     * it, however late it is delivered or recorded.
     */
    statusReplyId: integer("status_reply_id"),
    /** The newest `case_messages.message_at`; a trigger keeps it on deletes. */
    lastMessageAt: integer("last_message_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("cases_inbox_status_idx").on(
      table.inbox,
      table.status,
      table.statusChangedAt,
    ),
    index("cases_assigned_status_idx").on(table.assignedUserId, table.status),
    // The list over several inboxes: one status, in time order.
    index("cases_status_changed_idx").on(table.status, table.statusChangedAt),
  ],
);

/**
 * The messages of a case. A message is in at most one case. A row goes with
 * its message: triggers delete it when the `emails` or `sent_emails` row is
 * deleted, and delete a case left without messages.
 */
export const caseMessages = sqliteTable(
  "case_messages",
  {
    /** The order messages joined in. */
    id: integer("id").primaryKey({ autoIncrement: true }),
    caseId: text("case_id")
      .notNull()
      .references(() => cases.id, { onDelete: "cascade" }),
    messageKind: text("message_kind", { enum: ["received", "sent"] }).notNull(),
    /** `emails.id` or `sent_emails.id`. */
    messageId: text("message_id").notNull(),
    origin: text("origin", { enum: CASE_ORIGINS }).notNull(),
    /**
     * When the message was received or sent. For mail a mailbox sync brought
     * in, when it reached the mailbox.
     */
    messageAt: integer("message_at").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** What a sent reply sets once it is delivered; NULL changes nothing. */
    statusAfterSend: text("status_after_send", { enum: CASE_STATUSES }),
    /** The case's revision its sender saw; NULL never sets the status. */
    revisionSeen: integer("revision_seen"),
    /**
     * When the reply was delivered and its outcome applied to the case, or
     * refused. Set by a trigger when the `sent_emails` row says `sent`
     * (migration 0099); a reply that is never delivered keeps it empty.
     */
    settledAt: integer("settled_at"),
    /**
     * Received mail: when Postyard recorded it. A reply: when it was
     * accepted for sending, or written in the mailbox. Replies set the
     * status in that order.
     */
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("case_messages_message_unique").on(
      table.messageKind,
      table.messageId,
    ),
    index("case_messages_case_idx").on(table.caseId, table.messageAt),
  ],
);

/**
 * The history of a case. Rows are only ever added, with one exception: the
 * line of a mirrored copy of our own reply goes when the reply's own row
 * replaces the copy (`insertSentRowReplacingEcho`).
 */
export const caseEvents = sqliteTable(
  "case_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    caseId: text("case_id")
      .notNull()
      .references(() => cases.id, { onDelete: "cascade" }),
    type: text("type", { enum: CASE_EVENT_TYPES }).notNull(),
    /** A status, a user id or a unix time, by `type`. */
    fromValue: text("from_value"),
    toValue: text("to_value"),
    origin: text("origin", { enum: CASE_ORIGINS }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    messageKind: text("message_kind", { enum: ["received", "sent"] }),
    messageId: text("message_id"),
    /** Set for an event that must be written once, e.g. `created:<email id>`. */
    dedupeKey: text("dedupe_key"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("case_events_case_idx").on(table.caseId),
    uniqueIndex("case_events_dedupe_unique").on(table.dedupeKey),
  ],
);

/**
 * Received mail whose case is still to be decided. The row is written with
 * the message, in an inbox that has cases on, and removed with the decision:
 * a case, or none (junk, a machine's answer to nothing we know). One that
 * stays is a message the inbound handler did not finish, which the hourly
 * repair decides (`repairMissingCases`). No API reads it.
 */
export const casePending = sqliteTable("case_pending", {
  emailId: text("email_id")
    .primaryKey()
    .references(() => emails.id, { onDelete: "cascade" }),
  /** Repair attempts that failed; each moves the message back in the queue. */
  tries: integer("tries").notNull().default(0),
  /**
   * What a rule asked for the message's case while it had none: its owner
   * and its snooze. Given to the case this message opens. The owner is a
   * user's id, without a foreign key: it is checked when it is used, and a
   * user deleted in between gets nothing.
   */
  ruleOwnerId: text("rule_owner_id"),
  ruleSnoozedUntil: integer("rule_snoozed_until"),
  createdAt: integer("created_at").notNull(),
});
