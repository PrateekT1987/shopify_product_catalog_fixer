/**
 * Photo pipeline stages: ingest -> segment -> background -> composite ->
 * verify -> store, one idempotent function per stage.
 *
 * Invariants:
 *  - ImageResult.stage is the furthest COMPLETED stage. Re-running a stage
 *    whose output already exists (DB cursor or content-addressed object) is a
 *    no-op that continues to the next stage. This makes retries / resumes safe.
 *  - Stage outputs are immutable, content-addressed objects (never overwritten).
 *  - Costs are recorded once per (result, stage, attempt) in CostLedger.
 *  - Expensive stages (segment, background) consume a per-shop token; when the
 *    bucket is empty the stage returns {kind:"deferred"} so the worker can
 *    re-queue it later WITHOUT burning a retry.
 *  - Original product pixels are never regenerated; verify proves it.
 */
import { Prisma, type BrandStyle, type ImageAsset, type ImageResult } from "@prisma/client";
import sharp, { type Metadata } from "sharp";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { getObjectStore, type ObjectStore } from "../storage";
import {
  backgroundCacheKey,
  cacheObjectKey,
  compositeCacheKey,
  maskCacheKey,
  readCache,
  sha256,
  styleSignature,
  writeCache,
} from "../cache";
import { consumeShopToken } from "../rate-limit";
import { assertWithinAISpendCap } from "../spend-cap";
import { envAllowlist } from "../outbound-allowlist";
import { getImageProvider, type ImageBackgroundProvider } from "../ai/image-provider";
import { getSegmenter, type Segmenter } from "./segment";
import { compositeProduct } from "./composite";
import { ocrEnabled, recognizePair, verifyComposite } from "./verification";
import { recordCost } from "./cost";

type Db = typeof dbDefault;

export const STAGE_ORDER = ["none", "ingest", "segment", "background", "composite", "verify", "store"] as const;
export type StageCursor = (typeof STAGE_ORDER)[number];
export const STAGES = ["ingest", "segment", "background", "composite", "verify", "store"] as const;
export type Stage = (typeof STAGES)[number];

export function stageIndex(cursor: string): number {
  const i = STAGE_ORDER.indexOf(cursor as StageCursor);
  return i < 0 ? -1 : i;
}

export function nextStageAfter(cursor: string): Stage | null {
  const i = stageIndex(cursor);
  if (i < 0 || i >= STAGE_ORDER.length - 1) return null;
  return STAGE_ORDER[i + 1] as Stage;
}

export class PermanentError extends Error {
  readonly permanent = true;
}

export interface PipelineDeps {
  db?: Db;
  store?: ObjectStore;
  segmenter?: Segmenter;
  provider?: ImageBackgroundProvider;
  fetchImpl?: typeof fetch;
  /** Reject outbound calls to hosts outside the allowlist (SSRF defense). */
  outboundCheck?: (url: string) => { allowed: boolean; reason?: string };
  ocrEnabled?: boolean;
  ocrRunner?: (original: Buffer, composite: Buffer) => Promise<{ original: string; composite: string }>;
}

export interface StageContext {
  jobId?: string | null;
  attempt: number;
}

export interface PipelineJobData {
  shop: string;
  resultId: string;
}

export interface IngestJobData {
  shop: string;
  styleId: string;
  sourceUrl: string;
  productId?: string;
  productTitle?: string;
}

export type StageOutcome =
  | { kind: "next"; next: Stage }
  | { kind: "deferred"; retryAfterMs: number }
  | { kind: "done" }
  | { kind: "failed"; error: string };

function resolved(deps: PipelineDeps) {
  return {
    db: deps.db ?? dbDefault,
    store: deps.store ?? getObjectStore(),
    segmenter: deps.segmenter ?? getSegmenter(),
    provider: deps.provider ?? getImageProvider(),
    fetchImpl: deps.fetchImpl ?? fetch,
  };
}

function nextOutcome(cursor: string): StageOutcome {
  const next = nextStageAfter(cursor);
  return next ? { kind: "next", next } : { kind: "done" };
}

export function extFromContentType(contentType: string | null | undefined, fallback = "png"): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("png")) return "png";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("gif")) return "gif";
  return fallback;
}

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

