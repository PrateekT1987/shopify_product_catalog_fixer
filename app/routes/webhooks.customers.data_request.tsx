import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { logger } from "../lib/logger";

/**
 * Mandatory compliance webhook (public apps).
 * https://shopify.dev/docs/apps/build/privacy-law-compliance
 *
 * This app stores no customer data: it only reads and writes product listing
 * content. There is nothing to report or return for a customer data request.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  const customer = (payload as { customer?: { id?: string } } | undefined)?.customer;

  logger.info("customer data request", {
    topic,
    shop,
    customerId: customer?.id ?? null,
    customerDataStored: "none",
  });

  return new Response();
};
