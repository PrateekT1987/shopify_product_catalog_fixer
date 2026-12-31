/**
 * End-to-end verification of the queued photo pipeline against real Postgres,
 * real pg-boss, and S3-compatible storage (s3mock via docker-compose).
 *
 *   docker compose up -d postgres s3mock
 *   npm run e2e:photo
 *
 * Exercises: ingest/segment/background/composite/verify/store, content-hash
 * dedupe, mask + background + composite caching, idempotent re-ingest, cost
 * ledger per job, crash-resume from the stage cursor, per-shop rate limiting,
 * max 2 retries, verification failure handling, collection apply with
 * pagination, and brand-style-specific outputs.
 */
import "./e2e-env";
import http from "node:http";
import { AddressInfo } from "node:net";
import sharp from "sharp";
import db from "../app/db.server";
import { getObjectStore } from "../app/lib/storage";
import { MockImageProvider, type ImageBackgroundProvider, type BackgroundRequest, type BackgroundResult } from "../app/lib/ai/image-provider";
import { HeuristicSegmenter, type Segmenter } from "../app/lib/photo/segment";
import {
  runIngest,
  runSegment,
  runBackground,
  runComposite,
  runVerifyStage,
  type PipelineDeps,
} from "../app/lib/photo/stages";
import {
  enqueueIngest,
  getBoss,
  resumeIncomplete,
  startWorkers,
  stopBoss,
} from "../app/lib/photo/queue";
import { costSummary } from "../app/lib/photo/cost";
import { saveBrandStyle, applyStyleToCollection } from "../app/lib/photo/styles";
import { consumeShopToken } from "../app/lib/rate-limit";
import { sha256 } from "../app/lib/cache";
import { ensureBucket } from "./ensure-bucket";
import type { AdminLike } from "../app/lib/import/graphql";

const TEST_SHOP = "e2e-photo.myshopify.com";
const FAIL_SHOP = "e2e-fail.myshopify.com";
const RATE_SHOP = "e2e-rate.myshopify.com";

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

