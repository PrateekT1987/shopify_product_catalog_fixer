-- Onboarding: track first-install state per shop so new merchants are guided
-- through a catalog audit and one free fixed listing.

-- CreateTable ShopOnboarding
CREATE TABLE "ShopOnboarding" (
    "shop" TEXT NOT NULL,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopOnboarding_pkey" PRIMARY KEY ("shop")
);
