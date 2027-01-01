import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";
import { purgeShopData } from "../lib/shop-cleanup";

/**
 * Mandatory compliance webhook (public apps).
 * https://shopify.dev/docs/apps/build/privacy-law-compliance
 *
 * Erase every trace of this shop from our database. All cleanup stays scoped
 * to this shop only: every shop-scoped table (catalog, images, text fixes,
 * credits, subscriptions, analytics, sessions, delivery log, ...) is purged
 * in one transaction. Logging is limited to topic, shop and delivery ID.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({
    deliveryId,
    topic,
    shop,
    payload,
    run: async () => {
      await purgeShopData(shop);
    },
  });
  return new Response();
};
