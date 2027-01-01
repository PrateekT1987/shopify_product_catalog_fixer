/**
 * Explicit Admin session-token claim validation.
 *
 * The Shopify library already verifies the JWT signature/expiry and audience,
 * but we also enforce the claims at the app boundary so a token minted for a
 * different app (`aud`) or a different shop (`dest` hostname) can never reach
 * a route or select another shop's data.
 */

export class SessionTokenValidationError extends Error {
  readonly code:
    | "MISSING_API_KEY"
    | "INVALID_AUDIENCE"
    | "INVALID_DESTINATION"
    | "INVALID_ISSUER";

  constructor(code: SessionTokenValidationError["code"], message: string) {
    super(message);
    this.name = "SessionTokenValidationError";
    this.code = code;
  }
}

export interface AdminSessionTokenClaims {
  aud?: unknown;
  dest?: unknown;
  iss?: unknown;
  [key: string]: unknown;
}

export interface ValidateSessionTokenOptions {
  apiKey: string;
  shop: string;
  customShopDomain?: string;
}

function normalizeHost(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeAudience(aud: unknown): string[] {
  if (typeof aud === "string") return [aud];
  if (Array.isArray(aud)) return aud.filter((v): v is string => typeof v === "string");
  return [];
}

/**
 * Validate claims on a decoded Admin session token. Throws
 * SessionTokenValidationError on any mismatch. Returns the verified shop host.
 */
export function validateAdminSessionTokenClaims(
  claims: unknown,
  opts: ValidateSessionTokenOptions,
): string {
  if (typeof opts.apiKey !== "string" || opts.apiKey.length === 0) {
    throw new SessionTokenValidationError("MISSING_API_KEY", "SHOPIFY_API_KEY is not configured");
  }
  if (!claims || typeof claims !== "object") {
    throw new SessionTokenValidationError("INVALID_DESTINATION", "Session token claims are missing");
  }
  const payload = claims as AdminSessionTokenClaims;

  // aud must name this app's API key (JWT aud may be a string or string[]).
  const audiences = normalizeAudience(payload.aud);
  if (!audiences.includes(opts.apiKey)) {
    throw new SessionTokenValidationError("INVALID_AUDIENCE", "Session token audience does not match SHOPIFY_API_KEY");
  }

  // dest must be an HTTPS URL whose hostname is the requested shop.
  if (typeof payload.dest !== "string" || payload.dest.trim().length === 0) {
    throw new SessionTokenValidationError("INVALID_DESTINATION", "Session token dest claim is missing");
  }
  let dest: URL;
  try {
    dest = new URL(payload.dest);
  } catch {
    throw new SessionTokenValidationError("INVALID_DESTINATION", "Session token dest claim is not a valid URL");
  }
  if (dest.protocol !== "https:") {
    throw new SessionTokenValidationError("INVALID_DESTINATION", "Session token dest must be HTTPS");
  }
  const destHost = dest.hostname.toLowerCase();
  const expectedShop = normalizeHost(opts.shop);
  const custom = opts.customShopDomain ? normalizeHost(opts.customShopDomain) : null;
  if (!expectedShop || (destHost !== expectedShop && destHost !== custom)) {
    throw new SessionTokenValidationError(
      "INVALID_DESTINATION",
      "Session token dest hostname does not match the requesting shop",
    );
  }

  // Admin tokens are issued by the shop's admin origin (defense in depth).
  // Shopify accepts both "https://<host>/admin" and "<host>/admin".
  if (typeof payload.iss !== "string" || payload.iss.trim().length === 0) {
    throw new SessionTokenValidationError("INVALID_ISSUER", "Session token issuer is missing");
  }
  const issuerRaw = payload.iss.trim();
  let issuerOk = false;
  if (/^https:\/\//i.test(issuerRaw)) {
    try {
      const issuer = new URL(issuerRaw);
      issuerOk =
        issuer.protocol === "https:" &&
        issuer.hostname.toLowerCase() === destHost &&
        issuer.pathname.replace(/\/+$/, "") === "/admin";
    } catch {
      issuerOk = false;
    }
  } else {
    issuerOk = issuerRaw.toLowerCase() === `${destHost}/admin`;
  }
  if (!issuerOk) {
    throw new SessionTokenValidationError("INVALID_ISSUER", "Session token issuer is not this shop's admin");
  }

  return destHost;
}
