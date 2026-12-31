/**
 * Webhook-driven sync for a single product: fetch fresh data via GraphQL,
 * score it, persist it. Keeps the catalog current between bulk imports.
 * All access is scoped to the authenticated shop.
 */
import db from "../db.server";
import { logger } from "./logger";
import { upsertScoredProduct } from "./catalog";
import { analyzeImages, type BgImage } from "./import/images";
import { PRODUCT_BY_ID, gql, type AdminLike } from "./import/graphql";
import type { RawProduct } from "./import/parse";

interface ProductNode {
  id: string;
  title: string;
  handle: string;
  status: string;
  description: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  updatedAt?: string | null;
  seo: { title: string | null; description: string | null } | null;
  variants?: { nodes: Array<{ id: string; title: string | null; sku: string | null }> };
  media?: { nodes: Array<{ image: { url: string; width: number; height: number; alt: string | null } | null }> };
}

function normalize(node: ProductNode): RawProduct {
  return {
    id: node.id,
    title: node.title ?? "",
    handle: node.handle ?? "",
    status: node.status ?? "ACTIVE",
    description: node.description ?? null,
    productType: node.productType ?? null,
    vendor: node.vendor ?? null,
    tags: node.tags ?? [],
    seoTitle: node.seo?.title ?? null,
    seoDescription: node.seo?.description ?? null,
    updatedAt: node.updatedAt ?? null,
    images: (node.media?.nodes ?? [])
      .map((m) => m.image)
      .filter((img): img is NonNullable<typeof img> => img !== null)
      .map((img) => ({ url: img.url, width: img.width ?? 0, height: img.height ?? 0, alt: img.alt ?? null })),
    variants: (node.variants?.nodes ?? []).map((v) => ({ id: v.id, title: v.title ?? null, sku: v.sku ?? null })),
  };
}

/** Fetch a product by id and upsert it with a fresh score. */
export async function syncProduct(shop: string, admin: AdminLike, productId: string): Promise<void> {
  const data = (await gql(admin, PRODUCT_BY_ID, { id: productId })) as { product: ProductNode | null };
  if (!data.product) {
    // deleted (e.g. unpublish + delete races): make sure our row is gone
    await removeProduct(shop, productId);
    return;
  }
  const raw = normalize(data.product);
  const baseImages: BgImage[] = raw.images.map((im) => ({ ...im, bgLab: null }));
  const images = raw.images.length > 0 ? await analyzeImages(raw.images) : baseImages;
  await upsertScoredProduct(shop, raw, true, images);
  logger.info("product synced", { shop, productId, imageCount: images.length });
}

/** Remove a product and its variants (shop-scoped). */
export async function removeProduct(shop: string, productId: string): Promise<void> {
  await db.variant.deleteMany({ where: { shop, productId } });
  await db.product.deleteMany({ where: { shop, id: productId } });
  logger.info("product removed", { shop, productId });
}
