import { describe, expect, it } from "vitest";
import { SessionTokenValidationError, validateAdminSessionTokenClaims } from "./session-token";

const API_KEY = "test-api-key";
const SHOP = "acme.myshopify.com";

function claims(overrides: Record<string, unknown> = {}) {
  return {
    aud: API_KEY,
    dest: `https://${SHOP}`,
    iss: `https://${SHOP}/admin`,
    sub: "1",
    exp: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  };
}

const opts = { apiKey: API_KEY, shop: SHOP };

describe("validateAdminSessionTokenClaims", () => {
  it("accepts a valid admin session token", () => {
    expect(validateAdminSessionTokenClaims(claims(), opts)).toBe(SHOP);
  });

  it("accepts an audience array containing the app API key", () => {
    expect(validateAdminSessionTokenClaims(claims({ aud: ["other", API_KEY] }), opts)).toBe(SHOP);
  });

  it("rejects a token minted for another app", () => {
    try {
      validateAdminSessionTokenClaims(claims({ aud: "different-key" }), opts);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(SessionTokenValidationError);
      expect((e as SessionTokenValidationError).code).toBe("INVALID_AUDIENCE");
    }
  });

  it("rejects a dest hostname that does not match the requested shop", () => {
    try {
      validateAdminSessionTokenClaims(claims({ dest: "https://evil.myshopify.com", iss: "https://evil.myshopify.com/admin" }), opts);
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as SessionTokenValidationError).code).toBe("INVALID_DESTINATION");
    }
  });

  it("rejects non-HTTPS dest and malformed dest", () => {
    expect(() => validateAdminSessionTokenClaims(claims({ dest: `http://${SHOP}` }), opts)).toThrow(SessionTokenValidationError);
    expect(() => validateAdminSessionTokenClaims(claims({ dest: "not-a-url" }), opts)).toThrow(SessionTokenValidationError);
  });

  it("rejects an issuer that is not the shop's admin origin", () => {
    expect(() => validateAdminSessionTokenClaims(claims({ iss: `https://${SHOP}/somewhere-else` }), opts)).toThrow(
      SessionTokenValidationError,
    );
    expect(() => validateAdminSessionTokenClaims(claims({ iss: "https://other.myshopify.com/admin" }), opts)).toThrow(
      SessionTokenValidationError,
    );
  });

  it("accepts Shopify's schemeless issuer form", () => {
    expect(validateAdminSessionTokenClaims(claims({ iss: `${SHOP}/admin` }), opts)).toBe(SHOP);
  });

  it("accepts the configured custom shop domain as dest", () => {
    const custom = { apiKey: API_KEY, shop: SHOP, customShopDomain: "shop.acme.com" };
    expect(
      validateAdminSessionTokenClaims(
        claims({ dest: "https://shop.acme.com", iss: "https://shop.acme.com/admin" }),
        custom,
      ),
    ).toBe("shop.acme.com");
  });

  it("fails closed when SHOPIFY_API_KEY is missing", () => {
    expect(() => validateAdminSessionTokenClaims(claims(), { apiKey: "", shop: SHOP })).toThrow(
      SessionTokenValidationError,
    );
  });
});
