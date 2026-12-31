/**
 * Listing text AI behind ONE interface (same rule as the image background
 * provider). Providers receive ONLY listing text: product fields plus existing
 * image alt text — never image binaries, URLs or pixels. Everything the model
 * returns is re-checked by the guardrail scanner before the merchant sees it.
 *
 * Providers:
 *  - mock:     deterministic template-based improvements, $0/product. Used in
 *              dev, tests and the sandbox e2e run.
 *  - anthropic: Messages API via env (ANTHROPIC_API_KEY, AI_MODEL default
 *              claude-sonnet-5-6, AI_MAX_TOKENS). Thin adapter, not live-tested
 *              in this environment (no key).
 */
import { z } from "zod";

export interface ProductTextInput {
  title: string;
  description: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  /** Alt text per image, in the order the product shows them. */
  altTexts: (string | null)[];
}

export interface ListingSuggestionRequest {
  tone: string;
  customInstructions?: string | null;
  product: ProductTextInput;
}

export interface ListingSuggestions {
  title?: string;
  description?: string;
  seoTitle?: string;
  seoDescription?: string;
  productType?: string;
  vendor?: string;
  tags?: string[];
  /** Improved alt text keyed by image index (position in `product.altTexts`). */
  altTexts?: Record<string, string>;
  notes?: string[];
}

export interface ListingSuggestionResult {
  suggestions: ListingSuggestions;
  costUsd: number;
  providerId: string;
}

export interface ListingAIProvider {
  readonly id: string;
  generate(request: ListingSuggestionRequest): Promise<ListingSuggestionResult>;
  /** Declared per-call cost, used by the daily AI spend-cap check. */
  estimateCostUsd(): number;
}

/** Thrown when the provider's output cannot be trusted or parsed. */
export class SuggestionFormatError extends Error {
  readonly code = "suggestion_format";
  constructor(message: string) {
    super(message);
  }
}

const suggestionsSchema = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    seoTitle: z.string().optional(),
    seoDescription: z.string().optional(),
    productType: z.string().optional(),
    vendor: z.string().optional(),
    tags: z.array(z.string()).optional(),
    altTexts: z.record(z.string(), z.string()).optional(),
    notes: z.array(z.string()).optional(),
  })
  .strict();

