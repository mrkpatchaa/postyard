import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sessions, users } from "../db/auth.schema";
import { isBanned } from "./ban";

/** How long an admin may act as a member before starting again. */
export const IMPERSONATION_SECONDS = 60 * 60;

/** The 403 body for what an impersonated session may not do. */
export const NOT_WHILE_IMPERSONATING = {
  error: "Not available while acting as another user",
  code: "NOT_WHILE_IMPERSONATING",
};

/**
 * The admin behind an impersonated session, or null once the impersonation is
 * over: the admin was removed, demoted or banned, or its hour has passed. The
 * session is then deleted.
 *
 * The triggers of migration 0104 delete it with the ban, demotion or removal
 * itself, so that undoing one does not bring it back. This check at every use
 * is for the hour, which counts from `createdAt`: better-auth can move
 * `expiresAt` when it renews a session.
 */
export async function liveImpersonator(
  db: DrizzleD1Database<any>,
  session: { token: string; createdAt: Date; impersonatedBy: string },
): Promise<{ id: string; email: string } | null> {
  const [admin] = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      banned: users.banned,
      banExpires: users.banExpires,
    })
    .from(users)
    .where(eq(users.id, session.impersonatedBy))
    .limit(1);
  const endsAt = session.createdAt.getTime() + IMPERSONATION_SECONDS * 1000;
  if (admin?.role === "admin" && !isBanned(admin) && Date.now() < endsAt) {
    return { id: admin.id, email: admin.email };
  }
  await db.delete(sessions).where(eq(sessions.token, session.token));
  return null;
}
