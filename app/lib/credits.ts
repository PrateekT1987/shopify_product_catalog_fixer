/**
 * Per-shop accepted-image credits for the current monthly period, driven by
 * the shop's billing plan (see lib/billing/plans.ts).
 *
 * Rules:
 *  - The plan's monthly allowance is granted once per (shop, period): the
 *    ledger entry key `grant:<shop>:<period>` is unique, so repeated calls,
 *    retries or concurrent workers can never double-grant.
 *  - Upgrading the plan mid-period tops up the difference exactly once per
 *    (period, plan) via the unique `topup:<shop>:<period>:<plan>` entry.
 *    Downgrades never claw anything back — the next period simply grants the
 *    lower allowance.
 *  - Unused allowance does not roll over: a new period resets the balance to
 *    the plan allowance and records the adjustment.
 *  - A credit is charged ONLY when a generated image is approved and
 *    published. The charge is reserved atomically before the Shopify publish
 *    call (unique entryKey per attempt, guarded decrement) and refunded on
 *    failure — it cannot double-charge. Reject, view, regenerate and rollback
 *    never charge.
 *
 * Every balance change has a unique ledger entry key and one of the reasons:
 * grant | adjustment | topup | approval | refund.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import dbDefault from "../db.server";
import { effectivePlan } from "./billing/state";
import { imagesAllowance, type PlanKey } from "./billing/plans";

type Db = PrismaClient | typeof dbDefault;

export const CREDITS_PER_APPROVAL = 1;
export const FREE_REGENERATIONS_LIMIT = 2;
/** Legacy reasons kept for rows written before the billing slice. */
export const LEDGER_REASONS = ["grant", "adjustment", "topup", "approval", "refund"] as const;

export function currentCreditPeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export interface CreditState {
  balance: number;
  plan: PlanKey;
  allowance: number;
}

/** Create the credit row if absent (defaults: empty balance, no period yet). */
async function ensureCreditRow(shop: string, db: Db): Promise<{ balance: number; period: string; grantedThisPeriod: number }> {
  const row = await db.shopCredit.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });
  return { balance: row.balance, period: row.period, grantedThisPeriod: row.grantedThisPeriod };
}

/** Record a balance change exactly once. Returns false if the key was taken. */
async function recordLedgerOnce(
  db: Db,
  entry: { shop: string; entryKey: string; delta: number; reason: string; resultId?: string | null; balanceAfter: number },
): Promise<boolean> {
  try {
    await db.creditLedger.create({
      data: {
        shop: entry.shop,
        entryKey: entry.entryKey,
        delta: entry.delta,
        reason: entry.reason,
        ...(entry.resultId ? { resultId: entry.resultId } : {}),
        balanceAfter: entry.balanceAfter,
      },
    });
    return true;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
    throw error;
  }
}

/**
 * Make sure the plan's allowance for the current period has been granted and
 * return the balance. Idempotent: a second call in the same period changes
 * nothing (unique ledger keys + conditional updates guard both paths).
 */
export async function ensureCredits(shop: string, db: Db = dbDefault, now = new Date()): Promise<CreditState> {
  const period = currentCreditPeriod(now);
  const plan = await effectivePlan(shop, db);
  const allowance = imagesAllowance(plan);
  const current = await ensureCreditRow(shop, db);

  if (current.period !== period) {
    // New period: reset to the plan allowance (no rollover). The conditional
    // update makes a concurrent second writer a no-op.
    const claimed = await db.shopCredit.updateMany({
      where: { shop, period: { not: period } },
      data: { balance: allowance, period, grantedThisPeriod: allowance },
    });
    if (claimed.count > 0) {
      const delta = allowance - current.balance;
      const row = await db.shopCredit.findUniqueOrThrow({ where: { shop } });
      await recordLedgerOnce(db, {
        shop,
        entryKey: `grant:${shop}:${period}`,
        delta,
        reason: delta >= 0 ? "grant" : "adjustment",
        balanceAfter: row.balance,
      });
    }
    return { balance: allowance, plan, allowance };
  }

  if (current.grantedThisPeriod < allowance) {
    // Plan upgraded mid-period: top up the difference exactly once. The
    // where-clause pins the previously read value so a concurrent top-up
    // cannot double-apply.
    const missing = allowance - current.grantedThisPeriod;
    const claimed = await db.shopCredit.updateMany({
      where: { shop, period, grantedThisPeriod: current.grantedThisPeriod },
      data: { balance: { increment: missing }, grantedThisPeriod: allowance },
    });
    if (claimed.count > 0) {
      const row = await db.shopCredit.findUniqueOrThrow({ where: { shop } });
      await recordLedgerOnce(db, {
        shop,
        entryKey: `topup:${shop}:${period}:${plan}`,
        delta: missing,
        reason: "topup",
        balanceAfter: row.balance,
      });
      return { balance: row.balance, plan, allowance };
    }
    const row = await db.shopCredit.findUniqueOrThrow({ where: { shop } });
    return { balance: row.balance, plan, allowance };
  }

  return { balance: current.balance, plan, allowance };
}

