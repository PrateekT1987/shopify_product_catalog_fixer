import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { planUsage } from "../lib/text-fix/plan";
import { getTextBoss, enqueueTextJob } from "../lib/text-fix/queue";
import {
  decideTextField,
  publishTextFixBatch,
  rollbackTextFixBatch,
} from "../lib/text-fix/service";
import {
  FIELD_LABELS,
  FIX_STATUS_LABELS,
  FIELD_STATUS_LABELS,
  type TextField,
} from "../lib/text-fix/constants";
import { FLAG_CODE_LABELS, type GuardrailFlag } from "../lib/ai/guardrails";
import { thumbnailUrl } from "../lib/thumbnail";

type FlagView = { code: GuardrailFlag["code"]; term: string; message: string };

type FieldRow = {
  id: string;
  field: TextField;
  label: string;
  mediaUrl: string | null;
  originalText: string;
  proposedText: string;
  flags: FlagView[];
  flagsAcknowledged: boolean;
  status: string;
  error: string | null;
  edited: boolean;
};

type FixRow = {
  id: string;
  productId: string;
  productTitle: string;
  handle: string;
  status: string;
  error: string | null;
  failureStage: string | null;
  fields: FieldRow[];
  approvedCount: number;
};

type LoaderData = {
  batch: {
    id: string;
    status: string;
    brandTone: string;
    createdAt: string;
    rolledBackAt: string | null;
  };
  fixes: FixRow[];
  usage: { plan: string; cap: number; used: number; remaining: number; period: string };
  counts: { approved: number; proposed: number; published: number; failed: number };
};

function valueToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

export async function loader({ request, params }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const batchId = String(params.batchId ?? "");

  const batch = await db.textFixBatch.findFirst({ where: { id: batchId, shop } });
  if (!batch) throw new Response("Batch not found", { status: 404 });

  const fixes = await db.textFix.findMany({ where: { shop, batchId }, orderBy: { createdAt: "asc" } });
  const [fieldRows, usage] = await Promise.all([
    db.textFieldSuggestion.findMany({
      where: { shop, textFixId: { in: fixes.map((f) => f.id) } },
      orderBy: [{ textFixId: "asc" }, { createdAt: "asc" }],
    }),
    planUsage(shop),
  ]);

  const byFix = new Map<string, FieldRow[]>();
  let approved = 0;
  let proposed = 0;
  let published = 0;
  for (const row of fieldRows) {
    const field = row.field as TextField;
    const list = byFix.get(row.textFixId) ?? [];
    list.push({
      id: row.id,
      field,
      label: FIELD_LABELS[field] ?? field,
      mediaUrl: row.mediaUrl,
      originalText: valueToText(row.originalValue),
      proposedText: valueToText(row.proposedValue),
      flags: (Array.isArray(row.flags) ? (row.flags as FlagView[]) : []).filter((f) => f && typeof f.term === "string"),
      flagsAcknowledged: row.flagsAcknowledged,
      status: row.status,
      error: row.error,
      edited: row.editedAt !== null,
    });
    byFix.set(row.textFixId, list);
    if (row.status === "approved") approved++;
    if (row.status === "proposed") proposed++;
    if (row.status === "published") published++;
  }

  return {
    batch: {
      id: batch.id,
      status: batch.status,
      brandTone: batch.brandTone,
      createdAt: batch.createdAt.toISOString(),
      rolledBackAt: batch.rolledBackAt ? batch.rolledBackAt.toISOString() : null,
    },
    fixes: fixes.map((fix) => ({
      id: fix.id,
      productId: fix.productId,
      productTitle: fix.productTitle,
      handle: fix.handle,
      status: fix.status,
      error: fix.error,
      failureStage: fix.failureStage,
      fields: byFix.get(fix.id) ?? [],
      approvedCount: (byFix.get(fix.id) ?? []).filter((f) => f.status === "approved").length,
    })),
    usage,
    counts: {
      approved,
      proposed,
      published,
      failed: fixes.filter((f) => f.status === "failed").length,
    },
  };
}

type ActionResult = { ok: boolean; message?: string; error?: string };

