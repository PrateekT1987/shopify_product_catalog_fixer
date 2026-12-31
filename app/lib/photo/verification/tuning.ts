/**
 * Threshold tuner for the verification layer.
 *
 * For each tunable metric the tuner searches candidate pass/review limits on
 * the labelled fixture set and picks the pair that:
 *   1. passes every good example,
 *   2. never passes a damaged example (hard requirement),
 *   3. grades mild damage as "review" and moderate/severe damage as "fail"
 *      where the metric can separate them,
 *   4. leaves the largest safety margin to the observed values.
 *
 * The selected limits are asserted against `THRESHOLDS` in the test suite, and
 * `scripts/tune-verify.ts` writes the full evidence report.
 */
import { measureAll, normalizeOcrText, textSimilarity, type RawMeasurements } from "./analysis";
import { evaluateMeasurement } from "./index";
import type { LabelledCase } from "./dataset";
import { THRESHOLDS, type VerificationThresholds } from "./thresholds";
import type { CheckStatus } from "./types";

export interface MeasuredCase {
  id: string;
  label: LabelledCase["label"];
  severity: LabelledCase["severity"];
  subtype?: LabelledCase["subtype"];
  description: string;
  input: LabelledCase["input"];
  measurements: RawMeasurements;
  ocrSimilarity: number | null;
}

export async function measureCase(c: LabelledCase): Promise<MeasuredCase> {
  const measurements = await measureAll(c.input);
  const ocrSimilarity = c.input.ocr
    ? textSimilarity(normalizeOcrText(c.input.ocr.original), normalizeOcrText(c.input.ocr.composite))
    : null;
  return {
    id: c.id,
    label: c.label,
    severity: c.severity,
    subtype: c.subtype,
    description: c.description,
    input: c.input,
    measurements,
    ocrSimilarity,
  };
}

export async function measureDataset(cases: LabelledCase[]): Promise<MeasuredCase[]> {
  const measured: MeasuredCase[] = [];
  for (const c of cases) measured.push(await measureCase(c));
  return measured;
}

export type TunedSections = Pick<
  VerificationThresholds,
  "aspect" | "color" | "detail" | "framing" | "geometry" | "labelText"
>;

interface ObservedValue {
  id: string;
  value: number;
  kind: "good" | "mild" | "moderate" | "severe";
}

interface BandChoice {
  pass: number;
  review: number;
  loss: number;
  margin: number;
}

function statusFor(value: number, pass: number, review: number, higherIsWorse: boolean): CheckStatus {
  if (higherIsWorse) {
    if (value <= pass) return "pass";
    if (value <= review) return "review";
    return "fail";
  }
  if (value >= pass) return "pass";
  if (value >= review) return "review";
  return "fail";
}

export function tuneBand(opts: {
  values: ObservedValue[];
  higherIsWorse: boolean;
  passCandidates: number[];
  reviewCandidates: number[];
}): BandChoice {
  const { values, higherIsWorse, passCandidates, reviewCandidates } = opts;
  let best: BandChoice | null = null;
  for (const pass of passCandidates) {
    for (const review of reviewCandidates) {
      if (higherIsWorse ? !(pass < review) : !(pass > review)) continue;
      let loss = 0;
      for (const v of values) {
        const status = statusFor(v.value, pass, review, higherIsWorse);
        if (v.kind === "good") {
          if (status !== "pass") loss += 1000;
          continue;
        }
        // Hard requirement: no damaged example may pass.
        if (status === "pass") {
          loss += 1000;
          continue;
        }
        const expected: CheckStatus = v.kind === "mild" ? "review" : "fail";
        if (status !== expected) loss += 1;
      }
      const nearest = (t: number) => Math.min(...values.map((v) => Math.abs(t - v.value)));
      const margin = nearest(pass) + nearest(review);
      if (
        !best ||
        loss < best.loss ||
        (loss === best.loss && margin > best.margin) ||
        (loss === best.loss && margin === best.margin && pass < best.pass)
      ) {
        best = { pass, review, loss, margin };
      }
    }
  }
  if (!best) throw new Error("no valid threshold pair found");
  return best;
}

