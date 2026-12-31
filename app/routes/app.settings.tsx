import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { authenticate } from "../shopify.server";
import { logger } from "../lib/logger";
import { getBrandTone, saveBrandTone, validateBrandTone } from "../lib/brand-tone";
import { ensureCredits } from "../lib/credits";
import { planUsage } from "../lib/text-fix/plan";
import {
  billingView,
  choosePlan,
  downgradeToFree,
  reconcileSubscription,
  type BillingActionResult,
  type BillingLike,
} from "../lib/billing/service";
import {
  ALL_PLANS,
  BRAND_TONES,
  BRAND_TONE_LABELS,
  CUSTOM_INSTRUCTIONS_MAX,
  PAID_PLANS,
  PLANS,
  type BrandToneKey,
  type PaidPlanKey,
} from "../lib/text-fix/constants-billing";

type LoaderData = {
  tone: BrandToneKey;
  customInstructions: string | null;
  subscription: { plan: string; status: string; subscriptionId: string | null };
  effectivePlan: string;
  statusMessage: string | null;
  credits: { balance: number; allowance: number; plan: string };
  textUsage: { used: number; cap: number; remaining: number; period: string };
};

export async function loader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const { session, billing } = await authenticate.admin(request);
  const shop = session.shop;
  // Reconcile with Shopify on load: reinstalls and missed webhooks converge.
  await reconcileSubscription(billing as unknown as BillingLike, shop);
  const view = await billingView(shop);
  const [tone, credits, textUsage] = await Promise.all([
    getBrandTone(shop),
    ensureCredits(shop),
    planUsage(shop),
  ]);
  return {
    tone: tone.tone,
    customInstructions: tone.customInstructions,
    subscription: {
      plan: view.subscription.plan,
      status: view.subscription.status,
      subscriptionId: view.subscription.subscriptionId,
    },
    effectivePlan: view.plan,
    statusMessage: view.message,
    credits: { balance: credits.balance, allowance: credits.allowance, plan: credits.plan },
    textUsage: {
      used: textUsage.used,
      cap: textUsage.cap,
      remaining: textUsage.remaining,
      period: textUsage.period,
    },
  };
}

export async function action({ request }: ActionFunctionArgs): Promise<BillingActionResult> {
  const { session, billing } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  try {
    if (intent === "saveTone") {
      const validated = validateBrandTone({
        tone: String(form.get("tone") ?? ""),
        customInstructions: String(form.get("customInstructions") ?? ""),
      });
      if (!validated.ok) return { ok: false, error: validated.errors.join("; ") };
      await saveBrandTone(shop, validated.value);
      return { ok: true, message: "Brand tone saved. New text fixes will use it." };
    }
    if (intent === "choosePlan") {
      const plan = String(form.get("plan") ?? "");
      if (!(PAID_PLANS as readonly string[]).includes(plan)) {
        return { ok: false, error: `Unknown plan: ${plan}` };
      }
      const appUrl = process.env.SHOPIFY_APP_URL || "";
      // Throws a redirect to Shopify's confirmation page (accept/decline
      // happens there; the webhook applies the result).
      return await choosePlan(billing as unknown as BillingLike, shop, plan as PaidPlanKey, {
        ...(appUrl ? { returnUrl: `${appUrl.replace(/\/$/, "")}/app/settings` } : {}),
      });
    }
    if (intent === "downgradeFree") {
      return await downgradeToFree(billing as unknown as BillingLike, shop, { prorate: true });
    }
    return { ok: false, error: "Unknown action." };
  } catch (error) {
    if (error instanceof Response) throw error; // the billing redirect
    const message = error instanceof Error ? error.message : "Unexpected error";
    logger.error("settings action failed", { shop, intent, error: message });
    return { ok: false, error: message };
  }
}

const STATUS_TONE: Record<string, "success" | "critical" | "info" | "caution" | "warning" | "neutral"> = {
  none: "neutral",
  pending: "caution",
  active: "success",
  declined: "critical",
  cancelled: "neutral",
  expired: "warning",
  frozen: "warning",
};

