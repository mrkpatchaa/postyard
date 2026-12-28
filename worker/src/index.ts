import { recordFailedSignIn } from "./auth/audit-hooks";
import { OpenAPIHono } from "@hono/zod-openapi";
import { routeAgentRequest } from "agents";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { injectDb } from "./db/middleware";
import { createDb } from "./db/client";
import { createAuth } from "./auth";
import { users } from "./db/auth.schema";
import { eq } from "drizzle-orm";
import { handleEmail } from "./email-handler";
import { peopleRouter } from "./routers/people-router";
import { customersRouter } from "./routers/customers-router";
import { emailsRouter } from "./routers/emails-router";
import { conversationsRouter } from "./routers/conversations-router";
import { messagesRouter } from "./routers/messages-router";
import { casesRouter } from "./routers/cases-router";
import { testMailRouter } from "./routers/test-mail-router";
import { pruneTestMail } from "./lib/test-mail";
import { mailStateRouter } from "./routers/mail-state-router";
import { mailboxesRouter } from "./routers/mailboxes-router";
import {
  sendRouter,
  CcEntrySchema,
  ReplyEmailSchema,
  SendEmailSchema,
} from "./routers/send-router";
import { attachmentsRouter } from "./routers/attachments-router";
import { statsRouter } from "./routers/stats-router";
import { setupRouter } from "./routers/setup-router";
import { emailTemplatesRouter } from "./routers/email-templates-router";
import { adminRouter } from "./routers/admin-router";
import { adminInboxesRouter } from "./routers/admin-inboxes-router";
import { adminRulesRouter } from "./routers/admin-rules-router";
import { adminAuditRouter } from "./routers/admin-audit-router";
import { adminGmailRouter } from "./routers/admin-gmail-router";
import { adminIntegrationsRouter } from "./routers/admin-integrations-router";
import { adminOutlookRouter } from "./routers/admin-outlook-router";
import { adminDoctorRouter } from "./routers/admin-doctor-router";
import { recordCronTick } from "./lib/doctor/cron";
import { oauthAppsRouter } from "./routers/oauth-apps-router";
import { invitesRouter } from "./routers/invites-router";
import { userRouter } from "./routers/user-router";
import { apiKeysRouter } from "./routers/api-keys-router";
import { sequencesRouter } from "./routers/sequences-router";
import { settleOlderSteps } from "./lib/sequence-older-steps";
import { handleScheduled } from "./lib/sequence-processor";
import { handleQueueBatch } from "./lib/queue-router";
import { processOutbox } from "./lib/outbox";
import { reapOrphanSentAttachments } from "./lib/sent-attachments";
import { runNewsletterMaintenance } from "./lib/newsletter-cron";
import { pruneJmapChanges } from "./jmap/changes";
import { anonymousHttpActor, httpActor } from "./lib/audit/actors";
import { runWithAudit, systemActor } from "./lib/audit/context";
import { auditRetentionDays, pruneAuditEvents } from "./lib/audit/prune";
import { pruneSendIdempotency } from "./lib/send-idempotency";
import { sweepWebhookDeliveries } from "./lib/webhook-delivery";
import { pruneSendCounters } from "./lib/sending-controls";
import { repairMissingCases } from "./lib/cases/inbound";
import {
  d1RateLimitStorage,
  pruneAuthRateLimits,
} from "./auth/rate-limit-storage";
import { pruneSpamTokens } from "./lib/spam/filter";
import { reapMailExports } from "./lib/export/mail-export";
import { reapMailImports } from "./lib/import/mail-import";
import { reapThreadBackfills } from "./lib/messages/thread-backfill";
import { importsRouter } from "./routers/imports-router";
import { runBackupSchedule } from "./lib/backup/run";
import { backupsRouter } from "./routers/backups-router";
import { exportsRouter } from "./routers/exports-router";
import { collectUnreferencedContent } from "./jmap/content";
import { runJmapSubmissionMaintenance } from "./jmap/recovery";
import { reapExpiredUploads } from "./jmap/upload";
import { syncAllGmailAccounts } from "./lib/gmail/sync";
import { ensureBackfillJobs } from "./lib/gmail/backfill-job";
import { syncAllOutlookAccounts } from "./lib/outlook/sync";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  createQueryBudget,
  rotateByHour,
  type QueryBudget,
} from "./lib/query-budget";
import { outlookAccounts } from "./db/outlook-accounts.schema";
import { schema } from "./db/schema";
import { notificationsRouter } from "./routers/notifications-router";
import { blocklistRouter } from "./routers/blocklist-router";
import { suppressionsRouter } from "./routers/suppressions-router";
import { webhooksRouter } from "./routers/webhooks-router";
import { contactsRouter } from "./routers/contacts-router";
import { publicTrackRouter } from "./routers/public-track-router";
import { unsubscribeRouter } from "./routers/unsubscribe-router";
import { outboxRouter } from "./routers/outbox-router";
import { draftsRouter } from "./routers/drafts-router";
import { agentSessionsRouter } from "./routers/agent-sessions-router";
import { agentStatusRouter } from "./routers/agent-status-router";
import { agentApprovalRouter } from "./routers/agent-approval-router";
import { suggestedRepliesRouter } from "./routers/suggested-replies-router";
import { savedRepliesRouter } from "./routers/saved-replies-router";
import { listsRouter } from "./routers/lists-router";
import { campaignsRouter } from "./routers/campaigns-router";
import { newsletterAssetsRouter } from "./routers/newsletter-assets-router";
import { publicAssetsRouter } from "./routers/public-assets-router";
import { bootstrapRouter } from "./routers/bootstrap-router";
export { NotificationsHub } from "./do/notifications";
export { MailAgent } from "./agent/mail-agent";
export { GmailBackfillWorkflow } from "./lib/gmail/backfill-job";
import type { Variables } from "./variables";
import type { MiddlewareHandler } from "hono";
import { injectAllowedInboxes } from "./middleware/inject-allowed-inboxes";
import { requirePasskey } from "./middleware/require-passkey";
import { endStaleImpersonation } from "./middleware/end-stale-impersonation";
import { authRoutePasskeyGate } from "./middleware/auth-route-passkey-gate";
import { passkeys } from "./db/auth.schema";
import { isDevEnvironment } from "./lib/is-dev";
import { registerMcpRoutes } from "./mcp/http";
import { registerJmapRoutes } from "./jmap/http";
import { installRouter } from "./routers/install-router";
import {
  BEARER_AUTH_SCHEME,
  bearerAuthSecurityScheme,
  openapiInfoDescription,
} from "./lib/openapi-auth";
import { NOT_WHILE_IMPERSONATING } from "./lib/impersonation";
import {
  isLimitedPublicPath,
  limitApiKeyCall,
  limitPublicCall,
} from "./lib/api-rate-limit";
import { clientAddress, withClientAddress } from "./lib/client-address";
import { documentRateLimit } from "./lib/openapi-rate-limit";
import { resolveRequestAuth } from "./lib/request-auth";
import { safeRequestLine } from "./lib/request-log";
import { authorizeMailAgentRequest } from "./agent/auth";

