import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, redirect, useActionData, useFetcher, useLoaderData, useLocation, useNavigate, useSubmit } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { DIMENSIONS, scoreTone, type Issue } from "../lib/scoring";
import { ensureImport, startBulkImport, type ImportState } from "../lib/import/bulk";
import { thumbnailUrl, type BgImage } from "../lib/import/images";
import {
  buildOrderBy,
  buildWhere,
  clampPage,
  parseListParams,
  withParam,
  type ListParams,
} from "../lib/catalog-query";
import { createTextFixBatch, type TextActionResult } from "../lib/text-fix/service";
import { enqueueTextJob, getTextBoss } from "../lib/text-fix/queue";

/** New shops are guided through onboarding before reaching the product list. */
async function ensureNotOnboarded(shop: string): Promise<void> {
  const existing = await db.shopOnboarding.findUnique({ where: { shop } });
  if (!existing?.completed) {
    throw redirect("/app/onboard");
  }
}

interface ProductRow {
  id: string;
  title: string;
  handle: string;
  status: string;
  score: number;
  issues: Issue[];
  imageUrl: string | null;
  updatedAt: string;
}

type LoaderData = {
  importState: ImportState;
  params: ListParams;
  total: number;
  page: number;
  hasPrev: boolean;
  hasNext: boolean;
  rows: ProductRow[];
};

const POLL_ACTIVE = new Set(["running", "processing", "enriching"]);
const POLL_INTERVAL_MS = 3_000;

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  await ensureNotOnboarded(shop);

  const importState = await ensureImport(shop, admin);

  const url = new URL(request.url);
  const params = parseListParams(url.searchParams);
  const where = buildWhere(shop, params);

  const total = await db.product.count({ where });
  const page = clampPage(params, total);
  const products = await db.product.findMany({
    where,
    orderBy: buildOrderBy(params),
    skip: (page - 1) * params.pageSize,
    take: params.pageSize,
  });

  const rows: ProductRow[] = products.map((p) => {
    const issues = (p.issues as unknown as Issue[]) ?? [];
    const images = (p.images as unknown as BgImage[]) ?? [];
    return {
      id: p.id,
      title: p.title,
      handle: p.handle,
      status: p.status,
      score: p.score,
      issues,
      imageUrl: images[0] ? thumbnailUrl(images[0].url, 128) : null,
      updatedAt: p.updatedAt.toISOString(),
    };
  });

  return {
    importState,
    params,
    total,
    page,
    hasPrev: page > 1,
    hasNext: page * params.pageSize < total,
    rows,
  };
}

export async function action({ request }: ActionFunctionArgs): Promise<null | TextActionResult> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (intent === "reimport") {
    const last = await db.importRun.findFirst({ where: { shop }, orderBy: { startedAt: "desc" } });
    const active = last ? ["running", "processing", "enriching"].includes(last.status) : false;
    if (!active) {
      await startBulkImport(shop, admin);
      logger.info("re-import requested", { shop });
    }
    return null;
  }

  if (intent === "fixText") {
    const raw = String(formData.get("productIds") ?? "[]");
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) ids = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      return { ok: false, error: "Could not read the selected products." };
    }
    const boss = await getTextBoss();
    const result = await createTextFixBatch(
      { enqueue: (fixId) => enqueueTextJob(boss, "generate", { shop, fixId }) },
      shop,
      ids,
    );
    if (result.ok && result.batchId) {
      throw redirect(`/app/text/${result.batchId}`);
    }
    return result;
  }

  return null;
}

const STATUS_TONES: Record<string, "success" | "neutral" | "caution"> = {
  ACTIVE: "success",
  DRAFT: "neutral",
  ARCHIVED: "caution",
};

const SEVERITY_TONES: Record<string, "success" | "info" | "caution" | "critical"> = {
  critical: "critical",
  major: "caution",
  minor: "info",
};

function formatScoreTone(score: number) {
  return scoreTone(score);
}

