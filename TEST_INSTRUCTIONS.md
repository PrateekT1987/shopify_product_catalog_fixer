# Catalog Fixer — Test Instructions (for App Store Review)

These instructions let a Shopify App Store reviewer verify the app end to end in a development store.

## Prerequisites

1. A Shopify Partner account and a development store
2. The app linked via `shopify app config link` to your Partner app
3. `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` set in `.env`
4. `DATABASE_URL` pointing to a Postgres database (local `docker compose up -d postgres` works)
5. Bulk queries enabled for the app (Shopify Dev Dashboard → Apps → Settings → Access requests → Enable bulk queries)

## Local setup

```bash
npm install
cp .env.example .env
# Fill in SHOPIFY_API_KEY, SHOPIFY_API_SECRET, SHOPIFY_APP_URL
npx prisma generate
npx prisma migrate dev
npm run storage:init
npm run dev   # opens the tunnel URL
```

Open the tunnel URL and install the app on your development store.

## Test 1: First-install onboarding completes within ~3 minutes

1. Install the app on a fresh development store
2. You are redirected to `/app/onboard` (Welcome to Catalog Fixer)
3. Click "Start import" — the catalog import begins
4. While importing, you see progress (Shopify preparing data → downloading/scoring → refining image analysis)
5. As soon as products with images are available, click "Generate fix"
6. You see a before/after field-by-field diff for your lowest-scoring product
7. Click "Skip for now" or "Approve and publish"
8. Click "Open product list" — you land on `/app` (the catalog list)

Expected: onboarding completes in under 3 minutes for a typical development-store catalog.

## Test 2: Catalog audit and scoring

1. From `/app`, confirm your products are listed with score and issue count
2. Expand a row to see the human-readable reason for each issue (e.g. "thin title", "missing alt text")
3. Use filters (score band, issue dimension, status) and search to find weak listings
4. Sort by "Worst score first" to see the lowest-scoring products first

Expected: products are scored 0–100 and issues are listed with reasons.

## Test 3: Generate and review a text fix (nothing publishes without approval)

1. Select one or more products using the checkboxes
2. Click "Fix text for N selected"
3. You land on `/app/text/<batch-id>` (Review your text fixes)
4. For each field (title, description, SEO title, SEO description, alt text, product type, vendor, tags), review the suggested change
5. Edit a field's suggestion, or click "Reject" to discard it, or "Approve" to keep it
6. Confirm nothing has changed on your Shopify product yet (check the product in Shopify admin)

Expected: suggested changes are editable; rejected fields are never published.

## Test 4: Publish approved changes (explicit approval required)

1. On the batch review page, confirm at least one field is approved
2. Click "Publish approved fields"
3. Check the product in Shopify admin — the approved fields are updated
4. Confirm prices, inventory, and the URL handle are unchanged

Expected: only approved fields are written to Shopify; handle/price/inventory are never touched.

## Test 5: One-click rollback

1. On the batch page (`/app/text/<batch-id>`), click "Roll back published changes"
2. Check the product in Shopify admin — the published fields are restored to their original values
3. Confirm the rollback is recorded (batch status shows "rolled back")

Expected: published changes are reverted to the original snapshot; fields changed after publishing are marked as conflicts and left untouched.

## Test 6: Billing (accept / upgrade / downgrade)

1. Go to `/app/settings`
2. Choose a paid plan (Starter, Growth, or Pro)
3. You are redirected to Shopify's confirmation page — accept or decline
4. If you accept, your plan is active and your monthly allowance is updated
5. Downgrade to Free — your remaining credits stay until the end of the month, then the Free allowance applies

Expected: plan changes flow through Shopify's billing confirmation page; no charges without your acceptance.

## Test 7: Webhook handling (uninstall)

1. Uninstall the app from your development store
2. Confirm the app responds to the `app/uninstalled` webhook (check server logs: "webhook received", "webhook processed")
3. Reinstall the app — you start on the Free plan and see onboarding again

Expected: uninstall is handled cleanly; reinstall restarts onboarding.

## Test 8: Load (optional, for large catalogs)

```bash
DATABASE_URL=<your-db> npm run load-test:text
```

Expected: 2,000 products processed at ~60 products/s, p99 under 1 second, zero errors.

## What the reviewer should NOT see

- No prices, inventory, or URL handles being written
- No publishing without an explicit "Approve" / "Publish" click
- No invented materials, ingredients, certifications, health claims, or SKUs (flagged if present)
- No app data leaking between shops (every action is shop-scoped)

## Troubleshooting

| Problem | Likely cause | Fix |
|---------|-------------|-----|
| Import never starts | Bulk queries not enabled | Enable bulk queries in Dev Dashboard |
| Import stays "running" | Large catalog; wait and refresh | Poll continues automatically; refresh the page |
| Generate fix returns an error | No product with an image | Add a product with an image to the dev store |
| Publish fails | Shopify API error | Check the error banner; retry after fixing the issue |
