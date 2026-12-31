/**
 * Labelled verification test set.
 *
 * Every fixture is generated deterministically with sharp, so the test set is
 * inspectable in code, needs no binary fixtures, and never drifts:
 *
 *  - 6 good composites (varied colours, aspect ratios, margins, backgrounds)
 *  - 12 deliberately damaged composites, three severities each:
 *      cropped_edge      - product shifted beyond the right canvas edge
 *      changed_label     - glyphs on the product label altered / inverted
 *      color_shift       - product pixels recoloured (hue/saturation/brightness)
 *      stretched_product - product image stretched horizontally
 *
 * Ground truth is `label` ("good" or the damage kind) + `severity`. The
 * verifier must pass every good case and must never pass a damaged case; mild
 * damage should land in "review", moderate/severe in "fail" for the metric
 * that targets it.
 */
import sharp from "sharp";
import { MockImageProvider } from "../../ai/image-provider";
import { HeuristicSegmenter, type MaskResult } from "../segment";
import { compositeProduct, computeLayout } from "../composite";
import type { VerifyInput } from "./types";

export type DamageKind = "good" | "cropped_edge" | "changed_label" | "color_shift" | "stretched_product";
export type Severity = "none" | "mild" | "moderate" | "severe";

export interface LabelledCase {
  id: string;
  label: DamageKind;
  severity: Severity;
  /** Optional finer distinction used by the threshold tuner. */
  subtype?: "product_clipped" | "canvas_cropped";
  description: string;
  input: VerifyInput;
}

// ------------------------------------------------------------------ product art

type LabelSpec = { codes: number[]; invert?: boolean };

function glyphRects(code: number, x: number, y: number, w: number, h: number): Array<[number, number, number, number]> {
  const bw = Math.max(2, Math.round(h * 0.16));
  const half = w / 2;
  const full = w;
  switch (code) {
    case 0: // A
      return [
        [x, y, bw, h],
        [x + w - bw, y, bw, h],
        [x, y + h * 0.42, full, bw],
      ];
    case 1: // 1
      return [
        [x + half - bw / 2, y, bw, h],
        [x, y + h - bw, full, bw],
      ];
    case 2: // 3
      return [
        [x, y, full, bw],
        [x, y + h * 0.48, full, bw],
        [x, y + h - bw, full, bw],
        [x + w - bw, y, bw, h],
      ];
    case 3: // 5
      return [
        [x, y, full, bw],
        [x, y, bw, h * 0.52],
        [x, y + h * 0.46, full, bw],
        [x + w - bw, y + h * 0.46, bw, h * 0.54],
        [x, y + h - bw, full, bw],
      ];
    case 4: // 0
      return [
        [x, y, bw, h],
        [x + w - bw, y, bw, h],
        [x, y, full, bw],
        [x, y + h - bw, full, bw],
      ];
    default: // 7
      return [
        [x, y, full, bw],
        [x + w - bw, y, bw, h * 0.55],
        [x + half - bw / 2, y + h * 0.5, bw, h * 0.5],
      ];
  }
}

function labelSvg(lx: number, ly: number, lw: number, lh: number, spec: LabelSpec): string {
  const bg = spec.invert ? "#1c1c1c" : "#f6f2e7";
  const fg = spec.invert ? "#f6f2e7" : "#202020";
  const slots = 5;
  const slotW = lw * 0.16;
  const gap = lw * 0.035;
  const total = slots * slotW + (slots - 1) * gap;
  const startX = lx + (lw - total) / 2;
  const gh = lh * 0.6;
  const gy = ly + (lh - gh) / 2;
  let glyphs = "";
  for (let i = 0; i < slots; i++) {
    const gx = startX + i * (slotW + gap);
    for (const [x, y, w, h] of glyphRects(spec.codes[i] ?? 0, gx, gy, slotW, gh)) {
      glyphs += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fg}"/>`;
    }
  }
  const r = Math.min(8, lh * 0.12);
  return `<rect x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" width="${lw.toFixed(1)}" height="${lh.toFixed(1)}" rx="${r.toFixed(1)}" fill="${bg}"/>${glyphs}`;
}

const ORIGINAL_CODES = [0, 2, 3, 4, 1];