const app = new OpenAPIHono<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}>();

app.openAPIRegistry.register("CcEntry", CcEntrySchema);
app.openAPIRegistry.register("SendEmailSchema", SendEmailSchema);
app.openAPIRegistry.register("ReplyEmailSchema", ReplyEmailSchema);

app.openAPIRegistry.registerComponent(
  "securitySchemes",
  BEARER_AUTH_SCHEME,
  bearerAuthSecurityScheme,
);

// Middleware
// First: better-auth reads the client's address from the headers by itself.
app.use("*", (c, next) => {
  c.req.raw = withClientAddress(c.req.raw);
  return next();
});
app.use("*", injectDb);
app.use(
  "*",
  logger((line, ...rest) => console.log(safeRequestLine(line), ...rest)),
);
// Registered before every route, so it covers the HTML of all of them.
app.use("*", async (c, next) => {
  await next();
  const res = applyHtmlHeaders(c.res);
  if (res === c.res) return;
  // Cleared first, or Hono copies the response once more to merge the headers.
  c.res = undefined;
  c.res = res;
});
// Every HTTP request starts as an anonymous audit actor; the authenticated
// boundaries below (and MCP, JMAP) replace it with who is really acting.
app.use("*", (c, next) => runWithAudit(anonymousHttpActor(c.req.raw), next));
// `exposeHeaders` is required so browser-based MCP clients (e.g. Claude.ai
// connectors) can read the `WWW-Authenticate` challenge on a 401 to discover
// the OAuth protected-resource metadata URL, plus the `Mcp-Session-Id` header
// used by the streamable-HTTP transport. Without these a cross-origin MCP
// client sees an opaque 401 and reports "Couldn't reach the MCP server".
app.use(
  "*",
  cors({
    origin: "*",
    exposeHeaders: [
      "WWW-Authenticate",
      "Mcp-Session-Id",
      // So a browser client of the send routes can tell a replay and a
      // still-running request's wait.
      "Idempotency-Replayed",
      "Retry-After",
      // better-auth's rate-limit answer.
      "X-Retry-After",
    ],
  }),
);