export async function getCreditBalance(shop: string, db: Db = dbDefault): Promise<number> {
  const state = await ensureCredits(shop, db);
  return state.balance;
}

export type ChargeResult =
  | { ok: true; balanceAfter: number }
  | { ok: false; balance: number; reason: "insufficient_credits" };

/**
 * Reserve one credit for an approval attempt. The unique entryKey makes the
 * charge idempotent for the same attempt; insufficient balance changes nothing.
 */
export async function chargeApprovalCredit(
  args: { shop: string; resultId: string; entryKey: string },
  db: Db = dbDefault,
): Promise<ChargeResult> {
  const { shop, resultId, entryKey } = args;
  await ensureCredits(shop, db);
  try {
    return await chargeAttempt(shop, resultId, entryKey, db);
  } catch (error) {
    // A concurrent transaction with the same entryKey won the unique
    // constraint: its charge stands and ours rolled back, so the result is a
    // successful idempotent no-op. Never a double charge.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const row = await db.shopCredit.findUnique({ where: { shop } });
      return { ok: true as const, balanceAfter: row?.balance ?? 0 };
    }
    throw error;
  }
}

function chargeAttempt(shop: string, resultId: string, entryKey: string, db: Db): Promise<ChargeResult> {
  return db.$transaction(async (tx) => {
    const existing = await tx.creditLedger.findUnique({ where: { entryKey } });
    if (existing) {
      const row = await tx.shopCredit.findUnique({ where: { shop } });
      return { ok: true as const, balanceAfter: row?.balance ?? 0 };
    }
    const updated = await tx.shopCredit.updateMany({
      where: { shop, balance: { gte: CREDITS_PER_APPROVAL } },
      data: { balance: { decrement: CREDITS_PER_APPROVAL } },
    });
    if (updated.count === 0) {
      const row = await tx.shopCredit.findUnique({ where: { shop } });
      return { ok: false as const, balance: row?.balance ?? 0, reason: "insufficient_credits" as const };
    }
    const row = await tx.shopCredit.findUnique({ where: { shop } });
    const balanceAfter = row?.balance ?? 0;
    await tx.creditLedger.create({
      data: {
        shop,
        entryKey,
        delta: -CREDITS_PER_APPROVAL,
        reason: "approval",
        resultId,
        balanceAfter,
      },
    });
    return { ok: true as const, balanceAfter };
  });
}

/** Reverse a reserved charge when publishing failed. Idempotent per refund key. */
export async function refundApprovalCredit(
  args: { shop: string; resultId: string; chargeEntryKey: string; refundEntryKey: string },
  db: Db = dbDefault,
): Promise<CreditState> {
  const { shop, resultId, chargeEntryKey, refundEntryKey } = args;
  try {
    await db.$transaction(async (tx) => {
      const charge = await tx.creditLedger.findUnique({ where: { entryKey: chargeEntryKey } });
      if (!charge) return;
      const already = await tx.creditLedger.findUnique({ where: { entryKey: refundEntryKey } });
      if (already) return;
      const updated = await tx.shopCredit.update({
        where: { shop },
        data: { balance: { increment: -charge.delta } },
      });
      await tx.creditLedger.create({
        data: {
          shop,
          entryKey: refundEntryKey,
          delta: -charge.delta,
          reason: "refund",
          resultId,
          balanceAfter: updated.balance,
        },
      });
    });
  } catch (error) {
    // Concurrent refund with the same key: the other transaction stands.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  const row = await db.shopCredit.findUnique({ where: { shop } });
  const plan = await effectivePlan(shop, db);
  return { balance: row?.balance ?? 0, plan, allowance: imagesAllowance(plan) };
}
