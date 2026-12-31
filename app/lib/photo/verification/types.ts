/**
 * Public types for the photo verification layer.
 *
 * Verification answers one question: does this output show the original
 * product faithfully, on a clean background, without cropping, stretching,
 * recolouring or altering its label? It returns a three-way verdict:
 *   pass   - safe to keep automatically
 *   review - a human should look at it before it is used
 *   fail   - clearly damaged; do not use
 */

export type Verdict = "pass" | "review" | "fail";
export type CheckStatus = Verdict | "skipped";

export type CheckId = "cutout" | "aspect" | "framing" | "geometry" | "color" | "detail" | "label_text";

export interface VerificationCheck {
  id: CheckId;
  status: CheckStatus;
  /** Plain-language explanation of what was observed (no unexplained jargon). */
  message: string;
  /** Raw measurements backing the decision. */
  stats?: Record<string, number>;
}

export interface VerificationResult {
  verdict: Verdict;
  /** One plain-language sentence (or two) explaining the verdict. */
  reason: string;
  /** Every plain-language reason that contributed to a non-pass verdict. */
  reasons: string[];
  checks: VerificationCheck[];
  metrics: Record<string, number>;
  thresholdsVersion: string;
}

export interface VerifyInput {
  original: Buffer;
  /** Product silhouette in the original image (white = product). */
  maskPng: Buffer;
  /** Final composited image to verify. */
  compositePng: Buffer;
  /** Generated background used for the composite (for framing/shape checks). */
  backgroundPng: Buffer;
  aspectRatio: string;
  marginPercent: number;
  /**
   * OCR text pair from the original and composite. When omitted the label-text
   * check is reported as skipped; pixel checks still catch edited labels.
   */
  ocr?: { original: string; composite: string };
}
