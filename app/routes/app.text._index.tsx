import type { LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { planUsage } from "../lib/text-fix/plan";

type BatchRow = {
  id: string;
  status: string;
  brandTone: string;
  createdAt: string;
  rolledBackAt: string | null;
  fixes: number;
  published: number;
  failed: number;
  awaiting: number;
};

type LoaderData = {
  batches: BatchRow[];
  usage: { plan: string; cap: number; used: number; remaining: number; period: string };
};

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const [batches, usage, fixes] = await Promise.all([
    db.textFixBatch.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 25 }),
    planUsage(shop),
    db.textFix.findMany({
      where: { shop, batchId: { in: (await db.textFixBatch.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 25, select: { id: true } })).map((b) => b.id) } },
      select: { batchId: true, status: true },
    }),
  ]);

  const byBatch = new Map<string, string[]>();
  for (const fix of fixes) {
    const list = byBatch.get(fix.batchId) ?? [];
    list.push(fix.status);
    byBatch.set(fix.batchId, list);
  }

  return {
    batches: batches.map((batch) => {
      const statuses = byBatch.get(batch.id) ?? [];
      return {
        id: batch.id,
        status: batch.status,
        brandTone: batch.brandTone,
        createdAt: batch.createdAt.toISOString(),
        rolledBackAt: batch.rolledBackAt ? batch.rolledBackAt.toISOString() : null,
        fixes: statuses.length,
        published: statuses.filter((s) => s === "published" || s === "partially_published").length,
        failed: statuses.filter((s) => s === "failed").length,
        awaiting: statuses.filter((s) => ["needs_review", "queued", "generating", "queued_publish", "publishing"].includes(s)).length,
      };
    }),
    usage,
  };
}

const BATCH_TONE: Record<string, "success" | "critical" | "info" | "caution" | "warning" | "neutral"> = {
  generating: "info",
  review: "warning",
  publishing: "info",
  published: "success",
  partially_published: "warning",
  failed: "critical",
  rolled_back: "neutral",
  partially_rolled_back: "warning",
};

export default function TextBatchesPage() {
  const data = useLoaderData<typeof loader>();
  return (
    <s-page heading="Text fixes">
      <s-stack direction="inline" gap="base">
        <s-badge tone="info">
          {data.usage.plan} plan — {data.usage.used}/{data.usage.cap} fixes used in {data.usage.period}
        </s-badge>
      </s-stack>
      <s-paragraph>
        Select products on the <Link to="/app">catalog page</Link> and click “Fix text” to start a new batch. Each batch
        shows a field-by-field diff you approve, edit or reject before anything is published.
      </s-paragraph>
      {data.batches.length === 0 ? (
        <s-section heading="No batches yet">
          <s-empty-state heading="No text fixes yet">
            <s-paragraph>
              Go to the catalog page, select the products with weak listings and click “Fix text”.
            </s-paragraph>
          </s-empty-state>
        </s-section>
      ) : (
        <s-table>
          <s-table-header-row>
            <s-table-header>Created</s-table-header>
            <s-table-header>Status</s-table-header>
            <s-table-header>Tone</s-table-header>
            <s-table-header format="numeric">Products</s-table-header>
            <s-table-header format="numeric">Published</s-table-header>
            <s-table-header format="numeric">Awaiting</s-table-header>
            <s-table-header format="numeric">Failed</s-table-header>
            <s-table-header></s-table-header>
          </s-table-header-row>
          <s-table-body>
            {data.batches.map((batch) => (
              <s-table-row key={batch.id}>
                <s-table-cell>{new Date(batch.createdAt).toLocaleString()}</s-table-cell>
                <s-table-cell>
                  <s-stack direction="inline" gap="base" alignItems="center">
                    <s-badge tone={BATCH_TONE[batch.status] ?? "info"}>{batch.status.replace(/_/g, " ")}</s-badge>
                    {batch.rolledBackAt && <s-badge tone="neutral">rolled back</s-badge>}
                  </s-stack>
                </s-table-cell>
                <s-table-cell>{batch.brandTone}</s-table-cell>
                <s-table-cell>{batch.fixes}</s-table-cell>
                <s-table-cell>{batch.published}</s-table-cell>
                <s-table-cell>{batch.awaiting}</s-table-cell>
                <s-table-cell>{batch.failed}</s-table-cell>
                <s-table-cell>
                  <Link to={`/app/text/${batch.id}`}>Review</Link>
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      )}
    </s-page>
  );
}
