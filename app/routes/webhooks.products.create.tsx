import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";
import { syncProduct } from "../lib/product-sync";
import { logger } from "../lib/logger";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, admin, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({
    deliveryId,
    topic,
    shop,
    payload,
    run: async () => {
      const productId = (payload as { id?: string }).id;
      if (admin && productId) {
        await syncProduct(shop, admin, productId);
      } else {
        logger.warn("product create webhook without session or id", { shop, topic, deliveryId });
      }
    },
  });
  return new Response();
};
