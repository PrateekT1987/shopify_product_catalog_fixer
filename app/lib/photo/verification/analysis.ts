/**
 * Measurements and per-check evaluations for the verification layer.
 *
 * Every check is computed independently from the image inputs so it can be
 * tuned and tested on its own. Checks return a pass/review/fail status plus a
 * plain-language message; `verifyComposite` combines them into one verdict.
 */
import sharp from "sharp";
import { computeLayout } from "../composite";
import { THRESHOLDS, type VerificationThresholds } from "./thresholds";
import type { CheckStatus, VerificationCheck } from "./types";

// ------------------------------------------------------------------ helpers

export interface GrayMask {
  data: Buffer;
  width: number;
  height: number;
}

/** Downscale a mask PNG to at most maxSide for fast component analysis. */
export async function loadGrayMask(maskPng: Buffer, maxSide: number = THRESHOLDS.analysis.maskMaxSide): Promise<GrayMask> {
  const meta = await sharp(maskPng).metadata();
  const w = meta.width ?? 1;
  const h = meta.height ?? 1;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const data = await sharp(maskPng)
    .resize(width, height, { fit: "fill", kernel: "lanczos3" })
    .extractChannel(0)
    .raw()
    .toBuffer();
  return { data, width, height };
}

/** Higher values are worse: <= passMax passes, <= reviewMax needs review, else fail. */
export function statusHigherWorse(value: number, passMax: number, reviewMax: number): CheckStatus {
  if (!Number.isFinite(value)) return "fail";
  if (value <= passMax) return "pass";
  if (value <= reviewMax) return "review";
  return "fail";
}

/** Lower values are worse: >= passMin passes, >= reviewMin needs review, else fail. */
export function statusLowerWorse(value: number, passMin: number, reviewMin: number): CheckStatus {
  if (!Number.isFinite(value)) return "fail";
  if (value >= passMin) return "pass";
  if (value >= reviewMin) return "review";
  return "fail";
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

// Fast sRGB -> CIE Lab conversion with a linearisation LUT and per-image colour
// caches (flat product colour and smooth gradients repeat heavily at 384px).
const LAB_LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  LAB_LIN[i] = v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92;
}

type Lab = [number, number, number];

function rgbToLabFast(r: number, g: number, b: number): Lab {
  const rl = LAB_LIN[r];
  const gl = LAB_LIN[g];
  const bl = LAB_LIN[b];
  const x = 0.4124 * rl + 0.3576 * gl + 0.1805 * bl;
  const y = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
  const z = 0.0193 * rl + 0.1192 * gl + 0.9505 * bl;
  const fxRaw = x / 0.9505;
  const fyRaw = y;
  const fzRaw = z / 1.089;
  const fx = fxRaw > 0.008856 ? Math.cbrt(fxRaw) : 7.787 * fxRaw + 16 / 116;
  const fy = fyRaw > 0.008856 ? Math.cbrt(fyRaw) : 7.787 * fyRaw + 16 / 116;
  const fz = fzRaw > 0.008856 ? Math.cbrt(fzRaw) : 7.787 * fzRaw + 16 / 116;
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function makeLabCache(buf: Buffer): (i: number) => Lab {
  const cache = new Map<number, Lab>();
  return (i: number) => {
    const key = (buf[i] << 16) | (buf[i + 1] << 8) | buf[i + 2];
    let lab = cache.get(key);
    if (!lab) {
      lab = rgbToLabFast(buf[i], buf[i + 1], buf[i + 2]);
      cache.set(key, lab);
    }
    return lab;
  };
}

function labDiffFast(a: Lab, b: Lab): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

// ------------------------------------------------------------------ cutout

export interface CutoutMetrics {
  areaFrac: number;
  lccFrac: number;
  borderTouch: number;
  components: number;
  largest: number;
  total: number;
}

export function measureCutout(mask: GrayMask): CutoutMetrics {
  const { data, width, height } = mask;
  const n = width * height;
  let total = 0;
  for (let i = 0; i < n; i++) if (data[i] > 128) total++;
  if (total === 0) {
    return { areaFrac: 0, lccFrac: 0, borderTouch: 0, components: 0, largest: 0, total: 0 };
  }
  const labels = new Int32Array(n);
  let components = 0;
  let largest = 0;
  const stack = new Int32Array(n);
  for (let start = 0; start < n; start++) {
    if (data[start] <= 128 || labels[start] !== 0) continue;
    components++;
    let size = 0;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = components;
    while (sp > 0) {
      const p = stack[--sp];
      size++;
      const x = p % width;
      const y = (p - x) / width;
      if (x > 0) {
        const q = p - 1;
        if (data[q] > 128 && labels[q] === 0) {
          labels[q] = components;
          stack[sp++] = q;
        }
      }
      if (x < width - 1) {
        const q = p + 1;
        if (data[q] > 128 && labels[q] === 0) {
          labels[q] = components;
          stack[sp++] = q;
        }
      }
      if (y > 0) {
        const q = p - width;
        if (data[q] > 128 && labels[q] === 0) {
          labels[q] = components;
          stack[sp++] = q;
        }
      }
      if (y < height - 1) {
        const q = p + width;
        if (data[q] > 128 && labels[q] === 0) {
          labels[q] = components;
          stack[sp++] = q;
        }
      }
    }
    if (size > largest) largest = size;
  }

  let border = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) {
        if (data[y * width + x] > 128) border++;
      }
    }
  }
  return {
    areaFrac: total / n,
    lccFrac: largest / total,
    borderTouch: border / total,
    components,
    largest,
    total,
  };
}

