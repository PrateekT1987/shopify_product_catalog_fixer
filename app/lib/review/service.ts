/**
 * Merchant review actions: approve/publish, reject, regenerate, bulk approve
 * and one-click rollback. Every query is scoped by `shop`.
 *
 * Invariants:
 *  - Only merchant approval publishes to Shopify (never automatic).
 *  - One credit is charged only on a successful approval; failed publishes are
 *    refunded; reject/regenerate/rollback never charge.
 *  - Bulk approve only ever touches results whose verification verdict is pass.
 *  - Publishing appends media and never edits/deletes original media, media
 *    order or variant links. Rollback removes only the app-created media id.
 *  - Regeneration is free but capped at FREE_REGENERATIONS_LIMIT per result.
 *  - Products edited in Shopify after import are detected before publish; the
 *    first attempt refreshes the baseline and asks the merchant to review
 *    again rather than publishing against stale data.
 */
import { randomUUID } from "node:crypto";
import type { ImageResult, Prisma, PrismaClient } from "@prisma/client";
import type { PgBoss } from "pg-boss";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import {
  CREDITS_PER_APPROVAL,
  FREE_REGENERATIONS_LIMIT,
  chargeApprovalCredit,
  ensureCredits,
  refundApprovalCredit,
} from "../credits";
import { enqueueStage } from "../photo/queue";
import { syncProduct } from "../product-sync";
import type { ObjectStore } from "../storage";
import type { AdminLike } from "../import/graphql";
import {
  ProductNotFoundError,
  appendImageMedia,
  deletePublishedMedia,
  fetchProductState,
  preservedAfterAppend,
  snapshotProduct,
  type LiveProductState,
  type StagedUploader,
} from "../publish/shopify-media";
import { trackEvent } from "../analytics.server";

type Db = PrismaClient | typeof dbDefault;

export interface ActionResult {
  ok: boolean;
  message?: string;
  error?: string;
  stale?: boolean;
  skipped?: number;
  failed?: number;
  approved?: number;
  balance?: number;
}

export interface ReviewDeps {
  db?: Db;
  store: ObjectStore;
  admin: AdminLike;
  boss?: Pick<PgBoss, "send">;
  uploader?: StagedUploader;
  createdBy?: string | null;
}

const ELIGIBLE_APPROVE_STATUSES = new Set(["stored", "needs_review"]);
const APPROVABLE_VERDICTS = new Set(["pass", "review"]);

/** Individual approval may accept a human-reviewed "review" verdict, never "fail". */
export function approvalEligibility(result: Pick<ImageResult, "status" | "verdict" | "compositeKey" | "productId">): { ok: boolean; reason?: string } {
  if (result.status === "published") return { ok: false, reason: "This image is already published." };
  if (result.status === "publishing" || result.status === "rolling_back") return { ok: false, reason: "This image is being processed right now." };
  if (result.status === "rolled_back") return { ok: false, reason: "This image was rolled back. Regenerate it before publishing again." };
  if (result.status === "rejected") return { ok: false, reason: "This image was rejected. Regenerate it to get a new version." };
  if (result.verdict === "fail") return { ok: false, reason: "Verification failed for this image, so it cannot be published. Regenerate it instead." };
  if (!result.verdict) return { ok: false, reason: "Verification has not finished for this image yet." };
  if (!APPROVABLE_VERDICTS.has(result.verdict)) return { ok: false, reason: "Verification has not passed for this image yet." };
  if (!ELIGIBLE_APPROVE_STATUSES.has(result.status)) return { ok: false, reason: "This image is not ready for review yet." };
  if (!result.productId) return { ok: false, reason: "This image is not linked to a Shopify product, so it cannot be published." };
  if (!result.compositeKey) return { ok: false, reason: "The generated image is not available yet." };
  return { ok: true };
}

/** Bulk approve is stricter: verification must say pass (not review, never fail). */
export function bulkApprovalEligibility(result: Pick<ImageResult, "status" | "verdict" | "compositeKey" | "productId">): { ok: boolean; reason?: string } {
  if (result.verdict !== "pass") {
    return { ok: false, reason: result.verdict === "review" ? "Needs individual review (bulk approve only publishes passed images)." : "Did not pass verification." };
  }
  if (result.status !== "stored") {
    if (result.status === "needs_review") return { ok: false, reason: "Needs individual review before publishing." };
    if (result.status === "published") return { ok: false, reason: "Already published." };
    return { ok: false, reason: "Not ready to publish yet." };
  }
  return approvalEligibility(result);
}