async function productSvg(width: number, height: number, fill: string): Promise<Buffer> {
  const x0 = Math.round(width * 0.26);
  const x1 = Math.round(width * 0.74);
  const y0 = Math.round(height * 0.22);
  const y1 = Math.round(height * 0.8);
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="${width}" height="${height}" fill="#ededed"/>
    <rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="24" fill="${fill}"/>
    <rect x="${x0 + 30}" y="${y0 + 40}" width="${x1 - x0 - 60}" height="26" rx="6" fill="#ffffff"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function cleanupShop(shop: string): Promise<void> {
  await db.costLedger.deleteMany({ where: { shop } });
  await db.imageResult.deleteMany({ where: { shop } });
  await db.imageAsset.deleteMany({ where: { shop } });
  await db.brandStyle.deleteMany({ where: { shop } });
  await db.cacheEntry.deleteMany({ where: { shop } });
  await db.shopRateState.deleteMany({ where: { shop } });
}

async function main(): Promise<void> {
  await ensureBucket();
  await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "pgboss_e2e" CASCADE');
  await cleanupShop(TEST_SHOP);
  await cleanupShop(FAIL_SHOP);
  await cleanupShop(RATE_SHOP);

  // --- fixtures served over HTTP (ingest fetches by URL)
  const imgA = await productSvg(600, 600, "#c62828");
  const imgB = await productSvg(600, 800, "#1565c0");
  const imgD = await productSvg(500, 500, "#2e7d32");
  const imgE = await productSvg(700, 700, "#6a1b9a");
  const imgF = await productSvg(600, 600, "#ef6c00");
  const routes: Record<string, Buffer> = {
    "/a.png": imgA,
    "/b.png": imgB,
    "/d.png": imgD,
    "/e.png": imgE,
    "/flaky.png": imgF,
    "/dup.png": imgA, // identical bytes to /a.png under a different URL
  };
  let flakyHits = 0;
  let always500Hits = 0;
  let base = "";
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/always500.png") {
      always500Hits++;
      res.statusCode = 500;
      res.end("upstream down");
      return;
    }
    if (path === "/flaky.png") {
      flakyHits++;
      if (flakyHits === 1) {
        res.statusCode = 503;
        res.end("try again");
        return;
      }
    }
    if (path === "/missing.png") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const body = routes[path];
    if (!body) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "image/png");
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // --- counting instrumentation around the local implementations
  const counts = { segment: 0, background: 0 };
  const heuristic = new HeuristicSegmenter();
  const segmenter: Segmenter = {
    id: heuristic.id,
    async segment(input) {
      counts.segment++;
      return heuristic.segment(input);
    },
  };
  const mock = new MockImageProvider();
  const provider: ImageBackgroundProvider = {
    id: mock.id,
    estimateCostUsd() {
      return 0.04;
    },
    async generate(request: BackgroundRequest): Promise<BackgroundResult> {
      counts.background++;
      const result = await mock.generate(request);
      return { ...result, costUsd: 0.04 }; // pretend a paid API call
    },
  };

  const boss = await getBoss();
  try {
    // ---------------------------------------------------------------- setup
    const style1 = await saveBrandStyle(TEST_SHOP, {
      name: "E2E Studio 1:1",
      backgroundPrompt: "Warm light-grey studio sweep",
      lightingPrompt: "Softbox upper left, gentle fill",
      marginPercent: 12,
      aspectRatio: "1:1",
    });
    if (!style1.ok) throw new Error(style1.errors.join("; "));
    const style2 = await saveBrandStyle(TEST_SHOP, {
      name: "E2E Studio 4:5",
      backgroundPrompt: "Cool blue-grey seamless backdrop",
      lightingPrompt: "Even bright studio light",
      marginPercent: 15,
      aspectRatio: "4:5",
    });
    if (!style2.ok) throw new Error(style2.errors.join("; "));

    await startWorkers(boss, { segmenter, provider, ocrEnabled: false });

    // ---------------------------------------------------------------- 1. batch run + cache + dedupe
    console.log("\n[1] queue run: ingest -> segment -> background -> composite -> verify -> store");
    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/a.png`, productId: "pA", productTitle: "Red Mug" });
    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/b.png`, productId: "pB", productTitle: "Blue Bottle" });
    // duplicate bytes under a different URL + same style -> same ImageAsset/ImageResult (content hash)
    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/dup.png`, productId: "pA2", productTitle: "Red Mug Copy" });

    await waitUntil("style1 first batch stored", async () => {
      const total = await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style1.style.id } });
      const stored = await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style1.style.id, status: "stored" } });
      const failed = await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style1.style.id, status: "failed" } });
      return total === 2 && stored === 2 && failed === 0;
    });
    assertEqual(counts.segment, 2, "segmenter ran once for red mug bytes and once for blue bottle (hash dedupe)");
    assertEqual(counts.background, 1, "background generated once per style and shared by both images");

    const style1Results = await db.imageResult.findMany({ where: { shop: TEST_SHOP, brandStyleId: style1.style.id } });
    assertEqual(style1Results.length, 2, "two ImageResult rows (duplicate URL bytes collapse onto one result)");
    const style1Cost = style1Results.reduce((s, r) => s + r.costUsd, 0);
    assert(Math.abs(style1Cost - 0.04) < 1e-9, `cost is recorded once for the paid background call (got ${style1Cost})`);
    for (const r of style1Results) {
      assert(r.stage === "store" && r.status === "stored" && r.failedStage === null, `result ${r.id} reached store`);
      const checks = r.checks as unknown as {
        verdict: string;
        reason: string;
        checks: Array<{ id: string; status: string; message: string }>;
      };
      assert(
        checks.verdict === "pass" &&
          Array.isArray(checks.checks) &&
          checks.checks.length === 7 &&
          checks.checks.every((c) => c.status === "pass" || c.status === "skipped"),
        "verification passed with all checks pass/skipped and is persisted",
      );
      assert(typeof checks.reason === "string" && checks.reason.length > 20, "verdict includes a plain-language reason");
    }

    const store = getObjectStore();
    const redAsset = await db.imageAsset.findUnique({ where: { shop_hash: { shop: TEST_SHOP, hash: sha256(imgA) } } });
    const redResult = style1Results.find((r) => r.imageAssetId === redAsset?.id);
    if (!redResult) throw new Error("red result not found");
    assert(redResult.finalKey === `results/${TEST_SHOP}/${redResult.id}/final.png`, "final key is stable per result");
    assert(await store.exists(redResult.finalKey!), "final image object exists in S3-compatible storage");
    assert(await store.exists(`results/${TEST_SHOP}/${redResult.id}/manifest.json`), "manifest object exists");
    const finalMeta = await sharp(await store.get(redResult.finalKey!)).metadata();
    assert(finalMeta.width === finalMeta.height, "1:1 style produced a square final image");
    const manifest = JSON.parse((await store.get(`results/${TEST_SHOP}/${redResult.id}/manifest.json`)).toString("utf8"));
    assertEqual(manifest.style.aspectRatio, "1:1", "manifest records the brand style aspect");
    assertEqual(manifest.checks.checks.length, 7, "manifest records verification checks");
    assertEqual(manifest.checks.verdict, "pass", "manifest records the verification verdict");

    // original stored untouched, byte-identical
    const originalKey = `originals/${TEST_SHOP}/${sha256(imgA)}.png`;
    assert(await store.exists(originalKey), "original image stored under content hash key");
    assert((await store.get(originalKey)).equals(imgA), "stored original bytes are identical to the source (never modified)");

    // ---------------------------------------------------------------- 2. idempotent re-ingest
    console.log("\n[2] idempotent re-ingest");
    const ledgerBefore = await db.costLedger.count({ where: { shop: TEST_SHOP } });
    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/a.png`, productId: "pA", productTitle: "Red Mug" });
    await sleep(1500);
    assertEqual(await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style1.style.id } }), 2, "re-ingest added no new results");
    assertEqual(counts.segment, 2, "re-ingest did not re-run segmentation");
    assertEqual(counts.background, 1, "re-ingest did not re-generate the background");
    assertEqual(await db.costLedger.count({ where: { shop: TEST_SHOP } }), ledgerBefore, "re-ingest recorded no duplicate cost entries");

    // ---------------------------------------------------------------- 3. crash-resume from stage cursor
    console.log("\n[3] resume from stage cursor (crash simulation)");
    const deps: PipelineDeps = { db, store, segmenter, provider };
    const dIngest = await runIngest(
      deps,
      { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/d.png`, productId: "pD", productTitle: "Green Box" },
      { attempt: 0 },
    );
    assertEqual(dIngest.next, "segment", "manual ingest stops before segmentation");
    const dSeg = await runSegment(deps, { shop: TEST_SHOP, resultId: dIngest.resultId }, { attempt: 0 });
    assert(dSeg.kind === "next" && dSeg.next === "background", "manual segment completes and would enqueue background");
    assertEqual(counts.segment, 3, "segmentation ran for the green box");
    // worker "crashed" before enqueuing background -> resume must continue from the cursor
    const resumed = await resumeIncomplete(boss, { shop: TEST_SHOP, styleId: style1.style.id });
    assertEqual(resumed.requeued, 1, "resume re-queued exactly the unfinished green box run");
    await waitUntil("resumed result stored", async () => {
      const row = await db.imageResult.findUnique({ where: { id: dIngest.resultId } });
      return row?.status === "stored";
    });
    assertEqual(counts.segment, 3, "resume skipped completed segmentation");
    assertEqual(counts.background, 1, "resume reused the cached style background (no new provider call)");
    assertEqual((await resumeIncomplete(boss, { shop: TEST_SHOP, styleId: style1.style.id })).requeued, 0, "resume is a no-op once everything is stored");

    // ---------------------------------------------------------------- 4. retries: transient then success, persistent capped at 2
    console.log("\n[4] retries (max 2)");
    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/flaky.png`, productId: "pF", productTitle: "Flaky Product" });
    await waitUntil(
      "flaky image stored after one retry",
      async () => (await db.imageResult.findFirst({ where: { shop: TEST_SHOP, productTitle: "Flaky Product", status: "stored" } })) !== null,
      30_000,
    );
    assertEqual(flakyHits, 2, "transient HTTP 503 was retried once and then succeeded");

    await enqueueIngest(boss, { shop: TEST_SHOP, styleId: style1.style.id, sourceUrl: `${base}/always500.png`, productId: "pX", productTitle: "Always Fails" });
    await waitUntil("persistent failure attempted 3 times", async () => always500Hits >= 3, 30_000);
    await sleep(2500);
    assertEqual(always500Hits, 3, "ingest stopped after 1 initial attempt + 2 retries");
    assertEqual(await db.imageResult.count({ where: { shop: TEST_SHOP, productTitle: "Always Fails" } }), 0, "no result row for an image that never downloaded");

    // ---------------------------------------------------------------- 5. cost ledger totals
    console.log("\n[5] cost ledger");
    const summary = await costSummary(db, TEST_SHOP);
    assert(Math.abs(summary.totalUsd - 0.04) < 1e-9, `ledger total is $0.04 (one paid style background), got ${summary.totalUsd}`);
    const storedCount = await db.imageResult.count({ where: { shop: TEST_SHOP, status: "stored" } });
    assertEqual(storedCount, 4, "four stored results for style1 (red, blue, green, flaky)");
    const ledgerCount = await db.costLedger.count({ where: { shop: TEST_SHOP } });
    assertEqual(ledgerCount, storedCount * 6, "one ledger row per result+stage (retries never double-count a stage)");
    const costByResult = await db.costLedger.groupBy({ by: ["resultId"], where: { shop: TEST_SHOP }, _sum: { costUsd: true } });
    assert(costByResult.every((r) => r.resultId !== null), "every cost entry is attributed to a pipeline result");

    // ---------------------------------------------------------------- 6. per-shop rate limit (Postgres bucket)
    console.log("\n[6] per-shop rate limit");
    const previousLimit = process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE;
    process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE = "2";
    try {
      const t1 = await consumeShopToken(RATE_SHOP);
      const t2 = await consumeShopToken(RATE_SHOP);
      const t3 = await consumeShopToken(RATE_SHOP);
      assert(t1.allowed && t2.allowed, "first two tokens allowed for the shop in the window");
      assert(!t3.allowed && t3.retryAfterMs > 0 && t3.retryAfterMs <= 60_000, "third token denied with a wait time");
    } finally {
      if (previousLimit === undefined) delete process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE;
      else process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE = previousLimit;
      await db.shopRateState.deleteMany({ where: { shop: RATE_SHOP } });
    }

    // ---------------------------------------------------------------- 7. apply a second style across a collection
    console.log("\n[7] apply brand style across a collection (read-only paginated query)");
    const collectionPage1 = {
      collection: {
        id: "gid://shopify/Collection/999",
        title: "Summer Collection",
        products: {
          nodes: [
            {
              id: "gid://shopify/Product/pD",
              title: "Green Box",
              media: { nodes: [{ image: { url: `${base}/d.png` } }, { image: { url: `${base}/e.png` } }] },
            },
            {
              id: "gid://shopify/Product/pE",
              title: "Purple Thing",
              media: { nodes: [{ image: { url: `${base}/a.png` } }] },
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
        },
      },
    };
    const collectionPage2 = {
      collection: {
        id: "gid://shopify/Collection/999",
        title: "Summer Collection",
        products: {
          nodes: [
            {
              id: "gid://shopify/Product/pD2",
              title: "Green Box Again",
              media: { nodes: [{ image: { url: `${base}/d.png` } }, { image: { url: `${base}/e.png` } }] },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    };
    let graphqlCalls = 0;
    const admin: AdminLike = {
      graphql: async (_query, options) => {
        graphqlCalls++;
        const after = (options?.variables as { after?: string | null } | undefined)?.after ?? null;
        const data = after ? collectionPage2 : collectionPage1;
        return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
      },
    };
    const applied = await applyStyleToCollection({
      shop: TEST_SHOP,
      styleId: style2.style.id,
      collectionId: "gid://shopify/Collection/999",
      admin,
      boss,
      db,
    });
    assertEqual(graphqlCalls, 2, "collection query paginated across two pages");
    assertEqual(applied.collectionTitle, "Summer Collection", "collection title returned");
    assertEqual(applied.images, 3, "duplicate image URLs across products/pages deduped (d, e, a)");
    assertEqual(applied.enqueued, 3, "three ingest jobs enqueued for the new style");

    await waitUntil("style2 collection results stored", async () => {
      const total = await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style2.style.id } });
      const stored = await db.imageResult.count({ where: { shop: TEST_SHOP, brandStyleId: style2.style.id, status: "stored" } });
      return total === 3 && stored === 3;
    }, 40_000);
    assertEqual(counts.background, 2, "second style generated its own background once and reused it for 3 images");
    assertEqual(counts.segment, 5, "only the new purple image needed segmentation; red/green masks came from cache");

    const style2Results = await db.imageResult.findMany({ where: { shop: TEST_SHOP, brandStyleId: style2.style.id } });
    for (const r of style2Results) {
      const m = await sharp(await store.get(r.finalKey!)).metadata();
      assert(m.width! / m.height! > 0.79 && m.width! / m.height! < 0.81, "4:5 style produced a 4:5 final image");
    }
    const redStyle2 = style2Results.find((r) => r.imageAssetId === redResult.imageAssetId)!;
    assert(redStyle2 && redStyle2.id !== redResult.id, "same image with a different style is a separate result");
    assertEqual((await costSummary(db, TEST_SHOP)).totalUsd.toFixed(2), "0.08", "second style added one more paid background ($0.04 -> $0.08 total)");
    assertEqual(await db.costLedger.count({ where: { shop: TEST_SHOP } }), (storedCount + 3) * 6, "all 7 stored results have exactly 6 stage entries each");

    // ---------------------------------------------------------------- 8. verification failure is recorded
    console.log("\n[8] verification failure marks the run failed without retrying");
    const failStyle = await saveBrandStyle(FAIL_SHOP, {
      name: "Failure Style",
      backgroundPrompt: "White",
      lightingPrompt: "Soft",
      marginPercent: 10,
      aspectRatio: "1:1",
    });
    if (!failStyle.ok) throw new Error(failStyle.errors.join("; "));
    const emptyMaskPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#000000" } }).png().toBuffer();
    const emptySegmenter: Segmenter = { id: "empty-v1", segment: async () => ({ maskPng: emptyMaskPng, width: 64, height: 64 }) };
    const failDeps: PipelineDeps = { db, store, segmenter: emptySegmenter, provider: new MockImageProvider(), ocrEnabled: false };
    const failIngest = await runIngest(failDeps, { shop: FAIL_SHOP, styleId: failStyle.style.id, sourceUrl: `${base}/a.png`, productId: "f1", productTitle: "Empty Mask" }, { attempt: 0 });
    const failSeg = await runSegment(failDeps, { shop: FAIL_SHOP, resultId: failIngest.resultId }, { attempt: 0 });
    assert(failSeg.kind === "next", "failure test: segment stage handoff");
    const failBg = await runBackground(failDeps, { shop: FAIL_SHOP, resultId: failIngest.resultId }, { attempt: 0 });
    assert(failBg.kind === "next", "failure test: background stage handoff");
    const failComp = await runComposite(failDeps, { shop: FAIL_SHOP, resultId: failIngest.resultId }, { attempt: 0 });
    assert(failComp.kind === "next", "failure test: composite stage handoff");
    const failVerify = await runVerifyStage(failDeps, { shop: FAIL_SHOP, resultId: failIngest.resultId }, { attempt: 0 });
    assert(failVerify.kind === "failed", "verify stage returns failed for an empty mask");
    const failedRow = await db.imageResult.findUnique({ where: { id: failIngest.resultId } });
    assert(failedRow?.status === "failed" && failedRow?.failedStage === "verify", "failed result is marked failed at verify");
    assert((failedRow?.error ?? "").includes("No product was found"), "error explains the failing check in plain language");
    const failedChecks = failedRow?.checks as unknown as {
      verdict: string;
      checks: Array<{ id: string; status: string }>;
    };
    assert(
      failedChecks.verdict === "fail" && failedChecks.checks.some((c) => c.id === "cutout" && c.status === "fail"),
      "failed check details are persisted",
    );

    console.log(`\nE2E PASSED: ${passed} assertions`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopBoss();
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error("\nE2E FAILED:", error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
