/**
 * Shopify Admin GraphQL media publishing primitives (API 2026-10).
 *
 * Publishing only APPENDS a new image media to a product:
 *   stagedUploadsCreate -> POST file -> productCreateMedia
 * It never edits or deletes existing media, so original media, media order
 * and variant image links stay exactly as the merchant had them. Rollback
 * deletes only the media id this app created (`productDeleteMedia`).
 */
import { gql, type AdminLike } from "../import/graphql";

export const PRODUCT_PUBLISH_STATE_QUERY = `#graphql
  query ProductPublishState($id: ID!) {
    product(id: $id) {
      id
      updatedAt
      media(first: 100) {
        nodes {
          id
          mediaContentType
          ... on MediaImage {
            image { url altText }
            status
          }
        }
      }
      variants(first: 100) {
        nodes {
          id
          image { id url }
        }
      }
    }
  }
`;

export const STAGED_UPLOADS_CREATE = `#graphql
  mutation StagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters { name value }
      }
      userErrors { field message }
    }
  }
`;

export const PRODUCT_CREATE_MEDIA = `#graphql
  mutation ProductCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media {
        id
        ... on MediaImage {
          id
          status
          image { url altText }
        }
      }
      mediaUserErrors { field message code }
      product { id }
    }
  }
`;

export const PRODUCT_DELETE_MEDIA = `#graphql
  mutation ProductDeleteMedia($productId: ID!, $mediaIds: [ID!]!) {
    productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
      deletedMediaIds
      mediaUserErrors { field message code }
      product { id }
    }
  }
`;

export interface LiveMedia {
  id: string;
  mediaContentType: string;
  url: string | null;
  alt: string | null;
  status: string | null;
}

export interface LiveVariantLink {
  variantId: string;
  imageId: string | null;
  imageUrl: string | null;
}

export interface LiveProductState {
  id: string;
  updatedAt: string;
  media: LiveMedia[];
  variants: LiveVariantLink[];
}

export interface PublishSnapshot {
  productUpdatedAt: string;
  mediaOrder: string[];
  media: Array<{ id: string; url: string | null }>;
  variantMedia: Array<{ variantId: string; imageId: string | null }>;
}

interface RawProductState {
  product?: {
    id: string;
    updatedAt: string;
    media?: {
      nodes?: Array<{
        id: string;
        mediaContentType?: string;
        image?: { url?: string | null; altText?: string | null } | null;
        status?: string | null;
      } | null>;
    };
    variants?: {
      nodes?: Array<{ id: string; image?: { id?: string | null; url?: string | null } | null } | null>;
    };
  } | null;
}

export class ProductNotFoundError extends Error {
  readonly code = "product_not_found";
  constructor(productId: string) {
    super(`Product ${productId} was not found in Shopify (it may have been deleted).`);
  }
}

/** Fetch the live product state needed for freshness checks and snapshots. */
export async function fetchProductState(admin: AdminLike, productId: string): Promise<LiveProductState> {
  const data = (await gql(admin, PRODUCT_PUBLISH_STATE_QUERY, { id: productId })) as unknown as RawProductState;
  const product = data.product;
  if (!product) throw new ProductNotFoundError(productId);
  const media: LiveMedia[] = (product.media?.nodes ?? [])
    .filter((n): n is NonNullable<typeof n> => Boolean(n?.id))
    .map((n) => ({
      id: n.id,
      mediaContentType: n.mediaContentType ?? "IMAGE",
      url: n.image?.url ?? null,
      alt: n.image?.altText ?? null,
      status: n.status ?? null,
    }));
  const variants: LiveVariantLink[] = (product.variants?.nodes ?? [])
    .filter((n): n is NonNullable<typeof n> => Boolean(n?.id))
    .map((n) => ({
      variantId: n.id,
      imageId: n.image?.id ?? null,
      imageUrl: n.image?.url ?? null,
    }));
  return { id: product.id, updatedAt: product.updatedAt, media, variants };
}

export function snapshotProduct(state: LiveProductState): PublishSnapshot {
  return {
    productUpdatedAt: state.updatedAt,
    mediaOrder: state.media.map((m) => m.id),
    media: state.media.map((m) => ({ id: m.id, url: m.url })),
    variantMedia: state.variants.map((v) => ({ variantId: v.variantId, imageId: v.imageId })),
  };
}

/** True when the media this app did not create kept their order and variant links. */
export function preservedAfterAppend(
  before: PublishSnapshot,
  after: LiveProductState,
  appendedId: string,
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const afterIds = after.media.map((m) => m.id);
  if (!afterIds.includes(appendedId)) problems.push("the new image is missing from the product");
  // Existing media must still be present, in the same order, ahead of the new one.
  const withoutNew = afterIds.filter((id) => id !== appendedId);
  if (before.mediaOrder.length > withoutNew.length) {
    problems.push("original media was removed");
  } else {
    for (let i = 0; i < before.mediaOrder.length; i++) {
      if (withoutNew[i] !== before.mediaOrder[i]) {
        problems.push("original media order changed");
        break;
      }
    }
  }
  // Variant image links must be untouched.
  if (after.variants.length === before.variantMedia.length) {
    for (let i = 0; i < before.variantMedia.length; i++) {
      const was = before.variantMedia[i];
      const now = after.variants[i];
      if (was.variantId !== now.variantId || (was.imageId ?? null) !== (now.imageId ?? null)) {
        problems.push("variant image links changed");
        break;
      }
    }
  } else if (before.variantMedia.some((v) => !after.variants.some((now) => now.variantId === v.variantId && (now.imageId ?? null) === (v.imageId ?? null)))) {
    problems.push("variant image links changed");
  }
  // All previously existing media image URLs still resolve to the same media.
  for (const old of before.media) {
    const now = after.media.find((m) => m.id === old.id);
    if (!now) {
      problems.push("original media was removed");
      break;
    }
    if (old.url && now.url && old.url !== now.url) {
      problems.push("original media URL changed");
      break;
    }
  }
  return { ok: problems.length === 0, problems };
}

