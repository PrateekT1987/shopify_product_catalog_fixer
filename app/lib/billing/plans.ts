/**
 * Billing plans (client-safe; no server imports).
 *
 * Plans are implemented with the Shopify Billing API via the template
 * library's `billing` context (`shopify.server.ts` holds the prices), so the
 * merchant accepts/declines on Shopify's own confirmation page and
 * upgrades/downgrades follow Shopify's subscription lifecycle. Each plan sets
 * a monthly allowance of accepted images (approved and published photo
 * results) and of product text fixes.
 */

export const ALL_PLANS = ["free", "starter", "growth", "pro"] as const;
export type PlanKey = (typeof ALL_PLANS)[number];

/** Only paid plans exist as Shopify subscriptions; free is the default. */
export const PAID_PLANS = ["starter", "growth", "pro"] as const;
export type PaidPlanKey = (typeof PAID_PLANS)[number];

export interface PlanDefinition {
  key: PlanKey;
  name: string;
  priceUsd: number;
  /** Accepted images (approved + published photo results) per month. */
  imagesPerMonth: number;
  /** Products submitted for text fixes per month. */
  textFixesPerMonth: number;
  description: string;
}

export const PLANS: Record<PlanKey, PlanDefinition> = {
  free: {
    key: "free",
    name: "Free",
    priceUsd: 0,
    imagesPerMonth: 10,
    textFixesPerMonth: 10,
    description: "Try the app: 10 accepted images and 10 text fixes per month.",
  },
  starter: {
    key: "starter",
    name: "Starter",
    priceUsd: 19,
    imagesPerMonth: 150,
    textFixesPerMonth: 50,
    description: "For small catalogs: 150 accepted images and 50 text fixes per month.",
  },
  growth: {
    key: "growth",
    name: "Growth",
    priceUsd: 49,
    imagesPerMonth: 400,
    textFixesPerMonth: 250,
    description: "For growing stores: 400 accepted images and 250 text fixes per month.",
  },
  pro: {
    key: "pro",
    name: "Pro",
    priceUsd: 129,
    imagesPerMonth: 1200,
    textFixesPerMonth: 1000,
    description: "For large catalogs: 1200 accepted images and 1000 text fixes per month.",
  },
};

export function isPlanKey(value: unknown): value is PlanKey {
  return typeof value === "string" && (ALL_PLANS as readonly string[]).includes(value);
}

export function isPaidPlanKey(value: unknown): value is PaidPlanKey {
  return typeof value === "string" && (PAID_PLANS as readonly string[]).includes(value);
}

export function imagesAllowance(plan: PlanKey): number {
  return PLANS[plan].imagesPerMonth;
}

export function textFixAllowance(plan: PlanKey): number {
  return PLANS[plan].textFixesPerMonth;
}

export function planPriceLabel(plan: PlanKey): string {
  return PLANS[plan].priceUsd === 0 ? "Free" : `$${PLANS[plan].priceUsd}/month`;
}