async function renderProduct(opts: {
  width: number;
  height: number;
  bodyColor: string;
  label: LabelSpec;
}): Promise<Buffer> {
  const { width, height, bodyColor, label } = opts;
  const pw = Math.round(width * 0.46);
  const ph = Math.round(height * 0.54);
  const px = Math.round((width - pw) / 2);
  const py = Math.round((height - ph) / 2);
  const lw = pw * 0.76;
  const lh = ph * 0.2;
  const lx = px + (pw - lw) / 2;
  const ly = py + ph * 0.36;
  const radius = Math.round(Math.min(pw, ph) * 0.08);
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="${width}" height="${height}" fill="#ececec"/>
    <rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="${radius}" fill="${bodyColor}"/>
    <rect x="${px + pw * 0.08}" y="${py + ph * 0.08}" width="${pw * 0.84}" height="${Math.round(ph * 0.05)}" rx="${Math.round(ph * 0.025)}" fill="#ffffff" fill-opacity="0.18"/>
    ${labelSvg(lx, ly, lw, lh, label)}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function compose(
  original: Buffer,
  maskPng: Buffer,
  backgroundPng: Buffer,
  aspectRatio: string,
  marginPercent: number,
): Promise<{ compositePng: Buffer; width: number; height: number }> {
  const out = await compositeProduct({ original, maskPng, backgroundPng, aspectRatio, marginPercent });
  return { compositePng: out.compositePng, width: out.width, height: out.height };
}

/** Simulates a product placed too far right so the canvas cuts it off. */
async function renderCroppedComposite(
  original: Buffer,
  maskPng: Buffer,
  backgroundPng: Buffer,
  aspectRatio: string,
  marginPercent: number,
  clipFraction: number,
): Promise<Buffer> {
  const oriented = await sharp(original).rotate().toBuffer();
  const meta = await sharp(oriented).metadata();
  const layout = computeLayout(meta.width ?? 1, meta.height ?? 1, aspectRatio, marginPercent);
  const { canvasWidth: W, canvasHeight: H, productY, productWidth: pw, productHeight: ph } = layout;
  const bgRaw = await sharp(backgroundPng)
    .resize(W, H, { fit: "cover", position: "centre" })
    .removeAlpha()
    .raw()
    .toBuffer();
  const productRaw = await sharp(oriented).ensureAlpha().resize(pw, ph, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
  const maskRaw = await sharp(maskPng)
    .resize(pw, ph, { fit: "fill", kernel: "lanczos3" })
    .extractChannel(0)
    .raw()
    .toBuffer();
  const out = Buffer.from(bgRaw);
  // Locate the product silhouette inside the resized original frame, then push
  // it right so `clipFraction` of its visible width falls off-canvas.
  let maskMaxX = -1;
  let maskMinX = pw;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      if (maskRaw[y * pw + x] > 128) {
        if (x > maskMaxX) maskMaxX = x;
        if (x < maskMinX) maskMinX = x;
      }
    }
  }
  const bodyWidth = Math.max(1, maskMaxX - maskMinX + 1);
  const x0 = W + Math.round(clipFraction * bodyWidth) - maskMaxX - 1;
  const y0 = productY;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const cx = x0 + x;
      const cy = y0 + y;
      if (cx < 0 || cx >= W || cy < 0 || cy >= H) continue;
      const a = maskRaw[y * pw + x] / 255;
      if (a <= 0) continue;
      const p = (y * pw + x) * 4;
      const c = (cy * W + cx) * 3;
      out[c] = Math.round(productRaw[p] * a + out[c] * (1 - a));
      out[c + 1] = Math.round(productRaw[p + 1] * a + out[c + 1] * (1 - a));
      out[c + 2] = Math.round(productRaw[p + 2] * a + out[c + 2] * (1 - a));
    }
  }
  return sharp(out, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}

// ------------------------------------------------------------------ dataset

interface BaseSpec {
  id: string;
  width: number;
  height: number;
  bodyColor: string;
  aspectRatio: string;
  marginPercent: number;
  seed: string;
  ocrText: string;
}

async function segment(original: Buffer): Promise<MaskResult> {
  return new HeuristicSegmenter().segment(original);
}

