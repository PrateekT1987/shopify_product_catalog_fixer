import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { markSubscriptionCancelled } from "../lib/billing/state";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, session, topic } = await authenticate.webhook(request);

  logger.info("webhook received", { topic, shop });

  // Webhook requests can trigger multiple times and after an app has already been uninstalled.
  // If this webhook already ran, the session may have been deleted previously.
  // Cleanup is always scoped to this shop only.
  let deletedSessions = 0;
  if (session) {
    const result = await db.session.deleteMany({ where: { shop } });
    deletedSessions = result.count;
  }

  // Shopify cancels app subscriptions on uninstall. Mark the local row so a
  // reinstall starts on the Free plan (the merchant can subscribe again).
  await markSubscriptionCancelled(shop);

  logger.info("webhook processed", { topic, shop, deletedSessions });
  return new Response();
};
