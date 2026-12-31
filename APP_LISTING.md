# Catalog Fixer — Shopify App Store Listing

## App name

Catalog Fixer

## App description (public)

Catalog Fixer helps you find weak product listings and improve them — only after you approve every change.

The app imports your catalog, scores each product listing for title, description, SEO fields, image alt text, product type, vendor, and tags, and shows you a prioritized list. Select the products you want to fix, and the app generates suggested improvements using only your existing product data and image alt text. You review a field-by-field diff, edit or reject any field, and approve what you want. Nothing is written to your Shopify store until you approve it and click publish.

Prices, inventory, and URL handles are never touched. Original listing values are snapshotted before any change, and a one-click rollback restores them if needed.

## What the app does

- Imports and scores your product catalog (read-only via Shopify bulk API)
- Flags weak listings: thin titles, missing descriptions, missing SEO, missing alt text, missing product type/vendor/tags
- Generates improvement suggestions from your product data and image alt text only
- Shows a field-by-field before/after diff for every suggested change
- Lets you approve, edit, or reject each field individually
- Publishes only approved changes, only after you click publish
- Rolls back published changes with one click
- Tracks a monthly allowance of accepted images and text fixes by plan

## Plans and pricing

| Plan | Price | Accepted images per month | Text fixes per month |
|------|-------|---------------------------|----------------------|
| Free | $0 | 10 | 10 |
| Starter | $19 / month | 150 | 50 |
| Growth | $49 / month | 400 | 250 |
| Pro | $129 / month | 1200 | 1000 |

All charges are processed through Shopify's billing system. You accept or decline any paid plan on Shopify's own confirmation page. Upgrades take effect immediately; downgrades keep your remaining credits until the end of the month, then the lower allowance applies.

## What the app does not do

- Does not change prices, inventory, or URL handles
- Does not publish anything without your explicit approval
- Does not invent materials, ingredients, certifications, health claims, or SKUs; anything suspicious is flagged for you to verify
- Does not regenerate product photos (generated backgrounds are composited from untouched original pixels; originals are always kept)
- Does not sell or share your data with third parties

## Requirements

- Shopify store on any plan
- Bulk queries enabled for the app (one-time setup in the Shopify Dev Dashboard)
- GraphQL Admin API access (included with all Shopify plans)

## Support

Email: support@example.com (replace with real support address before submission)
Documentation: README.md in the app repository

## Refund policy

Downgrades are prorated through Shopify billing. Contact support for any billing questions.
