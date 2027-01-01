/**
 * Periodic billing reconciliation.
 *
 * `app_subscriptions/update` webhooks are deduplicated and applied
 * immediately, but they are never the sole source of truth: a missed or
 * delayed webhook must not leave a shop on a stale paid plan (or miss an
 * upgrade), and app load reconciles via `billing.check`. This module adds a
 * scheduled worker job that reads Shopify's authoritative subscription state
 * directly via the offline Admin GraphQL API
 * (`currentAppInstallation.activeSubscriptions`) for every shop we have a
 * session for and applies the same convergence logic.
 *
 * The Partner API can also be used as an out-of-band source of truth for
 * finance/operations audits; the GraphQL query here is the per-shop
 * authoritative read available to the app's offline token.
 */
import type { PrismaClient } from "@prisma/client";
import type { PgBoss } from "pg-boss";
import dbDefault from "../../db.server";
import { gql, type AdminLike } from "../import/graphql";
import { logger } from "../logger";
import { applyRemoteBillingState, type RemoteAppSubscription } from "./service";
import type { SubscriptionRow } from "./state";

export const BILLING_RECONCILE_QUEUE = "billing_reconcile";
/** Daily at 03:17 UTC (off-peak, jittered away from the top of the hour). */
export const BILLING_RECONCILE_CRON = "17 3 * * *";

export const ACTIVE_SUBSCRIPTIONS_QUERY = `#graphql
  query ActiveAppSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
      }
    }
  }
`;

type Db = PrismaClient | typeof dbDefault;

/** Parse activeSubscriptions from a raw Admin GraphQL response body/data. */
export function parseActiveSubscriptions(data: unknown): RemoteAppSubscription[] {
  const root = (data ?? {}) as Record<string, unknown>;
  const installation = (root.currentAppInstallation ?? null) as Record<string, unknown> | null;
  const raw = installation?.activeSubscriptions;
  if (!Array.isArray(raw)) return [];
  const out: RemoteAppSubscription[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.status !== "string") continue;
    out.push({ id: row.id, name: row.name, status: row.status });
  }
  return out;
}

/** Read the shop's active subscriptions from Shopify using the Admin API. */
export async function fetchRemoteSubscriptions(admin: AdminLike): Promise<RemoteAppSubscription[]> {
  const data = await gql(admin, ACTIVE_SUBSCRIPTIONS_QUERY);
  return parseActiveSubscriptions(data);
}

/** Reconcile one shop against Shopify's authoritative subscription state. */
export async function reconcileShopWithAdmin(
  shop: string,
  admin: AdminLike,
  db: Db = dbDefault,
): Promise<SubscriptionRow> {
  const subscriptions = await fetchRemoteSubscriptions(admin);
  return applyRemoteBillingState(shop, { appSubscriptions: subscriptions }, db);
}

/**
 * Every shop we may need to reconcile: shops with an offline session (so we
 * can call the Admin API and catch upgrades whose webhook was missed) plus
 * any shop with a local subscription row (e.g. after an offline session was
 * rotated but the row remains).
 */
export async function listShopsToReconcile(db: Db = dbDefault): Promise<string[]> {
  const [sessions, subscriptions] = await Promise.all([
    db.session.findMany({ distinct: ["shop"], select: { shop: true } }),
    db.appSubscription.findMany({ select: { shop: true } }),
  ]);
  const shops = new Set<string>();
  for (const row of sessions) shops.add(row.shop);
  for (const row of subscriptions) shops.add(row.shop);
  return [...shops].sort();
}

export interface ReconcileAllOptions {
  db?: Db;
  /** Injectable admin resolver for tests; defaults to the offline Admin client. */
  adminForShop?: (shop: string) => Promise<AdminLike>;
  shops?: string[];
}

export interface ReconcileAllResult {
  shops: number;
  updated: number;
  failed: number;
}

export async function reconcileAllSubscriptions(opts: ReconcileAllOptions = {}): Promise<ReconcileAllResult> {
  const db = opts.db ?? dbDefault;
  const adminForShop =
    opts.adminForShop ??
    (async (shop: string): Promise<AdminLike> => {
      const { getOfflineAdmin } = await import("../../shopify.server");
      const { admin } = await getOfflineAdmin(shop);
      return admin as unknown as AdminLike;
    });
  const shops = opts.shops ?? (await listShopsToReconcile(db));
  let updated = 0;
  let failed = 0;
  for (const shop of shops) {
    try {
      const before = await db.appSubscription.findUnique({ where: { shop } });
      const row = await reconcileShopWithAdmin(shop, await adminForShop(shop), db);
      if (
        !before ||
        before.plan !== row.plan ||
        before.status !== row.status ||
        before.subscriptionId !== row.subscriptionId
      ) {
        updated++;
      }
    } catch (error) {
      failed++;
      logger.warn("billing reconciliation failed for shop", {
        shop,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  logger.info("billing reconciliation completed", { shops: shops.length, updated, failed });
  return { shops: shops.length, updated, failed };
}

/** pg-boss job handler. */
export async function handleBillingReconcileJob(opts: ReconcileAllOptions = {}): Promise<ReconcileAllResult> {
  return reconcileAllSubscriptions(opts);
}

/** Register the reconcile queue and recurring schedule (idempotent). */
export async function registerBillingReconcileSchedule(
  boss: Pick<PgBoss, "createQueue" | "schedule">,
): Promise<void> {
  await boss.createQueue(BILLING_RECONCILE_QUEUE, {
    policy: "stately",
    retryLimit: 2,
    retryDelay: 60,
    retryBackoff: true,
    expireInSeconds: 600,
    retentionSeconds: 60 * 60 * 24 * 14,
    deleteAfterSeconds: 60 * 60 * 24 * 7,
  });
  await boss.schedule(BILLING_RECONCILE_QUEUE, BILLING_RECONCILE_CRON, {}, { tz: "UTC", missed: "once" });
}