async function loadResult(db: Db, shop: string, resultId: string): Promise<ImageResult | null> {
  const row = await db.imageResult.findUnique({ where: { id: resultId } });
  if (!row || row.shop !== shop) return null;
  return row;
}

async function loadAsset(db: Db, shop: string, assetId: string): Promise<ImageAsset> {
  const asset = await db.imageAsset.findFirst({ where: { id: assetId, shop } });
  if (!asset) throw new PermanentError(`image asset ${assetId} not found for shop`);
  return asset;
}

async function loadStyle(db: Db, shop: string, styleId: string): Promise<BrandStyle> {
  const style = await db.brandStyle.findFirst({ where: { id: styleId, shop } });
  if (!style) throw new PermanentError(`brand style ${styleId} not found for shop`);
  return style;
}

async function markFailed(
  db: Db,
  resultId: string,
  stage: Stage,
  message: string,
  attempt: number,
  extra: Prisma.ImageResultUpdateInput = {},
): Promise<void> {
  await db.imageResult.update({
    where: { id: resultId },
    data: {
      status: "failed",
      failedStage: stage,
      error: message.slice(0, 2000),
      retries: attempt,
      ...extra,
    },
  });
}

// ------------------------------------------------------------------ ingest

export interface IngestOutcome {
  resultId: string;
  /** Next stage to enqueue, or null when the result was already stored. */
  next: Stage | null;
}

/**
 * Download the source image, hash it, store the untouched original, create the
 * ImageAsset + ImageResult rows and advance to "ingest". Idempotent by content
 * hash + (image, style) unique key.
 */
export async function runIngest(
  deps: PipelineDeps,
  data: IngestJobData,
  ctx: StageContext,
): Promise<IngestOutcome> {
  const { db, store, fetchImpl } = resolved(deps);
  const style = await loadStyle(db, data.shop, data.styleId);

  const allowed = deps.outboundCheck ?? envAllowlist();
  const check = allowed(data.sourceUrl);
  if (!check.allowed) {
    throw new PermanentError(`outbound host not allowed: ${check.reason}`);
  }
  const response = await fetchImpl(data.sourceUrl, {
    headers: { accept: "image/*" },
    signal: AbortSignal.timeout(30_000),
    redirect: "follow",
  });
  if (!response.ok) {
    const message = `image download failed: HTTP ${response.status}`;
    if (response.status === 429 || response.status >= 500) throw new Error(message);
    throw new PermanentError(message);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new PermanentError("image download returned no bytes");
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new PermanentError(`image is larger than ${MAX_IMAGE_BYTES} bytes`);
  }

  let oriented: Buffer;
  let meta: Metadata;
  try {
    oriented = await sharp(bytes).rotate().toBuffer();
    meta = await sharp(oriented).metadata();
  } catch {
    throw new PermanentError("downloaded file is not a decodable image");
  }
  const format = meta.format ?? "jpeg";
  const hash = sha256(bytes);
  const objectKey = `originals/${data.shop}/${hash}.${format === "jpeg" ? "jpg" : format}`;
  if (!(await store.exists(objectKey))) {
    await store.put(objectKey, bytes, `image/${format}`);
  }

  const asset = await db.imageAsset.upsert({
    where: { shop_hash: { shop: data.shop, hash } },
    create: {
      shop: data.shop,
      hash,
      sourceUrl: data.sourceUrl,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
      objectKey,
    },
    update: {
      objectKey,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    },
  });

  const sourceProduct = data.productId
    ? await db.product.findFirst({
        where: { shop: data.shop, id: data.productId },
        select: { sourceUpdatedAt: true },
      })
    : null;
  const result = await db.imageResult.upsert({
    where: {
      shop_imageAssetId_brandStyleId: { shop: data.shop, imageAssetId: asset.id, brandStyleId: style.id },
    },
    create: {
      shop: data.shop,
      imageAssetId: asset.id,
      brandStyleId: style.id,
      sourceUrl: data.sourceUrl,
      productId: data.productId ?? null,
      productTitle: data.productTitle ?? null,
      productUpdatedAtAtIngest: sourceProduct?.sourceUpdatedAt ?? null,
      status: "queued",
      stage: "none",
    },
    update: {
      sourceUrl: data.sourceUrl,
      ...(data.productId ? { productId: data.productId } : {}),
      ...(data.productTitle ? { productTitle: data.productTitle } : {}),
    },
  });

  await recordCost(db as never, {
    shop: data.shop,
    resultId: result.id,
    stage: "ingest",
    attempt: ctx.attempt,
    provider: "http",
    costUsd: 0,
    jobId: ctx.jobId ?? null,
    meta: { bytes: bytes.length },
  });

  if (result.status === "stored" || stageIndex(result.stage) >= stageIndex("store")) {
    return { resultId: result.id, next: null };
  }
  // Already ingested earlier (resume / duplicate): keep the cursor and continue.
  if (result.status !== "failed" && stageIndex(result.stage) >= stageIndex("ingest")) {
    return { resultId: result.id, next: nextStageAfter(result.stage) };
  }
  // Fresh result, or retrying a failed one from the failed stage.
  if (result.status === "failed" && stageIndex(result.stage) >= stageIndex("ingest")) {
    await db.imageResult.update({
      where: { id: result.id },
      data: { status: "running", error: null, failedStage: null, retries: ctx.attempt },
    });
    return { resultId: result.id, next: nextStageAfter(result.stage) };
  }
  await db.imageResult.update({
    where: { id: result.id },
    data: { stage: "ingest", status: "running", error: null, failedStage: null, retries: ctx.attempt },
  });
  return { resultId: result.id, next: "segment" };
}

