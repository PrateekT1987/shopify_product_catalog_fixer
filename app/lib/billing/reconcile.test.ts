import { describe, expect, it } from "vitest";
import type { AdminLike } from "../import/graphql";
import {
  BILLING_RECONCILE_CRON,
  BILLING_RECONCILE_QUEUE,
  parseActiveSubscriptions,
  reconcileAllSubscriptions,
  reconcileShopWithAdmin,
  registerBillingReconcileSchedule,
} from "./reconcile";

const SHOP_A = "a.myshopify.com";
const SHOP_B = "b.myshopify.com";

interface Row {
  shop: string;
  plan: string;
  status: string;
  subscriptionId: string | null;
}

class FakeBillingDb {
  sessions: Array<{ shop: string }>;
  subs = new Map<string, Row>();
  constructor(shops: string[]) {
    this.sessions = shops.map((shop) => ({ shop }));
  }
  session = {
    findMany: async () => this.sessions,
  };
  appSubscription = {
    findMany: async () => [...this.subs.values()].map((r) => ({ shop: r.shop })),
    findUnique: async ({ where }: { where: { shop: string } }) => {
      const row = this.subs.get(where.shop);
      return row ? { ...row } : null;
    },
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { shop: string };
      create: Row;
      update: Partial<Row>;
    }) => {
      const current = this.subs.get(where.shop);
      this.subs.set(where.shop, current ? { ...current, ...update } : { ...create });
      return this.subs.get(where.shop)!;
    },
  };
}

function adminReturning(subscriptions: Array<{ id: string; name: string; status: string }>): AdminLike {
  return {
    graphql: async () =>
      new Response(
        JSON.stringify({ data: { currentAppInstallation: { activeSubscriptions: subscriptions } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  };
}

describe("billing reconciliation", () => {
  it("parses activeSubscriptions and ignores malformed entries", () => {
    expect(
      parseActiveSubscriptions({
        currentAppInstallation: {
          activeSubscriptions: [
            { id: "gid://shopify/AppSubscription/1", name: "growth", status: "ACTIVE" },
            { id: 2, name: "pro", status: "ACTIVE" },
            null,
          ],
        },
      }),
    ).toEqual([{ id: "gid://shopify/AppSubscription/1", name: "growth", status: "ACTIVE" }]);
    expect(parseActiveSubscriptions({})).toEqual([]);
  });

  it("applies an active remote subscription locally", async () => {
    const db = new FakeBillingDb([SHOP_A]);
    const row = await reconcileShopWithAdmin(
      SHOP_A,
      adminReturning([{ id: "gid://shopify/AppSubscription/1", name: "growth", status: "ACTIVE" }]),
      db as never,
    );
    expect(row).toMatchObject({ shop: SHOP_A, plan: "growth", status: "active", subscriptionId: "gid://shopify/AppSubscription/1" });
    expect(db.subs.get(SHOP_A)?.plan).toBe("growth");
  });

  it("reverts a local active plan to free when Shopify reports none active", async () => {
    const db = new FakeBillingDb([SHOP_A]);
    db.subs.set(SHOP_A, { shop: SHOP_A, plan: "pro", status: "active", subscriptionId: "gid://shopify/AppSubscription/9" });
    const row = await reconcileShopWithAdmin(SHOP_A, adminReturning([]), db as never);
    expect(row).toMatchObject({ shop: SHOP_A, plan: "free", status: "cancelled" });
  });

  it("reconciles every shop independently and counts failures", async () => {
    const db = new FakeBillingDb([SHOP_A, SHOP_B]);
    db.subs.set(SHOP_A, { shop: SHOP_A, plan: "starter", status: "active", subscriptionId: "gid://shopify/AppSubscription/1" });
    const result = await reconcileAllSubscriptions({
      db: db as never,
      adminForShop: async (shop) => {
        if (shop === SHOP_B) throw new Error("session expired");
        return adminReturning([{ id: "gid://shopify/AppSubscription/2", name: "pro", status: "ACTIVE" }]);
      },
    });
    expect(result).toEqual({ shops: 2, updated: 1, failed: 1 });
    expect(db.subs.get(SHOP_A)).toMatchObject({ plan: "pro", status: "active" });
  });

  it("registers the queue and daily schedule", async () => {
    const calls: string[] = [];
    await registerBillingReconcileSchedule({
      createQueue: async (name) => {
        calls.push(`queue:${name}`);
      },
      schedule: async (name, cron, _data, options) => {
        calls.push(`schedule:${name}:${cron}:${options?.tz}:${options?.missed}`);
      },
    });
    expect(calls).toEqual([
      `queue:${BILLING_RECONCILE_QUEUE}`,
      `schedule:${BILLING_RECONCILE_QUEUE}:${BILLING_RECONCILE_CRON}:UTC:once`,
    ]);
  });
});
