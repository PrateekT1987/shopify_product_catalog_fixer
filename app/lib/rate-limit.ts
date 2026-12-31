/**
 * Per-shop rate limiting for expensive pipeline stages (background generation
 * in particular). Token bucket in Postgres: one row per shop, updated under
 * SELECT ... FOR UPDATE so concurrent workers cannot overspend.
 *
 * The bucket math is pure and unit-tested; the transaction glue is thin.
 */
import db from "../db.server";

export const RATE_WINDOW_MS = 60_000;
export const DEFAULT_PER_MINUTE = 10;

export function perMinuteLimit(): number {
  const raw = Number.parseInt(process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PER_MINUTE;
}

export interface BucketDecision {
  allowed: boolean;
  retryAfterMs: number; // when allowed=false, how long to wait
  consumed: number; // tokens consumed (0 or 1)
  newCount: number;
  newWindowStart: number; // epoch ms
}

/** Pure bucket math. */
export function decideBucket(
  state: { windowStart: number; count: number },
  now: number,
  limit: number,
  windowMs = RATE_WINDOW_MS,
): BucketDecision {
  const inWindow = now - state.windowStart < windowMs;
  if (!inWindow) {
    return { allowed: true, retryAfterMs: 0, consumed: 1, newCount: 1, newWindowStart: now };
  }
  if (state.count < limit) {
    return { allowed: true, retryAfterMs: 0, consumed: 1, newCount: state.count + 1, newWindowStart: state.windowStart };
  }
  const retryAfterMs = state.windowStart + windowMs - now;
  return { allowed: false, retryAfterMs, consumed: 0, newCount: state.count, newWindowStart: state.windowStart };
}

/**
 * Try to consume one token for this shop. Returns retryAfterMs when the shop
 * is over its limit; callers must defer the job, not count it as a retry.
 */
export async function consumeShopToken(shop: string): Promise<{ allowed: true } | { allowed: false; retryAfterMs: number }> {
  const limit = perMinuteLimit();
  const now = Date.now();
  return db.$transaction(async (tx) => {
    // Ensure the row exists without racing on concurrent first use.
    await tx.$executeRaw`INSERT INTO "ShopRateState" ("shop", "windowStart", "count") VALUES (${shop}, ${new Date(0)}, 0) ON CONFLICT ("shop") DO NOTHING`;
    const rows = await tx.$queryRaw<Array<{ windowStart: Date; count: number }>>`
      SELECT "windowStart", "count" FROM "ShopRateState" WHERE "shop" = ${shop} FOR UPDATE
    `;
    const state = { windowStart: new Date(rows[0].windowStart).getTime(), count: rows[0].count };
    const decision = decideBucket(state, now, limit);
    await tx.$executeRaw`
      UPDATE "ShopRateState" SET "windowStart" = ${new Date(decision.newWindowStart)}, "count" = ${decision.newCount}
      WHERE "shop" = ${shop}
    `;
    if (!decision.allowed) return { allowed: false as const, retryAfterMs: decision.retryAfterMs };
    return { allowed: true as const };
  });
}
