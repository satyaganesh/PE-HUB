import { Injectable, Logger } from '@nestjs/common';
import { ExecutionStatus } from '@prisma/client';
import { Client } from 'pg';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { QuotasService } from '../quotas/quotas.service';
import * as fs from 'fs';
import * as path from 'path';

const TERMINAL_STATUSES: ExecutionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];
const RETENTION_DAYS_FALLBACK = Number(process.env.RETENTION_DAYS ?? 30);
export const LOCK_NAMESPACE = 404040;

export interface RetentionCleanupResult {
  runId: string;
  skipped?: boolean;
  scope?: 'ORGANIZATION' | 'GLOBAL';
  status?: string;
  organizationId?: string | null;
  deletedExecutions: number;
  deletedReports: number;
  deletedArtifacts: number;
  freedBytes: bigint;
  physicalDeletedArtifacts: number;
  physicalDeletedBytes: bigint;
  orphanArtifactsDeleted: number;
  errors: string[];
  organizations?: RetentionCleanupResult[];
}

@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private quotas: QuotasService,
  ) {}

  async recoverStaleRuns(): Promise<number> {
    const runs = await this.prisma.retentionRun.findMany({ where: { status: 'RUNNING' } });
    let recovered = 0;
    for (const run of runs) {
      const isGlobal = run.scope === 'GLOBAL' || run.scope === 'UNATTRIBUTED' || !run.organizationId;
      const { client, key, locked } = isGlobal
        ? await this.tryGlobalLock()
        : await this.tryOrgLock(run.organizationId!);
      if (!locked) {
        await client.end().catch(() => undefined);
        continue;
      }
      try {
        const errors = Array.isArray(run.errors) ? [...(run.errors as string[])] : [];
        errors.push('Recovered stale RUNNING run (no active cleanup lock)');
        const updated = await this.prisma.retentionRun.updateMany({
          where: { id: run.id, status: 'RUNNING' },
          data: { status: 'ABANDONED', completedAt: new Date(), errors },
        });
        if (updated.count > 0) recovered++;
      } finally {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, key]).catch(() => undefined);
        await client.end().catch(() => undefined);
      }
    }
    return recovered;
  }

  async cleanupExpired(options: { organizationId?: string; retentionDays?: number; organizationIds?: string[] } = {}): Promise<RetentionCleanupResult> {
    if (options.organizationId) {
      return this.runOrganization(options.organizationId, options.retentionDays);
    }
    return this.runGlobal(options.retentionDays, options.organizationIds);
  }

  private async runOrganization(organizationId: string, retentionDays?: number): Promise<RetentionCleanupResult> {
    const { client, key, locked } = await this.tryOrgLock(organizationId);
    if (!locked) {
      await client.end().catch(() => undefined);
      return this.skippedResult(organizationId);
    }
    try {
      return await this.executeOrganizationCleanup(organizationId, retentionDays);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, key]).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }

  private async executeOrganizationCleanup(organizationId: string, retentionDays?: number): Promise<RetentionCleanupResult> {
    const run = await this.prisma.retentionRun.create({
      data: { organizationId, scope: 'ORGANIZATION', status: 'RUNNING' },
    });

    const result: RetentionCleanupResult = {
      runId: run.id,
      scope: 'ORGANIZATION',
      organizationId,
      deletedExecutions: 0,
      deletedReports: 0,
      deletedArtifacts: 0,
      freedBytes: BigInt(0),
      physicalDeletedArtifacts: 0,
      physicalDeletedBytes: BigInt(0),
      orphanArtifactsDeleted: 0,
      errors: [],
    };

    try {
      const quota = await this.quotas.getOrCreateQuotaRecord(organizationId);
      const resolvedRetentionDays = retentionDays ?? quota.retentionDays ?? RETENTION_DAYS_FALLBACK;
      const cutoff = new Date(Date.now() - resolvedRetentionDays * 24 * 60 * 60 * 1000);

      const referencedExecutionIds = new Set(
        (await this.prisma.report.findMany({ where: { organizationId, executionId: { not: null } }, select: { executionId: true } }))
          .map((report) => report.executionId!)
          .filter(Boolean),
      );
      const protectedWhere = referencedExecutionIds.size > 0 ? { id: { notIn: [...referencedExecutionIds] } } : {};
      const executions = await this.prisma.execution.findMany({
        where: {
          organizationId,
          status: { in: TERMINAL_STATUSES },
          submittedAt: { lt: cutoff },
          ...protectedWhere,
        },
      });

      for (const execution of executions) {
        const artifacts = await this.prisma.executionArtifact.findMany({ where: { executionId: execution.id } });
        const artifactBytes = artifacts.reduce((sum, artifact) => sum + artifact.size, 0);

        try {
          await this.prisma.$transaction(async (tx) => {
            await tx.executionArtifact.deleteMany({ where: { executionId: execution.id } });
            await tx.execution.delete({ where: { id: execution.id } });
            const artifactKeys = artifacts.map((artifact) => artifact.storageReference);
            if (artifactKeys.length > 0) {
              await tx.artifactReservation.updateMany({
                where: { storageKey: { in: artifactKeys } },
                data: { metadataDeletedAt: new Date() },
              });
            }
            const remainingFiles = await tx.fileRecord.aggregate({ _sum: { size: true }, where: { organizationId } });
            const remainingArtifacts = await tx.executionArtifact.aggregate({
              _sum: { size: true },
              where: { execution: { organizationId } },
            });
            const remaining = (remainingFiles._sum.size ?? 0) + (remainingArtifacts._sum.size ?? 0);
            await tx.organizationQuota.update({
              where: { organizationId },
              data: { storageUsedBytes: BigInt(remaining) },
            });
            await tx.retentionRun.update({
              where: { id: run.id },
              data: {
                deletedExecutions: { increment: 1 },
                deletedArtifacts: { increment: artifacts.length },
                freedBytes: { increment: BigInt(artifactBytes) },
              },
            });
          });

          for (const artifact of artifacts) {
            try {
              await this.storage.deleteArtifact(artifact.storageReference);
              await this.prisma.artifactReservation.deleteMany({ where: { storageKey: artifact.storageReference } }).catch(() => undefined);
              result.physicalDeletedArtifacts++;
              result.physicalDeletedBytes += BigInt(artifact.size);
            } catch (err) {
              result.errors.push(`artifact ${artifact.storageReference}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          result.deletedExecutions++;
          result.deletedArtifacts += artifacts.length;
          result.freedBytes += BigInt(artifactBytes);
        } catch (err) {
          result.errors.push(`execution ${execution.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const reports = await this.prisma.report.findMany({
        where: { organizationId, createdAt: { lt: cutoff } },
      });
      for (const report of reports) {
        try {
          await this.prisma.$transaction(async (tx) => {
            await tx.report.delete({ where: { id: report.id } });
            await tx.retentionRun.update({
              where: { id: run.id },
              data: { deletedReports: { increment: 1 } },
            });
          });
          result.deletedReports++;
        } catch (err) {
          result.errors.push(`report ${report.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      await this.completePendingPhysicalDeletions(run.id, organizationId, result);
      await this.reconcileStaleReservations(run.id, organizationId, result);
    } catch (err) {
      result.errors.push(`cleanup: ${err instanceof Error ? err.message : String(err)}`);
      this.logger.error('Retention cleanup failed', { error: err instanceof Error ? err.stack : err });
    }

    const status = result.errors.length > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
    await this.prisma.retentionRun.updateMany({
      where: { id: run.id, status: 'RUNNING' },
      data: {
        status,
        completedAt: new Date(),
        errors: result.errors,
        physicalDeletedArtifacts: result.physicalDeletedArtifacts,
        physicalDeletedBytes: result.physicalDeletedBytes,
        orphanArtifactsDeleted: result.orphanArtifactsDeleted,
      },
    });

    return result;
  }

  private async runGlobal(retentionDays?: number, organizationIds?: string[]): Promise<RetentionCleanupResult> {
    const { client, key, locked } = await this.tryGlobalLock();
    if (!locked) {
      await client.end().catch(() => undefined);
      return this.skippedGlobalResult();
    }
    try {
      const organizations = organizationIds
        ? await this.prisma.organization.findMany({ where: { id: { in: organizationIds } }, orderBy: { id: 'asc' } })
        : await this.prisma.organization.findMany({ orderBy: { id: 'asc' } });
      const organizationResults: RetentionCleanupResult[] = [];
      for (const organization of organizations) {
        const orgResult = await this.runOrganization(organization.id, retentionDays);
        organizationResults.push(orgResult);
      }

      const globalRun = await this.prisma.retentionRun.create({
        data: { scope: 'GLOBAL', status: 'RUNNING' },
      });
      const globalResult: RetentionCleanupResult = {
        runId: globalRun.id,
        scope: 'GLOBAL',
        organizationId: null,
        deletedExecutions: 0,
        deletedReports: 0,
        deletedArtifacts: 0,
        freedBytes: BigInt(0),
        physicalDeletedArtifacts: 0,
        physicalDeletedBytes: BigInt(0),
        orphanArtifactsDeleted: 0,
        errors: [],
        organizations: organizationResults,
      };

      try {
        const stats = await this.storage.reconcileOrphansWithStats();
        await this.prisma.retentionRun.updateMany({
          where: { id: globalRun.id, status: 'RUNNING' },
          data: {
            deletedArtifacts: stats.deleted,
            freedBytes: { increment: stats.freedBytes },
            physicalDeletedArtifacts: stats.deleted,
            physicalDeletedBytes: { increment: stats.freedBytes },
            orphanArtifactsDeleted: stats.deleted,
            status: 'COMPLETED',
            completedAt: new Date(),
          },
        });
        globalResult.deletedArtifacts += stats.deleted;
        globalResult.freedBytes += stats.freedBytes;
        globalResult.physicalDeletedArtifacts += stats.deleted;
        globalResult.physicalDeletedBytes += stats.freedBytes;
        globalResult.orphanArtifactsDeleted += stats.deleted;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        globalResult.errors.push(`orphan reconciliation: ${message}`);
        await this.prisma.retentionRun.updateMany({
          where: { id: globalRun.id, status: 'RUNNING' },
          data: { status: 'COMPLETED_WITH_ERRORS', completedAt: new Date(), errors: globalResult.errors },
        });
      }

      const totals = organizationResults.reduce(
        (acc, item) => {
          acc.deletedExecutions += item.deletedExecutions;
          acc.deletedReports += item.deletedReports;
          acc.deletedArtifacts += item.deletedArtifacts;
          acc.freedBytes += item.freedBytes;
          acc.physicalDeletedArtifacts += item.physicalDeletedArtifacts;
          acc.physicalDeletedBytes += item.physicalDeletedBytes;
          acc.orphanArtifactsDeleted += item.orphanArtifactsDeleted;
          acc.errors.push(...item.errors);
          return acc;
        },
        {
          deletedExecutions: 0,
          deletedReports: 0,
          deletedArtifacts: 0,
          freedBytes: BigInt(0),
          physicalDeletedArtifacts: 0,
          physicalDeletedBytes: BigInt(0),
          orphanArtifactsDeleted: 0,
          errors: [] as string[],
        },
      );

      globalResult.deletedExecutions = totals.deletedExecutions;
      globalResult.deletedReports = totals.deletedReports;
      globalResult.deletedArtifacts += totals.deletedArtifacts;
      globalResult.freedBytes += totals.freedBytes;
      globalResult.physicalDeletedArtifacts += totals.physicalDeletedArtifacts;
      globalResult.physicalDeletedBytes += totals.physicalDeletedBytes;
      globalResult.orphanArtifactsDeleted += totals.orphanArtifactsDeleted;
      globalResult.errors.push(...totals.errors);

      return globalResult;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, key]).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }

  private async completePendingPhysicalDeletions(runId: string, organizationId: string, result: RetentionCleanupResult): Promise<void> {
    const pending = await this.prisma.artifactReservation.findMany({
      where: { organizationId, metadataDeletedAt: { not: null } },
    });

    for (const reservation of pending) {
      const metadata = await this.prisma.executionArtifact.findFirst({ where: { storageReference: reservation.storageKey } });
      if (metadata) continue;

      const filePath = path.join(this.artifactDirectory(), reservation.storageKey);
      try {
        let size = 0;
        try {
          size = fs.statSync(filePath).size;
        } catch {
          size = 0;
        }
        await this.storage.deleteArtifact(reservation.storageKey);
        await this.prisma.artifactReservation.delete({ where: { id: reservation.id } }).catch(() => undefined);
        result.physicalDeletedArtifacts++;
        result.physicalDeletedBytes += BigInt(size || Number(reservation.size));
      } catch (err) {
        result.errors.push(`pending artifact ${reservation.storageKey}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async reconcileStaleReservations(runId: string, organizationId: string, result: RetentionCleanupResult): Promise<void> {
    const reservations = await this.prisma.artifactReservation.findMany({ where: { organizationId } });

    for (const reservation of reservations) {
      const metadata = await this.prisma.executionArtifact.findFirst({ where: { storageReference: reservation.storageKey } });
      if (metadata) {
        if (reservation.state !== 'PUBLISHED') {
          await this.prisma.artifactReservation.update({
            where: { id: reservation.id },
            data: { state: 'PUBLISHED', status: 'PUBLISHED', publishedAt: new Date() },
          }).catch(() => undefined);
        }
        continue;
      }

      if (reservation.metadataDeletedAt) continue;

      const expired = reservation.leaseUntil
        ? reservation.leaseUntil.getTime() <= Date.now()
        : Date.now() - reservation.createdAt.getTime() >= 5 * 60 * 1000;

      if (!expired) continue;

      const filePath = path.join(this.artifactDirectory(), reservation.storageKey);
      try {
        let size = 0;
        try {
          size = fs.statSync(filePath).size;
        } catch {
          size = 0;
        }
        await this.storage.deleteArtifact(reservation.storageKey);
        await this.prisma.artifactReservation.delete({ where: { id: reservation.id } });
        await this.quotas.adjustStorageUsage(organizationId, -Number(reservation.size));
        result.physicalDeletedArtifacts++;
        result.physicalDeletedBytes += BigInt(size || Number(reservation.size));
        result.freedBytes += reservation.size;
      } catch (err) {
        result.errors.push(`stale reservation ${reservation.storageKey}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private skippedResult(organizationId: string): RetentionCleanupResult {
    return {
      runId: '',
      skipped: true,
      scope: 'ORGANIZATION',
      organizationId,
      deletedExecutions: 0,
      deletedReports: 0,
      deletedArtifacts: 0,
      freedBytes: BigInt(0),
      physicalDeletedArtifacts: 0,
      physicalDeletedBytes: BigInt(0),
      orphanArtifactsDeleted: 0,
      errors: ['skipped: cleanup already in progress for this organization'],
    };
  }

  private skippedGlobalResult(): RetentionCleanupResult {
    return {
      runId: '',
      skipped: true,
      scope: 'GLOBAL',
      organizationId: null,
      deletedExecutions: 0,
      deletedReports: 0,
      deletedArtifacts: 0,
      freedBytes: BigInt(0),
      physicalDeletedArtifacts: 0,
      physicalDeletedBytes: BigInt(0),
      orphanArtifactsDeleted: 0,
      errors: ['skipped: global cleanup already in progress'],
    };
  }

  private artifactDirectory(): string {
    const baseDir = process.env.STORAGE_BASE_DIR ?? path.join(process.cwd(), 'uploads');
    return path.join(baseDir, 'artifacts');
  }

  private async tryOrgLock(organizationId: string): Promise<{ client: Client; key: number; locked: boolean }> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const keyResult = await client.query('SELECT hashtext($1)::int AS key', [organizationId]);
    const key = keyResult.rows[0].key;
    const lockResult = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [LOCK_NAMESPACE, key]);
    return { client, key, locked: lockResult.rows[0].locked };
  }

  private async tryGlobalLock(): Promise<{ client: Client; key: number; locked: boolean }> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const lockResult = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [LOCK_NAMESPACE, 0]);
    return { client, key: 0, locked: lockResult.rows[0].locked };
  }
}