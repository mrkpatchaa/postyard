import { createDb } from "../db/client";
import { and, eq, sql } from "drizzle-orm";
import { campaigns } from "../db/campaigns.schema";
import { beginCampaignSend } from "../routers/campaigns-router";
import {
  reconcileCampaignBookkeeping,
  refreshCampaignStats,
} from "./campaign-sender";
import { sweepCampaigns } from "./campaign-write";
import { purgeFinishedImports } from "./list-import";
import { queryBudgetLeft } from "./query-budget";
import {
  backfillContactPersonIds,
  purgeExpiredCampaignEvents,
} from "./newsletter-retention";

/**
 * Hourly newsletter housekeeping.
 *
 * One entry point taking `env`, matching `processOutbox(env)` /
 * `handleScheduled(env)` so `index.ts` does not need to know how a db client is
 * built. Each task is caught independently: a failure in one sweep must not
 * prevent the others, and none of them may ever prevent mail from going out.
 */
export async function runNewsletterMaintenance(
  env: CloudflareBindings,
): Promise<void> {
  const db = createDb(env);
  const now = Math.floor(Date.now() / 1000);

  await purgeFinishedImports(db, env, now).catch((err) =>
    console.error("[cron] finished-import purge failed:", err),
  );
  await runCampaignPass(db, env, now).catch((err) =>
    console.error("[cron] campaign pass failed:", err),
  );
  await purgeExpiredCampaignEvents(db, now).catch((err) =>
    console.error("[cron] campaign-event purge failed:", err),
  );
  await backfillContactPersonIds(db).catch((err) =>
    console.error("[cron] contact person backfill failed:", err),
  );
}

/** A campaign is abandoned if it has not moved in this long. */
export const STALL_SECONDS = 24 * 3600;
/** A scheduled campaign this far past its time is not fired silently. */
export const OVERDUE_SECONDS = 24 * 3600;

/** The D1 queries that starting one campaign can take. */
const BEGIN_SEND_QUERIES = 15;
/** The D1 queries of one `refreshCampaignStats`. */
const STATS_QUERIES = 4;

/**
 * The hourly campaign pass, in order.
 *
 * Reconciliation runs *before* the sweeps: a campaign whose last recipient is
 * only waiting on bookkeeping is finished, and would otherwise be marked
 * `stalled` for a problem that had already resolved itself. When it could not
 * get through them all, the stall sweep waits for a run that does.
 */
export async function runCampaignPass(
  db: ReturnType<typeof drizzle>,
  env: CloudflareBindings,
  now: number,
): Promise<void> {
  const { finished } = await reconcileCampaignBookkeeping(db, env);

  // Fire what is due. Anything under the overdue threshold still goes out —
  // being late is not a reason to drop a send.
  const isDue = and(
    eq(campaigns.status, "scheduled"),
    sql`${campaigns.scheduledAt} IS NOT NULL`,
    sql`${campaigns.scheduledAt} <= ${now}`,
    sql`${campaigns.scheduledAt} > ${now - OVERDUE_SECONDS}`,
  );
  const due = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(isDue)
    .orderBy(campaigns.scheduledAt)
    .limit(50);
  for (const c of due) {
    if (queryBudgetLeft() < BEGIN_SEND_QUERIES) break;
    // Read again, one at a time: starting the ones before it takes a while.
    const [campaign] = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, c.id), isDue));
    if (!campaign) continue;
    const failure = await beginCampaignSend(db, env, campaign, {
      isAdmin: true,
    });
    if (failure !== null) {
      console.error(`[cron] scheduled send failed for ${c.id}:`, failure.error);
    }
  }

  // Too late to fire on its own. Made visible and left for a human rather than
  // silently sent (a day-old announcement may be wrong) or silently dropped.
  await sweepCampaigns(
    db,
    ["scheduled"],
    sql`${campaigns.scheduledAt} <= ${now - OVERDUE_SECONDS}`,
    { status: "overdue", updatedAt: now },
  );

  // The rest waits for a run that got through the held sends: a campaign may
  // look stuck only because of them, and the statistics move `updatedAt`,
  // which would hide one that is.
  if (!finished) return;

  // Stuck mid-flight: surfaced with a Retry action rather than left looking
  // like it is still working.
  await sweepCampaigns(
    db,
    ["preparing", "sending"],
    // A long send that still delivers is moving, though nothing touches the
    // campaign's own row while it does.
    sql`${campaigns.updatedAt} < ${now - STALL_SECONDS} AND NOT EXISTS (
      SELECT 1 FROM campaign_recipients r
      WHERE r.campaign_id = ${campaigns.id}
        AND r.processed_at >= ${now - STALL_SECONDS})`,
    { status: "stalled", updatedAt: now },
  );

  // Advisory cache only; nothing reads it for a correctness decision. A
  // refresh moves `updatedAt`, so the ones a short run leaves come first next.
  const recent = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(sql`${campaigns.updatedAt} >= ${now - 48 * 3600}`)
    .orderBy(campaigns.updatedAt)
    .limit(100);
  for (const c of recent) {
    if (queryBudgetLeft() < STATS_QUERIES) break;
    await refreshCampaignStats(db, c.id);
  }
}
