import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

/**
 * Short plain-text answers, inserted at the cursor in a reply. See
 * docs/saved-replies.md.
 */
export const savedReplies = sqliteTable(
  "saved_replies",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    // Plain text, never HTML: what one member writes here is shown to others
    // and sent to customers. Variables: worker/src/lib/saved-reply-text.ts.
    body: text("body").notNull(),
    // Lowercase address of the inbox it belongs to; NULL = everyone.
    inbox: text("inbox"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("saved_replies_inbox_idx").on(table.inbox)],
);

export type SavedReply = typeof savedReplies.$inferSelect;
