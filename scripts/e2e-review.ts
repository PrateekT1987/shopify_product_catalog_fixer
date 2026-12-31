/**
 * End-to-end verification of the review / approve / publish / rollback flow
 * against real Postgres, with Shopify Admin GraphQL mocked by an in-memory
 * fake and object storage in memory.
 *
 *   docker compose up -d postgres
 *   npm run e2e:review
 *
 * Exercises: credits granted once and charged only on approval, individual
 * approval (pass + human-reviewed), reject, bulk approve passed-only,
 * free-regeneration cap and enqueue rollback, product-edited-after-import
 * detection + catalog refresh, publish failure refund + retry, original media
 * / order / variant link preservation, one-click rollback of only app media,
 * and cross-shop isolation.
 */
import "./e2e-env";
import { randomUUID } from "node:crypto";
import db from "../app/db.server";
import { MemoryObjectStore } from "../app/lib/storage";
import { sha256 } from "../app/lib/cache";
import { FakeShopifyAdmin, fakeProduct, type FakeProduct } from "../app/lib/publish/fake-shopify";
import { ensureCredits, getCreditBalance } from "../app/lib/credits";
import {
  approveResult,
  bulkApproveResults,
  regenerateResult,
  rejectResult,
  rollbackResult,
  type ReviewDeps,
} from "../app/lib/review/service";
import type { PgBoss } from "pg-boss";

const A = "e2e-review-a.myshopify.com";
const B = "e2e-review-b.myshopify.com";
const C = "e2e-review-c.myshopify.com";
const E = "e2e-review-e.myshopify.com";
const S = "e2e-review-stale.myshopify.com";
const G = "e2e-review-regen.myshopify.com";
const SHOPS = [A, B, C, S, G, E];

let passed = 0;
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed++;
  console.log(`  ok  ${message}`);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  assert(actual === expected, `${message} (expected ${String(expected)}, got ${String(actual)})`);
}

const store = new MemoryObjectStore();
const ORIGINAL_UPDATED = "2026-12-30T10:00:00.000Z";
const ORIGINAL_URL = "http://127.0.0.1:1/orig-front.jpg";
const BACK_URL = "http://127.0.0.1:1/orig-back.jpg";

function shopProduct(shop: string, n: number, overrides: Partial<FakeProduct> = {}): FakeProduct {
  const id = `gid://shopify/Product/${shop}-${n}`;
  return fakeProduct({
    id,
    title: `Original title ${n}`,
    handle: `product-${n}`,
    updatedAt: ORIGINAL_UPDATED,
    media: [
      { id: `gid://shopify/MediaImage/${shop}-${n}-10`, mediaContentType: "IMAGE", url: ORIGINAL_URL, altText: "Front", status: "READY" },
      { id: `gid://shopify/MediaImage/${shop}-${n}-11`, mediaContentType: "IMAGE", url: BACK_URL, altText: "Back", status: "READY" },
    ],
    variants: [
      { id: `gid://shopify/ProductVariant/${shop}-${n}-100`, imageId: `gid://shopify/MediaImage/${shop}-${n}-10`, imageUrl: ORIGINAL_URL },
      { id: `gid://shopify/ProductVariant/${shop}-${n}-101`, imageId: `gid://shopify/MediaImage/${shop}-${n}-11`, imageUrl: BACK_URL },
    ],
    ...overrides,
  });
}

async function seedProductRow(shop: string, product: FakeProduct): Promise<void> {
  await db.product.upsert({
    where: { shop_id: { shop, id: product.id } },
    create: {
      id: product.id,
      shop,
      handle: product.handle ?? "product",
      title: product.title ?? "Original title",
      status: "ACTIVE",
      tags: [],
      issues: [],
      dimensions: [],
      images: [],
      sourceUpdatedAt: new Date(product.updatedAt),
    },
    update: { title: product.title ?? "Original title", sourceUpdatedAt: new Date(product.updatedAt) },
  });
}

let styleSeq = 0;
async function makeStyle(shop: string): Promise<string> {
  const style = await db.brandStyle.create({
    data: {
      shop,
      name: `Style ${++styleSeq}`,
      backgroundPrompt: "Warm studio",
      lightingPrompt: "Soft light",
      marginPercent: 12,
      aspectRatio: "1:1",
    },
  });
  return style.id;
}

interface SeedResultOpts {
  shop: string;
  product: FakeProduct;
  styleId: string;
  verdict?: string | null;
  status?: string;
  stage?: string;
  maskKey?: string | null;
  productUpdatedAtAtIngest?: Date | null;
  regenerations?: number;
  sourceUrl?: string;
}

