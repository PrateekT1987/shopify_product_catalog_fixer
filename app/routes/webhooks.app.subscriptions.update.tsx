import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";
import { handleSubscriptionWebhook } from "../lib/billing/state";

/**
 * `app_subscriptions/update`: the merchant accepted or declined a plan
 * confirmation, or Shopify cancelled/expired/froze the subscription (which
 * also happens on uninstall). Deduplicated by X-Shopify-Webhook-Id; the
 * handler itself is idempotent and a periodic reconciliation job + settings
 * `billing.check` ensure we never rely solely on webhooks.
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
      await handleSubscriptionWebhook(shop, payload);
    },
  });
  return new Response();
};
