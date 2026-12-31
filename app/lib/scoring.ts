/**
 * Rule-based listing quality scoring. Pure functions only: no I/O, no AI.
 * Every issue carries a human-readable reason with the actual values found.
 *
 * Dimensions scored: image count, image resolution, background consistency,
 * missing alt text, thin title, thin description, missing SEO fields,
 * product type, vendor, tags, variant SKUs.
 */

export type Severity = "critical" | "major" | "minor";
export type Dimension =
  | "images"
  | "resolution"
  | "background"
  | "alt_text"
  | "title"
  | "description"
  | "seo"
  | "type"
  | "vendor"
  | "tags"
  | "sku";

export const DIMENSIONS: Dimension[] = [
  "images", "resolution", "background", "alt_text", "title",
  "description", "seo", "type", "vendor", "tags", "sku",
];

export interface Issue {
  id: string; // stable rule id
  dimension: Dimension;
  severity: Severity;
  points: number;
  reason: string;
}

export interface ScoreInput {
  title: string;
  descriptionHtml: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  variants: { sku: string | null }[];
  images: { alt: string | null; width: number; height: number; bgLab: [number, number, number] | null }[];
}

export interface ScoreResult {
  score: number; // 0-100
  issues: Issue[];
}

const ENTITIES: Record<string, string> = {
  ['&' + "nbsp;"]: " ",
  ['&' + "amp;"]: '&',
  ['&' + "lt;"]: "<",
  ['&' + "gt;"]: ">",
  ['&' + "quot;"]: '"',
  ['&' + "#39;"]: "'",
  ['&' + "apos;"]: "'",
};

/** HTML -> plain text (tags stripped, common entities decoded). */
export function htmlToText(html: string | null): string {
  if (!html) return "";
  let text = html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m);
  return text.replace(/\s+/g, " ").trim();
}

function severityFor(points: number): Severity {
  if (points >= 20) return "critical";
  if (points >= 8) return "major";
  return "minor";
}

function issue(id: string, dimension: Dimension, points: number, reason: string): Issue {
  return { id, dimension, points, reason, severity: severityFor(points) };
}

/** Euclidean distance in Lab space (dE76). */
export function labDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

/** Max pairwise Lab distance between the given colors, 0 when fewer than two. */
export function backgroundSpread(bgLabs: [number, number, number][]): number {
  let spread = 0;
  for (let i = 0; i < bgLabs.length; i++) {
    for (let j = i + 1; j < bgLabs.length; j++) {
      spread = Math.max(spread, labDistance(bgLabs[i], bgLabs[j]));
    }
  }
  return spread;
}

export const RULES = {
  images: { none: 30, few: 5, fewThreshold: 3 },
  resolution: { majorBelow: 800, majorPoints: 10, minorBelow: 1600, minorPoints: 4 },
  background: { spreadAbove: 25, points: 6 },
  alt_text: { points: 8 },
  title: { majorBelow: 10, majorPoints: 10, minorBelow: 20, minorPoints: 5, longAbove: 70, longPoints: 3 },
  description: { majorBelow: 30, majorPoints: 10, minorBelow: 100, minorPoints: 5 },
  seo: { points: 5 },
  type: { points: 3 },
  vendor: { points: 2 },
  tags: { points: 2 },
  sku: { points: 4 },
} as const;

