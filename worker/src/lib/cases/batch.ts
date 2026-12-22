import type { SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/**
 * Runs raw SQL statements as one D1 batch, which is one transaction: all of
 * them apply or none does. Drizzle's own `db.batch` takes query builders
 * only. Returns each statement's result, in order.
 */
export async function batchSql(db: Db, statements: SQL[]): Promise<D1Result[]> {
  const client = (db as Db & { $client: D1Database }).$client;
  return client.batch(
    statements.map((statement) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const query = (db as any).dialect.sqlToQuery(statement) as {
        sql: string;
        params: unknown[];
      };
      return client.prepare(query.sql).bind(...query.params);
    }),
  );
}
