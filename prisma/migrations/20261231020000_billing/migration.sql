-- Shopify Billing API plans: subscription state + monthly credit allowances.

-- AlterTable ShopCredit: monthly-period allowance tracking replaces the
-- one-time initial grant.
ALTER TABLE "ShopCredit"
    ADD COLUMN "period" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "grantedThisPeriod" INTEGER NOT NULL DEFAULT 0,
    DROP COLUMN "initialGrant";

-- CreateTable AppSubscription: local mirror of the Shopify app subscription.
CREATE TABLE "AppSubscription" (
    "shop" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'free',
    "status" TEXT NOT NULL DEFAULT 'none',
    "subscriptionId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppSubscription_pkey" PRIMARY KEY ("shop")
);

-- DropTable ShopPlan: the plan now comes from the Shopify subscription
-- (dev/e2e default via SHOP_PLAN env when no subscription exists).
DROP TABLE "ShopPlan";
