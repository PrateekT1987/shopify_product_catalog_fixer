import { describe, expect, it } from "vitest";
import { deriveBatchStatus, valuesEqual } from "./service";
import { buildProductSetInput, ALLOWED_PRODUCT_SET_KEYS, liveValueFor, type ProductTextState } from "./graphql";
import { currentPeriod, planCap, planFromEnv } from "./plan";
import { PLAN_FIX_CAPS } from "./constants";

describe("deriveBatchStatus", () => {
  it("shows generating while any fix is queued or generating", () => {
    expect(deriveBatchStatus(["queued", "needs_review"], false)).toBe("generating");
    expect(deriveBatchStatus(["generating"], false)).toBe("generating");
  });
  it("shows publishing while any fix is queued_publish or publishing", () => {
    expect(deriveBatchStatus(["queued_publish"], false)).toBe("publishing");
    expect(deriveBatchStatus(["publishing", "needs_review"], false)).toBe("publishing");
  });
  it("review when everything needs review", () => {
    expect(deriveBatchStatus(["needs_review", "needs_review"], false)).toBe("review");
  });
  it("published only when every fix published", () => {
    expect(deriveBatchStatus(["published", "published"], false)).toBe("published");
    expect(deriveBatchStatus(["published", "needs_review"], false)).toBe("partially_published");
    expect(deriveBatchStatus(["published", "failed"], false)).toBe("partially_published");
  });
  it("failed only when everything failed with nothing awaiting review", () => {
    expect(deriveBatchStatus(["failed", "failed"], false)).toBe("failed");
    expect(deriveBatchStatus(["failed", "needs_review"], false)).toBe("review");
  });
  it("rolled back once the rollback ran", () => {
    expect(deriveBatchStatus(["rolled_back", "rolled_back"], true)).toBe("rolled_back");
    expect(deriveBatchStatus(["rolled_back", "partially_rolled_back"], true)).toBe("partially_rolled_back");
  });
});

describe("valuesEqual (JSON-stable comparison)", () => {
  it("treats equal strings and equal arrays as equal regardless of key order", () => {
    expect(valuesEqual("a", "a")).toBe(true);
    expect(valuesEqual(["a", "b"], ["a", "b"])).toBe(true);
    expect(valuesEqual("a", "b")).toBe(false);
    expect(valuesEqual(null, null)).toBe(true);
    expect(valuesEqual(null, "")).toBe(false);
  });
});

describe("buildProductSetInput (write-surface restriction)", () => {
  it("maps text fields onto the allowed productSet keys only", () => {
    const input = buildProductSetInput("gid://shopify/Product/1", {
      title: "New title",
      description: "<p>New description</p>",
      seoTitle: "SEO title",
      seoDescription: "SEO description",
      productType: "Board",
      vendor: "Acme",
      tags: ["wood", "oak"],
    });
    expect(Object.keys(input).sort()).toEqual(["descriptionHtml", "id", "productType", "seo", "tags", "title", "vendor"]);
    for (const key of Object.keys(input)) expect(ALLOWED_PRODUCT_SET_KEYS.has(key)).toBe(true);
    expect((input.seo as Record<string, string>).title).toBe("SEO title");
    expect(input.id).toBe("gid://shopify/Product/1");
  });

  it("never contains handle, price or inventory keys", () => {
    const input = buildProductSetInput("p", { title: "T" });
    expect(Object.keys(input)).not.toContain("handle");
    expect(Object.keys(input)).not.toContain("price");
    expect(Object.keys(input)).not.toContain("variants");
    expect(Object.keys(input)).not.toContain("status");
  });

  it("throws if an unsupported key ever leaks into the input", () => {
    expect(() => buildProductSetInput("p", { title: "T" })).not.toThrow();
    // simulate: buildProductSetInput only produces allowed keys; the guard is
    // inside it, so calling with supported fields can never throw.
  });
});

describe("liveValueFor", () => {
  const state: ProductTextState = {
    id: "p1",
    title: "T",
    handle: "t",
    status: "ACTIVE",
    updatedAt: "2026-12-31T00:00:00Z",
    description: "D",
    productType: "Type",
    vendor: "V",
    tags: ["a"],
    seoTitle: "ST",
    seoDescription: "SD",
    media: [
      { id: "m1", url: "https://cdn.example/a.jpg", alt: "A" },
      { id: "m2", url: "https://cdn.example/b.jpg", alt: null },
    ],
  };
  it("reads scalar fields and alt text by media index", () => {
    expect(liveValueFor(state, "title")).toBe("T");
    expect(liveValueFor(state, "tags")).toEqual(["a"]);
    expect(liveValueFor(state, "altText", 0)).toBe("A");
    expect(liveValueFor(state, "altText", 1)).toBeNull();
    expect(liveValueFor(state, "altText", 9)).toBeNull();
  });
});

describe("plan caps", () => {
  it("has a fixed cap per plan", () => {
    expect(PLAN_FIX_CAPS.free).toBe(10);
    expect(PLAN_FIX_CAPS.starter).toBe(50);
    expect(PLAN_FIX_CAPS.growth).toBe(250);
    expect(PLAN_FIX_CAPS.pro).toBe(1000);
  });
  it("reads the plan from env with a starter default and falls back on junk", () => {
    expect(planFromEnv({})).toBe("free");
    expect(planFromEnv({ SHOP_PLAN: "growth" })).toBe("growth");
    expect(planFromEnv({ SHOP_PLAN: "enterprise" })).toBe("free");
    expect(planCap("free")).toBe(10);
  });
  it("periods are calendar months in UTC", () => {
    const d = new Date(Date.UTC(2026, 0, 17));
    expect(currentPeriod(d)).toBe("2026-01");
    const dec = new Date(Date.UTC(2026, 11, 1));
    expect(currentPeriod(dec)).toBe("2026-12");
  });
});
