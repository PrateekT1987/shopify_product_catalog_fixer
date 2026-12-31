import { useEffect } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation, useRevalidator } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { costSummary, type CostSummary } from "../lib/photo/cost";
import { getBoss, resumeIncomplete } from "../lib/photo/queue";
import {
  applyStyleToCollection,
  fetchCollections,
  listBrandStyles,
  saveBrandStyle,
} from "../lib/photo/styles";
import { STYLE_LIMITS } from "../lib/photo/style-constants";

type StyleRow = {
  id: string;
  name: string;
  backgroundPrompt: string;
  lightingPrompt: string;
  marginPercent: number;
  aspectRatio: string;
  updatedAt: string;
};

type ResultRow = {
  id: string;
  productTitle: string | null;
  status: string;
  stage: string;
  error: string | null;
  costUsd: number;
  styleName: string;
  updatedAt: string;
};

type LoaderData = {
  styles: StyleRow[];
  collections: Array<{ id: string; title: string }>;
  collectionsError: string | null;
  summary: { stored: number; review: number; failed: number; active: number; total: number };
  cost: CostSummary;
  recent: ResultRow[];
};

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const [styles, grouped, cost, results] = await Promise.all([
    listBrandStyles(shop),
    db.imageResult.groupBy({ by: ["status"], where: { shop }, _count: { _all: true } }),
    costSummary(db, shop),
    db.imageResult.findMany({ where: { shop }, orderBy: { updatedAt: "desc" }, take: 40 }),
  ]);

  let collections: Array<{ id: string; title: string }> = [];
  let collectionsError: string | null = null;
  try {
    collections = await fetchCollections(admin);
  } catch (error) {
    collectionsError = error instanceof Error ? error.message : "Could not load collections";
  }

  const styleName = new Map(styles.map((s) => [s.id, s.name]));
  const count = (status: string) => grouped.find((g) => g.status === status)?._count._all ?? 0;
  const summary = {
    stored: count("stored"),
    review: count("needs_review"),
    failed: count("failed"),
    active: count("queued") + count("running"),
    total: grouped.reduce((s, g) => s + g._count._all, 0),
  };

  return {
    styles: styles.map((s) => ({
      id: s.id,
      name: s.name,
      backgroundPrompt: s.backgroundPrompt,
      lightingPrompt: s.lightingPrompt,
      marginPercent: s.marginPercent,
      aspectRatio: s.aspectRatio,
      updatedAt: s.updatedAt.toISOString(),
    })),
    collections,
    collectionsError,
    summary,
    cost,
    recent: results.map((r) => ({
      id: r.id,
      productTitle: r.productTitle,
      status: r.status,
      stage: r.stage,
      error: r.error,
      costUsd: r.costUsd,
      styleName: styleName.get(r.brandStyleId) ?? "Deleted style",
      updatedAt: r.updatedAt.toISOString(),
    })),
  };
}

type ActionResult = { ok: boolean; message?: string; error?: string };