// Paths that don't participate in our session/passkey/inbox pipeline.
// (BetterAuth handles its own auth at /api/auth/*; setup/invites/health/config
// are intentionally public.)
function isUnauthenticatedPath(path: string): boolean {
  return (
    path.startsWith("/api/auth") ||
    path.startsWith("/api/setup") ||
    path.startsWith("/api/invites") ||
    path.startsWith("/api/unsubscribe") ||
    path === "/api/health" ||
    path === "/api/config"
  );
}

// Paths that require a session but are exempt from the passkey requirement.
// Users must be able to check their own passkey status before they've
// registered one (so the frontend can route them to /setup-passkey).
function isPasskeyExemptPath(path: string): boolean {
  return path === "/api/user/passkeys";
}

// What an admin acting as a member may not create or open: what would keep
// working after the impersonation has ended (a live-updates connection is
// checked only when it opens), and the member's mail agent, chats and all.
// `path` is the one Hono routes by.
function refusedWhileImpersonating(method: string, path: string): boolean {
  if (path === "/api/notifications/stream") return true;
  if (path.startsWith("/api/agent/")) return true;
  return (
    method === "POST" &&
    (path === "/api/api-keys" || path === "/api/notifications/subscribe")
  );
}

// An admin acting as a member: refused once that is over, limited until then.
// Before every other guard, or one of those would answer for it.
app.use("/api/auth/*", endStaleImpersonation);

// Block email+password sign-in for users who have already registered a
// passkey. Runs BEFORE the catch-all BetterAuth handler so we get first look
// at the request. The body is read via a clone so BetterAuth can still parse
// the original.
app.post("/api/auth/sign-in/email", async (c, next) => {
  if (isDevEnvironment(c.env)) return next();

  let email: string | undefined;
  try {
    const body = (await c.req.raw.clone().json()) as { email?: string };
    email = body.email?.toLowerCase();
  } catch {
    // Malformed body — let BetterAuth surface the error.
    return next();
  }
  if (!email) return next();

  const db = c.get("db");
  const userRows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (userRows.length === 0) return next();

  const pkRows = await db
    .select({ id: passkeys.id })
    .from(passkeys)
    .where(eq(passkeys.userId, userRows[0].id))
    .limit(1);
  if (pkRows.length > 0) {
    // Counted like an attempt, or this answer could be used without limit to
    // find which addresses have an account with a passkey.
    const ip = clientAddress(c.req.raw.headers);
    const limit = await d1RateLimitStorage(db, () => true).consume(
      `${ip ?? "no-ip"}|/sign-in/email`,
      { window: 10, max: 3 },
    );
    if (!limit.allowed) {
      return c.json(
        { message: "Too many requests. Please try again later." },
        429,
        { "X-Retry-After": String(limit.retryAfter ?? 10) },
      );
    }
    // Refused before better-auth sees it, so its hook cannot record it.
    try {
      await recordFailedSignIn(db, {
        method: "password",
        user: { id: userRows[0].id, email },
        request: c.req.raw,
        reason: "passkey_required",
      });
    } catch (error) {
      console.warn("[audit] refused sign-in not recorded:", error);
    }
    return c.json(
      {
        error:
          "Password sign-in is disabled for accounts with a registered passkey. Please sign in with your passkey.",
        code: "PASSKEY_REQUIRED_FOR_SIGNIN",
      },
      403,
    );
  }
  return next();
});

// A session whose account has no passkey yet may only register one, on
// better-auth's endpoints as on ours.
app.use("/api/auth/*", authRoutePasskeyGate);

// BetterAuth handler
app.all("/api/auth/*", (c) => {
  const auth = createAuth(c.env);
  return auth.handler(c.req.raw);
});

