/**
 * Bulk listing text fixes: create a batch from the product list, generate
 * suggestions through the queued AI job, let the merchant review a
 * field-by-field diff (approve / edit / reject), publish approved fields
 * through a job queue, report failures per product, and roll back.
 *
 * Invariants:
 *  - Content comes only from product data and image alt text. Materials,
 *    ingredients, certifications, health claims and SKUs are never invented;
 *    anything suspicious the guardrails catch is flagged for the merchant.
 *  - Prices, inventory and URL handles are never read into a write payload
 *    and never written.
 *  - Nothing is written to Shopify unless the merchant approved that exact
 *    field. The publish worker refuses anything not in `approved` state.
 *  - Fields edited in Shopify after generation are never overwritten: the
 *    publish worker compares the live value against the original and skips
 *    (with a per-field message) on any drift.
 *  - Every query is scoped by `shop`.
 */
import type { Prisma, PrismaClient, TextFix, TextFieldSuggestion } from "@prisma/client";
import dbDefault from "../../db.server";
import { logger } from "../logger";
import { consumeShopToken } from "../rate-limit";
import { assertWithinAISpendCap, spendCapMessage } from "../spend-cap";
import { getListingAIProvider, SuggestionFormatError, type ListingAIProvider } from "../ai/listing-provider";
import { scanText, type GuardrailFlag } from "../ai/guardrails";
import { recordCost } from "../photo/cost";
import {
  applyMediaAlt,
  applyProductText,
  fetchProductTextState,
  liveValueFor,
  ProductTextNotFoundError,
  type AdminLike,
  type ProductTextState,
} from "./graphql";
import { getBrandTone } from "../brand-tone";
import { refundQuota, reserveQuota, type PlanUsage } from "./plan";
import { trackEvent } from "../analytics.server";
import {
  FIELD_LIMITS,
  LIST_FIELDS,
  MAX_BATCH_PRODUCTS,
  MAX_TAGS,
  TEXT_FIELDS,
  type TextField,
} from "./constants";

type Db = PrismaClient | typeof dbDefault;

export class PermanentTextError extends Error {
  readonly code = "permanent";
  constructor(message: string) {
    super(message);
  }
}

export interface TextFixDeps {
  db?: Db;
  admin: AdminLike;
  provider?: ListingAIProvider;
}

export interface ProductTextSnapshot {
  title: string;
  description: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  media: Array<{ id: string; url: string | null; alt: string | null }>;
  sourceUpdatedAt: string;
}

export type FieldValue = string | string[] | null;

export interface TextActionResult {
  ok: boolean;
  message?: string;
  error?: string;
  batchId?: string;
  skipped?: number;
  enqueued?: number;
  usage?: PlanUsage;
}

export interface GenerateOutcome {
  kind: "done" | "deferred";
  retryAfterMs?: number;
}

function snapshotFromState(state: ProductTextState): ProductTextSnapshot {
  return {
    title: state.title,
    description: state.description,
    productType: state.productType,
    vendor: state.vendor,
    tags: [...state.tags],
    seoTitle: state.seoTitle,
    seoDescription: state.seoDescription,
    media: state.media.map((m) => ({ id: m.id, url: m.url, alt: m.alt })),
    sourceUpdatedAt: state.updatedAt,
  };
}

export function snapshotValue(snapshot: ProductTextSnapshot, field: TextField, mediaUrl?: string | null): FieldValue {
  switch (field) {
    case "title": return snapshot.title;
    case "description": return snapshot.description;
    case "seoTitle": return snapshot.seoTitle;
    case "seoDescription": return snapshot.seoDescription;
    case "productType": return snapshot.productType;
    case "vendor": return snapshot.vendor;
    case "tags": return [...snapshot.tags];
    case "altText": return snapshot.media.find((m) => m.url === mediaUrl)?.alt ?? null;
  }
}

export function valuesEqual(a: FieldValue, b: FieldValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function parseSnapshot(raw: unknown): ProductTextSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<ProductTextSnapshot>;
  if (typeof s.title !== "string") return null;
  return {
    title: s.title,
    description: s.description ?? null,
    productType: s.productType ?? null,
    vendor: s.vendor ?? null,
    tags: Array.isArray(s.tags) ? s.tags : [],
    seoTitle: s.seoTitle ?? null,
    seoDescription: s.seoDescription ?? null,
    media: Array.isArray(s.media)
      ? s.media
          .filter((m): m is { id: string; url: string | null; alt: string | null } => Boolean(m && typeof m.id === "string"))
          .map((m) => ({ id: m.id, url: m.url ?? null, alt: m.alt ?? null }))
      : [],
    sourceUpdatedAt: typeof s.sourceUpdatedAt === "string" ? s.sourceUpdatedAt : "",
  };
}

