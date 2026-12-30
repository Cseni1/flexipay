-- Compliance controls: sanctions cache, audit log, travel rule. Additive only.

CREATE TABLE "SanctionedAddress" (
    "source" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    CONSTRAINT "SanctionedAddress_pkey" PRIMARY KEY ("source","address")
);
CREATE INDEX "SanctionedAddress_address_idx" ON "SanctionedAddress"("address");

CREATE TABLE "SanctionsListState" (
    "source" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    CONSTRAINT "SanctionsListState_pkey" PRIMARY KEY ("source")
);

CREATE TABLE "ComplianceEvent" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "organizationId" TEXT,
    "paymentId" TEXT,
    "details" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ComplianceEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ComplianceEvent_severity_createdAt_idx" ON "ComplianceEvent"("severity", "createdAt");
CREATE INDEX "ComplianceEvent_organizationId_kind_createdAt_idx" ON "ComplianceEvent"("organizationId", "kind", "createdAt");

CREATE TABLE "TravelRuleRecord" (
    "paymentId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TravelRuleRecord_pkey" PRIMARY KEY ("paymentId")
);

CREATE TABLE "OriginatorProfile" (
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "addressLine1" TEXT NOT NULL,
    "addressCity" TEXT NOT NULL,
    "postalCode" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OriginatorProfile_pkey" PRIMARY KEY ("organizationId")
);
