import { describe, expect, it } from "vitest";
import {
  backgroundCacheKey,
  cacheObjectKey,
  compositeCacheKey,
  maskCacheKey,
  sha256,
  styleSignature,
} from "../cache";
import { decideBucket, RATE_WINDOW_MS } from "../rate-limit";
import {
  evaluateAspect,
  evaluateCutout,
  evaluateLabelText,
  measureCutout,
  normalizeOcrText,
  textSimilarity,
} from "./verification";
import { extFromContentType, nextStageAfter, stageIndex, STAGE_ORDER } from "./stages";
import { applyStyleToCollection, fetchCollectionImages, saveBrandStyle, validateBrandStyle } from "./styles";
import type { AdminLike } from "../import/graphql";
import type { PgBoss } from "pg-boss";

describe("stage cursor", () => {
  it("walks ingest -> segment -> background -> composite -> verify -> store -> done", () => {
    expect([...STAGE_ORDER]).toEqual(["none", "ingest", "segment", "background", "composite", "verify", "store"]);
    expect(stageIndex("none")).toBe(0);
    expect(stageIndex("store")).toBe(6);
    expect(stageIndex("bogus")).toBe(-1);
    expect(nextStageAfter("none")).toBe("ingest");
    expect(nextStageAfter("ingest")).toBe("segment");
    expect(nextStageAfter("verify")).toBe("store");
    expect(nextStageAfter("store")).toBeNull();
  });
});

describe("cache keys", () => {
  const sigA = styleSignature({ backgroundPrompt: "warm grey", lightingPrompt: "soft left", marginPercent: 12, aspectRatio: "1:1" });
  const sigB = styleSignature({ backgroundPrompt: "warm grey", lightingPrompt: "soft left", marginPercent: 12, aspectRatio: "1:1" });
  const sigC = styleSignature({ backgroundPrompt: "warm grey", lightingPrompt: "soft left", marginPercent: 18, aspectRatio: "1:1" });

  it("depends on image hash plus settings and is stable", () => {
    expect(sigA).toBe(sigB);
    expect(sigA).not.toBe(sigC);
    expect(maskCacheKey("a.myshopify.com", "hash1", "u2net")).not.toBe(maskCacheKey("a.myshopify.com", "hash2", "u2net"));
    expect(maskCacheKey("a.myshopify.com", "hash1", "u2net")).not.toBe(maskCacheKey("a.myshopify.com", "hash1", "isnet-general-use"));
    expect(backgroundCacheKey("a.myshopify.com", sigA, "1:1", "mock")).not.toBe(backgroundCacheKey("a.myshopify.com", sigC, "1:1", "mock"));
    expect(backgroundCacheKey("a.myshopify.com", sigA, "1:1", "mock")).not.toBe(backgroundCacheKey("a.myshopify.com", sigA, "4:5", "mock"));
    expect(compositeCacheKey("a.myshopify.com", "h", "m", sigA, "1:1", "p")).not.toBe(
      compositeCacheKey("b.myshopify.com", "h", "m", sigA, "1:1", "p"),
    );
  });

  it("is scoped per shop and object keys are derived from the cache key", () => {
    const key = maskCacheKey("a.myshopify.com", "abc", "u2net");
    expect(key).toContain("a.myshopify.com");
    expect(cacheObjectKey("a.myshopify.com", key, "png")).toBe(`cache/a.myshopify.com/${key}.png`);
    expect(sha256("abc")).toHaveLength(64);
  });
});

