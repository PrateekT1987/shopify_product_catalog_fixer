/**
 * Output cache for the photo pipeline. Cache key = content hash + settings,
 * scoped per shop so one store's assets can never surface in another's run.
 *
 *  - mask:       original image hash + segmentation model
 *  - background: style signature (backdrop, lighting, margin, aspect) + provider
 *  - composite:  image hash + model + style signature + provider
 *
 * Object keys are immutable: content changes produce a new key, never an overwrite.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import db from "../db.server";
import { getObjectStore, type ObjectStore } from "./storage";

type Db = typeof db;

export type CacheKind = "mask" | "background" | "composite";

export function sha256(bytes: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function maskCacheKey(shop: string, imageHash: string, model: string): string {
  return `mask:v1:${shop}:${model}:${imageHash}`;
}

function variationSuffix(variation = 0): string {
  return variation > 0 ? `:r${variation}` : "";
}

export function backgroundCacheKey(
  shop: string,
  styleSignature: string,
  aspectRatio: string,
  providerId: string,
  variation = 0,
): string {
  return `background:v1:${shop}:${providerId}:${aspectRatio}:${styleSignature}${variationSuffix(variation)}`;
}

export function compositeCacheKey(
  shop: string,
  imageHash: string,
  model: string,
  styleSignature: string,
  aspectRatio: string,
  providerId: string,
  variation = 0,
): string {
  return `composite:v1:${shop}:${model}:${providerId}:${aspectRatio}:${styleSignature}:${imageHash}${variationSuffix(variation)}`;
}

export function cacheObjectKey(shop: string, cacheKey: string, ext: string): string {
  return `cache/${shop}/${cacheKey}.${ext}`;
}

/** Style signature: everything about a brand style that affects output. */
export function styleSignature(style: {
  backgroundPrompt: string;
  lightingPrompt: string;
  marginPercent: number;
  aspectRatio: string;
}): string {
  return sha256(
    JSON.stringify([
      style.backgroundPrompt.trim(),
      style.lightingPrompt.trim(),
      Math.round(style.marginPercent),
      style.aspectRatio.trim(),
    ]),
  ).slice(0, 24);
}

interface CacheLookup {
  objectKey: string | null;
  meta: Record<string, unknown> | null;
}

export interface CacheOptions {
  db?: Db;
  store?: ObjectStore;
}

export async function readCache(shop: string, cacheKey: string, opts: CacheOptions = {}): Promise<CacheLookup> {
  const conn = opts.db ?? db;
  const entry = await conn.cacheEntry.findUnique({ where: { cacheKey } });
  if (!entry || entry.shop !== shop) return { objectKey: null, meta: null };
  const store = opts.store ?? getObjectStore();
  if (!(await store.exists(entry.objectKey))) return { objectKey: null, meta: null };
  return { objectKey: entry.objectKey, meta: (entry.meta as unknown as Record<string, unknown>) ?? {} };
}

export async function writeCache(
  shop: string,
  cacheKey: string,
  kind: CacheKind,
  objectKey: string,
  meta: Record<string, unknown> = {},
  opts: CacheOptions = {},
): Promise<void> {
  const conn = opts.db ?? db;
  const json = meta as unknown as Prisma.InputJsonObject;
  await conn.cacheEntry.upsert({
    where: { cacheKey },
    create: { shop, cacheKey, kind, objectKey, meta: json },
    update: { objectKey, meta: json },
  });
}
