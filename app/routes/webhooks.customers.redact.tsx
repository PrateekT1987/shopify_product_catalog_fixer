import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";

/**
 * Mandatory compliance webhook (public apps).
 * https://shopify.dev/docs/apps/build/privacy-law-compliance
 *
 * This app stores no customer data, so there is nothing to erase. Logging is
 * limited to topic, shop and X-Shopify-Webhook-Id by the delivery wrapper;
 * the payload is never logged.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({ deliveryId, topic, shop, payload, run: async () => undefined });
  return new Response();
};
