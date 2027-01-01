/**
 * Complete, shop-scoped data purge used by `app/uninstalled` and
 * `shop/redact`.
 *
 * Every table in the schema that carries a `shop` column is included. The
 * purge runs in one Postgres transaction so a failure leaves the shop intact
 * for Shopify's retry. Child rows (text suggestions -> fixes -> batches) are
 * deleted before their parents.
 *
 * Only the shop's own rows are deleted: every `deleteMany` is scoped by shop.
 */
import type { PrismaClient } from "@prisma/client";
import dbDefault from "../db.server";

/** Order matters (children before parents). Keep in sync with schema.prisma. */
export const SHOP_CLEANUP_TABLES = [
  "webhookDelivery",
  "analyticsEvent",
  "cacheEntry",
  "shopOnboarding",
  "brandTone",
  "textFixUsage",
  "textFieldSuggestion",
  "textFix",
  "textFixBatch",
  "mediaPublication",
  "creditLedger",
  "appSubscription",
  "shopCredit",
  "shopRateState",
  "costLedger",
  "imageResult",
  "imageAsset",
  "brandStyle",
  "variant",
  "product",
  "importRun",
  "session",
] as const;

export type ShopCleanupTable = (typeof SHOP_CLEANUP_TABLES)[number];

export interface ShopCleanupResult {
  shop: string;
  counts: Record<ShopCleanupTable, number>;
  total: number;
}

interface DeleteManyDelegate {
  deleteMany(args: { where: { shop: string } }): Promise<{ count: number }>;
}

type CleanupClient = Record<ShopCleanupTable, DeleteManyDelegate>;

async function deleteAllShopRows(client: CleanupClient, shop: string): Promise<Record<ShopCleanupTable, number>> {
  const counts = {} as Record<ShopCleanupTable, number>;
  for (const table of SHOP_CLEANUP_TABLES) {
    const result = await client[table].deleteMany({ where: { shop } });
    counts[table] = result.count;
  }
  return counts;
}

/**
 * Delete every row owned by `shop` across all shop-scoped tables in a single
 * transaction. Returns per-table counts for tests/auditing (callers should
 * not log customer or payload data; counts are safe).
 */
export async function purgeShopData(
  shop: string,
  db: PrismaClient = dbDefault,
): Promise<ShopCleanupResult> {
  const counts = await db.$transaction(async (tx) => {
    return deleteAllShopRows(tx as unknown as CleanupClient, shop);
  });
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { shop, counts, total };
}