/**
 * Our own media append/removal changes product.updatedAt. Advance the catalog
 * baseline and sibling results that were in sync BEFORE that change, so our
 * action is not mistaken for a merchant edit. Results already flagged stale,
 * or with an older baseline, are left alone — they still need re-review.
 */
async function acknowledgeAppMediaChange(
  db: Db,
  shop: string,
  productId: string,
  previousUpdatedAtIso: string,
  newUpdatedAtIso: string,
  currentResultId: string,
): Promise<void> {
  const previous = new Date(previousUpdatedAtIso);
  const next = new Date(newUpdatedAtIso);
  if (Number.isNaN(previous.getTime()) || Number.isNaN(next.getTime())) return;
  await db.product.updateMany({
    where: { shop, id: productId, sourceUpdatedAt: previous },
    data: { sourceUpdatedAt: next },
  });
  await db.imageResult.updateMany({
    where: {
      shop,
      productId,
      id: { not: currentResultId },
      status: { in: ["stored", "needs_review", "failed", "rejected", "rolled_back"] },
      staleDetectedAt: null,
      OR: [{ productUpdatedAtAtIngest: previous }, { productUpdatedAtAtIngest: null }],
    },
    data: { productUpdatedAtAtIngest: next, staleDetectedAt: null },
  });
}

function sameInstant(a: Date | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return true; // no baseline recorded (e.g. product never imported)
  const left = a.getTime();
  const right = new Date(b).getTime();
  if (Number.isNaN(right)) return true;
  return left === right;
}

interface PublishInternalResult extends ActionResult {
  result?: ImageResult;
}

