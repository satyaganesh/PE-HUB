-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ArtifactReservationState') THEN
    CREATE TYPE "ArtifactReservationState" AS ENUM ('PENDING', 'PUBLISHED', 'RELEASED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RetentionRunScope') THEN
    CREATE TYPE "RetentionRunScope" AS ENUM ('ORGANIZATION', 'GLOBAL', 'UNATTRIBUTED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RetentionRunStatus') THEN
    CREATE TYPE "RetentionRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'ABANDONED');
  END IF;
END $$;

ALTER TYPE "RetentionRunScope" ADD VALUE IF NOT EXISTS 'UNATTRIBUTED';

-- AlterTable ArtifactReservation
ALTER TABLE "ArtifactReservation"
  ADD COLUMN IF NOT EXISTS "state" "ArtifactReservationState" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "metadataDeletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "leaseUntil" TIMESTAMP(3);

UPDATE "ArtifactReservation" r
SET "state" = 'PUBLISHED'::"ArtifactReservationState"
WHERE r."state" = 'PENDING'
  AND EXISTS (SELECT 1 FROM "ExecutionArtifact" a WHERE a."storageReference" = r."storageKey");

CREATE INDEX IF NOT EXISTS "ArtifactReservation_organizationId_state_createdAt_idx"
  ON "ArtifactReservation"("organizationId", "state", "createdAt");

-- AlterTable RetentionRun
ALTER TABLE "RetentionRun"
  ADD COLUMN IF NOT EXISTS "scope" "RetentionRunScope" NOT NULL DEFAULT 'ORGANIZATION',
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "physicalDeletedArtifacts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "physicalDeletedBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "orphanArtifactsDeleted" INTEGER NOT NULL DEFAULT 0;

-- Preserve historical rows whose organization no longer exists. Their original
-- organization identifier is retained in errors and the row is not relabeled GLOBAL.
UPDATE "RetentionRun"
SET "scope" = 'UNATTRIBUTED'::"RetentionRunScope",
    "errors" = (
      CASE WHEN jsonb_typeof("errors") = 'array' THEN "errors" ELSE '[]'::jsonb END
    ) || jsonb_build_array(
      'legacy: orphaned organizationId=' || "organizationId" || '; retained as unattributed history'
    ),
    "organizationId" = NULL
WHERE "organizationId" IS NOT NULL
  AND "organizationId" NOT IN (SELECT "id" FROM "Organization");

-- Preserve historical rows that already lack organization attribution without
-- claiming they were global orphan-reconciliation runs.
UPDATE "RetentionRun"
SET "scope" = 'UNATTRIBUTED'::"RetentionRunScope",
    "errors" = CASE
      WHEN COALESCE("errors"::text, '') LIKE '%legacy:%' THEN "errors"
      ELSE COALESCE(
        CASE WHEN jsonb_typeof("errors") = 'array' THEN "errors" ELSE '[]'::jsonb END,
        '[]'::jsonb
      ) || jsonb_build_array(
        'legacy: retention run has no organization attribution; retained as unattributed history'
      )
    END
WHERE "organizationId" IS NULL;

UPDATE "RetentionRun"
SET "status" = 'FAILED'
WHERE "status" NOT IN ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'ABANDONED');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'RetentionRun'
      AND column_name = 'status'
      AND data_type = 'text'
  ) THEN
    ALTER TABLE "RetentionRun"
      ALTER COLUMN "status" TYPE "RetentionRunStatus" USING "status"::"RetentionRunStatus";
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'RetentionRun_organizationId_fkey'
  ) THEN
    ALTER TABLE "RetentionRun"
      ADD CONSTRAINT "RetentionRun_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "RetentionRun_organizationId_startedAt_idx"
  ON "RetentionRun"("organizationId", "startedAt");
CREATE INDEX IF NOT EXISTS "RetentionRun_scope_status_startedAt_idx"
  ON "RetentionRun"("scope", "status", "startedAt");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'RetentionRun_scope_organizationId_check'
  ) THEN
    ALTER TABLE "RetentionRun"
      ADD CONSTRAINT "RetentionRun_scope_organizationId_check"
      CHECK (
        ("scope" = 'ORGANIZATION' AND "organizationId" IS NOT NULL)
        OR ("scope" IN ('GLOBAL', 'UNATTRIBUTED') AND "organizationId" IS NULL)
      );
  END IF;
END $$;