export function scoreProduct(input: ScoreInput): ScoreResult {
  const issues: Issue[] = [];
  const images = input.images ?? [];

  // --- images: count
  if (images.length === 0) {
    issues.push(issue("images.none", "images", RULES.images.none,
      "No product images. Listings without photos perform significantly worse in search and conversion."));
  } else if (images.length < RULES.images.fewThreshold) {
    issues.push(issue("images.few", "images", RULES.images.few,
      `Only ${images.length} image${images.length === 1 ? "" : "s"}. Best practice is 3 or more to cover angles, scale and detail.`));
  }

  // --- images: resolution (largest image)
  if (images.length > 0) {
    const maxWidth = Math.max(...images.map((im) => im.width || 0));
    const tallest = Math.max(...images.map((im) => im.height || 0));
    const best = Math.max(maxWidth, tallest);
    if (best > 0 && best < RULES.resolution.majorBelow) {
      issues.push(issue("resolution.low", "resolution", RULES.resolution.majorPoints,
        `Largest image is ${best}px. Below ${RULES.resolution.majorBelow}px, zoomed views look blurry.`));
    } else if (best > 0 && best < RULES.resolution.minorBelow) {
      issues.push(issue("resolution.small", "resolution", RULES.resolution.minorPoints,
        `Largest image is ${best}px. ${RULES.resolution.minorBelow}px or higher (2048 recommended) gives crisp zoom.`));
    }
  }

  // --- images: background consistency (corner samples, rule-based)
  const bgLabs = images.map((im) => im.bgLab).filter((c): c is [number, number, number] => c !== null);
  if (bgLabs.length >= 2) {
    const spread = backgroundSpread(bgLabs);
    if (spread > RULES.background.spreadAbove) {
      issues.push(issue("background.inconsistent", "background", RULES.background.points,
        `Backgrounds differ across images (color spread dE ${spread.toFixed(1)} > ${RULES.background.spreadAbove}). Shoot on one surface for a consistent grid look.`));
    }
  }

  // --- images: alt text
  if (images.length > 0) {
    const missing = images.filter((im) => !im.alt || !im.alt.trim()).length;
    if (missing > 0) {
      issues.push(issue("alt_text.missing", "alt_text", RULES.alt_text.points,
        `${missing} of ${images.length} image${images.length === 1 ? "" : "s"} ${missing === 1 ? "is" : "are"} missing alt text, which hurts accessibility and image SEO.`));
    }
  }

  // --- title
  const titleLen = (input.title ?? "").trim().length;
  if (titleLen === 0) {
    issues.push(issue("title.empty", "title", RULES.title.majorPoints,
      "Product has no title."));
  } else if (titleLen < RULES.title.majorBelow) {
    issues.push(issue("title.very_short", "title", RULES.title.majorPoints,
      `Title is very short (${titleLen} characters). Add the product name plus key attributes buyers search for.`));
  } else if (titleLen < RULES.title.minorBelow) {
    issues.push(issue("title.short", "title", RULES.title.minorPoints,
      `Title is thin (${titleLen} characters). Aim for 20-70 characters including model, material or use case.`));
  } else if (titleLen > RULES.title.longAbove) {
    issues.push(issue("title.long", "title", RULES.title.longPoints,
      `Title is ${titleLen} characters and may be cut off in search results (~70 characters shown).`));
  }

  // --- description
  const descLen = htmlToText(input.descriptionHtml).length;
  if (descLen === 0) {
    issues.push(issue("description.empty", "description", RULES.description.majorPoints,
      "Product has no description."));
  } else if (descLen < RULES.description.majorBelow) {
    issues.push(issue("description.very_short", "description", RULES.description.majorPoints,
      `Description is nearly empty (${descLen} characters). Explain what it is, who it's for, and key specs.`));
  } else if (descLen < RULES.description.minorBelow) {
    issues.push(issue("description.thin", "description", RULES.description.minorPoints,
      `Description is thin (${descLen} characters). Add materials, dimensions, use cases and care notes.`));
  }

  // --- SEO fields
  if (!input.seoTitle || !input.seoTitle.trim()) {
    issues.push(issue("seo.title", "seo", RULES.seo.points,
      "No SEO page title. Search engines fall back to the product title, which may not match search intent."));
  }
  if (!input.seoDescription || !input.seoDescription.trim()) {
    issues.push(issue("seo.description", "seo", RULES.seo.points,
      "No SEO meta description. Search engines will guess a snippet instead of showing your pitch."));
  }

  // --- product type
  if (!input.productType || !input.productType.trim()) {
    issues.push(issue("type.missing", "type", RULES.type.points,
      "No product type. Shopify uses it for filtering, and empty types break storefront collections and sales channels."));
  }

  // --- vendor
  if (!input.vendor || !input.vendor.trim()) {
    issues.push(issue("vendor.missing", "vendor", RULES.vendor.points,
      "No vendor/brand set. Brand filters and vendor-based collections will not include this product."));
  }

  // --- tags
  if (!input.tags || input.tags.length === 0) {
    issues.push(issue("tags.missing", "tags", RULES.tags.points,
      "No tags. Tags drive automated collections and on-site search filtering."));
  }

  // --- variant SKUs
  const variants = input.variants ?? [];
  if (variants.length > 0) {
    const missingSku = variants.filter((v) => !v.sku || !v.sku.trim()).length;
    if (missingSku > 0) {
      issues.push(issue("sku.missing", "sku", RULES.sku.points,
        `${missingSku} of ${variants.length} variant${variants.length === 1 ? "" : "s"} ${missingSku === 1 ? "is" : "are"} missing SKUs, which breaks inventory sync and reporting.`));
    }
  }

  const deducted = issues.reduce((sum, iss) => sum + iss.points, 0);
  const score = Math.max(0, 100 - deducted);
  return { score, issues };
}

/** Badge tone for a score, mapped to s-badge tone values. */
export function scoreTone(score: number): "success" | "info" | "caution" | "critical" {
  if (score >= 90) return "success";
  if (score >= 70) return "info";
  if (score >= 50) return "caution";
  return "critical";
}
