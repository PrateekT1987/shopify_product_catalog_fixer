import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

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
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
