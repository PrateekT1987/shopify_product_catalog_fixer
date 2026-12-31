import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { HeuristicSegmenter } from "./segment";
import { computeLayout, compositeProduct } from "./composite";
import {
  evaluateAspect,
  evaluateCutout,
  loadGrayMask,
  measureCutout,
  normalizeOcrText,
  textSimilarity,
  verifyComposite,
} from "./verification";
import { MockImageProvider } from "../ai/image-provider";

async function productPng(width = 600, height = 600): Promise<Buffer> {
  // Light grey backdrop with a distinct red "product" rectangle in the middle.
  const x0 = Math.round(width * 0.28);
  const x1 = Math.round(width * 0.72);
  const y0 = Math.round(height * 0.25);
  const y1 = Math.round(height * 0.78);
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="${width}" height="${height}" fill="#ececec"/>
    <rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="18" fill="#c62828"/>
    <rect x="${x0 + 40}" y="${y0 + 40}" width="${x1 - x0 - 80}" height="24" fill="#ffffff"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("heuristic segmentation", () => {
  it("cuts out a centered product from a plain backdrop", async () => {
    const input = await productPng();
    const mask = await new HeuristicSegmenter().segment(input);
    const gray = await loadGrayMask(mask.maskPng);
    const check = evaluateCutout(measureCutout(gray));
    expect(check.status).toBe("pass");
    expect(check.stats?.areaFrac).toBeGreaterThan(0.12);
    expect(check.stats?.areaFrac).toBeLessThan(0.55);
    expect(check.stats?.lccFrac).toBeGreaterThan(0.95);
  });

  it("returns an empty mask for an image with no product", async () => {
    const blank = await sharp({ create: { width: 128, height: 128, channels: 3, background: "#dddddd" } }).png().toBuffer();
    const mask = await new HeuristicSegmenter().segment(blank);
    const gray = await loadGrayMask(mask.maskPng);
    // An all-background image yields an almost empty mask, which fails the cutout check.
    expect(gray.data.every((v) => v < 10)).toBe(true);
    expect(evaluateCutout(measureCutout(gray)).status).toBe("fail");
  });
});

describe("compositing and verification", () => {
  it("lays out canvas and product placement for style aspects and margins", () => {
    const square = computeLayout(800, 800, "1:1", 10, 2048);
    expect(square.canvasWidth).toBe(800);
    expect(square.canvasHeight).toBe(800);
    expect(square.productWidth).toBeLessThanOrEqual(640);
    expect(square.productHeight).toBe(square.productWidth);

    const tall = computeLayout(800, 800, "4:5", 0, 2048);
    expect(tall.canvasWidth).toBe(640);
    expect(tall.canvasHeight).toBe(800);
    expect(tall.productWidth).toBe(640);

    const wideSmall = computeLayout(200, 100, "16:9", 0, 2048);
    expect(Math.abs(wideSmall.canvasWidth / wideSmall.canvasHeight - 16 / 9)).toBeLessThan(0.01);
  });

  it("crops a square product into a 4:5 canvas without changing product pixels", async () => {
    const original = await productPng(600, 600);
    const mask = await new HeuristicSegmenter().segment(original);
    const background = await new MockImageProvider().generate({
      aspectRatio: "4:5",
      background: "warm studio sweep",
      lighting: "softbox upper left",
      seed: "test",
    });
    const out = await compositeProduct({
      original,
      maskPng: mask.maskPng,
      backgroundPng: background.bytes,
      aspectRatio: "4:5",
      marginPercent: 12,
    });
    expect(out.width).toBe(480);
    expect(out.height).toBe(600);
    expect(evaluateAspect(out.width, out.height, "4:5").status).toBe("pass");

    const verification = await verifyComposite({
      original,
      maskPng: mask.maskPng,
      compositePng: out.compositePng,
      backgroundPng: background.bytes,
      aspectRatio: "4:5",
      marginPercent: 12,
    });
    const ids = verification.checks.map((c) => c.id);
    expect(ids).toEqual(["cutout", "framing", "geometry", "aspect", "color", "detail", "label_text"]);
    expect(verification.verdict).toBe("pass");
    const color = verification.checks.find((c) => c.id === "color")!;
    expect(color.status).toBe("pass");
    expect(color.stats?.meanDeltaE).toBeLessThan(2);
    expect(verification.checks.find((c) => c.id === "label_text")?.status).toBe("skipped");
  });

  it("flags a composite whose product pixels were altered", async () => {
    const original = await productPng(400, 400);
    const mask = await new HeuristicSegmenter().segment(original);
    const background = await new MockImageProvider().generate({
      aspectRatio: "1:1",
      background: "grey",
      lighting: "soft",
      seed: "tamper",
    });
    const out = await compositeProduct({
      original,
      maskPng: mask.maskPng,
      backgroundPng: background.bytes,
      aspectRatio: "1:1",
      marginPercent: 8,
    });
    // Recolour only the product rect (canvas backdrop stays untouched) so the
    // colour check is the decisive signal.
    const meta = await sharp(out.compositePng).metadata();
    const W = meta.width ?? out.width;
    const H = meta.height ?? out.height;
    const layout = computeLayout(400, 400, "1:1", 8);
    const productRect = await sharp(out.compositePng)
      .extract({ left: layout.productX, top: layout.productY, width: layout.productWidth, height: layout.productHeight })
      .modulate({ brightness: 1.35, saturation: 1.8 })
      .png()
      .toBuffer();
    const tampered = await sharp(out.compositePng)
      .composite([{ input: productRect, left: layout.productX, top: layout.productY }])
      .png()
      .toBuffer();
    expect(W).toBe(out.width);
    expect(H).toBe(out.height);
    const verification = await verifyComposite({
      original,
      maskPng: mask.maskPng,
      compositePng: tampered,
      backgroundPng: background.bytes,
      aspectRatio: "1:1",
      marginPercent: 8,
    });
    expect(verification.verdict).not.toBe("pass");
    expect(verification.checks.find((c) => c.id === "color")?.status).not.toBe("pass");
    expect(verification.reason.length).toBeGreaterThan(20);
  });

  it("compares OCR text with similarity and flags invented text", () => {
    expect(normalizeOcrText("  Acme™ Mug 350 ml ")).toBe("ACME MUG 350 ML");
    expect(textSimilarity("ACME MUG 350 ML", "ACME MUG 350 ML")).toBe(1);
    expect(textSimilarity("ACME MUG 350 ML", "ACME MUG 350")).toBeGreaterThanOrEqual(0.8);
    expect(textSimilarity("", "")).toBe(1);
    expect(textSimilarity("ACME", "acme")).toBe(0);
  });
});
