import { userActor } from "../lib/audit/actors";
import { runWithAudit } from "../lib/audit/context";
import { AUDIT_ACTIONS } from "../lib/audit/events";
import { recordAudit } from "../lib/audit/record";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { and, eq, gt, isNull } from "drizzle-orm";
import { users } from "../db/auth.schema";
import { invitations } from "../db/invitations.schema";
import { publicAuthFailure } from "../lib/public-error";
import { createAuth } from "../auth";
import { json200Response } from "../lib/helpers";
import type { Variables } from "../variables";

export const invitesRouter = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

/**
 * An invitation is spent once `used_at` is set, whatever `used_by` says:
 * `used_by` goes back to null when the account it made is deleted.
 */
function isSpent(invite: typeof invitations.$inferSelect): boolean {
  return Boolean(invite.usedBy || invite.usedAt);
}

/**
 * After a failed account creation, make the invitation usable again, but only
 * when it is certain that no account was made. Never throws: the visitor's
 * answer is about the account, not about this.
 */
async function releaseUnlessAccountMade(
  db: Variables["db"],
  inviteId: string,
  email: string,
  refused: boolean,
): Promise<void> {
  try {
    // better-auth refuses (address taken, bad password) before it stores the
    // user. Any other error can come after that, and then the invitation must
    // stay spent or it would make a second account.
    if (!refused) {
      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email.toLowerCase()))
        .get();
      if (existing) {
        console.error(
          `[invites] invitation ${inviteId} stays spent: user ${existing.id} exists`,
        );
        return;
      }
    }
    await db
      .update(invitations)
      .set({ usedAt: null })
      .where(and(eq(invitations.id, inviteId), isNull(invitations.usedBy)));
  } catch (err) {
    console.error(
      `[invites] invitation ${inviteId} stays spent: could not release it:`,
      err,
    );
  }
}

const InviteInfoSchema = z.object({
  valid: z.boolean(),
  role: z.string().optional(),
  email: z.string().nullable().optional(),
});

const AcceptInviteSchema = z.object({
  token: z.string(),
  name: z.string().min(1).max(100),
  email: z.string().email(),
  password: z.string().min(8).max(128),
});

const ErrorSchema = z.object({
  error: z.string(),
});

const validateInviteRoute = createRoute({
  method: "get",
  path: "/{token}",
  tags: ["Invites"],
  description: "Check if an invitation token is valid.",
  request: {
    params: z.object({ token: z.string() }),
  },
  responses: {
    ...json200Response(InviteInfoSchema, "Invite status"),
  },
});

invitesRouter.openapi(validateInviteRoute, async (c) => {
  const db = c.get("db");
  const { token } = c.req.valid("param");

  const invite = await db
    .select()
    .from(invitations)
    .where(eq(invitations.token, token))
    .get();

  if (!invite) {
    return c.json({ valid: false }, 200);
  }

  const expiresAt =
    invite.expiresAt instanceof Date
      ? invite.expiresAt
      : new Date((invite.expiresAt as unknown as number) * 1000);
  if (isSpent(invite) || expiresAt < new Date()) {
    return c.json({ valid: false }, 200);
  }

  return c.json({ valid: true, role: invite.role, email: invite.email }, 200);
});

const acceptInviteRoute = createRoute({
  method: "post",
  path: "/accept",
  tags: ["Invites"],
  description: "Accept an invitation and create a user account.",
  request: {
    body: {
      content: { "application/json": { schema: AcceptInviteSchema } },
    },
  },
  responses: {
    ...json200Response(
      z.object({ success: z.boolean(), userId: z.string() }),
      "Account created",
    ),
    400: {
      description: "Invalid or expired invite",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

invitesRouter.openapi(acceptInviteRoute, async (c) => {
  const db = c.get("db");
  const { token, name, email, password } = c.req.valid("json");

  const invite = await db
    .select()
    .from(invitations)
    .where(eq(invitations.token, token))
    .get();

  if (!invite) {
    return c.json({ error: "Invalid invitation token" }, 400);
  }

  const expiresAt =
    invite.expiresAt instanceof Date
      ? invite.expiresAt
      : new Date((invite.expiresAt as unknown as number) * 1000);
  if (expiresAt < new Date()) {
    return c.json({ error: "Invitation has expired" }, 400);
  }

  if (isSpent(invite)) {
    return c.json({ error: "Invitation has already been used" }, 400);
  }

  if (invite.email && invite.email !== email) {
    return c.json({ error: "Email does not match the invitation" }, 400);
  }

  const auth = createAuth(c.env);

  // The checks above only choose the message. This statement decides: of
  // several requests at once, one gets the row.
  const now = new Date();
  const [claimed] = await db
    .update(invitations)
    .set({ usedAt: now })
    .where(
      and(
        eq(invitations.id, invite.id),
        isNull(invitations.usedBy),
        isNull(invitations.usedAt),
        gt(invitations.expiresAt, now),
      ),
    )
    .returning({ id: invitations.id });
  if (!claimed) {
    return c.json({ error: "Invitation has already been used" }, 400);
  }

  let newUser;
  try {
    newUser = await auth.api.createUser({
      body: { email, password, name, role: invite.role },
    });
  } catch (err) {
    // This route is public — the visitor is not signed in — so only
    // better-auth's own form-facing text may be forwarded. See
    // lib/public-error.ts for what that means and why.
    const failure = publicAuthFailure(
      err,
      "Account creation failed. Please try again.",
    );
    if (failure.internal !== null) {
      console.error(`[invites] account creation failed: ${failure.internal}`);
    }
    await releaseUnlessAccountMade(
      db,
      invite.id,
      email,
      failure.internal === null,
    );
    return c.json({ error: failure.body }, 400);
  }

  await db
    .update(invitations)
    .set({ usedBy: newUser.user.id })
    .where(eq(invitations.id, invite.id));
  // This route is public; the person who just joined is the actor.
  await runWithAudit(
    userActor({ id: newUser.user.id, email, name }, c.req.raw),
    () =>
      recordAudit(db, {
        action: AUDIT_ACTIONS.userJoined,
        targetType: "user",
        targetId: newUser.user.id,
        summary: `${email} joined as ${invite.role}`,
        details: { inviteId: invite.id, role: invite.role },
      }),
  );

  return c.json({ success: true, userId: newUser.user.id }, 200);
});
