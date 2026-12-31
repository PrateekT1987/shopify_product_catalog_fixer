/**
 * Load test: run text-fix generation for 2,000 products and report
 * throughput + latency. Uses real Postgres and the MockListingProvider.
 *
 *   DATABASE_URL=... npm run load-test:text
 *
 * It does NOT call any external AI provider (mock is $0), so it measures the
 * app's own overhead: DB reads/writes, guardrail scans, ledger writes.
 *
 * Reports p50/p95/p99 latency per product, overall throughput, and error rate.
 */
import "./e2e-env";
// Disable rate limiting for the load test so it measures raw generation
// throughput rather than the operational rate cap.
process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE = "10000";
import db from "../app/db.server";
import { runTextGenerate } from "../app/lib/text-fix/service";
import { MockListingProvider } from "../app/lib/ai/listing-provider";
import { FakeShopifyAdmin } from "../app/lib/publish/fake-shopify";

const SHOP = "load-test-text.myshopify.com";
const PRODUCT_COUNT = 2_000;
const CONCURRENCY = 20;

interface FixRef {
  id: string;
  productId: string;
}

let passed = 0;
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed++;
  console.log(`  ok  ${message}`);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  assert(actual === expected, `${message} (expected ${String(expected)}, got ${String(actual)})`);
}

const latency: number[] = [];
let errors = 0;

async function cleanupShop(shop: string): Promise<void> {
  await db.creditLedger.deleteMany({ where: { shop } });
  await db.shopCredit.deleteMany({ where: { shop } });
  await db.appSubscription.deleteMany({ where: { shop } });
  await db.textFixUsage.deleteMany({ where: { shop } });
  await db.textFixBatch.deleteMany({ where: { shop } });
  await db.textFix.deleteMany({ where: { shop } });
  await db.textFieldSuggestion.deleteMany({ where: { shop } });
  await db.product.deleteMany({ where: { shop } });
}

class Semaphore {
  private permits: number;
  private queue: Array<() => void> = [];
  constructor(n: number) {
    this.permits = n;
  }
  acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }
  release(): void {
    const resolve = this.queue.shift();
    if (resolve) {
      resolve();
    } else {
      this.permits++;
    }
  }
}

async function main(): Promise<void> {
  await cleanupShop(SHOP);

  // Seed 2,000 products.
  console.log(`\nSeeding ${PRODUCT_COUNT} products…`);
  const admin = new FakeShopifyAdmin([]);
  const batch = await db.textFixBatch.create({ data: { shop: SHOP, brandTone: "professional" } });

  const seed0 = Date.now();
  for (let i = 0; i < PRODUCT_COUNT; i++) {
    const productId = `gid://shopify/Product/lt-${i}`;
    const title = `Load Test Product ${i}`;
    const handle = `load-test-product-${i}`;
    admin.addProduct({
      id: productId,
      title,
      handle,
      status: "ACTIVE",
      updatedAt: "2026-12-31T00:00:00.000Z",
      description: `<p>A product for load testing number ${i}.</p>`,
      productType: i % 3 === 0 ? "Widget" : i % 3 === 1 ? "Gadget" : "Tool",
      vendor: `Vendor ${i % 50}`,
      tags: ["load-test", `batch-${i % 20}`],
      seo: { title: null, description: null },
      media: [
        { id: `${productId}-m1`, mediaContentType: "IMAGE", url: `https://cdn.example/lt-${i}-1.jpg`, altText: null, status: "READY" },
      ],
      variants: [],
    });
    await db.product.create({
      data: {
        id: productId,
        shop: SHOP,
        handle,
        title,
        status: "ACTIVE",
        tags: ["load-test", `batch-${i % 20}`],
        issues: [],
        dimensions: [],
        images: [{ url: `https://cdn.example/lt-${i}-1.jpg`, width: 800, height: 800, alt: null }],
        sourceUpdatedAt: new Date("2026-12-31T00:00:00.000Z"),
      },
    });
  }
  const seedMs = Date.now() - seed0;
  console.log(`  seeded ${PRODUCT_COUNT} products in ${seedMs}ms (${(PRODUCT_COUNT / (seedMs / 1000)).toFixed(0)}/s)`);

  // Create one fix per product in the batch.
  const fixes: FixRef[] = [];
  for (let i = 0; i < PRODUCT_COUNT; i++) {
    const productId = `gid://shopify/Product/lt-${i}`;
    const fix = await db.textFix.create({
      data: {
        shop: SHOP,
        batchId: batch.id,
        productId,
        productTitle: `Load Test Product ${i}`,
        handle: `load-test-product-${i}`,
        status: "queued",
        sourceSnapshot: {},
      },
    });
    fixes.push({ id: fix.id, productId });
  }
  console.log(`  created ${fixes.length} fixes`);

  // Run generation with bounded concurrency via an index queue.
  const adminRef = admin;
  const provider = new MockListingProvider();
  let nextIndex = 0;
  const sem = new Semaphore(CONCURRENCY);
  const start = Date.now();
  let completed = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < fixes.length) {
      const fix = fixes[nextIndex++];
      await sem.acquire();
      const t = Date.now();
      try {
        await runTextGenerate({ db, admin: adminRef, provider }, { shop: SHOP, fixId: fix.id });
        latency.push(Date.now() - t);
      } catch (error) {
        errors++;
        latency.push(Date.now() - t);
        console.error(`  fix ${fix.id} errored: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        sem.release();
        completed++;
        if (completed % 200 === 0) {
          const elapsed = (Date.now() - start) / 1000;
          console.log(`  ${completed}/${PRODUCT_COUNT} (${(completed / elapsed).toFixed(0)}/s)`);
        }
      }
    }
  };

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  await Promise.all(workers);

  const totalMs = Date.now() - start;
  latency.sort((a, b) => a - b);
  const p50 = latency[Math.floor(latency.length * 0.5)];
  const p95 = latency[Math.floor(latency.length * 0.95)];
  const p99 = latency[Math.floor(latency.length * 0.99)];
  const throughput = (PRODUCT_COUNT / (totalMs / 1000)).toFixed(1);

  console.log(`\nLoad test results (${PRODUCT_COUNT} products, concurrency ${CONCURRENCY}):`);
  console.log(`  total time:   ${totalMs}ms`);
  console.log(`  throughput:   ${throughput} products/s`);
  console.log(`  errors:       ${errors}`);
  console.log(`  p50 latency:  ${p50}ms`);
  console.log(`  p95 latency:  ${p95}ms`);
  console.log(`  p99 latency:  ${p99}ms`);

  assert(errors === 0, "zero generation errors");
  assert(p95 < 5_000, `p95 latency under 5s (got ${p95}ms)`);
  assert(p99 < 10_000, `p99 latency under 10s (got ${p99}ms)`);
  assert(Number(throughput) > 10, `throughput above 10/s (got ${throughput})`);

  const done = await db.textFix.count({ where: { shop: SHOP, status: "needs_review" } });
  assertEqual(done, PRODUCT_COUNT, `all ${PRODUCT_COUNT} fixes reached needs_review`);

  console.log(`\nAll ${passed} load-test assertions passed.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