// Session/API-key resolution for all API routes. The same resolver is reused by
// the MailAgent routing hooks so agent traffic cannot drift onto a second auth
// implementation.
app.use("/api/*", async (c, next) => {
  if (isUnauthenticatedPath(c.req.path)) {
    return (await limitPublicCall(c)) ?? next();
  }

  const resolved = await resolveRequestAuth(c.req.raw, c.env, c.get("db"));
  if (!resolved) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (resolved.authMethod === "apiKey") {
    const refused = await limitApiKeyCall(c, resolved.user.id);
    if (refused) return refused;
  }
  if (
    resolved.impersonatedBy &&
    refusedWhileImpersonating(c.req.method, c.req.path)
  ) {
    return c.json(NOT_WHILE_IMPERSONATING, 403);
  }

  // A composer names whose text it sends or saves. The cookies are the
  // browser's, and another tab can have signed someone else in.
  const expected = c.req.header("x-expected-user");
  if (expected && expected !== resolved.user.id) {
    return c.json(
      {
        error: "Another account has signed in.",
        code: "OTHER_SIGN_IN",
      },
      409,
    );
  }

  c.set("user", resolved.user);
  c.set("authMethod", resolved.authMethod);
  // Everything downstream is audited as this person or API key.
  return runWithAudit(httpActor(resolved, c.req.raw), next);
});

// Enforce passkey registration for session-cookie users. Runs before
// inbox-scoping so an unregistered user gets a consistent 403.
app.use("/api/*", async (c, next) => {
  if (isUnauthenticatedPath(c.req.path)) return next();
  if (isPasskeyExemptPath(c.req.path)) return next();
  return requirePasskey(c, next);
});

// Inject allowed inboxes for all authenticated API routes
app.use("/api/*", async (c, next) => {
  if (isUnauthenticatedPath(c.req.path)) return next();
  return injectAllowedInboxes(c, next);
});

// Admin guard middleware
const requireAdmin: MiddlewareHandler<{
  Bindings: CloudflareBindings;
  Variables: Variables;
}> = async (c, next) => {
  const user = c.get("user");
  if (!user || user.role !== "admin") {
    return c.json({ error: "Forbidden" }, 403);
  }
  return next();
};

// API Routes
app.route("/api/people", peopleRouter);
app.route("/api/customers", customersRouter);
app.route("/api/emails", emailsRouter);
app.route("/api/conversations", conversationsRouter);
app.route("/api/messages", messagesRouter);
app.route("/api/cases", casesRouter);
app.route("/api/test-mail", testMailRouter);
app.route("/api/mail-state", mailStateRouter);
app.route("/api/exports", exportsRouter);
app.route("/api/mailboxes", mailboxesRouter);
app.route("/api/send", sendRouter);
app.route("/api/attachments", attachmentsRouter);
app.route("/api/stats", statsRouter);
app.route("/api/setup", setupRouter);
app.route("/api/email-templates", emailTemplatesRouter);
app.route("/api/user", userRouter);
app.route("/api/api-keys", apiKeysRouter);
app.route("/api/invites", invitesRouter);
app.route("/api/sequences", sequencesRouter);
app.route("/api/notifications", notificationsRouter);
app.route("/api/blocklist", blocklistRouter);
app.route("/api/outbox", outboxRouter);
app.route("/api/drafts", draftsRouter);
app.route("/api/agent/status", agentStatusRouter);
app.route("/api/agent/approval-summary", agentApprovalRouter);
app.route("/api/agent/sessions", agentSessionsRouter);
app.route("/api/suggested-replies", suggestedRepliesRouter);
app.route("/api/saved-replies", savedRepliesRouter);
app.route("/api/lists", listsRouter);
app.route("/api/campaigns", campaignsRouter);
app.route("/api/newsletter-assets", newsletterAssetsRouter);

// Subject-access and erasure. Admin only: these read and rewrite an
// identified person's whole newsletter history.
app.use("/api/contacts/*", requireAdmin);
app.route("/api/contacts", contactsRouter);

// Admin routes (require admin role)
app.use("/api/admin/*", requireAdmin);
app.route("/api/admin", adminRouter);
app.route("/api/admin/inboxes", adminInboxesRouter);
app.route("/api/admin/rules", adminRulesRouter);
app.route("/api/admin/audit", adminAuditRouter);
app.route("/api/admin/imports", importsRouter);
app.route("/api/admin/backups", backupsRouter);
app.route("/api/admin/gmail", adminGmailRouter);
app.route("/api/admin/integrations", adminIntegrationsRouter);
app.route("/api/admin/outlook", adminOutlookRouter);
app.route("/api/admin/doctor", adminDoctorRouter);

