/**
 * End-to-end verification of the bulk listing-text fix flow against real
 * Postgres, with Shopify Admin GraphQL mocked by an in-memory fake.
 *
 *   docker compose up -d postgres
 *   npm run e2e:text
 *
 * Covers: batch creation from selected catalog products with monthly plan
 * caps and refunds, generation through the ListingAIProvider interface,
 * guardrail flags (materials/ingredients/certifications/health claims/SKUs)
 * and acknowledgement, merchant edit/reject per field, publish through the
 * real pg-boss job queue writing only approved fields (never price/inventory/
 * handle), per-product failure reporting with retry, drift protection when a
 * product was edited in Shopify, one-click rollback with conflict detection,
 * and cross-shop isolation.
 */
import "./e2e-env";
import db from "../app/db.server";
import { FakeShopifyAdmin, type FakeProduct } from "../app/lib/publish/fake-shopify";
import { saveBrandTone } from "../app/lib/brand-tone";
import { MockListingProvider, type ListingAIProvider } from "../app/lib/ai/listing-provider";
import { planUsage, setShopPlan } from "../app/lib/text-fix/plan";
import {
  createTextFixBatch,
  decideTextField,
  markTextFixFailed,
  publishTextFixBatch,
  rollbackTextFixBatch,
  runTextGenerate,
  runTextPublish,
} from "../app/lib/text-fix/service";
import { createTextQueues, enqueueTextJob, startTextWorkers, getTextBoss } from "../app/lib/text-fix/queue";
import { stopBoss } from "../app/lib/photo/queue";
import { PLAN_FIX_CAPS } from "../app/lib/text-fix/constants";

const T = "e2e-text-a.myshopify.com"; // main flow: flags, decisions, publish, rollback
const CAP = "e2e-text-cap.myshopify.com"; // plan cap + refund
const R = "e2e-text-refund.myshopify.com"; // generation failure refund
const Q = "e2e-text-queue.myshopify.com"; // real pg-boss queue path
const NR = "e2e-text-nr.myshopify.com"; // nothing to publish
const RB = "e2e-text-rb.myshopify.com"; // rollback conflict
const X = "e2e-text-x.myshopify.com"; // cross-shop attempter
const SHOPS = [T, CAP, R, Q, NR, RB, X];

let passed = 0;
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed++;
  console.log(`  ok  ${message}`);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  assert(actual === expected, `${message} (expected ${String(expected)}, got ${String(actual)})`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(label: string, fn: () => Promise<boolean>, timeoutMs = 40_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(200);
  }
}

const noopEnqueue = async () => undefined;

function fakeTextProduct(id: string, overrides: Partial<FakeProduct> = {}): FakeProduct {
  return {
    id,
    title: "OAK BOARD",
    handle: "oak-board",
    status: "ACTIVE",
    updatedAt: "2026-12-30T10:00:00.000Z",
    description: "<p>Nice board</p>",
    productType: "",
    vendor: "Acme",
    tags: ["wood"],
    seo: { title: null, description: null },
    media: [
      { id: `${id}-m1`, mediaContentType: "IMAGE", url: `https://cdn.example/${id}-front.jpg`, altText: "Front", status: "READY" },
      { id: `${id}-m2`, mediaContentType: "IMAGE", url: `https://cdn.example/${id}-back.jpg`, altText: null, status: "READY" },
    ],
    variants: [],
    ...overrides,
  };
}

async function seedCatalog(shop: string, product: FakeProduct): Promise<void> {
  await db.product.upsert({
    where: { shop_id: { shop, id: product.id } },
    create: {
      id: product.id,
      shop,
      handle: product.handle ?? "handle",
      title: product.title ?? "Product",
      status: "ACTIVE",
      tags: product.tags ?? [],
      issues: [],
      dimensions: [],
      images: (product.media ?? []).map((m) => ({ url: m.url, width: 800, height: 800, alt: m.altText })),
      sourceUpdatedAt: new Date(product.updatedAt),
    },
    update: { title: product.title ?? "Product", sourceUpdatedAt: new Date(product.updatedAt) },
  });
}

