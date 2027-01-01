import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { assertUsableOfflineSession } from "./lib/offline-session";
import { validateAdminSessionTokenClaims } from "./lib/session-token";

// Billing plans (Shopify Billing API, via the template's billing context).
// Prices and allowances must match app/lib/billing/plans.ts:
//   starter $19/mo (150 accepted images), growth $49/mo (400), pro $129/mo (1200).
// "free" needs no subscription. Merchants accept/decline on Shopify's
// confirmation page; the app_subscriptions/update webhook applies the change.
type BillingConfigShape = Record<string, { lineItems: Array<{ amount: number; currencyCode: string; interval: BillingInterval }> }>;
const BILLING_PLANS = {
  starter: {
    lineItems: [{ amount: 19, currencyCode: "USD", interval: BillingInterval.Every30Days }],
  },
  growth: {
    lineItems: [{ amount: 49, currencyCode: "USD", interval: BillingInterval.Every30Days }],
  },
  pro: {
    lineItems: [{ amount: 129, currencyCode: "USD", interval: BillingInterval.Every30Days }],
  },
} as const satisfies BillingConfigShape;

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  // Keep in sync with shopify.app.toml. Only what the app needs:
  // read_products, write_products, read_files, write_files (reasons in README).
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  billing: BILLING_PLANS,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;

const originalAuthenticateAdmin = shopify.authenticate.admin.bind(shopify.authenticate);

/**
 * Admin auth wrapper: after the library verifies the JWT signature and
 * expiry, explicitly re-check the session-token claims at the app boundary:
 *   - `aud` must equal this app's SHOPIFY_API_KEY
 *   - `dest` must be HTTPS for the requesting shop (or its custom domain)
 *   - `iss` must be that shop's admin origin, and the loaded session must
 *     belong to the same shop as the token.
 */
async function authenticateAdminWithClaimValidation(
  ...args: Parameters<typeof originalAuthenticateAdmin>
): ReturnType<typeof originalAuthenticateAdmin> {
  const [request] = args;
  const context = await originalAuthenticateAdmin(...args);
  const requestedShopParam = new URL(request.url).searchParams.get("shop")?.toLowerCase() ?? null;
  const sessionShop = context.session?.shop ?? "";
  if (requestedShopParam && sessionShop && requestedShopParam !== sessionShop.toLowerCase()) {
    throw new Error("Session shop does not match the requested shop");
  }
  const expectedShop = sessionShop || requestedShopParam || "";
  const claims = (context as { sessionToken?: unknown }).sessionToken;
  validateAdminSessionTokenClaims(claims, {
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
    shop: expectedShop,
    ...(process.env.SHOP_CUSTOM_DOMAIN ? { customShopDomain: process.env.SHOP_CUSTOM_DOMAIN } : {}),
  });
  return context;
}

export const authenticate = {
  ...shopify.authenticate,
  admin: authenticateAdminWithClaimValidation,
} as typeof shopify.authenticate;

export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

/**
 * Offline Admin client for background workers and scheduled jobs.
 *
 * `unauthenticated.admin(shop)` runs the library's `ensureValidOfflineSession`,
 * which refreshes an expiring/expired offline token when the session has a
 * refresh token (enabled via `expiringOfflineAccessTokens: true`) and persists
 * the refreshed session. We then explicitly assert the returned session is
 * for the requested shop and is not expired. Public apps use the
 * authorization-code/token-exchange flow with refresh tokens; the
 * client-credentials grant is not used.
 */
export async function getOfflineAdmin(shop: string): Promise<Awaited<ReturnType<typeof shopify.unauthenticated.admin>>> {
  const context = await shopify.unauthenticated.admin(shop);
  assertUsableOfflineSession(context.session, shop);
  return context;
}