export function tuneThresholds(measured: MeasuredCase[]): TunedSections {
  const goodOrTargeted = (
    target: (c: MeasuredCase) => boolean,
    pick: (c: MeasuredCase) => number | null,
  ): ObservedValue[] => {
    const out: ObservedValue[] = [];
    for (const c of measured) {
      if (c.label !== "good" && !target(c)) continue;
      const value = pick(c);
      if (value === null || !Number.isFinite(value)) continue;
      out.push({
        id: c.id,
        value,
        kind: c.label === "good" ? "good" : (c.severity as "mild" | "moderate" | "severe"),
      });
    }
    return out;
  };

  const aspect = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "cropped_edge" && c.subtype === "canvas_cropped",
      (c) => c.measurements.aspect.relDiff,
    ),
    higherIsWorse: true,
    passCandidates: [0.005, 0.01, 0.015, 0.02, 0.03, 0.04],
    reviewCandidates: [0.02, 0.03, 0.04, 0.05, 0.08, 0.1, 0.15, 0.2],
  });
  const color = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "color_shift",
      (c) => c.measurements.color.meanDeltaE,
    ),
    higherIsWorse: true,
    passCandidates: [0.5, 1, 1.5, 2, 2.5, 3, 4, 5],
    reviewCandidates: [4, 5, 6, 8, 10, 12, 15, 18],
  });
  const detail = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "changed_label",
      (c) => c.measurements.color.changedFrac,
    ),
    higherIsWorse: true,
    passCandidates: [0.001, 0.002, 0.003, 0.005, 0.0075, 0.008, 0.009],
    reviewCandidates: [0.01, 0.012, 0.015, 0.018, 0.025, 0.03, 0.05, 0.08],
  });
  const framing = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "cropped_edge" && c.subtype === "product_clipped",
      (c) => c.measurements.foreground.edgeProductFrac,
    ),
    higherIsWorse: true,
    passCandidates: [0.001, 0.002, 0.005, 0.01, 0.02],
    reviewCandidates: [0.02, 0.03, 0.04, 0.05, 0.08, 0.09],
  });
  const geometry = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "stretched_product",
      (c) => c.measurements.foreground.shapeAspectRelDiff,
    ),
    higherIsWorse: true,
    passCandidates: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08],
    reviewCandidates: [0.08, 0.1, 0.12, 0.15, 0.18, 0.2, 0.22, 0.3],
  });
  const labelText = tuneBand({
    values: goodOrTargeted(
      (c) => c.label === "changed_label",
      (c) => c.ocrSimilarity,
    ),
    higherIsWorse: false,
    passCandidates: [0.93, 0.94, 0.95, 0.96, 0.97, 0.98, 0.99],
    reviewCandidates: [0.7, 0.75, 0.8, 0.82, 0.85, 0.87, 0.89, 0.9, 0.91, 0.92, 0.93],
  });

  return {
    aspect: { relDiffPassMax: aspect.pass, relDiffReviewMax: aspect.review },
    color: { meanDeltaEPassMax: color.pass, meanDeltaEReviewMax: color.review },
    detail: { changedFracPassMax: detail.pass, changedFracReviewMax: detail.review },
    framing: { edgeProductFracPassMax: framing.pass, edgeProductFracReviewMax: framing.review },
    geometry: { shapeAspectRelDiffPassMax: geometry.pass, shapeAspectRelDiffReviewMax: geometry.review },
    labelText: { similarityPassMin: labelText.pass, similarityReviewMin: labelText.review },
  };
}

/** Full threshold object: fixed structural limits + tuned image-damage limits. */
export function mergeThresholds(tuned: TunedSections): VerificationThresholds {
  return {
    cutout: { ...THRESHOLDS.cutout },
    analysis: { ...THRESHOLDS.analysis },
    aspect: tuned.aspect,
    color: tuned.color,
    detail: tuned.detail,
    framing: tuned.framing,
    geometry: tuned.geometry,
    labelText: tuned.labelText,
  };
}

export interface CaseEvaluation {
  id: string;
  label: LabelledCase["label"];
  severity: LabelledCase["severity"];
  verdict: string;
  reason: string;
  checks: Array<{ id: string; status: string; message: string }>;
  metrics: Record<string, number>;
  ocrSimilarity: number | null;
}

export function evaluateMeasuredCase(c: MeasuredCase, thresholds: VerificationThresholds = THRESHOLDS): CaseEvaluation {
  const result = evaluateMeasurement(c.measurements, c.input.ocr, { thresholds });
  return {
    id: c.id,
    label: c.label,
    severity: c.severity,
    verdict: result.verdict,
    reason: result.reason,
    checks: result.checks.map((check) => ({ id: check.id, status: check.status, message: check.message })),
    metrics: { ...result.metrics, ...(c.ocrSimilarity !== null ? { ocrSimilarity: c.ocrSimilarity } : {}) },
    ocrSimilarity: c.ocrSimilarity,
  };
}
