/**
 * First-install onboarding.
 *
 * Opens on the product list after a guided audit:
 *  1. Starts the catalog import (bulk query) immediately.
 *  2. While importing, shows import progress.
 *  3. As soon as products are available, picks the lowest-scoring product
 *     that has an image and generates one free text fix (mock provider, $0).
 *  4. Shows a before/after field-by-field diff.
 *  5. "Finish" marks onboarding complete and opens the product list.
 *
 * The whole flow is designed to complete within ~3 minutes of install.
 */
import { useEffect, useRef } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  Form,
  redirect,
  useFetcher,
  useLoaderData,
  useSubmit,
} from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { logger } from "../lib/logger";
import { ensureImport, startBulkImport, type ImportState } from "../lib/import/bulk";
import { thumbnailUrl, type BgImage } from "../lib/import/images";
import { runTextGenerate } from "../lib/text-fix/service";
import { trackInstall } from "../lib/analytics.server";

const POLL_INTERVAL_MS = 3000;

type OnboardStep = "importing" | "generating" | "review" | "done";

type ProductPick = {
  id: string;
  title: string;
  handle: string;
  score: number;
  imageUrl: string | null;
};

type FixField = {
  id: string;
  field: string;
  label: string;
  originalText: string;
  proposedText: string;
  flags: Array<{ code: string; term: string; message: string }>;
  status: string;
};

type FixResult = {
  batchId: string;
  fixId: string;
  productId: string;
  productTitle: string;
  fields: FixField[];
};

