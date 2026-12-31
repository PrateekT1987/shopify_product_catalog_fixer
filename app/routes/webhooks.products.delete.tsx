import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { removeProduct } from "../lib/product-sync";
import { logger } from "../lib/logger";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  const productId = (payload as { id?: string }).id;
  if (productId) {
    await removeProduct(shop, productId);
  } else {
    logger.warn("product delete webhook without id", { shop, topic });
  }
  return new Response();
};