// Registered OAuth clients. Admin-only: registration is open to any caller so
// MCP clients can self-register, which makes an operator-visible list and a
// revocation path the control that actually bounds it.
app.use("/api/oauth-apps", requireAdmin);
app.use("/api/oauth-apps/*", requireAdmin);
app.route("/api/oauth-apps", oauthAppsRouter);

// Suppressions CRUD — admin-only (not under /api/admin/ for UX but enforced
// here with the same role guard).
app.use("/api/suppressions/*", requireAdmin);
app.use("/api/suppressions", requireAdmin);
app.route("/api/suppressions", suppressionsRouter);

// Webhook config — admin-only global instance config.
app.use("/api/webhook", requireAdmin);
app.use("/api/webhook/*", requireAdmin);
app.route("/api/webhook", webhooksRouter);

// Public unsubscribe endpoints — token-authenticated, no session/API key.
// Allowlisted in `isUnauthenticatedPath` above.
app.route("/api/unsubscribe", unsubscribeRouter);

// Also mount at `/unsubscribe` so the same URL we put in the `List-Unsubscribe`
// email header (which doubles as the body link → SPA at GET /unsubscribe) handles
// RFC 8058 one-click POSTs from mail clients like Fastmail / Gmail / Apple Mail.
// GET requests don't match the router and fall through to the SPA assets handler.
app.route("/unsubscribe", unsubscribeRouter);

// Open pixel and click redirect. Must be reachable by anyone holding a valid
// token — the requests come from mail clients and image proxies, which carry
// no session — so this is mounted outside `/api` alongside the other public
// token-authenticated routes.
app.route("/track", publicTrackRouter);

// Newsletter images. Fetched by subscribers' mail clients months after a
// send, with no session and no API key, so this sits outside `/api` for the
// same reason `/track` does. NOT mounted at `/assets` — that is where Vite
// emits the SPA bundle. Hardening lives in the router.
app.route("/newsletter-images", publicAssetsRouter);

// Public bootstrap routes (no auth) — documented in OpenAPI under Bootstrap tag
app.route("/api", bootstrapRouter);

// Read-only JMAP discovery/API/download endpoints live outside /api/* and
// therefore perform their own session/API-key, passkey, and inbox checks.
registerJmapRoutes(app);

// The calls the `/api/*` middleware above limits.
documentRateLimit(
  app,
  (path) =>
    path.startsWith("/api/") &&
    (!isUnauthenticatedPath(path) || isLimitedPublicPath(path)),
);

// MCP endpoint + OAuth discovery. Registered before the SPA catch-all so
// `/.well-known/*` isn't served index.html. `/mcp` authenticates with OAuth
// bearer tokens via mcpHandler rather than the session/API-key pipeline, and
// it sits outside `/api/*` so that middleware never applies to it.
registerMcpRoutes(app);

// Native agent traffic lives outside /api/* but uses the exact same
// session/API-key resolver in both SDK auth hooks. Scope this route to the
// MailAgent binding so other Durable Objects are never exposed by the generic
// Agents SDK router.
app.all("/agents/mail-agent/*", async (c) => {
  const authorize = (
    request: Request,
    route: { className: string; name: string },
  ) =>
    authorizeMailAgentRequest(request, route, c.env, c.get("db"), (userId) =>
      limitApiKeyCall(c, userId),
    );

  const response = await routeAgentRequest(c.req.raw, c.env, {
    onBeforeConnect: authorize,
    onBeforeRequest: authorize,
  });

  return response ?? c.json({ error: "Not found" }, 404);
});
// Public: what `yarn postyard install` reads to recognise an installation.
app.route("/", installRouter);

// The description of the API, as JSON. There is no page that shows it: the usual
// ones run a script from another host with the rights of this site. The old
// address of that page leads here.
app.get("/swagger-ui", (c) => c.redirect("/doc"));
app.doc("/doc", {
  openapi: "3.0.0",
  info: {
    title: "Postyard API",
    version: "1.0.0",
    description: openapiInfoDescription,
  },
});

// A page runs the scripts this site serves and no other: none in the page
// itself, none from another host. Only this site may show it in a frame. It
// says nothing about images, styles, connections and forms: mail has images and
// styles of its own, and the sign-in of a connected app returns to that app.
const PAGE_SECURITY = {
  "Content-Security-Policy":
    "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
  "X-Frame-Options": "SAMEORIGIN",
};

