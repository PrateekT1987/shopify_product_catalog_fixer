/**
 * Outbound URL allowlist.
 *
 * The app only ever calls out to:
 *  - the authenticated shop's Shopify Admin API (graphql + staged upload targets),
 *  - Shopify's CDN for product image downloads,
 *  - the configured AI provider endpoint (Anthropic / OpenAI),
 *  - the configured S3-compatible object storage endpoint.
 *
 * Every outbound fetch is checked against this list so a compromised or
 * misconfigured provider cannot exfiltrate data to an arbitrary host.
 */
import { logger } from "./logger";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function matches(host: string, pattern: string): boolean {
  const p = pattern.toLowerCase();
  if (p.startsWith("*.")) {
    const suffix = p.slice(1);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === p;
}

export interface OutboundAllowlistConfig {
  /** Shop domain(s) this app serves, e.g. "my-shop.myshopify.com". */
  shops: string[];
  /** AI provider host(s), e.g. "api.anthropic.com". */
  aiHosts: string[];
  /** S3-compatible storage host(s), e.g. "s3mock.localhost". */
  storageHosts: string[];
}

export function buildOutboundAllowlist(config: OutboundAllowlistConfig): (url: string) => { allowed: boolean; reason?: string } {
  const shops = config.shops.map((s) => s.toLowerCase());
  const aiHosts = config.aiHosts.map((h) => h.toLowerCase());
  const storageHosts = config.storageHosts.map((h) => h.toLowerCase());

  return (url: string): { allowed: boolean; reason?: string } => {
    const host = hostOf(url);
    if (!host) return { allowed: false, reason: "unparseable URL" };

    // Shopify Admin + CDN: any host ending in .myshopify.com or .shopify.com,
    // plus the configured shop domains exactly.
    const isShopify =
      host === "myshopify.com" ||
      host.endsWith(".myshopify.com") ||
      host.endsWith(".shopify.com") ||
      shops.includes(host);
    if (isShopify) return { allowed: true };

    // AI provider.
    if (aiHosts.some((h) => matches(host, h))) return { allowed: true };

    // Object storage.
    if (storageHosts.some((h) => matches(host, h))) return { allowed: true };

    logger.warn("outbound request blocked by allowlist", { url, host });
    return { allowed: false, reason: `host not allowed: ${host}` };
  };
}

/** Default config read from env. Used by pipeline workers and route handlers. */
export function envAllowlist(): (url: string) => { allowed: boolean; reason?: string } {
  const shops = (process.env.SHOPIFY_APP_URL ? [new URL(process.env.SHOPIFY_APP_URL).hostname] : []).concat(
    process.env.SHOP_CUSTOM_DOMAIN ? [process.env.SHOP_CUSTOM_DOMAIN] : [],
  );
  // Loopback is never externally reachable; allow it for local dev and tests.
  shops.push("localhost", "127.0.0.1", "::1");
  const aiHosts = process.env.AI_PROVIDER === "anthropic" ? ["api.anthropic.com"] : [];
  if (process.env.ANTHROPIC_API_URL) {
    const h = hostOf(process.env.ANTHROPIC_API_URL);
    if (h) aiHosts.push(h);
  }
  if (process.env.IMAGE_API_URL) {
    const h = hostOf(process.env.IMAGE_API_URL);
    if (h) aiHosts.push(h);
  }
  const storageHosts = process.env.STORAGE_ENDPOINT ? [hostOf(process.env.STORAGE_ENDPOINT) ?? ""] : [];
  return buildOutboundAllowlist({ shops, aiHosts, storageHosts });
}