export async function buildVerificationDataset(): Promise<LabelledCase[]> {
  const provider = new MockImageProvider();
  const cases: LabelledCase[] = [];

  const GOOD_BASES: BaseSpec[] = [
    { id: "red-square", width: 600, height: 600, bodyColor: "#c62828", aspectRatio: "1:1", marginPercent: 12, seed: "studio-warm", ocrText: "ACME MUG 350" },
    { id: "blue-portrait", width: 600, height: 750, bodyColor: "#1565c0", aspectRatio: "4:5", marginPercent: 10, seed: "studio-cool", ocrText: "NORTH BOTTLE 750" },
    { id: "green-landscape", width: 720, height: 540, bodyColor: "#2e7d32", aspectRatio: "4:3", marginPercent: 14, seed: "studio-moss", ocrText: "GREEN BOX 12" },
    { id: "purple-tight", width: 600, height: 600, bodyColor: "#6a1b9a", aspectRatio: "1:1", marginPercent: 8, seed: "studio-plum", ocrText: "PLUM CUP" },
    { id: "orange-wide", width: 600, height: 600, bodyColor: "#ef6c00", aspectRatio: "16:9", marginPercent: 10, seed: "studio-amber", ocrText: "ORANGE JAR 200" },
    { id: "teal-portrait", width: 520, height: 650, bodyColor: "#00695c", aspectRatio: "4:5", marginPercent: 16, seed: "studio-reef", ocrText: "TEAL TIN 50" },
  ];

  // --- good composites
  const goodOriginals = new Map<string, { original: Buffer; mask: MaskResult; background: Buffer; spec: BaseSpec }>();
  for (const spec of GOOD_BASES) {
    const original = await renderProduct({ width: spec.width, height: spec.height, bodyColor: spec.bodyColor, label: { codes: ORIGINAL_CODES } });
    const mask = await segment(original);
    const bg = await provider.generate({
      aspectRatio: spec.aspectRatio,
      background: `studio sweep ${spec.seed}`,
      lighting: "softbox upper left, gentle fill",
      seed: spec.seed,
    });
    const out = await compose(original, mask.maskPng, bg.bytes, spec.aspectRatio, spec.marginPercent);
    goodOriginals.set(spec.id, { original, mask, background: bg.bytes, spec });
    cases.push({
      id: `good-${spec.id}`,
      label: "good",
      severity: "none",
      description: `Clean composite of ${spec.bodyColor} product, ${spec.aspectRatio}, ${spec.marginPercent}% margin.`,
      input: {
        original,
        maskPng: mask.maskPng,
        compositePng: out.compositePng,
        backgroundPng: bg.bytes,
        aspectRatio: spec.aspectRatio,
        marginPercent: spec.marginPercent,
        ocr: { original: spec.ocrText, composite: spec.ocrText },
      },
    });
  }

  // --- cropped edge (product shifted off the right edge)
  {
    const base = goodOriginals.get("red-square")!;
    for (const [severity, clip] of [
      ["mild", 0.06],
      ["moderate", 0.14],
      ["severe", 0.24],
    ] as const) {
      const composite = await renderCroppedComposite(
        base.original,
        base.mask.maskPng,
        base.background,
        base.spec.aspectRatio,
        base.spec.marginPercent,
        clip,
      );
      cases.push({
        id: `damaged-cropped-edge-${severity}`,
        label: "cropped_edge",
        severity,
        subtype: "product_clipped",
        description: `Product pushed ${(clip * 100).toFixed(0)}% of its width past the right canvas edge.`,
        input: {
          original: base.original,
          maskPng: base.mask.maskPng,
          compositePng: composite,
          backgroundPng: base.background,
          aspectRatio: base.spec.aspectRatio,
          marginPercent: base.spec.marginPercent,
          ocr: { original: base.spec.ocrText, composite: base.spec.ocrText },
        },
      });
    }
  }

  // --- cropped edge (final canvas itself cut at the edge, changing aspect)
  {
    const base = goodOriginals.get("green-landscape")!;
    const bg = await provider.generate({
      aspectRatio: base.spec.aspectRatio,
      background: `studio sweep ${base.spec.seed}`,
      lighting: "softbox upper left, gentle fill",
      seed: base.spec.seed,
    });
    const good = await compose(base.original, base.mask.maskPng, bg.bytes, base.spec.aspectRatio, base.spec.marginPercent);
    const meta = await sharp(good.compositePng).metadata();
    const W = meta.width ?? good.width;
    const H = meta.height ?? good.height;
    for (const [severity, crop] of [
      ["mild", 0.05],
      ["severe", 0.25],
    ] as const) {
      const composite = await sharp(good.compositePng)
        .extract({ left: 0, top: 0, width: Math.round(W * (1 - crop)), height: H })
        .png()
        .toBuffer();
      cases.push({
        id: `damaged-cropped-edge-canvas-${severity}`,
        label: "cropped_edge",
        severity,
        subtype: "canvas_cropped",
        description: `Final canvas cropped ${(crop * 100).toFixed(0)}% off the right edge (aspect ratio no longer matches the style).`,
        input: {
          original: base.original,
          maskPng: base.mask.maskPng,
          compositePng: composite,
          backgroundPng: bg.bytes,
          aspectRatio: base.spec.aspectRatio,
          marginPercent: base.spec.marginPercent,
          ocr: { original: base.spec.ocrText, composite: base.spec.ocrText },
        },
      });
    }
  }

  // --- changed label (product label glyphs altered; OCR reads a different string)
  {
    const base = goodOriginals.get("blue-portrait")!;
    const variants = [
      { severity: "mild", codes: [0, 2, 3, 4, 2], invert: false, ocr: "NORTH BOTTLE 760" },
      { severity: "moderate", codes: [0, 2, 3, 5, 2], invert: false, ocr: "NORTH BOTTLE 960" },
      { severity: "severe", codes: [5, 1, 0, 3, 2], invert: true, ocr: "SALE 50" },
    ] as const;
    for (const v of variants) {
      const damagedOriginal = await renderProduct({
        width: base.spec.width,
        height: base.spec.height,
        bodyColor: base.spec.bodyColor,
        label: { codes: [...v.codes], invert: v.invert },
      });
      const out = await compose(
        damagedOriginal,
        base.mask.maskPng,
        base.background,
        base.spec.aspectRatio,
        base.spec.marginPercent,
      );
      cases.push({
        id: `damaged-changed-label-${v.severity}`,
        label: "changed_label",
        severity: v.severity,
        description: `Label glyphs edited (${v.severity}${v.invert ? ", label inverted" : ""}); OCR reads "${v.ocr}" instead of "${base.spec.ocrText}".`,
        input: {
          original: base.original,
          maskPng: base.mask.maskPng,
          compositePng: out.compositePng,
          backgroundPng: base.background,
          aspectRatio: base.spec.aspectRatio,
          marginPercent: base.spec.marginPercent,
          ocr: { original: base.spec.ocrText, composite: v.ocr },
        },
      });
    }
  }

  // --- colour shift (product pixels recoloured, layout intact)
  {
    const base = goodOriginals.get("red-square")!;
    const variants = [
      { severity: "mild", modulate: { brightness: 1.02, saturation: 1.06 } },
      { severity: "moderate", modulate: { brightness: 1.12, saturation: 1.35, hue: 12 } },
      { severity: "severe", modulate: { brightness: 1.2, saturation: 1.5, hue: 35 } },
    ] as const;
    for (const v of variants) {
      const shifted = await sharp(base.original).modulate({ ...v.modulate }).png().toBuffer();
      const out = await compose(
        shifted,
        base.mask.maskPng,
        base.background,
        base.spec.aspectRatio,
        base.spec.marginPercent,
      );
      cases.push({
        id: `damaged-color-shift-${v.severity}`,
        label: "color_shift",
        severity: v.severity,
        description: `Product pixels recoloured (${JSON.stringify(v.modulate)}).`,
        input: {
          original: base.original,
          maskPng: base.mask.maskPng,
          compositePng: out.compositePng,
          backgroundPng: base.background,
          aspectRatio: base.spec.aspectRatio,
          marginPercent: base.spec.marginPercent,
          ocr: { original: base.spec.ocrText, composite: base.spec.ocrText },
        },
      });
    }
  }

  // --- stretched product (product image scaled horizontally by sx)
  {
    const base = goodOriginals.get("purple-tight")!;
    const maskMeta = await sharp(base.mask.maskPng).metadata();
    for (const [severity, sx] of [
      ["mild", 1.12],
      ["moderate", 1.26],
      ["severe", 1.45],
    ] as const) {
      const newW = Math.round(base.spec.width * sx);
      const stretched = await sharp(base.original).resize(newW, base.spec.height, { fit: "fill" }).png().toBuffer();
      const stretchedMask = await sharp(base.mask.maskPng)
        .resize(Math.round((maskMeta.width ?? 384) * sx), maskMeta.height ?? 384, { fit: "fill" })
        .png()
        .toBuffer();
      const out = await compose(
        stretched,
        stretchedMask,
        base.background,
        base.spec.aspectRatio,
        base.spec.marginPercent,
      );
      cases.push({
        id: `damaged-stretched-product-${severity}`,
        label: "stretched_product",
        severity,
        description: `Product image stretched horizontally by ${((sx - 1) * 100).toFixed(0)}%.`,
        input: {
          original: base.original,
          maskPng: base.mask.maskPng,
          compositePng: out.compositePng,
          backgroundPng: base.background,
          aspectRatio: base.spec.aspectRatio,
          marginPercent: base.spec.marginPercent,
          ocr: { original: base.spec.ocrText, composite: base.spec.ocrText },
        },
      });
    }
  }

  return cases;
}
