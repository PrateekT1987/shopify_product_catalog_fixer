/**
 * Client-safe Shopify CDN thumbnail URL helper. Kept in its own module with no
 * server-only imports so route components can use it without pulling sharp /
 * Prisma into the client bundle.
 */

/** Append Shopify CDN resize params for a small thumbnail. */
export function thumbnailUrl(url: string, width = 64): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}width=${width}`;
}
