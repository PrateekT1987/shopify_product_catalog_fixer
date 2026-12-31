import { describe, expect, it } from "vitest";
import {
  appendImageMedia,
  deletePublishedMedia,
  fetchProductState,
  preservedAfterAppend,
  snapshotProduct,
  type StagedUploader,
} from "./shopify-media";
import { FakeShopifyAdmin, fakeProduct } from "./fake-shopify";

const BYTES = Buffer.from("fake-png-bytes");

function uploaderFor(admin: FakeShopifyAdmin): StagedUploader {
  return async (target, bytes, filename) => {
    admin.uploaded.push({ targetUrl: target.url, resourceUrl: target.resourceUrl, bytes: Buffer.from(bytes), filename });
  };
}

describe("Appending generated media through GraphQL", () => {
  it("uploads via stagedUploadsCreate then appends with productCreateMedia, preserving originals/order/variants", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    const before = await fetchProductState(admin, "gid://shopify/Product/1");
    const snapshot = snapshotProduct(before);

    const result = await appendImageMedia({
      admin,
      productId: "gid://shopify/Product/1",
      bytes: BYTES,
      filename: "generated.png",
      alt: "Generated product photo",
      uploader: uploaderFor(admin),
    });

    // Staged upload request carries resource/mime/size (no existing media).
    const stagedCall = admin.calls.find((c) => c.query.includes("StagedUploadsCreate"))!;
    expect(stagedCall).toBeTruthy();
    const input = (stagedCall.variables?.input as Array<Record<string, unknown>>)[0];
    expect(input).toMatchObject({ resource: "IMAGE", mimeType: "image/png", httpMethod: "POST" });
    expect(input.filename).toBe("generated.png");
    expect(admin.uploaded).toHaveLength(1);
    expect(admin.uploaded[0].bytes.equals(BYTES)).toBe(true);
    expect(admin.uploaded[0].filename).toBe("generated.png");

    // productCreateMedia only references the staged resourceUrl and appends one image.
    const createCall = admin.calls.find((c) => c.query.includes("ProductCreateMedia"))!;
    expect(createCall).toBeTruthy();
    const media = createCall.variables?.media as Array<Record<string, unknown>>;
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({
      originalSource: admin.uploaded[0].resourceUrl,
      mediaContentType: "IMAGE",
      alt: "Generated product photo",
    });
    expect(createCall.variables?.productId).toBe("gid://shopify/Product/1");
    expect(createCall.query).not.toContain("productDeleteMedia");
    expect(createCall.query).not.toContain("productSet");
    expect(JSON.stringify(createCall.variables)).not.toContain("orig-front.jpg");

    // Live product: original media still first in order, variant links untouched, new image at end.
    const after = await fetchProductState(admin, "gid://shopify/Product/1");
    expect(after.media.map((m) => m.id)).toEqual([
      "gid://shopify/MediaImage/10",
      "gid://shopify/MediaImage/11",
      result.mediaId,
    ]);
    expect(after.media[0].url).toBe("https://cdn.example/orig-front.jpg");
    expect(after.media[1].url).toBe("https://cdn.example/orig-back.jpg");
    expect(after.variants).toEqual(before.variants);
    const check = preservedAfterAppend(snapshot, after, result.mediaId);
    expect(check.ok).toBe(true);
    expect(check.problems).toEqual([]);
    expect(result.mediaUrl).toContain("https://cdn.shopify.example/generated/");
  });

  it("reports when original order or variant links changed after append", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    const before = await fetchProductState(admin, "gid://shopify/Product/1");
    const snapshot = snapshotProduct(before);
    const reordered = {
      ...before,
      media: [before.media[1], before.media[0], { id: "gid://shopify/MediaImage/999", mediaContentType: "IMAGE", url: "x", alt: null, status: "READY" }],
    };
    expect(preservedAfterAppend(snapshot, reordered, "gid://shopify/MediaImage/999").ok).toBe(false);

    const relinked = {
      ...before,
      media: [...before.media, { id: "gid://shopify/MediaImage/999", mediaContentType: "IMAGE", url: "x", alt: null, status: "READY" }],
      variants: [{ ...before.variants[0], imageId: "gid://shopify/MediaImage/999" }, before.variants[1]],
    };
    const check = preservedAfterAppend(snapshot, relinked, "gid://shopify/MediaImage/999");
    expect(check.ok).toBe(false);
    expect(check.problems).toContain("variant image links changed");
  });

  it("surfaces Shopify media errors instead of pretending publish succeeded", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    admin.failCreateWith = "Invalid staged upload";
    await expect(
      appendImageMedia({
        admin,
        productId: "gid://shopify/Product/1",
        bytes: BYTES,
        filename: "generated.png",
        uploader: uploaderFor(admin),
      }),
    ).rejects.toThrow(/Invalid staged upload/);
    // Original product untouched after failure.
    const after = await fetchProductState(admin, "gid://shopify/Product/1");
    expect(after.media).toHaveLength(2);
  });
});

describe("Rollback via productDeleteMedia", () => {
  it("deletes only the app-created media id and restores original order/variant links", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    const before = await fetchProductState(admin, "gid://shopify/Product/1");
    const created = await appendImageMedia({
      admin,
      productId: "gid://shopify/Product/1",
      bytes: BYTES,
      filename: "generated.png",
      uploader: uploaderFor(admin),
    });
    expect(admin.products.get("gid://shopify/Product/1")!.media).toHaveLength(3);

    const rollback = await deletePublishedMedia({ admin, productId: "gid://shopify/Product/1", mediaId: created.mediaId });
    expect(rollback).toEqual({ deleted: true, alreadyAbsent: false });

    const deleteCall = admin.calls.find((c) => c.query.includes("ProductDeleteMedia"))!;
    expect(deleteCall.variables).toEqual({
      productId: "gid://shopify/Product/1",
      mediaIds: [created.mediaId],
    });
    // Never deletes original media ids.
    expect(deleteCall.variables?.mediaIds).not.toContain("gid://shopify/MediaImage/10");
    expect(deleteCall.variables?.mediaIds).not.toContain("gid://shopify/MediaImage/11");

    const after = await fetchProductState(admin, "gid://shopify/Product/1");
    expect(after.media.map((m) => m.id)).toEqual(["gid://shopify/MediaImage/10", "gid://shopify/MediaImage/11"]);
    expect(after.media.map((m) => m.url)).toEqual(before.media.map((m) => m.url));
    expect(after.variants).toEqual(before.variants);
  });

  it("is idempotent if the media is already gone", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    const result = await deletePublishedMedia({ admin, productId: "gid://shopify/Product/1", mediaId: "gid://shopify/MediaImage/does-not-exist" });
    expect(result).toEqual({ deleted: false, alreadyAbsent: true });
    expect(admin.calls.some((c) => c.query.includes("ProductDeleteMedia"))).toBe(false);
  });

  it("reports rollback failure without touching original media", async () => {
    const admin = new FakeShopifyAdmin([fakeProduct()]);
    const created = await appendImageMedia({
      admin,
      productId: "gid://shopify/Product/1",
      bytes: BYTES,
      filename: "generated.png",
      uploader: uploaderFor(admin),
    });
    admin.failDeleteWith = "Media is locked";
    await expect(deletePublishedMedia({ admin, productId: "gid://shopify/Product/1", mediaId: created.mediaId })).rejects.toThrow(/Media is locked/);
    const after = await fetchProductState(admin, "gid://shopify/Product/1");
    expect(after.media).toHaveLength(3);
    expect(after.variants[0].imageId).toBe("gid://shopify/MediaImage/10");
  });
});
