-- Bulk text fixes: brand tone, plan caps, batches, per-product fixes and
-- field-level suggestions with guardrail flags and decision state.

-- CreateTable BrandTone
CREATE TABLE "BrandTone" (
    "shop" TEXT NOT NULL,
    "tone" TEXT NOT NULL DEFAULT 'professional',
    "customInstructions" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrandTone_pkey" PRIMARY KEY ("shop")
);

-- CreateTable ShopPlan
CREATE TABLE "ShopPlan" (
    "shop" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'starter',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopPlan_pkey" PRIMARY KEY ("shop")
);

-- CreateTable TextFixUsage
CREATE TABLE "TextFixUsage" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TextFixUsage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TextFixUsage_shop_period_key" ON "TextFixUsage"("shop", "period");

-- CreateTable TextFixBatch
CREATE TABLE "TextFixBatch" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "brandTone" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'generating',
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "rolledBackAt" TIMESTAMP(3),

    CONSTRAINT "TextFixBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TextFixBatch_shop_createdAt_idx" ON "TextFixBatch"("shop", "createdAt");

-- CreateTable TextFix
CREATE TABLE "TextFix" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "productTitle" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "failureStage" TEXT,
    "error" TEXT,
    "sourceUpdatedAt" TIMESTAMP(3),
    "sourceSnapshot" JSONB NOT NULL DEFAULT '{}',
    "quotaRefundedAt" TIMESTAMP(3),
    "publishEnqueuedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "rolledBackAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TextFix_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TextFix_shop_batchId_idx" ON "TextFix"("shop", "batchId");
CREATE INDEX "TextFix_shop_productId_idx" ON "TextFix"("shop", "productId");

-- CreateTable TextFieldSuggestion
CREATE TABLE "TextFieldSuggestion" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "textFixId" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "mediaUrl" TEXT,
    "originalValue" JSONB NOT NULL,
    "proposedValue" JSONB NOT NULL,
    "currentValue" JSONB NOT NULL,
    "flags" JSONB NOT NULL DEFAULT '[]',
    "flagsAcknowledged" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'proposed',
    "error" TEXT,
    "editedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "rolledBackAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TextFieldSuggestion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TextFieldSuggestion_shop_textFixId_idx" ON "TextFieldSuggestion"("shop", "textFixId");

-- AddForeignKey
ALTER TABLE "TextFix" ADD CONSTRAINT "TextFix_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "TextFixBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TextFieldSuggestion" ADD CONSTRAINT "TextFieldSuggestion_textFixId_fkey" FOREIGN KEY ("textFixId") REFERENCES "TextFix"("id") ON DELETE CASCADE ON UPDATE CASCADE;
