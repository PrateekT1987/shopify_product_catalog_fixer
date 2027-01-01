/**
 * Offline-session helpers used by background workers.
 *
 * Workers resolve a shop's Admin client with `unauthenticated.admin(shop)`,
 * which calls the library's `ensureValidOfflineSession`: with
 * `expiringOfflineAccessTokens: true` an expired/near-expiry offline token is
 * refreshed via its refresh token and persisted before use. This module adds
 * an explicit post-condition check so a worker never calls Shopify with a
 * stale token or a session for a different shop.
 *
 * Public apps use authorization-code/token-exchange + refresh tokens; the
 * client-credentials grant is not used (it is for non-public/internal apps).
 */

export interface OfflineSessionLike {
  shop: string;
  expires?: Date | string | null;
}

/** 5 minutes before access-token expiry is already considered expired. */
export const OFFLINE_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

export class OfflineSessionError extends Error {
  readonly code: "SHOP_MISMATCH" | "EXPIRED";
  constructor(code: OfflineSessionError["code"], message: string) {
    super(message);
    this.name = "OfflineSessionError";
    this.code = code;
  }
}

export function sessionExpiryMs(session: OfflineSessionLike): number | null {
  if (!session.expires) return null;
  const ms = session.expires instanceof Date ? session.expires.getTime() : Date.parse(session.expires);
  return Number.isFinite(ms) ? ms : null;
}

export function isOfflineSessionRefreshingNeeded(
  session: OfflineSessionLike | null | undefined,
  nowMs = Date.now(),
  skewMs = OFFLINE_TOKEN_REFRESH_SKEW_MS,
): boolean {
  if (!session) return false;
  const expires = sessionExpiryMs(session);
  return expires !== null && expires - skewMs <= nowMs;
}

/**
 * Verify the session returned by the library is for the requested shop and is
 * still usable (the library has already attempted a refresh when eligible).
 */
export function assertUsableOfflineSession(
  session: OfflineSessionLike | null | undefined,
  requestedShop: string,
  opts: { nowMs?: number; allowExpiringSoon?: boolean } = {},
): void {
  if (!session) {
    throw new OfflineSessionError("EXPIRED", `No offline session found for shop ${requestedShop}`);
  }
  if (session.shop.toLowerCase() !== requestedShop.toLowerCase()) {
    throw new OfflineSessionError("SHOP_MISMATCH", "Offline session does not belong to the requested shop");
  }
  const expires = sessionExpiryMs(session);
  if (expires === null) return; // non-expiring offline token (legacy permanent token)
  const now = opts.nowMs ?? Date.now();
  if (!opts.allowExpiringSoon && expires <= now) {
    throw new OfflineSessionError(
      "EXPIRED",
      `Offline access token for ${requestedShop} is expired and could not be refreshed`,
    );
  }
}
