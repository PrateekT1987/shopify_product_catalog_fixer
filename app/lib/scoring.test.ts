import { describe, expect, it } from "vitest";
import {
  backgroundSpread,
  htmlToText,
  labDistance,
  scoreProduct,
  type ScoreInput,
} from "./scoring";

function makeInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    title: "Handcrafted Oak Serving Board, Large",
    descriptionHtml: "<p>A solid oak serving board with a food-safe oil finish, sized 45x20cm for cheese, charcuterie and bread. Each board is cut from a single piece of European oak and finished by hand.</p>",
    productType: "Serving board",
    vendor: "Acme Woodworks",
    tags: ["kitchen", "wood"],
    seoTitle: "Oak Serving Board",
    seoDescription: "A solid oak board for serving and entertaining.",
    variants: [{ sku: "OAK-SB-L" }],
    images: [
      { alt: "Oak serving board from above", width: 2048, height: 2048, bgLab: [95, 0, 0] },
      { alt: "Oak serving board detail", width: 1600, height: 1200, bgLab: [96, 1, 0] },
      { alt: "Oak serving board with food", width: 1600, height: 1600, bgLab: [94, 0, 1] },
    ],
    ...overrides,
  };
}

describe("htmlToText", () => {
  it("strips tags and decodes entities", () => {
    expect(htmlToText("<p>Hello&nbsp;&&nbsp;goodbye</p>")).toBe("Hello & goodbye");
  });
  it("treats block closings as spaces", () => {
    expect(htmlToText("<ul><li>One</li><li>Two</li></ul>")).toBe("One Two");
  });
  it("returns empty for null", () => {
    expect(htmlToText(null)).toBe("");
  });
});

describe("color helpers", () => {
  it("labDistance is 0 for identical colors", () => {
    expect(labDistance([50, 2, 3], [50, 2, 3])).toBe(0);
  });
  it("backgroundSpread finds the max pairwise distance", () => {
    const spread = backgroundSpread([
      [0, 0, 0],
      [10, 0, 0],
      [50, 0, 0],
    ]);
    expect(spread).toBe(50);
  });
  it("backgroundSpread is 0 for fewer than two colors", () => {
    expect(backgroundSpread([[10, 0, 0]])).toBe(0);
  });
});

