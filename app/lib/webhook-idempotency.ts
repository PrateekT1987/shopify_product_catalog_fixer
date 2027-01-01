/**
 * Explicit webhook idempotency keyed by Shopify's `X-Shopify-Webhook-Id`
 * header, persisted in the `WebhookDelivery` table.
 *
 * - First delivery of a webhook ID is claimed and processed.
 * - A duplicate delivery (processed, or an in-flight processing lock) is
 *   acknowledged with 200 and skipped; the delivery ID is still logged.
 * - If the handler fails, the row is marked `failed` so Shopify's retry can
 *   claim it again. Stale `processing` locks past the lease can also be
 *   reclaimed (covers a worker crash between claim and completion).
 * - The table is part of every shop's full data purge on uninstall/redact.
 *
 * Payloads are never logged. Webhook logs carry only topic, shop, delivery ID
 * (and a scrubbed error message on failure).
 */
import { createHash } from "node:crypto";
import { logger } from "./logger";

const STALE_LOCK_MS = 10 * 60 * 1000; // 10 minutes

// The library normalizes `topic` to upper snake case (SHOP_REDACT).
function isComplianceTopic(topic: string): boolean {
  const normalized = topic.trim().toUpperCase().replace(/[/.]/g, "_");
  return (
    normalized === "CUSTOMERS_DATA_REQUEST" ||
    normalized === "CUSTOMERS_REDACT" ||
    normalized === "SHOP_REDACT"
  );
}

export interface WebhookDeliveryRecord {
  webhookId: string;
  status: string;
  updatedAt: Date;
}

export interface WebhookDeliveryStore {
  create(args: {
    data: { webhookId: string; topic: string; shop: string; status: string; attempts: number };
  }): Promise<unknown>;
  findUnique(args: { where: { webhookId: string } }): Promise<WebhookDeliveryRecord | null>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

export function deriveDeliveryId(
  headerValue: string | null | undefined,
  topic: string,
  shop: string,
  payload: unknown,
): string {
  const trimmed = typeof headerValue === "string" ? headerValue.trim() : "";
  if (trimmed.length > 0) return trimmed;
  // Shopify always sends X-Shopify-Webhook-Id. If an internal caller omits it,
  // derive a stable key from the delivery content so idempotency still holds.
  const digest = createHash("sha256")
    .update(JSON.stringify({ topic, shop, payload: payload ?? null }))
    .digest("hex")
    .slice(0, 32);
  return `derived:${digest}`;
}

function isUniqueConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "P2002");
}

/**
 * Claim a delivery ID. Returns true when this caller owns processing, false
 * when the delivery is a duplicate. Exposed for tests.
 */
export async function claimWebhookDelivery(
  store: WebhookDeliveryStore,
  args: { deliveryId: string; topic: string; shop: string; now?: Date },
): Promise<boolean> {
  const now = args.now ?? new Date();
  try {
    await store.create({
      data: {
        webhookId: args.deliveryId,
        topic: args.topic,
        shop: args.shop,
        status: "processing",
        attempts: 1,
      },
    });
    return true;
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
  }

  const existing = await store.findUnique({ where: { webhookId: args.deliveryId } });
  if (!existing) {
    // Row was purged between insert conflict and lookup (e.g. shop deletion).
    // Treat as duplicate to avoid re-running destructive cleanup in a race.
    return false;
  }
  if (existing.status === "processed") return false;

  if (existing.status === "processing") {
    const staleBefore = new Date(now.getTime() - STALE_LOCK_MS);
    if (existing.updatedAt.getTime() > staleBefore.getTime()) return false;
    const reclaimed = await store.updateMany({
      where: {
        webhookId: args.deliveryId,
        status: "processing",
        updatedAt: { lt: staleBefore },
      },
      data: {
        status: "processing",
        topic: args.topic,
        shop: args.shop,
        attempts: { increment: 1 },
        processedAt: null,
      },
    });
    return reclaimed.count > 0;
  }

  if (existing.status === "failed") {
    const retried = await store.updateMany({
      where: { webhookId: args.deliveryId, status: "failed" },
      data: {
        status: "processing",
        topic: args.topic,
        shop: args.shop,
        attempts: { increment: 1 },
        processedAt: null,
      },
    });
    return retried.count > 0;
  }

  return false;
}

export interface ProcessWebhookArgs<T> {
  store: WebhookDeliveryStore;
  /** Raw X-Shopify-Webhook-Id header value (fallback derived if absent). */
  deliveryId?: string | null;
  topic: string;
  shop: string;
  payload?: unknown;
  now?: Date;
  run: (ctx: { deliveryId: string }) => Promise<T> | T;
}

export interface WebhookProcessResult<T> {
  duplicate: boolean;
  deliveryId: string;
  result?: T;
}

export async function processWebhookDelivery<T>(
  args: ProcessWebhookArgs<T>,
): Promise<WebhookProcessResult<T>> {
  const deliveryId = deriveDeliveryId(args.deliveryId, args.topic, args.shop, args.payload);
  const now = args.now ?? new Date();
  const claimed = await claimWebhookDelivery(args.store, {
    deliveryId,
    topic: args.topic,
    shop: args.shop,
    now,
  });
  if (!claimed) {
    logger.info("webhook delivery ignored (duplicate)", {
      topic: args.topic,
      shop: args.shop,
      deliveryId,
    });
    return { duplicate: true, deliveryId };
  }

  try {
    const result = await args.run({ deliveryId });
    // The handler may have purged all shop rows (uninstall/redact), in which
    // case this update matches zero rows harmlessly.
    await args.store.updateMany({
      where: { webhookId: deliveryId },
      data: { status: "processed", processedAt: new Date() },
    });
    logger.info("webhook processed", { topic: args.topic, shop: args.shop, deliveryId });
    return { duplicate: false, deliveryId, result };
  } catch (error) {
    try {
      await args.store.updateMany({
        where: { webhookId: deliveryId },
        data: { status: "failed" },
      });
    } catch {
      // Best-effort status update; the original handler error is what matters.
    }
    // Compliance handlers must log only topic, shop and delivery ID, so we
    // never attach even a scrubbed error message for those topics.
    if (isComplianceTopic(args.topic)) {
      logger.error("webhook processing failed", { topic: args.topic, shop: args.shop, deliveryId });
    } else {
      logger.error("webhook processing failed", {
        topic: args.topic,
        shop: args.shop,
        deliveryId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
}
