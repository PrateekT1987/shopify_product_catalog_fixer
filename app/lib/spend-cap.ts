/**
 * Daily AI spend caps — a per-shop cap and a global cap (all shops), in USD.
 *
 * The cost ledger (`CostLedger`) is the source of truth for what has already
 * been spent today (UTC day). Before any paid AI call (photo background
 * generation, listing text generation) the caller checks
 * `assertWithinAISpendCap` with the call's estimated cost; if the estimate
 * would exceed either cap the call is deferred (queued jobs re-enqueue after
 * the UTC day rolls over) rather than failed, so the work resumes for free
 * the next day. Checks are best-effort around concurrent workers: the cap is
 * enforced before the call using recorded spend plus the estimate.
 *
 * Caps are disabled when set to 0 or less.
 */
import type { PrismaClient } from "@prisma/client";

export const DEFAULT_PER_SHOP_DAILY_CAP_USD = 10;
export const DEFAULT_GLOBAL_DAILY_CAP_USD = 100;

export function perShopDailyCapUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseFloat(env.AI_DAILY_SPEND_CAP_PER_SHOP_USD ?? "");
  return Number.isFinite(raw) ? raw : DEFAULT_PER_SHOP_DAILY_CAP_USD;
}

export function globalDailyCapUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseFloat(env.AI_DAILY_SPEND_CAP_GLOBAL_USD ?? "");
  return Number.isFinite(raw) ? raw : DEFAULT_GLOBAL_DAILY_CAP_USD;
}

/** Start of the current UTC day (midnight). */
export function utcDayStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Milliseconds until the next UTC day starts. */
export function msUntilNextUtcDay(now = new Date()): number {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return Math.max(1000, next.getTime() - now.getTime());
}

export interface CapDecision {
  ok: boolean;
  scope?: "shop" | "global";
  spentUsd?: number;
  capUsd?: number;
  /** Ready-to-retry delay when the cap blocks the call. */
  retryAfterMs?: number;
}

/** Pure decision math, unit-tested. */
export function decideSpendCap(args: {
  spentShopUsd: number;
  spentGlobalUsd: number;
  estimatedCostUsd: number;
  capShopUsd: number;
  capGlobalUsd: number;
  retryAfterMs: number;
}): CapDecision {
  const { spentShopUsd, spentGlobalUsd, estimatedCostUsd, capShopUsd, capGlobalUsd, retryAfterMs } = args;
  if (capShopUsd > 0 && spentShopUsd + estimatedCostUsd > capShopUsd) {
    return { ok: false, scope: "shop", spentUsd: spentShopUsd, capUsd: capShopUsd, retryAfterMs };
  }
  if (capGlobalUsd > 0 && spentGlobalUsd + estimatedCostUsd > capGlobalUsd) {
    return { ok: false, scope: "global", spentUsd: spentGlobalUsd, capUsd: capGlobalUsd, retryAfterMs };
  }
  return { ok: true };
}

type Db = PrismaClient;

/** Sum of recorded AI costs since `since`, optionally for one shop. */
export async function recordedSpendUsd(db: Db, since: Date, shop?: string): Promise<number> {
  const rows = await db.costLedger.aggregate({
    _sum: { costUsd: true },
    where: { createdAt: { gte: since }, ...(shop ? { shop } : {}) },
  });
  return rows._sum.costUsd ?? 0;
}

/**
 * Check a prospective paid AI call against today's per-shop and global caps.
 * Uses `estimatedCostUsd` as the call's cost (the declared per-call env cost
 * for the provider). Zero-cost calls (mock/dev providers) always pass.
 */
export async function assertWithinAISpendCap(
  db: Db,
  shop: string,
  estimatedCostUsd: number,
  now = new Date(),
): Promise<CapDecision> {
  if (estimatedCostUsd <= 0) return { ok: true };
  const capShopUsd = perShopDailyCapUsd();
  const capGlobalUsd = globalDailyCapUsd();
  if (capShopUsd <= 0 && capGlobalUsd <= 0) return { ok: true };
  const since = utcDayStart(now);
  const retryAfterMs = msUntilNextUtcDay(now);
  let spentShopUsd = 0;
  if (capShopUsd > 0) spentShopUsd = await recordedSpendUsd(db, since, shop);
  const spentGlobalUsd = capGlobalUsd > 0 ? await recordedSpendUsd(db, since) : 0;
  return decideSpendCap({
    spentShopUsd,
    spentGlobalUsd,
    estimatedCostUsd,
    capShopUsd,
    capGlobalUsd,
    retryAfterMs,
  });
}

/** Plain-language message for a blocked call (used in job logs/errors). */
export function spendCapMessage(decision: CapDecision): string {
  if (decision.ok) return "";
  const scope = decision.scope === "global" ? "the app-wide" : "this shop's";
  return `Daily AI spend cap reached for ${scope} budget: $${(decision.spentUsd ?? 0).toFixed(2)} of $${(decision.capUsd ?? 0).toFixed(2)} already spent today (UTC). The job resumes after the daily window rolls over.`;
}
