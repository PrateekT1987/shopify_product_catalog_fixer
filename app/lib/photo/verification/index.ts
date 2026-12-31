/**
 * Photo verification module.
 *
 * Measures whether a composited output faithfully preserves the original
 * product (shape, colours, detail, label) and framing, then returns a
 * pass / review / fail verdict with a plain-language reason.
 *
 * Thresholds live in `thresholds.ts` and are tuned on the labelled fixture set
 * in `dataset.ts` (run `npm run tune:verify`).
 */
import {
  evaluateAspect,
  evaluateColor,
  evaluateCutout,
  evaluateDetail,
  evaluateFraming,
  evaluateGeometry,
  evaluateLabelText,
  measureAll,
} from "./analysis";
import { THRESHOLDS, VERIFICATION_VERSION, type VerificationThresholds } from "./thresholds";
import type { VerificationCheck, VerificationResult, VerifyInput, Verdict } from "./types";

export * from "./types";
export * from "./thresholds";
export {
  evaluateAspect,
  evaluateColor,
  evaluateCutout,
  evaluateDetail,
  evaluateFraming,
  evaluateGeometry,
  evaluateLabelText,
  loadGrayMask,
  measureAll,
  measureAspect,
  measureColor,
  measureCutout,
  measureForeground,
  normalizeOcrText,
  statusHigherWorse,
  statusLowerWorse,
  textSimilarity,
  type AspectMetrics,
  type ColorMetrics,
  type CutoutMetrics,
  type ForegroundMetrics,
  type GrayMask,
  type RawMeasurements,
} from "./analysis";

export function ocrEnabled(): boolean {
  return process.env.OCR_ENABLED === "true";
}

/** Recognize text in two images with tesseract.js (local; downloads language data on first use). */
export async function recognizePair(
  original: Buffer,
  compositePng: Buffer,
): Promise<{ original: string; composite: string }> {
  const { createWorker } = await import("tesseract.js");
  const worker = await createWorker("eng");
  try {
    const a = await worker.recognize(original);
    const b = await worker.recognize(compositePng);
    return { original: a.data.text ?? "", composite: b.data.text ?? "" };
  } finally {
    await worker.terminate();
  }
}

export interface EvaluationOptions {
  thresholds?: VerificationThresholds;
  /** Overrides recorded in the result; defaults to THRESHOLDS version. */
  version?: string;
}

/** Combine already-measured raw values and OCR text into a verdict. */
export function evaluateMeasurement(
  measurements: Awaited<ReturnType<typeof measureAll>>,
  ocr: VerifyInput["ocr"],
  options: EvaluationOptions = {},
): VerificationResult {
  const t = options.thresholds ?? THRESHOLDS;
  const { cutout, aspect, color, foreground, width, height, aspectRatio } = measurements;

  const checks: VerificationCheck[] = [
    evaluateCutout(cutout, t),
    evaluateFraming(foreground, t),
    evaluateGeometry(foreground, t),
    evaluateAspect(width, height, aspectRatio, t),
    evaluateColor(color, t),
    evaluateDetail(color, t),
  ];

  if (ocr) {
    checks.push(evaluateLabelText(ocr.original, ocr.composite, t));
  } else {
    checks.push({
      id: "label_text",
      status: "skipped",
      message: "Label text was not checked because OCR is turned off.",
    });
  }

  const hasFail = checks.some((c) => c.status === "fail");
  const hasReview = checks.some((c) => c.status === "review");
  const verdict: Verdict = hasFail ? "fail" : hasReview ? "review" : "pass";

  const decisive = checks.filter((c) => c.status === verdict);
  const reasons = verdict === "pass" ? [] : decisive.map((c) => c.message);
  let reason: string;
  if (verdict === "pass") {
    const ocrSkipped = checks.some((c) => c.id === "label_text" && c.status === "skipped");
    reason =
      "Looks good: the product matches the original, is fully in frame, and its shape and colours are unchanged." +
      (ocrSkipped ? " Label text was not checked because OCR is turned off." : "");
  } else {
    reason = reasons.join(" ");
  }

  const metrics: Record<string, number> = {
    cutoutAreaFrac: cutout.areaFrac,
    cutoutLargestComponentFrac: cutout.lccFrac,
    aspectRelDiff: aspect.relDiff,
    colorMeanDeltaE: color.meanDeltaE,
    colorMaxDeltaE: color.maxDeltaE,
    detailChangedFrac: color.changedFrac,
    corePx: color.coreCount,
    edgeProductFrac: foreground.edgeProductFrac,
    foregroundCount: foreground.foregroundCount,
    shapeAspectRelDiff: Number.isFinite(foreground.shapeAspectRelDiff) ? foreground.shapeAspectRelDiff : -1,
    renderedAspect: foreground.renderedAspect,
    maskAspect: foreground.maskAspect,
  };
  const labelCheck = checks.find((c) => c.id === "label_text");
  if (labelCheck?.stats?.similarity !== undefined) metrics.ocrSimilarity = labelCheck.stats.similarity;

  return {
    verdict,
    reason,
    reasons,
    checks,
    metrics,
    thresholdsVersion: options.version ?? VERIFICATION_VERSION,
  };
}

/** Run the full verification layer on one composited image. */
export async function verifyComposite(input: VerifyInput, options: EvaluationOptions = {}): Promise<VerificationResult> {
  const t = options.thresholds ?? THRESHOLDS;
  const measurements = await measureAll(input, t);
  return evaluateMeasurement(measurements, input.ocr, options);
}
