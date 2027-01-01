/**
 * Photo pipeline worker. Run with: npm run worker
 *
 * Registers pg-boss workers for ingest, segment, background, composite, verify
 * and store, then resumes any unfinished runs (crash recovery). Stop with
 * SIGINT/SIGTERM for a graceful shutdown.
 */
import "./env";
import { logger } from "../app/lib/logger";
import { getBoss, resumeIncomplete, startWorkers, stopBoss } from "../app/lib/photo/queue";
import { createTextQueues, startTextWorkers } from "../app/lib/text-fix/queue";
import {
  BILLING_RECONCILE_QUEUE,
  handleBillingReconcileJob,
  registerBillingReconcileSchedule,
} from "../app/lib/billing/reconcile";

async function main() {
  const boss = await getBoss();
  await startWorkers(boss);
  await createTextQueues(boss);
  await startTextWorkers(boss);
  // Periodic billing reconciliation: webhooks are deduplicated, but the
  // scheduled job + settings-page billing.check are the source-of-truth paths.
  await registerBillingReconcileSchedule(boss);
  await boss.work(BILLING_RECONCILE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => {
    await handleBillingReconcileJob();
  });
  let requeued = 0;
  if (process.env.PIPELINE_RESUME_ON_START !== "false") {
    const resumed = await resumeIncomplete(boss);
    requeued = resumed.requeued;
  }
  logger.info("worker ready", {
    queues: [
      "ingest", "segment", "background", "composite", "verify", "store",
      "text_generate", "text_publish", "billing_reconcile",
    ],
    resumed: requeued,
    segmentModel: process.env.SEGMENT_MODEL || "u2net",
    imageProvider: process.env.IMAGE_PROVIDER || "mock",
    textAiProvider: process.env.AI_PROVIDER || "mock",
    ocrEnabled: process.env.OCR_ENABLED === "true",
    rateLimitPerMinute: process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE || "10",
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("photo worker stopping", { signal });
    try {
      await stopBoss();
    } catch (error) {
      logger.error("error stopping worker", { error: error instanceof Error ? error.message : String(error) });
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  logger.error("photo worker failed to start", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
