import { describe, expect, it } from "vitest";
import { parseBulkJsonl } from "./parse";

const PRODUCT_1 = "gid://shopify/Product/1";
const PRODUCT_2 = "gid://shopify/Product/2";

function productLines(): string[] {
  return [
    JSON.stringify({
      id: PRODUCT_1, title: "Oak Board", handle: "oak-board", status: "ACTIVE",
      description: "<p>Nice board</p>", productType: "Board", vendor: "Acme",
      tags: ["wood"], seo: { title: "Oak", description: "A board of oak" },
    }),
    JSON.stringify({ id: "gid://shopify/ProductVariant/11", title: "Default", sku: "OB-1", __parentId: PRODUCT_1 }),
    JSON.stringify({ id: "gid://shopify/ProductVariant/12", title: "Large", sku: null, __parentId: PRODUCT_1 }),
    JSON.stringify({
      id: "gid://shopify/MediaImage/101",
      image: { url: "https://cdn.example/oak.jpg", width: 2048, height: 2048, alt: "Oak board" },
      __parentId: PRODUCT_1,
    }),
    JSON.stringify({
      id: PRODUCT_2, title: "Mug", handle: "mug", status: "DRAFT",
      description: null, productType: "", vendor: "", tags: [], seo: { title: null, description: null },
    }),
    JSON.stringify({ id: "gid://shopify/ProductVariant/21", title: "Default", sku: "MUG", __parentId: PRODUCT_2 }),
  ];
}

describe("parseBulkJsonl", () => {
  it("parses products with variants and media attached", () => {
    const { products, skipped } = parseBulkJsonl(productLines());
    expect(skipped).toBe(0);
    expect(products).toHaveLength(2);

    const p1 = products.find((p) => p.id === PRODUCT_1)!;
    expect(p1.title).toBe("Oak Board");
    expect(p1.variants).toEqual([
      { id: "gid://shopify/ProductVariant/11", title: "Default", sku: "OB-1" },
      { id: "gid://shopify/ProductVariant/12", title: "Large", sku: null },
    ]);
    expect(p1.images).toEqual([
      { url: "https://cdn.example/oak.jpg", width: 2048, height: 2048, alt: "Oak board" },
    ]);

    const p2 = products.find((p) => p.id === PRODUCT_2)!;
    expect(p2.status).toBe("DRAFT");
    expect(p2.variants).toHaveLength(1);
    expect(p2.images).toHaveLength(0);
  });

  it("handles the defensive case of a flattened image child line", () => {
    const lines = [
      JSON.stringify({ id: PRODUCT_1, title: "T", handle: "h", status: "ACTIVE" }),
      JSON.stringify({ id: "gid://shopify/MediaImage/9", __parentId: PRODUCT_1 }),
      JSON.stringify({ url: "https://cdn.example/x.jpg", width: 100, height: 100, alt: null, __parentId: "gid://shopify/MediaImage/9" }),
    ];
    const { products } = parseBulkJsonl(lines);
    expect(products[0].images).toEqual([{ url: "https://cdn.example/x.jpg", width: 100, height: 100, alt: null }]);
  });

  it("skips blank lines and invalid JSON without failing", () => {
    const lines = ["", "not json", ...productLines()];
    const { products, skipped } = parseBulkJsonl(lines);
    expect(products).toHaveLength(2);
    expect(skipped).toBe(1);
  });

  it("buffers child lines that arrive before their parents", () => {
    const lines = [
      JSON.stringify({ id: "gid://shopify/ProductVariant/31", title: "V", sku: "S", __parentId: PRODUCT_2 }),
      JSON.stringify({ id: PRODUCT_2, title: "P", handle: "p", status: "ACTIVE" }),
    ];
    const { products, skipped } = parseBulkJsonl(lines);
    expect(skipped).toBe(0);
    expect(products[0].variants).toHaveLength(1);
  });

  it("ignores unknown top-level lines", () => {
    const { products, skipped } = parseBulkJsonl([JSON.stringify({ shop: "x" })]);
    expect(products).toHaveLength(0);
    expect(skipped).toBe(1);
  });
});
