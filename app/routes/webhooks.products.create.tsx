import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { syncProduct } from "../lib/product-sync";
import { logger } from "../lib/logger";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, admin } = await authenticate.webhook(request);
  const productId = (payload as { id?: string }).id;
  if (admin && productId) {
    await syncProduct(shop, admin, productId);
  } else {
    logger.warn("product create webhook without session or id", { shop, topic });
  }
  return new Response();
};
