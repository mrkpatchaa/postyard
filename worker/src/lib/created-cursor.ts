import { and, eq, lt, or, type AnyColumn, type SQL } from "drizzle-orm";

/**
 * The keyset cursor of a list ordered by `created_at` and `id`, both
 * descending: `<createdAt>_<id>`. Many rows can share one second, so the
 * second alone would skip the ones a page did not reach.
 */
export interface CreatedCursor {
  createdAt: number;
  id: string;
}

/** Null for anything that is not a cursor. The id may itself hold `_`. */
export function parseCreatedCursor(cursor: string): CreatedCursor | null {
  const m = /^(\d+)_(.+)$/.exec(cursor);
  if (!m) return null;
  const createdAt = Number(m[1]);
  return Number.isSafeInteger(createdAt) ? { createdAt, id: m[2] } : null;
}

/** The rows after the cursor: an earlier second, or the same and a smaller id. */
export function afterCreatedCursor(
  createdAtColumn: AnyColumn,
  idColumn: AnyColumn,
  cursor: CreatedCursor,
): SQL {
  return or(
    lt(createdAtColumn, cursor.createdAt),
    and(eq(createdAtColumn, cursor.createdAt), lt(idColumn, cursor.id)),
  )!;
}

export function createdCursorOf(row: CreatedCursor): string {
  return `${row.createdAt}_${row.id}`;
}
