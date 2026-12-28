import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

export const sequenceEnrollments = sqliteTable(
  "sequence_enrollments",
  {
    id: text("id").primaryKey(),
    sequenceId: text("sequence_id").notNull(),
    personId: text("person_id").notNull(),
    status: text("status").notNull().default("active"), // active, completed, cancelled
    variables: text("variables").notNull().default("{}"), // JSON
    fromAddress: text("from_address").notNull(),
    enrolledAt: integer("enrolled_at").notNull(),
    cancelledAt: integer("cancelled_at"),
    /** The user who enrolled. Null for enrollments made before migration 0105. */
    enrolledBy: text("enrolled_by"),
  },
  (table) => [
    index("enrollments_person_status_idx").on(table.personId, table.status),
    index("enrollments_sequence_status_idx").on(table.sequenceId, table.status),
  ],
);