export async function action({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  try {
    if (intent === "decide") {
      const decision = String(form.get("decision") ?? "");
      if (decision !== "approve" && decision !== "reject") return { ok: false, error: "Unknown decision." };
      return await decideTextField({ db }, shop, {
        fixId: String(form.get("fixId") ?? ""),
        fieldId: String(form.get("fieldId") ?? ""),
        decision,
        editedValue: form.has("editedValue") ? String(form.get("editedValue")) : null,
        acknowledgeFlags: form.get("acknowledgeFlags") === "true",
      });
    }
    if (intent === "publish") {
      const batchId = String(form.get("batchId") ?? "");
      const boss = await getTextBoss();
      return await publishTextFixBatch(
        { db, enqueue: (fixId) => enqueueTextJob(boss, "publish", { shop, fixId }) },
        shop,
        batchId,
      );
    }
    if (intent === "rollback") {
      const batchId = String(form.get("batchId") ?? "");
      return await rollbackTextFixBatch({ db, admin }, shop, batchId);
    }
    return { ok: false, error: "Unknown action." };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    logger.error("text fix action failed", { shop, intent, error: message });
    return { ok: false, error: message };
  }
}

const FIX_TONE: Record<string, "success" | "critical" | "info" | "caution" | "warning" | "neutral"> = {
  queued: "info",
  generating: "info",
  needs_review: "warning",
  queued_publish: "info",
  publishing: "info",
  published: "success",
  partially_published: "warning",
  failed: "critical",
  rolled_back: "neutral",
  partially_rolled_back: "warning",
};

const FIELD_TONE: Record<string, "success" | "critical" | "info" | "caution" | "warning" | "neutral"> = {
  unchanged: "neutral",
  proposed: "caution",
  approved: "info",
  rejected: "critical",
  published: "success",
  rolled_back: "neutral",
  rollback_conflict: "warning",
};

function textAreaRows(field: TextField): number {
  if (field === "description") return 5;
  if (field === "seoDescription" || field === "altText") return 2;
  return 1;
}

export default function TextBatchPage() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof loader>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const actionData =
    fetcher.data && "ok" in fetcher.data ? (fetcher.data as unknown as ActionResult) : undefined;
  const busy = fetcher.state !== "idle";
  const anyProcessing = data.fixes.some((f) =>
    ["queued", "generating", "queued_publish", "publishing"].includes(f.status),
  );
  const anyPublished = data.fixes.some((f) => ["published", "partially_published"].includes(f.status)) || data.counts.published > 0;
  const rolledBack = data.batch.rolledBackAt !== null;

  const decide = (fixId: string, field: FieldRow, decision: "approve" | "reject") => {
    const payload: Record<string, string> = {
      intent: "decide",
      fixId,
      fieldId: field.id,
      decision,
    };
    if (decision === "approve") {
      payload.editedValue = drafts[field.id] ?? field.proposedText;
      if (field.flags.length > 0) payload.acknowledgeFlags = "true";
    }
    fetcher.submit(payload, { method: "post" });
  };

  const batchAction = (intent: "publish" | "rollback") => {
    fetcher.submit({ intent, batchId: data.batch.id }, { method: "post" });
  };

  return (
    <s-page heading="Text fix review">
      <s-stack slot="aside" direction="block" gap="base">
        <s-badge tone="info">{data.batch.brandTone} tone</s-badge>
        <s-text color="subdued" fontSize="small-100">
          Plan: {data.usage.plan} — {data.usage.used}/{data.usage.cap} fixes used ({data.usage.period})
        </s-text>
      </s-stack>

      {actionData && !actionData.ok && actionData.error && (
        <s-banner tone="critical" heading="Action failed">
          <s-paragraph>{actionData.error}</s-paragraph>
        </s-banner>
      )}
      {actionData && actionData.ok && actionData.message && (
        <s-banner tone="success" heading="Done">
          <s-paragraph>{actionData.message}</s-paragraph>
        </s-banner>
      )}

      <s-banner tone="info" heading="Nothing is published automatically">
        <s-paragraph>
          Review each field below, edit or reject it, then publish. Suggestions come only from product data and image alt
          text; anything that looks like an invented material, ingredient, certification, health claim or SKU is flagged
          for you to verify. Prices, inventory and URL handles are never touched.
        </s-paragraph>
      </s-banner>

      <s-stack direction="inline" gap="base">
        <s-badge tone={FIX_TONE[data.batch.status] ?? "info"}>{data.batch.status.replace(/_/g, " ")}</s-badge>
        <s-badge tone="info">Approved fields: {data.counts.approved}</s-badge>
        <s-badge tone="caution">Awaiting review: {data.counts.proposed}</s-badge>
        <s-badge tone="success">Published: {data.counts.published}</s-badge>
        <s-badge tone={data.counts.failed > 0 ? "critical" : "info"}>Failed products: {data.counts.failed}</s-badge>
      </s-stack>

      <s-stack direction="inline" gap="base">
        <s-button
          variant="primary"
          onClick={() => batchAction("publish")}
          disabled={busy || anyProcessing || rolledBack || data.counts.approved === 0}
          {...(busy ? { loading: true } : {})}
        >
          Publish approved fields ({data.counts.approved})
        </s-button>
        <s-button
          variant="secondary"
          onClick={() => batchAction("rollback")}
          disabled={busy || anyProcessing || !anyPublished || rolledBack}
        >
          Roll back published changes
        </s-button>
      </s-stack>

      {data.fixes.map((fix) => (
        <s-section key={fix.id} heading={`${fix.productTitle} — ${FIX_STATUS_LABELS[fix.status] ?? fix.status}`}>
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-badge tone={FIX_TONE[fix.status] ?? "info"}>{FIX_STATUS_LABELS[fix.status] ?? fix.status}</s-badge>
            <s-text color="subdued" fontSize="small-100">{fix.handle}</s-text>
            {fix.failureStage && <s-badge tone="critical">failed at {fix.failureStage}</s-badge>}
          </s-stack>

          {fix.error && (
            <s-banner tone={fix.status === "failed" ? "critical" : "warning"} heading="Per-product issue">
              <s-paragraph>{fix.error}</s-paragraph>
            </s-banner>
          )}

          {fix.fields.length === 0 && (
            <s-paragraph color="subdued">
              {["queued", "generating"].includes(fix.status)
                ? "Suggestions are still being generated…"
                : "No field changes were proposed for this product."}
            </s-paragraph>
          )}

          {fix.fields.map((field) => {
            const decided = ["approved", "rejected"].includes(field.status);
            const isPublished = field.status === "published";
            const isRolled = ["rolled_back", "rollback_conflict"].includes(field.status);
            const editable = !isPublished && !isRolled;
            return (
              <s-stack key={field.id} direction="block" gap="base">
                <s-stack direction="inline" gap="base" alignItems="center">
                  <s-text type="strong">{field.label}</s-text>
                  <s-badge tone={FIELD_TONE[field.status] ?? "info"}>{FIELD_STATUS_LABELS[field.status] ?? field.status}</s-badge>
                  {field.edited && <s-badge tone="neutral">edited by you</s-badge>}
                  {field.mediaUrl && (
                    <s-thumbnail src={thumbnailUrl(field.mediaUrl, 64)} alt={field.label} size="small" loading="lazy" />
                  )}
                </s-stack>

                <s-stack direction="inline" gap="base" alignItems="start">
                  <s-stack direction="block" gap="base">
                    <s-text color="subdued" fontSize="small-100">Current in Shopify</s-text>
                    <s-stack padding="base">
                      <s-text>{field.originalText || "(empty)"}</s-text>
                    </s-stack>
                  </s-stack>
                  <s-stack direction="block" gap="base">
                    <s-text color="subdued" fontSize="small-100">Proposed{editable ? " (editable)" : ""}</s-text>
                    <s-text-area
                      label={`Proposed ${field.label}`}
                      labelAccessibilityVisibility="exclusive"
                      rows={textAreaRows(field.field)}
                      disabled={!editable}
                      value={drafts[field.id] ?? field.proposedText}
                      onInput={(event: Event & { currentTarget: { value: string } }) =>
                        setDrafts((prev) => ({ ...prev, [field.id]: event.currentTarget.value }))
                      }
                    />
                  </s-stack>
                </s-stack>

                {field.flags.length > 0 && (
                  <s-banner tone="warning" heading="Check before approving">
                    <s-stack direction="block" gap="base">
                      {field.flags.map((flag, index) => (
                        <s-text key={`${flag.term}-${index}`} fontSize="small-100">
                          {`${FLAG_CODE_LABELS[flag.code]}: "${flag.term}" — ${flag.message}`}
                        </s-text>
                      ))}
                      <s-text color="subdued" fontSize="small-100">
                        Approving confirms you have verified these claims yourself.
                      </s-text>
                    </s-stack>
                  </s-banner>
                )}

                {field.error && (
                  <s-banner tone="warning" heading="Field note">
                    <s-paragraph>{field.error}</s-paragraph>
                  </s-banner>
                )}

                {editable && (
                  <s-stack direction="inline" gap="base">
                    <s-button
                      disabled={busy || field.status === "unchanged"}
                      onClick={() => decide(fix.id, field, "approve")}
                    >
                      {decided ? "Update approval" : "Approve"}
                    </s-button>
                    <s-button
                      variant="tertiary"
                      disabled={busy || field.status === "unchanged"}
                      onClick={() => decide(fix.id, field, "reject")}
                    >
                      Reject
                    </s-button>
                  </s-stack>
                )}
              </s-stack>
            );
          })}
        </s-section>
      ))}
    </s-page>
  );
}