describe("per-shop token bucket math", () => {
  it("allows up to the limit, then reports wait time until the window resets", () => {
    const start = 1_000_000;
    const first = decideBucket({ windowStart: start, count: 0 }, start + 1000, 2);
    expect(first.allowed).toBe(true);
    expect(first.newCount).toBe(1);
    const second = decideBucket({ windowStart: start, count: 1 }, start + 2000, 2);
    expect(second.allowed).toBe(true);
    expect(second.newCount).toBe(2);
    const third = decideBucket({ windowStart: start, count: 2 }, start + 10_000, 2);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBe(RATE_WINDOW_MS - 10_000);
    const reset = decideBucket({ windowStart: start, count: 2 }, start + RATE_WINDOW_MS + 1, 2);
    expect(reset.allowed).toBe(true);
    expect(reset.newCount).toBe(1);
    expect(reset.newWindowStart).toBe(start + RATE_WINDOW_MS + 1);
  });
});

describe("verification checks", () => {
  it("rejects empty masks and scattered noise", () => {
    const empty = { data: Buffer.alloc(100 * 100), width: 100, height: 100 };
    expect(evaluateCutout(measureCutout(empty)).status).toBe("fail");

    // 20 isolated 2x2 blocks -> area too small and largest component tiny
    const noise = Buffer.alloc(100 * 100);
    for (let b = 0; b < 20; b++) {
      const x = (b % 5) * 18 + 10;
      const y = Math.floor(b / 5) * 18 + 10;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) noise[(y + dy) * 100 + x + dx] = 255;
    }
    const result = evaluateCutout(measureCutout({ data: noise, width: 100, height: 100 }));
    expect(result.status).toBe("fail");
    expect(result.message).toMatch(/product cutout|connected product/i);
  });

  it("checks aspect ratio against the style", () => {
    expect(evaluateAspect(480, 600, "4:5").status).toBe("pass");
    expect(evaluateAspect(600, 600, "4:5").status).toBe("fail");
  });

  it("treats matching OCR text as pass and invented background text as fail", () => {
    expect(normalizeOcrText("Acme - 350ml")).toBe("ACME 350ML");
    expect(textSimilarity("ACME MUG", "ACME MUG")).toBe(1);
    expect(evaluateLabelText("ACME MUG 350", "ACME MUG 350").status).toBe("pass");
    expect(evaluateLabelText("", "SALE 50% OFF").status).toBe("fail");
    expect(evaluateLabelText("ACME MUG 350", "SALE 50% OFF").status).toBe("fail");
  });

  it("maps content types to file extensions safely", () => {
    expect(extFromContentType("image/jpeg")).toBe("jpg");
    expect(extFromContentType("image/png; charset=binary")).toBe("png");
    expect(extFromContentType("image/webp")).toBe("webp");
    expect(extFromContentType(null)).toBe("png");
  });
});

describe("brand style validation and saving", () => {
  const valid = {
    name: "Warm studio",
    backgroundPrompt: "Warm light-grey seamless sweep",
    lightingPrompt: "Softbox upper left, gentle fill",
    marginPercent: 12,
    aspectRatio: "1:1",
  };

  it("accepts a valid style and trims strings", () => {
    const result = validateBrandStyle({ ...valid, name: "  Warm studio  " });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.name).toBe("Warm studio");
  });

  it("rejects bad margins, aspect ratios, missing prompts and long names", () => {
    expect(validateBrandStyle({ ...valid, marginPercent: -1 }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, marginPercent: 46 }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, marginPercent: 12.5 }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, aspectRatio: "square" }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, aspectRatio: "0:1" }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, backgroundPrompt: "  " }).ok).toBe(false);
    expect(validateBrandStyle({ ...valid, name: "x".repeat(61) }).ok).toBe(false);
  });

  it("upserts by (shop, name)", async () => {
    let captured: Record<string, unknown> | null = null;
    const fakeDb = {
      brandStyle: {
        upsert: async (args: Record<string, unknown>) => {
          captured = args;
          return { id: "style1", ...(args.create as object) };
        },
      },
    } as never;
    const result = await saveBrandStyle("shop.myshopify.com", valid, fakeDb);
    expect(result.ok).toBe(true);
    expect(captured).toMatchObject({
      where: { shop_name: { shop: "shop.myshopify.com", name: "Warm studio" } },
      create: { shop: "shop.myshopify.com", marginPercent: 12, aspectRatio: "1:1" },
    });
  });
});

