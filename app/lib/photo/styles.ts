/**
 * Brand styles (background, lighting, margin, aspect ratio) and applying a
 * style across a Shopify collection. Applying only ENQUEUES read-only
 * generation work — nothing is written back to Shopify.
 */
import type { BrandStyle } from "@prisma/client";
import type { PgBoss } from "pg-boss";
import dbDefault from "../../db.server";
import { gql, type AdminLike } from "../import/graphql";
import { parseAspect } from "../ai/image-provider";
import { enqueueIngest } from "./queue";
import { STYLE_LIMITS } from "./style-constants";

export { STYLE_LIMITS };

export interface BrandStyleInput {
  name: string;
  backgroundPrompt: string;
  lightingPrompt: string;
  marginPercent: number;
  aspectRatio: string;
}

export function validateBrandStyle(input: Partial<BrandStyleInput>): { ok: true; value: BrandStyleInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const name = String(input.name ?? "").trim();
  const backgroundPrompt = String(input.backgroundPrompt ?? "").trim();
  const lightingPrompt = String(input.lightingPrompt ?? "").trim();
  const marginRaw = Number(input.marginPercent);
  const aspectRatio = String(input.aspectRatio ?? "").trim();

  if (name.length < 1 || name.length > STYLE_LIMITS.nameMax) {
    errors.push(`name must be 1-${STYLE_LIMITS.nameMax} characters`);
  }
  if (backgroundPrompt.length < 1 || backgroundPrompt.length > STYLE_LIMITS.promptMax) {
    errors.push(`background must be 1-${STYLE_LIMITS.promptMax} characters`);
  }
  if (lightingPrompt.length < 1 || lightingPrompt.length > STYLE_LIMITS.promptMax) {
    errors.push(`lighting must be 1-${STYLE_LIMITS.promptMax} characters`);
  }
  if (!Number.isInteger(marginRaw) || marginRaw < STYLE_LIMITS.marginMin || marginRaw > STYLE_LIMITS.marginMax) {
    errors.push(`margin must be an integer between ${STYLE_LIMITS.marginMin} and ${STYLE_LIMITS.marginMax} percent`);
  }
  if (!parseAspect(aspectRatio)) {
    errors.push("aspect ratio must look like W:H (for example 1:1 or 4:5)");
  } else {
    const [w, h] = parseAspect(aspectRatio)!;
    if (w > 32 || h > 32) errors.push("aspect ratio values must be 32 or less");
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { name, backgroundPrompt, lightingPrompt, marginPercent: marginRaw, aspectRatio },
  };
}

export async function listBrandStyles(shop: string, db: typeof dbDefault = dbDefault): Promise<BrandStyle[]> {
  return db.brandStyle.findMany({ where: { shop }, orderBy: [{ updatedAt: "desc" }] });
}

export async function saveBrandStyle(
  shop: string,
  input: Partial<BrandStyleInput>,
  db: typeof dbDefault = dbDefault,
): Promise<{ ok: true; style: BrandStyle } | { ok: false; errors: string[] }> {
  const validated = validateBrandStyle(input);
  if (!validated.ok) return validated;
  const value = validated.value;
  const style = await db.brandStyle.upsert({
    where: { shop_name: { shop, name: value.name } },
    create: { shop, ...value },
    update: {
      backgroundPrompt: value.backgroundPrompt,
      lightingPrompt: value.lightingPrompt,
      marginPercent: value.marginPercent,
      aspectRatio: value.aspectRatio,
    },
  });
  return { ok: true, style };
}

// ------------------------------------------------------------------ collection

export const COLLECTION_PRODUCTS_QUERY = `#graphql
  query CollectionProducts($id: ID!, $after: String) {
    collection(id: $id) {
      id
      title
      products(first: 50, after: $after) {
        nodes {
          id
          title
          media(first: 20) {
            nodes {
              ... on MediaImage {
                image { url }
              }
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

export interface CollectionImage {
  productId: string;
  productTitle: string;
  url: string;
}

interface CollectionProductsResponse {
  collection?: {
    id: string;
    title: string;
    products?: {
      nodes?: Array<{
        id: string;
        title: string;
        media?: { nodes?: Array<{ image?: { url?: string } | null } | null> } | null;
      }>;
      pageInfo?: { hasNextPage: boolean; endCursor: string | null };
    } | null;
  } | null;
}

/** Read-only: list every product image in a collection (paginated). */
export async function fetchCollectionImages(
  admin: AdminLike,
  collectionId: string,
  maxPages = 40,
): Promise<{ collectionTitle: string; images: CollectionImage[]; productCount: number }> {
  const images: CollectionImage[] = [];
  const productIds = new Set<string>();
  let after: string | null = null;
  let title = "";
  for (let page = 0; page < maxPages; page++) {
    const data = (await gql(admin, COLLECTION_PRODUCTS_QUERY, { id: collectionId, after })) as unknown as CollectionProductsResponse;
    const collection = data.collection;
    if (!collection) throw new Error("collection not found or not accessible");
    title = collection.title;
    const products = collection.products;
    for (const product of products?.nodes ?? []) {
      if (!product?.id) continue;
      productIds.add(product.id);
      for (const node of product.media?.nodes ?? []) {
        const url = node?.image?.url;
        if (url) images.push({ productId: product.id, productTitle: product.title || "Untitled", url });
      }
    }
    if (!products?.pageInfo?.hasNextPage || !products.pageInfo.endCursor) break;
    if (products.pageInfo.endCursor === after) break;
    after = products.pageInfo.endCursor;
  }
  return { collectionTitle: title, images, productCount: productIds.size };
}

export interface ApplyStyleResult {
  collectionTitle: string;
  products: number;
  images: number;
  enqueued: number;
}

export async function applyStyleToCollection(args: {
  shop: string;
  styleId: string;
  collectionId: string;
  admin: AdminLike;
  boss: PgBoss;
  db?: typeof dbDefault;
}): Promise<ApplyStyleResult> {
  const db = args.db ?? dbDefault;
  const style = await db.brandStyle.findFirst({ where: { id: args.styleId, shop: args.shop } });
  if (!style) throw new Error("brand style not found for this shop");
  const { collectionTitle, images, productCount } = await fetchCollectionImages(args.admin, args.collectionId);

  const seen = new Set<string>();
  let enqueued = 0;
  for (const image of images) {
    if (seen.has(image.url)) continue;
    seen.add(image.url);
    const jobId = await enqueueIngest(args.boss, {
      shop: args.shop,
      styleId: style.id,
      sourceUrl: image.url,
      productId: image.productId,
      productTitle: image.productTitle,
    });
    if (jobId) enqueued++;
  }
  return {
    collectionTitle,
    products: productCount,
    images: seen.size,
    enqueued,
  };
}

/** Read-only: collections for the picker. */
export const COLLECTIONS_QUERY = `#graphql
  query CollectionsForPicker {
    collections(first: 50) {
      nodes { id title }
    }
  }
`;

export async function fetchCollections(admin: AdminLike): Promise<Array<{ id: string; title: string }>> {
  const data = (await gql(admin, COLLECTIONS_QUERY)) as {
    collections?: { nodes?: Array<{ id: string; title: string }> };
  };
  return data.collections?.nodes ?? [];
}
