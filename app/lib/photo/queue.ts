/**
 * pg-boss queue wiring for the photo pipeline.
 *
 *  - One queue per stage: photo_ingest, photo_segment, photo_background,
 *    photo_composite, photo_verify, photo_store.
 *  - Queues use the "stately" policy so singleton keys allow at most one
 *    queued and one active job per (stage, result): enqueueing is idempotent.
 *  - Retry limit is 2 (three attempts total). Rate-limit deferrals complete the
 *    current job and enqueue a delayed one, so they never burn a retry.
 *  - Resume: rows stuck before "store" can be re-enqueued by cursor; every
 *    stage skips completed work via the DB cursor + content-addressed cache.
 */
import { PgBoss, type Job } from "pg-boss";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { sha256 } from "../cache";
import { envAllowlist } from "../outbound-allowlist";
import {
  PermanentError,
  STAGES,
  markStageFailed,
  nextStageAfter,
  runIngest,
  runStage,
  stageIndex,
  type IngestJobData,
  type PipelineDeps,
  type PipelineJobData,
  type Stage,
} from "./stages";

export const MAX_RETRIES = 2; // per job; 3 attempts total
export const QUEUE_NAMES: Record<Stage, string> = {
  ingest: "photo_ingest",
  segment: "photo_segment",
  background: "photo_background",
  composite: "photo_composite",
  verify: "photo_verify",
  store: "photo_store",
};

export interface EnqueueOptions {
  startAfterSeconds?: number;
}

export function ingestSingletonKey(styleId: string, sourceUrl: string): string {
  return `ingest:${styleId}:${sha256(sourceUrl).slice(0, 16)}`;
}

export function stageSingletonKey(stage: Stage, resultId: string): string {
  return `${stage}:${resultId}`;
}

export function enqueueIngest(boss: PgBoss, data: IngestJobData): Promise<string | null> {
  return boss.send(QUEUE_NAMES.ingest, data, { singletonKey: ingestSingletonKey(data.styleId, data.sourceUrl) });
}

export function enqueueStage(
  boss: PgBoss,
  stage: Stage,
  data: PipelineJobData,
  opts: EnqueueOptions = {},
): Promise<string | null> {
  return boss.send(QUEUE_NAMES[stage], data, {
    singletonKey: stageSingletonKey(stage, data.resultId),
    ...(opts.startAfterSeconds ? { startAfter: Math.max(1, Math.ceil(opts.startAfterSeconds)) } : {}),
  });
}

export async function createQueues(boss: PgBoss): Promise<void> {
  for (const stage of STAGES) {
    await boss.createQueue(QUEUE_NAMES[stage], {
      policy: "stately",
      retryLimit: MAX_RETRIES,
      retryDelay: 2,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionSeconds: 60 * 60 * 24 * 14,
      deleteAfterSeconds: 60 * 60 * 24 * 7,
    });
  }
}

// ------------------------------------------------------------------ handlers

export async function processStageJob(
  boss: PgBoss,
  stage: Exclude<Stage, "ingest">,
  job: Job<PipelineJobData>,
  deps: PipelineDeps = {},
): Promise<void> {
  const data = job.data;
  if (!data || !data.shop || !data.resultId) {
    logger.error("invalid photo job payload", { queue: stage, jobId: job.id });
    return;
  }
  const ctx = { jobId: job.id, attempt: job.retryCount };
  try {
    const outcome = await runStage(stage, deps, data, ctx);
    if (outcome.kind === "next") {
      await enqueueStage(boss, outcome.next, data);
    } else if (outcome.kind === "deferred") {
      const seconds = Math.max(1, Math.ceil(outcome.retryAfterMs / 1000));
      logger.info("photo stage deferred by per-shop rate limit", {
        shop: data.shop,
        resultId: data.resultId,
        stage,
        retryAfterMs: outcome.retryAfterMs,
      });
      await enqueueStage(boss, stage, data, { startAfterSeconds: seconds });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PermanentError) {
      logger.warn("photo stage permanent failure", { shop: data.shop, resultId: data.resultId, stage, error: message });
      await markStageFailed(deps, stage, data, error, job.retryCount);
      return;
    }
    if (job.retryCount >= MAX_RETRIES) {
      logger.error("photo stage failed after max retries", {
        shop: data.shop,
        resultId: data.resultId,
        stage,
        attempt: job.retryCount + 1,
        error: message,
      });
      await markStageFailed(deps, stage, data, error, job.retryCount);
      return;
    }
    logger.warn("photo stage failed, will retry", {
      shop: data.shop,
      resultId: data.resultId,
      stage,
      attempt: job.retryCount + 1,
      error: message,
    });
    throw error; // pg-boss retries with backoff
  }
}

