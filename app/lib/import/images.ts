/**
 * Rule-based image background sampling (no AI, no pixel rewriting).
 *
 * For each product image we fetch a tiny CDN thumbnail and estimate the
 * background color from the four corner patches. The estimate feeds the
 * "background consistency" scoring rule. This is a heuristic: products that
 * fill the frame will mix product pixels into the estimate.
 */
import sharp from "sharp";
import { thumbnailUrl } from "../thumbnail";

export interface BgImage {
  url: string;
  width: number;
  height: number;
  alt: string | null;
  bgLab: [number, number, number] | null;
}

const FETCH_TIMEOUT_MS = 3_000;
const THUMB_SIZE = 64;
const CORNER = 8;

export { thumbnailUrl } from "../thumbnail";

/** sRGB (0-255) -> CIE Lab (D65). Pure, tested. */
export function rgbToLab(rgb: [number, number, number]): [number, number, number] {
  const lin = (c: number) => {
    const v = c / 255;
    return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92;
  };
  const [r, g, b] = rgb.map(lin);
  const x = 0.4124 * r + 0.3576 * g + 0.1805 * b;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = 0.0193 * r + 0.1192 * g + 0.9505 * b;
  // normalize against the D65 white point before the Lab transfer function
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [f(x / 0.9505), f(y / 1.0), f(z / 1.089)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** Mean of the four corner patches of a decoded RGB buffer. */
export function cornerMeanRgb(data: Buffer, width: number, height: number): [number, number, number] {
  const patch = (x0: number, y0: number) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y0 + CORNER && y < height; y++) {
      for (let x = x0; x < x0 + CORNER && x < width; x++) {
        const i = (y * width + x) * 3;
        r += data[i]; g += data[i + 1]; b += data[i + 2];
        n++;
      }
    }
    return n ? ([r / n, g / n, b / n] as [number, number, number]) : null;
  };
  const corners = [
    patch(0, 0),
    patch(width - CORNER, 0),
    patch(0, height - CORNER),
    patch(width - CORNER, height - CORNER),
  ].filter((c): c is [number, number, number] => c !== null);
  const mean = corners.reduce(
    (acc, c) => [acc[0] + c[0] / corners.length, acc[1] + c[1] / corners.length, acc[2] + c[2] / corners.length],
    [0, 0, 0] as [number, number, number],
  );
  return mean;
}

/** Fetch a thumbnail and estimate its background color in Lab. Null on failure. */
export async function cornerBackgroundColor(url: string): Promise<[number, number, number] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(thumbnailUrl(url), { signal: controller.signal });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const { data, info } = await sharp(buf)
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return rgbToLab(cornerMeanRgb(data, info.width, info.height));
  } catch {
    return null; // network/CSP failures leave the rule unmeasured, never fatal
  } finally {
    clearTimeout(timer);
  }
}

/** Analyze a product's images with bounded concurrency. */
export async function analyzeImages(
  images: Array<{ url: string; width: number; height: number; alt: string | null }>,
  concurrency = 4,
  max = 6,
): Promise<BgImage[]> {
  const slice = images.slice(0, max);
  const rest = images.slice(max);
  const results: BgImage[] = slice.map((im) => ({ ...im, bgLab: null }));

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, slice.length) }, async () => {
    while (cursor < slice.length) {
      const i = cursor++;
      results[i].bgLab = await cornerBackgroundColor(slice[i].url);
    }
  });
  await Promise.all(workers);

  // images beyond the analysis cap keep null bgLab (unknown -> rule not applied)
  for (const im of rest) results.push({ ...im, bgLab: null });
  return results;
}
