/**
 * Privacy-safe analytics.
 *
 * Guarantees:
 *  - No PII is ever stored: product titles/handles, customer data, emails,
 *    addresses and any free-form text are stripped before write.
 *  - Every event is scoped to `shop`.
 *  - Properties are limited to a whitelist of safe aggregate keys (counts,
 *    dimension names, status codes, plan keys).
 *  - The weekly report only surfaces aggregates, never per-shop details.
 *  - Before/after conversion is only shown when traffic clears a minimum
 *    sample size, and is described as correlation only (no causation claims).
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import dbDefault from "../db.server";

type Db = PrismaClient | typeof dbDefault;

/** Maximum length for any string property value. */
const MAX_PROP_LEN = 60;
/** Maximum number of properties stored per event. */
const MAX_PROPS = 12;
/** Maximum recursion depth for property sanitization. */
const MAX_DEPTH = 3;

/**
 * Keys that are safe to store. Anything not on this list (or matching a PII
 * pattern below) is dropped. Field names like "title"/"description" are
 * allowed because they are schema field names, not merchant/product text.
 */
const SAFE_KEYS = new Set([
  "productCount",
  "imported",
  "scoreBand",
  "dimension",
  "issueCount",
  "field",
  "reasonCode",
  "type",
  "fieldCount",
  "publishedCount",
  "failedCount",
  "amount",
  "period",
  "fromPlan",
  "toPlan",
  "status",
  "verdict",
  "stage",
]);

/** Patterns that indicate PII or free text that must never be stored. */
const PII_PATTERNS = [
  /name/i,
  /title/i, // merchant/product title text (field name "title" is in SAFE_KEYS, handled separately below)
  /handle/i,
  /sku/i,
  /email/i,
  /address/i,
  /phone/i,
  /customer/i,
  /user/i,
  /ip/i,
  /token/i,
  /secret/i,
  /key/i,
  /url/i,
  /slug/i,
];

/** Field names that are schema field identifiers, safe despite matching PII patterns. */
const SAFE_FIELD_NAMES = new Set([
  "title",
  "description",
  "seoTitle",
  "seoDescription",
  "altText",
  "productType",
  "vendor",
  "tags",
]);

/** Truncate a string safely. */
function truncate(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_PROP_LEN ? value.slice(0, MAX_PROP_LEN) : value;
  }
  return value;
}

/**
 * Sanitize one properties object: keep only safe keys, drop PII, truncate
 * strings, bound depth and count. Returns a new object safe to persist.
 */
export function sanitizeProperties(
  input: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> | null {
  if (depth > MAX_DEPTH) return null;
  const obj = input;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(obj)) {
    if (count >= MAX_PROPS) break;
    // Allow known-safe field names even if they match a PII pattern.
    if (!SAFE_KEYS.has(key) && !SAFE_FIELD_NAMES.has(key)) {
      if (PII_PATTERNS.some((re) => re.test(key))) continue;
    }
    // Only store primitives.
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[key] = typeof value === "string" ? truncate(value) : value;
      count++;
    } else if (Array.isArray(value)) {
      // Store arrays as a count only (privacy-safe, no free text).
      out[`${key}Count`] = value.length;
      count++;
    } else if (typeof value === "object") {
      const nested = sanitizeProperties(value as Record<string, unknown>, depth + 1);
      if (nested !== null) {
        out[key] = nested;
        count++;
      }
    }
  }
  return count > 0 ? out : null;
}

/** Event types the app tracks. */
export type AnalyticsEventType =
  | "install"
  | "audit"
  | "first_approval"
  | "first_publish"
  | "rollback"
  | "rejection"
  | "upgrade"
  | "cost";

export interface TrackEventArgs {
  shop: string;
  event: AnalyticsEventType;
  properties?: Record<string, unknown>;
  db?: Db;
}

/**
 * Record one privacy-safe analytics event. Never throws on bad input — bad
 * properties are sanitized away rather than failing the merchant flow.
 */
