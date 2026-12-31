/**
 * Bulk import orchestration: start a bulk query, poll it, process the JSONL
 * result, then progressively enrich with image background analysis.
 *
 * All state transitions are idempotent, so a request that dies mid-processing
 * simply re-does work on the next poll (upserts + re-parse, no cursor needed).
 *
 * Note: bulk queries must be enabled for the app in the Dev Dashboard
 * (Access requests -> Enable bulk queries), per current Shopify docs.
 */
import db from "../../db.server";
import { logger } from "../logger";
import { enrichPendingAnalysis, upsertScoredProduct } from "../catalog";
import { parseBulkJsonl, type RawProduct } from "./parse";
import { CURRENT_BULK_OPERATION, PRODUCTS_BULK_QUERY, RUN_BULK_QUERY, gql, type AdminLike } from "./graphql";
import { trackAudit } from "../analytics.server";

export type ImportStatus =
  | "idle"
  | "running"
  | "processing"
  | "enriching"
  | "completed"
  | "failed";

export interface ImportState {
  status: ImportStatus;
  imported: number;
  objectCount: number;
  pendingAnalysis: number;
  errorCode: string | null;
}

const UPSERT_BATCH = 100;

interface BulkOp {
  id: string;
  status: string;
  objectCount?: number | null;
  url?: string | null;
  errorCode?: string | null;
}

export async function startBulkImport(shop: string, admin: AdminLike): Promise<void> {
  const data = (await gql(admin, RUN_BULK_QUERY, { query: PRODUCTS_BULK_QUERY })) as {
    bulkOperationRunQuery?: { bulkOperation?: BulkOp | null; userErrors?: Array<{ message: string }> };
  };
  const result = data.bulkOperationRunQuery;
  const errors = result?.userErrors ?? [];
  if (errors.length > 0 || !result?.bulkOperation) {
    throw new Error(errors.map((e) => e.message).join("; ") || "bulkOperationRunQuery returned no operation");
  }
  await db.importRun.create({
    data: { shop, status: "running", bulkOpId: result.bulkOperation.id },
  });
  logger.info("bulk import started", { shop, bulkOpId: result.bulkOperation.id });
}

const ACTIVE_OP_STATUSES = new Set(["CREATED", "QUEUED", "RUNNING"]);

/**
 * Drive the import state machine for a shop. Safe to call on every dashboard
 * load (acts as the poller while the dashboard is open).
 */
export async function ensureImport(shop: string, admin: AdminLike): Promise<ImportState> {
  let run = await db.importRun.findFirst({ where: { shop }, orderBy: { startedAt: "desc" } });

  if (run && run.status === "running") {
    const data = (await gql(admin, CURRENT_BULK_OPERATION)) as { currentBulkOperation?: BulkOp | null };
    const current = data.currentBulkOperation ?? null;
    if (current && current.id === run.bulkOpId && ACTIVE_OP_STATUSES.has(current.status)) {
      run = await db.importRun.update({
        where: { id: run.id },
        data: { objectCount: current.objectCount ?? 0 },
      });
    } else if (current && current.status === "COMPLETED" && current.url) {
      run = await db.importRun.update({
        where: { id: run.id },
        data: { status: "processing", url: current.url, objectCount: current.objectCount ?? 0 },
      });
    } else {
      const code = current?.errorCode ?? current?.status ?? "operation_not_found";
      run = await db.importRun.update({
        where: { id: run.id },
        data: { status: "failed", errorCode: code, finishedAt: new Date() },
      });
      logger.warn("bulk import failed", { shop, errorCode: code });
    }
  }

  if (run && run.status === "processing" && run.url) {
    try {
      const imported = await processResult(shop, run.url);
      run = await db.importRun.update({
        where: { id: run.id },
        data: { status: "enriching", imported, finishedAt: new Date() },
      });
      logger.info("bulk import processed", { shop, imported });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      run = await db.importRun.update({
        where: { id: run.id },
        data: { status: "failed", errorCode: message.slice(0, 300), finishedAt: new Date() },
      });
      logger.error("bulk import processing failed", { shop, error: message.slice(0, 300) });
    }
  }

  if (run && run.status === "enriching") {
    const pending = await enrichPendingAnalysis(shop, 20);
    if (pending === 0) {
      run = await db.importRun.update({ where: { id: run.id }, data: { status: "completed" } });
      logger.info("bulk import completed", { shop, imported: run.imported });
    }
  }

  if (!run) {
    const productCount = await db.product.count({ where: { shop } });
    if (productCount === 0) {
      await startBulkImport(shop, admin);
      run = await db.importRun.findFirst({ where: { shop }, orderBy: { startedAt: "desc" } });
    }
  }

  const pendingAnalysis = await db.product.count({
    where: { shop, analyzed: false, imageCount: { gt: 0 } },
  });
  return {
    status: (run?.status ?? "idle") as ImportStatus,
    imported: run?.imported ?? 0,
    objectCount: run?.objectCount ?? 0,
    pendingAnalysis,
    errorCode: run?.errorCode ?? null,
  };
}

/** Download the JSONL result, upsert everything, prune what's gone. */
async function processResult(shop: string, url: string): Promise<number> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`JSONL download failed: HTTP ${response.status}`);
  const text = await response.text();
  const { products, skipped } = parseBulkJsonl(text.split("\n"));
  if (skipped > 0) logger.warn("skipped unknown JSONL lines", { shop, skipped });

  let imported = 0;
  for (let i = 0; i < products.length; i += UPSERT_BATCH) {
    const batch = products.slice(i, i + UPSERT_BATCH);
    for (const raw of batch) {
      const images = raw.images.map((im) => ({ ...im, bgLab: null }));
      await upsertScoredProduct(shop, raw, raw.images.length === 0, images);
      imported++;
    }
  }

  const ids = products.map((p: RawProduct) => p.id);
  if (products.length > 0) {
    await db.variant.deleteMany({ where: { shop, productId: { notIn: ids } } });
    await db.product.deleteMany({ where: { shop, id: { notIn: ids } } });
  }
  await trackAudit(shop, imported);
  return imported;
}
