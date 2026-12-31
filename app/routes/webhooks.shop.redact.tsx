import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";

/**
 * Mandatory compliance webhook (public apps).
 * https://shopify.dev/docs/apps/build/privacy-law-compliance
 *
 * Erase every trace of this shop from our database. All cleanup stays scoped
 * to this shop only. (When the catalog tables land in later slices, their
 * shop-scoped deletes are added here.)
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);

  logger.info("webhook received", { topic, shop });

  const sessions = await db.session.deleteMany({ where: { shop } });

  logger.info("shop data redacted", { topic, shop, deletedSessions: sessions.count });
  return new Response();
};
