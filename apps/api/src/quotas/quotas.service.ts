import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TenantAuthorizationService } from '../tenant/tenant-authorization.service';

type Tx = Prisma.TransactionClient;

const DEFAULT_MONTHLY_EXECUTION_QUOTA = Number(process.env.DEFAULT_MONTHLY_EXECUTION_QUOTA ?? 1000);
const DEFAULT_STORAGE_QUOTA_BYTES = BigInt(process.env.DEFAULT_STORAGE_QUOTA_BYTES ?? '1073741824');
const DEFAULT_RETENTION_DAYS = Number(process.env.DEFAULT_RETENTION_DAYS ?? 30);
const EXECUTION_COST_USD = 0.001;
const STORAGE_COST_USD_PER_GB_MONTH = 0.023;

function currentPeriod() {
  const now = new Date();
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

function toNumber(value: bigint | null): number | null {
  return value === null ? null : Number(value);
}

@Injectable()
export class QuotasService {
  constructor(private prisma: PrismaService, private tenant: TenantAuthorizationService) {}

  async getOrCreateQuota(tx: Tx, organizationId: string) {
    const existing = await tx.organizationQuota.findUnique({ where: { organizationId } });
    if (existing) return existing;
    const monthlyExecutionLimit = Number.isFinite(DEFAULT_MONTHLY_EXECUTION_QUOTA) ? DEFAULT_MONTHLY_EXECUTION_QUOTA : 1000;
    const retentionDays = Number.isFinite(DEFAULT_RETENTION_DAYS) ? DEFAULT_RETENTION_DAYS : 30;
    const id = crypto.randomUUID();
    await tx.$queryRaw`
      INSERT INTO "OrganizationQuota" ("id","organizationId","monthlyExecutionLimit","storageLimitBytes","storageUsedBytes","retentionDays","createdAt","updatedAt")
      VALUES (${id}::text, ${organizationId}::text, ${monthlyExecutionLimit}::int, ${DEFAULT_STORAGE_QUOTA_BYTES}::bigint, 0::bigint, ${retentionDays}::int, now(), now())
      ON CONFLICT ("organizationId") DO NOTHING
    `;
    const created = await tx.organizationQuota.findUnique({ where: { organizationId } });
    if (!created) throw new NotFoundException('Organization quota not found');
    return created;
  }

  private async lockOrganization(organizationId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Organization" WHERE id = ${organizationId}::text FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundException('Organization not found');
  }

  async getQuota(organizationId: string, userId: string) {
    await this.tenant.authorizeOrganization(userId, organizationId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::text FOR UPDATE`;
      const quota = await this.getOrCreateQuota(tx, organizationId);
      return {
        organizationId,
        monthlyExecutionLimit: quota.monthlyExecutionLimit,
        storageLimitBytes: toNumber(quota.storageLimitBytes),
        storageUsedBytes: Number(quota.storageUsedBytes),
        retentionDays: quota.retentionDays,
        createdAt: quota.createdAt,
        updatedAt: quota.updatedAt,
      };
    });
  }

  async updateQuota(organizationId: string, userId: string, dto: { monthlyExecutionLimit?: number | null; storageLimitBytes?: number | null; retentionDays?: number }) {
    await this.tenant.requireOrganizationRole(userId, organizationId, ['OWNER', 'ADMIN']);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::text FOR UPDATE`;
      const quota = await this.getOrCreateQuota(tx, organizationId);
      const updated = await tx.organizationQuota.update({
        where: { id: quota.id },
        data: {
          monthlyExecutionLimit: dto.monthlyExecutionLimit === undefined ? quota.monthlyExecutionLimit : dto.monthlyExecutionLimit,
          storageLimitBytes: dto.storageLimitBytes === undefined ? quota.storageLimitBytes : dto.storageLimitBytes === null ? null : BigInt(dto.storageLimitBytes),
          retentionDays: dto.retentionDays === undefined ? quota.retentionDays : dto.retentionDays,
        },
      });
      return {
        organizationId,
        monthlyExecutionLimit: updated.monthlyExecutionLimit,
        storageLimitBytes: toNumber(updated.storageLimitBytes),
        storageUsedBytes: Number(updated.storageUsedBytes),
        retentionDays: updated.retentionDays,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      };
    });
  }

  async getUsage(organizationId: string, userId: string) {
    await this.tenant.authorizeOrganization(userId, organizationId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::text FOR UPDATE`;
      const quota = await this.getOrCreateQuota(tx, organizationId);
      const period = currentPeriod();
      const usedExecutions = await tx.execution.count({
        where: { organizationId, submittedAt: { gte: period.start, lt: period.end } },
      });

      const fileSum = await tx.fileRecord.aggregate({ _sum: { size: true }, where: { organizationId } });
      const artifactSum = await tx.executionArtifact.aggregate({
        _sum: { size: true },
        where: { execution: { organizationId } },
      });
      const storageBytes = (fileSum._sum.size ?? 0) + (artifactSum._sum.size ?? 0);

      if (Number(quota.storageUsedBytes) !== storageBytes) {
        await tx.organizationQuota.update({ where: { id: quota.id }, data: { storageUsedBytes: BigInt(storageBytes) } });
      }

      const monthlyLimit = quota.monthlyExecutionLimit;
      const storageLimit = toNumber(quota.storageLimitBytes);
      const executionRemaining = monthlyLimit === null ? null : Math.max(0, monthlyLimit - usedExecutions);
      const storageRemaining = storageLimit === null ? null : Math.max(0, storageLimit - storageBytes);
      const executionPercentage = monthlyLimit && monthlyLimit > 0 ? (usedExecutions / monthlyLimit) * 100 : null;
      const storagePercentage = storageLimit && storageLimit > 0 ? (storageBytes / storageLimit) * 100 : null;

      const lastRetentionRun = await tx.retentionRun.findFirst({
        where: { organizationId, scope: 'ORGANIZATION' },
        orderBy: { startedAt: 'desc' },
      });

      const executionCostUsd = usedExecutions * EXECUTION_COST_USD;
      const storageCostUsd = (storageBytes / 1_000_000_000) * STORAGE_COST_USD_PER_GB_MONTH;

      return {
        organizationId,
        period: { start: period.start, end: period.end, timezone: 'UTC' },
        executions: {
          used: usedExecutions,
          limit: monthlyLimit,
          remaining: executionRemaining,
          percentage: executionPercentage,
        },
        storage: {
          usedBytes: storageBytes,
          limitBytes: storageLimit,
          remainingBytes: storageRemaining,
          percentage: storagePercentage,
        },
        retention: {
          retentionDays: quota.retentionDays,
          lastRun: lastRetentionRun
            ? {
                id: lastRetentionRun.id,
                startedAt: lastRetentionRun.startedAt,
                completedAt: lastRetentionRun.completedAt,
                status: lastRetentionRun.status,
                deletedExecutions: lastRetentionRun.deletedExecutions,
                deletedReports: lastRetentionRun.deletedReports,
                deletedArtifacts: lastRetentionRun.deletedArtifacts,
                freedBytes: Number(lastRetentionRun.freedBytes),
                physicalDeletedArtifacts: lastRetentionRun.physicalDeletedArtifacts,
                physicalDeletedBytes: Number(lastRetentionRun.physicalDeletedBytes),
                orphanArtifactsDeleted: lastRetentionRun.orphanArtifactsDeleted,
              }
            : null,
        },
        estimatedCost: {
          currency: 'USD',
          executionCostUsd,
          storageCostUsd,
          totalCostUsd: executionCostUsd + storageCostUsd,
          estimated: true,
          assumptions: [
            'Execution cost assumes USD 0.001 per execution run.',
            'Storage cost assumes USD 0.023 per GB-month of persisted artifact/file bytes.',
            'Values are estimates for planning and are not an actual cloud invoice.',
          ],
        },
      };
    });
  }

  async checkExecutionQuota(tx: Tx, organizationId: string) {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
    const quota = await this.getOrCreateQuota(tx, organizationId);
    if (quota.monthlyExecutionLimit === null) return;
    const period = currentPeriod();
    const used = await tx.execution.count({
      where: { organizationId, submittedAt: { gte: period.start, lt: period.end } },
    });
    if (used >= quota.monthlyExecutionLimit) {
      throw new ForbiddenException('Monthly execution quota exceeded');
    }
  }

  async reserveStorage(tx: Tx, organizationId: string, size: number) {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
    const quota = await this.getOrCreateQuota(tx, organizationId);
    if (quota.storageLimitBytes !== null) {
      const fileSum = await tx.fileRecord.aggregate({ _sum: { size: true }, where: { organizationId } });
      const artifactSum = await tx.executionArtifact.aggregate({
        _sum: { size: true },
        where: { execution: { organizationId } },
      });
      const actual = (fileSum._sum.size ?? 0) + (artifactSum._sum.size ?? 0);
      const reserved = Number(quota.storageUsedBytes);
      const effective = Math.max(actual, reserved);
      if (effective + size > Number(quota.storageLimitBytes)) {
        throw new ForbiddenException('Storage quota exceeded');
      }
    }
    await tx.organizationQuota.update({
      where: { id: quota.id },
      data: { storageUsedBytes: { increment: BigInt(size) } },
    });
  }

  async adjustStorageUsage(organizationId: string, delta: number) {
    const quota = await this.prisma.organizationQuota.findUnique({ where: { organizationId } });
    if (!quota) return;
    const next = Number(quota.storageUsedBytes) + delta;
    await this.prisma.organizationQuota.update({
      where: { id: quota.id },
      data: { storageUsedBytes: BigInt(Math.max(0, next)) },
    });
  }

  async getOrCreateQuotaRecord(organizationId: string) {
    return this.getOrCreateQuota(this.prisma as any, organizationId);
  }
}