async function makeResult(opts: SeedResultOpts) {
  const id = randomUUID();
  const sourceUrl = opts.sourceUrl ?? ORIGINAL_URL;
  const asset = await db.imageAsset.create({
    data: {
      shop: opts.shop,
      hash: sha256(`${opts.shop}:${id}`),
      sourceUrl,
      width: 600,
      height: 600,
      objectKey: `originals/${opts.shop}/${id}.png`,
    },
  });
  const compositeKey = `results/${opts.shop}/${id}/composite.png`;
  await store.put(compositeKey, Buffer.from(`generated-${id}`));
  const verdict = opts.verdict === undefined ? "pass" : opts.verdict;
  const status = opts.status ?? (verdict === "review" ? "needs_review" : verdict === "fail" ? "failed" : "stored");
  const checks =
    verdict === null
      ? []
      : {
          verdict,
          reason: verdict === "pass" ? "All checks passed." : verdict === "review" ? "One check needs a human look." : "A check failed.",
          reasons: [],
          checks: [],
          metrics: {},
          thresholdsVersion: "verify-2026.12-v1",
        };
  return db.imageResult.create({
    data: {
      id,
      shop: opts.shop,
      imageAssetId: asset.id,
      brandStyleId: opts.styleId,
      status,
      stage: opts.stage ?? "store",
      maskKey: opts.maskKey === undefined ? `masks/${opts.shop}/${id}.png` : opts.maskKey,
      backgroundKey: `backgrounds/${opts.shop}/${id}.png`,
      compositeKey,
      finalKey: `results/${opts.shop}/${id}/final.png`,
      checks,
      verdict,
      verdictReason: verdict === null ? null : `${verdict} verdict`,
      productId: opts.product.id,
      productTitle: opts.product.title ?? "Product",
      sourceUrl,
      productUpdatedAtAtIngest:
        opts.productUpdatedAtAtIngest === undefined ? new Date(opts.product.updatedAt) : opts.productUpdatedAtAtIngest,
      regenerations: opts.regenerations ?? 0,
    },
  });
}

async function cleanupShop(shop: string): Promise<void> {
  await db.creditLedger.deleteMany({ where: { shop } });
  await db.shopCredit.deleteMany({ where: { shop } });
  await db.mediaPublication.deleteMany({ where: { shop } });
  await db.imageResult.deleteMany({ where: { shop } });
  await db.imageAsset.deleteMany({ where: { shop } });
  await db.brandStyle.deleteMany({ where: { shop } });
  await db.costLedger.deleteMany({ where: { shop } });
  await db.cacheEntry.deleteMany({ where: { shop } });
  await db.shopRateState.deleteMany({ where: { shop } });
  await db.variant.deleteMany({ where: { shop } });
  await db.product.deleteMany({ where: { shop } });
  await db.importRun.deleteMany({ where: { shop } });
}