export async function action({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  try {
    if (intent === "saveStyle") {
      const result = await saveBrandStyle(shop, {
        name: String(form.get("name") ?? ""),
        backgroundPrompt: String(form.get("backgroundPrompt") ?? ""),
        lightingPrompt: String(form.get("lightingPrompt") ?? ""),
        marginPercent: Number(form.get("marginPercent")),
        aspectRatio: String(form.get("aspectRatio") ?? ""),
      });
      if (!result.ok) return { ok: false, error: result.errors.join("; ") };
      return { ok: true, message: `Style "${result.style.name}" saved.` };
    }

    if (intent === "apply") {
      const styleId = String(form.get("styleId") ?? "");
      const collectionId = String(form.get("collectionId") ?? "");
      if (!styleId) return { ok: false, error: "Choose a style first." };
      if (!collectionId) return { ok: false, error: "Choose a collection first." };
      const boss = await getBoss();
      const result = await applyStyleToCollection({ shop, styleId, collectionId, admin, boss });
      return {
        ok: true,
        message:
          `Queued ${result.enqueued} new image job${result.enqueued === 1 ? "" : "s"} ` +
          `(${result.images} image${result.images === 1 ? "" : "s"} across ${result.products} products in "${result.collectionTitle}"). ` +
          "New outputs stay in the app's storage — nothing is published to Shopify.",
      };
    }

    if (intent === "resume") {
      const includeFailed = String(form.get("includeFailed") ?? "") === "true";
      const boss = await getBoss();
      const result = await resumeIncomplete(boss, { shop, includeFailed });
      return {
        ok: true,
        message: includeFailed
          ? `Re-queued ${result.requeued} failed or unfinished job${result.requeued === 1 ? "" : "s"}.`
          : `Re-queued ${result.requeued} unfinished job${result.requeued === 1 ? "" : "s"}.`,
      };
    }

    return { ok: false, error: "Unknown action." };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    logger.error("style action failed", { shop, intent, error: message });
    return { ok: false, error: message };
  }
}

type BadgeTone = "success" | "critical" | "info" | "caution" | "warning" | "neutral";
const STATUS_TONE: Record<string, BadgeTone> = {
  stored: "success",
  needs_review: "warning",
  failed: "critical",
  running: "info",
  queued: "caution",
};

export default function StylesPage() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const busy = navigation.state !== "idle";
  const canApply = data.styles.length > 0 && data.collections.length > 0;

  // Refresh job status/cost while jobs are in flight.
  useEffect(() => {
    if (data.summary.active === 0) return;
    const timer = setInterval(() => revalidator.revalidate(), 3000);
    return () => clearInterval(timer);
  }, [data.summary.active, revalidator]);

  return (
    <s-page heading="Photo styles">
      <s-banner tone="info" heading="Read-only generation">
        <s-paragraph>
          Jobs segment the product, generate a background from the style, composite the untouched original product
          pixels, verify the result and store it privately in the app. Nothing is written back to Shopify.
        </s-paragraph>
      </s-banner>

      {actionData && !actionData.ok && (
        <s-banner tone="critical" heading="Action failed">
          <s-paragraph>{actionData.error}</s-paragraph>
        </s-banner>
      )}
      {actionData && actionData.ok && (
        <s-banner tone="success" heading="Done">
          <s-paragraph>{actionData.message}</s-paragraph>
        </s-banner>
      )}

      <s-section heading="Brand style">
        <s-paragraph>
          A style describes the backdrop, lighting, product margin and canvas aspect ratio. Jobs are cached by image
          hash plus these settings, so re-running a style does not regenerate outputs that already exist.
        </s-paragraph>
        <Form method="post">
          <input type="hidden" name="intent" value="saveStyle" />
          <s-stack direction="block" gap="base">
            <s-text-field name="name" label="Style name" required maxLength={STYLE_LIMITS.nameMax} placeholder="Warm studio" />
            <s-text-area
              name="backgroundPrompt"
              label="Background"
              required
              rows={2}
              maxLength={STYLE_LIMITS.promptMax}
              placeholder="Seamless warm light-grey studio sweep with a soft floor gradient"
            />
            <s-text-area
              name="lightingPrompt"
              label="Lighting"
              required
              rows={2}
              maxLength={STYLE_LIMITS.promptMax}
              placeholder="Large softbox from upper left, gentle fill, soft contact shadow"
            />
            <s-stack direction="inline" gap="base">
              <s-number-field
                name="marginPercent"
                label="Product margin (%)"
                value="12"
                min={STYLE_LIMITS.marginMin}
                max={STYLE_LIMITS.marginMax}
                step={1}
              />
              <s-select name="aspectRatio" label="Aspect ratio" value="1:1">
                {STYLE_LIMITS.supportedAspects.map((a) => (
                  <s-option key={a} value={a}>
                    {a}
                  </s-option>
                ))}
              </s-select>
            </s-stack>
            <s-button type="submit" {...(busy ? { loading: true } : {})}>
              Save style
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section heading={`Saved styles (${data.styles.length})`}>
        {data.styles.length === 0 ? (
          <s-paragraph>No styles yet. Save one above, then apply it to a collection.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Style</s-table-header>
              <s-table-header>Background</s-table-header>
              <s-table-header>Lighting</s-table-header>
              <s-table-header format="numeric">Margin</s-table-header>
              <s-table-header>Aspect</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.styles.map((style) => (
                <s-table-row key={style.id}>
                  <s-table-cell>
                    <s-text type="strong">{style.name}</s-text>
                  </s-table-cell>
                  <s-table-cell>{style.backgroundPrompt}</s-table-cell>
                  <s-table-cell>{style.lightingPrompt}</s-table-cell>
                  <s-table-cell>{style.marginPercent}%</s-table-cell>
                  <s-table-cell>{style.aspectRatio}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section heading="Apply to a collection">
        {data.collectionsError && (
          <s-banner tone="warning" heading="Collections unavailable">
            <s-paragraph>{data.collectionsError}</s-paragraph>
          </s-banner>
        )}
        <Form method="post">
          <input type="hidden" name="intent" value="apply" />
          <s-stack direction="inline" gap="base">
            <s-select name="styleId" label="Style">
              {data.styles.map((style) => (
                <s-option key={style.id} value={style.id}>
                  {style.name}
                </s-option>
              ))}
            </s-select>
            <s-select name="collectionId" label="Collection">
              {data.collections.map((c) => (
                <s-option key={c.id} value={c.id}>
                  {c.title}
                </s-option>
              ))}
            </s-select>
            <s-button type="submit" disabled={!canApply || busy}>
              Queue jobs
            </s-button>
          </s-stack>
        </Form>
        <s-paragraph>
          One job is queued per image (deduplicated), limited to 40 pages of 50 products per apply. Identical
          image-plus-style work is skipped.
        </s-paragraph>
      </s-section>

      <s-section heading="Jobs and cost">
        <s-stack direction="inline" gap="base">
          <s-badge tone="success">Stored: {data.summary.stored}</s-badge>
          <s-badge tone="info">Active: {data.summary.active}</s-badge>
          <s-badge tone={data.summary.review > 0 ? "warning" : "info"}>Needs review: {data.summary.review}</s-badge>
          <s-badge tone={data.summary.failed > 0 ? "critical" : "info"}>Failed: {data.summary.failed}</s-badge>
          <s-badge tone="info">Recorded cost: ${data.cost.totalUsd.toFixed(4)}</s-badge>
        </s-stack>
        <s-paragraph>
          {data.cost.byStage.length === 0
            ? "No cost entries yet."
            : `Cost by stage: ${data.cost.byStage.map((s) => `${s.stage} $${s.costUsd.toFixed(4)} (${s.entries})`).join(", ")}.`}
        </s-paragraph>
        <s-stack direction="inline" gap="base">
          <Form method="post">
            <input type="hidden" name="intent" value="resume" />
            <input type="hidden" name="includeFailed" value="false" />
            <s-button type="submit" disabled={busy}>
              Resume unfinished
            </s-button>
          </Form>
          <Form method="post">
            <input type="hidden" name="intent" value="resume" />
            <input type="hidden" name="includeFailed" value="true" />
            <s-button type="submit" disabled={busy}>
              Retry failed
            </s-button>
          </Form>
        </s-stack>

        {data.recent.length === 0 ? (
          <s-paragraph>No pipeline runs yet.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Product</s-table-header>
              <s-table-header>Style</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Stage</s-table-header>
              <s-table-header format="numeric">Cost</s-table-header>
              <s-table-header>Detail</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.recent.map((row) => (
                <s-table-row key={row.id}>
                  <s-table-cell>{row.productTitle ?? "Untitled product"}</s-table-cell>
                  <s-table-cell>{row.styleName}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={STATUS_TONE[row.status] ?? "info"}>{row.status}</s-badge>
                  </s-table-cell>
                  <s-table-cell>{row.stage === "none" ? "—" : row.stage}</s-table-cell>
                  <s-table-cell>${row.costUsd.toFixed(4)}</s-table-cell>
                  <s-table-cell>{row.error ?? "—"}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}