export function evaluateCutout(
  m: CutoutMetrics,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const stats = {
    areaFrac: m.areaFrac,
    lccFrac: m.lccFrac,
    borderTouch: m.borderTouch,
    components: m.components,
  };
  if (m.total === 0) {
    return {
      id: "cutout",
      status: "fail",
      message: "No product was found in the image — the cutout is empty, so only background would be delivered.",
      stats,
    };
  }
  if (m.areaFrac < t.cutout.areaFracPassMin || m.areaFrac > t.cutout.areaFracPassMax) {
    const severe = m.areaFrac < t.cutout.areaFracReviewMin || m.areaFrac > t.cutout.areaFracReviewMax;
    return {
      id: "cutout",
      status: severe ? "fail" : "review",
      message: severe
        ? `The product cutout looks wrong: it covers ${pct(m.areaFrac)} of the photo, which is outside the usable ${pct(t.cutout.areaFracPassMin)}–${pct(t.cutout.areaFracPassMax)} range.`
        : `The product cutout is unusual in size: it covers ${pct(m.areaFrac)} of the photo (expected ${pct(t.cutout.areaFracPassMin)}–${pct(t.cutout.areaFracPassMax)}).`,
      stats,
    };
  }
  if (m.lccFrac < t.cutout.largestComponentFracPassMin) {
    const severe = m.lccFrac < t.cutout.largestComponentFracReviewMin;
    return {
      id: "cutout",
      status: severe ? "fail" : "review",
      message: severe
        ? `The product cutout looks broken apart: only ${pct(m.lccFrac)} of the cutout is one connected product.`
        : `The product cutout may be fragmented: ${pct(m.lccFrac)} of it is one connected product.`,
      stats,
    };
  }
  return {
    id: "cutout",
    status: "pass",
    message: `A single product shape was found (covering ${pct(m.areaFrac)} of the photo).`,
    stats,
  };
}

// ------------------------------------------------------------------ aspect

export interface AspectMetrics {
  actualRatio: number;
  expectedRatio: number;
  relDiff: number;
}

export function measureAspect(width: number, height: number, aspectRatio: string): AspectMetrics {
  const [aw, ah] = aspectRatio.split(":").map((v) => Number.parseFloat(v));
  const expectedRatio = aw / ah;
  const actualRatio = width / height;
  const relDiff = Number.isFinite(expectedRatio) && expectedRatio > 0
    ? Math.abs(actualRatio - expectedRatio) / expectedRatio
    : Number.NaN;
  return { actualRatio, expectedRatio, relDiff };
}

