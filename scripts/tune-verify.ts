/**
 * Tune verification thresholds on the labelled fixture set and write the
 * evidence report (`app/lib/photo/verification/tuning-report.json`).
 *
 * Run: npm run tune:verify
 *
 * The test suite re-runs the tuner in-process and asserts the committed
 * `THRESHOLDS` equal its output, and that no damaged fixture passes.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildVerificationDataset } from "../app/lib/photo/verification/dataset";
import { measureDataset, tuneThresholds, mergeThresholds, evaluateMeasuredCase } from "../app/lib/photo/verification/tuning";
import { VERIFICATION_VERSION } from "../app/lib/photo/verification/thresholds";

async function main() {
  const started = Date.now();
  const cases = await buildVerificationDataset();
  const measured = await measureDataset(cases);
  const tuned = tuneThresholds(measured);
  const thresholds = mergeThresholds(tuned);
  const evaluations = measured.map((c) => evaluateMeasuredCase(c, thresholds));

  const good = evaluations.filter((e) => e.label === "good");
  const damaged = evaluations.filter((e) => e.label !== "good");
  const outcome = {
    version: VERIFICATION_VERSION,
    generatedBy: "npm run tune:verify",
    fixtureCount: cases.length,
    goodPassed: good.filter((e) => e.verdict === "pass").length,
    goodTotal: good.length,
    damagedPassed: damaged.filter((e) => e.verdict === "pass").length,
    damagedTotal: damaged.length,
    damagedReview: damaged.filter((e) => e.verdict === "review").length,
    damagedFail: damaged.filter((e) => e.verdict === "fail").length,
  };

  const report = {
    ...outcome,
    thresholds,
    bands: tuned,
    fixtures: evaluations.map((e) => ({
      id: e.id,
      label: e.label,
      severity: e.severity,
      verdict: e.verdict,
      reason: e.reason,
      failedChecks: e.checks.filter((c) => c.status !== "pass").map((c) => `${c.id}:${c.status}`),
      metrics: e.metrics,
    })),
  };

  const outPath = resolve(process.cwd(), "app/lib/photo/verification/tuning-report.json");
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(outcome, null, 2));
  console.log("tuned thresholds:", JSON.stringify(tuned, null, 2));
  for (const e of evaluations) {
    const nonPass = e.checks.filter((c) => c.status !== "pass").map((c) => `${c.id}:${c.status}`);
    console.log(`${e.id.padEnd(42)} ${e.verdict.padEnd(7)} ${nonPass.join(", ")}`);
  }
  console.log(`wrote ${outPath} in ${Date.now() - started} ms`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
