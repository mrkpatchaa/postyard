import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

export const sequenceEmails = sqliteTable(
  "sequence_emails",
  {
    id: text("id").primaryKey(),
    enrollmentId: text("enrollment_id").notNull(),
    stepOrder: integer("step_order").notNull(),
    templateSlug: text("template_slug").notNull(),
    scheduledAt: integer("scheduled_at").notNull(),
    status: text("status").notNull().default("pending"), // pending, queued, sent, cancelled, failed, suppressed, retrying, unconfirmed
    sentAt: integer("sent_at"),
    sentEmailId: text("sent_email_id"),
    /**
     * The template this step was enrolled with: its slug can be given to
     * another one. Null for steps from before migration 0105.
     */
    templateId: text("template_id"),
    /**
     * When the step was last put in the queue. Null on a `queued` step means
     * that a version before migration 0108 queued it, which may have sent it
     * without a record (lib/sequence-older-steps.ts).
     */
    queuedAt: integer("queued_at"),
  },
  (table) => [
    index("seq_emails_status_scheduled_idx").on(
      table.status,
      table.scheduledAt,
    ),
    index("seq_emails_enrollment_id_idx").on(table.enrollmentId),
  ],
);
