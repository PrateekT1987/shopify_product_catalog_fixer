/**
 * Catalog persistence: normalize raw GraphQL data, score it, store it.
 * Every query and write is scoped by `shop`. Used by both the bulk import
 * and the product webhooks.
 */
import db from "../db.server";
import { Prisma } from "@prisma/client";
import { scoreProduct, type Issue } from "./scoring";
import type { RawProduct } from "./import/parse";
import { analyzeImages, type BgImage } from "./import/images";

export interface ScoredRow {
  score: number;
  issues: Issue[];
  dimensions: string[];
  images: BgImage[];
  imageCount: number;
  variantCount: number;
  missingSkuCount: number;
}

/** Score a raw product (with or without background analysis) and persist it. */
export async function upsertScoredProduct(
  shop: string,
  raw: RawProduct,
  analyzed: boolean,
  images: BgImage[],
): Promise<void> {
  const missingSkuCount = raw.variants.filter((v) => !v.sku || !v.sku.trim()).length;
  const { score, issues } = scoreProduct({
    title: raw.title,
    descriptionHtml: raw.description,
    productType: raw.productType,
    vendor: raw.vendor,
    tags: raw.tags,
    seoTitle: raw.seoTitle,
    seoDescription: raw.seoDescription,
    variants: raw.variants.map((v) => ({ sku: v.sku })),
    images: images.map((im) => ({ alt: im.alt, width: im.width, height: im.height, bgLab: im.bgLab })),
  });
  const dimensions = [...new Set(issues.map((i) => i.dimension))];
  const parsedUpdatedAt = raw.updatedAt ? new Date(raw.updatedAt) : null;
  const sourceUpdatedAt = parsedUpdatedAt && !Number.isNaN(parsedUpdatedAt.getTime()) ? parsedUpdatedAt : null;

  const data = {
    shop,
    handle: raw.handle,
    title: raw.title,
    status: raw.status,
    description: raw.description,
    productType: raw.productType,
    vendor: raw.vendor,
    tags: raw.tags,
    seoTitle: raw.seoTitle,
    seoDescription: raw.seoDescription,
    sourceUpdatedAt,
    score,
    issues: issues as unknown as Prisma.InputJsonObject,
    dimensions,
    images: images as unknown as Prisma.InputJsonObject,
    imageCount: images.length,
    variantCount: raw.variants.length,
    missingSkuCount,
    analyzed: analyzed || images.length === 0,
  };

  await db.product.upsert({
    where: { shop_id: { shop, id: raw.id } },
    create: { id: raw.id, ...data },
    update: data,
  });

  await db.variant.deleteMany({ where: { shop, productId: raw.id } });
  if (raw.variants.length > 0) {
    await db.variant.createMany({
      data: raw.variants.map((v) => ({ id: v.id, shop, productId: raw.id, title: v.title, sku: v.sku })),
    });
  }
}

/**
 * Analyze a product's images (thumbnail corner sampling), rescore, persist.
 * Called from the poll loop in batches and from webhook sync inline.
 */
export async function analyzeAndRescore(shop: string, productId: string): Promise<void> {
  const product = await db.product.findUnique({ where: { shop_id: { shop, id: productId } } });
  if (!product) return;
  const images = (product.images as unknown as BgImage[]) ?? [];
  if (images.length === 0) {
    if (!product.analyzed) await db.product.update({ where: { shop_id: { shop, id: productId } }, data: { analyzed: true } });
    return;
  }
  const analyzedImages = await analyzeImages(images);
  const { issues } = scoreProduct({
    title: product.title,
    descriptionHtml: product.description,
    productType: product.productType,
    vendor: product.vendor,
    tags: product.tags,
    seoTitle: product.seoTitle,
    seoDescription: product.seoDescription,
    variants: [], // SKU facts are stored counts; rescoring only refines image dimensions
    images: analyzedImages.map((im) => ({ alt: im.alt, width: im.width, height: im.height, bgLab: im.bgLab })),
  });
  // SKU rule persists from the original import (no new variant data here):
  const skuIssue = ((product.issues as unknown as Issue[]) ?? []).find((i) => i.dimension === "sku");
  const allIssues = skuIssue ? [...issues, skuIssue] : issues;
  const adjustedScore = Math.max(0, 100 - allIssues.reduce((s, i) => s + i.points, 0));
  const dimensions = [...new Set(allIssues.map((i) => i.dimension))];

  await db.product.update({
    where: { shop_id: { shop, id: productId } },
    data: {
      images: analyzedImages as unknown as Prisma.InputJsonObject,
      analyzed: true,
      issues: allIssues as unknown as Prisma.InputJsonObject,
      score: adjustedScore,
      dimensions,
    },
  });
}

/** Enrich up to `limit` products still awaiting image analysis. Returns remaining. */
export async function enrichPendingAnalysis(shop: string, limit = 20): Promise<number> {
  const pending = await db.product.findMany({
    where: { shop, analyzed: false, imageCount: { gt: 0 } },
    take: limit,
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  for (const p of pending) {
    await analyzeAndRescore(shop, p.id);
  }
  return db.product.count({ where: { shop, analyzed: false, imageCount: { gt: 0 } } });
}
