import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The D1 queries of one Worker invocation, counted so that it stays under
 * D1's limit of 1,000 (docs/architecture.md, "The hourly job").
 *
 * The budget is soft: nothing throws when it is used up. A step that cannot
 * start is skipped, and a loop reads `queryBudgetLeft()` before each row and
 * stops while it can still stop cleanly. The next run does the rest.
 */
export interface QueryBudget {
  /** The bindings, with a `DB` that counts its queries. */
  env: CloudflareBindings;
  used(): number;
  /** What is left of the total, or of the current step's `max` if less. */
  remaining(): number;
  /**
   * Runs `fn` with at most `max` queries of what remains, or skips it, and
   * logs that, when fewer than `min` remain. Steps can be nested: an inner
   * one also stays within the outer one's `max`.
   */
  runStep<T>(
    name: string,
    ceiling: { max: number; min: number },
    fn: () => Promise<T>,
  ): Promise<T | undefined>;
}

/**
 * The D1 queries a mailbox sync keeps free before it reads one more message:
 * storing a live message in an inbox takes about 25, so this covers one that
 * goes to two inboxes, and the write of the resume point after it.
 */
export const SYNCED_MESSAGE_QUERIES = 60;

/** The same before it starts on a mailbox: its token, inboxes and cursor. */
export const SYNCED_MAILBOX_QUERIES = SYNCED_MESSAGE_QUERIES + 10;

/**
 * `items`, starting at another one each hour. When the queries run out before
 * the end of a list, the ones cut are then not the same every time, and one
 * that keeps failing does not hold up those behind it.
 */
export function rotateByHour<T>(items: T[], nowSeconds: number): T[] {
  if (items.length === 0) return [];
  const start = Math.floor(nowSeconds / 3600) % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

/** What the current step has left. */
const storage = new AsyncLocalStorage<() => number>();

/**
 * The queries the current step may still run, for a loop to compare with the
 * cost of its next row. `Infinity` outside a budgeted run (a request, a queue
 * message, a test), so the same code is unbounded there.
 */
export function queryBudgetLeft(): number {
  return storage.getStore()?.() ?? Infinity;
}

export function createQueryBudget(
  env: CloudflareBindings,
  total: number,
): QueryBudget {
  let used = 0;
  const remaining = () => storage.getStore()?.() ?? Math.max(0, total - used);
  return {
    env: {
      ...env,
      DB: countingD1(env.DB, () => {
        used += 1;
      }),
    },
    used: () => used,
    remaining,
    async runStep(name, { max, min }, fn) {
      const available = remaining();
      if (available < min) {
        console.warn(`[cron] ${name} skipped: query budget`);
        return undefined;
      }
      const end = used + Math.min(max, available);
      return storage.run(() => Math.max(0, end - used), fn);
    },
  };
}

/** The methods of a prepared statement that run it. */
const RUNS = new Set<string | symbol>(["run", "all", "first", "raw"]);

/**
 * `db`, calling `onQuery` once for each query as D1 counts them: a statement
 * run on its own is one, a `batch()` is one whatever its length, and so is an
 * `exec()`.
 */
export function countingD1(db: D1Database, onQuery: () => void): D1Database {
  // `batch()` takes only D1's own statements, not the proxies around them.
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (RUNS.has(prop)) onQuery();
          const result = value.apply(target, args);
          return prop === "bind" ? wrap(result) : result;
        };
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };

  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "prepare") {
        return (query: string) => wrap(target.prepare(query));
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          onQuery();
          return target.batch(statements.map((s) => originals.get(s) ?? s));
        };
      }
      return (...args: unknown[]) => {
        if (prop === "exec") onQuery();
        return value.apply(target, args);
      };
    },
  });
}
