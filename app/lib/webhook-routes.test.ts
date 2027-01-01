import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROUTES_DIR = resolve(process.cwd(), "app/routes");
const webhookRoutes = readdirSync(ROUTES_DIR).filter((f) => /^webhooks\..*\.tsx$/.test(f));

describe("webhook route guards", () => {
  it("covers every expected webhook route", () => {
    expect(webhookRoutes.length).toBe(9);
  });

  it("every webhook route verifies HMAC, deduplicates by delivery ID and never logs payloads", () => {
    for (const file of webhookRoutes) {
      const src = readFileSync(resolve(ROUTES_DIR, file), "utf8");
      expect(src, file).toContain("authenticate.webhook(request)");
      expect(src, file).toContain("handleWebhookDelivery(");
      expect(src, file).toContain('X-Shopify-Webhook-Id');
      expect(src, file).not.toMatch(/logger\.(info|warn|error|debug)\([^)]*payload/);
    }
  });

  it("compliance handlers log only through the wrapper (no customer fields)", () => {
    for (const file of [
      "webhooks.customers.data_request.tsx",
      "webhooks.customers.redact.tsx",
      "webhooks.shop.redact.tsx",
    ]) {
      const src = readFileSync(resolve(ROUTES_DIR, file), "utf8");
      expect(src, file).not.toContain("customerId");
      expect(src, file).not.toContain("customerDataStored");
      expect(src, file).not.toContain('from "../lib/logger"');
    }
  });
});