export async function processIngestJob(
  boss: PgBoss,
  job: Job<IngestJobData>,
  deps: PipelineDeps = {},
): Promise<void> {
  const data = job.data;
  if (!data || !data.shop || !data.styleId || !data.sourceUrl) {
    logger.error("invalid ingest job payload", { jobId: job.id });
    return;
  }
  const ctx = { jobId: job.id, attempt: job.retryCount };
  try {
    const outcome = await runIngest(deps, data, ctx);
    if (outcome.next) {
      await enqueueStage(boss, outcome.next, { shop: data.shop, resultId: outcome.resultId });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PermanentError) {
      logger.warn("photo ingest permanent failure", { shop: data.shop, styleId: data.styleId, error: message });
      return;
    }
    if (job.retryCount >= MAX_RETRIES) {
      logger.error("photo ingest failed after max retries", {
        shop: data.shop,
        styleId: data.styleId,
        attempt: job.retryCount + 1,
        error: message,
      });
      return;
    }
    logger.warn("photo ingest failed, will retry", {
      shop: data.shop,
      styleId: data.styleId,
      attempt: job.retryCount + 1,
      error: message,
    });
    throw error;
  }
}

// ------------------------------------------------------------------ workers

export async function startWorkers(boss: PgBoss, deps: PipelineDeps = {}): Promise<void> {
  if (!deps.outboundCheck) deps.outboundCheck = envAllowlist();
  await boss.work<IngestJobData>(QUEUE_NAMES.ingest, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    await processIngestJob(boss, job, deps);
  });
  for (const stage of STAGES) {
    if (stage === "ingest") continue;
    const s = stage as Exclude<Stage, "ingest">;
    await boss.work<PipelineJobData>(QUEUE_NAMES[s], { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
      await processStageJob(boss, s, job, deps);
    });
  }
}

// ------------------------------------------------------------------ resume

export interface ResumeOptions {
  shop?: string;
  styleId?: string;
  includeFailed?: boolean;
  db?: typeof dbDefault;
}

/**
 * Re-enqueue anything stuck before "store". Safe to call repeatedly thanks to
 * singleton keys; already-finished stages are skipped by cursor/cache.
 */
export async function resumeIncomplete(boss: PgBoss, opts: ResumeOptions = {}): Promise<{ requeued: number }> {
  const db = opts.db ?? dbDefault;
  const where: Record<string, unknown> = {
    status: opts.includeFailed ? { in: ["queued", "running", "failed"] } : { in: ["queued", "running"] },
  };
  if (opts.shop) where.shop = opts.shop;
  if (opts.styleId) where.brandStyleId = opts.styleId;
  const rows = await db.imageResult.findMany({ where, select: { id: true, shop: true, stage: true, brandStyleId: true, sourceUrl: true, productId: true, productTitle: true } });
  let requeued = 0;
  for (const row of rows) {
    if (row.stage === "store") continue;
    if (row.stage === "none") {
      if (!row.sourceUrl) continue;
      const jobId = await enqueueIngest(boss, {
        shop: row.shop,
        styleId: row.brandStyleId,
        sourceUrl: row.sourceUrl,
        ...(row.productId ? { productId: row.productId } : {}),
        ...(row.productTitle ? { productTitle: row.productTitle } : {}),
      });
      if (jobId) requeued++;
      continue;
    }
    if (stageIndex(row.stage) < 0) continue;
    const next = nextStageAfter(row.stage);
    if (!next) continue;
    const jobId = await enqueueStage(boss, next, { shop: row.shop, resultId: row.id });
    if (jobId) requeued++;
  }
  return { requeued };
}

// ------------------------------------------------------------------ boss lifecycle

let bossPromise: Promise<PgBoss> | null = null;

export function getBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) return Promise.reject(new Error("DATABASE_URL is required for the job queue"));
    const boss = new PgBoss({
      connectionString,
      schema: process.env.PGBOSS_SCHEMA || "pgboss",
      max: Number.parseInt(process.env.PGBOSS_POOL_MAX ?? "4", 10) || 4,
    });
    boss.on("error", (error) => logger.error("pg-boss error", { error: error instanceof Error ? error.message : String(error) }));
    bossPromise = boss.start().then(async (started) => {
      await createQueues(started);
      return started;
    });
  }
  return bossPromise;
}

export async function stopBoss(): Promise<void> {
  if (!bossPromise) return;
  const boss = await bossPromise;
  bossPromise = null;
  await boss.stop({ graceful: true });
}

export async function enqueueForStyleResult(
  boss: PgBoss,
  row: { id: string; shop: string; stage: string },
): Promise<string | null> {
  if (row.stage === "store") return null;
  const next = nextStageAfter(row.stage);
  if (!next) return null;
  return enqueueStage(boss, next, { shop: row.shop, resultId: row.id });
}