export default function SettingsPage() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const isPaid = data.effectivePlan !== "free";
  const currentPlan = PLANS[data.effectivePlan as keyof typeof PLANS];

  return (
    <s-page heading="Settings">
      {actionData && !actionData.ok && (
        <s-banner tone="critical" heading="Action failed">
          <s-paragraph>{actionData.error}</s-paragraph>
        </s-banner>
      )}
      {actionData && actionData.ok && actionData.message && (
        <s-banner tone="success" heading="Done">
          <s-paragraph>{actionData.message}</s-paragraph>
        </s-banner>
      )}
      {data.statusMessage && (
        <s-banner tone="warning" heading="Plan status">
          <s-paragraph>{data.statusMessage}</s-paragraph>
        </s-banner>
      )}

      <s-section heading="Plan">
        <s-stack direction="inline" gap="base">
          <s-badge tone={STATUS_TONE[data.subscription.status] ?? "info"}>
            subscription: {data.subscription.status}
          </s-badge>
          <s-badge tone="info">current plan: {currentPlan.name}</s-badge>
          <s-badge tone={data.credits.balance > 0 ? "success" : "critical"}>
            {data.credits.balance}/{data.credits.allowance} accepted images left this month
          </s-badge>
          <s-badge tone={data.textUsage.remaining > 0 ? "success" : "critical"}>
            {data.textUsage.used}/{data.textUsage.cap} text fixes used ({data.textUsage.period})
          </s-badge>
        </s-stack>

        <s-table>
          <s-table-header-row>
            <s-table-header>Plan</s-table-header>
            <s-table-header>Price</s-table-header>
            <s-table-header>Accepted images / month</s-table-header>
            <s-table-header>Text fixes / month</s-table-header>
            <s-table-header></s-table-header>
          </s-table-header-row>
          <s-table-body>
            {ALL_PLANS.map((key) => {
              const plan = PLANS[key];
              const isCurrent = data.effectivePlan === key;
              return (
                <s-table-row key={key}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="base" alignItems="center">
                      <s-text type="strong">{plan.name}</s-text>
                      {isCurrent && <s-badge tone="success">current</s-badge>}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{plan.priceUsd === 0 ? "Free" : `$${plan.priceUsd}/month`}</s-table-cell>
                  <s-table-cell>{plan.imagesPerMonth}</s-table-cell>
                  <s-table-cell>{plan.textFixesPerMonth}</s-table-cell>
                  <s-table-cell>
                    {key === "free" ? (
                      isPaid ? (
                        <Form method="post">
                          <input type="hidden" name="intent" value="downgradeFree" />
                          <s-button type="submit" variant="secondary" disabled={busy}>
                            Downgrade to Free
                          </s-button>
                        </Form>
                      ) : (
                        <s-text color="subdued">—</s-text>
                      )
                    ) : isCurrent ? (
                      <s-text color="subdued">Active</s-text>
                    ) : (
                      <Form method="post">
                        <input type="hidden" name="intent" value="choosePlan" />
                        <input type="hidden" name="plan" value={key} />
                        <s-button type="submit" disabled={busy} {...(busy ? { loading: true } : {})}>
                          Choose {plan.name}
                        </s-button>
                      </Form>
                    )}
                  </s-table-cell>
                </s-table-row>
              );
            })}
          </s-table-body>
        </s-table>
        <s-text color="subdued" fontSize="small-100">
          Choosing a paid plan opens Shopify’s own confirmation page where you accept or decline the charge — the app
          never sees or stores card details. Upgrading takes effect immediately (your monthly image allowance is topped
          up); downgrading keeps your remaining credits until the end of the month. After a reinstall you start on the
          Free plan and can subscribe again.
        </s-text>
      </s-section>

      <s-section heading="Brand tone">
        <s-paragraph>
          The tone applies to every AI text fix (title, description, SEO fields, alt text, product type, vendor and
          tags). It is snapshotted onto each batch when it starts.
        </s-paragraph>
        <Form method="post">
          <input type="hidden" name="intent" value="saveTone" />
          <s-stack direction="block" gap="base">
            <s-select name="tone" label="Tone" value={data.tone}>
              {BRAND_TONES.map((tone) => (
                <s-option key={tone} value={tone}>
                  {BRAND_TONE_LABELS[tone]}
                </s-option>
              ))}
            </s-select>
            <s-text-area
              name="customInstructions"
              label="Extra brand instructions (optional)"
              rows={3}
              maxLength={CUSTOM_INSTRUCTIONS_MAX}
              placeholder="We speak plainly and never use exclamation marks. Always mention our free returns."
              defaultValue={data.customInstructions ?? ""}
            />
            <s-text color="subdued" fontSize="small-100">
              Instructions guide style only — the AI can never invent materials, ingredients, certifications, health
              claims or SKUs, and anything suspicious is flagged for you to verify.
            </s-text>
            <s-button type="submit" disabled={busy}>
              Save tone
            </s-button>
          </s-stack>
        </Form>
      </s-section>
    </s-page>
  );
}