async function main(): Promise<void> {
  process.env.SHOP_PLAN = "free";
  for (const shop of SHOPS) await cleanupShop(shop);

  // ================================================================ 1. credits
  console.log("\n[1] credits are granted once and ledgered");
  const first = await ensureCredits(A, db);
  assertEqual(first.balance, 10, "monthly allowance grant is the Free plan's 10 credits");
  assertEqual(first.allowance, 10, "allowance recorded");
  assertEqual(first.plan, "free", "no subscription means the Free plan");
  const second = await ensureCredits(A, db);
  assertEqual(second.balance, 10, "second ensureCredits does not re-grant");
  assertEqual(await db.creditLedger.count({ where: { shop: A } }), 1, "one grant ledger entry");
  assertEqual(await db.creditLedger.count({ where: { shop: A, reason: "grant" } }), 1, "grant entry is idempotent");
  assertEqual(await getCreditBalance(A, db), 10, "balance read helper agrees");

  // ================================================================ 2. approve pass
  console.log("\n[2] individual approval publishes by appending media and charges 1 credit");
  const prodA1 = shopProduct(A, 1);
  const adminA = new FakeShopifyAdmin([prodA1]);
  await seedProductRow(A, prodA1);
  const styleA = await makeStyle(A);
  const rPass = await makeResult({ shop: A, product: prodA1, styleId: styleA, verdict: "pass" });
  const depsA: ReviewDeps = {
    db,
    store,
    admin: adminA,
    uploader: async (target, bytes, filename) => {
      adminA.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
    },
    createdBy: "tester",
  };

  const approved = await approveResult(depsA, A, rPass.id);
  assert(approved.ok, `approval succeeded: ${approved.error ?? ""}`);
  assertEqual(approved.balance, 9, "approval charged exactly 1 credit (10 -> 9)");
  const rPassAfter = await db.imageResult.findUniqueOrThrow({ where: { id: rPass.id } });
  assertEqual(rPassAfter.status, "published", "result marked published");
  const firstMediaId = rPassAfter.publishedMediaId;
  assert(firstMediaId !== null, "published media id recorded");
  assert(rPassAfter.approvedAt !== null && rPassAfter.publishedAt !== null, "approval/publish timestamps set");
  assert(rPassAfter.staleDetectedAt === null, "stale flag cleared on publish");

  const pub = await db.mediaPublication.findFirstOrThrow({ where: { shop: A, resultId: rPass.id } });
  assertEqual(pub.status, "published", "publication row recorded");
  assertEqual(pub.creditCharged, true, "publication records credit charged");
  assertEqual(pub.mediaId, firstMediaId, "publication media id saved");
  const snapshot = pub.prePublishSnapshot as { mediaOrder: string[]; variantMedia: Array<{ imageId: string | null }> };
  assertEqual(snapshot.mediaOrder.length, 2, "pre-publish snapshot has the two original media ids");
  assertEqual(snapshot.variantMedia.length, 2, "pre-publish snapshot has variant links");

  const liveA1 = adminA.products.get(prodA1.id)!;
  assertEqual(liveA1.media.length, 3, "one image appended to the product");
  assertEqual(liveA1.media[0].id, "gid://shopify/MediaImage/e2e-review-a.myshopify.com-1-10", "original first image still first");
  assertEqual(liveA1.media[1].id, "gid://shopify/MediaImage/e2e-review-a.myshopify.com-1-11", "original second image still second");
  assertEqual(liveA1.media[0].url, ORIGINAL_URL, "original first image URL unchanged");
  assertEqual(liveA1.media[1].url, BACK_URL, "original second image URL unchanged");
  assertEqual(liveA1.media[2].id, firstMediaId, "generated image appended at the end");
  assertEqual(liveA1.variants[0].imageId, "gid://shopify/MediaImage/e2e-review-a.myshopify.com-1-10", "variant 1 link unchanged");
  assertEqual(liveA1.variants[1].imageId, "gid://shopify/MediaImage/e2e-review-a.myshopify.com-1-11", "variant 2 link unchanged");
  assert(adminA.uploaded.length === 1 && adminA.uploaded[0].filename.endsWith(".png"), "staged multipart upload happened once");

  const ledgerA = await db.creditLedger.findMany({ where: { shop: A }, orderBy: { createdAt: "asc" } });
  assertEqual(ledgerA.length, 2, "grant + one approval ledger entry");
  assertEqual(ledgerA[1].delta, -1, "approval entry is -1");
  assertEqual(ledgerA[1].balanceAfter, 9, "approval entry records balance after");
  assertEqual(ledgerA[1].resultId, rPass.id, "approval ledger entry links the result");

  const again = await approveResult(depsA, A, rPass.id);
  assert(!again.ok && /already published/i.test(again.error ?? ""), "double approval is refused");
  assertEqual(await getCreditBalance(A, db), 9, "double approval charged no extra credit");
  assertEqual(adminA.products.get(prodA1.id)!.media.length, 3, "double approval appended no extra media");

  // ================================================================ 3. reject
  console.log("\n[3] reject never publishes and never charges");
  const liveProdA1 = () => adminA.products.get(prodA1.id)!;
  const rReject = await makeResult({ shop: A, product: liveProdA1(), styleId: styleA, verdict: "pass" });
  const ledgerBeforeReject = await db.creditLedger.count({ where: { shop: A } });
  const rejected = await rejectResult({ db }, A, rReject.id);
  assert(rejected.ok, "reject succeeded");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rReject.id } })).status, "rejected", "status set to rejected");
  assertEqual(await getCreditBalance(A, db), 9, "reject charged no credit");
  assertEqual(await db.creditLedger.count({ where: { shop: A } }), ledgerBeforeReject, "reject added no ledger entry");
  const approveRejected = await approveResult(depsA, A, rReject.id);
  assert(!approveRejected.ok && /rejected/i.test(approveRejected.error ?? ""), "rejected image cannot be approved");
  assertEqual(adminA.products.get(prodA1.id)!.media.length, 3, "rejected image was not published");

  // ================================================================ 4. human-reviewed approval
  console.log("\n[4] a human may approve a needs_review (verdict=review) image individually");
  const rReview = await makeResult({ shop: A, product: liveProdA1(), styleId: styleA, verdict: "review", status: "needs_review" });
  // rReview was seeded with the product's current updatedAt (after our app published rPass).
  const approvedReview = await approveResult(depsA, A, rReview.id);
  assert(approvedReview.ok, `needs_review approval succeeded: ${approvedReview.error ?? ""}`);
  assertEqual(approvedReview.balance, 8, "individual approval of review image charges 1 credit");
  const rReviewAfter = await db.imageResult.findUniqueOrThrow({ where: { id: rReview.id } });
  assertEqual(rReviewAfter.status, "published", "review image published");
  const reviewMediaId = rReviewAfter.publishedMediaId;
  assert(reviewMediaId !== null && reviewMediaId !== firstMediaId, "review image has its own media id");
  assertEqual(adminA.products.get(prodA1.id)!.media.length, 4, "second generated image appended (no originals touched)");

  // ================================================================ 5. failed verdict cannot approve
  console.log("\n[5] failed verification can never be approved");
  const rFail = await makeResult({ shop: A, product: liveProdA1(), styleId: styleA, verdict: "fail", status: "failed" });
  const approveFail = await approveResult(depsA, A, rFail.id);
  assert(!approveFail.ok && /Verification failed/i.test(approveFail.error ?? ""), "failed image blocked from approval");
  assertEqual(await getCreditBalance(A, db), 8, "blocked approval charged nothing");
  assertEqual(adminA.products.get(prodA1.id)!.media.length, 4, "failed image not published");

  // ================================================================ 6. bulk passed-only
  console.log("\n[6] bulk approve publishes passed items only and skips everything else");
  const prodA2 = shopProduct(A, 2);
  adminA.addProduct(prodA2);
  await seedProductRow(A, prodA2);
  const rBulk1 = await makeResult({ shop: A, product: prodA2, styleId: styleA, verdict: "pass" });
  const rBulk2 = await makeResult({ shop: A, product: prodA2, styleId: styleA, verdict: "pass" });
  const rBulkReview = await makeResult({ shop: A, product: prodA2, styleId: styleA, verdict: "review", status: "needs_review" });
  const rBulkFail = await makeResult({ shop: A, product: prodA2, styleId: styleA, verdict: "fail", status: "failed" });
  const bulk = await bulkApproveResults(
    depsA,
    A,
    [rBulk1.id, rBulk2.id, rBulkReview.id, rBulkFail.id, rPass.id],
  );
  assert(bulk.ok, `bulk approve succeeded: ${bulk.error ?? ""}`);
  assertEqual(bulk.approved, 2, "exactly the two passed images were published");
  assertEqual(bulk.failed, 0, "no publish failures");
  assertEqual(bulk.skipped, 3, "review, fail and already-published were skipped");
  assertEqual(bulk.balance, 6, "two credits charged (8 -> 6)");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rBulk1.id } })).status, "published", "bulk pass 1 published");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rBulk2.id } })).status, "published", "bulk pass 2 published");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rBulkReview.id } })).status, "needs_review", "review item untouched by bulk");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rBulkFail.id } })).status, "failed", "failed item untouched by bulk");
  const liveA2 = adminA.products.get(prodA2.id)!;
  assertEqual(liveA2.media.length, 4, "two images appended to product 2");
  assertEqual(liveA2.media[0].url, ORIGINAL_URL, "product 2 original first image preserved");
  assertEqual(liveA2.media[1].url, BACK_URL, "product 2 original second image preserved");
  assertEqual(liveA2.variants[0].imageId, "gid://shopify/MediaImage/e2e-review-a.myshopify.com-2-10", "product 2 variant links preserved");

  const bulkNothing = await bulkApproveResults(depsA, A, [rBulkReview.id, rBulkFail.id]);
  assert(!bulkNothing.ok && /only publishes images that passed/i.test(bulkNothing.error ?? ""), "bulk of review/fail selection publishes nothing");
  assertEqual(await getCreditBalance(A, db), 6, "failed bulk preview charged nothing");
  assertEqual(adminA.products.get(prodA2.id)!.media.length, 4, "failed bulk preview appended nothing");

  // ================================================================ 7. insufficient credits
  console.log("\n[7] insufficient credits block publish before touching Shopify");
  const prodA3 = shopProduct(E, 3);
  const adminE = new FakeShopifyAdmin([prodA3]);
  await seedProductRow(E, prodA3);
  const styleE = await makeStyle(E);
  const depsE: ReviewDeps = {
    db,
    store,
    admin: adminE,
    uploader: async (target, bytes, filename) => {
      adminE.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
    },
  };
  // Exhaust the 10-credit Free allowance down to 1 via real approvals.
  const fillerIds: string[] = [];
  for (let i = 0; i < 9; i++) {
    const filler = await makeResult({ shop: E, product: prodA3, styleId: styleE, verdict: "pass" });
    fillerIds.push(filler.id);
  }
  const fillerBulk = await bulkApproveResults(depsE, E, fillerIds);
  assert(fillerBulk.ok && fillerBulk.approved === 9, "nine filler approvals consumed the allowance");
  assertEqual(await getCreditBalance(E, db), 1, "one credit left after the filler approvals");

  const liveProdE = () => adminE.products.get(prodA3.id)!;
  const rNoCredit1 = await makeResult({ shop: E, product: liveProdE(), styleId: styleE, verdict: "pass" });
  const rNoCredit2 = await makeResult({ shop: E, product: liveProdE(), styleId: styleE, verdict: "pass" });
  const bulkNoCredit = await bulkApproveResults(depsE, E, [rNoCredit1.id, rNoCredit2.id]);
  assert(!bulkNoCredit.ok && /only 1 .*available|needs 2 credits/i.test(bulkNoCredit.error ?? ""), "bulk pre-check rejects when balance cannot cover all passed items");
  assertEqual(adminE.products.get(prodA3.id)!.media.length, 11, "pre-check published nothing");
  assertEqual(await getCreditBalance(E, db), 1, "pre-check charged nothing");

  const oneOk = await approveResult(depsE, E, rNoCredit1.id);
  assert(oneOk.ok, `single approval with 1 remaining credit succeeds: ${oneOk.error ?? ""}`);
  assertEqual(oneOk.balance, 0, "balance is now 0");
  const noCredit = await approveResult(depsE, E, rNoCredit2.id);
  assert(!noCredit.ok && /Not enough credits/i.test(noCredit.error ?? ""), "approval refused at 0 credits");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rNoCredit2.id } })).status, "stored", "status restored to stored after credit refusal");
  assertEqual(adminE.products.get(prodA3.id)!.media.length, 12, "only the first image was published");
  assertEqual(await getCreditBalance(E, db), 0, "balance stayed 0");

  // ================================================================ 8. publish failure refund + retry
  console.log("\n[8] failed publish refunds the credit and can be retried");
  const prodC = shopProduct(C, 1);
  const adminC = new FakeShopifyAdmin([prodC]);
  await seedProductRow(C, prodC);
  const styleC = await makeStyle(C);
  const rC = await makeResult({ shop: C, product: prodC, styleId: styleC, verdict: "pass" });
  const depsC: ReviewDeps = {
    db,
    store,
    admin: adminC,
    uploader: async (target, bytes, filename) => {
      adminC.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
    },
  };
  await ensureCredits(C, db);
  adminC.failCreateWith = "Invalid staged upload";
  const failed = await approveResult(depsC, C, rC.id);
  assert(!failed.ok && /Publish failed/i.test(failed.error ?? ""), "publish failure surfaced");
  assertEqual(await getCreditBalance(C, db), 10, "credit refunded after publish failure (still 10)");
  const ledgerC = await db.creditLedger.findMany({ where: { shop: C }, orderBy: { createdAt: "asc" } });
  assertEqual(ledgerC.length, 3, "ledger has grant + charge + refund");
  assertEqual(ledgerC[1].delta, -1, "charge recorded");
  assertEqual(ledgerC[2].delta, 1, "refund recorded");
  assertEqual(ledgerC[2].reason, "refund", "refund entry reason");
  assertEqual(ledgerC.reduce((s, e) => s + e.delta, 0), 10, "ledger sums to the Free allowance (10)");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rC.id } })).status, "stored", "status restored to stored");
  assertEqual(adminC.products.get(prodC.id)!.media.length, 2, "no media added on failed publish");
  assertEqual(await db.mediaPublication.count({ where: { shop: C } }), 0, "no publication row for a failed pre-accept publish");

  const retried = await approveResult(depsC, C, rC.id);
  assert(retried.ok, "retry after failure succeeds");
  assertEqual(retried.balance, 9, "retry charges exactly one credit");
  assertEqual(adminC.products.get(prodC.id)!.media.length, 3, "retry appended one image");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rC.id } })).status, "published", "retry published");

  // ================================================================ 9. stale product
  console.log("\n[9] product edited in Shopify after import is detected and refreshed before publishing");
  const prodS = shopProduct(S, 1);
  const adminS = new FakeShopifyAdmin([prodS]);
  await seedProductRow(S, prodS);
  const styleS = await makeStyle(S);
  const rStale = await makeResult({ shop: S, product: prodS, styleId: styleS, verdict: "pass" });
  const rSibling = await makeResult({ shop: S, product: prodS, styleId: styleS, verdict: "pass" });
  const depsS: ReviewDeps = {
    db,
    store,
    admin: adminS,
    uploader: async (target, bytes, filename) => {
      adminS.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
    },
  };
  await ensureCredits(S, db);
  // Merchant edits the product after import, without any webhook reaching us.
  adminS.touchProduct(prodS.id, (p) => {
    p.title = "Merchant-edited title";
  });
  const editedAt = adminS.products.get(prodS.id)!.updatedAt;
  const staleAttempt = await approveResult(depsS, S, rStale.id);
  assert(!staleAttempt.ok && staleAttempt.stale === true, "first approval blocked as stale");
  assert(/edited in Shopify/i.test(staleAttempt.error ?? ""), "plain-language stale message");
  assertEqual(await getCreditBalance(S, db), 10, "stale block charged no credit");
  assertEqual(adminS.products.get(prodS.id)!.media.length, 2, "stale block published nothing");
  const rStaleAfter = await db.imageResult.findUniqueOrThrow({ where: { id: rStale.id } });
  assertEqual(rStaleAfter.status, "stored", "status restored to stored after stale block");
  assert(rStaleAfter.staleDetectedAt !== null, "staleDetectedAt recorded");
  assertEqual(rStaleAfter.productUpdatedAtAtIngest?.toISOString(), editedAt, "baseline advanced to the new product updatedAt");
  const rSiblingAfter = await db.imageResult.findUniqueOrThrow({ where: { id: rSibling.id } });
  assert(rSiblingAfter.staleDetectedAt !== null, "sibling image flagged stale in the UI");
  assertEqual(rSiblingAfter.productUpdatedAtAtIngest?.toISOString(), ORIGINAL_UPDATED, "sibling baseline kept old so its approval re-checks");
  const productRowS = await db.product.findUniqueOrThrow({ where: { shop_id: { shop: S, id: prodS.id } } });
  assertEqual(productRowS.title, "Merchant-edited title", "catalog entry refreshed from Shopify");
  assertEqual(productRowS.sourceUpdatedAt?.toISOString(), editedAt, "catalog updatedAt refreshed");

  const afterReview = await approveResult(depsS, S, rStale.id);
  assert(afterReview.ok, `approval succeeds after re-review: ${afterReview.error ?? ""}`);
  assertEqual(afterReview.balance, 9, "re-reviewed approval charges one credit");
  assertEqual(adminS.products.get(prodS.id)!.media.length, 3, "re-reviewed image appended");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rStale.id } })).staleDetectedAt, null, "stale flag cleared after publish");

  // Sibling still requires its own re-review because its baseline was old.
  const siblingBlocked = await approveResult(depsS, S, rSibling.id);
  assert(!siblingBlocked.ok && siblingBlocked.stale === true, "sibling still needs its own re-review");
  assertEqual(await getCreditBalance(S, db), 9, "sibling block charged nothing");
  const siblingOk = await approveResult(depsS, S, rSibling.id);
  assert(siblingOk.ok, "sibling approval succeeds after re-review");
  assertEqual(siblingOk.balance, 8, "sibling charges one credit");

  // Original image removed from Shopify after import.
  const prodS2 = shopProduct(S, 2);
  const adminS2 = new FakeShopifyAdmin([prodS2]);
  await seedProductRow(S, prodS2);
  const rGone = await makeResult({ shop: S, product: prodS2, styleId: styleS, verdict: "pass" });
  adminS2.touchProduct(prodS2.id, (p) => {
    p.media = p.media.filter((m) => m.url !== ORIGINAL_URL);
  });
  const goneDeps: ReviewDeps = { db, store, admin: adminS2, uploader: depsS.uploader };
  const goneFirst = await approveResult(goneDeps, S, rGone.id);
  assert(!goneFirst.ok && goneFirst.stale === true, "removing original media in Shopify flags the product as edited");
  const goneAttempt = await approveResult(goneDeps, S, rGone.id);
  assert(!goneAttempt.ok && goneAttempt.stale === true, "missing original image blocks publish after re-review");
  assert(/original image is no longer/i.test(goneAttempt.error ?? ""), "missing original image explained");
  assertEqual(await getCreditBalance(S, db), 8, "missing-original block charged nothing");
  assertEqual(adminS2.products.get(prodS2.id)!.media.length, 1, "nothing appended when original image is missing");

  // ================================================================ 10. regeneration
  console.log("\n[10] regeneration is free, capped, and enqueue failure does not count");
  const prodG = shopProduct(G, 1);
  await seedProductRow(G, prodG);
  const styleG = await makeStyle(G);
  const rRegen = await makeResult({ shop: G, product: prodG, styleId: styleG, verdict: "pass", maskKey: "masks/rRegen.png" });
  const sends: Array<{ queue: string; data: unknown }> = [];
  let failEnqueue = false;
  const boss = {
    send: async (queue: string, data: unknown) => {
      if (failEnqueue) {
        failEnqueue = false;
        throw new Error("queue unavailable");
      }
      sends.push({ queue, data });
      return "job-1";
    },
  } as unknown as Pick<PgBoss, "send">;
  await ensureCredits(G, db);
  const ledgerG0 = await db.creditLedger.count({ where: { shop: G } });

  const regen1 = await regenerateResult({ db, boss }, G, rRegen.id);
  assert(regen1.ok, `first regeneration queued: ${regen1.error ?? ""}`);
  assert(/1 of 2/.test(regen1.message ?? ""), "message says free regeneration 1 of 2");
  const rRegen1 = await db.imageResult.findUniqueOrThrow({ where: { id: rRegen.id } });
  assertEqual(rRegen1.status, "queued", "status queued for regeneration");
  assertEqual(rRegen1.stage, "segment", "stage reset to segment so background reruns");
  assertEqual(rRegen1.regenerations, 1, "regeneration counter incremented");
  assertEqual(rRegen1.maskKey, "masks/rRegen.png", "product cutout mask kept (product pixels never regenerated)");
  assert(rRegen1.compositeKey === null && rRegen1.backgroundKey === null && rRegen1.finalKey === null, "previous output keys cleared");
  assertEqual(rRegen1.verdict, null, "verdict cleared until re-verified");
  assertEqual(sends.length, 1, "one background job enqueued");
  assertEqual(sends[0].queue, "photo_background", "background queue used");
  assertEqual((sends[0].data as { resultId: string }).resultId, rRegen.id, "job targets this result");
  assertEqual(await getCreditBalance(G, db), 10, "regeneration charged no credit");
  assertEqual(await db.creditLedger.count({ where: { shop: G } }), ledgerG0, "regeneration added no ledger entry");

  // Simulate the pipeline finishing normally, then regenerate again.
  await db.imageResult.update({ where: { id: rRegen.id }, data: { status: "stored", stage: "store", maskKey: "masks/rRegen.png" } });
  const regen2 = await regenerateResult({ db, boss }, G, rRegen.id);
  assert(regen2.ok && /2 of 2/.test(regen2.message ?? ""), "second free regeneration allowed");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rRegen.id } })).regenerations, 2, "counter at 2");

  await db.imageResult.update({ where: { id: rRegen.id }, data: { status: "stored", stage: "store", maskKey: "masks/rRegen.png" } });
  const regen3 = await regenerateResult({ db, boss }, G, rRegen.id);
  assert(!regen3.ok && /limit reached/i.test(regen3.error ?? ""), "third regeneration refused by the free limit");
  assertEqual(sends.length, 2, "no job enqueued past the limit");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rRegen.id } })).regenerations, 2, "counter unchanged past limit");
  assertEqual(await getCreditBalance(G, db), 10, "limit refusal charged no credit");

  // Enqueue failure restores the previous state and does not consume an attempt.
  const rRegenFail = await makeResult({
    shop: G,
    product: prodG,
    styleId: styleG,
    verdict: "fail",
    status: "failed",
    maskKey: "masks/rRegenFail.png",
    regenerations: 0,
  });
  failEnqueue = true;
  const enqueueFailed = await regenerateResult({ db, boss }, G, rRegenFail.id);
  assert(!enqueueFailed.ok && /Could not queue/i.test(enqueueFailed.error ?? ""), "enqueue failure reported");
  const rRegenFailAfter = await db.imageResult.findUniqueOrThrow({ where: { id: rRegenFail.id } });
  assertEqual(rRegenFailAfter.regenerations, 0, "failed enqueue did not consume a free regeneration");
  assertEqual(rRegenFailAfter.status, "failed", "previous status restored");
  assertEqual(rRegenFailAfter.verdict, "fail", "previous verdict restored");
  assert(rRegenFailAfter.compositeKey !== null, "previous output key restored");
  assertEqual(await getCreditBalance(G, db), 10, "enqueue failure charged no credit");

  // ================================================================ 11. rollback
  console.log("\n[11] one-click rollback removes only the app-created media");
  const productABefore = adminA.products.get(prodA1.id)!;
  const originalIdsA1 = [productABefore.media[0].id, productABefore.media[1].id];
  const variantsBeforeRollback = structuredClone(productABefore.variants);
  const creditBeforeRollback = await getCreditBalance(A, db);
  const rolled = await rollbackResult(depsA, A, rPass.id);
  assert(rolled.ok, `rollback succeeded: ${rolled.error ?? ""}`);
  const liveAfterRollback = adminA.products.get(prodA1.id)!;
  assert(!liveAfterRollback.media.some((m) => m.id === rPassAfter.publishedMediaId), "app-created media deleted");
  assert(liveAfterRollback.media.some((m) => m.id === reviewMediaId), "other app media untouched (only named id deleted)");
  assertEqual(liveAfterRollback.media[0].id, originalIdsA1[0], "original media order kept after rollback");
  assertEqual(liveAfterRollback.media[1].id, originalIdsA1[1], "original media order kept after rollback (2)");
  assert(
    JSON.stringify(liveAfterRollback.variants) === JSON.stringify(variantsBeforeRollback),
    "variant links unchanged after rollback",
  );
  const rPassRolled = await db.imageResult.findUniqueOrThrow({ where: { id: rPass.id } });
  assertEqual(rPassRolled.status, "rolled_back", "result status rolled_back");
  assert(rPassRolled.rolledBackAt !== null, "rolledBackAt set");
  const pubRolled = await db.mediaPublication.findFirstOrThrow({ where: { shop: A, resultId: rPass.id } });
  assertEqual(pubRolled.status, "rolled_back", "publication row rolled_back");
  assert(pubRolled.rolledBackAt !== null, "publication rolledBackAt set");
  assertEqual(await getCreditBalance(A, db), creditBeforeRollback, "rollback charged no extra credit");
  assertEqual(await db.creditLedger.count({ where: { shop: A, reason: "refund" } }), 0, "rollback did not refund the approval credit");

  const rollAgain = await rollbackResult(depsA, A, rPass.id);
  assert(!rollAgain.ok && /Already rolled back/i.test(rollAgain.error ?? ""), "second rollback is refused");
  const rollbackCrossShop = await rollbackResult(depsA, B, rPass.id);
  assert(!rollbackCrossShop.ok && /not found for this shop/i.test(rollbackCrossShop.error ?? ""), "rollback is shop-scoped");

  // Rollback failure keeps the result published and media intact.
  adminS.failDeleteWith = "Media is locked";
  const failedRollback = await rollbackResult(depsS, S, rStale.id);
  assert(!failedRollback.ok && /Rollback failed/i.test(failedRollback.error ?? ""), "rollback failure surfaced");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rStale.id } })).status, "published", "status restored to published after rollback failure");
  const staleMediaId = (await db.imageResult.findUniqueOrThrow({ where: { id: rStale.id } })).publishedMediaId;
  assert(staleMediaId !== null && adminS.products.get(prodS.id)!.media.some((m) => m.id === staleMediaId), "media still present after rollback failure");
  const retryRollback = await rollbackResult(depsS, S, rStale.id);
  assert(retryRollback.ok, "rollback retry succeeds");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rStale.id } })).status, "rolled_back", "rollback retry marks rolled_back");

  // ================================================================ 12. shop isolation
  console.log("\n[12] every action is scoped to the shop");
  const prodB = shopProduct(B, 1);
  const adminB = new FakeShopifyAdmin([prodB]);
  await seedProductRow(B, prodB);
  const styleB = await makeStyle(B);
  const rB = await makeResult({ shop: B, product: prodB, styleId: styleB, verdict: "pass" });
  await ensureCredits(B, db);
  const creditBeforeCross = await getCreditBalance(A, db);
  const crossApprove = await approveResult(depsA, A, rB.id);
  assert(!crossApprove.ok && /not found for this shop/i.test(crossApprove.error ?? ""), "shop A cannot approve shop B's result");
  assertEqual(adminB.products.get(prodB.id)!.media.length, 2, "shop B product untouched by shop A");
  assertEqual(await getCreditBalance(A, db), creditBeforeCross, "shop A credits untouched by cross-shop attempt");
  assertEqual(await getCreditBalance(B, db), 10, "shop B credits untouched by cross-shop attempt");
  const crossBulk = await bulkApproveResults(depsA, A, [rB.id]);
  assert(!crossBulk.ok && crossBulk.skipped === 1, "bulk approve skips other-shop ids");
  const crossReject = await rejectResult({ db }, A, rB.id);
  assert(!crossReject.ok, "shop A cannot reject shop B's result");
  const crossRegen = await regenerateResult({ db, boss }, A, rB.id);
  assert(!crossRegen.ok, "shop A cannot regenerate shop B's result");
  assertEqual((await db.imageResult.findUniqueOrThrow({ where: { id: rB.id } })).status, "stored", "shop B result untouched");
  const ownB = await approveResult(
    {
      db,
      store,
      admin: adminB,
      uploader: async (target, bytes, filename) => {
        adminB.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
      },
    },
    B,
    rB.id,
  );
  assert(ownB.ok, "shop B can approve its own result");
  assertEqual(ownB.balance, 9, "shop B charged its own credit");

  // ================================================================ 13. invariants
  console.log("\n[13] product pixels are never regenerated and credits only move on approval/refund");
  for (const r of [rPass.id, rReview.id, rBulk1.id, rBulk2.id, rC.id]) {
    const row = await db.imageResult.findUniqueOrThrow({ where: { id: r } });
    const pubRow = await db.mediaPublication.findFirst({ where: { shop: row.shop, resultId: row.id, status: { in: ["published", "rolled_back"] } } });
    assert(pubRow !== null, `publication record exists for ${row.shop}`);
    if (pubRow) {
      const snap = pubRow.prePublishSnapshot as {
        mediaOrder: string[];
        media: Array<{ url: string | null }>;
        variantMedia: Array<{ variantId: string; imageId: string | null }>;
      };
      assert(snap.mediaOrder.length >= 2, "snapshot retained original media order");
      assert(snap.variantMedia.length >= 2, "snapshot retained variant image links");
    }
  }
  const allLedger = await db.creditLedger.findMany({ where: { shop: { in: SHOPS } } });
  assert(allLedger.every((e) => ["grant", "adjustment", "topup", "approval", "refund"].includes(e.reason)), "ledger contains only known reasons");
  const chargesA = await db.creditLedger.count({ where: { shop: A, reason: "approval" } });
  const publishedA = await db.imageResult.count({ where: { shop: A, status: "published" } });
  const rolledBackA = await db.imageResult.count({ where: { shop: A, status: "rolled_back" } });
  assertEqual(chargesA, 4, "shop A has one approval charge per published/rolled-back approved image");
  assertEqual(publishedA + rolledBackA, chargesA, "number of published/rolled-back images equals approval charges");

  console.log(`\nAll ${passed} review/publish/rollback assertions passed.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