// ------------------------------------------------------------------ segment

export async function runSegment(
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  const { db, store, segmenter } = resolved(deps);
  const result = await loadResult(db, job.shop, job.resultId);
  if (!result) return { kind: "done" };
  if (result.stage === "store") return { kind: "done" };
  if (stageIndex(result.stage) >= stageIndex("segment")) return nextOutcome(result.stage);
  if (stageIndex(result.stage) < stageIndex("ingest")) {
    throw new PermanentError("cannot segment before ingest completed");
  }
  const asset = await loadAsset(db, job.shop, result.imageAssetId);
  const cacheKey = maskCacheKey(job.shop, asset.hash, segmenter.id);
  const cached = await readCache(job.shop, cacheKey, { db: db as never, store });
  let maskKey: string;
  let cachedHit = false;
  if (cached.objectKey) {
    maskKey = cached.objectKey;
    cachedHit = true;
  } else {
    // Rate limit only real model work; cache hits are free.
    const token = await consumeShopToken(job.shop);
    if (!token.allowed) return { kind: "deferred", retryAfterMs: token.retryAfterMs };
    const original = await store.get(asset.objectKey);
    const mask = await segmenter.segment(original);
    maskKey = cacheObjectKey(job.shop, cacheKey, "png");
    await store.put(maskKey, mask.maskPng, "image/png");
    await writeCache(job.shop, cacheKey, "mask", maskKey, { model: segmenter.id, width: mask.width, height: mask.height }, { db: db as never });
  }

  await recordCost(db as never, {
    shop: job.shop,
    resultId: result.id,
    stage: "segment",
    attempt: ctx.attempt,
    provider: segmenter.id,
    costUsd: 0,
    jobId: ctx.jobId ?? null,
    meta: { cached: cachedHit },
  });
  await db.imageResult.update({
    where: { id: result.id },
    data: { maskKey, stage: "segment", status: "running", error: null, failedStage: null, retries: ctx.attempt },
  });
  return { kind: "next", next: "background" };
}

// ------------------------------------------------------------------ background

