-- AlterTable
ALTER TABLE "Execution" ADD COLUMN "workerId" TEXT;
ALTER TABLE "Execution" ADD COLUMN "claimedAt" TIMESTAMP(3);
ALTER TABLE "Execution" ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);
ALTER TABLE "Execution" ADD COLUMN "lastHeartbeatAt" TIMESTAMP(3);
ALTER TABLE "Execution" ADD COLUMN "maxRetries" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Execution_workerId_idx" ON "Execution"("workerId");
CREATE INDEX "Execution_leaseExpiresAt_idx" ON "Execution"("leaseExpiresAt");
