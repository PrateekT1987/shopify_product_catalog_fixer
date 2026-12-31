/**
 * Shared (client-safe) constants for the bulk text-fix feature. No server
 * imports here so it can be bundled into review UIs.
 */

// Fields the merchant may fix. Prices, inventory and URL handles are never
// touched anywhere in the text-fix flow.
export const TEXT_FIELDS = [
  "title",
  "description",
  "seoTitle",
  "seoDescription",
  "altText",
  "productType",
  "vendor",
  "tags",
] as const;

export type TextField = (typeof TEXT_FIELDS)[number];

export const FIELD_LABELS: Record<TextField, string> = {
  title: "Title",
  description: "Description",
  seoTitle: "SEO title",
  seoDescription: "SEO description",
  altText: "Image alt text",
  productType: "Product type",
  vendor: "Vendor",
  tags: "Tags",
};

/** Fields whose value is a list of tags rather than a string. */
export const LIST_FIELDS: ReadonlySet<string> = new Set(["tags"]);

export const FIELD_LIMITS: Record<TextField, number> = {
  title: 255,
  description: 320_000,
  seoTitle: 70, // SEO best practice, not a hard Shopify limit
  seoDescription: 320,
  altText: 512,
  productType: 512,
  vendor: 255,
  tags: 256, // per-tag length; total tags capped at 250 by Shopify
};

export const MAX_TAGS = 250;

// Brand tone presets. Custom instructions are always optional free text.
export const BRAND_TONES = [
  "professional",
  "friendly",
  "luxury",
  "minimal",
  "technical",
  "playful",
] as const;

export type BrandToneKey = (typeof BRAND_TONES)[number];

export const BRAND_TONE_LABELS: Record<BrandToneKey, string> = {
  professional: "Professional — clear, confident, no hype",
  friendly: "Friendly — warm and approachable",
  luxury: "Luxury — refined, evocative, premium",
  minimal: "Minimal — short, factual, to the point",
  technical: "Technical — precise, spec-forward",
  playful: "Playful — light and fun",
};

export const CUSTOM_INSTRUCTIONS_MAX = 600;

import { PLANS } from "../billing/plans";

// Plans come from Shopify billing (lib/billing/plans.ts). The keys here match.
export const SHOP_PLANS = ["free", "starter", "growth", "pro"] as const;
export type ShopPlanKey = (typeof SHOP_PLANS)[number];

/** Monthly text-fix cap per plan, derived from the billing plan definitions. */
export const PLAN_FIX_CAPS: Record<ShopPlanKey, number> = {
  free: PLANS.free.textFixesPerMonth,
  starter: PLANS.starter.textFixesPerMonth,
  growth: PLANS.growth.textFixesPerMonth,
  pro: PLANS.pro.textFixesPerMonth,
};

export const PLAN_LABELS: Record<ShopPlanKey, string> = {
  free: "Free — 10 accepted images + 10 text fixes per month",
  starter: "Starter — $19/mo: 150 accepted images + 50 text fixes",
  growth: "Growth — $49/mo: 400 accepted images + 250 text fixes",
  pro: "Pro — $129/mo: 1200 accepted images + 1000 text fixes",
};

// A single batch cannot exceed the monthly allowance either.
export const MAX_BATCH_PRODUCTS = 200;

/** Fix statuses: queued | generating | needs_review | queued_publish | publishing | published | partially_published | failed | rolled_back | partially_rolled_back */
export const FIX_STATUSES = [
  "queued",
  "generating",
  "needs_review",
  "queued_publish",
  "publishing",
  "published",
  "partially_published",
  "failed",
  "rolled_back",
  "partially_rolled_back",
] as const;

export const FIX_STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  generating: "Generating",
  needs_review: "Needs review",
  queued_publish: "Queued for publish",
  publishing: "Publishing",
  published: "Published",
  partially_published: "Partially published",
  failed: "Failed",
  rolled_back: "Rolled back",
  partially_rolled_back: "Partially rolled back",
};

/** Field statuses: unchanged | proposed | approved | rejected | published | rolled_back | rollback_conflict */
export const FIELD_STATUS_LABELS: Record<string, string> = {
  unchanged: "Unchanged",
  proposed: "Proposed",
  approved: "Approved",
  rejected: "Rejected",
  published: "Published",
  rolled_back: "Rolled back",
  rollback_conflict: "Conflict",
};