function asFlagArray(raw: unknown): GuardrailFlag[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((f): f is GuardrailFlag => Boolean(f && typeof f === "object" && typeof (f as GuardrailFlag).code === "string"));
}

// ------------------------------------------------------------------ create batch

/**
 * Create a text-fix batch for the selected catalog products and enqueue one
 * generation job per product. Reserves plan quota for the whole selection
 * atomically; nothing is created when the cap cannot cover it.
 */
export async function createTextFixBatch(
  deps: Pick<TextFixDeps, "db"> & { enqueue: (fixId: string) => Promise<unknown> },
  shop: string,
  productIds: string[],
): Promise<TextActionResult> {
  const db = deps.db ?? dbDefault;
  const ids = [...new Set(productIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (ids.length === 0) return { ok: false, error: "Select at least one product to fix." };

  const products = await db.product.findMany({ where: { shop, id: { in: ids } } });
  const found = new Set(products.map((p) => p.id));
  const missing = ids.filter((id) => !found.has(id));
  if (products.length === 0) {
    return { ok: false, error: "None of the selected products are in the catalog. Re-import first." };
  }
  if (products.length > MAX_BATCH_PRODUCTS) {
    return { ok: false, error: `A single batch is limited to ${MAX_BATCH_PRODUCTS} products. Select fewer and retry.` };
  }

  const reserved = await reserveQuota(shop, products.length, db);
  if (!reserved.ok) {
    return {
      ok: false,
      usage: reserved.usage,
      skipped: missing.length,
      error: `Your ${reserved.usage.plan} plan allows ${reserved.usage.cap} product text fixes per month and ${reserved.usage.remaining} are left. Select ${reserved.usage.remaining === 0 ? "fewer" : `up to ${reserved.usage.remaining}`} product${reserved.usage.remaining === 1 ? "" : "s"}.`,
    };
  }

  const tone = await getBrandTone(shop, db);
  const batch = await db.textFixBatch.create({
    data: { shop, brandTone: tone.tone },
  });

  let enqueued = 0;
  let failedEnqueue = 0;
  for (const product of products) {
    const snapshot: ProductTextSnapshot = {
      title: product.title,
      description: product.description,
      productType: product.productType,
      vendor: product.vendor,
      tags: [...product.tags],
      seoTitle: product.seoTitle,
      seoDescription: product.seoDescription,
      media: ((product.images as unknown as Array<{ url: string; alt: string | null }>) ?? []).map((im) => ({
        id: "",
        url: im.url,
        alt: im.alt,
      })),
      sourceUpdatedAt: (product.sourceUpdatedAt ?? new Date(0)).toISOString(),
    };
    const fix = await db.textFix.create({
      data: {
        shop,
        batchId: batch.id,
        productId: product.id,
        productTitle: product.title,
        handle: product.handle,
        status: "queued",
        sourceSnapshot: snapshot as unknown as Prisma.InputJsonObject,
        sourceUpdatedAt: product.sourceUpdatedAt,
      },
    });
    try {
      await deps.enqueue(fix.id);
      enqueued++;
    } catch (error) {
      // Enqueue failure is per product: mark it, refund its quota, keep going.
      failedEnqueue++;
      const message = `Could not queue the fix job: ${error instanceof Error ? error.message : String(error)}`;
      await db.textFix.update({
        where: { id: fix.id },
        data: { status: "failed", failureStage: "generate", error: message.slice(0, 2000) },
      });
      await refundQuota(db, shop, fix.id, null);
    }
  }

  await refreshBatchStatus(db, shop, batch.id);
  logger.info("text fix batch created", { shop, batchId: batch.id, products: products.length, enqueued, failedEnqueue, skippedNotFound: missing.length });

  const parts = [`Fixing ${products.length} product${products.length === 1 ? "" : "s"}. Suggestions appear on the review page when ready.`];
  if (missing.length > 0) parts.push(`${missing.length} selected product${missing.length === 1 ? " was" : "s were"} no longer in the catalog and were skipped.`);
  if (failedEnqueue > 0) parts.push(`${failedEnqueue} could not be queued.`);
  return {
    ok: true,
    batchId: batch.id,
    enqueued,
    skipped: missing.length,
    usage: reserved.usage,
    message: parts.join(" "),
  };
}

// -------------------------------------------------------------------- generate

/**
 * Generate suggestions for one product fix. Called by the queue worker
 * (idempotent: a fix never in queued/generating state is a no-op).
 */
export async function runTextGenerate(
  deps: TextFixDeps & { rateLimit?: (shop: string) => Promise<{ allowed: true } | { allowed: false; retryAfterMs: number }> },
  args: { shop: string; fixId: string },
  ctx: { attempt: number } = { attempt: 0 },
): Promise<GenerateOutcome> {
  const db = deps.db ?? dbDefault;
  const fix = await db.textFix.findFirst({ where: { id: args.fixId, shop: args.shop } });
  if (!fix) return { kind: "done" };
  if (!["queued", "generating"].includes(fix.status)) return { kind: "done" };

  const rateLimit = deps.rateLimit ?? consumeShopToken;
  const token = await rateLimit(args.shop);
  if (!token.allowed) return { kind: "deferred", retryAfterMs: token.retryAfterMs };

  // Daily AI spend caps (per-shop and global). Over-cap calls defer to the
  // next UTC day instead of failing, so no retry is burned.
  const provider = deps.provider ?? getListingAIProvider();
  const cap = await assertWithinAISpendCap(db, args.shop, provider.estimateCostUsd());
  if (!cap.ok) {
    logger.warn("text generation deferred by daily AI spend cap", {
      shop: args.shop,
      fixId: args.fixId,
      scope: cap.scope,
      spentUsd: cap.spentUsd,
      capUsd: cap.capUsd,
      detail: spendCapMessage(cap),
    });
    return { kind: "deferred", retryAfterMs: cap.retryAfterMs };
  }

  // 1. Snapshot the live product text (with media ids for alt-text writes).
  let live: ProductTextState;
  try {
    live = await fetchProductTextState(deps.admin, fix.productId);
  } catch (error) {
    if (error instanceof ProductTextNotFoundError) {
      throw new PermanentTextError(error.message);
    }
    throw error;
  }
  const snapshot = snapshotFromState(live);

  // 2. Ask the AI — text fields only.
  const batch = await db.textFixBatch.findUnique({ where: { id: fix.batchId } });
  const toneSetting = await getBrandTone(args.shop, db);
  const result = await provider.generate({
    tone: batch?.brandTone ?? toneSetting.tone,
    customInstructions: toneSetting.customInstructions,
    product: {
      title: snapshot.title,
      description: snapshot.description,
      productType: snapshot.productType,
      vendor: snapshot.vendor,
      tags: snapshot.tags,
      seoTitle: snapshot.seoTitle,
      seoDescription: snapshot.seoDescription,
      altTexts: snapshot.media.map((m) => m.alt),
    },
  });
  if (result.costUsd > 0) {
    await recordCost(db as PrismaClient, {
      shop: args.shop,
      resultId: fix.id,
      stage: "text_generate",
      attempt: ctx.attempt,
      provider: result.providerId,
      costUsd: result.costUsd,
      meta: { fixId: fix.id },
    }).catch(() => false);
  }

  // 3. Build the field-by-field proposals with guardrail flags.
  const sourceStrings = [
    snapshot.title,
    snapshot.description ?? "",
    snapshot.productType ?? "",
    snapshot.vendor ?? "",
    snapshot.tags.join(", "),
    snapshot.seoTitle ?? "",
    snapshot.seoDescription ?? "",
    ...snapshot.media.map((m) => m.alt ?? ""),
  ];
  const suggestions = result.suggestions;
  interface SuggestionRow {
    shop: string;
    field: TextField;
    mediaUrl: string | null;
    originalValue: Prisma.InputJsonValue;
    proposedValue: Prisma.InputJsonValue;
    currentValue: Prisma.InputJsonValue;
    flags: GuardrailFlag[];
    flagsAcknowledged: boolean;
    status: string;
    error: string | null;
    editedAt: Date | null;
    decidedAt: Date | null;
    publishedAt: Date | null;
    rolledBackAt: Date | null;
  }
  const rows: SuggestionRow[] = [];

  for (const field of TEXT_FIELDS) {
    if (field === "altText") continue;
    const original = snapshotValue(snapshot, field);
    const proposed = suggestions[field] as FieldValue | undefined;
    if (proposed === undefined) continue;
    const changed = !valuesEqual(proposed, original);
    const value = typeof proposed === "string" ? proposed.slice(0, field === "description" ? FIELD_LIMITS.description : FIELD_LIMITS[field]) : proposed;
    rows.push({
      shop: args.shop,
      field,
      mediaUrl: null,
      originalValue: original as Prisma.InputJsonValue,
      proposedValue: (changed ? value : original) as Prisma.InputJsonValue,
      currentValue: original as Prisma.InputJsonValue,
      flags: changed ? scanText(Array.isArray(value) ? value.join(", ") : value ?? "", sourceStrings, field) : [],
      flagsAcknowledged: false,
      status: changed ? "proposed" : "unchanged",
      error: null,
      editedAt: null,
      decidedAt: null,
      publishedAt: null,
      rolledBackAt: null,
    });
  }

  const altEntries = Object.entries(suggestions.altTexts ?? {});
  for (const [indexRaw, alt] of altEntries) {
    const index = Number.parseInt(indexRaw, 10);
    const media = snapshot.media[index];
    if (!Number.isFinite(index) || !media) continue;
    const original = media.alt;
    const trimmed = alt.slice(0, FIELD_LIMITS.altText);
    const changed = trimmed !== original;
    rows.push({
      shop: args.shop,
      field: "altText",
      mediaUrl: media.url,
      originalValue: (original ?? "") as Prisma.InputJsonValue,
      proposedValue: (changed ? trimmed : original ?? "") as Prisma.InputJsonValue,
      currentValue: (original ?? "") as Prisma.InputJsonValue,
      flags: changed ? scanText(trimmed, sourceStrings, "altText") : [],
      flagsAcknowledged: false,
      status: changed ? "proposed" : "unchanged",
      error: null,
      editedAt: null,
      decidedAt: null,
      publishedAt: null,
      rolledBackAt: null,
    });
  }

  // 4. Persist atomically: replace any previous proposals for this fix.
  await db.$transaction(async (tx) => {
    await tx.textFieldSuggestion.deleteMany({ where: { textFixId: fix.id, shop: args.shop, status: { in: ["proposed", "unchanged"] } } });
    if (rows.length > 0) {
      await tx.textFieldSuggestion.createMany({
        data: rows.map((r) => ({ ...r, textFixId: fix.id })) as unknown as Array<Prisma.TextFieldSuggestionCreateManyInput>,
      });
    }
    await tx.textFix.update({
      where: { id: fix.id },
      data: {
        status: "needs_review",
        sourceSnapshot: snapshot as unknown as Prisma.InputJsonObject,
        sourceUpdatedAt: new Date(snapshot.sourceUpdatedAt),
        error: null,
        failureStage: null,
      },
    });
  });
  if (suggestions.notes?.length) {
    logger.info("text fix provider notes", { shop: args.shop, fixId: fix.id, notes: suggestions.notes });
  }
  return { kind: "done" };
}

// ------------------------------------------------------- merchant decisions

export interface DecideFieldArgs {
  fixId: string;
  fieldId: string;
  decision: "approve" | "reject";
  editedValue?: string | null;
  acknowledgeFlags?: boolean;
}

function normalizeEditedValue(field: TextField, raw: string): { ok: true; value: string | string[] } | { ok: false; error: string } {
  const text = raw.trim();
  if (LIST_FIELDS.has(field)) {
    const tags = [...new Set(text.split(",").map((t) => t.trim()).filter((t) => t.length > 0))].map((t) => t.slice(0, FIELD_LIMITS.tags));
    if (tags.length > MAX_TAGS) return { ok: false, error: `At most ${MAX_TAGS} tags are allowed.` };
    return { ok: true, value: tags };
  }
  if (text.length > FIELD_LIMITS[field]) {
    return { ok: false, error: `${field} is longer than the ${FIELD_LIMITS[field]} character limit.` };
  }
  return { ok: true, value: text };
}

/**
 * The merchant decision on one field: approve (optionally after editing the
 * proposal), or reject. Approving a flagged proposal requires explicit
 * acknowledgement; merchant-edited text is re-scanned and acknowledged
 * implicitly when clean.
 */
export async function decideTextField(
  deps: Pick<TextFixDeps, "db">,
  shop: string,
  args: DecideFieldArgs,
): Promise<TextActionResult> {
  const db = deps.db ?? dbDefault;
  const row = await db.textFieldSuggestion.findFirst({ where: { id: args.fieldId, shop } });
  if (!row) return { ok: false, error: "Field not found for this shop." };
  const fix = await db.textFix.findFirst({ where: { id: row.textFixId, shop } });
  if (!fix) return { ok: false, error: "Fix not found for this shop." };
  if (["published", "rolled_back", "rollback_conflict"].includes(row.status)) {
    return { ok: false, error: "This field has already been published — roll the batch back first to change it." };
  }
  if (["queued", "generating", "queued_publish", "publishing"].includes(fix.status)) {
    return { ok: false, error: "This fix is still processing. Wait for it to finish." };
  }

  const now = new Date();
  if (args.decision === "reject") {
    const flags = asFlagArray(row.flags);
    await db.textFieldSuggestion.update({
      where: { id: row.id },
      data: { status: "rejected", decidedAt: now, error: null },
    });
    await trackEvent({
      shop,
      event: "rejection",
      properties: {
        field: row.field,
        reasonCode: flags.length > 0 ? flags[0].code : "merchant_decision",
      },
      db,
    });
    return { ok: true, message: "Rejected. Nothing from this field will be published." };
  }

  // approve
  if (row.status === "unchanged") {
    return { ok: false, error: "This field has no proposed change." };
  }
  let value = row.proposedValue as FieldValue;
  let flags = asFlagArray(row.flags);
  let acknowledged = row.flagsAcknowledged;
  let edited = false;
  if (typeof args.editedValue === "string") {
    const normalized = normalizeEditedValue(row.field as TextField, args.editedValue);
    if (!normalized.ok) return { ok: false, error: normalized.error };
    // The textarea always submits; only count it as an edit when the merchant
    // actually changed the wording (order-insensitive for tag lists).
    let changedByMerchant: boolean;
    if (Array.isArray(normalized.value) && Array.isArray(value)) {
      const next = normalized.value as string[];
      const prev = value as string[];
      changedByMerchant = next.length !== prev.length || next.some((t) => !prev.includes(t));
    } else if (Array.isArray(normalized.value)) {
      changedByMerchant = true;
    } else {
      changedByMerchant = normalized.value !== (value ?? "");
    }
    if (changedByMerchant) {
      const snapshot = parseSnapshot(fix.sourceSnapshot);
      const sourceStrings = snapshot
        ? [snapshot.title, snapshot.description ?? "", snapshot.productType ?? "", snapshot.vendor ?? "", snapshot.tags.join(", "), snapshot.seoTitle ?? "", snapshot.seoDescription ?? "", ...snapshot.media.map((m) => m.alt ?? "")]
        : [];
      value = normalized.value;
      flags = scanText(Array.isArray(value) ? value.join(", ") : value, sourceStrings, row.field as TextField);
      acknowledged = flags.length === 0; // the merchant wrote it themselves
      edited = true;
    }
  }
  if (flags.length > 0 && !acknowledged && !args.acknowledgeFlags) {
    return {
      ok: false,
      error: `This suggestion may contain an unsupported claim (${flags.map((f) => f.term).join(", ")}). Review the highlighted terms and confirm you have verified them.`,
    };
  }
  await db.textFieldSuggestion.update({
    where: { id: row.id },
    data: {
      status: "approved",
      decidedAt: now,
      error: null,
      ...(edited ? { proposedValue: value as Prisma.InputJsonValue, editedAt: now, flags: flags as unknown as Prisma.InputJsonArray } : {}),
      ...(flags.length > 0 && args.acknowledgeFlags ? { flagsAcknowledged: true } : {}),
      currentValue: value as Prisma.InputJsonValue,
    },
  });
  return { ok: true, message: "Approved. It will be published when you publish the batch." };
}

// -------------------------------------------------------------------- publish

/** Enqueue publish jobs for every fix in the batch with at least one approved field. */
export async function publishTextFixBatch(
  deps: Pick<TextFixDeps, "db"> & { enqueue: (fixId: string) => Promise<unknown> },
  shop: string,
  batchId: string,
): Promise<TextActionResult> {
  const db = deps.db ?? dbDefault;
  const batch = await db.textFixBatch.findFirst({ where: { id: batchId, shop } });
  if (!batch) return { ok: false, error: "Batch not found for this shop." };
  if (batch.rolledBackAt) {
    return { ok: false, error: "This batch was already rolled back. Create a new batch to apply changes again." };
  }
  const fixes = await db.textFix.findMany({ where: { shop, batchId, status: { in: ["needs_review", "failed", "partially_published"] } } });
  const candidates: TextFix[] = [];
  for (const fix of fixes) {
    const approved = await db.textFieldSuggestion.count({ where: { shop, textFixId: fix.id, status: "approved" } });
    if (approved > 0) candidates.push(fix);
  }
  if (candidates.length === 0) {
    return { ok: false, error: "Nothing to publish: approve at least one field first." };
  }

  const now = new Date();
  let enqueued = 0;
  let failed = 0;
  for (const fix of candidates) {
    await db.textFix.update({ where: { id: fix.id }, data: { status: "queued_publish", publishEnqueuedAt: now, error: null, failureStage: null } });
    try {
      await deps.enqueue(fix.id);
      enqueued++;
    } catch (error) {
      failed++;
      await db.textFix.update({
        where: { id: fix.id },
        data: { status: "failed", failureStage: "publish", error: `Could not queue the publish job: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000) },
      });
    }
  }
  await db.textFixBatch.update({ where: { id: batch.id }, data: { status: enqueued > 0 ? "publishing" : batch.status } });
  const message = enqueued > 0
    ? `Publishing approved fields for ${enqueued} product${enqueued === 1 ? "" : "s"} through the job queue.${failed > 0 ? ` ${failed} could not be queued and are marked failed.` : ""}`
    : "No publish jobs could be queued. Try again.";
  return { ok: enqueued > 0, enqueued, skipped: fixes.length - candidates.length, message, ...(enqueued === 0 ? { error: message } : {}) };
}

/**
 * Publish one product fix's approved fields. Guarded: only fields in
 * `approved` state are written, fields that drifted in Shopify are skipped,
 * and every write is limited to text fields. Called by the queue worker.
 */
export async function runTextPublish(
  deps: TextFixDeps,
  args: { shop: string; fixId: string },
  ctx: { attempt: number } = { attempt: 0 },
): Promise<GenerateOutcome> {
  const db = deps.db ?? dbDefault;
  const fix = await db.textFix.findFirst({ where: { id: args.fixId, shop: args.shop } });
  if (!fix) return { kind: "done" };
  if (!["queued_publish", "publishing"].includes(fix.status)) return { kind: "done" };
  const claimed = await db.textFix.updateMany({
    where: { id: fix.id, shop: args.shop, status: "queued_publish" },
    data: { status: "publishing", error: null, failureStage: null },
  });
  if (claimed.count === 0) return { kind: "done" };

  const revert = async (data: Prisma.TextFixUpdateInput = {}) => {
    await db.textFix.update({ where: { id: fix.id }, data: { status: "needs_review", ...data } });
  };
  const fail = async (message: string) => {
    await db.textFix.update({
      where: { id: fix.id },
      data: { status: "failed", failureStage: "publish", error: message.slice(0, 2000) },
    });
  };

  const approved = await db.textFieldSuggestion.findMany({ where: { shop: args.shop, textFixId: fix.id, status: "approved" }, orderBy: { createdAt: "asc" } });
  if (approved.length === 0) {
    await revert();
    return { kind: "done" };
  }

  // 1. Live state; per-field drift check against the original snapshot.
  let live: ProductTextState;
  try {
    live = await fetchProductTextState(deps.admin, fix.productId);
  } catch (error) {
    if (error instanceof ProductTextNotFoundError) {
      await fail(error.message);
      return { kind: "done" };
    }
    await revert({ error: `Could not read the product from Shopify: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000) });
    return { kind: "done" };
  }

  const drifted: TextFieldSuggestion[] = [];
  const toWrite: TextFieldSuggestion[] = [];
  for (const row of approved) {
    const field = row.field as TextField;
    const mediaIndex = field === "altText" ? live.media.findIndex((m) => m.url === row.mediaUrl) : -1;
    if (field === "altText" && mediaIndex < 0) {
      await db.textFieldSuggestion.update({
        where: { id: row.id },
        data: {
          status: "proposed",
          error: "The image this alt text belongs to is no longer on the product. Regenerate the fix to pick up the current images.",
        },
      });
      continue;
    }
    const liveValue = liveValueFor(live, field, mediaIndex);
    // Alt text uses "" (not null) as the "missing" representation so JSON
    // comparisons stay stable between the snapshot and live state.
    const normalizedLive = field === "altText" ? (liveValue ?? "") : liveValue;
    const original = row.originalValue as FieldValue;
    if (!valuesEqual(normalizedLive, original)) {
      await db.textFieldSuggestion.update({
        where: { id: row.id },
        data: {
          status: "proposed",
          error: "This field was edited in Shopify after the fix was generated, so the proposal is out of date. Its latest wording was kept — start a new fix to rework it.",
        },
      });
      drifted.push(row);
      continue;
    }
    toWrite.push(row);
  }

  if (toWrite.length === 0) {
    await revert({ error: drifted.length > 0 ? "The product changed in Shopify after the fix was generated. Re-approve the affected fields." : "No fields were ready to publish." });
    await refreshBatchStatus(db, args.shop, fix.batchId);
    return { kind: "done" };
  }

  // 2. Scalar fields in one productSet (title/description/SEO/type/vendor/tags only).
  const scalars = toWrite.filter((r) => r.field !== "altText");
  const alts = toWrite.filter((r) => r.field === "altText");
  const written: TextFieldSuggestion[] = [];
  const writeErrors: string[] = [];
  try {
    if (scalars.length > 0) {
      const values: Partial<Record<TextField, string | string[]>> = {};
      for (const row of scalars) values[row.field as TextField] = row.proposedValue as string | string[];
      await applyProductText(deps.admin, fix.productId, values);
      written.push(...scalars);
      for (const row of scalars) {
        await db.textFieldSuggestion.update({ where: { id: row.id }, data: { error: null } });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const row of scalars) {
      await db.textFieldSuggestion.update({ where: { id: row.id }, data: { error: message.slice(0, 2000) } });
    }
    writeErrors.push(message);
  }

  // 3. Alt text one media item at a time (per-field failure reporting).
  for (const row of alts) {
    const media = live.media.find((m) => m.url === row.mediaUrl);
    if (!media) continue; // handled by the drift check above
    try {
      await applyMediaAlt(deps.admin, media.id, String(row.proposedValue ?? ""));
      written.push(row);
      await db.textFieldSuggestion.update({ where: { id: row.id }, data: { error: null } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.textFieldSuggestion.update({ where: { id: row.id }, data: { error: message.slice(0, 2000) } });
      writeErrors.push(message);
    }
  }

  // 4. Verify every field that was actually written now holds the approved value.
  let verified: ProductTextState | null = null;
  try {
    verified = await fetchProductTextState(deps.admin, fix.productId);
  } catch {
    verified = null;
  }
  const now = new Date();
  let publishedCount = 0;
  for (const row of written) {
    const field = row.field as TextField;
    const mediaIndex = verified && field === "altText" ? verified.media.findIndex((m) => m.url === row.mediaUrl) : -1;
    const actual = verified ? liveValueFor(verified, field, mediaIndex) : null;
    const expected = row.proposedValue as FieldValue;
    if (verified && valuesEqual(actual, expected)) {
      await db.textFieldSuggestion.update({
        where: { id: row.id },
        data: { status: "published", publishedAt: now, error: null },
      });
      publishedCount++;
    } else if (!verified) {
      // Shopify accepted the writes but we could not re-read to confirm.
      await db.textFieldSuggestion.update({
        where: { id: row.id },
        data: { status: "published", publishedAt: now, error: "Published, but the verification re-read failed — check the product in Shopify." },
      });
      publishedCount++;
    } else {
      await db.textFieldSuggestion.update({
        where: { id: row.id },
        data: { error: "Shopify stored a different value than the approved one — check this field on the product." },
      });
    }
  }

  // 5. Fix status: per-product failure reporting.
  const failedCount = writeErrors.length + (written.length - publishedCount);
  if (failedCount === 0) {
    await db.textFix.update({
      where: { id: fix.id },
      data: { status: "published", publishedAt: now, error: null, failureStage: null },
    });
    // Track first publish only once per shop.
    const hasPublish = await db.analyticsEvent.count({
      where: { shop: args.shop, event: "first_publish" },
    });
    if (hasPublish === 0 && publishedCount > 0) {
      await trackEvent({
        shop: args.shop,
        event: "first_publish",
        properties: { type: "text" },
        db,
      });
    }
  } else if (publishedCount > 0) {
    await db.textFix.update({
      where: { id: fix.id },
      data: {
        status: "partially_published",
        publishedAt: now,
        error: `${failedCount} field${failedCount === 1 ? "" : "s"} could not be published${writeErrors[0] ? `: ${writeErrors[0]}` : "."} Retry from the batch page.`,
      },
    });
  } else {
    await fail(writeErrors[0] ?? "Publishing failed before any field was written.");
  }
  await refreshBatchStatus(db, args.shop, fix.batchId);
  logger.info("text fix publish finished", {
    shop: args.shop,
    fixId: fix.id,
    published: publishedCount,
    failed: failedCount,
    drifted: drifted.length,
    attempt: ctx.attempt,
  });
  return { kind: "done" };
}

// -------------------------------------------------------------------- rollback

/**
 * One-click rollback for a batch: every published field is restored to the
 * original value. Fields that were changed in Shopify after publishing are
 * marked as conflicts and never overwritten. Prices, inventory and handles
 * are not part of any payload, so rollback cannot touch them.
 */
export async function rollbackTextFixBatch(
  deps: TextFixDeps,
  shop: string,
  batchId: string,
): Promise<TextActionResult> {
  const db = deps.db ?? dbDefault;
  const batch = await db.textFixBatch.findFirst({ where: { id: batchId, shop } });
  if (!batch) return { ok: false, error: "Batch not found for this shop." };
  if (batch.rolledBackAt) return { ok: false, error: "This batch was already rolled back." };
  const fixes = await db.textFix.findMany({ where: { shop, batchId, status: { in: ["published", "partially_published", "failed"] } } });

  let restored = 0;
  let conflicts = 0;
  let failedProducts = 0;
  const problems: string[] = [];
  for (const fix of fixes) {
    const publishedFields = await db.textFieldSuggestion.findMany({ where: { shop, textFixId: fix.id, status: "published" } });
    if (publishedFields.length === 0) continue;
    let live: ProductTextState | null = null;
    try {
      live = await fetchProductTextState(deps.admin, fix.productId);
    } catch (error) {
      if (error instanceof ProductTextNotFoundError) {
        await db.textFix.update({ where: { id: fix.id }, data: { status: "failed", failureStage: "publish", error: error.message.slice(0, 2000) } });
        failedProducts++;
        continue;
      }
      throw error;
    }

    const restorable: TextFieldSuggestion[] = [];
    for (const row of publishedFields) {
      const field = row.field as TextField;
      const mediaIndex = live && field === "altText" ? live.media.findIndex((m) => m.url === row.mediaUrl) : -1;
      const liveValue = live ? liveValueFor(live, field, mediaIndex) : null;
      const normalizedLive = field === "altText" ? (liveValue ?? "") : liveValue;
      if (!valuesEqual(normalizedLive, row.proposedValue as FieldValue)) {
        conflicts++;
        await db.textFieldSuggestion.update({
          where: { id: row.id },
          data: {
            status: "rollback_conflict",
            error: "This field was changed after publishing (by you or in Shopify), so it was not overwritten. Restore it manually if needed.",
          },
        });
        continue;
      }
      restorable.push(row);
    }

    let productError: string | null = null;
    try {
      const scalars = restorable.filter((r) => r.field !== "altText");
      if (scalars.length > 0) {
        const values: Partial<Record<TextField, string | string[]>> = {};
        for (const row of scalars) values[row.field as TextField] = row.originalValue as string | string[];
        await applyProductText(deps.admin, fix.productId, values);
      }
      for (const row of restorable.filter((r) => r.field === "altText")) {
        const media = live?.media.find((m) => m.url === row.mediaUrl);
        if (!media) continue;
        await applyMediaAlt(deps.admin, media.id, String(row.originalValue ?? ""));
      }
    } catch (error) {
      productError = error instanceof Error ? error.message : String(error);
      problems.push(`${fix.productTitle}: ${productError}`);
    }

    const now = new Date();
    if (!productError) {
      for (const row of restorable) {
        await db.textFieldSuggestion.update({ where: { id: row.id }, data: { status: "rolled_back", rolledBackAt: now, error: null } });
        restored++;
      }
      const hasConflict = publishedFields.some((r) => restorable.every((rr) => rr.id !== r.id));
      await db.textFix.update({
        where: { id: fix.id },
        data: { status: hasConflict ? "partially_rolled_back" : "rolled_back", rolledBackAt: now, error: null },
      });
    } else {
      await db.textFix.update({
        where: { id: fix.id },
        data: { status: "partially_rolled_back", rolledBackAt: now, error: `Rollback failed partway: ${productError.slice(0, 1500)}` },
      });
      failedProducts++;
    }
  }

  const now = new Date();
  const allRestored = conflicts === 0 && failedProducts === 0;
  await db.textFixBatch.update({
    where: { id: batch.id },
    data: { rolledBackAt: now, status: allRestored ? "rolled_back" : "partially_rolled_back" },
  });
  logger.info("text fix batch rolled back", { shop, batchId, restored, conflicts, failedProducts });
  await trackEvent({ shop, event: "rollback", properties: { type: "text", fieldCount: restored }, db });

  const parts = [`Rolled back ${restored} field${restored === 1 ? "" : "s"} to their original values.`];
  if (conflicts > 0) parts.push(`${conflicts} were changed after publishing and were left untouched (marked as conflicts).`);
  if (failedProducts > 0) parts.push(`${failedProducts} product${failedProducts === 1 ? "" : "s"} failed to roll back${problems[0] ? `: ${problems[0]}` : "."}`);
  return { ok: true, message: parts.join(" ") };
}

// ------------------------------------------------------------------ status roll-up

/** Derive the batch status from its fixes. */
export async function refreshBatchStatus(db: Db, shop: string, batchId: string): Promise<string> {
  const batch = await db.textFixBatch.findFirst({ where: { id: batchId, shop } });
  if (!batch) return "generating";
  const fixes = await db.textFix.findMany({ where: { shop, batchId }, select: { status: true } });
  const statuses = new Set(fixes.map((f) => f.status));
  const status = deriveBatchStatus(statuses, batch.rolledBackAt !== null);
  if (status !== batch.status) {
    await db.textFixBatch.update({ where: { id: batchId }, data: { status } });
  }
  return status;
}

export function deriveBatchStatus(fixStatuses: Iterable<string>, rolledBack: boolean): string {
  const statuses = new Set(fixStatuses);
  if (statuses.size === 0) return "generating";
  if (["queued", "generating"].some((s) => statuses.has(s))) return "generating";
  if (["queued_publish", "publishing"].some((s) => statuses.has(s))) return "publishing";
  if (rolledBack) {
    return [...statuses].every((s) => s === "rolled_back") ? "rolled_back" : "partially_rolled_back";
  }
  const publishedCount = [...statuses].filter((s) => s === "published" || s === "partially_published").length;
  const failedCount = [...statuses].filter((s) => s === "failed").length;
  const reviewCount = [...statuses].filter((s) => s === "needs_review" || s === "rolled_back" || s === "partially_rolled_back").length;
  if (publishedCount > 0 && failedCount === 0 && reviewCount === 0) return "published";
  if (publishedCount > 0) return "partially_published";
  if (failedCount > 0 && reviewCount === 0) return "failed";
  return "review";
}

/** Permanently fail one fix (max retries or permanent error) and refund quota for generate failures. */
export async function markTextFixFailed(
  db: Db,
  shop: string,
  fixId: string,
  stage: "generate" | "publish",
  message: string,
): Promise<void> {
  const fix = await db.textFix.findFirst({ where: { id: fixId, shop } });
  if (!fix) return;
  await db.textFix.update({
    where: { id: fix.id },
    data: { status: "failed", failureStage: stage, error: message.slice(0, 2000) },
  });
  if (stage === "generate") {
    await refundQuota(db, shop, fix.id, fix.quotaRefundedAt);
  }
  await refreshBatchStatus(db, shop, fix.batchId);
  logger.warn("text fix failed", { shop, fixId, stage, error: message.slice(0, 300) });
}

export { SuggestionFormatError };
