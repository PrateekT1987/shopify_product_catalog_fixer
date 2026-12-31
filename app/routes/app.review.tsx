import { useMemo, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import sharp from "sharp";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { getObjectStore } from "../lib/storage";
import { getBoss } from "../lib/photo/queue";
import { ensureCredits, FREE_REGENERATIONS_LIMIT } from "../lib/credits";
import {
  approveResult,
  approvalEligibility,
  bulkApprovalEligibility,
  bulkApproveResults,
  regenerateResult,
  rejectResult,
  rollbackResult,
  type ActionResult,
} from "../lib/review/service";

const PREVIEW_PX = 320;
const MAX_ROWS = 20;

type CheckView = { id: string; status: string; message: string };

type ReviewRow = {
  id: string;
  productId: string | null;
  productTitle: string | null;
  styleName: string;
  status: string;
  stage: string;
  verdict: string | null;
  verdictReason: string | null;
  checks: CheckView[];
  regenerations: number;
  freeRegenerationsLimit: number;
  error: string | null;
  stale: boolean;
  approvedAt: string | null;
  publishedAt: string | null;
  rejectedAt: string | null;
  rolledBackAt: string | null;
  creditCharged: boolean;
  before: string | null;
  after: string | null;
  canApprove: boolean;
  approveBlockReason: string | null;
  bulkEligible: boolean;
  canReject: boolean;
  canRegenerate: boolean;
  regenerateBlockReason: string | null;
  canRollback: boolean;
  updatedAt: string;
};

type LoaderData = {
  rows: ReviewRow[];
  credits: { balance: number; allowance: number; plan: string };
  limits: { freeRegenerations: number; creditsPerApproval: number };
};

function parseChecks(raw: unknown): { checks: CheckView[]; verdictReason: string | null } {
  if (Array.isArray(raw)) {
    // Legacy shape: [{name, pass, detail}]
    const checks = raw.map((c) => {
      const item = c as { id?: string; name?: string; status?: string; pass?: boolean; skipped?: boolean; message?: string; detail?: string };
      const status = item.status ?? (item.skipped ? "skipped" : item.pass ? "pass" : "fail");
      return {
        id: item.id ?? item.name ?? "check",
        status,
        message: item.message ?? item.detail ?? "",
      };
    });
    return { checks, verdictReason: null };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { checks?: unknown; reason?: unknown };
    return {
      checks: Array.isArray(obj.checks) ? (obj.checks as CheckView[]) : [],
      verdictReason: typeof obj.reason === "string" ? obj.reason : null,
    };
  }
  return { checks: [], verdictReason: null };
}

async function previewDataUrl(bytes: Buffer | null): Promise<string | null> {
  if (!bytes || bytes.length === 0) return null;
  try {
    const out = await sharp(bytes)
      .rotate()
      .resize(PREVIEW_PX, PREVIEW_PX, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 70 })
      .toBuffer();
    return `data:image/jpeg;base64,${out.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const store = getObjectStore();

  const [credits, styles, results] = await Promise.all([
    ensureCredits(shop),
    db.brandStyle.findMany({ where: { shop }, select: { id: true, name: true } }),
    db.imageResult.findMany({
      where: {
        shop,
        status: { in: ["stored", "needs_review", "failed", "rejected", "published", "rolled_back", "queued", "running", "publishing", "rolling_back"] },
      },
      orderBy: { updatedAt: "desc" },
      take: MAX_ROWS,
    }),
  ]);
  const styleName = new Map(styles.map((s) => [s.id, s.name]));
  const assetIds = [...new Set(results.map((r) => r.imageAssetId))];
  const [assets, publications] = await Promise.all([
    db.imageAsset.findMany({ where: { shop, id: { in: assetIds } } }),
    db.mediaPublication.findMany({ where: { shop, resultId: { in: results.map((r) => r.id) } }, orderBy: { createdAt: "desc" } }),
  ]);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  // Latest publication per result (published, rolled back or failed) so the
  // UI can show whether an approval charged a credit even after rollback.
  const activePublication = new Map<string, (typeof publications)[number]>();
  for (const pub of publications) {
    if (!activePublication.has(pub.resultId)) activePublication.set(pub.resultId, pub);
  }

  // Build before/after previews in bounded parallel batches.
  const rows: ReviewRow[] = [];
  for (let start = 0; start < results.length; start += 4) {
    const batch = results.slice(start, start + 4);
    const built = await Promise.all(
      batch.map(async (r): Promise<ReviewRow> => {
        const asset = assetById.get(r.imageAssetId);
        const generatedKey = r.compositeKey ?? r.finalKey;
        let beforeBytes: Buffer | null = null;
        let afterBytes: Buffer | null = null;
        try {
          if (asset?.objectKey) beforeBytes = await store.get(asset.objectKey);
        } catch {
          beforeBytes = null;
        }
        try {
          if (generatedKey) afterBytes = await store.get(generatedKey);
        } catch {
          afterBytes = null;
        }
        const [before, after] = await Promise.all([previewDataUrl(beforeBytes), previewDataUrl(afterBytes)]);
        const parsed = parseChecks(r.checks);
        const approve = approvalEligibility(r);
        const bulk = bulkApprovalEligibility(r);
        const limitReached = r.regenerations >= FREE_REGENERATIONS_LIMIT;
        const regenBlockedByStatus = ["published", "publishing", "queued", "running", "rolling_back"].includes(r.status) || !r.maskKey;
        const canRegenerate = !limitReached && !regenBlockedByStatus;
        const pub = activePublication.get(r.id);
        return {
          id: r.id,
          productId: r.productId,
          productTitle: r.productTitle,
          styleName: styleName.get(r.brandStyleId) ?? "Deleted style",
          status: r.status,
          stage: r.stage,
          verdict: r.verdict,
          verdictReason: r.verdictReason ?? parsed.verdictReason,
          checks: parsed.checks,
          regenerations: r.regenerations,
          freeRegenerationsLimit: FREE_REGENERATIONS_LIMIT,
          error: r.error,
          stale: Boolean(r.staleDetectedAt),
          approvedAt: r.approvedAt?.toISOString() ?? null,
          publishedAt: r.publishedAt?.toISOString() ?? null,
          rejectedAt: r.rejectedAt?.toISOString() ?? null,
          rolledBackAt: r.rolledBackAt?.toISOString() ?? null,
          creditCharged: Boolean(pub?.creditCharged),
          before,
          after,
          canApprove: approve.ok,
          approveBlockReason: approve.ok ? null : (approve.reason ?? null),
          bulkEligible: bulk.ok,
          canReject: ["stored", "needs_review", "failed", "rolled_back"].includes(r.status),
          canRegenerate,
          regenerateBlockReason: canRegenerate
            ? null
            : limitReached
              ? `Free regeneration limit reached (${r.regenerations}/${FREE_REGENERATIONS_LIMIT})`
              : r.status === "published" || r.status === "publishing"
                ? "Already published"
                : "Not available while generating",
          canRollback: r.status === "published" && Boolean(r.publishedMediaId ?? pub?.mediaId),
          updatedAt: r.updatedAt.toISOString(),
        };
      }),
    );
    rows.push(...built);
  }

  return {
    rows,
    credits: { balance: credits.balance, allowance: credits.allowance, plan: credits.plan },
    limits: { freeRegenerations: FREE_REGENERATIONS_LIMIT, creditsPerApproval: 1 },
  };
}

export async function action({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const resultId = String(form.get("resultId") ?? "");
  const sessionUser = session as unknown as { userId?: bigint | number | null };
  const createdBy = sessionUser.userId ? String(sessionUser.userId) : null;

  try {
    const baseDeps = { store: getObjectStore(), admin, createdBy };
    if (intent === "approve") {
      return await approveResult(baseDeps, shop, resultId);
    }
    if (intent === "bulkApprove") {
      const raw = String(form.get("resultIds") ?? "[]");
      let ids: string[] = [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) ids = parsed.filter((v): v is string => typeof v === "string");
      } catch {
        return { ok: false, error: "Could not read the selected images." };
      }
      return await bulkApproveResults(baseDeps, shop, ids);
    }
    if (intent === "reject") {
      return await rejectResult({ db }, shop, resultId);
    }
    if (intent === "regenerate") {
      const boss = await getBoss();
      return await regenerateResult({ db, boss }, shop, resultId);
    }
    if (intent === "rollback") {
      return await rollbackResult(baseDeps, shop, resultId);
    }
    return { ok: false, error: "Unknown review action." };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    logger.error("review action failed", { shop, intent, resultId: resultId || undefined, error: message });
    return { ok: false, error: message };
  }
}

const STATUS_TONE: Record<string, "success" | "critical" | "info" | "caution" | "warning" | "neutral"> = {
  stored: "success",
  needs_review: "warning",
  failed: "critical",
  rejected: "critical",
  published: "success",
  rolled_back: "neutral",
  queued: "info",
  running: "info",
  publishing: "info",
  rolling_back: "info",
};

const VERDICT_TONE: Record<string, "success" | "critical" | "warning"> = {
  pass: "success",
  review: "warning",
  fail: "critical",
};

const CHECK_TONE: Record<string, "success" | "critical" | "warning" | "neutral"> = {
  pass: "success",
  review: "warning",
  fail: "critical",
  skipped: "neutral",
};

const CHECK_LABEL: Record<string, string> = {
  cutout: "Product cutout",
  framing: "Framing (cropped edge)",
  geometry: "Shape / stretching",
  aspect: "Canvas aspect ratio",
  color: "Colour fidelity",
  detail: "Product detail / label",
  label_text: "Label text (OCR)",
};

function CheckList({ checks }: { checks: CheckView[] }) {
  if (checks.length === 0) return <s-paragraph>No check results recorded yet.</s-paragraph>;
  return (
    <s-stack direction="block" gap="small-300">
      {checks.map((c) => (
        <div key={c.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
          <s-badge tone={CHECK_TONE[c.status] ?? "neutral"}>
            {CHECK_LABEL[c.id] ?? c.id}: {c.status}
          </s-badge>
          <span style={{ fontSize: 13 }}>{c.message}</span>
        </div>
      ))}
    </s-stack>
  );
}

export default function ReviewPage() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lastIntent, setLastIntent] = useState<string>("");

  const bulkIds = useMemo(() => data.rows.filter((r) => r.bulkEligible).map((r) => r.id), [data.rows]);
  const selectedValid = useMemo(() => new Set([...selected].filter((id) => bulkIds.includes(id))), [selected, bulkIds]);
  const allBulkSelected = bulkIds.length > 0 && bulkIds.every((id) => selectedValid.has(id));
  const busy = fetcher.state !== "idle";
  const feedback = fetcher.data;

  const submit = (payload: Record<string, string>, intent: string) => {
    setLastIntent(intent);
    fetcher.submit(payload, { method: "post" });
  };

  const toggleBulk = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => {
      const all = bulkIds.length > 0 && bulkIds.every((id) => prev.has(id));
      if (all) return new Set();
      return new Set(bulkIds);
    });
  };

  return (
    <s-page heading="Review generated photos">
      <s-banner tone="info" heading="Nothing publishes without your approval">
        <s-paragraph>
          Each generated image is shown next to its untouched original with the verification results. Approving publishes
          the generated image to Shopify as a new image (originals, media order and variant image links are kept), and
          charges {data.limits.creditsPerApproval} credit. Rejecting, rolling back and up to {data.limits.freeRegenerations} free
          regenerations per image never charge. Rollback removes only the image this app published.
        </s-paragraph>
      </s-banner>

      <s-stack direction="inline" gap="base">
        <s-badge tone={data.credits.balance > 0 ? "info" : "warning"}>Credits: {data.credits.balance}/{data.credits.allowance} ({data.credits.plan})</s-badge>
        <s-badge tone="neutral">Free regenerations per image: {data.limits.freeRegenerations}</s-badge>
        <s-badge tone="info">Queue: {data.rows.length}</s-badge>
      </s-stack>

      {feedback && (
        <s-banner tone={feedback.ok ? "success" : "critical"} heading={feedback.ok ? "Done" : "Action failed"}>
          <s-paragraph>{feedback.ok ? feedback.message : feedback.error}</s-paragraph>
          {feedback.ok && feedback.approved !== undefined && (
            <s-paragraph>
              Approved {feedback.approved} · skipped {feedback.skipped ?? 0} · failed {feedback.failed ?? 0}
            </s-paragraph>
          )}
        </s-banner>
      )}

      <s-section heading="Bulk approve passed images only">
        <s-stack direction="inline" gap="base">
          <s-checkbox
            accessibilityLabel="Select all passed images"
            checked={allBulkSelected}
            disabled={bulkIds.length === 0}
            onChange={toggleAll}
          />
          <s-text>
            {selectedValid.size} selected of {bulkIds.length} passed image{bulkIds.length === 1 ? "" : "s"} (only
            verification “pass” items can be bulk approved; “review” and “fail” items must be handled one by one or regenerated)
          </s-text>
          <s-button
            onClick={() => submit({ intent: "bulkApprove", resultIds: JSON.stringify([...selectedValid]) }, "bulkApprove")}
            disabled={selectedValid.size === 0 || busy}
            {...(busy && lastIntent === "bulkApprove" ? { loading: true } : {})}
          >
            {`Approve & publish ${selectedValid.size || ""} selected (${selectedValid.size * data.limits.creditsPerApproval} credit${selectedValid.size === 1 ? "" : "s"})`}
          </s-button>
        </s-stack>
      </s-section>

      {data.rows.length === 0 ? (
        <s-section heading="No generated images yet">
          <s-paragraph>
            Apply a photo style to a collection on the Photo styles page. Generated images land here for review before
            anything is published.
          </s-paragraph>
        </s-section>
      ) : (
        data.rows.map((row) => (
          <s-section key={row.id} heading={`${row.productTitle ?? "Untitled product"} · ${row.styleName}`}>
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base">
                <s-badge tone={STATUS_TONE[row.status] ?? "info"}>{row.status.replace("_", " ")}</s-badge>
                {row.verdict && (
                  <s-badge tone={VERDICT_TONE[row.verdict] ?? "neutral"}>Verification: {row.verdict}</s-badge>
                )}
                {row.creditCharged && <s-badge tone="info">1 credit charged</s-badge>}
                {row.stale && <s-badge tone="warning">Product edited in Shopify after import</s-badge>}
                <s-badge tone="neutral">
                  Free regenerations: {row.regenerations}/{row.freeRegenerationsLimit}
                </s-badge>
              </s-stack>

              {row.bulkEligible && (
                <s-stack direction="inline" gap="small-300">
                  <s-checkbox
                    accessibilityLabel={`Select ${row.productTitle ?? "image"} for bulk approval`}
                    checked={selectedValid.has(row.id)}
                    disabled={busy}
                    onChange={() => toggleBulk(row.id)}
                  />
                  <s-text>Select for bulk approve (passed)</s-text>
                </s-stack>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 16 }}>
                <div>
                  <s-text type="strong">Before — original photo</s-text>
                  {row.before ? (
                    <img
                      src={row.before}
                      alt={`Original product for ${row.productTitle ?? "product"}`}
                      style={{ display: "block", marginTop: 8, maxWidth: "100%", borderRadius: 8, border: "1px solid #ddd" }}
                    />
                  ) : (
                    <s-paragraph>Original preview unavailable.</s-paragraph>
                  )}
                </div>
                <div>
                  <s-text type="strong">After — generated photo (preview only until approved)</s-text>
                  {row.after ? (
                    <img
                      src={row.after}
                      alt={`Generated product for ${row.productTitle ?? "product"}`}
                      style={{ display: "block", marginTop: 8, maxWidth: "100%", borderRadius: 8, border: "1px solid #ddd" }}
                    />
                  ) : (
                    <s-paragraph>No generated image yet.</s-paragraph>
                  )}
                </div>
              </div>

              <div>
                <s-text type="strong">Check results</s-text>
                <CheckList checks={row.checks} />
              </div>

              {row.verdictReason && <s-paragraph>{row.verdictReason}</s-paragraph>}
              {row.error && (
                <s-banner tone={row.stale ? "warning" : "critical"} heading={row.stale ? "Product changed after import" : "Latest message"}>
                  <s-paragraph>{row.error}</s-paragraph>
                </s-banner>
              )}

              <s-stack direction="inline" gap="base">
                <s-button
                  variant="primary"
                  onClick={() => submit({ intent: "approve", resultId: row.id }, "approve")}
                  disabled={!row.canApprove || busy}
                  {...(busy && lastIntent === "approve" ? { loading: true } : {})}
                >
                  Approve & publish (1 credit)
                </s-button>
                <s-button
                  onClick={() => submit({ intent: "reject", resultId: row.id }, "reject")}
                  disabled={!row.canReject || busy}
                >
                  Reject
                </s-button>
                <s-button
                  onClick={() => submit({ intent: "regenerate", resultId: row.id }, "regenerate")}
                  disabled={!row.canRegenerate || busy}
                >
                  {row.regenerations >= row.freeRegenerationsLimit ? "Free regenerations used" : "Regenerate (free)"}
                </s-button>
                {row.canRollback && (
                  <s-button
                    tone="critical"
                    onClick={() => submit({ intent: "rollback", resultId: row.id }, "rollback")}
                    disabled={busy}
                    {...(busy && lastIntent === "rollback" ? { loading: true } : {})}
                  >
                    Roll back published image
                  </s-button>
                )}
              </s-stack>
              {!row.canApprove && row.approveBlockReason && !row.error && (
                <s-paragraph>Approve unavailable: {row.approveBlockReason}</s-paragraph>
              )}
              {row.regenerateBlockReason && row.regenerations < row.freeRegenerationsLimit && (
                <s-paragraph>Regenerate unavailable: {row.regenerateBlockReason}</s-paragraph>
              )}
              {row.publishedAt && (
                <s-paragraph>
                  Published {new Date(row.publishedAt).toLocaleString()}
                  {row.rolledBackAt ? ` · rolled back ${new Date(row.rolledBackAt).toLocaleString()}` : ""}
                </s-paragraph>
              )}
            </s-stack>
          </s-section>
        ))
      )}
    </s-page>
  );
}
