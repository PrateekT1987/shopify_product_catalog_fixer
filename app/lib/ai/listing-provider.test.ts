import { describe, expect, it } from "vitest";
import {
  MockListingProvider,
  parseSuggestions,
  SuggestionFormatError,
  type ProductTextInput,
} from "./listing-provider";

const PRODUCT: ProductTextInput = {
  title: "OAK BOARD 12",
  description: null,
  productType: "",
  vendor: "Acme",
  tags: ["wood"],
  seoTitle: null,
  seoDescription: null,
  altTexts: [null, "Existing alt"],
};

describe("parseSuggestions (AI output validation)", () => {
  it("accepts a well-formed JSON object and drops nothing", () => {
    const parsed = parseSuggestions(JSON.stringify({ title: "New title", tags: ["a", "b"], altTexts: { "0": "alt" } }));
    expect(parsed.title).toBe("New title");
    expect(parsed.tags).toEqual(["a", "b"]);
    expect(parsed.altTexts).toEqual({ "0": "alt" });
  });

  it("accepts JSON wrapped in a code fence", () => {
    expect(parseSuggestions("```json\n{\"title\":\"T\"}\n```").title).toBe("T");
  });

  it("rejects non-JSON output", () => {
    expect(() => parseSuggestions("I think a better title would be nice")).toThrow(SuggestionFormatError);
  });

  it("rejects unexpected fields (strict schema)", () => {
    expect(() => parseSuggestions(JSON.stringify({ title: "T", price: 9.99 }))).toThrow(SuggestionFormatError);
  });
});

describe("MockListingProvider", () => {
  it("improves thin titles, missing description/SEO and empty alt text from source data only", async () => {
    const result = await new MockListingProvider().generate({ tone: "professional", product: PRODUCT });
    expect(result.costUsd).toBe(0);
    expect(result.providerId).toBe("mock");
    const s = result.suggestions;

    expect(s.title).toBeTruthy(); // ALL-CAPS thin title gets fixed
    expect(s.title).not.toBe(PRODUCT.title);
    expect(s.description).toBeTruthy(); // thin description expanded
    expect(s.seoTitle).toBeTruthy();
    expect(s.seoDescription).toBeTruthy();
    expect(s.altTexts).toBeTruthy();
    expect(Object.keys(s.altTexts!)).toEqual(["0"]); // only the image with empty alt
    expect(s.altTexts!["0"]).toContain("Oak Board");
    // No invented claims in mock output.
    expect(s.description).not.toMatch(/leather|silk|organic|FDA|clinically proven|SKU-\d/i);
  });

  it("never proposes changes for an already good listing", async () => {
    const result = await new MockListingProvider().generate({
      tone: "professional",
      product: {
        title: "Acme Oak Serving Board",
        description: "A generously sized oak serving board from Acme with a practical juice groove, finished by hand and easy to maintain. Browse the photos to see exactly what is included.",
        productType: "Serving board",
        vendor: "Acme",
        tags: ["wood", "serving board"],
        seoTitle: "Acme Oak Serving Board – Serving board | Acme",
        seoDescription: "A generously sized oak serving board from Acme with a practical juice groove.",
        altTexts: ["Oak serving board on a table"],
      },
    });
    const s = result.suggestions;
    expect(s.title).toBeUndefined();
    expect(s.description).toBeUndefined();
    expect(s.seoTitle).toBeUndefined();
    expect(s.altTexts).toBeUndefined();
  });

  it("derives tags only from words already in the product data", async () => {
    const result = await new MockListingProvider().generate({
      tone: "friendly",
      product: { ...PRODUCT, title: "Cedar Garden Planter Box", productType: "Planter", tags: [] },
    });
    expect(new Set(result.suggestions.tags)).toContain("planter");
    expect(new Set(result.suggestions.tags)).toContain("acme"); // vendor, from source data
    expect(result.suggestions.tags!.length).toBeLessThanOrEqual(250);
  });
});