export default function CatalogIndex() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof loader>();
  const navigate = useNavigate();
  const submit = useSubmit();
  const location = useLocation();
  const actionData = useActionData<typeof action>();
  const fixResult = actionData && "ok" in actionData ? actionData : null;

  const live = fetcher.data ?? data;
  const importState = live.importState;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const rowIds = useMemo(() => live.rows.map((r) => r.id), [live.rows]);

  // Poll while the import pipeline is active (dashboard acts as the poller).
  useEffect(() => {
    if (!POLL_ACTIVE.has(importState.status)) return;
    const interval = setInterval(() => {
      fetcher.load(`${location.pathname}${location.search}`);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [importState.status, fetcher, location.pathname, location.search]);

  const onSearchInput = useCallback(
    (event: Event & { currentTarget: { value: string } }) => {
      const value = event.currentTarget.value;
      if (searchTimer.current) clearTimeout(searchTimer.current);
      searchTimer.current = setTimeout(() => {
        const params = new URLSearchParams(location.search);
        if (value) params.set("q", value);
        else params.delete("q");
        params.delete("page");
        navigate(`?${params.toString()}`);
      }, 400);
    },
    [location.search, navigate],
  );

  const onFilterChange = useCallback(
    (key: string) => (event: Event & { currentTarget: { value: string } }) => {
      const params = withParam(new URLSearchParams(location.search), key, event.currentTarget.value);
      params.delete("page");
      navigate(`?${params.toString()}`);
    },
    [location.search, navigate],
  );

  const goPage = useCallback(
    (delta: number) => {
      const params = withParam(new URLSearchParams(location.search), "page", String(live.page + delta));
      navigate(`?${params.toString()}`);
    },
    [live.page, location.search, navigate],
  );

  const toggleAll = useCallback(() => {
    setSelected((prev) => {
      const allSelected = rowIds.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of rowIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, [rowIds]);

  const toggleOne = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const allSelected = rowIds.length > 0 && rowIds.every((id) => selected.has(id));
  const someSelected = rowIds.some((id) => selected.has(id)) && !allSelected;

  const importing = POLL_ACTIVE.has(importState.status);
  const importingNoData = importing && live.total === 0;
  const neverImported = !importing && live.total === 0 && importState.status !== "failed";
  const importFailed = importState.status === "failed";

  return (
    <s-page heading="Catalog quality">
      <s-button
        slot="primary-action"
        onClick={() => fetcher.submit({ intent: "reimport" }, { method: "POST" })}
        {...(importing ? { loading: true } : {})}
      >
        Re-import catalog
      </s-button>

      {importFailed && (
        <s-banner tone="critical" heading="Catalog import failed">
          <s-paragraph>
            {importState.errorCode ?? "Unknown error"}. Products already imported stay visible.
          </s-paragraph>
        </s-banner>
      )}

      {importing && (
        <s-banner tone="info" heading={importingNoData ? "Importing your catalog" : "Import in progress"}>
          <s-paragraph>
            {importState.status === "running" && `Shopify is preparing your data (${importState.objectCount} objects so far). This page refreshes automatically.`}
            {importState.status === "processing" && "Downloading and scoring your products. This page refreshes automatically."}
            {importState.status === "enriching" && `Refining image analysis: ${importState.pendingAnalysis} products remaining. The list below already shows scores.`}
          </s-paragraph>
          {!importingNoData && (
            <s-paragraph>Showing partial data until the import finishes.</s-paragraph>
          )}
        </s-banner>
      )}

      {fixResult && !fixResult.ok && fixResult.error && (
        <s-banner tone="critical" heading="Text fix could not start">
          <s-paragraph>{fixResult.error}</s-paragraph>
        </s-banner>
      )}

      {selected.size > 0 && (
        <s-banner tone="info" heading={`${selected.size} product${selected.size === 1 ? "" : "s"} selected`}>
          <s-paragraph>
            Generate AI suggestions for title, description, SEO fields, alt text, product type, vendor and tags. You
            review a field-by-field diff and approve, edit or reject every field before anything is published. Prices,
            inventory and URL handles are never touched.
          </s-paragraph>
          <s-button
            variant="primary"
            disabled={importing}
            onClick={() =>
              submit({ intent: "fixText", productIds: JSON.stringify([...selected]) }, { method: "post" })
            }
          >
            Fix text for {selected.size} selected
          </s-button>
        </s-banner>
      )}

      {neverImported && !importFailed && (
        <s-section heading="No products yet">
          <s-empty-state heading="Your catalog has not been imported yet">
            <s-button
              slot="primary-action"
              onClick={() => fetcher.submit({ intent: "reimport" }, { method: "POST" })}
            >
              Import catalog
            </s-button>
            <s-paragraph>
              The import uses a read-only Shopify bulk query. It can take a minute for large catalogs.
            </s-paragraph>
          </s-empty-state>
        </s-section>
      )}

      {live.total > 0 && (
        <s-section heading={`Products (${live.total})`}>
          <Form id="catalog-filters" method="get" onSubmit={(e) => e.preventDefault()}>
            <s-stack direction="inline" gap="base">
              <s-search-field
                name="q"
                label="Search products"
                labelAccessibilityVisibility="exclusive"
                placeholder="Search title, handle, vendor"
                defaultValue={live.params.q}
                onInput={onSearchInput}
              />
              <s-select
                name="status"
                label="Status"
                labelAccessibilityVisibility="exclusive"
                value={live.params.status}
                onChange={onFilterChange("status")}
              >
                <s-option value="">All statuses</s-option>
                <s-option value="ACTIVE">Active</s-option>
                <s-option value="DRAFT">Draft</s-option>
                <s-option value="ARCHIVED">Archived</s-option>
              </s-select>
              <s-select
                name="band"
                label="Score"
                labelAccessibilityVisibility="exclusive"
                value={live.params.band}
                onChange={onFilterChange("band")}
              >
                <s-option value="">All scores</s-option>
                <s-option value="low">Low (below 50)</s-option>
                <s-option value="mid">Medium (50-69)</s-option>
                <s-option value="high">High (70+)</s-option>
              </s-select>
              <s-select
                name="dimension"
                label="Issue"
                labelAccessibilityVisibility="exclusive"
                value={live.params.dimension}
                onChange={onFilterChange("dimension")}
              >
                <s-option value="">All issues</s-option>
                {DIMENSIONS.map((d) => (
                  <s-option key={d} value={d}>{d}</s-option>
                ))}
              </s-select>
              <s-select
                name="sort"
                label="Sort"
                labelAccessibilityVisibility="exclusive"
                value={
                  live.params.sort === "score" && live.params.direction === "asc"
                    ? "worst"
                    : live.params.sort === "score" && live.params.direction === "desc"
                      ? "best"
                      : live.params.sort
                }
                onChange={(event: Event & { currentTarget: { value: string } }) => {
                  const value = event.currentTarget.value;
                  const params = new URLSearchParams(location.search);
                  if (value === "worst") {
                    params.set("sort", "score");
                    params.set("direction", "asc");
                  } else if (value === "best") {
                    params.set("sort", "score");
                    params.set("direction", "desc");
                  } else {
                    params.set("sort", value);
                    params.delete("direction");
                  }
                  params.delete("page");
                  navigate(`?${params.toString()}`);
                }}
              >
                <s-option value="worst">Worst score first</s-option>
                <s-option value="best">Best score first</s-option>
                <s-option value="title">Title</s-option>
                <s-option value="updated">Recently updated</s-option>
              </s-select>
            </s-stack>
          </Form>

          <s-table
            paginate
            hasPreviousPage={live.hasPrev}
            hasNextPage={live.hasNext}
            onNextPage={() => goPage(1)}
            onPreviousPage={() => goPage(-1)}
            {...(fetcher.state !== "idle" ? { loading: true } : {})}
          >
            <s-table-header-row>
              <s-table-header>
                <s-checkbox
                  accessibilityLabel="Select all products on this page"
                  checked={allSelected}
                  {...(someSelected ? { indeterminate: true } : {})}
                  onChange={toggleAll}
                />
              </s-table-header>
              <s-table-header>Image</s-table-header>
              <s-table-header>Product</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header format="numeric">Score</s-table-header>
              <s-table-header format="numeric">Issues</s-table-header>
            </s-table-header-row>

            <s-table-body>
              {live.rows.map((row) => (
                <s-table-row key={row.id}>
                  <s-table-cell>
                    <s-checkbox
                      accessibilityLabel={`Select ${row.title}`}
                      checked={selected.has(row.id)}
                      onChange={() => toggleOne(row.id)}
                    />
                  </s-table-cell>
                  <s-table-cell>
                    {row.imageUrl ? (
                      <s-thumbnail src={row.imageUrl} alt={row.title} size="small" loading="lazy" />
                    ) : (
                      <s-text color="subdued">none</s-text>
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="block" gap="none">
                      <s-text>{row.title}</s-text>
                      <s-text color="subdued" fontSize="small-100">{row.handle}</s-text>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={STATUS_TONES[row.status] ?? "neutral"}>{row.status}</s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={formatScoreTone(row.score)}>{row.score}</s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="base" alignItems="center">
                      <s-badge tone={row.issues.length === 0 ? "success" : "caution"}>
                        {row.issues.length === 0 ? "clean" : `${row.issues.length} issue${row.issues.length === 1 ? "" : "s"}`}
                      </s-badge>
                      {row.issues.length > 0 && (
                        <s-button
                          variant="tertiary"
                          onClick={() => setExpanded(expanded === row.id ? null : row.id)}
                        >
                          {expanded === row.id ? "Hide reasons" : "Why"}
                        </s-button>
                      )}
                    </s-stack>
                    {expanded === row.id && (
                      <s-stack direction="block" gap="base" padding="base">
                        {row.issues.map((issue) => (
                          <s-stack key={issue.id} direction="inline" gap="base" alignItems="center">
                            <s-badge tone={SEVERITY_TONES[issue.severity] ?? "neutral"}>{issue.severity}</s-badge>
                            <s-text fontSize="small-100">{issue.reason}</s-text>
                          </s-stack>
                        ))}
                      </s-stack>
                    )}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      )}

      {live.total === 0 && (live.params.q || live.params.status || live.params.dimension || live.params.band) && (
        <s-section>
          <s-empty-state heading="No products match your filters">
            <s-paragraph>Try clearing the search or filters.</s-paragraph>
          </s-empty-state>
        </s-section>
      )}

      {importingNoData && (
        <s-section>
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-spinner accessibilityLabel="Importing" />
            <s-text color="subdued">Waiting for the first products to arrive…</s-text>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