export function evaluateAspect(
  width: number,
  height: number,
  aspectRatio: string,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const m = measureAspect(width, height, aspectRatio);
  const status = statusHigherWorse(m.relDiff, t.aspect.relDiffPassMax, t.aspect.relDiffReviewMax);
  const stats = { relDiff: m.relDiff, width, height };
  if (status === "pass") {
    return {
      id: "aspect",
      status,
      message: `The output shape ${width}×${height} matches the style's ${aspectRatio} aspect ratio.`,
      stats,
    };
  }
  return {
    id: "aspect",
    status,
    message:
      status === "fail"
        ? `The output shape ${width}×${height} does not match the style's ${aspectRatio} aspect ratio (off by ${pct(m.relDiff)}), so the canvas was resized or cropped.`
        : `The output shape ${width}×${height} is slightly off the style's ${aspectRatio} aspect ratio (off by ${pct(m.relDiff)}).`,
    stats,
  };
}

// ------------------------------------------------------------------ colour & detail

export interface ColorMetrics {
  valid: boolean;
  meanDeltaE: number;
  maxDeltaE: number;
  changedFrac: number;
  coreCount: number;
  inBounds: boolean;
}

export async function measureColor(
  original: Buffer,
  compositePng: Buffer,
  maskPng: Buffer,
  layout: { productX: number; productY: number; productWidth: number; productHeight: number },
  t: VerificationThresholds = THRESHOLDS,
): Promise<ColorMetrics> {
  const { productX, productY, productWidth, productHeight } = layout;
  const compMeta = await sharp(compositePng).metadata();
  const compW = compMeta.width ?? 0;
  const compH = compMeta.height ?? 0;
  const inBounds =
    productX >= 0 &&
    productY >= 0 &&
    productWidth > 0 &&
    productHeight > 0 &&
    productX + productWidth <= compW &&
    productY + productHeight <= compH;
  if (!inBounds) {
    return { valid: false, meanDeltaE: 0, maxDeltaE: 0, changedFrac: 0, coreCount: 0, inBounds: false };
  }

  const scale = Math.min(1, t.analysis.maxSide / Math.max(productWidth, productHeight));
  const w = Math.max(1, Math.round(productWidth * scale));
  const h = Math.max(1, Math.round(productHeight * scale));

  const origRaw = await sharp(original)
    .rotate()
    .removeAlpha()
    .resize(w, h, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer();
  const compRaw = await sharp(compositePng)
    .extract({ left: productX, top: productY, width: productWidth, height: productHeight })
    .removeAlpha()
    .resize(w, h, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer();
  const maskRaw = await sharp(maskPng)
    .resize(w, h, { fit: "fill", kernel: "lanczos3" })
    .extractChannel(0)
    .raw()
    .toBuffer();

  // Erode the mask so anti-aliased silhouette edges are not compared.
  const e = t.analysis.coreErodePx;
  const core = new Uint8Array(w * h);
  let coreCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (maskRaw[y * w + x] <= 128) continue;
      let ok = true;
      for (let dy = -e; dy <= e && ok; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) {
          ok = false;
          break;
        }
        for (let dx = -e; dx <= e; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || maskRaw[yy * w + xx] <= 128) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        core[y * w + x] = 1;
        coreCount++;
      }
    }
  }
  if (coreCount < t.analysis.corePxMin) {
    return { valid: false, meanDeltaE: 0, maxDeltaE: 0, changedFrac: 0, coreCount, inBounds: true };
  }

  const origLab = makeLabCache(origRaw);
  const compLab = makeLabCache(compRaw);
  let sum = 0;
  let max = 0;
  let changed = 0;
  for (let p = 0; p < w * h; p++) {
    if (!core[p]) continue;
    const d = labDiffFast(origLab(p * 3), compLab(p * 3));
    sum += d;
    if (d > max) max = d;
    if (d > t.analysis.changeDeltaE) changed++;
  }
  return {
    valid: true,
    meanDeltaE: sum / coreCount,
    maxDeltaE: max,
    changedFrac: changed / coreCount,
    coreCount,
    inBounds: true,
  };
}