export async function runBackground(
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  const { db, store, provider } = resolved(deps);
  const result = await loadResult(db, job.shop, job.resultId);
  if (!result) return { kind: "done" };
  if (result.stage === "store") return { kind: "done" };
  if (stageIndex(result.stage) >= stageIndex("background")) return nextOutcome(result.stage);
  if (stageIndex(result.stage) < stageIndex("segment")) {
    throw new PermanentError("cannot generate background before segmentation completed");
  }
  const style = await loadStyle(db, job.shop, result.brandStyleId);
  const sig = styleSignature(style);
  const variation = result.regenerations ?? 0;
  const cacheKey = backgroundCacheKey(job.shop, sig, style.aspectRatio, provider.id, variation);
  const cached = await readCache(job.shop, cacheKey, { db: db as never, store });

  let backgroundKey: string;
  let costUsd = 0;
  let cachedHit = false;
  let providerId = provider.id;

  if (cached.objectKey) {
    backgroundKey = cached.objectKey;
    cachedHit = true;
  } else {
    // Rate limit only the paid provider call; cache hits are free.
    const token = await consumeShopToken(job.shop);
    if (!token.allowed) return { kind: "deferred", retryAfterMs: token.retryAfterMs };
    // Daily AI spend caps (per-shop and global). Over-cap calls defer to the
    // next UTC day instead of failing, so no retry is burned.
    const cap = await assertWithinAISpendCap(db, job.shop, provider.estimateCostUsd());
    if (!cap.ok) {
      logger.warn("background deferred by daily AI spend cap", {
        shop: job.shop,
        resultId: job.resultId,
        scope: cap.scope,
        spentUsd: cap.spentUsd,
        capUsd: cap.capUsd,
      });
      return { kind: "deferred", retryAfterMs: cap.retryAfterMs ?? 60_000 };
    }
    const generated = await provider.generate({
      aspectRatio: style.aspectRatio,
      background: style.backgroundPrompt,
      lighting: style.lightingPrompt,
      seed: variation > 0 ? `${sig}:regen:${variation}` : sig,
    });
    if (!generated.bytes || generated.bytes.length === 0) throw new Error("image provider returned no bytes");
    providerId = generated.providerId || provider.id;
    const ext = extFromContentType(generated.contentType);
    backgroundKey = cacheObjectKey(job.shop, cacheKey, ext);
    await store.put(backgroundKey, generated.bytes, generated.contentType || "image/png");
    await writeCache(
      job.shop,
      cacheKey,
      "background",
      backgroundKey,
      { providerId, costUsd: generated.costUsd, seed: sig },
      { db: db as never },
    );
    costUsd = generated.costUsd;
  }

  await recordCost(db as never, {
    shop: job.shop,
    resultId: result.id,
    stage: "background",
    attempt: ctx.attempt,
    provider: providerId,
    costUsd,
    jobId: ctx.jobId ?? null,
    meta: { cached: cachedHit, styleSignature: sig },
  });
  await db.imageResult.update({
    where: { id: result.id },
    data: { backgroundKey, stage: "background", status: "running", error: null, failedStage: null, retries: ctx.attempt },
  });
  return { kind: "next", next: "composite" };
}

// ------------------------------------------------------------------ composite

export async function runComposite(
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  const { db, store, segmenter, provider } = resolved(deps);
  const result = await loadResult(db, job.shop, job.resultId);
  if (!result) return { kind: "done" };
  if (result.stage === "store") return { kind: "done" };
  if (stageIndex(result.stage) >= stageIndex("composite")) return nextOutcome(result.stage);
  if (stageIndex(result.stage) < stageIndex("background")) {
    throw new PermanentError("cannot composite before background generation completed");
  }
  if (!result.maskKey || !result.backgroundKey) throw new PermanentError("missing mask or background key");
  const asset = await loadAsset(db, job.shop, result.imageAssetId);
  const style = await loadStyle(db, job.shop, result.brandStyleId);
  const sig = styleSignature(style);
  const variation = result.regenerations ?? 0;
  const cacheKey = compositeCacheKey(job.shop, asset.hash, segmenter.id, sig, style.aspectRatio, provider.id, variation);
  const cached = await readCache(job.shop, cacheKey, { db: db as never, store });

  let compositeKey: string;
  let cachedHit = false;
  if (cached.objectKey) {
    compositeKey = cached.objectKey;
    cachedHit = true;
  } else {
    const [original, maskPng, backgroundPng] = await Promise.all([
      store.get(asset.objectKey),
      store.get(result.maskKey),
      store.get(result.backgroundKey),
    ]);
    const composed = await compositeProduct({
      original,
      maskPng,
      backgroundPng,
      aspectRatio: style.aspectRatio,
      marginPercent: style.marginPercent,
      // IPTC Digital Source Type for AI-composited imagery, disclosed to
      // Google Merchant Center and other consumers.
      digitalSourceType: "trainedAlgorithmicMedia",
    });
    compositeKey = cacheObjectKey(job.shop, cacheKey, "png");
    await store.put(compositeKey, composed.compositePng, "image/png");
    await writeCache(
      job.shop,
      cacheKey,
      "composite",
      compositeKey,
      { width: composed.width, height: composed.height, styleSignature: sig, variation },
      { db: db as never },
    );
  }

  await recordCost(db as never, {
    shop: job.shop,
    resultId: result.id,
    stage: "composite",
    attempt: ctx.attempt,
    provider: "sharp",
    costUsd: 0,
    jobId: ctx.jobId ?? null,
    meta: { cached: cachedHit },
  });
  await db.imageResult.update({
    where: { id: result.id },
    data: {
      compositeKey,
      stage: "composite",
      status: "running",
      error: null,
      failedStage: null,
      retries: ctx.attempt,
    },
  });
  return { kind: "next", next: "verify" };
}

