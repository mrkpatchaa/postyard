import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Context } from "hono";
import { d1RateLimitStorage } from "../auth/rate-limit-storage";
import type { Variables } from "../variables";
import { addressBucket, clientAddress } from "./client-address";
import { hashKey } from "./crypto";
import { isDevEnvironment } from "./is-dev";

type AppContext = Context<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>;

const WINDOW_SECONDS = 60;
const API_LIMIT_DEFAULT = 1200;
const AGENT_WINDOW_SECONDS = 3600;
const AGENT_TURN_LIMIT_DEFAULT = 100;
const LIMIT_MAX = 1_000_000;
/** For the setup and invitation routes together, per address. */
const PUBLIC_LIMIT = 30;
const LIMITED_PUBLIC_ROUTES = ["/api/setup", "/api/invites"];

const warnedAbout = new Set<string>();

/**
 * The limit an optional variable sets: a whole number from 1 to 1,000,000, or
 * null (no limit) for `0`. Unset or anything else is the default.
 */
export function parseRequestLimit(
  raw: unknown,
  name: string,
  fallback: number,
): number | null {
  const text = String(raw ?? "").trim();
  if (text === "") return fallback;
  if (text === "0") return null;
  const limit = /^\d+$/.test(text) ? Number(text) : 0;
  if (limit >= 1 && limit <= LIMIT_MAX) return limit;
  if (!warnedAbout.has(name)) {
    warnedAbout.add(name);
    console.warn(
      `[api] ${name} is not a whole number from 0 to ${LIMIT_MAX}; using ${fallback}`,
    );
  }
  return fallback;
}

/**
 * What a user counts as, so a new key does not start a new count. Hashed,
 * because the storage cuts this part of a key to 64 characters and an id can
 * be longer.
 */
async function userBucket(userId: string): Promise<string> {
  return (await hashKey(userId)).slice(0, 40);
}

/**
 * Counts one request against `key` and returns the 429 when it is over `max`.
 * `consume` lets a request pass when D1 cannot count it.
 */
async function refuseOverLimit(
  c: AppContext,
  key: string,
  max: number,
): Promise<Response | null> {
  const { allowed, retryAfter } = await d1RateLimitStorage(
    c.get("db"),
    () => true,
  ).consume(`${key}|requests`, { window: WINDOW_SECONDS, max });
  if (allowed) return null;
  const wait = retryAfter ?? WINDOW_SECONDS;
  return c.json(
    {
      error: `Too many requests. Try again in ${wait} seconds.`,
      code: "RATE_LIMITED",
    },
    429,
    { "Retry-After": String(wait) },
  );
}

/** The 429 for a call with an API key over the limit, else null. */
export async function limitApiKeyCall(
  c: AppContext,
  userId: string,
): Promise<Response | null> {
  if (isDevEnvironment(c.env)) return null;
  const max = parseRequestLimit(
    (c.env as any).API_RATE_LIMIT_PER_MINUTE,
    "API_RATE_LIMIT_PER_MINUTE",
    API_LIMIT_DEFAULT,
  );
  if (max === null) return null;
  return refuseOverLimit(c, `api:${await userBucket(userId)}`, max);
}

/**
 * Counts one turn of the mail agent, in any of the user's chats: the seconds
 * to wait when it is over the limit, or null when it may run.
 */
export async function limitAgentTurn(
  db: DrizzleD1Database<any>,
  env: CloudflareBindings,
  userId: string,
): Promise<number | null> {
  if (isDevEnvironment(env)) return null;
  const max = parseRequestLimit(
    (env as any).AGENT_TURN_LIMIT_PER_HOUR,
    "AGENT_TURN_LIMIT_PER_HOUR",
    AGENT_TURN_LIMIT_DEFAULT,
  );
  if (max === null) return null;
  const { allowed, retryAfter } = await d1RateLimitStorage(
    db,
    () => true,
  ).consume(`agent:${await userBucket(userId)}|turns`, {
    window: AGENT_WINDOW_SECONDS,
    max,
  });
  return allowed ? null : (retryAfter ?? AGENT_WINDOW_SECONDS);
}

/** The setup and invitation routes, the only public ones with a limit. */
export function isLimitedPublicPath(path: string): boolean {
  return LIMITED_PUBLIC_ROUTES.some(
    (route) => path === route || path.startsWith(`${route}/`),
  );
}

/** The 429 for a public setup or invitation call over the limit, else null. */
export async function limitPublicCall(c: AppContext): Promise<Response | null> {
  if (isDevEnvironment(c.env)) return null;
  if (!isLimitedPublicPath(c.req.path)) return null;
  const ip = clientAddress(c.req.raw.headers);
  if (!ip) return null;
  return refuseOverLimit(c, `public:${addressBucket(ip)}`, PUBLIC_LIMIT);
}
