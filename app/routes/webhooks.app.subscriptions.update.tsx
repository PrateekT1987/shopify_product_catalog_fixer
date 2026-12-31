import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleSubscriptionWebhook } from "../lib/billing/state";
import { logger } from "../lib/logger";

/**
 * `app_subscriptions/update`: the merchant accepted or declined a plan
 * confirmation, or Shopify cancelled/expired/froze the subscription (which
 * also happens on uninstall). Applies the state idempotently; on activation
 * the next `ensureCredits` call tops the monthly image allowance up to the
 * new plan exactly once.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  const result = await handleSubscriptionWebhook(shop, payload);
  logger.info("subscription webhook processed", { topic, shop, plan: result.plan, status: result.status });
  return new Response();
};