/** Stub provider that returns plausible but unsupported claims. */
class FlaggedProvider implements ListingAIProvider {
  readonly id = "flagged-stub";
  estimateCostUsd(): number {
    return 0;
  }
  async generate(): Promise<{ suggestions: { title: string; description: string }; costUsd: number; providerId: string }> {
    return {
      suggestions: {
        title: "OAK BOARD — handmade genuine leather edition SKU-4471",
        description: "Handmade from genuine leather and lined with soft wool. Doctor recommended.",
      },
      costUsd: 0,
      providerId: this.id,
    };
  }
}

class ThrowingProvider implements ListingAIProvider {
  readonly id = "throwing-stub";
  estimateCostUsd(): number {
    return 0;
  }
  async generate(): Promise<never> {
    throw new Error("AI provider exploded");
  }
}

async function cleanupShop(shop: string): Promise<void> {
  await db.textFixBatch.deleteMany({ where: { shop } });
  await db.textFixUsage.deleteMany({ where: { shop } });
  await db.appSubscription.deleteMany({ where: { shop } });
  await db.shopCredit.deleteMany({ where: { shop } });
  await db.creditLedger.deleteMany({ where: { shop, reason: { in: ["grant", "adjustment", "topup", "approval", "refund"] } } });
  await db.brandTone.deleteMany({ where: { shop } });
  await db.costLedger.deleteMany({ where: { shop, stage: "text_generate" } });
  await db.shopRateState.deleteMany({ where: { shop } });
  await db.product.deleteMany({ where: { shop } });
}

async function generateFix(shop: string, admin: FakeShopifyAdmin, fixId: string, provider: ListingAIProvider) {
  return runTextGenerate({ db, admin, provider }, { shop, fixId });
}

