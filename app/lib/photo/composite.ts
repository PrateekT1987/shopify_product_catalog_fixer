/**
 * Compositing: original product pixels + generated background + contact
 * shadow. Product RGB pixels are only ever resampled from the original (never
 * regenerated, never recolored); the mask is the only derived product shape.
 */
import sharp from "sharp";
import { parseAspect } from "../ai/image-provider";

export const FEATHER_SIGMA = 1.2;
export const SHADOW_OPACITY = 0.42;
export const SHADOW_SQUASH = 0.22;
export const SHADOW_BLUR_FRAC = 0.3;
export const MAX_CANVAS_SIDE = 2048;

export interface CanvasLayout {
  canvasWidth: number;
  canvasHeight: number;
  productX: number;
  productY: number;
  productWidth: number;
  productHeight: number;
}

/** Output canvas for a style aspect + original dimensions, and product placement inside it. */
export function computeLayout(
  origWidth: number,
  origHeight: number,
  aspectRatio: string,
  marginPercent: number,
  maxSide = MAX_CANVAS_SIDE,
): CanvasLayout {
  const parsed = parseAspect(aspectRatio);
  if (!parsed) throw new Error(`invalid aspect ratio "${aspectRatio}" (expected W:H)`);
  const ratio = parsed[0] / parsed[1];
  const base = Math.min(maxSide, Math.max(origWidth, origHeight, 64));
  let canvasWidth: number;
  let canvasHeight: number;
  if (ratio >= 1) {
    canvasWidth = base;
    canvasHeight = Math.max(1, Math.round(base / ratio));
  } else {
    canvasHeight = base;
    canvasWidth = Math.max(1, Math.round(base * ratio));
  }
  const margin = Math.min(0.45, Math.max(0, marginPercent / 100));
  const availW = canvasWidth * (1 - 2 * margin);
  const availH = canvasHeight * (1 - 2 * margin);
  const scale = Math.min(1, availW / origWidth, availH / origHeight);
  const productWidth = Math.max(1, Math.round(origWidth * scale));
  const productHeight = Math.max(1, Math.round(origHeight * scale));
  return {
    canvasWidth,
    canvasHeight,
    productX: Math.floor((canvasWidth - productWidth) / 2),
    productY: Math.floor((canvasHeight - productHeight) / 2),
    productWidth,
    productHeight,
  };
}

export interface CompositeInput {
  original: Buffer; // original image bytes (EXIF-rotated when decoded)
  maskPng: Buffer; // grayscale mask PNG (any resolution; resized to the product rect)
  backgroundPng: Buffer; // generated background (any resolution; cover-cropped to the canvas)
  aspectRatio: string;
  marginPercent: number;
  maxSide?: number;
  /** IPTC Digital Source Type to embed in the output (e.g. "digital" for AI
   *  composited images, used by Google Merchant Center). */
  digitalSourceType?: string;
}

export interface CompositeOutput {
  compositePng: Buffer;
  width: number;
  height: number;
  layout: CanvasLayout;
}

/** Build XMP metadata carrying the IPTC Digital Source Type so Google Merchant
 *  Center and other consumers can identify AI-composited product images. */
