import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleWebhookDelivery } from "../lib/webhook-idempotency.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, session, topic, shop, webhookId } = await authenticate.webhook(request);
  const deliveryId = request.headers.get("X-Shopify-Webhook-Id") ?? webhookId ?? null;

  await handleWebhookDelivery({
    deliveryId,
    topic,
    shop,
    payload,
    run: async () => {
      const current = payload.current as string[] | undefined;
      if (session && Array.isArray(current)) {
        await db.session.update({
          where: { id: session.id },
          data: { scope: current.toString() },
        });
      }
    },
  });
  return new Response();
};