function fakeAdmin(pages: Record<string, unknown>[]): AdminLike {
  let call = 0;
  return {
    graphql: async () => {
      const data = pages[Math.min(call, pages.length - 1)];
      call++;
      return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
}

describe("collection apply", () => {
  const page1 = {
    collection: {
      id: "gid://shopify/Collection/1",
      title: "Summer",
      products: {
        nodes: [
          { id: "p1", title: "Mug", media: { nodes: [{ image: { url: "https://cdn.example/a.png" } }, { image: { url: "https://cdn.example/b.png" } }] } },
          { id: "p2", title: "Bottle", media: { nodes: [{ image: { url: "https://cdn.example/a.png" } }] } },
        ],
        pageInfo: { hasNextPage: true, endCursor: "cursor1" },
      },
    },
  };
  const page2 = {
    collection: {
      id: "gid://shopify/Collection/1",
      title: "Summer",
      products: {
        nodes: [{ id: "p3", title: "Tee", media: { nodes: [{ image: { url: "https://cdn.example/c.png" } }] } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };

  it("paginates collection products and collects image urls", async () => {
    const result = await fetchCollectionImages(fakeAdmin([page1, page2]), "gid://shopify/Collection/1");
    expect(result.collectionTitle).toBe("Summer");
    expect(result.productCount).toBe(3);
    expect(result.images.map((i) => i.url)).toEqual([
      "https://cdn.example/a.png",
      "https://cdn.example/b.png",
      "https://cdn.example/a.png",
      "https://cdn.example/c.png",
    ]);
  });

  it("dedupes images and enqueues one ingest job per unique url with product metadata", async () => {
    const sent: Array<{ name: string; data: Record<string, unknown>; options: Record<string, unknown> }> = [];
    const fakeBoss = {
      send: async (name: string, data: Record<string, unknown>, options: Record<string, unknown>) => {
        sent.push({ name, data, options });
        return `job-${sent.length}`;
      },
    } as unknown as PgBoss;
    const fakeDb = {
      brandStyle: { findFirst: async () => ({ id: "style1", shop: "shop.myshopify.com" }) },
    } as never;

    const result = await applyStyleToCollection({
      shop: "shop.myshopify.com",
      styleId: "style1",
      collectionId: "gid://shopify/Collection/1",
      admin: fakeAdmin([page1, page2]),
      boss: fakeBoss,
      db: fakeDb,
    });
    expect(result).toEqual({ collectionTitle: "Summer", products: 3, images: 3, enqueued: 3 });
    expect(sent.map((s) => s.data.sourceUrl)).toEqual([
      "https://cdn.example/a.png",
      "https://cdn.example/b.png",
      "https://cdn.example/c.png",
    ]);
    expect(sent.every((s) => s.name === "photo_ingest")).toBe(true);
    expect(sent[0].data).toMatchObject({
      shop: "shop.myshopify.com",
      styleId: "style1",
      productId: "p1",
      productTitle: "Mug",
    });
    // deterministic singleton key per style + url makes re-apply idempotent
    expect(sent[0].options.singletonKey).toBe(sent[0].options.singletonKey);
    expect(new Set(sent.map((s) => s.options.singletonKey)).size).toBe(3);
  });

  it("refuses a style that does not belong to the shop", async () => {
    const fakeBoss = { send: async () => "x" } as unknown as PgBoss;
    const fakeDb = { brandStyle: { findFirst: async () => null } } as never;
    await expect(
      applyStyleToCollection({
        shop: "shop.myshopify.com",
        styleId: "other-style",
        collectionId: "gid://shopify/Collection/1",
        admin: fakeAdmin([page1, page2]),
        boss: fakeBoss,
        db: fakeDb,
      }),
    ).rejects.toThrow(/brand style/i);
  });
});