export interface StagedTarget {
  url: string;
  resourceUrl: string;
  parameters: Array<{ name: string; value: string }>;
}

interface StagedUploadsResponse {
  stagedUploadsCreate?: {
    stagedTargets?: StagedTarget[] | null;
    userErrors?: Array<{ field?: string[] | null; message: string }>;
  } | null;
}

interface CreateMediaResponse {
  productCreateMedia?: {
    media?: Array<{ id: string; status?: string | null; image?: { url?: string | null; altText?: string | null } | null } | null> | null;
    mediaUserErrors?: Array<{ field?: string[] | null; message: string; code?: string | null }> | null;
  } | null;
}

interface DeleteMediaResponse {
  productDeleteMedia?: {
    deletedMediaIds?: string[] | null;
    mediaUserErrors?: Array<{ field?: string[] | null; message: string; code?: string | null }> | null;
  } | null;
}

function errorsText(errors: Array<{ message: string }> | null | undefined): string {
  return (errors ?? []).map((e) => e.message).filter(Boolean).join("; ");
}

export class MediaPublishError extends Error {
  readonly code: string;
  constructor(message: string, code = "publish_failed") {
    super(message);
    this.code = code;
  }
}

export type StagedUploader = (target: StagedTarget, bytes: Buffer, filename: string) => Promise<void>;

/** Default uploader: multipart POST with Shopify's staged target parameters. */
export const defaultStagedUploader: StagedUploader = async (target, bytes, filename) => {
  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: "image/png" }), filename);
  const response = await fetch(target.url, { method: "POST", body: form });
  if (!response.ok) {
    throw new MediaPublishError(`Image upload failed (HTTP ${response.status}).`, "upload_failed");
  }
};

export interface PublishMediaArgs {
  admin: AdminLike;
  productId: string;
  bytes: Buffer;
  filename: string;
  alt?: string;
  uploader?: StagedUploader;
}

/**
 * Upload the generated image to Shopify and append it to the product.
 * Returns the new media id. Does not touch existing media.
 */
export async function appendImageMedia(args: PublishMediaArgs): Promise<{ mediaId: string; mediaUrl: string | null; mediaStatus: string | null }> {
  const { admin, productId, bytes, filename, alt } = args;
  const uploader = args.uploader ?? defaultStagedUploader;

  const staged = (await gql(admin, STAGED_UPLOADS_CREATE, {
    input: [
      {
        resource: "IMAGE",
        filename,
        mimeType: "image/png",
        fileSize: String(bytes.length),
        httpMethod: "POST",
      },
    ],
  })) as StagedUploadsResponse;
  const stagedPayload = staged.stagedUploadsCreate;
  const stagedErrors = errorsText(stagedPayload?.userErrors);
  const target = stagedPayload?.stagedTargets?.[0];
  if (stagedErrors || !target?.url || !target.resourceUrl) {
    throw new MediaPublishError(`Shopify rejected the image upload request: ${stagedErrors || "no upload target returned"}`);
  }

  await uploader(target, bytes, filename);

  const created = (await gql(admin, PRODUCT_CREATE_MEDIA, {
    productId,
    media: [
      {
        originalSource: target.resourceUrl,
        mediaContentType: "IMAGE",
        ...(alt ? { alt } : {}),
      },
    ],
  })) as CreateMediaResponse;
  const payload = created.productCreateMedia;
  const createErrors = errorsText(payload?.mediaUserErrors);
  const media = payload?.media?.find((m) => m?.id);
  if (createErrors || !media) {
    throw new MediaPublishError(`Shopify could not add the image to the product: ${createErrors || "no media returned"}`);
  }
  return { mediaId: media.id, mediaUrl: media.image?.url ?? null, mediaStatus: media.status ?? null };
}

/** Delete a single app-created media item. Idempotent if already absent. */
export async function deletePublishedMedia(args: {
  admin: AdminLike;
  productId: string;
  mediaId: string;
}): Promise<{ deleted: boolean; alreadyAbsent: boolean }> {
  const { admin, productId, mediaId } = args;
  const before = await fetchProductState(admin, productId);
  if (!before.media.some((m) => m.id === mediaId)) {
    return { deleted: false, alreadyAbsent: true };
  }
  const result = (await gql(admin, PRODUCT_DELETE_MEDIA, { productId, mediaIds: [mediaId] })) as DeleteMediaResponse;
  const payload = result.productDeleteMedia;
  const errors = errorsText(payload?.mediaUserErrors);
  if (errors) {
    throw new MediaPublishError(`Shopify could not remove the published image: ${errors}`, "rollback_failed");
  }
  const after = await fetchProductState(admin, productId);
  if (after.media.some((m) => m.id === mediaId)) {
    throw new MediaPublishError("Shopify reported success but the published image is still on the product.", "rollback_unverified");
  }
  return { deleted: true, alreadyAbsent: false };
}