/** True under `vite dev` only: `vite.config.ts` sets the constant. */
const isDevServer = () =>
  typeof __VITE_DEV_SERVER__ !== "undefined" && __VITE_DEV_SERVER__;

/** By the media type alone: its case and its parameters do not matter. */
const isHtml = (res: Response) =>
  res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ===
  "text/html";

// Adds headers to document (HTML) responses: PAGE_SECURITY, and these.
// `X-Robots-Tag` keeps an install out of search engines, as the tag in
// index.html does. Two are for the in-page WebMCP tools:
// `Permissions-Policy: tools=(self)` enables the API, and
// `Origin-Agent-Cluster: ?1` is what Safari needs to accept the tools. Safari
// goes by the first page a tab loads from the origin, so every HTML answer of
// the Worker needs it, not only the app's: a middleware at the top of this file
// applies this to all of them. Other answers (JS, JSON, streams, WebSocket
// upgrades) pass through untouched. Exported so it can be unit-tested directly:
// the `ASSETS` binding doesn't serve real files in the vitest-plugin test
// environment (the `dist/client` directory is empty there), so an actual
// `GET /` request returns no HTML in tests.
export function applyHtmlHeaders(res: Response): Response {
  if (isHtml(res)) {
    const withHeader = new Response(res.body, res);
    withHeader.headers.set("Permissions-Policy", "tools=(self)");
    withHeader.headers.set("Origin-Agent-Cluster", "?1");
    withHeader.headers.set("X-Robots-Tag", "noindex, nofollow");
    // Vite's development server puts a script of its own in the page.
    if (!isDevServer()) {
      for (const [name, value] of Object.entries(PAGE_SECURITY)) {
        // An answer with its own rule (a stored file) keeps it.
        if (!withHeader.headers.has(name)) withHeader.headers.set(name, value);
      }
    }
    return withHeader;
  }
  return res;
}

// An API address without a route is not a page of the app. The middleware above
// has already asked for a sign-in where one is needed.
app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

/** Folders of `dist/client`: they hold files only, never a page of the app. */
const ASSET_FOLDERS = /^\/(assets|favicon|fonts)\//;
/** `/mail/<address>` and `/inbox/<address>`: the end is not a file extension. */
const INBOX_PATH = /^\/(mail|inbox)\/[^/]*(@|%40)[^/]*$/i;

// SPA fallback. The assets answer the app's page for any path they do not
// have, which is right for a page address and wrong for a file: `/nope.png`
// must not be a page with status 200.
app.all("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const { path } = c.req;
  const isFile =
    ASSET_FOLDERS.test(path) ||
    (/\.[a-z0-9]+$/i.test(path) && !INBOX_PATH.test(path));
  if (isFile && isHtml(res) && res.ok) return c.text("Not found", 404);
  return res;
});