export function evaluateColor(
  m: ColorMetrics,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const stats = { meanDeltaE: m.meanDeltaE, maxDeltaE: m.maxDeltaE, coreCount: m.coreCount };
  if (!m.valid) {
    return {
      id: "color",
      status: "fail",
      message: m.inBounds
        ? `The product area is too small or too obscured to check its colours (${m.coreCount} usable pixels).`
        : "The output image is not the size the style calls for, so the product could not be compared with the original.",
      stats,
    };
  }
  const status = statusHigherWorse(m.meanDeltaE, t.color.meanDeltaEPassMax, t.color.meanDeltaEReviewMax);
  if (status === "pass") {
    return {
      id: "color",
      status,
      message: `Colours on the product match the original photo (average difference ${m.meanDeltaE.toFixed(2)}).`,
      stats,
    };
  }
  return {
    id: "color",
    status,
    message:
      status === "fail"
        ? `The product no longer matches the original photo: its colour difference averages ${m.meanDeltaE.toFixed(2)} (pass limit ${t.color.meanDeltaEPassMax}), which usually means recolouring, cropping or stretching.`
        : `The product's colours look slightly shifted from the original photo (average colour difference ${m.meanDeltaE.toFixed(2)}, pass limit ${t.color.meanDeltaEPassMax}).`,
    stats,
  };
}

export function evaluateDetail(
  m: ColorMetrics,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const stats = { changedFrac: m.changedFrac, coreCount: m.coreCount, meanDeltaE: m.meanDeltaE };
  if (!m.valid) {
    return {
      id: "detail",
      status: "fail",
      message: m.inBounds
        ? `The product area is too small or too obscured to check its detail (${m.coreCount} usable pixels).`
        : "The output image is not the size the style calls for, so product detail could not be compared with the original.",
      stats,
    };
  }
  const status = statusHigherWorse(m.changedFrac, t.detail.changedFracPassMax, t.detail.changedFracReviewMax);
  if (status === "pass") {
    return {
      id: "detail",
      status,
      message: `Product detail matches the original (${pct(m.changedFrac)} of product pixels changed).`,
      stats,
    };
  }
  return {
    id: "detail",
    status,
    message:
      status === "fail"
        ? `Product detail differs from the original: ${pct(m.changedFrac)} of the product's pixels changed (pass limit ${pct(t.detail.changedFracPassMax)}), which suggests an edited label, crop or stretch.`
        : `Some product detail may differ from the original: ${pct(m.changedFrac)} of the product's pixels changed (pass limit ${pct(t.detail.changedFracPassMax)}).`,
    stats,
  };
}

// ------------------------------------------------------------------ foreground, framing, geometry

export interface ForegroundMetrics {
  edgeProductFrac: number;
  foregroundCount: number;
  foregroundFrac: number;
  bboxWidth: number;
  bboxHeight: number;
  renderedAspect: number;
  maskAspect: number;
  shapeAspectRelDiff: number;
}

/** True when `c` looks like `b` darkened by a contact shadow (same hue, all channels scaled down). */
export function isShadowLike(c: readonly number[], b: readonly number[]): boolean {
  if (c[0] > b[0] + 2 || c[1] > b[1] + 2 || c[2] > b[2] + 2) return false;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < 3; i++) {
    const ratio = b[i] > 8 ? c[i] / b[i] : 1;
    if (ratio < min) min = ratio;
    if (ratio > max) max = ratio;
  }
  return max - min <= 0.06 && min >= 0.45;
}

