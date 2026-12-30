-- Additive: automatic holds and wallet first-seen dates.
CREATE TABLE "ComplianceHold" (
    "paymentId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ComplianceHold_pkey" PRIMARY KEY ("paymentId")
);
CREATE INDEX "ComplianceHold_status_createdAt_idx" ON "ComplianceHold"("status", "createdAt");

CREATE TABLE "WalletSeen" (
    "address" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WalletSeen_pkey" PRIMARY KEY ("address")
);

-- Wallets already used to pay are not new on the day this is applied.
INSERT INTO "WalletSeen" ("address", "firstSeenAt")
SELECT "address", MIN("createdAt") FROM (
    SELECT "solanaPayer" AS "address", "createdAt" FROM "Payment" WHERE "solanaPayer" IS NOT NULL
    UNION ALL
    SELECT "blindpaySenderWallet", "createdAt" FROM "Payment" WHERE "blindpaySenderWallet" IS NOT NULL
) AS used GROUP BY "address";
