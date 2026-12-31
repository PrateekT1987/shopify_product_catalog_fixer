/**
 * Background image generation behind ONE interface (same rule as the listing
 * text AI). Providers return image bytes plus their measured/estimated cost.
 *
 * Providers:
 *  - mock:   deterministic local studio backdrop rendered with sharp. $0/image.
 *            Used for dev, tests and the sandbox e2e run.
 *  - openai: OpenAI Images API via env (IMAGE_API_KEY, IMAGE_API_MODEL,
 *            IMAGE_API_URL, IMAGE_API_COST_USD). Not live-tested here (no key
 *            in this environment); the adapter is thin and documented.
 *
 * The product itself is NEVER sent to a model and its pixels are never
 * regenerated: providers only ever see style strings and the aspect ratio.
 */
import sharp from "sharp";

export interface BackgroundRequest {
  aspectRatio: string; // "W:H"
  background: string; // brand style backdrop description
  lighting: string; // brand style lighting description
  seed: string; // deterministic variation input (style signature)
}

export interface BackgroundResult {
  bytes: Buffer;
  contentType: string;
  costUsd: number;
  providerId: string;
}

export interface ImageBackgroundProvider {
  readonly id: string;
  generate(request: BackgroundRequest): Promise<BackgroundResult>;
  /** Declared per-call cost, used by the daily AI spend-cap check. */
  estimateCostUsd(): number;
}

// ------------------------------------------------------------------- mock

function hash32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic per-style hue. */
export function styleHue(seed: string): number {
  return (hash32(seed) % 3600) / 10;
}

export class MockImageProvider implements ImageBackgroundProvider {
  readonly id = "mock";

  estimateCostUsd(): number {
    return 0;
  }

  async generate(request: BackgroundRequest): Promise<BackgroundResult> {
    const [w, h] = parseAspect(request.aspectRatio) ?? [1024, 1024];
    const hue = styleHue(request.seed);
    const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="g" cx="50%" cy="38%" r="75%">
          <stop offset="0%" stop-color="hsl(${hue}, 12%, 88%)"/>
          <stop offset="70%" stop-color="hsl(${hue}, 10%, 80%)"/>
          <stop offset="100%" stop-color="hsl(${hue}, 12%, 68%)"/>
        </radialGradient>
        <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="hsl(${hue}, 8%, 74%)" stop-opacity="0.55"/>
          <stop offset="100%" stop-color="hsl(${hue}, 10%, 58%)" stop-opacity="0.9"/>
        </linearGradient>
      </defs>
      <rect width="${w}" height="${h}" fill="url(#g)"/>
      <rect y="${Math.floor(h * 0.72)}" width="${w}" height="${h}" fill="url(#floor)"/>
    </svg>`;
    const bytes = await sharp(Buffer.from(svg)).png().toBuffer();
    return { bytes, contentType: "image/png", costUsd: 0, providerId: this.id };
  }
}

// ------------------------------------------------------------------- openai

interface OpenAIImageResponse {
  data?: Array<{ b64_json?: string; url?: string }>;
}

export class OpenAIImageProvider implements ImageBackgroundProvider {
  readonly id = "openai-images";

  /** Declared per-image cost (IMAGE_API_COST_USD), checked against the daily caps. */
  estimateCostUsd(): number {
    const declared = Number.parseFloat(process.env.IMAGE_API_COST_USD ?? "");
    return Number.isFinite(declared) && declared >= 0 ? declared : 0;
  }

  async generate(request: BackgroundRequest): Promise<BackgroundResult> {
    const apiKey = process.env.IMAGE_API_KEY;
    const model = process.env.IMAGE_API_MODEL ?? "";
    const endpoint = process.env.IMAGE_API_URL ?? "https://api.openai.com/v1/images/generations";
    if (!apiKey || !model) {
      throw new Error("IMAGE_API_KEY and IMAGE_API_MODEL are required for the openai image provider");
    }
    const [w, h] = parseAspect(request.aspectRatio) ?? [1024, 1024];
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        size: `${w}x${h}`,
        // style strings only; never any product pixels
        prompt: `Empty product photography background, no product, no objects, no text: ${request.background}, ${request.lighting}. Clean minimal e-commerce backdrop, photorealistic.`,
      }),
    });
    if (!response.ok) throw new Error(`image API HTTP ${response.status}`);
    const body = (await response.json()) as OpenAIImageResponse;
    const b64 = body.data?.[0]?.b64_json;
    if (!b64) throw new Error("image API returned no image data");
    const declared = Number.parseFloat(process.env.IMAGE_API_COST_USD ?? "");
    return {
      bytes: Buffer.from(b64, "base64"),
      contentType: "image/png",
      costUsd: Number.isFinite(declared) ? declared : 0,
      providerId: this.id,
    };
  }
}

// ------------------------------------------------------------------- factory

export function parseAspect(aspect: string): [number, number] | null {
  const m = /^(\d{1,3}):(\d{1,3})$/.exec(aspect.trim());
  if (!m) return null;
  const w = Number.parseInt(m[1], 10);
  const h = Number.parseInt(m[2], 10);
  if (w <= 0 || h <= 0) return null;
  return [w, h];
}

let provider: ImageBackgroundProvider | null = null;

export function getImageProvider(): ImageBackgroundProvider {
  if (!provider) {
    provider = process.env.IMAGE_PROVIDER === "openai" ? new OpenAIImageProvider() : new MockImageProvider();
  }
  return provider;
}

/** Test hook. */
export function setImageProvider(p: ImageBackgroundProvider): void {
  provider = p;
}
