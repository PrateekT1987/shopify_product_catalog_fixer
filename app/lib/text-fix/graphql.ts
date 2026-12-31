/**
 * GraphQL Admin API documents for the text-fix flow (API 2026-10).
 *
 * Reads fetch exactly the text fields that can be fixed. Writes are limited
 * to `productSet` for scalar text fields and `productUpdateMedia` for image
 * alt text. Prices, inventory and URL handles are never read into a write
 * payload and never written.
 *
 * Note: like the media-publish slice, these documents are exercised against
 * the in-memory fake in tests/e2e; verify field-by-field against a live
 * 2026-10 dev store before production use.
 */
import { gql, type AdminLike } from "../import/graphql";
import type { TextField } from "./constants";

export type { AdminLike };

export const PRODUCT_TEXT_STATE_QUERY = `#graphql
  query ProductTextState($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      status
      updatedAt
      description
      productType
      vendor
      tags
      seo { title description }
      media(first: 50) {
        nodes {
          ... on MediaImage {
            id
            image { url altText }
          }
        }
      }
    }
  }
`;

// productSet replaces productUpdate (legacy REST-era mutation). Only text
// fields are ever placed in the input; handle is intentionally absent.
export const PRODUCT_SET_TEXT_MUTATION = `#graphql
  mutation ProductSetText($input: ProductSetInput!) {
    productSet(input: $input) {
      product { id title handle }
      userErrors { field message }
    }
  }
`;

export const PRODUCT_UPDATE_MEDIA_ALT_MUTATION = `#graphql
  mutation ProductUpdateMediaAlt($media: [ProductUpdateMediaInput!]!) {
    productUpdateMedia(media: $media) {
      media { id }
      mediaUserErrors { field message }
    }
  }
`;

export interface ProductMediaText {
  id: string;
  url: string | null;
  alt: string | null;
}

export interface ProductTextState {
  id: string;
  title: string;
  handle: string;
  status: string;
  updatedAt: string;
  description: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  media: ProductMediaText[];
}

interface RawTextState {
  product?: {
    id: string;
    title: string;
    handle: string;
    status: string;
    updatedAt: string;
    description?: string | null;
    productType?: string | null;
    vendor?: string | null;
    tags?: string[] | null;
    seo?: { title?: string | null; description?: string | null } | null;
    media?: {
      nodes?: Array<{ id: string; image?: { url?: string | null; altText?: string | null } | null } | null> | null;
    };
  } | null;
}

export class ProductTextNotFoundError extends Error {
  readonly code = "product_not_found";
  constructor(productId: string) {
    super(`Product ${productId} was not found in Shopify (it may have been deleted).`);
  }
}

/** Read the live text state of one product (title/description/SEO/type/vendor/tags + media alt). */
export async function fetchProductTextState(admin: AdminLike, productId: string): Promise<ProductTextState> {
  const data = (await gql(admin, PRODUCT_TEXT_STATE_QUERY, { id: productId })) as unknown as RawTextState;
  const product = data.product;
  if (!product) throw new ProductTextNotFoundError(productId);
  return {
    id: product.id,
    title: product.title ?? "",
    handle: product.handle ?? "",
    status: product.status ?? "ACTIVE",
    updatedAt: product.updatedAt,
    description: product.description ?? null,
    productType: product.productType ?? null,
    vendor: product.vendor ?? null,
    tags: product.tags ?? [],
    seoTitle: product.seo?.title ?? null,
    seoDescription: product.seo?.description ?? null,
    media: (product.media?.nodes ?? [])
      .filter((n): n is NonNullable<typeof n> => Boolean(n?.id))
      .map((n) => ({ id: n.id, url: n.image?.url ?? null, alt: n.image?.altText ?? null })),
  };
}

export function liveValueFor(state: ProductTextState, field: TextField, mediaIndex?: number): string | string[] | null {
  switch (field) {
    case "title": return state.title;
    case "description": return state.description;
    case "seoTitle": return state.seoTitle;
    case "seoDescription": return state.seoDescription;
    case "productType": return state.productType;
    case "vendor": return state.vendor;
    case "tags": return [...state.tags];
    case "altText": return typeof mediaIndex === "number" ? state.media[mediaIndex]?.alt ?? null : null;
  }
}

/** The input keys productSet may receive in this app — nothing else. */
export const ALLOWED_PRODUCT_SET_KEYS: ReadonlySet<string> = new Set([
  "id",
  "title",
  "descriptionHtml",
  "seo",
  "productType",
  "vendor",
  "tags",
]);

export function buildProductSetInput(
  productId: string,
  values: Partial<Record<TextField, string | string[]>>,
): Record<string, unknown> {
  const input: Record<string, unknown> = { id: productId };
  if (values.title !== undefined) input.title = values.title;
  if (values.description !== undefined) input.descriptionHtml = values.description;
  if (values.productType !== undefined) input.productType = values.productType;
  if (values.vendor !== undefined) input.vendor = values.vendor;
  if (values.tags !== undefined) input.tags = values.tags;
  if (values.seoTitle !== undefined || values.seoDescription !== undefined) {
    input.seo = {
      ...(values.seoTitle !== undefined ? { title: values.seoTitle } : {}),
      ...(values.seoDescription !== undefined ? { description: values.seoDescription } : {}),
    };
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_PRODUCT_SET_KEYS.has(key)) {
      throw new Error(`Internal error: attempted to write unsupported productSet key "${key}".`);
    }
  }
  return input;
}

interface ProductSetResponse {
  productSet?: {
    product?: { id: string } | null;
    userErrors?: Array<{ field?: string[] | null; message: string }> | null;
  } | null;
}

interface ProductUpdateMediaResponse {
  productUpdateMedia?: {
    media?: Array<{ id: string }> | null;
    mediaUserErrors?: Array<{ field?: string[] | null; message: string }> | null;
  } | null;
}

export class TextPublishError extends Error {
  readonly code: string;
  constructor(message: string, code = "text_publish_failed") {
    super(message);
    this.code = code;
  }
}

/** Write the approved scalar text fields (never handle/price/inventory). */
export async function applyProductText(
  admin: AdminLike,
  productId: string,
  values: Partial<Record<TextField, string | string[]>>,
): Promise<void> {
  if (Object.keys(values).length === 0) return;
  const input = buildProductSetInput(productId, values);
  const data = (await gql(admin, PRODUCT_SET_TEXT_MUTATION, { input })) as ProductSetResponse;
  const errors = (data.productSet?.userErrors ?? []).map((e) => e.message).filter(Boolean);
  if (errors.length > 0) {
    throw new TextPublishError(`Shopify rejected the text update: ${errors.join("; ")}`);
  }
}

/** Update the alt text of one media item (alt only; nothing else changes). */
export async function applyMediaAlt(admin: AdminLike, mediaId: string, alt: string): Promise<void> {
  const data = (await gql(admin, PRODUCT_UPDATE_MEDIA_ALT_MUTATION, {
    media: [{ id: mediaId, alt, mediaContentType: "IMAGE" }],
  })) as ProductUpdateMediaResponse;
  const errors = (data.productUpdateMedia?.mediaUserErrors ?? []).map((e) => e.message).filter(Boolean);
  if (errors.length > 0) {
    throw new TextPublishError(`Shopify rejected the alt-text update: ${errors.join("; ")}`);
  }
}
