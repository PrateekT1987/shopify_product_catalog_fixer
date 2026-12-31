-- AlterTable Product: record the Shopify product.updatedAt seen at import/sync
ALTER TABLE "Product" ADD COLUMN "sourceUpdatedAt" TIMESTAMP(3);

-- AlterTable ImageResult: review, publish and rollback state
ALTER TABLE "ImageResult"
  ADD COLUMN "verdict" TEXT,
  ADD COLUMN "verdictReason" TEXT,
  ADD COLUMN "regenerations" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "productUpdatedAtAtIngest" TIMESTAMP(3),
  ADD COLUMN "staleDetectedAt" TIMESTAMP(3),
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "rejectedAt" TIMESTAMP(3),
  ADD COLUMN "publishedAt" TIMESTAMP(3),
  ADD COLUMN "publishedMediaId" TEXT,
  ADD COLUMN "rolledBackAt" TIMESTAMP(3);

-- CreateTable ShopCredit
CREATE TABLE "ShopCredit" (
    "shop" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,
    "initialGrant" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopCredit_pkey" PRIMARY KEY ("shop")
);

-- CreateTable CreditLedger
CREATE TABLE "CreditLedger" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "entryKey" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "resultId" TEXT,
    "balanceAfter" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditLedger_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CreditLedger_entryKey_key" ON "CreditLedger"("entryKey");
CREATE INDEX "CreditLedger_shop_createdAt_idx" ON "CreditLedger"("shop", "createdAt");

-- CreateTable MediaPublication
CREATE TABLE "MediaPublication" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "resultId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "mediaId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'published',
    "creditCharged" BOOLEAN NOT NULL DEFAULT false,
    "sourceUrl" TEXT,
    "prePublishSnapshot" JSONB NOT NULL DEFAULT '{}',
    "publishedMediaUrl" TEXT,
    "error" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rolledBackAt" TIMESTAMP(3),

    CONSTRAINT "MediaPublication_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MediaPublication_shop_resultId_idx" ON "MediaPublication"("shop", "resultId");
CREATE INDEX "MediaPublication_shop_productId_idx" ON "MediaPublication"("shop", "productId");
