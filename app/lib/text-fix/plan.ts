/**
 * Per-plan monthly cap on product text fixes.
 *
 *  - The plan comes from the shop's Shopify subscription (Billing API; see
 *    lib/billing). With no active subscription the shop is on the Free plan.
 *    SHOP_PLAN env only provides a dev/e2e fallback default.
 *  - Submitting a batch reserves quota for every product atomically; the batch
 *    is created only when the whole selection fits.
 *  - Quota is refunded when a fix fails permanently at the generation stage
 *    (the merchant got nothing for it). Publish failures keep the quota — the
 *    merchant can retry the publish for free.
 *  - Usage is counted per calendar month (UTC), idempotently per fix via
 *    `quotaRefundedAt` on the fix row.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import dbDefault from "../../db.server";
import { textFixAllowance, type PlanKey } from "../billing/plans";
import { effectivePlan } from "../billing/state";
import { currentCreditPeriod } from "../credits";
import { SHOP_PLANS, type ShopPlanKey } from "./constants";

type Db = PrismaClient | typeof dbDefault;

export function currentPeriod(now = new Date()): string {
  return currentCreditPeriod(now);
}

export function planFromEnv(env: NodeJS.ProcessEnv = process.env): ShopPlanKey {
  const raw = (env.SHOP_PLAN ?? "free").trim().toLowerCase();
  return (SHOP_PLANS as readonly string[]).includes(raw) ? (raw as ShopPlanKey) : "free";
}

export function planCap(plan: ShopPlanKey): number {
  return textFixAllowance(plan);
}

/** The shop's billing plan (subscription-backed); env fallback for dev only. */
export async function getShopPlan(shop: string, db: Db = dbDefault): Promise<ShopPlanKey> {
  const plan = await effectivePlan(shop, db);
  if (plan !== "free") return plan;
  // Free is the billing default; SHOP_PLAN env can still raise the dev/e2e
  // default so flows are testable without a subscription.
  return planFromEnv();
}

/**
 * Test/e2e seeding: pretend the shop has an active subscription for `plan`.
 * The real app never calls this — plans change only through Shopify billing.
 */
export async function setShopPlan(shop: string, plan: ShopPlanKey, db: Db = dbDefault): Promise<ShopPlanKey> {
  await db.appSubscription.upsert({
    where: { shop },
    create: { shop, plan, status: "active" },
    update: { plan, status: "active" },
  });
  return plan;
}

/** Backport type alias for callers that reason in billing plan keys. */
export type { PlanKey };

export interface PlanUsage {
  plan: ShopPlanKey;
  cap: number;
  period: string;
  used: number;
  remaining: number;
}

export async function planUsage(shop: string, db: Db = dbDefault, now = new Date()): Promise<PlanUsage> {
  const period = currentPeriod(now);
  const plan = await getShopPlan(shop, db);
  const cap = planCap(plan);
  const row = await db.textFixUsage.findUnique({ where: { shop_period: { shop, period } } });
  const used = row?.used ?? 0;
  return { plan, cap, period, used, remaining: Math.max(0, cap - used) };
}

/**
 * Reserve `count` fixes against this month's cap. Atomic across workers:
 * the usage row is bumped only when the whole amount fits.
 */
export async function reserveQuota(shop: string, count: number, db: Db = dbDefault): Promise<{ ok: true; usage: PlanUsage } | { ok: false; usage: PlanUsage }> {
  const plan = await getShopPlan(shop, db);
  const cap = planCap(plan);
  const period = currentPeriod();
  const usage = await db.$transaction(async (tx) => {
    await tx.textFixUsage.upsert({
      where: { shop_period: { shop, period } },
      create: { shop, period, used: 0 },
      update: {},
    });
    const updated = await tx.textFixUsage.updateMany({
      where: { shop, period, used: { lte: Math.max(0, cap - count) } },
      data: { used: { increment: count } },
    });
    const row = await tx.textFixUsage.findUniqueOrThrow({ where: { shop_period: { shop, period } } });
    return {
      used: row.used,
      remaining: Math.max(0, cap - row.used),
      reserved: updated.count > 0,
    };
  });
  const out: PlanUsage = { plan, cap, period, used: usage.used, remaining: usage.remaining };
  if (!usage.reserved) return { ok: false, usage: out };
  return { ok: true, usage: out };
}

/** Refund quota for a fix that never produced suggestions. Idempotent per fix. */
export async function refundQuota(
  db: Db,
  shop: string,
  fixId: string,
  quotaRefundedAt: Date | null,
): Promise<void> {
  if (quotaRefundedAt) return;
  const period = currentPeriod();
  await db.textFixUsage.updateMany({
    where: { shop, period, used: { gt: 0 } },
    data: { used: { decrement: 1 } },
  });
  await db.textFix.updateMany({
    where: { id: fixId, shop, quotaRefundedAt: null },
    data: { quotaRefundedAt: new Date() },
  });
}

/** Usage rows are plain data; keep Prisma import referenced for typing. */
export type { Prisma };
