/**
 * In-memory Shopify Admin GraphQL test double for media publish/rollback.
 * Used by unit tests and the local e2e review script — never by the app at runtime.
 */
import { PRODUCT_BY_ID, type AdminLike } from "../import/graphql";
import {
  PRODUCT_SET_TEXT_MUTATION,
  PRODUCT_TEXT_STATE_QUERY,
  PRODUCT_UPDATE_MEDIA_ALT_MUTATION,
} from "../text-fix/graphql";
import {
  PRODUCT_CREATE_MEDIA,
  PRODUCT_DELETE_MEDIA,
  PRODUCT_PUBLISH_STATE_QUERY,
  STAGED_UPLOADS_CREATE,
} from "./shopify-media";

export interface FakeMedia {
  id: string;
  mediaContentType: string;
  url: string | null;
  altText: string | null;
  status: string;
}

export interface FakeVariant {
  id: string;
  imageId: string | null;
  imageUrl: string | null;
}

export interface FakeProduct {
  id: string;
  title?: string;
  handle?: string;
  status?: string;
  updatedAt: string;
  description?: string | null;
  productType?: string | null;
  vendor?: string | null;
  tags?: string[];
  seo?: { title?: string | null; description?: string | null } | null;
  media: FakeMedia[];
  variants: FakeVariant[];
}

export class FakeShopifyAdmin implements AdminLike {
  products = new Map<string, FakeProduct>();
  calls: Array<{ query: string; variables?: Record<string, unknown> }> = [];
  uploaded: Array<{ targetUrl: string; resourceUrl: string; bytes: Buffer; filename: string }> = [];
  private seq = 0;
  failCreateWith: string | null = null;
  failDeleteWith: string | null = null;
  failTextSetWith: string | null = null;
  failAltWith: string | null = null;
  textSetCalls: Array<{ input: Record<string, unknown> }> = [];
  altUpdateCalls: Array<{ mediaId: string; alt: string }> = [];

  constructor(products: FakeProduct[] = []) {
    for (const p of products) this.products.set(p.id, structuredClone(p));
    const latest = products.reduce((max, p) => Math.max(max, Date.parse(p.updatedAt) || 0), 0);
    this.clock = latest || Date.parse("2026-12-31T00:00:00.000Z");
  }
  private clock: number;

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  addProduct(product: FakeProduct): FakeProduct {
    this.products.set(product.id, structuredClone(product));
    return this.products.get(product.id)!;
  }

  touchProduct(productId: string, edit?: (product: FakeProduct) => void): void {
    const product = this.products.get(productId);
    if (!product) throw new Error("fake product missing");
    edit?.(product);
    product.updatedAt = this.tick();
  }

