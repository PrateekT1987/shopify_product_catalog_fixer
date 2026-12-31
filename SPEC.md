# SPEC: Catalog Fixer (embedded Shopify listing-quality app)

> **Scope update:** the photo pipeline, standalone verification module and
> review/publish/rollback slice were added after this original text-only spec
> and supersede its "no image/media binary processing, upload or write"
> statements. Product pixels are still never regenerated; generated
> backgrounds are composited with untouched original pixels, and a composite is
> appended to Shopify only after explicit merchant approval (see README:
> Photo pipeline and Review/publish/rollback).
>
> **Text fixes implemented:** the bulk text-fix slice (select products from
> the catalog list, field-by-field diff of title/description/SEO/alt
> text/product type/vendor/tags, guardrail flags for invented-looking claims,
> per-plan monthly caps, brand tone, queue-backed publish, per-product failure
> reporting, one-click rollback) is implemented with the models in
> `prisma/schema.prisma` (`TextFixBatch` / `TextFix` / `TextFieldSuggestion` /
> `BrandTone` / `ShopPlan` / `TextFixUsage`) rather than the `ListingReview` /
> `ListingSuggestion` / `AuditEvent` tables sketched below; the original
> snapshotted-before-apply and approval-gate intent is preserved. Prices,
> inventory and URL handles are never read into a write payload and never
> written. See README: "Bulk text fixes (queued jobs)".

## Objective

Merchants see which product listings are weak, get AI-suggested improvements to
listing text (title, description, SEO, image alt text), and only approved
improvements are ever written back to Shopify — originals always kept, product
pixels never touched.

## Scope

- In scope:
  - Embedded admin app on the Shopify React Router template (App Bridge `<s-*>` Polaris web components)
  - Catalog scan: read products via GraphQL Admin API (2026-10), score listing quality
  - Async suggestion generation (pg-boss queue) behind one `ListingAIProvider` interface (Anthropic first)
  - Side-by-side review UI; per-field approve/reject
  - Apply step: only approved fields written via GraphQL (`productSet` + media alt-text mutation), original snapshotted to Postgres + S3-compatible object storage first
  - Shop isolation on every query; audit trail of applies; app-uninstall cleanup
- Out of scope (v1):
  - Any image/media binary processing, regeneration, or upload (pixels are never read for editing, sent to AI, or written)
  - Bulk auto-apply; anything publishes without an explicit per-listing merchant approval
  - Price, inventory, variant, collection changes
  - Scheduled re-scans (webhook-triggered rescan noted as future work)

## Surface

### Commands / endpoints

| Command or endpoint | Inputs | Outputs / success | Errors |
| --- | --- | --- | --- |
| `npm run dev` | - | embedded app at Shopify CLI tunnel URL | non-zero on missing env |
| `npm run worker` | - | worker consumes analyze/suggest/apply queues | non-zero on missing env |
| `npm run typecheck` / `lint` / `test` | - | exit 0 | non-zero on failure |
| `GET /app?` (loader) | embedded session | dashboard: counts + listing rows w/ quality score | 302 to auth if unauthenticated |
| `POST /app/scan` (action) | embedded session | enqueues analyze jobs for all products; toast | 4xx on queue failure |
| `GET /app/listings/:id` (loader) | review id | review detail + issues + suggestions side-by-side | 404 if id unknown or belongs to another shop |
| `POST /app/listings/:id/suggest` (action) | review id | enqueues AI suggestion job | 4xx if shop mismatch |
| `POST /app/listings/:id/approve` (action) | review id + field ids | marks fields approved (records approver + timestamp), enqueues apply job | 4xx if fields not in `proposed` state |
| `POST /app/listings/:id/reject` (action) | review id + field ids | marks fields rejected | 4xx on shop mismatch |
| Webhook `app/uninstalled` | shop domain | shop data purged | - |

### Data and storage

