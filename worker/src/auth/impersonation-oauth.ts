import { APIError, createAuthMiddleware } from "better-auth/api";
import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sessions } from "../db/auth.schema";
import { NOT_WHILE_IMPERSONATING } from "../lib/impersonation";

/**
 * better-auth continues a pending OAuth authorization (`oauth_query`) in the
 * request that sets a session cookie, as the user of that session. Starting an
 * impersonation sets the member's: refused with one attached, before the
 * session exists. Once it does, `endStaleImpersonation` refuses the rest.
 */
export const refuseOAuthOnImpersonation = createAuthMiddleware(async (ctx) => {
  const body = ctx.body as { oauth_query?: unknown } | undefined;
  if (ctx.path === "/admin/impersonate-user" && body?.oauth_query) {
    const { error, code } = NOT_WHILE_IMPERSONATING;
    throw new APIError("FORBIDDEN", { message: error, error, code });
  }
});

/**
 * The oauth-provider plugin calls this for every grant, before it makes a
 * token. Refuses to exchange a code of an impersonated session.
 */
export function refuseImpersonatedCode(db: DrizzleD1Database<any>) {
  return async (info: {
    verificationValue?: { sessionId?: string };
  }): Promise<Record<string, never>> => {
    const sessionId = info.verificationValue?.sessionId;
    if (!sessionId) return {};
    const [session] = await db
      .select({ impersonatedBy: sessions.impersonatedBy })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!session || session.impersonatedBy) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_grant",
        error_description: "code cannot be exchanged",
      });
    }
    return {};
  };
}
