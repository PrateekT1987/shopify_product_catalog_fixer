import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const toml = readFileSync(resolve(process.cwd(), "shopify.app.toml"), "utf8");

describe("shopify.app.toml network declarations", () => {
  it("declares [network_access] with every outbound HTTPS origin the app uses", () => {
    const block = toml.match(/\[network_access\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? "";
    expect(block).toBeTruthy();
    expect(block).toMatch(/allowed_sources\s*=\s*\[/);
    for (const origin of [
      "https://api.anthropic.com",
      "https://api.openai.com",
      "https://cdn.shopify.com",
      "https://*.myshopify.com",
      "https://*.shopify.com",
      "https://shopify-staged-uploads.s3.amazonaws.com",
      "https://*.s3.amazonaws.com",
      "https://storage.googleapis.com",
      "https://cdn.jsdelivr.net",
    ]) {
      expect(block).toContain(`"${origin}"`);
    }
    // Every entry is an HTTPS origin (no plain HTTP / wildcard scheme).
    const allowed = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(allowed.length).toBeGreaterThanOrEqual(9);
    for (const source of allowed) expect(source.startsWith("https://")).toBe(true);
  });

  it("explicitly declares allowed_navigation_hosts as an empty list", () => {
    const block = toml.match(/\[network_access\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? "";
    expect(block).toMatch(/allowed_navigation_hosts\s*=\s*\[\s*\]/);
  });
});
