/**
 * pg-boss wiring for the text-fix queues.
 *
 *  - `text_generate`: one job per product fix (AI suggestions). Retry limit 2;
 *    rate-limit deferrals complete the job and enqueue a delayed one so they
 *    never burn a retry. Permanent failures (bad provider output, deleted
 *    product) fail the fix immediately, refund quota and are reported on the
 *    batch page.
 *  - `text_publish`: one job per product fix (approved fields only).
 *
 * Singleton keys make duplicate enqueues idempotent per fix.
 */
import type { Job, PgBoss } from "pg-boss";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { getBoss as getPhotoBoss } from "../photo/queue";
import {
  PermanentTextError,
  runTextGenerate,
  runTextPublish,
  markTextFixFailed,
  type TextFixDeps,
} from "./service";
import { SuggestionFormatError } from "../ai/listing-provider";

export const MAX_TEXT_RETRIES = 2; // 3 attempts total, same as the photo pipeline

export const TEXT_GENERATE_QUEUE = "text_generate";
export const TEXT_PUBLISH_QUEUE = "text_publish";

export interface TextJobData {
  shop: string;
  fixId: string;
}

export function textSingletonKey(queue: string, fixId: string): string {
  return `${queue}:${fixId}`;
}

let textQueuesReady = false;

/** Shared boss instance (created by the photo queue module) + text queues. */
export async function getTextBoss(): Promise<PgBoss> {
  const boss = await getPhotoBoss();
  if (!textQueuesReady) {
    await createTextQueues(boss);
    textQueuesReady = true;
  }
  return boss;
}

export async function createTextQueues(boss: PgBoss): Promise<void> {
  for (const name of [TEXT_GENERATE_QUEUE, TEXT_PUBLISH_QUEUE]) {
    await boss.createQueue(name, {
      policy: "stately",
      retryLimit: MAX_TEXT_RETRIES,
      retryDelay: 2,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionSeconds: 60 * 60 * 24 * 14,
      deleteAfterSeconds: 60 * 60 * 24 * 7,
    });
  }
}

export async function enqueueTextJob(
  boss: PgBoss,
  queue: "generate" | "publish",
  data: TextJobData,
  opts: { startAfterSeconds?: number } = {},
): Promise<string | null> {
  const name = queue === "generate" ? TEXT_GENERATE_QUEUE : TEXT_PUBLISH_QUEUE;
  return boss.send(name, data, {
    singletonKey: textSingletonKey(name, data.fixId),
    ...(opts.startAfterSeconds ? { startAfter: Math.max(1, Math.ceil(opts.startAfterSeconds)) } : {}),
  });
}

export async function processTextGenerateJob(boss: PgBoss, job: Job<TextJobData>, deps: TextFixDeps): Promise<void> {
  const data = job.data;
  if (!data?.shop || !data.fixId) return;
  try {
    const outcome = await runTextGenerate(deps, data, { attempt: job.retryCount });
    if (outcome.kind === "deferred") {
      const seconds = Math.max(1, Math.ceil((outcome.retryAfterMs ?? 1000) / 1000));
      logger.info("text generate deferred by per-shop rate limit", { shop: data.shop, fixId: data.fixId, retryAfterMs: outcome.retryAfterMs });
      await enqueueTextJob(boss, "generate", data, { startAfterSeconds: seconds });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PermanentTextError || error instanceof SuggestionFormatError) {
      await markTextFixFailed(deps.db ?? dbDefault, data.shop, data.fixId, "generate", message);
      return;
    }
    if (job.retryCount >= MAX_TEXT_RETRIES) {
      await markTextFixFailed(deps.db ?? dbDefault, data.shop, data.fixId, "generate", message);
      return;
    }
    logger.warn("text generate failed, will retry", { shop: data.shop, fixId: data.fixId, attempt: job.retryCount + 1, error: message });
    throw error;
  }
}

export async function processTextPublishJob(boss: PgBoss, job: Job<TextJobData>, deps: TextFixDeps): Promise<void> {
  const data = job.data;
  if (!data?.shop || !data.fixId) return;
  try {
    await runTextPublish(deps, data, { attempt: job.retryCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (job.retryCount >= MAX_TEXT_RETRIES) {
      await markTextFixFailed(deps.db ?? dbDefault, data.shop, data.fixId, "publish", message);
      return;
    }
    logger.warn("text publish failed, will retry", { shop: data.shop, fixId: data.fixId, attempt: job.retryCount + 1, error: message });
    throw error;
  }
}

export async function startTextWorkers(boss: PgBoss, deps?: TextFixDeps): Promise<void> {
  // `admin` is resolved per shop at runtime via unauthenticated.admin, except
  // in tests/e2e where deps inject a fake.
  await boss.work<TextJobData>(TEXT_GENERATE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    await processTextGenerateJob(boss, job, await resolveDeps(deps, job.data.shop));
  });
  await boss.work<TextJobData>(TEXT_PUBLISH_QUEUE, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    await processTextPublishJob(boss, job, await resolveDeps(deps, job.data.shop));
  });
}

/** Build runtime deps: a real admin client for the job's shop unless injected. */
async function resolveDeps(deps: TextFixDeps | undefined, shop: string): Promise<TextFixDeps> {
  if (deps?.admin) return deps;
  const { unauthenticated } = await import("../../shopify.server");
  const { admin } = await unauthenticated.admin(shop);
  return { ...(deps ?? {}), admin };
}