export function parseSuggestions(raw: string): ListingSuggestions {
  let parsedJson: unknown;
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    parsedJson = JSON.parse(cleaned);
  } catch {
    throw new SuggestionFormatError("The AI response was not valid JSON.");
  }
  const result = suggestionsSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new SuggestionFormatError(`The AI response had unexpected fields: ${result.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  return result.data;
}

// --------------------------------------------------------------- mock provider

function titleCase(value: string): string {
  return value
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w.length > 2 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ")
    .trim();
}

function cleanParagraph(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/**
 * Deterministic mock: fixes the most common weaknesses using only the source
 * data — thin titles, missing description/SEO, empty alt text, missing tags.
 * Never invents materials/claims, so guardrails stay quiet on it.
 */
export class MockListingProvider implements ListingAIProvider {
  readonly id = "mock";

  estimateCostUsd(): number {
    return 0;
  }

  async generate(request: ListingSuggestionRequest): Promise<ListingSuggestionResult> {
    const p = request.product;
    const out: ListingSuggestions = {};

    const baseTitle = titleCase(p.title);
    const productType = p.productType?.trim() || "";
    const vendor = p.vendor?.trim() || "";
    const typeFacts = productType ? [productType] : [];
    const tagFacts = p.tags.filter((t) => t.trim().length > 0).slice(0, 6);

    // Title: fix ALL-CAPS / very thin titles by appending type facts.
    if (p.title.trim().length > 0 && (p.title.length < 12 || p.title === p.title.toUpperCase())) {
      const extras = [...(typeFacts.length > 0 ? typeFacts : tagFacts.slice(0, 2))].filter((f) => !p.title.toLowerCase().includes(f.toLowerCase()));
      const next = extras.length > 0 ? `${baseTitle} – ${titleCase(extras.join(" "))}` : baseTitle;
      if (next !== p.title) out.title = truncate(next, 255);
    }

    // Description: expand thin descriptions from title + type + vendor + tags.
    const descriptionText = p.description ? p.description.replace(/<[^>]+>/g, " ").trim() : "";
    if (descriptionText.length < 60) {
      const bits = [baseTitle];
      if (vendor) bits.push(`from ${vendor}`);
      if (productType) bits.push(`a practical choice in ${productType.toLowerCase()}`);
      if (tagFacts.length > 0) bits.push(`suits shoppers looking for ${tagFacts.slice(0, 3).join(", ").toLowerCase()}`);
      const sentence = `Meet the ${baseTitle}${vendor ? ` from ${vendor}` : ""}. ${
        productType ? `Designed as a ${productType.toLowerCase()} for everyday use. ` : ""
      }${descriptionText ? `${cleanParagraph(descriptionText)} ` : ""}Browse the photos to see exactly what is included.`;
      const next = cleanParagraph(sentence);
      if (next !== (p.description ?? "")) out.description = next;
    }

    // SEO fields derived from the description.
    const descriptionForSeo = out.description ?? descriptionText;
    if (descriptionForSeo.length > 0) {
      if (!p.seoTitle || p.seoTitle.trim().length < 10) {
        out.seoTitle = truncate(`${baseTitle}${productType ? ` – ${titleCase(productType)}` : ""}${vendor ? ` | ${vendor}` : ""}`, 70);
      }
      if (!p.seoDescription || p.seoDescription.trim().length < 30) {
        out.seoDescription = truncate(cleanParagraph(descriptionForSeo), 155);
      }
    }

    // Product type: reuse a tag if one looks like a type; never invent.
    if (!productType && tagFacts.length > 0) {
      out.productType = titleCase(tagFacts[0]);
    }

    // Alt text: describe from product data only.
    const altTexts: Record<string, string> = {};
    p.altTexts.forEach((alt, index) => {
      if (alt && alt.trim().length > 0) return;
      const detail = productType ? ` ${productType.toLowerCase()}` : "";
      altTexts[String(index)] = truncate(`${baseTitle}${detail} product photo ${index + 1}`, 512);
    });
    if (Object.keys(altTexts).length > 0) out.altTexts = altTexts;

    // Tags: add the product type and title words, deduped, capped.
    const tags = new Set(p.tags.map((t) => t.trim()).filter(Boolean));
    if (productType) tags.add(productType.toLowerCase());
    if (out.productType) tags.add(out.productType.toLowerCase());
    if (vendor) tags.add(vendor.toLowerCase());
    for (const word of baseTitle.split(/\s+/)) {
      if (word.length >= 4) tags.add(word.toLowerCase());
    }
    const nextTags = [...tags].slice(0, 250);
    if (nextTags.length !== p.tags.length || nextTags.some((t) => !p.tags.includes(t))) out.tags = nextTags;

    return { suggestions: out, costUsd: 0, providerId: this.id };
  }
}

// ---------------------------------------------------------- anthropic provider

const ANTHROPIC_URL = process.env.ANTHROPIC_API_URL || "https://api.anthropic.com/v1/messages";

export class AnthropicListingProvider implements ListingAIProvider {
  readonly id = "anthropic";

  constructor(private readonly apiKey: string) {}

  /** Declared per-call cost (AI_COST_USD), checked against the daily caps. */
  estimateCostUsd(): number {
    const declared = Number.parseFloat(process.env.AI_COST_USD ?? "");
    return Number.isFinite(declared) && declared >= 0 ? declared : 0;
  }

  async generate(request: ListingSuggestionRequest): Promise<ListingSuggestionResult> {
    const { buildSystemPrompt } = await import("./guardrails");
    const system = buildSystemPrompt(request.tone, request.customInstructions);
    const p = request.product;
    const user = JSON.stringify({
      title: p.title,
      description: p.description ?? "",
      productType: p.productType ?? "",
      vendor: p.vendor ?? "",
      tags: p.tags,
      seoTitle: p.seoTitle ?? "",
      seoDescription: p.seoDescription ?? "",
      imageAltTexts: p.altTexts,
    });

    const response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: process.env.AI_MODEL || "claude-sonnet-5-6",
        max_tokens: Number.parseInt(process.env.AI_MAX_TOKENS ?? "2000", 10) || 2000,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!response.ok) {
      throw new Error(`Anthropic API failed (HTTP ${response.status}).`);
    }
    const body = (await response.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = (body.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    const suggestions = parseSuggestions(text);
    const cost = Number.parseFloat(process.env.AI_COST_USD ?? "0");
    return {
      suggestions,
      costUsd: Number.isFinite(cost) && cost >= 0 ? cost : 0,
      providerId: this.id,
    };
  }
}

export function getListingAIProvider(): ListingAIProvider {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (process.env.AI_PROVIDER === "anthropic" && apiKey) return new AnthropicListingProvider(apiKey);
  if (process.env.AI_PROVIDER === "anthropic") {
    throw new Error("AI_PROVIDER=anthropic requires ANTHROPIC_API_KEY.");
  }
  return new MockListingProvider();
}
