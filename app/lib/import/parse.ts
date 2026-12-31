/**
 * Bulk-operation JSONL parsing. Pure functions, no I/O.
 *
 * Format (verified against Shopify docs): one node per line; nested
 * connections are flattened into child lines carrying __parentId. Children
 * always follow their parents, but the parser buffers orphans defensively.
 */

export interface RawImage {
  url: string;
  width: number;
  height: number;
  alt: string | null;
}

export interface RawVariant {
  id: string;
  title: string | null;
  sku: string | null;
}

export interface RawProduct {
  id: string;
  title: string;
  handle: string;
  status: string;
  description: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  /** Shopify product.updatedAt at import (ISO string), used for stale checks. */
  updatedAt?: string | null;
  images: RawImage[];
  variants: RawVariant[];
}

interface AnyLine {
  __parentId?: string;
  id?: string;
  title?: string;
  handle?: string;
  status?: string;
  description?: string;
  productType?: string;
  vendor?: string;
  tags?: string[];
  updatedAt?: string | null;
  seo?: { title?: string | null; description?: string | null } | null;
  image?: { url?: string; width?: number; height?: number; alt?: string | null } | null;
  url?: string;
  width?: number;
  height?: number;
  alt?: string | null;
  sku?: string | null;
}

function toProduct(line: AnyLine): RawProduct {
  return {
    id: line.id!,
    title: line.title ?? "",
    handle: line.handle ?? "",
    status: line.status ?? "ACTIVE",
    description: line.description ?? null,
    productType: line.productType ?? null,
    vendor: line.vendor ?? null,
    tags: Array.isArray(line.tags) ? line.tags : [],
    seoTitle: line.seo?.title ?? null,
    seoDescription: line.seo?.description ?? null,
    updatedAt: line.updatedAt ?? null,
    images: [],
    variants: [],
  };
}

function asImage(src: { url?: string; width?: number; height?: number; alt?: string | null }): RawImage | null {
  if (!src.url) return null;
  return { url: src.url, width: src.width ?? 0, height: src.height ?? 0, alt: src.alt ?? null };
}

/**
 * Parse JSONL lines into products with variants and media attached.
 * Unknown line types are skipped (counted, not fatal).
 */
export function parseBulkJsonl(lines: Iterable<string>): { products: RawProduct[]; skipped: number } {
  const products = new Map<string, RawProduct>();
  const media = new Map<string, string>(); // media node id -> product id
  const orphans: AnyLine[] = [];
  let skipped = 0;

  const attach = (line: AnyLine) => {
    const parentId = line.__parentId;
    if (!parentId) return false;

    const isImageData = Boolean(line.image || line.url);
    const isVariant = !isImageData && (("sku" in line) || ("title" in line));
    const isMediaNode = !isImageData && !isVariant && Boolean(line.id);

    const product = products.get(parentId);
    if (product) {
      if (isImageData) {
        const img = asImage(line.image ?? line);
        if (img) {
          if (line.id) media.set(line.id, parentId);
          product.images.push(img);
        }
      } else if (isVariant) {
        product.variants.push({ id: line.id!, title: line.title ?? null, sku: line.sku ?? null });
      } else if (isMediaNode) {
        media.set(line.id!, parentId); // placeholder: image arrives on a later line
      }
      return isImageData || isVariant || isMediaNode;
    }

    // image-level child of a MediaImage node (defensive: some responses flatten
    // the inline image object into its own line with __parentId = media id)
    const productIdForMedia = media.get(parentId);
    if (productIdForMedia && isImageData) {
      const img = asImage(line);
      const target = products.get(productIdForMedia);
      if (img && target) {
        target.images.push(img);
        return true;
      }
    }
    return false;
  };

  for (const raw of lines) {
    const text = raw.trim();
    if (!text) continue;
    let line: AnyLine;
    try {
      line = JSON.parse(text) as AnyLine;
    } catch {
      skipped++;
      continue;
    }

    if (!line.__parentId) {
      if (line.id && typeof line.title === "string" && typeof line.handle === "string") {
        products.set(line.id, toProduct(line));
      } else if (line.id) {
        // product line arriving before its parent (shouldn't happen; defensive)
        orphans.push(line);
      } else {
        skipped++;
      }
      continue;
    }

    if (!attach(line)) orphans.push(line);
  }

  // second pass for orphans
  for (const line of orphans) {
    if (!attach(line)) skipped++;
  }

  return { products: [...products.values()], skipped };
}
