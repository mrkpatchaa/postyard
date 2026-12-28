import { and, eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { agentSessions } from "../db/agent-sessions.schema";
import { NOT_WHILE_IMPERSONATING } from "../lib/impersonation";
import { resolveRequestAuth } from "../lib/request-auth";
import { passkeyRequired } from "../middleware/require-passkey";
import { mailAgentSessionIdForUser } from "./identity";

type AgentRoute = {
  className: string;
  name: string;
};

export async function authorizeMailAgentRequest(
  request: Request,
  route: AgentRoute,
  env: CloudflareBindings,
  db: DrizzleD1Database<any>,
  /** The 429 for a user whose API key is over its limit, else null. */
  limitApiKey: (userId: string) => Promise<Response | null>,
): Promise<Response | void> {
  if (route.className !== "MAIL_AGENT") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  // The agents library sets this header itself, once `onBeforeSubAgent` has
  // allowed a sub-agent, and believes one from outside: it would open a chat
  // named after another user's.
  if (request.headers.has("x-cf-agents-subagent-url")) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const auth = await resolveRequestAuth(request, env, db);
  if (!auth) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (auth.authMethod === "apiKey") {
    const refused = await limitApiKey(auth.user.id);
    if (refused) return refused;
  }

  // An open chat checks the member only, so it would outlive the admin's
  // access, and its audit rows would not name the admin.
  if (auth.impersonatedBy) {
    return Response.json(NOT_WHILE_IMPERSONATING, { status: 403 });
  }

  if (await passkeyRequired(env, db, auth.user, auth.authMethod)) {
    return Response.json(
      { error: "Passkey registration required", code: "PASSKEY_REQUIRED" },
      { status: 403 },
    );
  }

  const sessionId = mailAgentSessionIdForUser(route.name, auth.user.id);
  if (!sessionId) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const rows = await db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.id, sessionId),
        eq(agentSessions.userId, auth.user.id),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    return Response.json({ error: "Agent session not found" }, { status: 404 });
  }
}
