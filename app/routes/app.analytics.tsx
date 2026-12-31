/**
 * Weekly privacy-safe analytics report.
 *
 * Shows aggregated, shop-scoped metrics for the last 7 days:
 *  - installs, audits, first approvals, first publishes, rollbacks, rejections
 *  - top 3 problems to fix (issue dimensions most frequent on this shop's catalog)
 *  - before/after conversion (installs → first publish) only when traffic
 *    clears the minimum sample size; described as correlation only, never
 *    causation.
 *
 * No PII is ever displayed: no product titles/handles, no customer data, no
 * per-product detail.
 */
import type { LoaderFunctionArgs } from "react-router";
import { redirect, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import type { WeeklyReport } from "../lib/analytics.server";

// Minimum installs before conversion stats are shown (mirrors lib/analytics.server).
const MIN_INSTALLS_FOR_CONVERSION = 10;

type LoaderData = {
  shop: string;
  report: WeeklyReport;
};

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  // Already onboarded: send them to the product list.
  const existing = await db.shopOnboarding.findUnique({ where: { shop } });
  if (!existing?.completed) {
    throw redirect("/app/onboard");
  }

  // Dynamic import keeps the server-only analytics module out of the client bundle.
  const { weeklyReport } = await import("../lib/analytics.server");
  const report = await weeklyReport(shop, db);
  return { shop, report };
}

function problemLabel(dimension: string): string {
  const labels: Record<string, string> = {
    images: "Image count",
    resolution: "Image resolution",
    background: "Background consistency",
    alt_text: "Missing alt text",
    title: "Thin title",
    description: "Thin description",
    seo: "Missing SEO fields",
    type: "Missing product type",
    vendor: "Missing vendor",
    tags: "Missing tags",
    sku: "Missing variant SKUs",
  };
  return labels[dimension] ?? dimension;
}

export default function AnalyticsPage() {
  const data = useLoaderData<typeof loader>();
  const report = data.report;

  const periodStart = new Date(report.periodStart).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  const periodEnd = new Date(report.periodEnd).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

  const hasConversion = report.conversion !== undefined;
  const conversionRate = hasConversion ? (report.conversion!.rate * 100).toFixed(0) : "—";

  return (
    <s-page heading="Weekly report">
      <s-paragraph color="subdued" fontSize="small-100">
        {periodStart} – {periodEnd}. Aggregated for your shop only — no customer
        or product-level data is stored.
      </s-paragraph>

      <s-section heading="Activity">
        <s-stack direction="inline" gap="base">
          <s-badge tone="info">Installs: {report.installs}</s-badge>
          <s-badge tone="info">Catalog audits: {report.audits}</s-badge>
          <s-badge tone="success">First approvals: {report.firstApprovals}</s-badge>
          <s-badge tone="success">First publishes: {report.firstPublishes}</s-badge>
          <s-badge tone="warning">Rollbacks: {report.rollbacks}</s-badge>
          <s-badge tone="critical">Rejections: {report.rejections}</s-badge>
        </s-stack>
      </s-section>

      <s-section heading="Top 3 problems to fix">
        {report.topProblems.length === 0 ? (
          <s-paragraph color="subdued">
            No scored issues yet. Import your catalog and score products to see
            which dimensions need the most attention.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Problem</s-table-header>
              <s-table-header format="numeric">Products affected</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {report.topProblems.map((p) => (
                <s-table-row key={p.dimension}>
                  <s-table-cell>{problemLabel(p.dimension)}</s-table-cell>
                  <s-table-cell>{p.productCount}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        <s-paragraph color="subdued" fontSize="small-100">
          Ranked by how many products in your catalog have that issue. Fix the
          top items first for the biggest impact.
        </s-paragraph>
      </s-section>

      <s-section heading="Before / after conversion">
        <s-paragraph>
          Share of installs that went on to publish their first approved change.
        </s-paragraph>
        {hasConversion ? (
          <>
            <s-stack direction="inline" gap="base">
              <s-badge tone="success">
                {conversionRate}% conversion ({report.conversion!.firstPublishes} of{" "}
                {report.conversion!.installs} installs)
              </s-badge>
            </s-stack>
            <s-banner tone="info" heading="Correlation, not causation">
              <s-paragraph>
                Installing the app does not cause publishing — merchants choose
                which fields to approve and publish. This metric only describes
                what happened, not why.
              </s-paragraph>
            </s-banner>
          </>
        ) : (
          <s-banner tone="warning" heading="Not enough traffic yet">
            <s-paragraph>
              Conversion is shown only after {MIN_INSTALLS_FOR_CONVERSION}
              installs, so the figure isn’t based on too small a sample. You
              currently have {report.installs}. Keep using the app and it will
              appear here automatically.
            </s-paragraph>
          </s-banner>
        )}
      </s-section>
    </s-page>
  );
}