export function digitalSourceTypeXmp(sourceType: string): string {
  const esc = String(sourceType)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
  return `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
      xmlns:dc="http://purl.org/dc/elements/1.1/">
      <photoshop:Source>${esc}</photoshop:Source>
      <dc:rights>
        <rdf:Alt>
          <rdf:li xml:lang="x-default">AI-composited product image — digital source</rdf:li>
        </rdf:Alt>
      </dc:rights>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

async function blurGray(buf: Buffer, width: number, height: number, sigma: number): Promise<Buffer> {
  return sharp(buf, { raw: { width, height, channels: 1 } })
    .blur(Math.max(0.3, sigma))
    // sharp widens single-channel raw output to sRGB unless forced back to grey
    .extractChannel(0)
    .raw()
    .toBuffer();
}

/**
 * Feather without growing the cutout: min(gaussian(mask), mask). The interior
 * stays 255, the edge gets a soft falloff.
 */
export function featherMask(mask: Buffer, feathered: Buffer): Buffer {
  const out = Buffer.alloc(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = Math.min(feathered[i], mask[i]);
  return out;
}

export async function compositeProduct(input: CompositeInput): Promise<CompositeOutput> {
  const oriented = await sharp(input.original).rotate().toBuffer();
  const meta = await sharp(oriented).metadata();
  const origW = meta.width ?? 1;
  const origH = meta.height ?? 1;
  const layout = computeLayout(origW, origH, input.aspectRatio, input.marginPercent, input.maxSide);
  const { canvasWidth: W, canvasHeight: H, productX, productY, productWidth: pw, productHeight: ph } = layout;

  // Original pixels + any pre-existing alpha, resampled only if placement needs scaling.
  const productRaw = await sharp(oriented)
    .ensureAlpha()
    .resize(pw, ph, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer(); // RGBA, pw*ph*4

  const maskRaw = await sharp(input.maskPng)
    .resize(pw, ph, { fit: "fill", kernel: "lanczos3" })
    .extractChannel(0)
    .raw()
    .toBuffer(); // 1 channel, pw*ph
  const featheredRaw = await blurGray(maskRaw, pw, ph, FEATHER_SIGMA);
  const feather = featherMask(maskRaw, featheredRaw);

  // Contact shadow: silhouette of the already-feathered alpha, squashed and blurred.
  const alphaCombined = Buffer.alloc(pw * ph);
  for (let i = 0; i < pw * ph; i++) {
    alphaCombined[i] = Math.round((feather[i] / 255) * (productRaw[i * 4 + 3] / 255) * 255);
  }
  const shadow = await buildShadow(alphaCombined, pw, ph);

  const bgRaw = await sharp(input.backgroundPng)
    .resize(W, H, { fit: "cover", position: "centre" })
    .removeAlpha()
    .raw()
    .toBuffer(); // RGB, W*H*3
  const out = Buffer.from(bgRaw);

  // Darken background by contact shadow.
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const s = shadow[y * pw + x];
      if (s <= 0) continue;
      const cy = productY + y;
      const cx = productX + x;
      const i = (cy * W + cx) * 3;
      const keep = 1 - s;
      out[i] = Math.round(out[i] * keep);
      out[i + 1] = Math.round(out[i + 1] * keep);
      out[i + 2] = Math.round(out[i + 2] * keep);
    }
  }

  // Blend product over background: original RGB * alpha + bg * (1 - alpha).
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const p = y * pw + x;
      const a = alphaCombined[p] / 255;
      if (a <= 0) continue;
      const pi = p * 4;
      const ci = ((productY + y) * W + (productX + x)) * 3;
      const inv = 1 - a;
      out[ci] = Math.round(productRaw[pi] * a + out[ci] * inv);
      out[ci + 1] = Math.round(productRaw[pi + 1] * a + out[ci + 1] * inv);
      out[ci + 2] = Math.round(productRaw[pi + 2] * a + out[ci + 2] * inv);
    }
  }

  const xmp = input.digitalSourceType ? digitalSourceTypeXmp(input.digitalSourceType) : undefined;
  const image = sharp(out, { raw: { width: W, height: H, channels: 3 } }).png();
  if (xmp) image.withXmp(xmp);
  const compositePng = await image.toBuffer();
  return { compositePng, width: W, height: H, layout };
}

/** Projected contact shadow under the product's base line (opacity included). */
export async function buildShadow(mask: Buffer, width: number, height: number): Promise<Float32Array> {
  // Locate bbox & silhouette band
  let x0 = width;
  let x1 = -1;
  let y0 = height;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] > 128) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const shadow = new Float32Array(width * height);
  if (x1 < x0 || y1 < y0) return shadow;
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const shadowH = Math.max(6, Math.round(bh * SHADOW_SQUASH));
  const band = Buffer.alloc(bw * shadowH);
  for (let x = 0; x < bw; x++) {
    let m = 0;
    for (let y = y0; y <= y1; y++) m = Math.max(m, mask[y * width + (x0 + x)]);
    for (let y = 0; y < shadowH; y++) band[y * bw + x] = m;
  }
  const sigma = Math.max(1, Math.max(bw, shadowH) * SHADOW_BLUR_FRAC * 0.5);
  const blurred = await blurGray(band, bw, shadowH, sigma);
  let peak = 0;
  for (let i = 0; i < blurred.length; i++) if (blurred[i] > peak) peak = blurred[i];
  const sy = Math.min(Math.max(0, y1 - Math.floor(shadowH / 2)), height - shadowH);
  for (let y = 0; y < shadowH; y++) {
    for (let x = 0; x < bw; x++) {
      const v = peak > 0 ? blurred[y * bw + x] / peak : 0;
      const idx = (sy + y) * width + (x0 + x);
      shadow[idx] = Math.max(shadow[idx], (v * SHADOW_OPACITY * 255) / 255);
    }
  }
  return shadow;
}
