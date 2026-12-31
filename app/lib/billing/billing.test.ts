import { describe, expect, it } from "vitest";
import {
  ALL_PLANS,
  PAID_PLANS,
  PLANS,
  imagesAllowance,
  isPaidPlanKey,
  isPlanKey,
  planPriceLabel,
  textFixAllowance,
} from "./plans";
import {
  decideSpendCap,
  globalDailyCapUsd,
  msUntilNextUtcDay,
  perShopDailyCapUsd,
  spendCapMessage,
  utcDayStart,
} from "../spend-cap";
import { normalizeStatus, parseSubscriptionPayload } from "./state";

describe("billing plans", () => {
  it("matches the configured prices and accepted-image allowances", () => {
    expect(PLANS.free.priceUsd).toBe(0);
    expect(PLANS.free.imagesPerMonth).toBe(10);
    expect(PLANS.starter.priceUsd).toBe(19);
    expect(PLANS.starter.imagesPerMonth).toBe(150);
    expect(PLANS.growth.priceUsd).toBe(49);
    expect(PLANS.growth.imagesPerMonth).toBe(400);
    expect(PLANS.pro.priceUsd).toBe(129);
    expect(PLANS.pro.imagesPerMonth).toBe(1200);
  });

  it("has four plans, only three paid", () => {
    expect([...ALL_PLANS]).toEqual(["free", "starter", "growth", "pro"]);
    expect([...PAID_PLANS]).toEqual(["starter", "growth", "pro"]);
    expect(isPlanKey("free")).toBe(true);
    expect(isPlanKey("enterprise")).toBe(false);
    expect(isPaidPlanKey("free")).toBe(false);
    expect(isPaidPlanKey("pro")).toBe(true);
  });

  it("exposes allowances and labels", () => {
    expect(imagesAllowance("growth")).toBe(400);
    expect(textFixAllowance("pro")).toBe(1000);
    expect(planPriceLabel("free")).toBe("Free");
    expect(planPriceLabel("starter")).toBe("$19/month");
  });
});

describe("daily AI spend caps (decision math)", () => {
  const base = {
    spentShopUsd: 0,
    spentGlobalUsd: 0,
    estimatedCostUsd: 1,
    capShopUsd: 10,
    capGlobalUsd: 100,
    retryAfterMs: 5000,
  };

  it("allows a call that fits both caps", () => {
    expect(decideSpendCap(base).ok).toBe(true);
  });

  it("blocks when this shop's daily cap would be exceeded", () => {
    const d = decideSpendCap({ ...base, spentShopUsd: 9.5 });
    expect(d.ok).toBe(false);
    expect(d.scope).toBe("shop");
    expect(d.capUsd).toBe(10);
    expect(d.retryAfterMs).toBe(5000);
  });

  it("blocks when the global cap would be exceeded (even if the shop is fine)", () => {
    const d = decideSpendCap({ ...base, spentGlobalUsd: 99.5 });
    expect(d.ok).toBe(false);
    expect(d.scope).toBe("global");
    expect(d.capUsd).toBe(100);
  });

  it("a cap of 0 or less means the cap is disabled", () => {
    expect(decideSpendCap({ ...base, spentShopUsd: 999, capShopUsd: 0 }).ok).toBe(true);
    expect(decideSpendCap({ ...base, spentGlobalUsd: 999, capGlobalUsd: -1 }).ok).toBe(true);
  });

  it("reads caps from the environment with defaults", () => {
    expect(perShopDailyCapUsd({})).toBe(10);
    expect(perShopDailyCapUsd({ AI_DAILY_SPEND_CAP_PER_SHOP_USD: "2.5" })).toBe(2.5);
    expect(globalDailyCapUsd({})).toBe(100);
    expect(globalDailyCapUsd({ AI_DAILY_SPEND_CAP_GLOBAL_USD: "0" })).toBe(0);
    expect(globalDailyCapUsd({ AI_DAILY_SPEND_CAP_GLOBAL_USD: "junk" })).toBe(100);
  });

  it("computes the UTC day window", () => {
    const now = new Date("2026-12-31T13:45:00Z");
    expect(utcDayStart(now).toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(msUntilNextUtcDay(now)).toBe(10 * 3600 * 1000 + 15 * 60 * 1000);
  });

  it("explains a blocked call in plain language", () => {
    const d = decideSpendCap({ ...base, spentShopUsd: 10 });
    expect(spendCapMessage(d)).toContain("this shop's");
    const g = decideSpendCap({ ...base, spentGlobalUsd: 100 });
    expect(spendCapMessage(g)).toContain("app-wide");
  });
});

describe("subscription webhook parsing", () => {
  it("normalizes API status variants", () => {
    expect(normalizeStatus("ACTIVE")).toBe("active");
    expect(normalizeStatus("accepted")).toBe("active");
    expect(normalizeStatus("DECLINED")).toBe("declined");
    expect(normalizeStatus("CANCELLED")).toBe("cancelled");
    expect(normalizeStatus("expired")).toBe("expired");
    expect(normalizeStatus("FROZEN")).toBe("frozen");
    expect(normalizeStatus(undefined)).toBe("none");
  });

  it("reads the modern nested payload", () => {
    const parsed = parseSubscriptionPayload({
      shop_id: 1,
      app_subscription: { id: "gid://shopify/AppSubscription/1", name: "growth", status: "ACTIVE" },
    });
    expect(parsed).toEqual({ subscriptionId: "gid://shopify/AppSubscription/1", plan: "growth", status: "active" });
  });

  it("reads a flat payload and declines unknown plan names", () => {
    const parsed = parseSubscriptionPayload({ id: "gid://shopify/AppSubscription/2", plan: "mystery-tier", status: "ACCEPTED" });
    expect(parsed.plan).toBeNull();
    expect(parsed.status).toBe("active");
  });
});