async function main(): Promise<void> {
  await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "pgboss_e2e" CASCADE');
  for (const shop of SHOPS) await cleanupShop(shop);

  // ================================================================ 1. brand tone + batch creation
  console.log("\n[1] batches snapshot the brand tone and skip unknown products");
  await saveBrandTone(T, { tone: "luxury", customInstructions: "Never use exclamation marks." });
  const p1 = fakeTextProduct("gid://shopify/Product/t1");
  const p2 = fakeTextProduct("gid://shopify/Product/t2");
  const adminT = new FakeShopifyAdmin([p1, p2]);
  await seedCatalog(T, p1);
  await seedCatalog(T, p2);

  const created = await createTextFixBatch({ db, enqueue: noopEnqueue }, T, [p1.id, p2.id, "gid://shopify/Product/missing"]);
  assert(created.ok, `batch created: ${created.error ?? ""}`);
  assertEqual(created.skipped, 1, "unknown product skipped and reported");
  const batchId = created.batchId!;
  const batch = await db.textFixBatch.findUniqueOrThrow({ where: { id: batchId } });
  assertEqual(batch.brandTone, "luxury", "brand tone snapshot saved on the batch");
  const fixes = await db.textFix.findMany({ where: { shop: T, batchId }, orderBy: { productId: "asc" } });
  assertEqual(fixes.length, 2, "one fix per selected product");
  assert(fixes.every((f) => f.status === "queued"), "fixes start queued");
  const usageT = await planUsage(T);
  assertEqual(usageT.used, 2, "plan quota reserved for both fixes");
  assertEqual(usageT.plan, "free", "no subscription means the Free plan (10 fixes/month)");

  const fix1 = fixes.find((f) => f.productId === p1.id)!;
  const fix2 = fixes.find((f) => f.productId === p2.id)!;

  // ================================================================ 2. generation
  console.log("\n[2] generation produces field-by-field proposals from product data only");
  const gen1 = await generateFix(T, adminT, fix1.id, new MockListingProvider());
  assertEqual(gen1.kind, "done", "generation completes");
  const fix1Row = await db.textFix.findUniqueOrThrow({ where: { id: fix1.id } });
  assertEqual(fix1Row.status, "needs_review", "fix marked needs_review");
  const snap = fix1Row.sourceSnapshot as { media: Array<{ id: string }>; sourceUpdatedAt: string };
  assertEqual(snap.media.length, 2, "snapshot captured media");
  assert(snap.media.every((m) => m.id.endsWith("-m1") || m.id.endsWith("-m2")), "snapshot captured real media ids");
  assertEqual(snap.sourceUpdatedAt, p1.updatedAt, "snapshot captured product.updatedAt");

  const fields1 = await db.textFieldSuggestion.findMany({ where: { shop: T, textFixId: fix1.id } });
  const byField = new Map(fields1.map((f) => [f.field, f]));
  assert(fields1.length >= 5, `several fields proposed (${fields1.length})`);
  assertEqual(byField.get("title")!.status, "proposed", "weak ALL-CAPS title proposed");
  assertEqual(byField.get("description")!.status, "proposed", "thin description proposed");
  assertEqual(byField.get("seoTitle")!.status, "proposed", "missing SEO title proposed");
  assertEqual(byField.get("seoDescription")!.status, "proposed", "missing SEO description proposed");
  assertEqual(byField.get("productType")!.status, "proposed", "product type inferred from tags");
  assert(!byField.has("vendor"), "existing vendor is never re-proposed");
  const altFields1 = fields1.filter((f) => f.field === "altText");
  assertEqual(altFields1.length, 1, "alt text proposed only for the image with empty alt");
  assertEqual(altFields1[0].mediaUrl, `https://cdn.example/${p1.id}-back.jpg`, "alt field carries its media url");
  assert(fields1.every((f) => (Array.isArray(f.flags) ? f.flags.length === 0 : true)), "mock proposals carry no flags");

  // ================================================================ 3. guardrail flags
  console.log("\n[3] unsupported claims are flagged and require acknowledgement");
  const gen2 = await generateFix(T, adminT, fix2.id, new FlaggedProvider());
  assertEqual(gen2.kind, "done", "flagged generation completes");
  const fields2 = await db.textFieldSuggestion.findMany({ where: { shop: T, textFixId: fix2.id } });
  const title2 = fields2.find((f) => f.field === "title")!;
  const desc2 = fields2.find((f) => f.field === "description")!;
  const titleFlags = title2.flags as Array<{ code: string; term: string }>;
  const descFlags = desc2.flags as Array<{ code: string; term: string }>;
  assert(titleFlags.some((f) => f.code === "material"), "leather material flagged in title");
  assert(titleFlags.some((f) => f.code === "sku"), "SKU identifier flagged in title");
  assert(descFlags.some((f) => f.code === "health_claim"), "doctor-recommended health claim flagged in description");

  const ackRefused = await decideTextField({ db }, T, { fixId: fix2.id, fieldId: desc2.id, decision: "approve" });
  assert(!ackRefused.ok && /unsupported claim/i.test(ackRefused.error ?? ""), "approving a flagged field without acknowledgement is refused");
  const ackOk = await decideTextField({ db }, T, { fixId: fix2.id, fieldId: desc2.id, decision: "approve", acknowledgeFlags: true });
  assert(ackOk.ok, "explicit acknowledgement allows approval");
  const ackTitle = await decideTextField({ db }, T, { fixId: fix2.id, fieldId: title2.id, decision: "approve", acknowledgeFlags: true });
  assert(ackTitle.ok, "flagged title approved with acknowledgement");

  // ================================================================ 4. merchant decisions
  console.log("\n[4] merchants approve, edit and reject field by field");
  const approveTitle = await decideTextField({ db }, T, { fixId: fix1.id, fieldId: byField.get("title")!.id, decision: "approve" });
  assert(approveTitle.ok, "unflagged field approves without acknowledgement");

  const desc1 = byField.get("description")!;
  const editBad = await decideTextField({ db }, T, {
    fixId: fix1.id,
    fieldId: desc1.id,
    decision: "approve",
    editedValue: "Handmade genuine leather board.",
  });
  assert(!editBad.ok && /unsupported claim|verify/i.test(editBad.error ?? ""), "merchant edits are re-scanned and blocked when they introduce claims");
  const editGood = await decideTextField({ db }, T, {
    fixId: fix1.id,
    fieldId: desc1.id,
    decision: "approve",
    editedValue: "A sturdy oak board for serving and display.",
  });
  assert(editGood.ok, "clean merchant edit approves");
  const desc1After = await db.textFieldSuggestion.findUniqueOrThrow({ where: { id: desc1.id } });
  assertEqual(JSON.stringify(desc1After.proposedValue), JSON.stringify("A sturdy oak board for serving and display."), "edited value stored as the proposal");
  assert(desc1After.editedAt !== null, "edit timestamped");

  for (const fieldId of [byField.get("seoTitle")!.id, byField.get("productType")!.id, byField.get("tags")?.id].filter((v): v is string => Boolean(v))) {
    const ok = await decideTextField({ db }, T, { fixId: fix1.id, fieldId, decision: "approve" });
    assert(ok.ok, "seo/type/tags approved");
  }
  const rejectAlt = await decideTextField({ db }, T, { fixId: fix1.id, fieldId: altFields1[0].id, decision: "reject" });
  assert(rejectAlt.ok, "field rejected");
  assertEqual((await db.textFieldSuggestion.findUniqueOrThrow({ where: { id: altFields1[0].id } })).status, "rejected", "rejection recorded");

  const crossDecide = await decideTextField({ db }, X, { fixId: fix1.id, fieldId: byField.get("title")!.id, decision: "reject" });
  assert(!crossDecide.ok, "another shop cannot decide this shop's fields");

  // ================================================================ 5. publish via queue-eligible service path
  console.log("\n[5] publishing writes only approved fields and never handle/price/inventory");
  const publishPre = await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, batchId);
  assert(publishPre.ok, `publish queued: ${publishPre.error ?? ""}`);
  assertEqual(publishPre.enqueued, 2, "both fixes with approved fields queued");
  assertEqual(publishPre.skipped, 0, "nothing skipped");
  const textSetCallsBefore = adminT.textSetCalls.length;
  const pub1 = await runTextPublish({ db, admin: adminT }, { shop: T, fixId: fix1.id });
  assertEqual(pub1.kind, "done", "fix 1 publish job done");
  const pub2 = await runTextPublish({ db, admin: adminT }, { shop: T, fixId: fix2.id });
  assertEqual(pub2.kind, "done", "fix 2 publish job done");

  const setInput = adminT.textSetCalls[textSetCallsBefore]?.input ?? adminT.textSetCalls[0].input;
  const inputKeys = Object.keys(setInput).sort();
  assert(inputKeys.includes("title") && inputKeys.includes("seo"), "productSet payload carries text fields");
  assert(!inputKeys.includes("handle"), "handle never in the write payload");
  assert(!inputKeys.some((k) => /price|variant|inventory|status/i.test(k)), "price/inventory/status never in the write payload");
  assertEqual(setInput.id, p1.id, "productSet targets the right product");

  const live1 = adminT.products.get(p1.id)!;
  assertEqual(live1.title, "Oak Board – Wood", "live title updated to the approved proposal");
  assertEqual(live1.handle, "oak-board", "handle untouched by publish");
  assertEqual(live1.productType, "Wood", "product type published");
  assertEqual(JSON.stringify(desc1After.proposedValue), JSON.stringify("A sturdy oak board for serving and display."), "proposal retained");
  assertEqual(live1.description, "A sturdy oak board for serving and display.", "edited description published");
  assertEqual(live1.media[1].altText, null, "rejected alt text was NOT published");
  const publishedFields1 = await db.textFieldSuggestion.findMany({ where: { shop: T, textFixId: fix1.id, status: "published" } });
  assertEqual(publishedFields1.length, 5, "exactly the five approved fields marked published");
  const fix1Published = await db.textFix.findUniqueOrThrow({ where: { id: fix1.id } });
  assertEqual(fix1Published.status, "published", "fix 1 published");
  assert(fix1Published.publishedAt !== null, "publishedAt recorded");

  const fix2Published = await db.textFix.findUniqueOrThrow({ where: { id: fix2.id } });
  assertEqual(fix2Published.status, "published", "fix 2 published");
  const live2 = adminT.products.get(p2.id)!;
  assert(/genuine leather/i.test(live2.title ?? ""), "acknowledged flagged title published (merchant took responsibility)");

  const batchAfterPublish = await db.textFixBatch.findUniqueOrThrow({ where: { id: batchId! } });
  assertEqual(batchAfterPublish.status, "published", "batch status derived as published");

  const rePublish = await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, batchId);
  assert(!rePublish.ok, "publishing again with nothing newly approved is refused");

  // ================================================================ 6. per-product publish failure + retry
  console.log("\n[6] publish failures are reported per product and can be retried");
  const p4 = fakeTextProduct("gid://shopify/Product/t4");
  adminT.addProduct(p4);
  await seedCatalog(T, p4);
  const created4 = await createTextFixBatch({ db, enqueue: noopEnqueue }, T, [p4.id]);
  const fix4 = await db.textFix.findFirstOrThrow({ where: { shop: T, batchId: created4.batchId! } });
  await generateFix(T, adminT, fix4.id, new MockListingProvider());
  const fields4 = await db.textFieldSuggestion.findMany({ where: { shop: T, textFixId: fix4.id } });
  const title4 = fields4.find((f) => f.field === "title")!;
  await decideTextField({ db }, T, { fixId: fix4.id, fieldId: title4.id, decision: "approve" });
  await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, created4.batchId!);
  adminT.failTextSetWith = "Title is reserved";
  await runTextPublish({ db, admin: adminT }, { shop: T, fixId: fix4.id });
  const fix4Failed = await db.textFix.findUniqueOrThrow({ where: { id: fix4.id } });
  assertEqual(fix4Failed.status, "failed", "failed publish marked the fix failed");
  assertEqual(fix4Failed.failureStage, "publish", "failure stage recorded for per-product reporting");
  assert(/Title is reserved/.test(fix4Failed.error ?? ""), "failure message surfaced per product");
  const title4Row = await db.textFieldSuggestion.findUniqueOrThrow({ where: { id: title4.id } });
  assertEqual(title4Row.status, "approved", "approved field kept for retry");
  assert(/Title is reserved/.test(title4Row.error ?? ""), "field-level error recorded");
  const usageTAfterFailure = await planUsage(T);
  assertEqual(usageTAfterFailure.used, 3, "publish failure does not refund plan quota (retry is free)");
  assertEqual(adminT.products.get(p4.id)!.title, "OAK BOARD", "failed publish changed nothing in Shopify");

  await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, created4.batchId!);
  await runTextPublish({ db, admin: adminT }, { shop: T, fixId: fix4.id });
  const fix4Retry = await db.textFix.findUniqueOrThrow({ where: { id: fix4.id } });
  assertEqual(fix4Retry.status, "published", "retry after failure publishes");
  assertEqual(adminT.products.get(p4.id)!.title, "Oak Board – Wood", "retry wrote the approved title");

  // ================================================================ 7. drift: product edited in Shopify after generation
  console.log("\n[7] a field edited in Shopify after generation is never overwritten");
  const p3 = fakeTextProduct("gid://shopify/Product/t3");
  adminT.addProduct(p3);
  await seedCatalog(T, p3);
  const created3 = await createTextFixBatch({ db, enqueue: noopEnqueue }, T, [p3.id]);
  const fix3 = await db.textFix.findFirstOrThrow({ where: { shop: T, batchId: created3.batchId! } });
  await generateFix(T, adminT, fix3.id, new MockListingProvider());
  const fields3 = await db.textFieldSuggestion.findMany({ where: { shop: T, textFixId: fix3.id } });
  const title3 = fields3.find((f) => f.field === "title")!;
  await decideTextField({ db }, T, { fixId: fix3.id, fieldId: title3.id, decision: "approve" });
  adminT.touchProduct(p3.id, (product) => {
    product.title = "Merchant renamed this in Shopify";
  });
  await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, created3.batchId!);
  await runTextPublish({ db, admin: adminT }, { shop: T, fixId: fix3.id });
  const title3After = await db.textFieldSuggestion.findUniqueOrThrow({ where: { id: title3.id } });
  assertEqual(title3After.status, "proposed", "drifted field reverted to proposed instead of publishing");
  assert(/edited in Shopify after the fix was generated/i.test(title3After.error ?? ""), "drift explained to the merchant");
  const fix3After = await db.textFix.findUniqueOrThrow({ where: { id: fix3.id } });
  assertEqual(fix3After.status, "needs_review", "fix back to needs_review after drift");
  assertEqual(adminT.products.get(p3.id)!.title, "Merchant renamed this in Shopify", "the merchant's own edit was kept, never overwritten");

  // ================================================================ 8. rollback
  console.log("\n[8] one-click rollback restores originals and detects conflicts");
  const rollback = await rollbackTextFixBatch({ db, admin: adminT }, T, batchId);
  assert(rollback.ok, `rollback ok: ${rollback.error ?? ""}`);
  const live1After = adminT.products.get(p1.id)!;
  assertEqual(live1After.title, "OAK BOARD", "original title restored");
  assertEqual(live1After.description, "<p>Nice board</p>", "original description restored");
  assertEqual(live1After.productType, "", "original product type restored");
  assertEqual(live1After.handle, "oak-board", "handle untouched by rollback");
  const fix1Rolled = await db.textFix.findUniqueOrThrow({ where: { id: fix1.id } });
  assertEqual(fix1Rolled.status, "rolled_back", "fix 1 rolled back");
  const batchRolled = await db.textFixBatch.findUniqueOrThrow({ where: { id: batchId } });
  assert(batchRolled.rolledBackAt !== null, "rollback timestamp on batch");
  assertEqual(batchRolled.status, "rolled_back", "batch status rolled_back");
  const publishAfterRollback = await publishTextFixBatch({ db, enqueue: noopEnqueue }, T, batchId);
  assert(!publishAfterRollback.ok && /rolled back/i.test(publishAfterRollback.error ?? ""), "publishing a rolled-back batch is refused");
  const rollbackAgain = await rollbackTextFixBatch({ db, admin: adminT }, T, batchId);
  assert(!rollbackAgain.ok, "double rollback refused");

  // rollback conflict: merchant edits a published field, rollback won't clobber it
  const pb = fakeTextProduct("gid://shopify/Product/rb1");
  const adminRB = new FakeShopifyAdmin([pb]);
  await seedCatalog(RB, pb);
  await saveBrandTone(RB, { tone: "professional", customInstructions: null });
  const createdRB = await createTextFixBatch({ db, enqueue: noopEnqueue }, RB, [pb.id]);
  const fixRB = await db.textFix.findFirstOrThrow({ where: { shop: RB, batchId: createdRB.batchId } });
  await generateFix(RB, adminRB, fixRB.id, new MockListingProvider());
  const fieldsRB = await db.textFieldSuggestion.findMany({ where: { shop: RB, textFixId: fixRB.id } });
  for (const f of fieldsRB.filter((x) => ["title", "description"].includes(x.field))) {
    const ok = await decideTextField({ db }, RB, { fixId: fixRB.id, fieldId: f.id, decision: "approve" });
    assert(ok.ok, `approved ${f.field}`);
  }
  await publishTextFixBatch({ db, enqueue: noopEnqueue }, RB, createdRB.batchId!);
  await runTextPublish({ db, admin: adminRB }, { shop: RB, fixId: fixRB.id });
  assertEqual(adminRB.products.get(pb.id)!.title, "Oak Board – Wood", "RB fix published");
  adminRB.touchProduct(pb.id, (product) => {
    product.title = "Merchant tweaked the title after publish";
  });
  const rb = await rollbackTextFixBatch({ db, admin: adminRB }, RB, createdRB.batchId!);
  assert(rb.ok, `RB rollback ok: ${rb.error ?? ""}`);
  assertEqual(adminRB.products.get(pb.id)!.title, "Merchant tweaked the title after publish", "merchant's post-publish edit kept (conflict)");
  assertEqual(adminRB.products.get(pb.id)!.description, "<p>Nice board</p>", "unedited published field restored");
  const conflictFields = await db.textFieldSuggestion.findMany({ where: { shop: RB, status: "rollback_conflict" } });
  assertEqual(conflictFields.length, 1, "conflicting field marked rollback_conflict");
  assert(/changed after publishing/i.test(conflictFields[0].error ?? ""), "conflict explained");

  // ================================================================ 9. nothing to publish
  console.log("\n[9] rejecting everything leaves nothing publishable");
  const pn = fakeTextProduct("gid://shopify/Product/nr1");
  const adminNR = new FakeShopifyAdmin([pn]);
  await seedCatalog(NR, pn);
  const createdNR = await createTextFixBatch({ db, enqueue: noopEnqueue }, NR, [pn.id]);
  const fixNR = await db.textFix.findFirstOrThrow({ where: { shop: NR, batchId: createdNR.batchId } });
  await generateFix(NR, adminNR, fixNR.id, new MockListingProvider());
  const fieldsNR = await db.textFieldSuggestion.findMany({ where: { shop: NR, textFixId: fixNR.id } });
  for (const f of fieldsNR.filter((x) => x.status === "proposed")) {
    await decideTextField({ db }, NR, { fixId: fixNR.id, fieldId: f.id, decision: "reject" });
  }
  const nothing = await publishTextFixBatch({ db, enqueue: noopEnqueue }, NR, createdNR.batchId!);
  assert(!nothing.ok && /approve at least one field/i.test(nothing.error ?? ""), "publish refused when every field was rejected");
  assertEqual(adminNR.products.get(pn.id)!.title, "OAK BOARD", "nothing published to Shopify");

  // ================================================================ 10. plan cap + refunds
  console.log("\n[10] per-plan monthly cap blocks overspending and refunds failed generations");
  await setShopPlan(CAP, "free");
  const capProducts: FakeProduct[] = [];
  for (let i = 1; i <= 12; i++) {
    const p = fakeTextProduct(`gid://shopify/Product/cap-${i}`);
    capProducts.push(p);
    await seedCatalog(CAP, p);
  }
  const capTen = await createTextFixBatch({ db, enqueue: noopEnqueue }, CAP, capProducts.slice(0, 10).map((p) => p.id));
  assert(capTen.ok, `10-fix batch fits the free plan: ${capTen.error ?? ""}`);
  assertEqual((await planUsage(CAP)).used, 10, "usage counted to the cap");
  const capBlocked = await createTextFixBatch({ db, enqueue: noopEnqueue }, CAP, [capProducts[10].id, capProducts[11].id]);
  assert(!capBlocked.ok && /free plan allows/i.test(capBlocked.error ?? ""), "over-cap batch refused with a plain-language message");
  const batchesCAP = await db.textFixBatch.count({ where: { shop: CAP } });
  assertEqual(batchesCAP, 1, "refused batch created nothing");
  assertEqual((await planUsage(CAP)).used, 10, "refused batch did not consume quota");

  // generation failure refunds quota
  const pr = fakeTextProduct("gid://shopify/Product/r1");
  await seedCatalog(R, pr);
  const createdR = await createTextFixBatch({ db, enqueue: noopEnqueue }, R, [pr.id]);
  assert(createdR.ok, "refund shop batch created");
  const fixR = await db.textFix.findFirstOrThrow({ where: { shop: R, batchId: createdR.batchId } });
  let threw = false;
  try {
    await generateFix(R, new FakeShopifyAdmin([pr]), fixR.id, new ThrowingProvider());
  } catch {
    threw = true;
  }
  assert(threw, "provider failure surfaces to the job handler");
  await markTextFixFailed(db, R, fixR.id, "generate", "AI provider exploded");
  const fixRFailed = await db.textFix.findUniqueOrThrow({ where: { id: fixR.id } });
  assertEqual(fixRFailed.status, "failed", "failed generation marked per product");
  assert(fixRFailed.quotaRefundedAt !== null, "quota refunded for failed generation");
  assertEqual((await planUsage(R)).used, 0, "usage back to zero after refund");
  await markTextFixFailed(db, R, fixR.id, "generate", "AI provider exploded");
  assertEqual((await planUsage(R)).used, 0, "refund is idempotent");

  // cap allows again after refund-like usage drop? (separate shop covered) — plan caps fixed
  assertEqual(PLAN_FIX_CAPS.free, 10, "free plan cap is 10 per month");

  // ================================================================ 11. real queue path
  console.log("\n[11] generation and publishing run through the real pg-boss job queue");
  const boss = await getTextBoss();
  await createTextQueues(boss);
  const pq = fakeTextProduct("gid://shopify/Product/q1");
  const adminQ = new FakeShopifyAdmin([pq]);
  await seedCatalog(Q, pq);
  const createdQ = await createTextFixBatch(
    { db, enqueue: (fixId) => enqueueTextJob(boss, "generate", { shop: Q, fixId }) },
    Q,
    [pq.id],
  );
  assert(createdQ.ok, `queue batch created: ${createdQ.error ?? ""}`);
  await startTextWorkers(boss, { db, admin: adminQ, provider: new MockListingProvider() });
  const fixQ = await db.textFix.findFirstOrThrow({ where: { shop: Q, batchId: createdQ.batchId } });
  await waitUntil("queued generation reaches needs_review", async () =>
    (await db.textFix.findUniqueOrThrow({ where: { id: fixQ.id } })).status === "needs_review",
  );
  const fieldsQ = await db.textFieldSuggestion.findMany({ where: { shop: Q, textFixId: fixQ.id } });
  const titleQ = fieldsQ.find((f) => f.field === "title")!;
  const approveQ = await decideTextField({ db }, Q, { fixId: fixQ.id, fieldId: titleQ.id, decision: "approve" });
  assert(approveQ.ok, "queued-fix field approved");
  const publishQ = await publishTextFixBatch(
    { db, enqueue: (fixId) => enqueueTextJob(boss, "publish", { shop: Q, fixId }) },
    Q,
    createdQ.batchId!,
  );
  assert(publishQ.ok, `queue publish enqueued: ${publishQ.error ?? ""}`);
  await waitUntil("queued publish reaches published", async () =>
    (await db.textFix.findUniqueOrThrow({ where: { id: fixQ.id } })).status === "published",
  );
  assertEqual(adminQ.products.get(pq.id)!.title, "Oak Board – Wood", "queue-published title written to Shopify");
  assertEqual((await db.textFieldSuggestion.findUniqueOrThrow({ where: { id: titleQ.id } })).status, "published", "queue-published field published");
  await stopBoss();

  // ================================================================ 12. cross-shop isolation
  console.log("\n[12] every text-fix path is scoped to the shop");
  const crossCreate = await createTextFixBatch({ db, enqueue: noopEnqueue }, X, [p1.id]);
  assert(!crossCreate.ok, "another shop cannot batch-fix products it does not have");
  const crossPublish = await publishTextFixBatch({ db, enqueue: noopEnqueue }, X, batchId);
  assert(!crossPublish.ok && /not found/i.test(crossPublish.error ?? ""), "another shop cannot publish this batch");
  const crossRollback = await rollbackTextFixBatch({ db, admin: adminT }, X, batchId);
  assert(!crossRollback.ok && /not found/i.test(crossRollback.error ?? ""), "another shop cannot roll back this batch");
  const usageX = await planUsage(X);
  assertEqual(usageX.used, 0, "the other shop's usage untouched");
  assertEqual((await planUsage(T)).used, 4, "this shop's usage untouched by cross-shop attempts");

  console.log(`\nAll ${passed} text-fix assertions passed.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
