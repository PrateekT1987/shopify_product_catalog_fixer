/**
 * Verification thresholds, tuned on the labelled fixture set in `dataset.ts`
 * by `npm run tune:verify` (see `tuning-report.json`).
 *
 * Each continuous metric has a pass limit and a review limit. Values beyond
 * the review limit fail. The tuning script proves that every good fixture
 * lands in "pass" and no damaged fixture lands in "pass"; mild damage sits in
 * "review" and stronger damage in "fail" wherever a metric is targeted.
 *
 * Do not edit these numbers by hand without re-running the tuner: the test
 * suite asserts they equal the tuner's output for the labelled set.
 */
export const VERIFICATION_VERSION = "verify-2026.12-v1";

export const THRESHOLDS = {
  /** Cutout sanity limits come from the photo spike; not image-damage tuned. */
  cutout: {
    areaFracPassMin: 0.02,
    areaFracPassMax: 0.9,
    areaFracReviewMin: 0.01,
    areaFracReviewMax: 0.95,
    largestComponentFracPassMin: 0.5,
    largestComponentFracReviewMin: 0.35,
    borderTouchWarn: 0.5,
  },
  aspect: {
    relDiffPassMax: 0.03,
    relDiffReviewMax: 0.15,
  },
  /** Analysis preprocessing constants (not tuned). */
  analysis: {
    maxSide: 384,
    maskMaxSide: 320,
    coreErodePx: 3,
    corePxMin: 100,
    /** A core pixel counts as changed above this Lab dE. */
    changeDeltaE: 8,
    /** A composite pixel counts as product foreground above this Lab dE vs background. */
    foregroundDeltaE: 10,
    borderRingPx: 2,
    minForegroundPx: 20,
  },
  color: {
    meanDeltaEPassMax: 2,
    meanDeltaEReviewMax: 12,
  },
  detail: {
    changedFracPassMax: 0.005,
    changedFracReviewMax: 0.015,
  },
  framing: {
    edgeProductFracPassMax: 0.02,
    edgeProductFracReviewMax: 0.05,
  },
  geometry: {
    shapeAspectRelDiffPassMax: 0.06,
    shapeAspectRelDiffReviewMax: 0.2,
  },
  labelText: {
    similarityPassMin: 0.97,
    similarityReviewMin: 0.91,
  },
} as const;

export type VerificationThresholds = {
  cutout: { [K in keyof typeof THRESHOLDS.cutout]: number };
  aspect: { [K in keyof typeof THRESHOLDS.aspect]: number };
  analysis: { [K in keyof typeof THRESHOLDS.analysis]: number };
  color: { [K in keyof typeof THRESHOLDS.color]: number };
  detail: { [K in keyof typeof THRESHOLDS.detail]: number };
  framing: { [K in keyof typeof THRESHOLDS.framing]: number };
  geometry: { [K in keyof typeof THRESHOLDS.geometry]: number };
  labelText: { [K in keyof typeof THRESHOLDS.labelText]: number };
};