- Postgres (Prisma, `DATABASE_URL`):
  - `Session` (template schema, provider switched to `postgresql`)
  - `ListingReview` — id, shop, productId (GID), handle, status (`scanning|scored|proposed|partially_approved|applied|failed`), qualityScore, issues (Json), originalSnapshotKey, aiProvider?, lastScannedAt, appliedAt?; `@@unique([shop, productId])`
  - `ListingSuggestion` — id, reviewId, field (`title|description|seoTitle|seoDescription|altText:<mediaGID>`), originalValue, suggestedValue, status (`proposed|approved|rejected`), approvedAt?, approvedByShopUser?
  - `AuditEvent` — id, shop, reviewId, action (`scan|suggest|approve|reject|apply|apply_failure`), detailKey (object-storage key), createdAt
- Object storage (S3-compatible via env: `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`): immutable JSON snapshots `shop/<shop>/product/<id>/<ts>.json` written before any apply; never overwritten
- AI: `ANTHROPIC_API_KEY`, `AI_MODEL` (default `claude-sonnet-5-6`), `AI_MAX_TOKENS`; provider selected by `AI_PROVIDER` (`anthropic|mock`)

## Success criteria

- [ ] `npm run typecheck`, `npm run lint`, `npm run test` all exit 0 from a clean checkout with only `.env` values supplied
- [ ] Scoring: unit tests prove a listing missing alt text / short title / thin description / missing SEO scores below thresholds and a good listing does not
- [ ] Shop isolation: every Prisma query touching review/suggestion/audit is filtered by `shop`; route loaders 404 on cross-shop ids (test)
- [ ] AI payload contains only listing text fields — no image URLs, base64, or binary (test asserts the request body)
- [ ] Approval gate: apply worker refuses any suggestion not in `approved` state; no `productSet` call is made (test)
- [ ] Originals: after apply, the pre-apply snapshot is retrievable from Postgres and object storage (test)
- [ ] No secret in code or logs: repo-wide grep test finds no `ANTHROPIC_API_KEY`/`SHOPIFY_API_SECRET` values; logger redacts configured key names (test)
- [ ] Merchant flow: scan → review → suggest → approve → apply is demonstrable in dev with a mock provider when no AI key is set

## Constraints

- Runtime: Node ≥22.20 (template engine range), TypeScript strict, React Router 7 template layout
- Shopify: GraphQL Admin API only (pinned `ApiVersion.October26`), scopes `read_products,write_products`; REST never used
- Dependencies: template deps + `pg-boss` (Postgres-native queue), `@aws-sdk/client-s3`, `@anthropic-ai/sdk`, `zod`, `vitest` (dev)
- Security/privacy: secrets only via env; `.env` gitignored; `.env.example` documents all keys with no real values; product data sent to AI is limited to listing text; per-shop data isolation including in queue payloads (jobs carry shop + ids, worker re-loads that shop's session)
- Limits: AI output validated against a zod schema; max 20 products per scan batch job enqueue; worker fetch of products paginated at 50; object-storage keys immutable (versioned by timestamp)
- Packaging: README with real commands; `docker-compose.yml` (Postgres + MinIO) for local dev; no Dockerfile required by v1 (template's `docker-start` retained)

## Boundaries

- Always: scope every DB query and GraphQL call to the authenticated shop; snapshot before write; require explicit per-field merchant approval before any Shopify write; keep originals forever (no deletion on apply)
- Ask first: adding any Shopify write scope beyond product text fields; adding any dependency not listed above; changing AI provider or model default
- Never: read media binaries for editing, send images to AI, write/regenerate product pixels, auto-apply without approval, put secrets in code or logs, call the AI provider except through the `ListingAIProvider` interface, call Shopify REST

## Assumptions and risks

- Assumption: `productSet` (2026-10) covers title/description/SEO updates; the media alt-text write path (candidate: productSet files input vs a file/media update mutation) is verified against current docs in the apply slice before coding — no guessing in code
- Assumption: embedded-session loaders always yield the shop; the worker re-loads sessions per shop from `sessionStorage`, so jobs stay isolated
- Risk: pg-boss and Prisma share `DATABASE_URL` — fine for dev scale; migration to a dedicated queue DB noted in README
- Risk: AI suggestions can drift from merchant voice — mitigated by side-by-side review and per-field approval, not auto-apply
- Risk: dev-store testing of applies requires a real dev shop; all apply logic is additionally covered by unit tests with the GraphQL client mocked