  async graphql(query: string, options?: { variables?: Record<string, unknown> }): Promise<Response> {
    this.calls.push({ query, ...(options?.variables ? { variables: options.variables } : {}) });
    const variables = options?.variables ?? {};
    const json = (data: Record<string, unknown>) =>
      new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });

    if (query.includes("ProductPublishState") || query === PRODUCT_PUBLISH_STATE_QUERY) {
      const product = this.products.get(String(variables.id)) ?? null;
      return json({
        product: product
          ? {
              id: product.id,
              updatedAt: product.updatedAt,
              media: {
                nodes: product.media.map((m) => ({
                  id: m.id,
                  mediaContentType: m.mediaContentType,
                  image: m.url ? { url: m.url, altText: m.altText } : null,
                  status: m.status,
                })),
              },
              variants: {
                nodes: product.variants.map((v) => ({
                  id: v.id,
                  image: v.imageId ? { id: v.imageId, url: v.imageUrl } : null,
                })),
              },
            }
          : null,
      });
    }

    if (query === PRODUCT_BY_ID || query.includes("ProductById")) {
      const product = this.products.get(String(variables.id)) ?? null;
      return json({
        product: product
          ? {
              id: product.id,
              title: product.title ?? "Fake product",
              handle: product.handle ?? "fake-product",
              status: "ACTIVE",
              description: null,
              productType: null,
              vendor: null,
              tags: [],
              updatedAt: product.updatedAt,
              seo: { title: null, description: null },
              variants: {
                nodes: product.variants.map((v, i) => ({ id: v.id, title: `Variant ${i + 1}`, sku: `SKU-${i + 1}` })),
              },
              media: {
                nodes: product.media.map((m) => ({
                  id: m.id,
                  image: m.url ? { url: m.url, width: 100, height: 100, alt: m.altText } : null,
                })),
              },
            }
          : null,
      });
    }

    if (query === STAGED_UPLOADS_CREATE || query.includes("StagedUploadsCreate")) {
      const input = (variables.input as Array<Record<string, unknown>> | undefined)?.[0] ?? {};
      const resourceUrl = `https://staged.example/${this.seq++}-${String(input.filename ?? "file.png")}`;
      return json({
        stagedUploadsCreate: {
          stagedTargets: [
            {
              url: "https://upload.example/staged",
              resourceUrl,
              parameters: [
                { name: "key", value: `staged/${this.seq}` },
                { name: "policy", value: "test-policy" },
              ],
            },
          ],
          userErrors: [],
        },
      });
    }

    if (query === PRODUCT_CREATE_MEDIA || query.includes("ProductCreateMedia")) {
      const productId = String(variables.productId);
      const product = this.products.get(productId);
      if (!product) {
        return json({ productCreateMedia: { media: [], mediaUserErrors: [{ field: ["productId"], message: "Product does not exist", code: "NOT_FOUND" }], product: null } });
      }
      if (this.failCreateWith) {
        const msg = this.failCreateWith;
        this.failCreateWith = null;
        return json({ productCreateMedia: { media: [], mediaUserErrors: [{ message: msg, code: "INVALID" }], product: { id: productId } } });
      }
      const inputs = (variables.media as Array<Record<string, unknown>>) ?? [];
      const created: Array<{ id: string; status: string; image: { url: string; altText: string | null } }> = [];
      for (const input of inputs) {
        const id = `gid://shopify/MediaImage/${100 + this.seq++}`;
        const source = String(input.originalSource ?? "");
        const media: FakeMedia = {
          id,
          mediaContentType: String(input.mediaContentType ?? "IMAGE"),
          url: `https://cdn.shopify.example/generated/${encodeURIComponent(source.split("/").pop() ?? id)}`,
          altText: typeof input.alt === "string" ? input.alt : null,
          status: "READY",
        };
        product.media.push(media);
        created.push({ id, status: media.status, image: { url: media.url!, altText: media.altText } });
      }
      product.updatedAt = this.tick();
      return json({ productCreateMedia: { media: created, mediaUserErrors: [], product: { id: productId } } });
    }

    if (query === PRODUCT_DELETE_MEDIA || query.includes("ProductDeleteMedia")) {
      const productId = String(variables.productId);
      const product = this.products.get(productId);
      const mediaIds = (variables.mediaIds as string[]) ?? [];
      if (!product) {
        return json({ productDeleteMedia: { deletedMediaIds: [], mediaUserErrors: [{ message: "Product does not exist" }], product: null } });
      }
      if (this.failDeleteWith) {
        const msg = this.failDeleteWith;
        this.failDeleteWith = null;
        return json({ productDeleteMedia: { deletedMediaIds: [], mediaUserErrors: [{ message: msg }], product: { id: productId } } });
      }
      const before = product.media.length;
      product.media = product.media.filter((m) => !mediaIds.includes(m.id));
      const deleted = before - product.media.length;
      if (deleted > 0) product.updatedAt = this.tick();
      return json({
        productDeleteMedia: {
          deletedMediaIds: deleted > 0 ? mediaIds : [],
          mediaUserErrors: deleted > 0 ? [] : [{ message: "Media not found" }],
          product: { id: productId },
        },
      });
    }

    if (query === PRODUCT_TEXT_STATE_QUERY || query.includes("ProductTextState")) {
      const product = this.products.get(String(variables.id)) ?? null;
      return json({
        product: product
          ? {
              id: product.id,
              title: product.title ?? "",
              handle: product.handle ?? "fake-product",
              status: product.status ?? "ACTIVE",
              updatedAt: product.updatedAt,
              description: product.description ?? null,
              productType: product.productType ?? null,
              vendor: product.vendor ?? null,
              tags: product.tags ?? [],
              seo: {
                title: product.seo?.title ?? null,
                description: product.seo?.description ?? null,
              },
              media: {
                nodes: product.media.map((m) => ({
                  id: m.id,
                  image: m.url ? { url: m.url, altText: m.altText } : null,
                })),
              },
            }
          : null,
      });
    }

    if (query === PRODUCT_SET_TEXT_MUTATION || query.includes("ProductSetText")) {
      const input = (variables.input ?? {}) as Record<string, unknown>;
      this.textSetCalls.push({ input: structuredClone(input) });
      const product = this.products.get(String(input.id));
      if (!product) {
        return json({ productSet: { product: null, userErrors: [{ field: ["id"], message: "Product not found" }] } });
      }
      if (this.failTextSetWith) {
        const msg = this.failTextSetWith;
        this.failTextSetWith = null;
        return json({ productSet: { product: { id: product.id }, userErrors: [{ field: ["title"], message: msg }] } });
      }
      if (typeof input.title === "string") product.title = input.title;
      if (typeof input.descriptionHtml === "string") product.description = input.descriptionHtml;
      if (typeof input.productType === "string" || input.productType === null) product.productType = input.productType as string | null;
      if (typeof input.vendor === "string" || input.vendor === null) product.vendor = input.vendor as string | null;
      if (Array.isArray(input.tags)) product.tags = input.tags.map((t) => String(t));
      const seo = input.seo as { title?: string | null; description?: string | null } | undefined;
      if (seo && typeof seo === "object") {
        product.seo = {
          title: seo.title ?? product.seo?.title ?? null,
          description: seo.description ?? product.seo?.description ?? null,
        };
      }
      product.updatedAt = this.tick();
      return json({ productSet: { product: { id: product.id, title: product.title, handle: product.handle }, userErrors: [] } });
    }

    if (query === PRODUCT_UPDATE_MEDIA_ALT_MUTATION || query.includes("ProductUpdateMediaAlt")) {
      const media = (variables.media as Array<Record<string, unknown>>) ?? [];
      const first = media[0] ?? {};
      const mediaId = String(first.id ?? "");
      const alt = String(first.alt ?? "");
      this.altUpdateCalls.push({ mediaId, alt });
      const product = [...this.products.values()].find((p) => p.media.some((m) => m.id === mediaId));
      if (!product) {
        return json({ productUpdateMedia: { media: [], mediaUserErrors: [{ field: ["id"], message: "Media not found" }] } });
      }
      if (this.failAltWith) {
        const msg = this.failAltWith;
        this.failAltWith = null;
        return json({ productUpdateMedia: { media: [], mediaUserErrors: [{ field: ["alt"], message: msg }] } });
      }
      const target = product.media.find((m) => m.id === mediaId);
      if (target) {
        target.altText = alt;
        product.updatedAt = this.tick();
      }
      return json({
        productUpdateMedia: {
          media: target ? [{ id: target.id }] : [],
          mediaUserErrors: target ? [] : [{ field: ["id"], message: "Media not found" }],
        },
      });
    }

    return json({});
  }
}

/** Build a realistic product fixture with two original media and variant image links. */
export function fakeProduct(overrides: Partial<FakeProduct> = {}): FakeProduct {
  return {
    id: "gid://shopify/Product/1",
    updatedAt: "2026-12-30T10:00:00.000Z",
    media: [
      { id: "gid://shopify/MediaImage/10", mediaContentType: "IMAGE", url: "https://cdn.example/orig-front.jpg", altText: "Front", status: "READY" },
      { id: "gid://shopify/MediaImage/11", mediaContentType: "IMAGE", url: "https://cdn.example/orig-back.jpg", altText: "Back", status: "READY" },
    ],
    variants: [
      { id: "gid://shopify/ProductVariant/100", imageId: "gid://shopify/MediaImage/10", imageUrl: "https://cdn.example/orig-front.jpg" },
      { id: "gid://shopify/ProductVariant/101", imageId: "gid://shopify/MediaImage/11", imageUrl: "https://cdn.example/orig-back.jpg" },
    ],
    ...overrides,
  };
}
