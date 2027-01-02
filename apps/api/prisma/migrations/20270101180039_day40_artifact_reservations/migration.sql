-- CreateTable
CREATE TABLE "ArtifactReservation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "executionId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtifactReservation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ArtifactReservation_storageKey_key" ON "ArtifactReservation"("storageKey");

-- CreateIndex
CREATE INDEX "ArtifactReservation_organizationId_status_createdAt_idx" ON "ArtifactReservation"("organizationId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "ArtifactReservation" ADD CONSTRAINT "ArtifactReservation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtifactReservation" ADD CONSTRAINT "ArtifactReservation_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "Execution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
