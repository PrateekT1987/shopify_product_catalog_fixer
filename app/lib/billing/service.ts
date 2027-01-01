/**
 * Billing service: plan accept / decline / upgrade / downgrade / reinstall
 * using the template library's Billing API context (recommended path in the
 * current Shopify docs for this template).
 *
 *  - `choosePlan` marks the local row pending, then calls `billing.request`,
 *    which redirects the merchant to Shopify's own confirmation page. The
 *    merchant accepts or declines THERE; the `app_subscriptions/update`
 *    webhook applies the result (accept activates the plan and tops up the
 *    credit allowance; decline keeps the previous plan and marks the row).
 *  - `downgradeToFree` cancels the active subscription. Downgrades never
 *    claw back credits; the next monthly period grants the free allowance.
 *  - `reconcileSubscription` compares Shopify's view (`billing.check`) with
 *    the local row on app load, so missed webhooks and reinstalls converge:
 *    after a reinstall the shop is on the free plan immediately and can
 *    subscribe again.
 */
import type { PrismaClient } from "@prisma/client";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { isPaidPlanKey, type PaidPlanKey, type PlanKey } from "./plans";
import {
  applySubscriptionState,
  effectivePlan,
  getSubscription,
  normalizeStatus,
  type SubscriptionRow,
} from "./state";

type Db = PrismaClient | typeof dbDefault;

/** Structural type for the library's billing context (cast at call sites). */
export interface BillingLike {
  /** Redirects to Shopify's confirmation page (never resolves normally). */
  request(options: { plan: string; isTest?: boolean; returnUrl?: string }): Promise<never>;
  check(options?: { plans?: string[]; isTest?: boolean }): Promise<{
    hasActivePayment: boolean;
    appSubscriptions: Array<{ id: string; name: string; status: string }>;
  }>;
  cancel(options: { subscriptionId: string; isTest?: boolean; prorate?: boolean }): Promise<unknown>;
}

export interface BillingActionResult {
  ok: boolean;
  message?: string;
  error?: string;
  /** Set by choosePlan when the merchant must confirm in Shopify. */
  confirmationRequired?: boolean;
}

export function billingIsTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.BILLING_TEST_MODE;
  if (raw === "false" || raw === "0") return false;
  return true; // default: test mode (dev stores cannot be charged for real)
}

// ------------------------------------------------------------------ reconcile

/**
 * Sync the local subscription row with Shopify's actual state. Called from
 * app loaders (cheap: one billing.check) so reinstalls and missed webhooks
 * cannot leave a stale paid plan active.
 */
export interface RemoteAppSubscription {
  id: string;
  name: string;
  status: string;
}

export interface RemoteBillingState {
  appSubscriptions: RemoteAppSubscription[];
}

/**
 * Apply Shopify's source-of-truth subscription state (from `billing.check` or
 * a direct Admin GraphQL `currentAppInstallation.activeSubscriptions` query)
 * to the local row. Shared by the settings-page reconciliation and the
 * scheduled worker so both paths converge identically.
 */
export async function applyRemoteBillingState(
  shop: string,
  remote: RemoteBillingState,
  db: Db = dbDefault,
): Promise<SubscriptionRow> {
  const active = remote.appSubscriptions.find((s) => normalizeStatus(s.status) === "active" && isPaidPlanKey(s.name));
  if (active) {
    return applySubscriptionState(
      shop,
      { subscriptionId: active.id, plan: active.name as PaidPlanKey, status: "active" },
      db,
    );
  }
  const current = await getSubscription(shop, db);
  if (current.status === "active" && isPaidPlanKey(current.plan)) {
    // Shopify says no active paid subscription (uninstall, missed webhook,
    // expiry): fall back to free.
    logger.info("local paid subscription no longer active on Shopify; reverting to free", { shop, was: current.plan });
    return applySubscriptionState(shop, { status: "cancelled" }, db);
  }
  return current;
}

export async function reconcileSubscription(billing: BillingLike, shop: string, db: Db = dbDefault): Promise<SubscriptionRow> {
  let remote: { hasActivePayment: boolean; appSubscriptions: Array<{ id: string; name: string; status: string }> };
  try {
    remote = await billing.check({ isTest: billingIsTestMode() });
  } catch (error) {
    logger.warn("billing check failed; keeping local subscription state", {
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return getSubscription(shop, db);
  }
  return applyRemoteBillingState(shop, remote, db);
}

// ------------------------------------------------------------------ accept/upgrade

/**
 * Start a (new) paid plan: marks the local row pending, then hands control to
 * Shopify's confirmation page via `billing.request` (which throws the
 * redirect). With the real library this function never returns; the return
 * value exists for tests with an injected fake.
 */
export async function choosePlan(
  billing: BillingLike,
  shop: string,
  plan: PaidPlanKey,
  opts: { db?: Db; returnUrl?: string } = {},
): Promise<BillingActionResult> {
  const db = opts.db ?? dbDefault;
  await applySubscriptionState(shop, { plan, status: "pending" }, db);
  try {
    await billing.request({
      plan,
      isTest: billingIsTestMode(),
      ...(opts.returnUrl ? { returnUrl: opts.returnUrl } : {}),
    });
  } catch (error) {
    // The real library throws a redirect Response to Shopify's confirmation
    // page — let it propagate so React Router performs the redirect.
    if (error instanceof Response) throw error;
    const message = error instanceof Error ? error.message : String(error);
    await applySubscriptionState(shop, { status: "declined" }, db);
    return { ok: false, error: `Shopify rejected the plan request: ${message}` };
  }
  return { ok: true, confirmationRequired: true, message: "Continue in Shopify to confirm the plan." };
}

// ------------------------------------------------------------------ downgrade

/** Downgrade to Free by cancelling the active subscription (prorated). */
export async function downgradeToFree(
  billing: BillingLike,
  shop: string,
  opts: { db?: Db; prorate?: boolean } = {},
): Promise<BillingActionResult> {
  const db = opts.db ?? dbDefault;
  const current = await getSubscription(shop, db);
  if (current.status !== "active" || !current.subscriptionId) {
    await applySubscriptionState(shop, { status: "cancelled" }, db);
    return { ok: true, message: "You are on the Free plan." };
  }
  try {
    await billing.cancel({
      subscriptionId: current.subscriptionId,
      isTest: billingIsTestMode(),
      ...(opts.prorate !== undefined ? { prorate: opts.prorate } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Could not cancel the subscription: ${message}` };
  }
  await applySubscriptionState(shop, { status: "cancelled" }, db);
  return {
    ok: true,
    message: "Subscription cancelled. Your remaining credits stay until the end of the month, then the Free allowance applies.",
  };
}

// ------------------------------------------------------------------ read model

export interface BillingView {
  subscription: SubscriptionRow;
  plan: PlanKey;
  message: string | null;
}

/** Loader-facing summary: subscription row + effective plan + a status hint. */
export async function billingView(shop: string, db: Db = dbDefault): Promise<BillingView> {
  const subscription = await getSubscription(shop, db);
  const plan = await effectivePlan(shop, db);
  let message: string | null = null;
  if (subscription.status === "pending") {
    message = "A plan change is waiting for confirmation in Shopify. If you closed the confirmation page, choose the plan again.";
  } else if (subscription.status === "declined") {
    message = "The last plan change was declined in Shopify. You are still on the current plan.";
  } else if (subscription.status === "expired") {
    message = "Your subscription expired. You are on the Free plan — subscribe again any time.";
  }
  return { subscription, plan, message };
}
