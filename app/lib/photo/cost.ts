/**
 * Idempotent cost ledger. One entry per (pipeline result, stage, attempt), so
 * retries and duplicate deliveries can never double-count a job's cost.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

type Db = PrismaClient;

export interface CostEntry {
  shop: string;
  resultId: string;
  stage: string;
  attempt: number;
  provider: string;
  costUsd: number;
  jobId?: string | null;
  meta?: Record<string, unknown>;
}

export function costEntryKey(resultId: string, stage: string, attempt: number): string {
  return `${resultId}:${stage}:${attempt}`;
}

export async function recordCost(db: Db, entry: CostEntry): Promise<boolean> {
  const entryKey = costEntryKey(entry.resultId, entry.stage, entry.attempt);
  try {
    await db.costLedger.create({
      data: {
        shop: entry.shop,
        entryKey,
        stage: entry.stage,
        provider: entry.provider,
        costUsd: entry.costUsd,
        resultId: entry.resultId,
        jobId: entry.jobId ?? null,
        meta: (entry.meta ?? {}) as Prisma.InputJsonObject,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return false; // already recorded for this result/stage/attempt
    }
    throw error;
  }
  if (entry.costUsd > 0) {
    await db.imageResult.update({
      where: { id: entry.resultId },
      data: { costUsd: { increment: entry.costUsd } },
    });
    // Track cost per shop (privacy-safe: only amount + period, no PII).
    try {
      const { trackCost } = await import("../analytics.server");
      const now = new Date();
      const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      await trackCost(entry.shop, entry.costUsd, period, db);
    } catch {
      // Analytics must never break the cost ledger flow.
    }
  }
  return true;
}

export interface CostSummary {
  totalUsd: number;
  byStage: Array<{ stage: string; costUsd: number; entries: number }>;
}

export async function costSummary(db: Db, shop: string): Promise<CostSummary> {
  const rows = await db.costLedger.groupBy({
    by: ["stage"],
    where: { shop },
    _sum: { costUsd: true },
    _count: { _all: true },
  });
  const byStage = rows.map((r) => ({
    stage: r.stage,
    costUsd: r._sum.costUsd ?? 0,
    entries: r._count._all,
  }));
  return {
    totalUsd: byStage.reduce((s, r) => s + r.costUsd, 0),
    byStage,
  };
}
