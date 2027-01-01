import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";
import { purgeShopData } from "../lib/shop-cleanup";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({
    deliveryId,
    topic,
    shop,
    payload,
    run: async () => {
      // Delete every app-owned row for this shop (sessions, catalog, images,
      // text fixes, credits, subscriptions, delivery log, ...). Idempotent and
      // scoped to this shop; a retry after a partial failure starts over.
      await purgeShopData(shop);
    },
  });
  return new Response();
};
