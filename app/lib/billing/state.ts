/**
 * Local Shopify app-subscription state (Billing API).
 *
 * The `AppSubscription` row mirrors the shop's Shopify subscription. It is
 * updated from the `app_subscriptions/update` webhook (accept / decline /
 * cancel / expire) and reconciled against `billing.check` when the app loads,
 * so a missed webhook or a reinstall still converges to the truth. "free" is
 * the implicit plan when no subscription is active.
 *
 * All writes are idempotent; the plan only changes the credit allowance
 * through lib/credits.ts (top-up on upgrade, lower allowance next period on
 * downgrade — never a mid-period claw-back).
 */
import type { PrismaClient } from "@prisma/client";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { trackUpgrade } from "../analytics.server";
import { isPaidPlanKey, isPlanKey, type PlanKey } from "./plans";

type Db = PrismaClient | typeof dbDefault;

export type SubscriptionStatus = "none" | "pending" | "active" | "declined" | "cancelled" | "expired" | "frozen";

/** Map Shopify's subscription status strings (several conventions) to ours. */
export function normalizeStatus(raw: unknown): SubscriptionStatus {
  const value = String(raw ?? "").trim().toLowerCase();
  if (["active", "activated", "accepted", "accept"].includes(value)) return "active";
  if (["pending", "requested", "created"].includes(value)) return "pending";
  if (["declined", "decline", "rejected"].includes(value)) return "declined";
  if (["cancelled", "canceled", "cancel"].includes(value)) return "cancelled";
  if (["expired", "expire"].includes(value)) return "expired";
  if (["frozen", "frozen_subscription"].includes(value)) return "frozen";
  return "none";
}

/**
 * Extract (subscriptionId, plan, status) from an app_subscriptions/update
 * webhook payload. Different API generations nest the subscription under
 * `app_subscription` or send it at the top level; both are accepted.
 */
export function parseSubscriptionPayload(payload: unknown): { subscriptionId: string | null; plan: PlanKey | null; status: SubscriptionStatus } {
  const body = (payload ?? {}) as Record<string, unknown>;
  const sub = (body.app_subscription ?? body.appSubscription ?? body) as Record<string, unknown>;
  const planRaw = sub.plan ?? sub.name;
  const plan = isPlanKey(planRaw) ? (planRaw as PlanKey) : null;
  return {
    subscriptionId: typeof sub.id === "string" ? sub.id : null,
    plan,
    status: normalizeStatus(sub.status),
  };
}

export interface SubscriptionRow {
  shop: string;
  plan: PlanKey;
  status: SubscriptionStatus;
  subscriptionId: string | null;
}

/** Read the local subscription row; "free"/"none" when absent. */
export async function getSubscription(shop: string, db: Db = dbDefault): Promise<SubscriptionRow> {
  const row = await db.appSubscription.findUnique({ where: { shop } });
  if (!row) return { shop, plan: "free", status: "none", subscriptionId: null };
  const plan = isPlanKey(row.plan) ? (row.plan as PlanKey) : "free";
  return {
    shop,
    plan,
    status: (normalizeStatus(row.status) || "none") as SubscriptionStatus,
    subscriptionId: row.subscriptionId,
  };
}

/**
 * The plan that governs allowances right now: the active subscription's plan,
 * or free when there is no active subscription (including after reinstall
 * before re-subscribing).
 */
export async function effectivePlan(shop: string, db: Db = dbDefault): Promise<PlanKey> {
  const row = await getSubscription(shop, db);
  return row.status === "active" && isPaidPlanKey(row.plan) ? row.plan : "free";
}

/** Upsert the local subscription state. Returns the stored row. */
export async function saveSubscription(
  shop: string,
  next: { plan: PlanKey; status: SubscriptionStatus; subscriptionId?: string | null },
  db: Db = dbDefault,
): Promise<SubscriptionRow> {
  await db.appSubscription.upsert({
    where: { shop },
    create: { shop, plan: next.plan, status: next.status, subscriptionId: next.subscriptionId ?? null },
    update: { plan: next.plan, status: next.status, ...(next.subscriptionId !== undefined ? { subscriptionId: next.subscriptionId } : {}) },
  });
  return getSubscription(shop, db);
}

/** Status-only update (decline/cancel/expire keeps the recorded plan). */
export async function updateSubscriptionStatus(
  shop: string,
  status: SubscriptionStatus,
  db: Db = dbDefault,
): Promise<SubscriptionRow> {
  await db.appSubscription.upsert({
    where: { shop },
    create: { shop, plan: "free", status },
    update: { status },
  });
  return getSubscription(shop, db);
}

/**
 * Apply a subscription state change coming from Shopify (webhook or a
 * billing.check reconciliation). Unknown plan names are logged and ignored so
 * a renamed plan in the Partner Dashboard can never corrupt allowances.
 * Activation is picked up by lib/credits.ts `ensureCredits`, which tops the
 * allowance up idempotently.
 */
export async function applySubscriptionState(
  shop: string,
  next: { subscriptionId?: string | null; plan?: PlanKey | null; status: SubscriptionStatus },
  db: Db = dbDefault,
): Promise<SubscriptionRow> {
  const current = await getSubscription(shop, db);
  if (next.status === "active" && !next.plan) {
    logger.warn("ignoring subscription activation with unknown plan name", {
      shop,
      subscriptionId: next.subscriptionId ?? null,
      currentPlan: current.plan,
    });
    return current;
  }
  // A declined/cancelled/expired/frozen subscription has no active plan: the
  // shop is back on Free. Pending and active keep the plan name (pending is
  // shown while the merchant is on Shopify's confirmation page).
  const plan =
    next.status === "active" || next.status === "pending"
      ? next.plan ?? current.plan
      : "free";
  const row = await saveSubscription(shop, {
    plan,
    status: next.status,
    subscriptionId: next.subscriptionId !== undefined ? next.subscriptionId : current.subscriptionId,
  }, db);
  logger.info("subscription state updated", { shop, plan: row.plan, status: row.status });
  return row;
}

/** `app_subscriptions/update` webhook handler (idempotent, shop-scoped). */
export async function handleSubscriptionWebhook(shop: string, payload: unknown, db: Db = dbDefault): Promise<SubscriptionRow> {
  const parsed = parseSubscriptionPayload(payload);
  const current = await getSubscription(shop, db);
  const row = await applySubscriptionState(shop, parsed, db);
  // Track a plan upgrade only when the plan actually changes to a paid plan.
  if (parsed.status === "active" && parsed.plan && parsed.plan !== current.plan) {
    await trackUpgrade(shop, current.plan, parsed.plan, db);
  }
  return row;
}

/** Uninstall cancels any local subscription state (Shopify cancels it too). */
export async function markSubscriptionCancelled(shop: string, db: Db = dbDefault): Promise<void> {
  await db.appSubscription.updateMany({
    where: { shop, status: { in: ["pending", "active", "frozen"] } },
    data: { status: "cancelled" },
  });
}
