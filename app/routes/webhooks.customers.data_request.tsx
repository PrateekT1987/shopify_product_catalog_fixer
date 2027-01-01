import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";

/**
 * Mandatory compliance webhook (public apps).
 * https://shopify.dev/docs/apps/build/privacy-law-compliance
 *
 * This app stores no customer data: it only reads and writes product listing
 * content. There is nothing to report or return for a customer data request.
 * Compliance logging is handled by the delivery wrapper: topic, shop and the
 * X-Shopify-Webhook-Id only — never the payload or customer fields.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({ deliveryId, topic, shop, payload, run: async () => undefined });
  return new Response();
};