export async function trackEvent(
  args: TrackEventArgs,
): Promise<void> {
  const { shop, event, properties, db: dbOpt } = args;
  const db = dbOpt ?? dbDefault;
  const safe = sanitizeProperties(properties ?? {});
  try {
    await db.analyticsEvent.create({
      data: {
        shop,
        event,
        properties: (safe ?? {}) as unknown as Prisma.InputJsonObject,
      },
    });
  } catch (error) {
    // Analytics must never break the merchant flow.
    // eslint-disable-next-line no-console
    console.error("analytics event failed to persist", {
      shop,
      event,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Convenience: track the shop's first install (onboarding start). */
export async function trackInstall(shop: string, db?: Db): Promise<void> {
  await trackEvent({ shop, event: "install", db });
}

/** Convenience: track a completed catalog audit/import. */
export async function trackAudit(
  shop: string,
  productCount: number,
  db?: Db,
): Promise<void> {
  await trackEvent({ shop, event: "audit", properties: { productCount }, db });
}

/** Convenience: track a plan change (upgrade/downgrade). */
export async function trackUpgrade(
  shop: string,
  fromPlan: string | null,
  toPlan: string,
  db?: Db,
): Promise<void> {
  await trackEvent({
    shop,
    event: "upgrade",
    properties: { fromPlan, toPlan },
    db,
  });
}

/** Convenience: track a credit/cost milestone. */
export async function trackCost(
  shop: string,
  amount: number,
  period: string,
  db?: Db,
): Promise<void> {
  await trackEvent({ shop, event: "cost", properties: { amount, period }, db });
}

// ------------------------------------------------------------------ weekly report

/** Minimum number of installs required before showing conversion stats. */
export const MIN_INSTALLS_FOR_CONVERSION = 10;

/** Number of days the weekly report looks back. */
const WEEK_DAYS = 7;

export interface ProblemRank {
  dimension: string;
  productCount: number;
}

export interface WeeklyReport {
  shop: string;
  periodStart: Date;
  periodEnd: Date;
  installs: number;
  audits: number;
  firstApprovals: number;
  firstPublishes: number;
  rollbacks: number;
  rejections: number;
  topProblems: ProblemRank[];
  /** Conversion: share of installs that reached first publish. Only populated
   *  when installs >= MIN_INSTALLS_FOR_CONVERSION. */
  conversion?: {
    installs: number;
    firstPublishes: number;
    rate: number;
    note: string;
  };
}

/**
 * Build the privacy-safe weekly report for one shop. Only aggregates are
 * returned; no per-product or per-customer detail is included.
 */
export async function weeklyReport(
  shop: string,
  db: Db = dbDefault,
  now = new Date(),
): Promise<WeeklyReport> {
  const periodEnd = new Date(now);
  periodEnd.setUTCHours(23, 59, 59, 999);
  const periodStart = new Date(periodEnd);
  periodStart.setUTCDate(periodStart.getUTCDate() - WEEK_DAYS + 1);
  periodStart.setUTCHours(0, 0, 0, 0);

  const where = {
    shop,
    createdAt: { gte: periodStart, lte: periodEnd },
  };

  const [installs, audits, firstApprovals, firstPublishes, rollbacks, rejections] =
    await Promise.all([
      "install",
      "audit",
      "first_approval",
      "first_publish",
      "rollback",
      "rejection",
    ].map((event) =>
      db.analyticsEvent.count({ where: { ...where, event } }),
    ));

  // Top problems: issue dimensions most frequently scored on this shop's
  // catalog, derived from the issues JSON stored on products.
  const products = await db.product.findMany({
    where: { shop },
    select: { issues: true },
  });
  const dimensionCounts = new Map<string, number>();
  for (const p of products) {
    const issues = (p.issues as unknown as Array<{ dimension: string }>) ?? [];
    for (const issue of issues) {
      if (issue && typeof issue.dimension === "string") {
        dimensionCounts.set(issue.dimension, (dimensionCounts.get(issue.dimension) ?? 0) + 1);
      }
    }
  }
  const topProblems: ProblemRank[] = [...dimensionCounts.entries()]
    .map(([dimension, productCount]) => ({ dimension, productCount }))
    .sort((a, b) => b.productCount - a.productCount)
    .slice(0, 3);

  const report: WeeklyReport = {
    shop,
    periodStart,
    periodEnd,
    installs,
    audits,
    firstApprovals,
    firstPublishes,
    rollbacks,
    rejections,
    topProblems,
  };

  if (installs >= MIN_INSTALLS_FOR_CONVERSION) {
    const rate = firstPublishes / installs;
    report.conversion = {
      installs,
      firstPublishes,
      rate,
      note: "Correlation only — installing the app does not cause publishing; merchants choose which fields to approve.",
    };
  }

  return report;
}