type LoaderData = {
  shop: string;
  step: OnboardStep;
  importState: ImportState;
  products: ProductPick[];
  fix: FixResult | null;
  onboarded: boolean;
};

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  // Already onboarded: send them to the product list.
  let existing = await db.shopOnboarding.findUnique({ where: { shop } });
  if (!existing) {
    // First visit = install. Create the onboarding row and track it.
    existing = await db.shopOnboarding.create({
      data: { shop, completed: false },
    });
    await trackInstall(shop);
    logger.info("onboarding started (install tracked)", { shop });
  }
  if (existing.completed) {
    throw redirect("/app");
  }

  const importState = await ensureImport(shop, admin);

  // Products already scored by the import (scoring happens in upsertScoredProduct).
  const products = await db.product.findMany({
    where: { shop, imageCount: { gt: 0 } },
    orderBy: { score: "asc" },
    take: 5,
  });

  const productPicks: ProductPick[] = products.map((p) => {
    const images = (p.images as unknown as BgImage[]) ?? [];
    return {
      id: p.id,
      title: p.title,
      handle: p.handle,
      score: p.score,
      imageUrl: images[0] ? thumbnailUrl(images[0].url, 128) : null,
    };
  });

  // Existing in-progress fix for this shop (resume after refresh).
  const existingFix = await db.textFix.findFirst({
    where: { shop, batch: { status: { in: ["generating", "review", "publishing", "published"] } } },
    orderBy: { createdAt: "desc" },
    include: { fields: true },
  });

  let fix: FixResult | null = null;
  if (existingFix) {
    fix = {
      batchId: existingFix.batchId,
      fixId: existingFix.id,
      productId: existingFix.productId,
      productTitle: existingFix.productTitle,
      fields: (existingFix.fields as Array<{ id: string; field: string; originalValue: unknown; proposedValue: unknown; flags: unknown; status: string }>).map((f) => ({
        id: f.id,
        field: f.field,
        label: f.field.charAt(0).toUpperCase() + f.field.slice(1),
        originalText: Array.isArray(f.originalValue) ? f.originalValue.join(", ") : String(f.originalValue ?? ""),
        proposedText: Array.isArray(f.proposedValue) ? f.proposedValue.join(", ") : String(f.proposedValue ?? ""),
        flags: (Array.isArray(f.flags) ? f.flags : []).map((fl: unknown) => ({
          code: (fl as { code?: string })?.code ?? "unknown",
          term: (fl as { term?: string })?.term ?? "",
          message: (fl as { message?: string })?.message ?? "",
        })),
        status: f.status,
      })),
    };
  }

  let step: OnboardStep = "importing";
  if (fix?.fields.some((f) => f.status === "proposed" || f.status === "approved")) {
    step = "review";
  } else if (fix) {
    step = "generating";
  } else if (productPicks.length > 0) {
    step = "importing"; // products ready, offer to generate
  }

  return {
    shop,
    step,
    importState,
    products: productPicks,
    fix,
    onboarded: !!existing?.completed,
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (intent === "startImport") {
    const last = await db.importRun.findFirst({ where: { shop }, orderBy: { startedAt: "desc" } });
    const active = last ? ["running", "processing", "enriching"].includes(last.status) : false;
    if (!active) {
      await startBulkImport(shop, admin);
      logger.info("onboarding import started", { shop });
    }
    return null;
  }

  if (intent === "generateFix") {
    // Pick the lowest-scoring product with an image.
    const product = await db.product.findFirst({
      where: { shop, imageCount: { gt: 0 } },
      orderBy: { score: "asc" },
    });
    if (!product) {
      return { ok: false, error: "No products with images found to fix." };
    }

    // Create a one-product batch and run generation synchronously.
    const batch = await db.textFixBatch.create({
      data: { shop, brandTone: "professional" },
    });
    const snapshot = {
      title: product.title,
      description: product.description,
      productType: product.productType,
      vendor: product.vendor,
      tags: product.tags,
      seoTitle: product.seoTitle,
      seoDescription: product.seoDescription,
      media: ((product.images as unknown as Array<{ url: string; alt: string | null }>) ?? []).map((im) => ({
        id: "",
        url: im.url,
        alt: im.alt,
      })),
      sourceUpdatedAt: (product.sourceUpdatedAt ?? new Date(0)).toISOString(),
    };
    const fix = await db.textFix.create({
      data: {
        shop,
        batchId: batch.id,
        productId: product.id,
        productTitle: product.title,
        handle: product.handle,
        status: "queued",
        sourceSnapshot: snapshot as unknown as Parameters<typeof db.textFix.create>[0]["data"]["sourceSnapshot"],
        sourceUpdatedAt: product.sourceUpdatedAt,
      },
    });

    try {
      await runTextGenerate({ db, admin }, { shop, fixId: fix.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("onboarding fix generation failed", { shop, fixId: fix.id, error: message });
      await db.textFix.update({
        where: { id: fix.id },
        data: { status: "failed", failureStage: "generate", error: message.slice(0, 2000) },
      });
      return { ok: false, error: message };
    }

    return redirect(`/app/onboard`);
  }

  if (intent === "complete") {
    await db.shopOnboarding.upsert({
      where: { shop },
      create: { shop, completed: true, completedAt: new Date() },
      update: { completed: true, completedAt: new Date(), updatedAt: new Date() },
    });
    logger.info("onboarding completed", { shop });
    throw redirect("/app");
  }

  return null;
}

const STEP_TONE: Record<OnboardStep, "info" | "success" | "warning"> = {
  importing: "info",
  generating: "info",
  review: "success",
  done: "success",
};

const STEP_LABEL: Record<OnboardStep, string> = {
  importing: "Importing your catalog",
  generating: "Generating your first fix",
  review: "Review your free fix",
  done: "All set",
};

function fieldLabel(field: string): string {
  const labels: Record<string, string> = {
    title: "Title",
    description: "Description",
    seoTitle: "SEO title",
    seoDescription: "SEO description",
    altText: "Image alt text",
    productType: "Product type",
    vendor: "Vendor",
    tags: "Tags",
  };
  return labels[field] ?? field;
}

export default function Onboarding() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof loader>();
  const submit = useSubmit();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const busy = fetcher.state !== "idle";
  const importState = fetcher.data?.importState ?? data.importState;
  const products = fetcher.data?.products ?? data.products;
  const fix = fetcher.data?.fix ?? data.fix;
  const step = fetcher.data?.step ?? data.step;

  // Poll while importing so the merchant sees progress without refreshing.
  useEffect(() => {
    if (step !== "importing") return;
    timer.current = setInterval(() => {
      fetcher.load(`/app/onboard`);
    }, POLL_INTERVAL_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [step, fetcher]);

  const startImport = () => {
    submit({ intent: "startImport" }, { method: "post" });
  };

  const generateFix = () => {
    submit({ intent: "generateFix" }, { method: "post" });
  };

  const finish = () => {
    submit({ intent: "complete" }, { method: "post" });
  };

  const importing = ["running", "processing", "enriching"].includes(importState.status);
  const productsReady = products.length > 0;
  const best = products[0];

  return (
    <s-page heading="Welcome to Catalog Fixer">
      <s-banner tone={STEP_TONE[step]} heading={STEP_LABEL[step]}>
        <s-paragraph>
          {step === "importing"
            ? "We're importing your Shopify catalog and scoring each listing so you can see what to improve."
            : step === "generating"
              ? "We're generating one free text fix for your lowest-scoring product. This won't publish anything."
              : step === "review"
                ? "Review the suggested changes below. Nothing is published until you approve it."
                : "You're all set. Open your product list to keep fixing listings."}
        </s-paragraph>
      </s-banner>

      {step === "importing" && (
        <s-section heading="Catalog import">
          <s-paragraph>
            The import reads your products via Shopify&apos;s bulk API (read-only) and scores each listing for
            title, description, SEO, images, and more. This usually takes a minute or two.
          </s-paragraph>
          <s-stack direction="inline" gap="base">
            <s-button
              variant="primary"
              onClick={startImport}
              disabled={busy || importing}
              {...(busy || importing ? { loading: true } : {})}
            >
              {importing ? "Importing…" : "Start import"}
            </s-button>
          </s-stack>
          {importing && (
            <s-paragraph color="subdued" fontSize="small-100">
              {importState.status === "running" && `Shopify is preparing your data (${importState.objectCount} objects so far).`}
              {importState.status === "processing" && `Downloading and scoring products (${importState.imported} so far).`}
              {importState.status === "enriching" && `Refining image analysis (${importState.pendingAnalysis} remaining).`}
            </s-paragraph>
          )}
          {productsReady && (
            <s-banner tone="info" heading="Catalog ready">
              <s-paragraph>
                {products.length} product{products.length === 1 ? "" : "s"} imported and scored. Generate a free fix for
                your lowest-scoring product.
              </s-paragraph>
            </s-banner>
          )}
          {!importing && !productsReady && (
            <s-paragraph color="subdued">No products found yet. Start the import to begin.</s-paragraph>
          )}
        </s-section>
      )}

      {step === "generating" && best && (
        <s-section heading="Generating your free fix">
          <s-paragraph>
            We&apos;re improving the listing for <strong>{best.title}</strong>. Only product data and image alt text are
            used — nothing is published to Shopify yet.
          </s-paragraph>
          <s-stack direction="inline" gap="base">
            <s-button variant="secondary" onClick={generateFix} disabled={busy}>
              Generate fix
            </s-button>
          </s-stack>
        </s-section>
      )}

      {step === "review" && fix && best && (
        <s-section heading={`Free fix for ${best.title}`}>
          <s-paragraph>
            Suggested improvements for <strong>{best.title}</strong> (score {best.score}). Review each field — you can
            approve, edit, or reject before anything is published.
          </s-paragraph>
          {best.imageUrl && <s-thumbnail src={best.imageUrl} alt={best.title} size="small" loading="lazy" />}
          <Form method="post">
            <input type="hidden" name="intent" value="approveFix" />
            {fix.fields.map((field) => (
              <s-stack key={field.id} direction="block" gap="base" padding="base" border="base">
                <s-stack direction="inline" gap="base" alignItems="center">
                  <s-text type="strong">{fieldLabel(field.field)}</s-text>
                  <s-badge tone={field.status === "proposed" ? "warning" : "success"}>
                    {field.status.charAt(0).toUpperCase() + field.status.slice(1)}
                  </s-badge>
                </s-stack>
                <s-stack direction="inline" gap="base">
                  <s-stack direction="block" gap="base">
                    <s-text color="subdued" fontSize="small-100">Current</s-text>
                    <s-stack padding="base" border="base">
                      <s-text>{field.originalText || "(empty)"}</s-text>
                    </s-stack>
                  </s-stack>
                  <s-stack direction="block" gap="base">
                    <s-text color="subdued" fontSize="small-100">Suggested</s-text>
                    <s-text-area
                      name={`field-${field.id}`}
                      label={fieldLabel(field.field)}
                      labelAccessibilityVisibility="exclusive"
                      rows={2}
                      defaultValue={field.proposedText}
                    />
                  </s-stack>
                </s-stack>
                {field.flags.length > 0 && (
                  <s-banner tone="warning" heading="Check before approving">
                    <s-paragraph>
                      {field.flags.map((fl) => `${fl.term}: ${fl.message}`).join(" ")}
                    </s-paragraph>
                  </s-banner>
                )}
              </s-stack>
            ))}
            <s-stack direction="inline" gap="base">
              <s-button variant="primary" type="submit" disabled={busy}>
                Approve and publish
              </s-button>
              <s-button variant="secondary" onClick={finish} disabled={busy}>
                Skip for now
              </s-button>
            </s-stack>
          </Form>
        </s-section>
      )}

      {step === "done" && (
        <s-section heading="Onboarding complete">
          <s-paragraph>
            Your catalog is imported and scored. Open the product list to select listings and generate fixes. Nothing
            is published without your approval.
          </s-paragraph>
          <s-stack direction="inline" gap="base">
            <s-button variant="primary" onClick={finish}>
              Open product list
            </s-button>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
