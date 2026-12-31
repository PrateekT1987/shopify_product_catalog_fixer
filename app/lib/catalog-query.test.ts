import { describe, expect, it } from "vitest";
import {
  buildOrderBy,
  buildWhere,
  clampPage,
  parseListParams,
  withParam,
} from "./catalog-query";

describe("parseListParams", () => {
  it("defaults to worst-first score sorting, page 1", () => {
    const p = parseListParams(new URLSearchParams());
    expect(p.sort).toBe("score");
    expect(p.direction).toBe("asc"); // worst (lowest) scores first
    expect(p.page).toBe(1);
    expect(p.pageSize).toBe(25);
  });

  it("rejects unknown enum values", () => {
    const p = parseListParams(new URLSearchParams("status=WEIRD&dimension=zzz&band=zzz&sort=zzz"));
    expect(p.status).toBe("");
    expect(p.dimension).toBe("");
    expect(p.band).toBe("");
    expect(p.sort).toBe("score");
  });

  it("accepts valid values", () => {
    const p = parseListParams(new URLSearchParams("status=DRAFT&dimension=alt_text&band=low&sort=title&direction=desc&page=3"));
    expect(p.status).toBe("DRAFT");
    expect(p.dimension).toBe("alt_text");
    expect(p.band).toBe("low");
    expect(p.sort).toBe("title");
    expect(p.direction).toBe("desc");
    expect(p.page).toBe(3);
  });

  it("rejects non-numeric and non-positive pages", () => {
    expect(parseListParams(new URLSearchParams("page=abc")).page).toBe(1);
    expect(parseListParams(new URLSearchParams("page=-4")).page).toBe(1);
  });

  it("truncates very long searches", () => {
    const p = parseListParams(new URLSearchParams("q=" + "a".repeat(300)));
    expect(p.q.length).toBe(100);
  });
});

describe("buildWhere", () => {
  it("always scopes by shop", () => {
    expect(buildWhere("acme.myshopify.com", parseListParams(new URLSearchParams())))
      .toEqual({ shop: "acme.myshopify.com" });
  });

  it("combines status, dimension, band and search", () => {
    const where = buildWhere("acme.myshopify.com", parseListParams(
      new URLSearchParams("status=ACTIVE&dimension=seo&band=low&q=mug"),
    ));
    expect(where.shop).toBe("acme.myshopify.com");
    expect(where.status).toBe("ACTIVE");
    expect(where.dimensions).toEqual({ has: "seo" });
    expect(where.score).toEqual({ lte: 49 });
    expect(where.OR).toHaveLength(3);
  });

  it("maps score bands to the right ranges", () => {
    const mid = buildWhere("s", parseListParams(new URLSearchParams("band=mid")));
    expect(mid.score).toEqual({ gte: 50, lte: 69 });
    const high = buildWhere("s", parseListParams(new URLSearchParams("band=high")));
    expect(high.score).toEqual({ gte: 70 });
  });
});

describe("buildOrderBy", () => {
  it("sorts worst scores first by default", () => {
    expect(buildOrderBy(parseListParams(new URLSearchParams()))).toEqual({ score: "asc" });
  });
  it("supports best-first, title and updated", () => {
    expect(buildOrderBy(parseListParams(new URLSearchParams("direction=desc")))).toEqual({ score: "desc" });
    expect(buildOrderBy(parseListParams(new URLSearchParams("sort=title")))).toEqual({ title: "asc" });
    expect(buildOrderBy(parseListParams(new URLSearchParams("sort=updated&direction=desc")))).toEqual({ updatedAt: "desc" });
  });
});

describe("clampPage", () => {
  it("clamps to the last real page", () => {
    const p = parseListParams(new URLSearchParams("page=9"));
    expect(clampPage(p, 60)).toBe(3); // 60 items / 25 per page
  });
  it("never returns below 1", () => {
    const p = parseListParams(new URLSearchParams());
    expect(clampPage(p, 0)).toBe(1);
  });
});

describe("withParam", () => {
  it("sets and clears values", () => {
    const base = new URLSearchParams("status=ACTIVE&page=2");
    const changed = withParam(base, "band", "low");
    expect(changed.toString()).toContain("band=low");
    expect(changed.toString()).toContain("status=ACTIVE");
    const cleared = withParam(changed, "band", "");
    expect(cleared.toString()).not.toContain("band=");
  });
});
