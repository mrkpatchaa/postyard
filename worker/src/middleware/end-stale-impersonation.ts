import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { createAuth } from "../auth";
import {
  liveImpersonator,
  NOT_WHILE_IMPERSONATING,
} from "../lib/impersonation";
import type { Variables } from "../variables";

/**
 * better-auth endpoints (paths under /api/auth) an admin acting as a member
 * may call: reading the session, ending it, and signing in as someone else.
 * Everything else is refused, so that nothing made as the member (a passkey,
 * an OAuth grant, a new password) outlives the impersonation.
 */
const ALLOWED_WHILE_IMPERSONATING = [
  /^\/get-session$/,
  /^\/admin\/stop-impersonating$/,
  /^\/sign-out$/,
  /^\/sign-in\//,
  /^\/passkey\/list-user-passkeys$/,
];

type AppContext = Context<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>;

/**
 * The browser's session cookie and the one better-auth adds while an admin
 * acts as somebody else, which holds the admin's own session.
 */
async function impersonationCookies(env: CloudflareBindings) {
  const { authCookies, createAuthCookie } = await createAuth(env).$context;
  return [authCookies.sessionToken, createAuthCookie("admin_session")];
}

/**
 * The 401 of an impersonation that is over. It clears the cookies, or they
 * would refuse the next sign-in from this browser too.
 */
function impersonationOver(
  c: AppContext,
  cookies: Awaited<ReturnType<typeof impersonationCookies>>,
) {
  for (const { name, attributes } of cookies) {
    deleteCookie(c, name, {
      path: attributes.path,
      secure: attributes.secure,
    });
  }
  return c.json({ error: "Unauthorized" }, 401);
}

/**
 * better-auth answers /api/auth/* itself, before `resolveRequestAuth` runs:
 * this ends an impersonation that is over there too, and limits a live one.
 */
export const endStaleImpersonation: MiddlewareHandler<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}> = async (c, next) => {
  // No cookie, no session: better-auth answers for itself.
  if (!c.req.header("cookie")) return next();
  const found = await createAuth(c.env).api.getSession({
    headers: c.req.raw.headers,
    query: { disableRefresh: true },
  });
  if (!found) {
    // The session went with its admin, or its hour did.
    const cookies = await impersonationCookies(c.env);
    return cookies.every(({ name }) => getCookie(c, name))
      ? impersonationOver(c, cookies)
      : next();
  }
  const { impersonatedBy } = found.session;
  if (!impersonatedBy) return next();
  const live = await liveImpersonator(c.get("db"), {
    ...found.session,
    impersonatedBy,
  });
  if (!live) return impersonationOver(c, await impersonationCookies(c.env));

  // The path as better-auth matches it, not decoded as `c.req.path` is.
  const path = new URL(c.req.url).pathname.replace(/^\/api\/auth/, "");
  if (ALLOWED_WHILE_IMPERSONATING.some((allowed) => allowed.test(path))) {
    return next();
  }
  return c.json(NOT_WHILE_IMPERSONATING, 403);
};
