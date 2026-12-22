import type { SQLWrapper } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/**
 * Runs statements as one D1 batch, which is one transaction: all of them
 * apply or none does. Drizzle's own `db.batch` takes query builders only;
 * this takes raw SQL too, and both together. Returns each statement's
 * result, in order.
 */
export async function batchSql(
  db: Db,
  statements: SQLWrapper[],
): Promise<D1Result[]> {
  const client = (db as Db & { $client: D1Database }).$client;
  return client.batch(
    statements.map((statement) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const query = (db as any).dialect.sqlToQuery(statement.getSQL()) as {
        sql: string;
        params: unknown[];
      };
      return client.prepare(query.sql).bind(...query.params);
    }),
  );
}
