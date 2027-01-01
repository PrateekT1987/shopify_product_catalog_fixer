/**
 * End-to-end verification of billing plans, the credit ledger, and the daily
 * AI spend caps against real Postgres.
 *
 *   docker compose up -d postgres
 *   npm run e2e:billing
 *
 * Covers: monthly plan allowances (Free 10 / Starter 150 / Growth 400 / Pro
 * 1200 accepted images), idempotent grants (no double-charge), webhook-driven
 * accept/decline, mid-period upgrade top-up, downgrade without claw-back and
 * the lower allowance next period, reinstall (free) then re-subscribe, the
 * double-charge-proof approval ledger, refunds, per-shop and global daily AI
 * spend caps including job deferral, and cross-shop isolation.
 */
import "./e2e-env";
import db from "../app/db.server";
import {
  chargeApprovalCredit,
  currentCreditPeriod,
  ensureCredits,
  getCreditBalance,
  refundApprovalCredit,
} from "../app/lib/credits";
import {
  applySubscriptionState,
  effectivePlan,
  getSubscription,
  handleSubscriptionWebhook,
  markSubscriptionCancelled,
} from "../app/lib/billing/state";
import { PLANS } from "../app/lib/billing/plans";
import { assertWithinAISpendCap, utcDayStart } from "../app/lib/spend-cap";
import { planUsage } from "../app/lib/text-fix/plan";
import { runTextGenerate } from "../app/lib/text-fix/service";
import { FakeShopifyAdmin } from "../app/lib/publish/fake-shopify";
import type { ListingAIProvider } from "../app/lib/ai/listing-provider";

const A = "e2e-billing-a.myshopify.com";
const B = "e2e-billing-b.myshopify.com";
const C = "e2e-billing-c.myshopify.com";
const D = "e2e-billing-d.myshopify.com";
const SHOPS = [A, B, C, D];

let passed = 0;
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed++;
  console.log(`  ok  ${message}`);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  assert(actual === expected, `${message} (expected ${String(expected)}, got ${String(actual)})`);
}

async function cleanupShop(shop: string): Promise<void> {
  await db.creditLedger.deleteMany({ where: { shop } });
  await db.shopCredit.deleteMany({ where: { shop } });
  await db.appSubscription.deleteMany({ where: { shop } });
  await db.textFixUsage.deleteMany({ where: { shop } });
  await db.costLedger.deleteMany({ where: { shop } });
  await db.imageResult.deleteMany({ where: { shop } });
  await db.imageAsset.deleteMany({ where: { shop } });
  await db.brandStyle.deleteMany({ where: { shop } });
  await db.textFixBatch.deleteMany({ where: { shop } });
  await db.product.deleteMany({ where: { shop } });
}