export async function measureForeground(
  compositePng: Buffer,
  backgroundPng: Buffer,
  maskPng: Buffer,
  t: VerificationThresholds = THRESHOLDS,
): Promise<ForegroundMetrics> {
  const compMeta = await sharp(compositePng).metadata();
  const W = compMeta.width ?? 1;
  const H = compMeta.height ?? 1;
  const scale = Math.min(1, t.analysis.maxSide / Math.max(W, H));
  const sw = Math.max(1, Math.round(W * scale));
  const sh = Math.max(1, Math.round(H * scale));

  const compRaw = await sharp(compositePng)
    .resize(sw, sh, { fit: "fill", kernel: "lanczos3" })
    .removeAlpha()
    .raw()
    .toBuffer();
  const bgRaw = await sharp(backgroundPng)
    .resize(sw, sh, { fit: "cover", position: "centre" })
    .removeAlpha()
    .raw()
    .toBuffer();

  const ring = t.analysis.borderRingPx;
  const ringTotal = sw * sh - Math.max(0, sw - 2 * ring) * Math.max(0, sh - 2 * ring);

  let foregroundCount = 0;
  let ringForeground = 0;
  let minx = sw;
  let maxx = -1;
  let miny = sh;
  let maxy = -1;
  const compLab = makeLabCache(compRaw);
  const bgLab = makeLabCache(bgRaw);
  const c: number[] = [0, 0, 0];
  const b: number[] = [0, 0, 0];
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 3;
      b[0] = bgRaw[i];
      b[1] = bgRaw[i + 1];
      b[2] = bgRaw[i + 2];
      c[0] = compRaw[i];
      c[1] = compRaw[i + 1];
      c[2] = compRaw[i + 2];
      const d = labDiffFast(compLab(i), bgLab(i));
      const isForeground = d > t.analysis.foregroundDeltaE && !isShadowLike(c, b);
      if (!isForeground) continue;
      foregroundCount++;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
      if (x < ring || y < ring || x >= sw - ring || y >= sh - ring) ringForeground++;
    }
  }

  // Original product shape's width-to-height ratio from the mask silhouette.
  const gray = await loadGrayMask(maskPng, t.analysis.maskMaxSide);
  let mx0 = gray.width;
  let mx1 = -1;
  let my0 = gray.height;
  let my1 = -1;
  for (let y = 0; y < gray.height; y++) {
    for (let x = 0; x < gray.width; x++) {
      if (gray.data[y * gray.width + x] > 128) {
        if (x < mx0) mx0 = x;
        if (x > mx1) mx1 = x;
        if (y < my0) my0 = y;
        if (y > my1) my1 = y;
      }
    }
  }
  const maskAspect = mx1 >= mx0 && my1 >= my0 ? (mx1 - mx0 + 1) / (my1 - my0 + 1) : 0;

  const bboxWidth = maxx >= minx ? maxx - minx + 1 : 0;
  const bboxHeight = maxy >= miny ? maxy - miny + 1 : 0;
  const hasShape = foregroundCount >= t.analysis.minForegroundPx && bboxWidth > 0 && bboxHeight > 0;
  const renderedAspect = hasShape ? bboxWidth / bboxHeight : 0;
  const shapeAspectRelDiff = hasShape && maskAspect > 0 ? Math.abs(renderedAspect - maskAspect) / maskAspect : Number.NaN;

  return {
    edgeProductFrac: ringTotal > 0 ? ringForeground / ringTotal : 0,
    foregroundCount,
    foregroundFrac: foregroundCount / (sw * sh),
    bboxWidth,
    bboxHeight,
    renderedAspect,
    maskAspect,
    shapeAspectRelDiff,
  };
}

export function evaluateFraming(
  m: ForegroundMetrics,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const stats = { edgeProductFrac: m.edgeProductFrac, foregroundCount: m.foregroundCount };
  const status = statusHigherWorse(m.edgeProductFrac, t.framing.edgeProductFracPassMax, t.framing.edgeProductFracReviewMax);
  if (status === "pass") {
    return {
      id: "framing",
      status,
      message: "The product is fully inside the frame with a clean margin.",
      stats,
    };
  }
  return {
    id: "framing",
    status,
    message:
      status === "fail"
        ? `The product is cut off at the edge of the frame (cropped): ${pct(m.edgeProductFrac)} of the image border shows product.`
        : `The product may be touching the edge of the frame: ${pct(m.edgeProductFrac)} of the border shows product.`,
    stats,
  };
}

