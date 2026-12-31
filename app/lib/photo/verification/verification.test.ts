import { beforeAll, describe, expect, it } from "vitest";
import { buildVerificationDataset, type LabelledCase } from "./dataset";
import { THRESHOLDS, VERIFICATION_VERSION } from "./thresholds";
import {
  evaluateMeasuredCase,
  measureDataset,
  mergeThresholds,
  tuneThresholds,
  type CaseEvaluation,
  type MeasuredCase,
} from "./tuning";
import { verifyComposite } from "./index";

let cases: LabelledCase[] = [];
let measured: MeasuredCase[] = [];
let tuned: ReturnType<typeof mergeThresholds>;
let evaluations: CaseEvaluation[] = [];

beforeAll(async () => {
  cases = await buildVerificationDataset();
  measured = await measureDataset(cases);
  const sections = tuneThresholds(measured);
  tuned = mergeThresholds(sections);
  evaluations = measured.map((c) => evaluateMeasuredCase(c, tuned));
}, 60_000);

const byLabel = (label: string) => evaluations.filter((e) => e.label === label);

describe("labelled verification set", () => {
  it("covers good examples plus all four deliberate damage types", () => {
    expect(cases.length).toBeGreaterThanOrEqual(18);
    expect(byLabel("good").length).toBeGreaterThanOrEqual(6);
    for (const label of ["cropped_edge", "changed_label", "color_shift", "stretched_product"]) {
      expect(byLabel(label).length).toBeGreaterThanOrEqual(2);
    }
    const ids = new Set(cases.map((c) => c.id));
    expect(ids.size).toBe(cases.length);
  });

  it("passes every good example with a plain-language reason", () => {
    for (const good of byLabel("good")) {
      expect(good.verdict, `${good.id}: ${good.reason}`).toBe("pass");
      expect(good.reason.length).toBeGreaterThan(20);
      expect(good.reason).not.toContain("undefined");
      for (const check of good.checks) {
        expect(check.message.length, `${good.id} ${check.id}`).toBeGreaterThan(5);
        expect(check.message).not.toContain("NaN");
      }
    }
  });

  it("never passes a deliberately damaged example", () => {
    const damaged = evaluations.filter((e) => e.label !== "good");
    expect(damaged.length).toBeGreaterThanOrEqual(12);
    for (const d of damaged) {
      expect(d.verdict, `${d.id} must not pass`).not.toBe("pass");
      expect(["review", "fail"]).toContain(d.verdict);
      expect(d.reason.length).toBeGreaterThan(10);
      expect(d.reason).not.toContain("undefined");
    }
    // At least one mild case exercises each non-pass verdict level.
    expect(damaged.some((d) => d.verdict === "review")).toBe(true);
    expect(damaged.some((d) => d.verdict === "fail")).toBe(true);
  });

  it("catches cropped edges by framing and/or aspect ratio", () => {
    const cropped = byLabel("cropped_edge");
    for (const c of cropped.filter((e) => e.id.includes("canvas"))) {
      expect(statusOf(c, "aspect"), c.id).not.toBe("pass");
    }
    for (const c of cropped.filter((e) => !e.id.includes("canvas"))) {
      expect(statusOf(c, "framing"), c.id).toBe("fail");
    }
  });

  it("catches changed labels by pixel detail and by OCR text", () => {
    for (const c of byLabel("changed_label")) {
      expect(statusOf(c, "detail"), c.id).not.toBe("pass");
      expect(statusOf(c, "label_text"), c.id).not.toBe("pass");
      expect(c.checks.find((x) => x.id === "label_text")?.message.toLowerCase()).toContain("label");
    }
  });

  it("catches colour shifts by colour fidelity", () => {
    for (const c of byLabel("color_shift")) {
      expect(statusOf(c, "color"), c.id).not.toBe("pass");
    }
  });

  it("catches stretched products by shape proportions", () => {
    for (const c of byLabel("stretched_product")) {
      expect(statusOf(c, "geometry"), c.id).not.toBe("pass");
    }
  });

  it("keeps committed thresholds in sync with the tuner for the labelled set", () => {
    expect(tuned.aspect).toEqual(THRESHOLDS.aspect);
    expect(tuned.color).toEqual(THRESHOLDS.color);
    expect(tuned.detail).toEqual(THRESHOLDS.detail);
    expect(tuned.framing).toEqual(THRESHOLDS.framing);
    expect(tuned.geometry).toEqual(THRESHOLDS.geometry);
    expect(tuned.labelText).toEqual(THRESHOLDS.labelText);
    // The tuned thresholds are the ones actually used by the verifier.
    expect(VERIFICATION_VERSION).toMatch(/^verify-/);
  });
});

describe("verifyComposite", () => {
  it("returns pass, review or fail with plain-language reasons on real fixtures", async () => {
    const good = cases.find((c) => c.id === "good-red-square")!;
    const goodResult = await verifyComposite(good.input);
    expect(goodResult.verdict).toBe("pass");
    expect(goodResult.reasons).toEqual([]);
    expect(goodResult.reason).toContain("Looks good");
    expect(goodResult.thresholdsVersion).toBe(VERIFICATION_VERSION);
    expect(goodResult.metrics.colorMeanDeltaE).toBeLessThan(2);

    const mild = cases.find((c) => c.id === "damaged-color-shift-mild")!;
    const mildResult = await verifyComposite(mild.input);
    expect(mildResult.verdict).toBe("review");
    expect(mildResult.reasons.length).toBeGreaterThan(0);
    expect(mildResult.reason.length).toBeGreaterThan(20);

    const severe = cases.find((c) => c.id === "damaged-stretched-product-severe")!;
    const severeResult = await verifyComposite(severe.input);
    expect(severeResult.verdict).toBe("fail");
    expect(severeResult.reasons.join(" ")).toMatch(/stretched|width-to-height/i);

    const noOcr: LabelledCase["input"] = { ...good.input };
    delete noOcr.ocr;
    const skipped = await verifyComposite(noOcr);
    expect(skipped.verdict).toBe("pass");
    expect(skipped.checks.find((c) => c.id === "label_text")?.status).toBe("skipped");
    expect(skipped.reason).toContain("OCR is turned off");
  });
});

function statusOf(e: CaseEvaluation, id: string): string {
  return e.checks.find((c) => c.id === id)?.status ?? "missing";
}
