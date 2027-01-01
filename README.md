# Catalog Fixer

Embedded Shopify app that finds weak product listings (thin titles/descriptions,
missing SEO and alt text), proposes improvements behind a merchant review step,
and only ever writes to Shopify after explicit per-listing approval. Product
pixels are never regenerated (generated photo backgrounds are composited from
the untouched original pixels); originals are always kept. See `SPEC.md` for
the original spec, the photo/review sections below for the newer scope, and
`manifest.json` for the build plan.

Scaffolded from [Shopify's React Router template]
(https://github.com/Shopify/shopify-app-template-react-router) (cloned directly;
`shopify app init` needs an interactive CLI login).

## Stack

React Router 7 (`@shopify/shopify-app-react-router`), App Bridge web components
(`<s-*>` Polaris), GraphQL Admin API only (pinned `2026-10`), TypeScript,
Prisma + Postgres, Node 22.20+/24.

## Setup

    npm install -g @shopify/cli    # provides `shopify` (used by the dev script)
    docker compose up -d           # local Postgres + S3-compatible storage (s3mock)
    cp .env.example .env           # fill in SHOPIFY_API_KEY / SECRET / APP_URL
    npm install
    npx prisma generate
    npx prisma migrate dev         # applies the committed migrations (init + review/publish)
    npm run storage:init           # creates the local storage bucket (idempotent)

## Develop

    shopify app config link   # links shopify.app.toml to your Partners app
    shopify app dev           # tunnel + hot reload; open the printed URL

**One-time**: enable bulk queries for the app in the Dev Dashboard
(Apps -> Settings -> Access requests -> *Enable bulk queries*), per current
Shopify docs. The catalog import uses `bulkOperationRunQuery`; without this the
import fails with an access-denied error.

## Home screen: catalog quality list

The app's home screen lists every product with image, title, status, score and
issue count. Search (title/handle/vendor), filters (status, score band, issue
dimension), sort (worst score first by default), pagination and multi-select.
Expanding a row shows the human-readable reason for every issue. Selecting
products shows a count banner only — the review-and-approve step comes later,
and nothing is changed at this stage.

### First-install onboarding

New shops are guided through onboarding before reaching the product list:

1. The catalog import starts automatically.
2. As soon as products with images are available, the app picks the
   lowest-scoring product and generates one free text fix (mock provider, $0;
   nothing is published).
3. The merchant reviews a field-by-field before/after diff.
4. Clicking "Finish" marks onboarding complete and opens the product list.

The whole flow is designed to complete within ~3 minutes of install. Onboarding
state is tracked per shop in `ShopOnboarding`; a reinstall restarts onboarding.

### Import and sync

- First dashboard load starts a read-only **GraphQL bulk operation** importing
  all products, variants and media. The dashboard polls until it completes.
- Every Admin GraphQL call goes through `app/lib/import/graphql.ts` `gql()`,
  which is cost-aware: it reads `extensions.cost.throttleStatus` from each
  response (no fixed/hard-coded rate limit), waits before the next call when
  the live bucket cannot cover its cost, and retries THROTTLED errors and HTTP
  429s with exponential backoff + jitter while honouring `Retry-After`. Bulk
  reads use `bulkOperationRunQuery`; merchant-approved writes are issued
  individually after approval and re-read for verification.
- The JSONL result is parsed (parent/child lines with `__parentId`), scored,
  and upserted into Postgres. Catalog products that vanished are pruned.
- After the text score lands, image **background analysis** runs progressively
  (corner-color sampling of 64px CDN thumbnails, rule-based) and refines scores.
- `products/create`, `products/update`, `products/delete` webhooks keep the
  catalog current between imports (single-product fetch + rescore, shop-scoped).
- States handled: empty (never imported), importing (no data yet), partial
  import (banner + partial list), failed import (error + retry).

### Scoring (rules, not AI)

100 points minus weighted deductions; every issue carries its rule id,
severity and a reason with the actual values. Dimensions:

| Dimension | Rule (points) |
|---|---|
| images | none (30), fewer than 3 (5) |
| resolution | largest image < 800px (10), < 1600px (4) |
| background | corner-color spread dE > 25 across images (6) |
| alt_text | any image missing alt text (8) |
| title | empty/very short < 10 (10), short < 20 (5), > 70 chars (3) |
| description | empty/very short < 30 (10), thin < 100 (5) |
| seo | missing seo title (5), missing seo description (5) |
| type | no product type (3) |
| vendor | no vendor (2) |
| tags | no tags (2) |
| sku | any variant missing SKU (4) |

Scores map to badges: 90+ success, 70+ info, 50+ caution, below critical.

## Photo pipeline (queued jobs)

Fixes weak product photos **without regenerating product pixels**: the product
is segmented, a generated background is placed behind it, and the product's RGB
is resampled from the original image only. Outputs stay in app storage until a
merchant explicitly approves one on the Review screen; nothing is ever
auto-published.

### Stages

Each image runs through six queued stages, each a pg-boss job with its own
singleton key (`<stage>:<resultId>`), so retries, duplicate enqueues and worker
restarts cannot run the same stage twice concurrently:

| Stage | Queue | Work | Cost entry |
|---|---|---|---|
| ingest | `photo_ingest` | Download (30 s timeout, 25 MB cap), sha256 hash, store original bytes untouched at `originals/{shop}/{hash}.{ext}`, upsert `ImageAsset` + `ImageResult` | $0 |
| segment | `photo_segment` | ONNX U²-Net / ISNet or heuristic mask; cache `mask:v1:{shop}:{model}:{hash}` | $0 |
| background | `photo_background` | Background provider using style text only (no product pixels); cache `background:v1:{shop}:{provider}:{aspect}:{styleSignature}` | provider cost |
| composite | `photo_composite` | Resample original pixels + mask feather + contact shadow over cover-cropped background; cache `composite:v1:...` | $0 |
| verify | `photo_verify` | Verification module: cutout, framing/crop, proportions, aspect, colour/detail and optional OCR; returns pass / review / fail | $0 |
| store | `photo_store` | Write `results/{shop}/{resultId}/final.png` + `manifest.json` | $0 |

- **Idempotent & resumable**: `ImageResult.stage` is the furthest completed
  stage. Re-enqueuing a finished image is a no-op; a crashed or interrupted run
  resumes from the next incomplete stage (workers call `resumeIncomplete()` on
  start unless `PIPELINE_RESUME_ON_START=false`; the Styles page has a resume
  button with or without failed runs). Every cached stage is skipped on retry.
- **Caching**: masks keyed by image hash + segmenter, backgrounds by provider +
  aspect + style settings, composites by all of the above + image hash. All
  cache keys and objects are scoped per shop and written under immutable
  content-addressed keys. Identical image bytes on two product URLs share one
  asset and result per style. Regenerating a result increments its variation
  counter and adds `:r{n}` to the background/composite cache key and seed so
  the new attempt cannot reuse the old background (the product mask is kept).
- **Rate limiting**: segmentation and background AI calls (cache misses only)
  consume a per-shop token from a Postgres bucket (`RATE_LIMIT_PER_SHOP_PER_MINUTE`,
  default 10/min). A denied call returns a deferred job delayed until the
  window resets instead of failing or burning a retry.
- **Retries**: failures are retried at most 2 times (3 attempts total, with
  exponential backoff via pg-boss). Permanent failures (HTTP 4xx, bad image,
  verification failure) mark the run `failed` at `failedStage` immediately, or
  `needs_review` when the verifier asks for a human look (never auto-stored);
  the plain-language reason is kept in `error` and `checks`. Transient failures
  exhaust retries and then mark the stage failed.
- **Cost ledger**: every stage writes one `CostLedger` row per
  `result:stage:attempt` (unique key; retries never double-count); the
  declared provider cost is rolled into `ImageResult.costUsd`. The Styles page
  shows per-shop totals and recent jobs.
- **Verification** (`app/lib/photo/verification/`, independent module): every
  composite gets a three-way verdict — **pass**, **review** (a person should
  look before it is used) or **fail** — plus a plain-language reason. Checks:
  cutout sanity (mask area, largest component), framing (product pixels on the
  canvas border, compared against the generated background with contact-shadow
  exclusion), proportions (rendered silhouette width-to-height vs the original
  mask, catching stretching/clipping), aspect ratio, colour fidelity (mean Lab
  ΔE over the eroded product core), pixel detail (fraction of core pixels
  changed, catching edited labels even without OCR), and optional OCR label-text
  comparison (`OCR_ENABLED=true`; skipped when off). Thresholds live in
  `thresholds.ts` and are tuned on a deterministic labelled fixture set
  (`dataset.ts`: 6 good composites plus mild/moderate/severe damage for cropped
  edge, changed label, colour shift and stretched product). `npm run tune:verify`
  re-derives the thresholds, writes `tuning-report.json`, and the test suite
  asserts the committed thresholds match the tuner and that no damaged fixture
  ever passes (good → pass; mild damage → review; stronger damage → fail).

### Brand styles and collections

The **Photo styles** page (`/app/styles`) saves named brand styles (background
prompt, lighting prompt, margin 0–45%, aspect ratio 1:1, 4:5, 5:4, 3:4, 4:3,
16:9, 9:16) per shop and lists them. Choosing a collection enqueues the style
for every unique product image in it via a read-only paginated GraphQL
collection query — generating previews only. Re-applying the same style is
idempotent (singleton ingest keys); changing the style settings produces new
cache keys and new outputs.

### Review, publish, rollback, credits

The **Review** page (`/app/review`) lists generated images newest first with a
before preview (the untouched original) and after preview (the generated
composite), the verification verdict, plain-language reason and every check
result. Nothing is written to Shopify without an explicit merchant action.

- **Approve & publish** — a merchant may approve a `stored` image that passed
  verification, or individually approve a `needs_review` (`review` verdict)
  image after looking at it. A `fail` verdict can never be approved
  individually or in bulk. Publishing:
  1. re-reads the live product from Shopify (`updatedAt`, media IDs/URLs,
     variant image links),
  2. checks the result's recorded product baseline against the live
     `updatedAt` and that the original image is still on the product,
  3. appends one image via `stagedUploadsCreate` → multipart POST →
     `productCreateMedia`. Existing media are never edited or deleted, so
     original media, media order and variant image links are preserved; the new
     image is appended at the end,
  4. re-reads the product and verifies those invariants; if anything broke it
     removes the new media automatically, refunds the credit and reports the
     problem.
- **Products edited in Shopify after import** — if `product.updatedAt` differs
  from the result's baseline, the approval is blocked without charging a
  credit. The catalog entry is refreshed from Shopify (`sourceUpdatedAt`, title,
  etc.), sibling pending images for that product are flagged, and the merchant
  must review and approve again (the next approval re-checks and succeeds). If
  the original image was removed from the product, publishing stays blocked and
  the merchant is told to regenerate. Media changes made by this app itself
  (publish/rollback) are acknowledged only for siblings that were in sync
  before the change, so a merchant edit is never hidden.
- **Reject** — marks the image `rejected`; nothing is published and no credit
  is charged. Rejected images can be regenerated but cannot be approved.
- **Regenerate (free, capped)** — enqueues a fresh `background` job for the same
  product mask with a new variation cache key. Up to 2 free regenerations per
  result (`FREE_REGENERATIONS_LIMIT`); after that the action is refused (it is
  never charged to credits). If enqueueing fails, the attempt is not counted
  and the previous state is restored.
- **Bulk approve passed only** — the screen only allows selecting items whose
  verdict is `pass` and status is `stored`; the server independently filters
  the submitted ids to the same rule, so `review`, `fail`, already-published and
  other-shop ids are skipped. If the balance cannot cover all passed selected
  items, nothing is published.
- **One-click rollback** — `productDeleteMedia` deletes only the media ID this
  app created, verified by re-reading the product; original media, their order
  and variant image links remain untouched. Rollback is idempotent and
  shop-scoped, and does not refund the approval credit.
- **Credits** — the shop's billing plan grants a monthly allowance of
  **accepted images** (Free 10, Starter 150, Growth 400, Pro 1200). The grant
  is idempotent per calendar month (unique ledger key `grant:<shop>:<period>`),
  so it can never be double-credited. One credit is charged **only** when an
  approval is published: a charge is reserved atomically before the Shopify
  call and refunded if publishing fails, so failed publishes are free. Reject,
  regenerate and rollback never charge. A repeated or concurrent charge with
  the same attempt key is a no-op (the unique `entryKey` plus a guarded
  decrement make double-charging impossible). Upgrades top up the difference
  once per plan; downgrades never claw back mid-month. The screen shows the
  balance against the allowance and whether an item was charged.
- **Publish audit** — `MediaPublication` stores the result, product, app media
  ID, pre-publish snapshot (media order + variant links), credit flag and
  rollback timestamp.

### Running locally

    docker compose up -d          # Postgres + s3mock, bucket "catalog-fixer"
    npm run storage:init          # ensure bucket (also done by the e2e script)
    npm run worker                # registers all pipeline/text/billing queue workers

For dev without model weights, set `SEGMENT_MODEL=heuristic` (border-colour
flood fill, works on plain backdrops). `IMAGE_PROVIDER=mock` (default) draws a
deterministic zero-cost backdrop without network calls. Set `IMAGE_PROVIDER=openai`
with `IMAGE_API_KEY` / `IMAGE_API_MODEL` for generated backgrounds; only the
style text is sent. ONNX weights for `u2net` (default) or `isnet-general-use`
go in `SEGMENT_MODEL_DIR` (or `~/.u2net`) and are not committed.

### End-to-end check

    docker compose up -d postgres s3mock
    npm run e2e:photo

Runs the real queue against Postgres + s3mock with the heuristic segmenter and
a counting mock provider. Covers stage progression, hash dedupe, cache reuse,
idempotent re-ingest, crash resume, transient retry then success, a persistent
failure stopping after 2 retries, cost ledger totals, per-shop rate limiting,
collection apply with pagination, and verification pass/fail persistence. The
`needs_review` stage transition is unit-covered through the verifier's review
verdict but not exercised end-to-end. Model weights, the OpenAI image API and
OCR are not exercised by this script (OCR is covered by unit tests only when
given text pairs; tesseract itself is typechecked only).

    docker compose up -d postgres
    npm run e2e:review

Runs the review/publish/rollback flow against real Postgres with in-memory
storage and a mocked Shopify Admin GraphQL server (there is no live store in
this environment). Covers credit grants and charging/refunds, individual and
bulk approval rules, reject, free-regeneration cap and enqueue rollback,
stale-product detection and refresh, preserved media order and variant links,
rollback of only app-created media, and shop isolation. The real Shopify
mutations (`stagedUploadsCreate`, `productCreateMedia`, `productDeleteMedia`)
are exercised against the mock only; verify them on a development store before
production use.

## Bulk text fixes (queued jobs)

From the catalog list the merchant selects products and clicks **Fix text**.
The app queues one generation job per product, then shows a **field-by-field
diff** (title, description, SEO title/description, image alt text, product
type, vendor, tags) on the batch page at `/app/text/<id>`. Nothing is written
to Shopify until the merchant approves fields and clicks publish.

- **Generation (`text_generate` queue)** — each job snapshots the live product
  text from Shopify, then calls the listing AI behind one
  `ListingAIProvider` interface (`AI_PROVIDER=mock` by default —
  deterministic and free; `anthropic` uses `ANTHROPIC_API_KEY`, model
  `AI_MODEL`, default `claude-sonnet-5-6`). The payload contains only product
  text fields and existing image alt text — never image binaries, never
  pixels. Output is validated against a strict schema; the system prompt
  forbids inventing anything not in the data.
- **Guardrails (anti-hallucination)** — every proposal is re-scanned for
  materials (leather, silk, wool…), ingredients (vitamin, collagen…),
  certifications (organic, FDA, OEKO-TEX…), health claims (cures, clinically
  proven…) and SKU-style identifiers. Anything the source data does not
  already contain is **flagged in plain language** on the diff; approving a
  flagged field requires the merchant to confirm they verified it. Merchant
  edits are re-scanned the same way. Flags never silently block — they make
  the merchant take responsibility.
- **Field-by-field review** — each field shows the current Shopify value next
  to the proposal. The merchant can **approve**, **edit then approve** (the
  edited text becomes what is published) or **reject** each field
  independently. Rejected and unchanged fields are never written.
- **Never touched** — prices, inventory and URL handles are outside the
  feature entirely: the write path only ever calls `productSet` with
  title/description/SEO/type/vendor/tags and `productUpdateMedia` with alt
  text. A unit test asserts the payload cannot contain any other key.
- **Publishing (`text_publish` queue)** — publishing enqueues one job per
  product. The worker writes only fields in `approved` state, re-reads the
  product afterwards and marks each field `published` only if Shopify really
  holds the approved value.
- **Products edited in Shopify after generation** — before writing a field
  the worker compares the live value with the snapshotted original; on any
  drift the field is skipped (reverts to `proposed` with an explanation) and
  the merchant's own wording is never overwritten.
- **Failures per product** — generation and publish failures are recorded per
  product (and per field where possible) with the error message, and shown on
  the batch page. Failed generations refund the plan quota. Failed publishes
  keep the approvals so the merchant can retry with one click.
- **Rollback** — one click restores every published field to its original
  value. Fields changed in Shopify after publishing are marked as conflicts
  and left untouched rather than clobbered.
- **Brand tone** — `/app/settings` stores a per-shop tone preset (e.g.
  professional, luxury, minimal) plus optional custom instructions. The tone
  is snapshotted onto each batch when it starts.
## Plans and billing (Shopify Billing API)

Plans use the Billing API through the template library's `billing` context
(`request` / `check` / `cancel` in `shopify.server.ts` — the current docs'
recommended path for this template):

| Plan | Price | Accepted images / month | Text fixes / month |
|---|---|---|---|
| Free | $0 | 10 | 10 |
| Starter | $19 / month | 150 | 50 |
| Growth | $49 / month | 400 | 250 |
| Pro | $129 / month | 1200 | 1000 |

- **Accept / decline** — choosing a plan calls `billing.request`, which sends
  the merchant to Shopify's own confirmation page. They accept or decline
  there; the `app_subscriptions/update` webhook applies the outcome (accept
  activates the plan and tops up the monthly image allowance exactly once;
  decline leaves the current plan untouched).
- **Upgrade** — choose a higher plan: the allowance tops up to the new level
  immediately (difference granted once, keyed by plan).
- **Downgrade** — cancelling calls `billing.cancel` (prorated). No credits are
  clawed back mid-month; the next calendar month grants the lower plan's
  allowance.
- **Reinstall** — the `app/uninstalled` webhook purges the shop's data
  (including subscription state); the shop starts on Free and can subscribe
  again. Every settings load reconciles with `billing.check`, and a scheduled
  worker job (`billing_reconcile`, daily at 03:17 UTC via pg-boss) re-reads
  Shopify's authoritative `currentAppInstallation.activeSubscriptions` with the
  shop's offline Admin token for every shop. Webhooks are deduplicated by
  `X-Shopify-Webhook-Id` and are never relied on as the sole source of truth;
  the Partner API / Shopify's active-subscription query remains the source of
  truth (`app/lib/billing/reconcile.ts`).
- **Test mode** — `BILLING_TEST_MODE` (default `true`) keeps all charges in
  Shopify test mode for dev and demo stores. Set it to `false` for production.
- **Plan state** — `AppSubscription` (local mirror) + `ShopCredit` (monthly
  balance) + `CreditLedger` (append-only, unique `entryKey`).
- **Per-plan monthly text-fix cap** — the same plan sets how many products may
  be submitted for text fixes per month; batches reserve quota atomically and
  over-cap batches are refused without creating anything.

## Daily AI spend caps

Two caps protect against runaway AI cost, checked before every paid AI call
(photo background generation and listing text generation):

- `AI_DAILY_SPEND_CAP_PER_SHOP_USD` (default 10) — one shop's recorded AI
  spend per UTC day.
- `AI_DAILY_SPEND_CAP_GLOBAL_USD` (default 100) — all shops combined per UTC
  day.

Spend is read from `CostLedger` (today, UTC). A call whose declared cost would
cross either cap is **deferred**, not failed: the queued job re-enqueues for
the next UTC day at no retry cost. Set a cap to `0` to disable it. Mock/dev
providers declare $0, so caps never block local runs.

### Text-fix end-to-end check

    docker compose up -d postgres
    npm run e2e:text

Runs the text-fix flow against real Postgres with a mocked Shopify Admin
GraphQL server, including the real pg-boss queues (`text_generate`,
`text_publish`). Covers batch creation, plan caps and refunds, generation,
guardrail flags and acknowledgement, merchant edit/approve/reject, publish of
only approved fields with no handle/price keys in the payload, per-product
failure reporting and retry, drift protection, rollback with conflict
detection, and cross-shop isolation. The real Shopify mutations (`productSet`,
`productUpdateMedia`) are exercised against the mock only; verify them on a
development store before production use.

### Billing end-to-end check

    docker compose up -d postgres
    npm run e2e:billing

Runs plan allowances, webhook-driven accept/decline, mid-period upgrade
top-up, downgrade without claw-back (and the lower allowance the next month),
reinstall then re-subscribe, the double-charge-proof approval ledger, and both
daily AI spend caps (including a text-generation job being deferred when the
cap is hit) against real Postgres.

## Checks

    npm run typecheck   # react-router typegen + tsc --noEmit
    npm run lint
    npm test            # vitest
    npm run build
    npm run e2e:photo   # real Postgres + pg-boss + s3mock (see above)
    npm run e2e:review  # real Postgres, mocked Shopify Admin GraphQL (see above)
    npm run e2e:text    # real Postgres + pg-boss, mocked Shopify Admin GraphQL (see above)
    npm run e2e:billing # real Postgres: plans, credit ledger, daily AI spend caps
    npm run tune:verify # re-tune verification thresholds on the labelled set

## Access scopes (every scope, with its reason)

| Scope | Reason |
|---|---|
| `read_products` | Catalog scan: read titles, descriptions, SEO fields and media alt text to score listing quality. |
| `write_products` | Apply merchant-approved listing text updates (`productSet` for title/description/SEO/type/vendor/tags) and image alt text (`productUpdateMedia`), and publish/roll back approved generated images via `productCreateMedia` / `productDeleteMedia` (GraphQL Admin API only, after explicit approval; rollback deletes only the app-created media ID). |
| `read_files` | Read product media/file metadata (alt text, media IDs) for quality scoring and publish snapshots. |
| `write_files` | Update media alt text after merchant approval (and reserved for media metadata updates). |

No other scopes are requested. The app never regenerates product pixels: for
photo backgrounds, product pixels are read only to copy them from the original
image, are never sent to any AI model (only style text is), and the original
image bytes are never modified. The generated composite (original product
pixels over a generated background) is uploaded as a new appended media only
after the merchant approves it. If a future feature needs a new scope, the
rule is: add it here with a reason first.

## Auth tokens

Offline (per-shop) access tokens with **expiring offline tokens** enabled
(`future.expiringOfflineAccessTokens` in `app/shopify.server.ts`), per Shopify's
current recommendation. Sessions are stored in Postgres via Prisma
(`@shopify/shopify-app-session-storage-prisma`).

- **Admin session-token claim validation** — beyond the library's signature
  and expiry checks, the `authenticate.admin` wrapper in `shopify.server.ts`
  explicitly verifies `aud === SHOPIFY_API_KEY`, `dest` is an HTTPS hostname
  matching the requesting shop (or `SHOP_CUSTOM_DOMAIN`), and `iss` is that
  shop's `/admin` origin (`app/lib/session-token.ts`). The loaded session must
  also belong to the same shop.
- **Offline token refresh in workers** — background workers resolve Admin
  clients through `getOfflineAdmin(shop)` (or `unauthenticated.admin(shop)`),
  which invokes the library's `ensureValidOfflineSession`; with
  `expiringOfflineAccessTokens: true` it refreshes an expiring/expired offline
  token via its refresh token and persists it before use. `app/lib/offline-session.ts`
  then asserts the returned session matches the requested shop and is not
  expired. Public apps use authorization-code/token-exchange with refresh
  tokens; the client-credentials grant is not used and not appropriate for
  public apps.

## Shop isolation and deletion

- Sessions are per shop; every embedded request is authenticated via
  `authenticate.admin(request)` (with the claim checks above) before any data
  access.
- Every app-owned table carries a `shop` column and every query is filtered by
  it. Shop cleanup deletes only rows matching the webhook's shop in a single
  transaction (`app/lib/shop-cleanup.ts`), covering all 22 shop-scoped tables:
  sessions, products/variants/imports, brand styles/tones, image assets and
  results, text-fix batches/fixes/suggestions/usage, cost/credit ledgers,
  subscriptions, rate-limit state, cache, analytics, onboarding, and webhook
  delivery records. A retry after a partial failure starts over safely.
- `app/uninstalled` and `shop/redact` both call the full purge; no data is
  retained after either webhook succeeds.

## Webhooks

| Route | Topic | Purpose |
|---|---|---|
| `/webhooks/app/uninstalled` | `app/uninstalled` | Purges all app-owned data for this shop (idempotent). |
| `/webhooks/app/scopes_update` | `app/scopes_update` | Updates the stored session scope string. |
| `/webhooks/app/subscriptions/update` | `app_subscriptions/update` | Accept/decline/cancel/expire; deduplicated, reconciled by `billing_reconcile`. |
| `/webhooks/products/create` | `products/create` | Fetch + rescore the new product (shop-scoped). |
| `/webhooks/products/update` | `products/update` | Fetch + rescore the updated product (shop-scoped). |
| `/webhooks/products/delete` | `products/delete` | Remove the product row and variants. |
| `/webhooks/customers/data_request` | compliance | We store no customer data; acknowledges, logs only topic/shop/delivery ID. |
| `/webhooks/customers/redact` | compliance | We store no customer data; acknowledges, logs only topic/shop/delivery ID. |
| `/webhooks/shop/redact` | compliance | Purges every row owned by the shop across all tables. |

Every handler uses `handleWebhookDelivery` (`app/lib/webhook-idempotency.ts`):
Shopify's `X-Shopify-Webhook-Id` is persisted in `WebhookDelivery` (unique key)
before processing, so duplicate deliveries are acknowledged with 200 and
skipped; failed handlers mark the row `failed` so Shopify's retry can run
again; stale `processing` locks are reclaimed after 10 minutes. Webhook
payloads are never logged (see `app/lib/logger.ts`), and compliance handlers
log only topic, shop and delivery ID.

The three compliance topics are mandatory for public apps and are declared in
`shopify.app.toml` with `compliance_topics`.

## Error logging

`app/lib/logger.ts` — JSON-line logger. Mandatory redaction layers: keys that
look like credentials become `[REDACTED]`; keys that look like raw webhook
payloads or customer PII (`payload`, `rawBody`, `customer*`, `email`, `phone`,
`address`, names, ...) are redacted wholesale; and Shopify token patterns
(`shpat_...`) are scrubbed from strings wherever they appear. Webhook handlers
never log payloads; compliance handlers log only topic, shop and delivery ID.
Set `LOG_LEVEL` (debug|info|warn|error). Unit-tested in
`app/lib/logger.test.ts`.

## Network access and Shopify IP allowlist

- **App network declarations** — `shopify.app.toml` declares
  `[network_access]` `allowed_sources` for every outbound HTTPS origin the app
  uses (Shopify Admin/CDN/staged uploads/bulk results, Anthropic, OpenAI, and
  jsDelivr for first-use OCR language data). If you configure a custom
  `STORAGE_ENDPOINT` on a host not covered there, add its origin before
  deploying. `allowed_navigation_hosts` is explicitly `[]` because the app
  only navigates inside the embedded Shopify admin. The runtime outbound
  allowlist (`app/lib/outbound-allowlist.ts`) independently blocks unexpected
  hosts.
- **Partner Dashboard IP allowlist (manual, App Store blocker)** — in the
  Partner Dashboard, open your app -> **Settings / Configuration -> Allowed IP
  addresses** (label depends on dashboard version) and add the static
  production egress IPs of your app servers (load balancer / NAT gateway).
  Keep development tunnel IPs out of the production list. This cannot be set
  from this repository; complete it before submission (deadline: Nov 20,
  2026). If your inbound firewall/WAF restricts traffic, also allow Shopify's
  published webhook source IP ranges.

## Production privacy and TLS

- **Postgres** — private network only (VPC/private subnet or private service
  endpoint), encryption in transit required (`DATABASE_URL` must use
  `sslmode=require`, `verify-ca` or `verify-full` outside loopback in
  production), least-privilege app role, encrypted backups. Startup fails
  closed on unsafe production URLs (`app/lib/infra-security.ts`, wired in
  `app/db.server.ts`).
- **Object storage** — private bucket (all public access blocked), HTTPS-only
  endpoint, credentials scoped to only the app's bucket/prefixes, server-side
  encryption enabled. Startup fails closed when a production
  `STORAGE_ENDPOINT` is not HTTPS outside loopback (`app/lib/storage.ts`).
- **Local development** — `docker-compose.yml` binds Postgres and s3mock to
  `127.0.0.1` only. Never reuse the dev credentials in production.

## Repo layout

    app/            React Router app (routes, shopify.server, lib)
      lib/photo/    queued photo pipeline (stages, queue, composite, styles)
        verification/  standalone pass/review/fail verification module + labelled set
      lib/billing/  Shopify Billing API plans: plan definitions, state, service
      lib/text-fix/ bulk listing-text fixes (service, queue, plan caps, GraphQL)
      lib/review/   approve/reject/regenerate/bulk-approve/rollback service
      lib/publish/  Shopify media GraphQL (staged upload, append, delete) + test fake
      lib/ai/        ListingAIProvider (mock/anthropic), image providers, guardrails
      lib/credits.ts monthly accepted-image allowances + approval ledger
      lib/spend-cap.ts per-shop and global daily AI spend caps
      lib/brand-tone.ts per-shop brand tone setting
    prisma/         Postgres schema + migrations
    scripts/        worker entrypoint, bucket init, e2e-photo/e2e-review/e2e-text checks
    spike/          photo-pipeline spike (separate Python tool; see spike/README)
    docs/           discovery materials
    SPEC.md         product spec
    manifest.json   slice plan
