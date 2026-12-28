import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { campaigns, type NewCampaign } from "../db/campaigns.schema";
import type { CampaignStatus } from "./campaign-states";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = DrizzleD1Database<any>;

/**
 * Every change to a stored campaign goes through this file, so that none can
 * leave out what it expects to find. A cancel, a delete, a send or an edit can
 * land between a read and the write that follows from it.
 */

/**
 * The campaign as it was read: the state the decision was made on, and the
 * inbox the caller's access was checked for. `fromAddress` is null only where
 * nobody asked and no row was read.
 */
export type ExpectedCampaign = {
  id: string;
  status: CampaignStatus;
  fromAddress: string | null;
};

function asExpected(expected: ExpectedCampaign, also?: SQL) {
  return and(
    eq(campaigns.id, expected.id),
    eq(campaigns.status, expected.status),
    expected.fromAddress === null
      ? undefined
      : eq(campaigns.fromAddress, expected.fromAddress),
    also,
  );
}

/**
 * Change a campaign that is still as expected. No row back means that it was
 * not, and that nothing was written: stop there.
 */
export function updateCampaign(
  db: Db,
  expected: ExpectedCampaign,
  set: Partial<NewCampaign>,
  also?: SQL,
) {
  return db
    .update(campaigns)
    .set(set)
    .where(asExpected(expected, also))
    .returning();
}

/** Delete a campaign that is still as expected. No row back: it was kept. */
export function deleteCampaign(db: Db, expected: ExpectedCampaign, also?: SQL) {
  return db
    .delete(campaigns)
    .where(asExpected(expected, also))
    .returning({ id: campaigns.id });
}

/** Move every campaign in one of these states that matches. For the sweeps. */
export function sweepCampaigns(
  db: Db,
  from: CampaignStatus[],
  where: SQL,
  set: Partial<NewCampaign>,
) {
  return db
    .update(campaigns)
    .set(set)
    .where(and(inArray(campaigns.status, from), where));
}

/** The columns of the statistics cache, which mean the same in every state. */
type CachedStats = Pick<
  NewCampaign,
  | "statsDelivered"
  | "statsSuppressed"
  | "statsRetryableFailed"
  | "statsPermanentFailed"
  | "statsUnsubscribes"
  | "statsUniqueOpeners"
  | "statsUniqueClicks"
>;

/** Refresh the statistics cache. It cannot carry a state or any content. */
export function cacheCampaignStats(
  db: Db,
  campaignId: string,
  stats: CachedStats,
  now: number,
) {
  return db
    .update(campaigns)
    .set({
      ...stats,
      // Not while it is being sent: `updatedAt` is then how long the campaign
      // has gone without moving, which the stall sweep reads. An hourly
      // refresh that reset it kept a stuck campaign from ever being noticed.
      updatedAt: sql`CASE WHEN ${campaigns.status} IN ('preparing', 'sending')
        THEN ${campaigns.updatedAt} ELSE ${now} END`,
    })
    .where(eq(campaigns.id, campaignId));
}
