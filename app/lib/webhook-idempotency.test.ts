import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimWebhookDelivery,
  deriveDeliveryId,
  processWebhookDelivery,
  type WebhookDeliveryRecord,
  type WebhookDeliveryStore,
} from "./webhook-idempotency";

class FakeDeliveryStore implements WebhookDeliveryStore {
  rows = new Map<string, WebhookDeliveryRecord>();
  creates = 0;

  async create(args: { data: { webhookId: string; topic: string; shop: string; status: string; attempts: number } }): Promise<unknown> {
    this.creates++;
    if (this.rows.has(args.data.webhookId)) {
      const err = Object.assign(new Error("unique"), { code: "P2002" });
      throw err;
    }
    this.rows.set(args.data.webhookId, {
      webhookId: args.data.webhookId,
      status: args.data.status,
      updatedAt: new Date(),
    });
    return {};
  }

  async findUnique(args: { where: { webhookId: string } }): Promise<WebhookDeliveryRecord | null> {
    return this.rows.get(args.where.webhookId) ?? null;
  }

  async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }> {
    let count = 0;
    for (const row of this.rows.values()) {
      const where = args.where;
      if (where.webhookId !== undefined && row.webhookId !== where.webhookId) continue;
      if (where.status !== undefined && row.status !== where.status) continue;
      if (where.updatedAt) {
        const lt = (where.updatedAt as { lt?: Date }).lt;
        if (lt && !(row.updatedAt.getTime() < lt.getTime())) continue;
      }
      if (typeof args.data.status === "string") row.status = args.data.status;
      row.updatedAt = new Date();
      count++;
    }
    return { count };
  }
}

const SHOP = "acme.myshopify.com";

describe("deriveDeliveryId", () => {
  it("uses the X-Shopify-Webhook-Id header when present", () => {
    expect(deriveDeliveryId("  delivery-1  ", "app/uninstalled", SHOP, { id: 1 })).toBe("delivery-1");
  });

  it("derives a stable fallback when the header is absent", () => {
    const a = deriveDeliveryId(null, "products/update", SHOP, { id: 1 });
    const b = deriveDeliveryId("", "products/update", SHOP, { id: 1 });
    const c = deriveDeliveryId(null, "products/update", SHOP, { id: 2 });
    expect(a).toMatch(/^derived:/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("webhook idempotency", () => {
  const originalLog = console.log;
  const originalError = console.error;
  const captured: string[] = [];

  beforeEach(() => {
    captured.length = 0;
    console.log = (line: string) => captured.push(line);
    console.error = (line: string) => captured.push(line);
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
  });

  it("processes the first delivery and skips a duplicate", async () => {
    const store = new FakeDeliveryStore();
    let runs = 0;
    const first = await processWebhookDelivery({
      store,
      deliveryId: "delivery-1",
      topic: "products/update",
      shop: SHOP,
      payload: { id: "gid://shopify/Product/1" },
      run: async () => {
        runs++;
        return "ok";
      },
    });
    expect(first).toMatchObject({ duplicate: false, deliveryId: "delivery-1", result: "ok" });
    expect(first.result).toBe("ok");

    const second = await processWebhookDelivery({
      store,
      deliveryId: "delivery-1",
      topic: "products/update",
      shop: SHOP,
      payload: { id: "gid://shopify/Product/1" },
      run: async () => {
        runs++;
      },
    });
    expect(second.duplicate).toBe(true);
    expect(runs).toBe(1);
    expect(store.rows.size).toBe(1);
    expect(captured.join("\n")).toContain("delivery-1");
    expect(captured.join("\n")).toContain("duplicate");
  });

  it("allows a failed delivery to be retried by Shopify", async () => {
    const store = new FakeDeliveryStore();
    await expect(
      processWebhookDelivery({
        store,
        deliveryId: "delivery-2",
        topic: "products/update",
        shop: SHOP,
        run: async () => {
          throw new Error("handler boom");
        },
      }),
    ).rejects.toThrow("handler boom");
    expect(store.rows.get("delivery-2")?.status).toBe("failed");

    const retried = await processWebhookDelivery({
      store,
      deliveryId: "delivery-2",
      topic: "products/update",
      shop: SHOP,
      run: async () => "recovered",
    });
    expect(retried.duplicate).toBe(false);
    expect(retried.result).toBe("recovered");
    expect(store.rows.get("delivery-2")?.status).toBe("processed");
  });

  it("does not reclaim an in-flight lock, but reclaims a stale one", async () => {
    const store = new FakeDeliveryStore();
    const now = new Date("2027-01-01T12:00:00Z");
    await claimWebhookDelivery(store, { deliveryId: "delivery-3", topic: "products/update", shop: SHOP, now });
    const fresh = await claimWebhookDelivery(store, { deliveryId: "delivery-3", topic: "products/update", shop: SHOP, now });
    expect(fresh).toBe(false);

    const row = store.rows.get("delivery-3")!;
    row.updatedAt = new Date(now.getTime() - 11 * 60 * 1000);
    const stale = await claimWebhookDelivery(store, {
      deliveryId: "delivery-3",
      topic: "products/update",
      shop: SHOP,
      now,
    });
    expect(stale).toBe(true);
  });

  it("never logs webhook payloads or customer data", async () => {
    const store = new FakeDeliveryStore();
    await processWebhookDelivery({
      store,
      deliveryId: "delivery-4",
      topic: "CUSTOMERS_DATA_REQUEST",
      shop: SHOP,
      payload: {
        customer: { email: "customer@example.com", phone: "555-0100", first_name: "Ada" },
        orders_requested: [123],
      },
      run: async () => undefined,
    });
    const logged = captured.join("\n");
    expect(logged).not.toContain("customer@example.com");
    expect(logged).not.toContain("555-0100");
    expect(logged).not.toContain("orders_requested");
    expect(logged).toContain("CUSTOMERS_DATA_REQUEST");
    expect(logged).toContain(SHOP);
    expect(logged).toContain("delivery-4");
  });

  it("logs only topic, shop and delivery ID when a compliance handler fails", async () => {
    const store = new FakeDeliveryStore();
    await expect(
      processWebhookDelivery({
        store,
        deliveryId: "delivery-5",
        topic: "SHOP_REDACT",
        shop: SHOP,
        payload: { shop_id: 123, email: "owner@example.com" },
        run: async () => {
          throw new Error("constraint failed for owner@example.com");
        },
      }),
    ).rejects.toThrow();

    const errorLine = captured.find((line) => line.includes("webhook processing failed"));
    expect(errorLine).toBeTruthy();
    const parsed = JSON.parse(errorLine!);
    expect(Object.keys(parsed).sort()).toEqual(["deliveryId", "level", "msg", "shop", "topic", "ts"]);
    expect(errorLine).not.toContain("owner@example.com");
  });
});
