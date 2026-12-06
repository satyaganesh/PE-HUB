-- CreateTable
CREATE TABLE "HarUpload" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "applicationId" TEXT,
    "fileRecordId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'uploaded',
    "parsedJson" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HarUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HarTransaction" (
    "id" TEXT NOT NULL,
    "harUploadId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "statusCode" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HarTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CorrelationCandidate" (
    "id" TEXT NOT NULL,
    "harUploadId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sourceTx" TEXT,
    "targetTx" TEXT,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CorrelationCandidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TestScript" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TestScript_pkey" PRIMARY KEY ("id")
);
