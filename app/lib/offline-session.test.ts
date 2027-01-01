import { describe, expect, it } from "vitest";
import {
  OFFLINE_TOKEN_REFRESH_SKEW_MS,
  OfflineSessionError,
  assertUsableOfflineSession,
  isOfflineSessionRefreshingNeeded,
} from "./offline-session";

const SHOP = "acme.myshopify.com";

describe("offline session helpers", () => {
  it("detects sessions at or inside the refresh skew", () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    expect(isOfflineSessionRefreshingNeeded({ shop: SHOP, expires: new Date(now + 1000) }, now)).toBe(true);
    expect(
      isOfflineSessionRefreshingNeeded({ shop: SHOP, expires: new Date(now + OFFLINE_TOKEN_REFRESH_SKEW_MS - 1) }, now),
    ).toBe(true);
    expect(
      isOfflineSessionRefreshingNeeded({ shop: SHOP, expires: new Date(now + OFFLINE_TOKEN_REFRESH_SKEW_MS + 1000) }, now),
    ).toBe(false);
    expect(isOfflineSessionRefreshingNeeded({ shop: SHOP, expires: null }, now)).toBe(false);
  });

  it("accepts a usable session for the requested shop", () => {
    expect(() =>
      assertUsableOfflineSession({ shop: SHOP, expires: new Date(Date.now() + 60_000) }, SHOP),
    ).not.toThrow();
    expect(() => assertUsableOfflineSession({ shop: SHOP, expires: null }, SHOP)).not.toThrow();
  });

  it("rejects missing, mismatched and expired sessions", () => {
    expect(() => assertUsableOfflineSession(null, SHOP)).toThrow(OfflineSessionError);
    try {
      assertUsableOfflineSession({ shop: "other.myshopify.com", expires: null }, SHOP);
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as OfflineSessionError).code).toBe("SHOP_MISMATCH");
    }
    try {
      assertUsableOfflineSession({ shop: SHOP, expires: new Date(Date.now() - 1000) }, SHOP);
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as OfflineSessionError).code).toBe("EXPIRED");
    }
  });
});