export function evaluateGeometry(
  m: ForegroundMetrics,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const stats = {
    shapeAspectRelDiff: m.shapeAspectRelDiff,
    renderedAspect: m.renderedAspect,
    maskAspect: m.maskAspect,
    foregroundCount: m.foregroundCount,
  };
  if (!Number.isFinite(m.shapeAspectRelDiff) || m.maskAspect <= 0) {
    return {
      id: "geometry",
      status: "fail",
      message: "The product could not be located in the output image, so its outline could not be compared with the original.",
      stats,
    };
  }
  const status = statusHigherWorse(
    m.shapeAspectRelDiff,
    t.geometry.shapeAspectRelDiffPassMax,
    t.geometry.shapeAspectRelDiffReviewMax,
  );
  if (status === "pass") {
    return {
      id: "geometry",
      status,
      message: `The product keeps its original proportions (width-to-height ratio off by ${pct(m.shapeAspectRelDiff)}).`,
      stats,
    };
  }
  return {
    id: "geometry",
    status,
    message:
      status === "fail"
        ? `The product looks stretched, squashed or clipped: its width-to-height ratio differs from the original by ${pct(m.shapeAspectRelDiff)}.`
        : `The product's proportions may be off: its width-to-height ratio differs from the original by ${pct(m.shapeAspectRelDiff)}.`,
    stats,
  };
}

// ------------------------------------------------------------------ label text (OCR)

export function normalizeOcrText(text: string): string {
  return text
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 1 - normalized Levenshtein distance. */
export function textSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = new Int32Array(n + 1);
  let cur = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[n] / Math.max(m, n);
}

const snippet = (s: string) => (s.length > 48 ? `${s.slice(0, 45)}…` : s);

export function evaluateLabelText(
  originalText: string,
  compositeText: string,
  t: VerificationThresholds = THRESHOLDS,
): VerificationCheck {
  const a = normalizeOcrText(originalText);
  const b = normalizeOcrText(compositeText);
  const stats = { similarity: textSimilarity(a, b) };
  if (!a && !b) {
    return { id: "label_text", status: "pass", message: "No label text was found in either image.", stats };
  }
  if (a && !b) {
    return {
      id: "label_text",
      status: "fail",
      message: `The label text is missing from the output; the original said “${snippet(a)}”.`,
      stats,
    };
  }
  if (!a && b) {
    return {
      id: "label_text",
      status: "fail",
      message: `Text appeared in the output that was not on the original product: “${snippet(b)}”.`,
      stats,
    };
  }
  const sim = stats.similarity;
  const status = statusLowerWorse(sim, t.labelText.similarityPassMin, t.labelText.similarityReviewMin);
  if (status === "pass") {
    return {
      id: "label_text",
      status,
      message: `Label text matches the original (“${snippet(a)}”).`,
      stats,
    };
  }
  return {
    id: "label_text",
    status,
    message:
      status === "fail"
        ? `The label text changed: the original says “${snippet(a)}” but the output says “${snippet(b)}”.`
        : `The label text may have changed: the original says “${snippet(a)}” but the output reads “${snippet(b)}”.`,
    stats,
  };
}

/** All-image measurements shared by the verifier and the tuning harness. */
export interface RawMeasurements {
  width: number;
  height: number;
  aspectRatio: string;
  cutout: CutoutMetrics;
  aspect: AspectMetrics;
  color: ColorMetrics;
  foreground: ForegroundMetrics;
}

export async function measureAll(
  input: {
    original: Buffer;
    maskPng: Buffer;
    compositePng: Buffer;
    backgroundPng: Buffer;
    aspectRatio: string;
    marginPercent: number;
  },
  t: VerificationThresholds = THRESHOLDS,
): Promise<RawMeasurements> {
  const compositeMeta = await sharp(input.compositePng).metadata();
  const width = compositeMeta.width ?? 0;
  const height = compositeMeta.height ?? 0;
  const mask = await loadGrayMask(input.maskPng, t.analysis.maskMaxSide);
  const cutout = measureCutout(mask);
  const aspect = measureAspect(width, height, input.aspectRatio);
  const origMeta = await sharp(input.original).rotate().metadata();
  const layout = computeLayout(origMeta.width ?? 1, origMeta.height ?? 1, input.aspectRatio, input.marginPercent);
  const [color, foreground] = await Promise.all([
    measureColor(input.original, input.compositePng, input.maskPng, layout, t),
    measureForeground(input.compositePng, input.backgroundPng, input.maskPng, t),
  ]);
  return { width, height, aspectRatio: input.aspectRatio, cutout, aspect, color, foreground };
}
