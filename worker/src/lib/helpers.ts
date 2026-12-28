import { z } from "zod";
import { sql, type SQL } from "drizzle-orm";

/**
 * Whether a column contains a text, taken literally and, like `LIKE`, ignoring
 * the case of A to Z. Not a `LIKE`: D1 refuses a pattern over 50 bytes.
 */
export function containsText(column: SQL, value: string): SQL {
  return sql`instr(lower(${column}), lower(${value})) > 0`;
}

/** Whether a column starts with a text, by the same rules. */
export function startsWithText(column: SQL, value: string): SQL {
  return sql`instr(lower(${column}), lower(${value})) = 1`;
}

/**
 * Escape a user query for FTS5 MATCH by wrapping each token in double quotes
 * so special FTS5 operators are treated as literals.
 */
export function escapeFts(value: string): string {
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(" ");
}

/**
 * An FTS5 query for people's names: every word must begin a word of the
 * name. Null when no word holds a letter or a number, the only characters
 * the index keeps. Quotes go, and NUL, where SQLite would stop reading.
 */
export function namePrefixQuery(value: string): string | null {
  const words = value
    .replace(/["\0]/g, "")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words.length > 0 ? words.map((word) => `"${word}"*`).join(" ") : null;
}

export function json200Response(schema: z.ZodType, description: string) {
  return {
    200: {
      description,
      content: {
        "application/json": {
          schema,
        },
      },
    },
  };
}

export function json201Response(schema: z.ZodType, description: string) {
  return {
    201: {
      description,
      content: {
        "application/json": {
          schema,
        },
      },
    },
  };
}