async function main(): Promise<void> {
  delete process.env.AI_DAILY_SPEND_CAP_PER_SHOP_USD;
  delete process.env.AI_DAILY_SPEND_CAP_GLOBAL_USD;
  for (const shop of SHOPS) await cleanupShop(shop);

  // ================================================================ 1. plan allowances
  console.log("\n[1] the Free plan grants 10 accepted images per month, once");
  const first = await ensureCredits(A, db);
  assertEqual(first.plan, "free", "a shop with no subscription is on the Free plan");
  assertEqual(first.balance, 10, "Free allowance is 10 accepted images");
  assertEqual(first.allowance, 10, "allowance reported");
  const again = await ensureCredits(A, db);
  assertEqual(again.balance, 10, "a second call does not grant again (no double credit)");
  const grantEntries = await db.creditLedger.findMany({ where: { shop: A, reason: "grant" } });
  assertEqual(grantEntries.length, 1, "exactly one grant ledger entry");
  assertEqual(grantEntries[0].entryKey, `grant:${A}:${currentCreditPeriod()}`, "grant key is unique per shop+period");
  assert(grantEntries[0].delta === 10, "grant delta is the allowance");

  // Concurrent ensureCredits must not double-grant: the conditional update
  // plus unique entryKey make the second writer a no-op.
  const results = await Promise.all([ensureCredits(A, db), ensureCredits(A, db), ensureCredits(A, db)]);
  assert(results.every((r) => r.balance === 10), "concurrent ensureCredits never double-grants");
  assertEqual(await db.creditLedger.count({ where: { shop: A, reason: "grant" } }), 1, "still one grant entry after concurrency");

  // ================================================================ 2. accept (webhook)
  console.log("\n[2] accepting a plan in Shopify (webhook) upgrades the plan and tops up the allowance");
  const accepted = await handleSubscriptionWebhook(A, {
    app_subscription: { id: "gid://shopify/AppSubscription/100", name: "starter", status: "ACTIVE" },
  });
  assertEqual(accepted.plan, "starter", "webhook activated the starter plan");
  assertEqual(accepted.status, "active", "webhook marked it active");
  assertEqual(accepted.subscriptionId, "gid://shopify/AppSubscription/100", "subscription id stored");
  assertEqual(await effectivePlan(A, db), "starter", "effective plan is starter");
  const afterAccept = await ensureCredits(A, db);
  assertEqual(afterAccept.balance, 150, "balance topped up to the starter allowance (150)");
  const topups = await db.creditLedger.findMany({ where: { shop: A, reason: "topup" } });
  assertEqual(topups.length, 1, "exactly one top-up entry");
  assertEqual(topups[0].delta, 140, "top-up is the difference (150 - 10)");
  // Re-delivery of the same webhook must not top up again.
  await handleSubscriptionWebhook(A, {
    app_subscription: { id: "gid://shopify/AppSubscription/100", name: "starter", status: "ACTIVE" },
  });
  assertEqual(await getCreditBalance(A, db), 150, "re-delivered accept webhook does not double-credit");
  assertEqual(await db.creditLedger.count({ where: { shop: A, reason: "topup" } }), 1, "still one top-up entry");

  // ================================================================ 3. decline
  console.log("\n[3] declining a plan keeps the current plan (no charge, no credit change)");
  await applySubscriptionState(B, { plan: "growth", status: "pending" });
  assertEqual(await getCreditBalance(B, db), 10, "pending plan does not grant credits");
  const declined = await handleSubscriptionWebhook(B, { app_subscription: { name: "growth", status: "DECLINED" } });
  assertEqual(declined.plan, "free", "declined plan reverts to the current (free) plan");
  assertEqual(declined.status, "declined", "status recorded as declined");
  assertEqual(await getCreditBalance(B, db), 10, "declined plan granted nothing");

  // ================================================================ 4. upgrade mid-period
  console.log("\n[4] a mid-period upgrade tops up the difference exactly once");
  const toGrowth = await handleSubscriptionWebhook(A, {
    app_subscription: { id: "gid://shopify/AppSubscription/101", name: "growth", status: "active" },
  });
  assertEqual(toGrowth.plan, "growth", "upgraded to growth");
  assertEqual(await getCreditBalance(A, db), 400, "balance is the growth allowance (400)");
  const growthTopup = await db.creditLedger.findMany({ where: { shop: A, reason: "topup" } });
  assertEqual(growthTopup.length, 2, "one top-up per upgrade");
  const lastTopup = growthTopup.find((e) => e.entryKey.includes(":growth"));
  assert(lastTopup !== undefined, "growth top-up entry keyed by plan");
  assertEqual(lastTopup!.delta, 250, "growth top-up is the difference (400 - 150)");
  await ensureCredits(A, db);
  assertEqual(await getCreditBalance(A, db), 400, "repeated ensureCredits does not re-top-up");

  // ================================================================ 5. downgrade: no claw-back, lower next period
  console.log("\n[5] downgrading keeps remaining credits, the lower allowance applies next period");
  const cancelled = await handleSubscriptionWebhook(A, {
    app_subscription: { id: "gid://shopify/AppSubscription/101", name: "growth", status: "cancelled" },
  });
  assertEqual(cancelled.status, "cancelled", "subscription marked cancelled");
  assertEqual(await effectivePlan(A, db), "free", "effective plan is free after cancel");
  assertEqual(await getCreditBalance(A, db), 400, "remaining credits are not clawed back mid-period");
  const now = new Date();
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15, 12));
  const rolled = await ensureCredits(A, db, nextMonth);
  assertEqual(rolled.balance, 10, "next period grants the current (free) plan's 10");
  const adjusted = await db.creditLedger.findMany({ where: { shop: A, reason: "adjustment" } });
  assertEqual(adjusted.length, 1, "a rollover adjustment entry is recorded");
  assertEqual(adjusted[0].entryKey, `grant:${A}:${currentCreditPeriod(nextMonth)}`, "new period has its own grant key");

  // ================================================================ 6. reinstall
  console.log("\n[6] uninstall cancels the subscription; reinstalling starts on Free and can re-subscribe");
  await handleSubscriptionWebhook(B, { app_subscription: { id: "gid://shopify/AppSubscription/200", name: "pro", status: "active" } });
  assertEqual(await effectivePlan(B, db), "pro", "B is on pro");
  assertEqual(await getCreditBalance(B, db), 1200, "pro allowance is 1200");
  await markSubscriptionCancelled(B);
  assertEqual(await effectivePlan(B, db), "free", "after uninstall B is on free");
  const resubscribed = await handleSubscriptionWebhook(B, { app_subscription: { id: "gid://shopify/AppSubscription/201", name: "starter", status: "active" } });
  assertEqual(resubscribed.plan, "starter", "reinstall can subscribe again");
  assertEqual(resubscribed.subscriptionId, "gid://shopify/AppSubscription/201", "new subscription id recorded");

  // ================================================================ 7. charge ledger cannot double-charge
  console.log("\n[7] the credit ledger cannot double-charge");
  await cleanupShop(C);
  await ensureCredits(C, db); // 10 on free
  const key = `approval:${C}:attempt-1`;
  const [c1, c2, c3] = await Promise.all([
    chargeApprovalCredit({ shop: C, resultId: "r1", entryKey: key }, db),
    chargeApprovalCredit({ shop: C, resultId: "r1", entryKey: key }, db),
    chargeApprovalCredit({ shop: C, resultId: "r1", entryKey: key }, db),
  ]);
  assert(c1.ok && c2.ok && c3.ok, "same-key concurrent charges all report success");
  assertEqual(await getCreditBalance(C, db), 9, "exactly one credit was charged");
  assertEqual(await db.creditLedger.count({ where: { shop: C, reason: "approval" } }), 1, "one approval ledger row");
  const distinct = await Promise.all([
    chargeApprovalCredit({ shop: C, resultId: "r2", entryKey: `approval:${C}:2` }, db),
    chargeApprovalCredit({ shop: C, resultId: "r3", entryKey: `approval:${C}:3` }, db),
  ]);
  assert(distinct.every((r) => r.ok), "distinct attempts charge once each");
  assertEqual(await getCreditBalance(C, db), 7, "balance is 7 after two distinct charges");

  // Exhaust: balance is reduced to 0 by real charges, the next one is refused.
  for (let i = 0; i < 7; i++) {
    await chargeApprovalCredit({ shop: C, resultId: `r${i + 10}`, entryKey: `approval:${C}:x${i}` }, db);
  }
  assertEqual(await getCreditBalance(C, db), 0, "balance exhausted to 0");
  const refused = await chargeApprovalCredit({ shop: C, resultId: "r20", entryKey: `approval:${C}:x20` }, db);
  assert(!refused.ok && refused.reason === "insufficient_credits", "charge refused at 0 balance");
  assertEqual(await getCreditBalance(C, db), 0, "refused charge left balance at 0");
  // Refund exactly reverses one charge, idempotently.
  const refund1 = await refundApprovalCredit({ shop: C, resultId: "r1", chargeEntryKey: key, refundEntryKey: `refund:${C}:1` }, db);
  assertEqual(refund1.balance, 1, "refund restored one credit");
  await refundApprovalCredit({ shop: C, resultId: "r1", chargeEntryKey: key, refundEntryKey: `refund:${C}:1` }, db);
  assertEqual(await getCreditBalance(C, db), 1, "a repeated refund does not credit twice");
  assertEqual(await db.creditLedger.count({ where: { shop: C, reason: "refund" } }), 1, "one refund ledger row");

  // ================================================================ 8. daily AI spend caps
  console.log("\n[8] per-shop and global daily AI spend caps block paid calls before they are made");
  await cleanupShop(D);
  await db.costLedger.create({
    data: { shop: D, entryKey: `cap-seed:${D}:1`, stage: "background", provider: "test", costUsd: 9.5, createdAt: new Date() },
  });
  process.env.AI_DAILY_SPEND_CAP_PER_SHOP_USD = "10";
  process.env.AI_DAILY_SPEND_CAP_GLOBAL_USD = "0"; // disabled for this check
  const allowed = await assertWithinAISpendCap(db, D, 0.4);
  assert(allowed.ok, "a call that fits under the per-shop cap is allowed");
  const blockedShop = await assertWithinAISpendCap(db, D, 1);
  assert(!blockedShop.ok && blockedShop.scope === "shop", "a call that would exceed today's per-shop cap is blocked");
  assert((blockedShop.retryAfterMs ?? 0) > 0, "blocked call carries a retry delay");
  // A different shop is unaffected by D's spend.
  assert((await assertWithinAISpendCap(db, B, 1)).ok, "the per-shop cap does not block another shop");

  process.env.AI_DAILY_SPEND_CAP_PER_SHOP_USD = "0"; // disabled
  process.env.AI_DAILY_SPEND_CAP_GLOBAL_USD = "12";
  const blockedGlobal = await assertWithinAISpendCap(db, B, 5);
  assert(!blockedGlobal.ok && blockedGlobal.scope === "global", "a call that would exceed the global daily cap is blocked");
  assert((await assertWithinAISpendCap(db, B, 1)).ok, "a call under the global cap is allowed");

  // Spend from yesterday does not count toward today.
  await db.costLedger.create({
    data: { shop: D, entryKey: `cap-old:${D}:1`, stage: "background", provider: "test", costUsd: 5, createdAt: new Date(utcDayStart().getTime() - 1000) },
  });
  process.env.AI_DAILY_SPEND_CAP_PER_SHOP_USD = "10";
  const spentToday = await assertWithinAISpendCap(db, D, 0.4);
  assert(spentToday.ok, "yesterday's spend does not count against today's cap");

  // ================================================================ 9. cap defers text generation
  console.log("\n[9] an over-cap text generation job is deferred, not failed");
  await db.costLedger.create({
    data: { shop: D, entryKey: `cap-seed:${D}:2`, stage: "text_generate", provider: "test", costUsd: 20, createdAt: new Date() },
  });
  const productId = `gid://shopify/Product/${D}-1`;
  await db.product.create({
    data: {
      id: productId, shop: D, handle: "cap-product", title: "Cap Product", status: "ACTIVE",
      tags: [], issues: [], dimensions: [], images: [], sourceUpdatedAt: new Date(),
    },
  });
  const admin = new FakeShopifyAdmin([{ id: productId, updatedAt: new Date().toISOString(), title: "Cap Product", media: [], variants: [] }]);
  const batch = await db.textFixBatch.create({ data: { shop: D, brandTone: "professional" } });
  const fix = await db.textFix.create({
    data: {
      shop: D, batchId: batch.id, productId, productTitle: "Cap Product", handle: "cap-product",
      status: "queued", sourceSnapshot: {},
    },
  });
  let providerCalled = false;
  const pricedProvider: ListingAIProvider = {
    id: "priced-stub",
    estimateCostUsd() {
      return 1;
    },
    async generate() {
      providerCalled = true;
      return { suggestions: {}, costUsd: 0, providerId: "priced-stub" };
    },
  };
  const outcome = await runTextGenerate({ db, admin, provider: pricedProvider }, { shop: D, fixId: fix.id });
  assertEqual(outcome.kind, "deferred", "over-cap generation is deferred (retry later), not failed");
  assert(!providerCalled, "the paid AI call was never made");
  assertEqual((await db.textFix.findUniqueOrThrow({ where: { id: fix.id } })).status, "queued", "fix stays queued for the next window");
  assert((outcome.retryAfterMs ?? 0) > 0, "deferral carries a retry delay");

  delete process.env.AI_DAILY_SPEND_CAP_PER_SHOP_USD;
  delete process.env.AI_DAILY_SPEND_CAP_GLOBAL_USD;

  // ================================================================ 10. text-fix cap follows the plan
  console.log("\n[10] the monthly text-fix cap follows the billing plan");
  assertEqual(PLANS.free.textFixesPerMonth, 10, "free plan cap");
  assertEqual(PLANS.starter.textFixesPerMonth, 50, "starter plan cap");
  assertEqual(PLANS.growth.textFixesPerMonth, 250, "growth plan cap");
  assertEqual(PLANS.pro.textFixesPerMonth, 1000, "pro plan cap");
  await cleanupShop(D);
  await handleSubscriptionWebhook(D, { app_subscription: { id: "gid://shopify/AppSubscription/300", name: "pro", status: "active" } });
  const usagePro = await planUsage(D, db);
  assertEqual(usagePro.plan, "pro", "planUsage reflects the subscription plan");
  assertEqual(usagePro.cap, 1000, "pro text-fix cap applied");

  // ================================================================ 11. cross-shop isolation
  console.log("\n[11] credits and subscriptions are shop-scoped");
  const bBefore = await getCreditBalance(B, db);
  const aBefore = await getCreditBalance(A, db);
  await applySubscriptionState(C, { plan: "growth", status: "active", subscriptionId: "gid://shopify/AppSubscription/400" });
  assertEqual(await getCreditBalance(B, db), bBefore, "changing C's plan does not touch B's credits");
  assertEqual(await getCreditBalance(A, db), aBefore, "changing C's plan does not touch A's credits");
  assertEqual((await getSubscription(C, db)).plan, "growth", "C's subscription is its own");

  console.log(`\nAll ${passed} billing/credits/spend-cap assertions passed.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
