/**
 * Product list query building: search, filters, sort, pagination.
 * Pure functions so the loader stays thin and the logic is testable.
 */

export interface ListParams {
  q: string;
  status: string; // "" | ACTIVE | DRAFT | ARCHIVED
  dimension: string; // "" or a scoring dimension id
  band: string; // "" | low (<50) | mid (50-69) | high (>=70)
  sort: "score" | "title" | "updated";
  direction: "asc" | "desc";
  page: number;
  pageSize: number;
}

export const PAGE_SIZE = 25;
const STATUSES = new Set(["ACTIVE", "DRAFT", "ARCHIVED"]);
const DIMENSIONS = new Set([
  "images", "resolution", "background", "alt_text", "title",
  "description", "seo", "type", "vendor", "tags", "sku",
]);
const BANDS = new Set(["low", "mid", "high"]);

export function parseListParams(searchParams: URLSearchParams): ListParams {
  const q = (searchParams.get("q") ?? "").trim().slice(0, 100);
  const status = searchParams.get("status") ?? "";
  const dimension = searchParams.get("dimension") ?? "";
  const band = searchParams.get("band") ?? "";
  const sort = searchParams.get("sort") === "title" || searchParams.get("sort") === "updated"
    ? (searchParams.get("sort") as "title" | "updated")
    : "score";
  const direction = searchParams.get("direction") === "desc" ? "desc" : "asc";
  const pageRaw = Number.parseInt(searchParams.get("page") ?? "1", 10);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  return {
    q,
    status: STATUSES.has(status) ? status : "",
    dimension: DIMENSIONS.has(dimension) ? dimension : "",
    band: BANDS.has(band) ? band : "",
    sort,
    direction,
    page,
    pageSize: PAGE_SIZE,
  };
}

/** Prisma where for the product list. `shop` is always applied. */
export function buildWhere(
  shop: string,
  params: ListParams,
): Record<string, unknown> {
  const where: Record<string, unknown> = { shop };

  if (params.status) where.status = params.status;

  if (params.dimension) where.dimensions = { has: params.dimension };

  if (params.band === "low") where.score = { lte: 49 };
  else if (params.band === "mid") where.score = { gte: 50, lte: 69 };
  else if (params.band === "high") where.score = { gte: 70 };

  if (params.q) {
    where.OR = [
      { title: { contains: params.q, mode: "insensitive" } },
      { handle: { contains: params.q, mode: "insensitive" } },
      { vendor: { contains: params.q, mode: "insensitive" } },
    ];
  }

  return where;
}

/** Prisma orderBy for the given sort/direction. Worst score first by default. */
export function buildOrderBy(params: ListParams): Record<string, "asc" | "desc"> {
  const direction = params.direction;
  if (params.sort === "title") return { title: direction };
  if (params.sort === "updated") return { updatedAt: direction };
  // score: "worst first" means ascending scores
  return { score: direction === "asc" ? "asc" : "desc" };
}

/** Keeps page in range for the actual total (min 1). */
export function clampPage(params: ListParams, total: number): number {
  const lastPage = Math.max(1, Math.ceil(total / params.pageSize));
  return Math.min(params.page, lastPage);
}

/** Build a URLSearchParams copy with one value replaced. */
export function withParam(
  current: URLSearchParams | ListParams,
  key: string,
  value: string,
): URLSearchParams {
  const source = current instanceof URLSearchParams
    ? new URLSearchParams(current)
    : new URLSearchParams();
  if (value === "" || value === "1") source.delete(key);
  else source.set(key, value);
  return source;
}