export default {
  fetch: app.fetch,
  email: (
    message: ForwardableEmailMessage,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) =>
    runWithAudit(systemActor("inbound"), () => handleEmail(message, env, ctx)),
  async scheduled(
    event: ScheduledEvent,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) {
    // The mailbox sync runs after the fork's chain, never beside it, and is
    // isolated from sequence dispatch / outbox processing: a Gmail
    // sync failure must not be able to break either. `syncAllGmailAccounts`
    // already isolates per-account failures internally (see its own
    // Promise.allSettled) and no-ops when the integration isn't configured,
    // so this call either does nothing or runs to completion.
    //
    // Neither provider's sync hands per-account outcomes back to this
    // handler (Gmail returns only whether it used the inline import's turn,
    // which the Outlook sync needs). They log them themselves
    // instead: a distinct line for an account that synced but failed to
    // ingest a message, and another for an account whose history cursor
    // expired and had to be re-seeded (see its loop for both).
    // The `.catch()` below only covers a hard failure of the whole call
    // (e.g. thrown before/outside its own per-account isolation) — per
    // -account failures never reach it, by design.
    ctx.waitUntil(
      runWithAudit(systemActor("cron"), async () => {
        // Everything below shares one invocation's D1 queries.
        const budget = createQueryBudget(env, CRON_QUERIES);
        await budget.runStep("chain", { max: CHAIN_QUERIES, min: 0 }, () =>
          scheduledChain(budget),
        );
        const db = drizzle(budget.env.DB, { schema });
        const syncQueries = () => budget.remaining() - IMPORT_START_QUERIES;
        // Each provider isolated from the other: a hard Gmail failure must
        // not stop Outlook mailboxes syncing, or the reverse.
        let importTaken = false;
        try {
          const max = await gmailSyncQueries(db, syncQueries());
          const synced = await budget.runStep(
            "gmail sync",
            { max, min: 1 },
            () => syncAllGmailAccounts(db, budget.env, ctx),
          );
          importTaken = synced?.importTaken ?? false;
        } catch (err) {
          console.error(
            `[cron] gmail sync failed: ${err instanceof Error ? err.message : "unknown error"}`,
          );
        }
        try {
          await budget.runStep(
            "outlook sync",
            { max: syncQueries(), min: 1 },
            () => syncAllOutlookAccounts(db, budget.env, ctx, { importTaken }),
          );
        } catch (err) {
          console.error(
            `[cron] outlook sync failed: ${err instanceof Error ? err.message : "unknown error"}`,
          );
        }
        // After the sync, so an account it just found unmapped is skipped.
        await ensureBackfillJobs(db, budget.env);
      }).catch((err) =>
        // The message only, never the error object. This frame begins with
        // `getAccessToken`, whose last act is a D1 UPDATE binding the
        // plaintext access token and the sealed refresh token — and a D1
        // error's serialised form carries the parameters bound to it. Same
        // rule `syncAllGmailAccounts` and the OAuth callback already hold.
        console.error(
          `[cron] gmail sync failed: ${err instanceof Error ? err.message : "unknown error"}`,
        ),
      ),
    );
  },
  async queue(batch: MessageBatch<unknown>, env: CloudflareBindings) {
    await runWithAudit(systemActor("queue"), () =>
      handleQueueBatch(batch, env),
    );
  },
};

/**
 * D1 queries one hourly run may use. D1 allows 1,000 per invocation; the rest
 * is for a row that takes more than its loop reckoned.
 */
const CRON_QUERIES = 950;
/** Of those, what the chain may use: the mailbox syncs always have the rest. */
const CHAIN_QUERIES = 700;
/** Of those, what the steps people wait on may use: housekeeping has the rest. */
const DELIVERY_QUERIES = 620;
/** Kept by the mailbox syncs for starting the next one-year import. */
const IMPORT_START_QUERIES = 15;

/**
 * One step of the hourly chain. It uses at most `max` D1 queries and stops
 * early, cleanly, when they run out; with fewer than `min` left it is skipped
 * and logged. Either way the next run goes on with the work.
 */
interface CronStep {
  /** As in the log: "[cron] <name> failed", "[cron] <name> skipped". */
  name: string;
  max: number;
  min: number;
  run: (
    env: CloudflareBindings,
    db: ReturnType<typeof createDb>,
    now: number,
  ) => Promise<unknown>;
}

/**
 * Mail that is due, and work people wait on. The ceilings add up to
 * `DELIVERY_QUERIES`, so that a busy step never takes the share of a later one.
 */
const DELIVERY_STEPS: CronStep[] = [
  // One query per 25 emails, at most 1,100 emails.
  {
    name: "sequence dispatch",
    max: 46,
    min: 3,
    run: (env) => handleScheduled(env),
  },
  // About 25 retries, at 9 to 16 queries each.
  { name: "outbox", max: 274, min: 20, run: (env) => processOutbox(env) },
  // Before the content cleanup below, which depends on it: an interrupted
  // send's content must be settled before it can be collected.
  {
    name: "JMAP submission maintenance",
    max: 130,
    min: 35,
    run: (env) => runJmapSubmissionMaintenance(env),
  },
  {
    name: "newsletter maintenance",
    max: 120,
    min: 10,
    run: (env) => runNewsletterMaintenance(env),
  },
  {
    name: "case repair",
    max: 50,
    min: 21,
    run: (_env, db, now) => repairMissingCases(db, now),
  },
];

/**
 * First of the housekeeping, every hour: a few queries when no backup is due,
 * and one that is due must not wait for a quiet hour.
 */
const BACKUP_STEP: CronStep = {
  name: "backups",
  max: 100,
  min: 20,
  run: (env, db, now) => runBackupSchedule(db, env, now),
};

