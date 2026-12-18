CREATE TABLE "CustomerCartRemovedLine" (
  "id" TEXT NOT NULL,
  "cartId" TEXT NOT NULL,
  "variantId" TEXT NOT NULL,
  "productId" TEXT,
  "title" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "unitPrice" DECIMAL(12,2),
  "imageUrl" TEXT,
  "removedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerCartRemovedLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CartRecoveryReminder" (
  "id" TEXT NOT NULL,
  "cartId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "scheduledFor" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "cancelReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CartRecoveryReminder_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CustomerCartRemovedLine_cartId_removedAt_idx" ON "CustomerCartRemovedLine"("cartId", "removedAt");
CREATE INDEX "CartRecoveryReminder_cartId_status_idx" ON "CartRecoveryReminder"("cartId", "status");
CREATE INDEX "CartRecoveryReminder_status_scheduledFor_idx" ON "CartRecoveryReminder"("status", "scheduledFor");
CREATE UNIQUE INDEX "CartRecoveryReminder_cartId_kind_key" ON "CartRecoveryReminder"("cartId", "kind");
ALTER TABLE "CustomerCart" ADD COLUMN "snapshotAt" TIMESTAMP(3);
ALTER TABLE "CustomerCartLine" ADD COLUMN "lineKey" TEXT;
UPDATE "CustomerCartLine" SET "lineKey" = "variantId" WHERE "lineKey" IS NULL;
CREATE UNIQUE INDEX "CustomerCartLine_cartId_lineKey_key" ON "CustomerCartLine"("cartId", "lineKey");
ALTER TABLE "CustomerCartRemovedLine" ADD CONSTRAINT "CustomerCartRemovedLine_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "CustomerCart"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CartRecoveryReminder" ADD CONSTRAINT "CartRecoveryReminder_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "CustomerCart"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "public"."CustomerCartRemovedLine" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."CartRecoveryReminder" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE "public"."CustomerCartRemovedLine", "public"."CartRecoveryReminder" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "public"."CustomerCartRemovedLine", "public"."CartRecoveryReminder" FROM authenticated;
  END IF;
END $$;