// ------------------------------------------------------------------ verify

export async function runVerifyStage(
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  const { db, store } = resolved(deps);
  const result = await loadResult(db, job.shop, job.resultId);
  if (!result) return { kind: "done" };
  if (result.stage === "store") return { kind: "done" };
  if (stageIndex(result.stage) >= stageIndex("verify")) return nextOutcome(result.stage);
  if (stageIndex(result.stage) < stageIndex("composite")) {
    throw new PermanentError("cannot verify before compositing completed");
  }
  if (!result.compositeKey || !result.maskKey || !result.backgroundKey) {
    throw new PermanentError("missing composite, mask or background key");
  }
  const asset = await loadAsset(db, job.shop, result.imageAssetId);
  const style = await loadStyle(db, job.shop, result.brandStyleId);
  const [original, maskPng, compositePng, backgroundPng] = await Promise.all([
    store.get(asset.objectKey),
    store.get(result.maskKey),
    store.get(result.compositeKey),
    store.get(result.backgroundKey),
  ]);
  const useOcr = deps.ocrEnabled ?? ocrEnabled();
  let ocr: { original: string; composite: string } | undefined;
  if (useOcr) {
    const runner = deps.ocrRunner ?? recognizePair;
    ocr = await runner(original, compositePng);
  }

  const verification = await verifyComposite({
    original,
    maskPng,
    compositePng,
    backgroundPng,
    aspectRatio: style.aspectRatio,
    marginPercent: style.marginPercent,
    ...(ocr ? { ocr } : {}),
  });
  await recordCost(db as never, {
    shop: job.shop,
    resultId: result.id,
    stage: "verify",
    attempt: ctx.attempt,
    provider: useOcr ? "tesseract-local" : "local-checks",
    costUsd: 0,
    jobId: ctx.jobId ?? null,
    meta: { ocr: useOcr, verdict: verification.verdict, thresholdsVersion: verification.thresholdsVersion },
  });

  const storedChecks = {
    verdict: verification.verdict,
    reason: verification.reason,
    reasons: verification.reasons,
    checks: verification.checks,
    metrics: verification.metrics,
    thresholdsVersion: verification.thresholdsVersion,
  } as unknown as Prisma.InputJsonObject;

  if (verification.verdict === "fail") {
    const error = `verification failed: ${verification.reason}`;
    await db.imageResult.update({
      where: { id: result.id },
      data: {
        checks: storedChecks,
        verdict: "fail",
        verdictReason: verification.reason,
        status: "failed",
        failedStage: "verify",
        error: error.slice(0, 2000),
        retries: ctx.attempt,
      },
    });
    logger.warn("photo verification failed", {
      shop: job.shop,
      resultId: result.id,
      reasons: verification.reasons,
      thresholdsVersion: verification.thresholdsVersion,
    });
    return { kind: "failed", error };
  }

  if (verification.verdict === "review") {
    // Not auto-delivered: a person has to look at this before it can be used.
    const error = `needs review: ${verification.reason}`;
    await db.imageResult.update({
      where: { id: result.id },
      data: {
        checks: storedChecks,
        verdict: "review",
        verdictReason: verification.reason,
        status: "needs_review",
        failedStage: null,
        error: error.slice(0, 2000),
        retries: ctx.attempt,
      },
    });
    logger.info("photo verification needs review", {
      shop: job.shop,
      resultId: result.id,
      reasons: verification.reasons,
      thresholdsVersion: verification.thresholdsVersion,
    });
    return { kind: "done" };
  }

  await db.imageResult.update({
    where: { id: result.id },
    data: {
      checks: storedChecks,
      verdict: "pass",
      verdictReason: verification.reason,
      stage: "verify",
      status: "running",
      error: null,
      failedStage: null,
      staleDetectedAt: null,
      retries: ctx.attempt,
    },
  });
  return { kind: "next", next: "store" };
}