/**
 * The prunes and cleanups. Another one goes first each hour, so that a run of
 * busy hours does not always cut the same ones; none needs another before it.
 */
const HOUSEKEEPING_STEPS: CronStep[] = [
  // Not with the deliveries: it sends nothing. At most 8 queries a step.
  {
    name: "older sequence steps",
    max: 100,
    min: 10,
    run: (_env, db) => settleOlderSteps(db),
  },
  {
    name: "JMAP pruning",
    max: 1,
    min: 1,
    run: (_env, db, now) => pruneJmapChanges(db, now),
  },
  // This one and the next: at most 10 batches.
  {
    name: "audit log pruning",
    max: 10,
    min: 10,
    run: (env, db, now) => pruneAuditEvents(db, now, auditRetentionDays(env)),
  },
  {
    name: "idempotency key pruning",
    max: 10,
    min: 10,
    run: (_env, db, now) => pruneSendIdempotency(db, now),
  },
  {
    name: "webhook delivery sweep",
    max: 100,
    min: 3,
    run: (env, db, now) => sweepWebhookDeliveries(env, db, now),
  },
  {
    name: "send counter pruning",
    max: 1,
    min: 1,
    run: (_env, db, now) => pruneSendCounters(db, now),
  },
  // At most 20 batches.
  {
    name: "auth rate limit pruning",
    max: 20,
    min: 20,
    run: (_env, db) => pruneAuthRateLimits(db, Date.now()),
  },
  {
    name: "spam token pruning",
    max: 100,
    min: 3,
    run: (_env, db) => pruneSpamTokens(db),
  },
  {
    name: "export reaping",
    max: 100,
    min: 8,
    run: (env, db, now) => reapMailExports(db, env, now),
  },
  {
    name: "import reaping",
    max: 100,
    min: 9,
    run: (env, db, now) => reapMailImports(db, env, now),
  },
  {
    name: "thread backfill recovery",
    max: 100,
    min: 7,
    run: (env, db, now) => reapThreadBackfills(db, env, now),
  },
  // At most 500 files, at one query per 90.
  {
    name: "sent attachment reaping",
    max: 100,
    min: 2,
    run: (env, db, now) => reapOrphanSentAttachments(db, env, now),
  },
  {
    name: "JMAP upload reaping",
    max: 100,
    min: 7,
    run: (env, db, now) => reapExpiredUploads(db, env, now),
  },
  // Two queries per message, and every saved draft leaves one behind: more
  // than the other cleanups, for what a busy hour of drafting produces.
  {
    name: "JMAP content GC",
    max: 250,
    min: 3,
    run: (env, db, now) => collectUnreferencedContent(db, env, now),
  },
  // One batch, then a query for each sender (at most 40).
  {
    name: "test mail pruning",
    max: 100,
    min: 45,
    run: (env, db, now) => pruneTestMail(db, env, now),
  },
];

/**
 * Every scheduled job, in order, on every cron tick. Each step catches its
 * own failure so a later one still runs.
 */
async function scheduledChain(budget: QueryBudget): Promise<void> {
  const { env } = budget;
  const now = () => Math.floor(Date.now() / 1000);
  const runSteps = async (steps: CronStep[]) => {
    for (const { name, max, min, run } of steps) {
      await budget
        .runStep(name, { max, min }, () => run(env, createDb(env), now()))
        .catch((err) => console.error(`[cron] ${name} failed:`, err));
    }
  };
  await budget.runStep("delivery", { max: DELIVERY_QUERIES, min: 0 }, () =>
    runSteps(DELIVERY_STEPS),
  );
  await runSteps([BACKUP_STEP, ...rotateByHour(HOUSEKEEPING_STEPS, now())]);
  // Last, and whatever the budget says: the doctor's proof that the chain
  // ran (docs/doctor.md).
  await recordCronTick(createDb(env), now()).catch((err) =>
    console.error("[cron] cron tick record failed:", err),
  );
}

/**
 * The most the Gmail sync may use: half of what is left when an Outlook
 * mailbox is connected too, so that neither provider starves the other.
 */
async function gmailSyncQueries(
  db: DrizzleD1Database<typeof schema>,
  left: number,
): Promise<number> {
  const outlook = await db
    .select({ id: outlookAccounts.id })
    .from(outlookAccounts)
    .limit(1);
  return outlook.length > 0 ? Math.floor(left / 2) : left;
}
