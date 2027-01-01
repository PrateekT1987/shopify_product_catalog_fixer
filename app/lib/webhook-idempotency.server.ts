/**
 * Route-facing webhook idempotency wrapper bound to the Prisma
 * `WebhookDelivery` table.
 */
import db from "../db.server";
import {
  processWebhookDelivery,
  type WebhookDeliveryStore,
  type WebhookProcessResult,
} from "./webhook-idempotency";

export interface HandleWebhookArgs<T> {
  deliveryId?: string | null;
  topic: string;
  shop: string;
  payload?: unknown;
  run: (ctx: { deliveryId: string }) => Promise<T> | T;
}

export async function handleWebhookDelivery<T>(
  args: HandleWebhookArgs<T>,
): Promise<WebhookProcessResult<T>> {
  return processWebhookDelivery({
    ...args,
    store: db.webhookDelivery as unknown as WebhookDeliveryStore,
  });
}
