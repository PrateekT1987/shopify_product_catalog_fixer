import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";
import { removeProduct } from "../lib/product-sync";
import { logger } from "../lib/logger";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({
    deliveryId,
    topic,
    shop,
    payload,
    run: async () => {
      const productId = (payload as { id?: string }).id;
      if (productId) {
        await removeProduct(shop, productId);
      } else {
        logger.warn("product delete webhook without id", { shop, topic, deliveryId });
      }
    },
  });
  return new Response();
};
