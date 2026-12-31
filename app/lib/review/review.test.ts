import { describe, expect, it } from "vitest";
import { approvalEligibility, bulkApprovalEligibility } from "./service";
import { backgroundCacheKey, compositeCacheKey } from "../cache";

const base = {
  status: "stored",
  verdict: "pass",
  compositeKey: "results/shop/r/final.png",
  productId: "gid://shopify/Product/1",
};

describe("review approval eligibility", () => {
  it("allows individual approval for stored pass and needs_review images", () => {
    expect(approvalEligibility(base)).toEqual({ ok: true });
    expect(approvalEligibility({ ...base, status: "needs_review", verdict: "review" })).toEqual({ ok: true });
  });

  it("never allows approval of a failed or unverified image", () => {
    const failed = approvalEligibility({ ...base, status: "failed", verdict: "fail" });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toMatch(/failed/i);
    expect(approvalEligibility({ ...base, verdict: null }).ok).toBe(false);
    expect(approvalEligibility({ ...base, verdict: "other" }).ok).toBe(false);
  });

  it("blocks in-progress, rejected, published and rolled-back results", () => {
    for (const status of ["publishing", "rolling_back", "rejected", "rolled_back", "published", "queued", "running"]) {
      const result = approvalEligibility({ ...base, status });
      expect(result.ok, status).toBe(false);
      expect(result.reason, status).toBeTruthy();
    }
  });

  it("requires a product link and generated file", () => {
    expect(approvalEligibility({ ...base, productId: null }).ok).toBe(false);
    expect(approvalEligibility({ ...base, compositeKey: null }).ok).toBe(false);
  });
});

describe("bulk approval eligibility", () => {
  it("allows only stored results whose verdict is pass", () => {
    expect(bulkApprovalEligibility(base)).toEqual({ ok: true });
    const review = bulkApprovalEligibility({ ...base, status: "needs_review", verdict: "review" });
    expect(review.ok).toBe(false);
    expect(review.reason).toMatch(/individual review/i);
    const reviewStored = bulkApprovalEligibility({ ...base, verdict: "review" });
    expect(reviewStored.ok).toBe(false);
    expect(bulkApprovalEligibility({ ...base, status: "failed", verdict: "fail" }).ok).toBe(false);
    expect(bulkApprovalEligibility({ ...base, status: "published" }).ok).toBe(false);
  });
});

describe("regeneration cache variation keys", () => {
  it("uses a fresh cache key and seed per regeneration number", () => {
    const sig = "sig";
    expect(backgroundCacheKey("s", sig, "1:1", "mock", 1)).toBe(`${backgroundCacheKey("s", sig, "1:1", "mock")}:r1`);
    expect(backgroundCacheKey("s", sig, "1:1", "mock", 1)).not.toBe(backgroundCacheKey("s", sig, "1:1", "mock", 2));
    expect(compositeCacheKey("s", "h", "m", sig, "1:1", "p", 1)).not.toBe(
      compositeCacheKey("s", "h", "m", sig, "1:1", "p", 0),
    );
  });
});