async function approveInternal(deps: Required<Pick<ReviewDeps, "store" | "admin">> & ReviewDeps, shop: string, resultId: string, opts: { bulk: boolean }): Promise<PublishInternalResult> {
  const db = deps.db ?? dbDefault;
  const result = await db.imageResult.findFirst({ where: { id: resultId, shop } });
  if (!result) return { ok: false, error: "Image not found for this shop." };

  const eligibility = opts.bulk ? bulkApprovalEligibility(result) : approvalEligibility(result);
  if (!eligibility.ok) return { ok: false, error: eligibility.reason ?? "This image cannot be approved." };
  if (!result.productId || !result.compositeKey) return { ok: false, error: "This image is missing its product link or generated file." };

  const productId = result.productId;
  const previousStatus = result.status;
  // Claim the result so two clicks cannot publish twice.
  const claim = await db.imageResult.updateMany({
    where: { id: result.id, shop, status: previousStatus },
    data: { status: "publishing", error: null },
  });
  if (claim.count === 0) return { ok: false, error: "This image is already being processed. Refresh and try again." };

  const revert = async (data: Prisma.ImageResultUpdateInput = {}) => {
    await db.imageResult.update({
      where: { id: result.id },
      data: { status: previousStatus, ...data },
    });
  };

  // 1. Fetch the live product and check whether it changed after import.
  let live: LiveProductState;
  try {
    live = await fetchProductState(deps.admin, productId);
  } catch (error) {
    const message = error instanceof ProductNotFoundError ? error.message : `Could not read the product from Shopify: ${error instanceof Error ? error.message : String(error)}`;
    await revert({ error: message.slice(0, 2000) });
    return { ok: false, error: message };
  }

  const productRow = await db.product.findFirst({ where: { shop, id: productId }, select: { sourceUpdatedAt: true } });
  const baseline = result.productUpdatedAtAtIngest ?? productRow?.sourceUpdatedAt ?? null;
  if (!sameInstant(baseline, live.updatedAt)) {
    const parsed = new Date(live.updatedAt);
    const refreshed = !Number.isNaN(parsed.getTime());
    const now = new Date();
    const message =
      "This product was edited in Shopify after it was imported. Its catalog entry was refreshed — review the latest product details, then approve again.";
    await revert({
      staleDetectedAt: now,
      ...(refreshed ? { productUpdatedAtAtIngest: parsed } : {}),
      error: message,
    });
    // Warn on sibling pending images and refresh the catalog entry from
    // Shopify. Their own baseline stays old so each approval re-checks.
    await db.imageResult.updateMany({
      where: {
        shop,
        productId,
        id: { not: result.id },
        status: { in: ["stored", "needs_review", "failed", "rejected", "rolled_back"] },
      },
      data: { staleDetectedAt: now },
    });
    if (refreshed) {
      await db.product.updateMany({ where: { shop, id: productId }, data: { sourceUpdatedAt: parsed } });
    }
    try {
      await syncProduct(shop, deps.admin, productId);
    } catch (error) {
      logger.warn("catalog refresh after stale detection failed", {
        shop,
        productId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    logger.info("publish blocked: product changed after import", { shop, resultId: result.id, productId });
    return { ok: false, stale: true, error: message };
  }

  // 2. The original image must still be on the product.
  if (result.sourceUrl && !live.media.some((m) => m.url === result.sourceUrl)) {
    const message = "The original image is no longer on this product in Shopify (it was removed or replaced). Regenerate from the current image instead.";
    await revert({ staleDetectedAt: new Date(), error: message });
    return { ok: false, stale: true, error: message };
  }

  // 3. Reserve one credit (charged only for this approval attempt).
  const attemptId = randomUUID();
  const chargeEntryKey = `approval:${result.id}:${attemptId}`;
  const refundEntryKey = `refund:${result.id}:${attemptId}`;
  const charge = await chargeApprovalCredit({ shop, resultId: result.id, entryKey: chargeEntryKey }, db);
  if (!charge.ok) {
    const message = `Not enough credits to approve this image (need ${CREDITS_PER_APPROVAL}, balance ${charge.balance}).`;
    await revert({ error: message });
    return { ok: false, balance: charge.balance, error: message };
  }

  // 4. Append the generated image via staged upload + productCreateMedia.
  const before = snapshotProduct(live);
  let bytes: Buffer;
  try {
    bytes = await deps.store.get(result.compositeKey);
  } catch (error) {
    const refunded = await refundApprovalCredit({ shop, resultId: result.id, chargeEntryKey, refundEntryKey }, db);
    const message = `Publish failed: the generated image file could not be read (${error instanceof Error ? error.message : String(error)}).`;
    await revert({ error: message.slice(0, 2000) });
    return { ok: false, error: message, balance: refunded.balance };
  }

  let mediaId: string;
  let mediaUrl: string | null;
  let mediaStatus: string | null;
  try {
    const appended = await appendImageMedia({
      admin: deps.admin,
      productId,
      bytes,
      filename: `catalog-fixer-${result.id}.png`,
      alt: result.productTitle ? `${result.productTitle} product photo` : "Product photo",
      uploader: deps.uploader,
    });
    mediaId = appended.mediaId;
    mediaUrl = appended.mediaUrl;
    mediaStatus = appended.mediaStatus;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const refunded = await refundApprovalCredit({ shop, resultId: result.id, chargeEntryKey, refundEntryKey }, db);
    await revert({ error: `Publish failed: ${message}`.slice(0, 2000) });
    logger.warn("publish failed before Shopify accepted media", { shop, resultId: result.id, productId, error: message });
    return { ok: false, error: `Publish failed: ${message}`, balance: refunded.balance };
  }

  // 5. Verify originals, order and variant links were untouched.
  let after: LiveProductState | null = null;
  try {
    after = await fetchProductState(deps.admin, productId);
  } catch (error) {
    logger.warn("post-publish verification fetch failed", { shop, resultId: result.id, productId, error: error instanceof Error ? error.message : String(error) });
  }
  const preserved = after ? preservedAfterAppend(before, after, mediaId) : { ok: true, problems: [] as string[] };
  if (!preserved.ok) {
    // Undo the append; never leave the product altered when invariants broke.
    let cleanup = true;
    try {
      await deletePublishedMedia({ admin: deps.admin, productId, mediaId });
    } catch {
      cleanup = false;
    }
    const refunded = await refundApprovalCredit({ shop, resultId: result.id, chargeEntryKey, refundEntryKey }, db);
    const message = `Publish rolled back automatically because ${preserved.problems.join(", ")}.${cleanup ? "" : " Automatic removal failed — check the product media in Shopify."}`;
    await db.mediaPublication.create({
      data: {
        shop,
        resultId: result.id,
        productId,
        mediaId: cleanup ? null : mediaId,
        status: cleanup ? "failed" : "published",
        creditCharged: false,
        sourceUrl: result.sourceUrl,
        prePublishSnapshot: before as unknown as Prisma.InputJsonObject,
        error: message.slice(0, 2000),
        createdBy: deps.createdBy ?? null,
      },
    });
    await revert({ error: message.slice(0, 2000), publishedMediaId: cleanup ? null : mediaId });
    return { ok: false, error: message, balance: refunded.balance };
  }

  // 6. Record approval/publication and acknowledge our own product change so
  //    the next queued image for this product is not flagged as externally edited.
  const now = new Date();
  const publication = await db.$transaction(async (tx) => {
    const pub = await tx.mediaPublication.create({
      data: {
        shop,
        resultId: result.id,
        productId,
        mediaId,
        status: "published",
        creditCharged: true,
        sourceUrl: result.sourceUrl,
        prePublishSnapshot: before as unknown as Prisma.InputJsonObject,
        publishedMediaUrl: mediaUrl,
        createdBy: deps.createdBy ?? null,
      },
    });
    await tx.imageResult.update({
      where: { id: result.id },
      data: {
        status: "published",
        approvedAt: now,
        publishedAt: now,
        publishedMediaId: mediaId,
        rolledBackAt: null,
        rejectedAt: null,
        staleDetectedAt: null,
        error: null,
        ...(after ? { productUpdatedAtAtIngest: new Date(after.updatedAt) } : {}),
      },
    });
    return pub;
  });
  if (after) {
    await acknowledgeAppMediaChange(db, shop, productId, live.updatedAt, after.updatedAt, result.id);
  }
  logger.info("generated image approved and published", {
    shop,
    resultId: result.id,
    productId,
    mediaId,
    publicationId: publication.id,
    mediaStatus,
  });
  // Track first approval / first publish only once per shop.
  const [hasApproval, hasPublish] = await Promise.all([
    db.analyticsEvent.count({ where: { shop, event: "first_approval" } }),
    db.analyticsEvent.count({ where: { shop, event: "first_publish" } }),
  ]);
  if (hasApproval === 0) {
    await trackEvent({ shop, event: "first_approval", properties: { type: "image" }, db });
  }
  if (hasPublish === 0) {
    await trackEvent({ shop, event: "first_publish", properties: { type: "image" }, db });
  }
  return {
    ok: true,
    message: `Approved and published to Shopify. 1 credit used (balance ${charge.balanceAfter}).`,
    balance: charge.balanceAfter,
  };
}

export async function approveResult(deps: ReviewDeps, shop: string, resultId: string): Promise<ActionResult> {
  const out = await approveInternal(deps, shop, resultId, { bulk: false });
  return { ok: out.ok, message: out.message, error: out.error, stale: out.stale, balance: out.balance };
}

/**
 * Bulk approve: the server filters the selection down to verification `pass`
 * items in `stored` state. Anything else is skipped, never published.
 */
export async function bulkApproveResults(deps: ReviewDeps, shop: string, resultIds: string[]): Promise<ActionResult> {
  const db = deps.db ?? dbDefault;
  const ids = [...new Set(resultIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (ids.length === 0) return { ok: false, error: "Select at least one passed image to approve." };

  const rows = await db.imageResult.findMany({ where: { shop, id: { in: ids } } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const candidates: ImageResult[] = [];
  let skipped = 0;
  const skipReasons = new Set<string>();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      skipped++;
      skipReasons.add("not found for this shop");
      continue;
    }
    const eligibility = bulkApprovalEligibility(row);
    if (!eligibility.ok) {
      skipped++;
      if (eligibility.reason) skipReasons.add(eligibility.reason);
      continue;
    }
    candidates.push(row);
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      skipped,
      error: `Nothing was published: bulk approve only publishes images that passed verification.${skipReasons.size ? ` Skipped: ${[...skipReasons].join("; ")}.` : ""}`,
    };
  }

  const creditState = await ensureCredits(shop, db);
  const needed = candidates.length * CREDITS_PER_APPROVAL;
  if (creditState.balance < needed) {
    return {
      ok: false,
      skipped,
      balance: creditState.balance,
      error: `Bulk approve needs ${needed} credit${needed === 1 ? "" : "s"} for ${candidates.length} passed image${candidates.length === 1 ? "" : "s"}, but only ${creditState.balance} ${creditState.balance === 1 ? "is" : "are"} available. Nothing was published.`,
    };
  }

  let approved = 0;
  let failed = 0;
  const failures: string[] = [];
  for (const row of candidates) {
    const out = await approveInternal(deps, shop, row.id, { bulk: true });
    if (out.ok) approved++;
    else {
      failed++;
      if (out.error) failures.push(out.error);
    }
  }
  const remaining = await ensureCredits(shop, db);
  const parts = [`Published ${approved} passed image${approved === 1 ? "" : "s"}.`];
  if (skipped > 0) parts.push(`Skipped ${skipped} (${[...skipReasons].join("; ")}).`);
  if (failed > 0) parts.push(`${failed} could not be published${failures[0] ? `: ${failures[0]}` : "."}`);
  parts.push(`Credit balance ${remaining.balance}.`);
  const ok = approved > 0;
  return {
    ok,
    approved,
    failed,
    skipped,
    balance: remaining.balance,
    ...(ok ? { message: parts.join(" ") } : { error: parts.join(" ") }),
  };
}

export async function rejectResult(deps: Pick<ReviewDeps, "db">, shop: string, resultId: string): Promise<ActionResult> {
  const db = deps.db ?? dbDefault;
  const result = await db.imageResult.findFirst({ where: { id: resultId, shop } });
  if (!result) return { ok: false, error: "Image not found for this shop." };
  if (result.status === "published" || result.status === "rolling_back") {
    return { ok: false, error: "This image is already published. Roll it back first if you want to remove it." };
  }
  if (result.status === "publishing") return { ok: false, error: "This image is being published right now." };
  if (result.status === "rejected") return { ok: true, message: "Already rejected." };
  if (!["stored", "needs_review", "failed", "rolled_back"].includes(result.status)) {
    return { ok: false, error: "This image is still being generated and cannot be rejected yet." };
  }
  await db.imageResult.update({
    where: { id: result.id },
    data: { status: "rejected", rejectedAt: new Date(), error: null, staleDetectedAt: null },
  });
  return { ok: true, message: "Rejected. Nothing was published to Shopify and no credit was charged." };
}

export async function regenerateResult(
  deps: Pick<ReviewDeps, "db" | "boss">,
  shop: string,
  resultId: string,
): Promise<ActionResult> {
  const db = deps.db ?? dbDefault;
  const result = await db.imageResult.findFirst({ where: { id: resultId, shop } });
  if (!result) return { ok: false, error: "Image not found for this shop." };
  if (result.status === "published" || result.status === "publishing") {
    return { ok: false, error: "This image is already published. Roll it back before regenerating." };
  }
  if (result.status === "queued" || result.status === "running") {
    return { ok: false, error: "This image is still being generated. Wait for it to finish. " };
  }
  if (!result.maskKey) {
    return { ok: false, error: "Regenerate isn't available until the product cutout exists." };
  }
  if (result.regenerations >= FREE_REGENERATIONS_LIMIT) {
    return {
      ok: false,
      error: `Free regeneration limit reached (${FREE_REGENERATIONS_LIMIT} of ${FREE_REGENERATIONS_LIMIT} used). Approve, reject, or create a new style.`,
    };
  }
  if (!deps.boss) return { ok: false, error: "Job queue is not available to regenerate right now." };

  const allowedStatuses = ["stored", "needs_review", "failed", "rejected", "rolled_back"];
  if (!allowedStatuses.includes(result.status)) {
    return { ok: false, error: "This image cannot be regenerated in its current state." };
  }
  const previous = {
    status: result.status,
    stage: result.stage,
    backgroundKey: result.backgroundKey,
    compositeKey: result.compositeKey,
    finalKey: result.finalKey,
    checks: result.checks as Prisma.InputJsonValue,
    verdict: result.verdict,
    verdictReason: result.verdictReason,
    error: result.error,
    failedStage: result.failedStage,
    rejectedAt: result.rejectedAt,
    rolledBackAt: result.rolledBackAt,
    staleDetectedAt: result.staleDetectedAt,
  };

  const claimed = await db.imageResult.updateMany({
    where: {
      id: result.id,
      shop,
      status: result.status,
      regenerations: { lt: FREE_REGENERATIONS_LIMIT },
    },
    data: {
      regenerations: { increment: 1 },
      // Keep the mask; rerun background -> composite -> verify -> store with a
      // fresh variation so the new attempt cannot reuse the cached background.
      stage: "segment",
      status: "queued",
      backgroundKey: null,
      compositeKey: null,
      finalKey: null,
      checks: [],
      verdict: null,
      verdictReason: null,
      error: null,
      failedStage: null,
      staleDetectedAt: null,
      rejectedAt: null,
      rolledBackAt: null,
      retries: 0,
    },
  });
  if (claimed.count === 0) {
    const fresh = await db.imageResult.findFirst({ where: { id: result.id, shop } });
    if (fresh && fresh.regenerations >= FREE_REGENERATIONS_LIMIT) {
      return {
        ok: false,
        error: `Free regeneration limit reached (${FREE_REGENERATIONS_LIMIT} of ${FREE_REGENERATIONS_LIMIT} used). Approve, reject, or create a new style.`,
      };
    }
    return { ok: false, error: "This image could not be regenerated right now. Refresh and try again." };
  }

  try {
    await enqueueStage(deps.boss as PgBoss, "background", { shop, resultId: result.id });
  } catch (error) {
    // Put the row back so a failed enqueue does not count as a free regeneration.
    await db.imageResult.update({
      where: { id: result.id },
      data: {
        ...previous,
        checks: previous.checks as Prisma.InputJsonObject,
        rolledBackAt: previous.rolledBackAt,
        staleDetectedAt: previous.staleDetectedAt,
        regenerations: { decrement: 1 },
        error: `Could not queue regeneration: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000),
      },
    });
    return { ok: false, error: "Could not queue regeneration. Please try again." };
  }

  const used = result.regenerations + 1;
  return {
    ok: true,
    message: `Regenerating with a fresh background (free regeneration ${used} of ${FREE_REGENERATIONS_LIMIT}). No credit is charged.`,
  };
}

export async function rollbackResult(deps: ReviewDeps, shop: string, resultId: string): Promise<ActionResult> {
  const db = deps.db ?? dbDefault;
  const result = await db.imageResult.findFirst({ where: { id: resultId, shop } });
  if (!result) return { ok: false, error: "Image not found for this shop." };
  if (result.status !== "published") {
    return { ok: false, error: result.status === "rolled_back" ? "Already rolled back." : "Only a published image can be rolled back." };
  }
  const publication = await db.mediaPublication.findFirst({
    where: { shop, resultId: result.id, status: "published" },
    orderBy: { createdAt: "desc" },
  });
  const mediaId = result.publishedMediaId ?? publication?.mediaId;
  const productId = publication?.productId ?? result.productId;
  if (!mediaId || !productId) return { ok: false, error: "No published media record was found for this image." };

  const claimed = await db.imageResult.updateMany({
    where: { id: result.id, shop, status: "published" },
    data: { status: "rolling_back" },
  });
  if (claimed.count === 0) return { ok: false, error: "This image is already being processed. Refresh and try again." };

  const revert = async (message: string) => {
    await db.imageResult.update({ where: { id: result.id }, data: { status: "published", error: message.slice(0, 2000) } });
  };

  let beforeUpdatedAt: string | null = null;
  try {
    beforeUpdatedAt = (await fetchProductState(deps.admin, productId)).updatedAt;
  } catch {
    // Best-effort; deletion below reports concrete failures.
  }
  try {
    await deletePublishedMedia({ admin: deps.admin, productId, mediaId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await revert(`Rollback failed: ${message}`);
    return { ok: false, error: `Rollback failed: ${message}` };
  }

  let afterUpdatedAt: string | null = null;
  try {
    afterUpdatedAt = (await fetchProductState(deps.admin, productId)).updatedAt;
  } catch {
    // Best-effort acknowledgement; rollback itself already succeeded.
  }
  const now = new Date();
  await db.$transaction(async (tx) => {
    if (publication) {
      await tx.mediaPublication.update({ where: { id: publication.id }, data: { status: "rolled_back", rolledBackAt: now } });
    }
    await tx.imageResult.update({
      where: { id: result.id },
      data: {
        status: "rolled_back",
        rolledBackAt: now,
        error: null,
        ...(afterUpdatedAt ? { productUpdatedAtAtIngest: new Date(afterUpdatedAt) } : {}),
      },
    });
  });
  if (beforeUpdatedAt && afterUpdatedAt) {
    await acknowledgeAppMediaChange(db, shop, productId, beforeUpdatedAt, afterUpdatedAt, result.id);
  }
  logger.info("published image rolled back", { shop, resultId: result.id, productId, mediaId });
  await trackEvent({ shop, event: "rollback", properties: { type: "image" }, db });
  return {
    ok: true,
    message: "Rolled back: the published image was removed from Shopify. Original media, order and variant links are unchanged.",
  };
}