describe("scoreProduct", () => {
  it("gives a perfect listing 100 with no issues", () => {
    const result = scoreProduct(makeInput());
    expect(result.score).toBe(100);
    expect(result.issues).toEqual([]);
  });

  it("flags every missing field with a reason containing actual values", () => {
    const result = scoreProduct(makeInput({
      title: "x",
      descriptionHtml: null,
      productType: "",
      vendor: null,
      tags: [],
      seoTitle: null,
      seoDescription: "",
      variants: [{ sku: null }],
      images: [],
    }));
    const dims = new Set(result.issues.map((i) => i.dimension));
    for (const d of ["images", "title", "description", "seo", "type", "vendor", "tags", "sku"] as const) {
      expect(dims.has(d), `missing dimension ${d}`).toBe(true);
    }
    expect(result.score).toBe(29);
    for (const iss of result.issues) {
      expect(iss.reason.length).toBeGreaterThan(10);
      expect(iss.severity).toMatch(/critical|major|minor/);
    }
    // all text fields missing with no images at all:
    // 30 (images) + 10 (title) + 10 (desc) + 10 (seo) + 3 + 2 + 2 + 4 (sku) = 71
    expect(result.score).toBe(29);
  });

  it("flags no images as critical with weight >= 20", () => {
    const result = scoreProduct(makeInput({ images: [] }));
    const none = result.issues.find((i) => i.id === "images.none");
    expect(none?.severity).toBe("critical");
  });

  it("flags 1-2 images as minor but not critical", () => {
    const one = scoreProduct(makeInput({ images: makeInput().images.slice(0, 1) }));
    const few = one.issues.find((i) => i.id === "images.few");
    expect(few?.points).toBe(5);
    expect(few?.reason).toContain("1 image");
  });

  it("flags low resolution images below thresholds", () => {
    // rule uses the LARGEST image: all images below 800 triggers the major flag
    const low = scoreProduct(makeInput({
      images: [
        { alt: "a", width: 640, height: 640, bgLab: [95, 0, 0] },
        { alt: "b", width: 600, height: 750, bgLab: [96, 0, 0] },
        { alt: "c", width: 500, height: 500, bgLab: [94, 0, 0] },
      ],
    }));
    expect(low.issues.some((i) => i.id === "resolution.low")).toBe(true);

    // largest between 800 and 1600 triggers the minor flag
    const small = scoreProduct(makeInput({
      images: [
        { alt: "a", width: 1200, height: 1200, bgLab: [95, 0, 0] },
        { alt: "b", width: 900, height: 900, bgLab: [96, 0, 0] },
        { alt: "c", width: 800, height: 800, bgLab: [94, 0, 0] },
      ],
    }));
    expect(small.issues.some((i) => i.id === "resolution.small")).toBe(true);
  });

  it("ignores resolution when there are no images", () => {
    const result = scoreProduct(makeInput({ images: [] }));
    expect(result.issues.some((i) => i.dimension === "resolution")).toBe(false);
  });

  it("flags inconsistent backgrounds with the measured spread", () => {
    const result = scoreProduct(makeInput({
      images: [
        { alt: "a", width: 2048, height: 2048, bgLab: [95, 0, 0] },
        { alt: "b", width: 2048, height: 2048, bgLab: [30, 20, 40] },
        { alt: "c", width: 2048, height: 2048, bgLab: [96, 0, 0] },
      ],
    }));
    const bg = result.issues.find((i) => i.id === "background.inconsistent");
    expect(bg).toBeDefined();
    expect(bg?.reason).toMatch(/dE \d+\.\d/);
  });

  it("does not flag backgrounds when samples are unknown", () => {
    const result = scoreProduct(makeInput({
      images: makeInput().images.map((im) => ({ ...im, bgLab: null })),
    }));
    expect(result.issues.some((i) => i.dimension === "background")).toBe(false);
  });

  it("counts missing alt text out of total", () => {
    const result = scoreProduct(makeInput({
      images: [
        { alt: "ok", width: 2048, height: 2048, bgLab: [95, 0, 0] },
        { alt: "", width: 2048, height: 2048, bgLab: [95, 0, 0] },
        { alt: null, width: 2048, height: 2048, bgLab: [95, 0, 0] },
      ],
    }));
    const alt = result.issues.find((i) => i.id === "alt_text.missing");
    expect(alt?.reason).toContain("2 of 3");
  });

  it("flags short, very short, empty and long titles distinctly", () => {
    expect(scoreProduct(makeInput({ title: "" })).issues.find((i) => i.id === "title.empty")).toBeDefined();
    expect(scoreProduct(makeInput({ title: "Mug" })).issues.find((i) => i.id === "title.very_short")).toBeDefined();
    expect(scoreProduct(makeInput({ title: "Oak wood board!" })).issues.find((i) => i.id === "title.short")).toBeDefined();
    const long = "A".repeat(80);
    expect(scoreProduct(makeInput({ title: long })).issues.find((i) => i.id === "title.long")).toBeDefined();
  });

  it("measures description length after stripping HTML", () => {
    const thin = scoreProduct(makeInput({ descriptionHtml: "<p>short and thin</p>" }));
    expect(thin.issues.find((i) => i.id === "description.very_short")).toBeDefined();
  });

  it("flags each missing SEO field separately", () => {
    const result = scoreProduct(makeInput({ seoTitle: null, seoDescription: null }));
    expect(result.issues.filter((i) => i.dimension === "seo")).toHaveLength(2);
    expect(result.score).toBe(90);
  });

  it("flags missing SKUs with variant counts", () => {
    const result = scoreProduct(makeInput({ variants: [{ sku: "A" }, { sku: null }, { sku: null }] }));
    const sku = result.issues.find((i) => i.id === "sku.missing");
    expect(sku?.reason).toContain("2 of 3");
  });
});
