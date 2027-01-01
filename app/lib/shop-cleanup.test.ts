import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SHOP_CLEANUP_TABLES, purgeShopData } from "./shop-cleanup";

const SHOP = "acme.myshopify.com";

describe("SHOP_CLEANUP_TABLES", () => {
  it("covers every model in the Prisma schema that has a shop column", () => {
    const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
    const models = schema.split(/^model\s+/m).slice(1);
    const shopModels: string[] = [];
    for (const block of models) {
      const name = block.split(/\s+/)[0];
      const body = block.split(/^}/m)[0] ?? "";
      if (/^\s*shop\s+String/m.test(body)) {
        shopModels.push(name.charAt(0).toLowerCase() + name.slice(1));
      }
    }
    expect(shopModels.length).toBeGreaterThanOrEqual(22);
    expect([...SHOP_CLEANUP_TABLES].sort()).toEqual(shopModels.sort());
  });
});

describe("purgeShopData", () => {
  it("deletes every shop-scoped table in one shop-scoped transaction", async () => {
    const calls: Array<{ table: string; where: unknown }> = [];
    let inTransaction = false;
    const client: Record<string, unknown> = {};
    for (const table of SHOP_CLEANUP_TABLES) {
      client[table] = {
        deleteMany: async (args: { where: { shop: string } }) => {
          expect(inTransaction).toBe(true);
          calls.push({ table, where: args.where });
          return { count: table === "product" ? 3 : 1 };
        },
      };
    }
    client.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await fn(client);
      } finally {
        inTransaction = false;
      }
    };
    const result = await purgeShopData(SHOP, client as never);
    expect(calls).toHaveLength(SHOP_CLEANUP_TABLES.length);
    for (const call of calls) {
      expect(call.where).toEqual({ shop: SHOP });
    }
    expect(result.shop).toBe(SHOP);
    expect(result.counts.product).toBe(3);
    expect(result.total).toBe(SHOP_CLEANUP_TABLES.length + 2);
  });
});