// ------------------------------------------------------------------ store

export async function runStore(
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  const { db, store, segmenter, provider } = resolved(deps);
  const result = await loadResult(db, job.shop, job.resultId);
  if (!result) return { kind: "done" };
  if (result.stage === "store" || result.status === "stored") return { kind: "done" };
  if (stageIndex(result.stage) < stageIndex("verify")) {
    throw new PermanentError("cannot store before verification passed");
  }
  if (!result.compositeKey) throw new PermanentError("missing composite key");
  const style = await loadStyle(db, job.shop, result.brandStyleId);

  const finalKey = `results/${job.shop}/${result.id}/final.png`;
  const manifestKey = `results/${job.shop}/${result.id}/manifest.json`;
  if (!(await store.exists(finalKey))) {
    const compositePng = await store.get(result.compositeKey);
    await store.put(finalKey, compositePng, "image/png");
  }
  const manifest = {
    resultId: result.id,
    shop: job.shop,
    productId: result.productId,
    productTitle: result.productTitle,
    sourceUrl: result.sourceUrl,
    style: {
      id: style.id,
      name: style.name,
      signature: styleSignature(style),
      background: style.backgroundPrompt,
      lighting: style.lightingPrompt,
      marginPercent: style.marginPercent,
      aspectRatio: style.aspectRatio,
    },
    keys: {
      original: `imageAsset:${result.imageAssetId}`,
      mask: result.maskKey,
      background: result.backgroundKey,
      composite: result.compositeKey,
      final: finalKey,
    },
    pipeline: { segmenter: segmenter.id, provider: provider.id },
    checks: result.checks,
    costUsd: result.costUsd,
    storedAt: new Date().toISOString(),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  await store.put(manifestKey, manifestBytes, "application/json");

  await recordCost(db as never, {
    shop: job.shop,
    resultId: result.id,
    stage: "store",
    attempt: ctx.attempt,
    provider: "object-storage",
    costUsd: 0,
    jobId: ctx.jobId ?? null,
    meta: { finalKey, manifestKey },
  });
  await db.imageResult.update({
    where: { id: result.id },
    data: {
      finalKey,
      stage: "store",
      status: "stored",
      error: null,
      failedStage: null,
      retries: ctx.attempt,
    },
  });
  logger.info("photo stored", { shop: job.shop, resultId: result.id, finalKey });
  return { kind: "done" };
}

// ------------------------------------------------------------------ dispatch

export async function runStage(
  stage: Stage,
  deps: PipelineDeps,
  job: PipelineJobData,
  ctx: StageContext,
): Promise<StageOutcome> {
  switch (stage) {
    case "segment":
      return runSegment(deps, job, ctx);
    case "background":
      return runBackground(deps, job, ctx);
    case "composite":
      return runComposite(deps, job, ctx);
    case "verify":
      return runVerifyStage(deps, job, ctx);
    case "store":
      return runStore(deps, job, ctx);
    default:
      throw new PermanentError(`stage ${stage} is driven by an ingest job, not a pipeline job`);
  }
}

export async function markStageFailed(
  deps: PipelineDeps,
  stage: Stage,
  job: PipelineJobData,
  error: unknown,
  attempt: number,
): Promise<void> {
  const db = deps.db ?? dbDefault;
  const message = error instanceof Error ? error.message : String(error);
  try {
    await markFailed(db, job.resultId, stage, message, attempt);
  } catch (e) {
    logger.error("failed to mark photo result failed", {
      shop: job.shop,
      resultId: job.resultId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
