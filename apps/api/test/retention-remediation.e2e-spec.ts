import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import { QuotasService } from '../src/quotas/quotas.service';
import { RetentionService, LOCK_NAMESPACE } from '../src/retention/retention.service';
import * as argon2 from 'argon2';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';

describe('Day 40 retention audit and recovery (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let retention: RetentionService;
  let storageBase: string;
  let artifactDir: string;

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function makeTenant() {
    const owner = await prisma.user.create({ data: { email: `owner-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: `Remediation Org ${uid()}`, slug: `remediation-org-${uid()}` } });
    await prisma.membership.create({ data: { userId: owner.id, organizationId: org.id, role: 'OWNER' } });
    const project = await prisma.project.create({ data: { organizationId: org.id, name: `Remediation Project ${uid()}` } });
    const script = await prisma.testScript.create({ data: { projectId: project.id, name: 'Remediation Script', content: 'export default function(){}' } });
    return { owner, org, project, script };
  }

  async function createExecution(orgId: string, projectId: string, scriptId: string, ownerId: string, submittedAt: Date, status = 'COMPLETED') {
    return prisma.execution.create({
      data: {
        organizationId: orgId,
        projectId,
        createdByUserId: ownerId,
        scriptId,
        scriptVersion: 1,
        scriptContentHash: 'hash',
        executorType: 'k6',
        executorVersion: 'test',
        status: status as any,
        durationSeconds: 60,
        requestHash: 'hash',
        snapshot: {},
        snapshotHash: 'hash',
        attemptNumber: 0,
        version: 1,
        submittedAt,
      },
    });
  }

  async function addArtifact(executionId: string, orgId: string, size = 100) {
    const content = Buffer.alloc(size, 7);
    const { storageKey, size: actualSize, checksum } = await storage.saveArtifact(content, 'application/json', orgId);
    return prisma.executionArtifact.create({
      data: {
        executionId,
        artifactType: 'test_summary',
        storageReference: storageKey,
        contentType: 'application/json',
        size: actualSize,
        checksum,
      },
    });
  }

  async function cleanup(organizationId?: string, organizationIds?: string[]) {
    if (organizationId) {
      return retention.cleanupExpired({ organizationId, retentionDays: 1 });
    }
    return retention.cleanupExpired({ retentionDays: 1, organizationIds });
  }

  async function latestRun(organizationId: string) {
    return prisma.retentionRun.findFirst({
      where: { organizationId, scope: 'ORGANIZATION' },
      orderBy: { startedAt: 'desc' },
    });
  }

  async function acquireOrgLock(organizationId: string) {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const key = (await client.query('SELECT hashtext($1)::int AS key', [organizationId])).rows[0].key;
    await client.query('SELECT pg_advisory_lock($1, $2)', [LOCK_NAMESPACE, key]);
    return {
      release: async () => {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, key]).catch(() => undefined);
        await client.end().catch(() => undefined);
      },
    };
  }

  beforeAll(async () => {
    storageBase = path.join(process.cwd(), 'test-artifacts-day40-remediation-' + Date.now());
    process.env.STORAGE_BASE_DIR = storageBase;
    artifactDir = path.join(storageBase, 'artifacts');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
    retention = app.get(RetentionService);

    await prisma.executionArtifact.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.report.deleteMany();
    await prisma.artifactReservation.deleteMany();
    await prisma.retentionRun.deleteMany();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    if (fs.existsSync(storageBase)) fs.rmSync(storageBase, { recursive: true, force: true });
  });

  it('creates separate organization runs plus a global run, and usage shows only org results', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const oldA = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const oldB = await createExecution(b.org.id, b.project.id, b.script.id, b.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const artifactA = await addArtifact(oldA.id, a.org.id, 120);
    await addArtifact(oldB.id, b.org.id, 80);

    const startedAt = new Date();
    const result = await cleanup(undefined, [a.org.id, b.org.id]);
    expect(result.scope).toBe('GLOBAL');
    expect(result.organizations).toHaveLength(2);
    expect(result.deletedExecutions).toBe(2);

    const runA = await latestRun(a.org.id);
    const runB = await latestRun(b.org.id);
    expect(runA).not.toBeNull();
    expect(runB).not.toBeNull();
    expect(runA!.scope).toBe('ORGANIZATION');
    expect(runA!.deletedExecutions).toBe(1);
    expect(runA!.deletedArtifacts).toBe(1);
    expect(runA!.freedBytes).toBe(BigInt(120));
    expect(runA!.physicalDeletedArtifacts).toBe(1);
    expect(runB!.deletedExecutions).toBe(1);
    expect(runB!.freedBytes).toBe(BigInt(80));

    const globalRun = await prisma.retentionRun.findFirst({
      where: { scope: 'GLOBAL', startedAt: { gte: startedAt } },
      orderBy: { startedAt: 'desc' },
    });
    expect(globalRun).not.toBeNull();
    expect(globalRun!.organizationId).toBeNull();
    expect(globalRun!.deletedExecutions).toBe(0);
    expect(globalRun!.deletedReports).toBe(0);
    expect(globalRun!.deletedArtifacts).toBe(0);
    expect(globalRun!.physicalDeletedArtifacts).toBe(0);

    const usageA = await prisma.organizationQuota.findUnique({ where: { organizationId: a.org.id } });
    expect(Number(usageA!.storageUsedBytes)).toBe(0);
    expect(await prisma.execution.count({ where: { id: oldA.id } })).toBe(0);
    expect(await prisma.execution.count({ where: { id: oldB.id } })).toBe(0);
    expect(artifactA.storageReference).toBeTruthy();
    expect(startedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('keeps one organization failure from blocking other organizations', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const brokenA = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const oldB = await createExecution(b.org.id, b.project.id, b.script.id, b.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(brokenA.id, a.org.id, 50);
    await addArtifact(oldB.id, b.org.id, 70);

    const fn = `retention_block_a_${uid()}`;
    await prisma.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated delete failure'; END; $$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER retention_block_a BEFORE DELETE ON "Execution" FOR EACH ROW WHEN (OLD."organizationId" = '${a.org.id}') EXECUTE FUNCTION ${fn}()`,
    );

    try {
      const result = await cleanup(undefined, [a.org.id, b.org.id]);
      expect(result.organizations).toHaveLength(2);

      const runA = await latestRun(a.org.id);
      const runB = await latestRun(b.org.id);
      expect(runA!.status).toBe('COMPLETED_WITH_ERRORS');
      expect(runA!.deletedExecutions).toBe(0);
      expect((runA!.errors as any[]).length).toBeGreaterThan(0);
      expect(await prisma.execution.count({ where: { id: brokenA.id } })).toBe(1);

      expect(runB!.status).toBe('COMPLETED');
      expect(runB!.deletedExecutions).toBe(1);
      expect(await prisma.execution.count({ where: { id: oldB.id } })).toBe(0);
      expect(Number((await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: b.org.id } })).storageUsedBytes)).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS retention_block_a ON "Execution"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });

  it('recovers stale RUNNING runs only when the lock is free and preserves counts', async () => {
    const a = await makeTenant();
    const run = await prisma.retentionRun.create({
      data: {
        organizationId: a.org.id,
        scope: 'ORGANIZATION',
        status: 'RUNNING',
        deletedExecutions: 3,
        deletedArtifacts: 4,
        freedBytes: BigInt(1000),
        errors: [],
      },
    });

    const lock = await acquireOrgLock(a.org.id);
    expect(await retention.recoverStaleRuns()).toBe(0);
    let after = await prisma.retentionRun.findUnique({ where: { id: run.id } });
    expect(after!.status).toBe('RUNNING');

    await lock.release();
    expect(await retention.recoverStaleRuns()).toBe(1);
    after = await prisma.retentionRun.findUnique({ where: { id: run.id } });
    expect(after!.status).toBe('ABANDONED');
    expect(after!.deletedExecutions).toBe(3);
    expect(after!.deletedArtifacts).toBe(4);
    expect(after!.freedBytes).toBe(BigInt(1000));
    expect(JSON.stringify(after!.errors)).toContain('Recovered stale RUNNING run');

    expect(await retention.recoverStaleRuns()).toBe(0);
    after = await prisma.retentionRun.findUnique({ where: { id: run.id } });
    expect(after!.status).toBe('ABANDONED');
  });

  it('accounts physical deletion failures separately and completes pending deletions later', async () => {
    const a = await makeTenant();
    const execution = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const artifact = await addArtifact(execution.id, a.org.id, 90);

    const originalDelete = storage.deleteArtifact.bind(storage);
    const spy = jest.spyOn(storage, 'deleteArtifact').mockImplementation((key: string) =>
      key === artifact.storageReference ? Promise.reject(new Error('disk full')) : originalDelete(key),
    );
    const first = await cleanup(a.org.id);
    expect(first.deletedExecutions).toBe(1);
    expect(first.freedBytes).toBe(BigInt(90));
    expect(first.physicalDeletedArtifacts).toBe(0);
    expect(first.physicalDeletedBytes).toBe(BigInt(0));
    expect(first.errors.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(artifactDir, artifact.storageReference))).toBe(true);

    const firstRun = await latestRun(a.org.id);
    expect(firstRun!.status).toBe('COMPLETED_WITH_ERRORS');
    expect(firstRun!.freedBytes).toBe(BigInt(90));
    expect(firstRun!.physicalDeletedArtifacts).toBe(0);
    spy.mockRestore();

    const second = await cleanup(a.org.id);
    expect(second.deletedExecutions).toBe(0);
    expect(second.physicalDeletedArtifacts).toBe(1);
    expect(second.physicalDeletedBytes).toBe(BigInt(90));
    expect(second.errors).toHaveLength(0);
    expect(fs.existsSync(path.join(artifactDir, artifact.storageReference))).toBe(false);
    expect(Number((await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: a.org.id } })).storageUsedBytes)).toBe(0);
  });

  it('keeps global orphan accounting separate from organization storage accounting', async () => {
    const a = await makeTenant();
    const execution = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(execution.id, a.org.id, 40);

    const orphanPath = path.join(artifactDir, `orphan-${uid()}`);
    fs.writeFileSync(orphanPath, Buffer.alloc(25, 1));

    const result = await cleanup(undefined, [a.org.id]);
    expect(result.scope).toBe('GLOBAL');

    const runA = await latestRun(a.org.id);
    const globalRun = await prisma.retentionRun.findFirst({
      where: { scope: 'GLOBAL', startedAt: { gte: new Date(Date.now() - 10_000) } },
      orderBy: { startedAt: 'desc' },
    });
    expect(runA!.orphanArtifactsDeleted).toBe(0);
    expect(runA!.deletedArtifacts).toBe(1);
    expect(globalRun).not.toBeNull();
    expect(globalRun!.organizationId).toBeNull();
    expect(globalRun!.orphanArtifactsDeleted).toBeGreaterThanOrEqual(1);
    expect(globalRun!.physicalDeletedBytes).toBeGreaterThanOrEqual(BigInt(25));
    expect(fs.existsSync(orphanPath)).toBe(false);
  });

  it('prevents conflicting global cleanup from concurrent service instances', async () => {
    const a = await makeTenant();
    const execution = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(execution.id, a.org.id, 60);

    const quotas = app.get(QuotasService);
    const secondRetention = new RetentionService(prisma, storage, quotas);
    const delay = jest.spyOn(storage, 'reconcileOrphansWithStats').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return { deleted: 0, freedBytes: BigInt(0) };
    });

    await prisma.retentionRun.deleteMany({ where: { scope: 'GLOBAL' } });
    const before = Date.now();
    const results = await Promise.all([
      retention.cleanupExpired({ retentionDays: 1, organizationIds: [a.org.id] }),
      secondRetention.cleanupExpired({ retentionDays: 1, organizationIds: [a.org.id] }),
    ]);
    delay.mockRestore();

    expect(results.some((result) => !result.skipped)).toBe(true);
    expect(results.filter((result) => !result.skipped)).toHaveLength(1);
    const globalRuns = await prisma.retentionRun.findMany({
      where: { scope: 'GLOBAL', startedAt: { gte: new Date(before - 1000) } },
    });
    expect(globalRuns).toHaveLength(1);
    const orgRuns = await prisma.retentionRun.findMany({
      where: { organizationId: a.org.id, scope: 'ORGANIZATION', startedAt: { gte: new Date(before - 1000) } },
    });
    expect(orgRuns).toHaveLength(1);
  });

  it('prevents concurrent cleanup of the same organization', async () => {
    const a = await makeTenant();
    const execution = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(execution.id, a.org.id, 60);

    const quotas = app.get(QuotasService);
    const secondRetention = new RetentionService(prisma, storage, quotas);
    const originalDelete = storage.deleteArtifact.bind(storage);
    let delayed = false;
    const delay = jest.spyOn(storage, 'deleteArtifact').mockImplementation(async (key: string) => {
      if (!delayed) {
        delayed = true;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      return originalDelete(key);
    });

    await prisma.retentionRun.deleteMany({ where: { organizationId: a.org.id } });
    const before = Date.now();
    const results = await Promise.all([
      retention.cleanupExpired({ organizationId: a.org.id, retentionDays: 1 }),
      secondRetention.cleanupExpired({ organizationId: a.org.id, retentionDays: 1 }),
    ]);
    delay.mockRestore();

    expect(results.some((result) => !result.skipped)).toBe(true);
    expect(results.filter((result) => !result.skipped)).toHaveLength(1);
    expect(results.filter((result) => result.skipped)).toHaveLength(1);

    const orgRuns = await prisma.retentionRun.findMany({
      where: { organizationId: a.org.id, scope: 'ORGANIZATION', startedAt: { gte: new Date(before - 1000) } },
    });
    expect(orgRuns).toHaveLength(1);
    expect(orgRuns[0].status).toBe('COMPLETED');
  });

  it('enforces RetentionRun scope and organization attribution constraints', async () => {
    const { org } = await makeTenant();

    const organizationRun = await prisma.retentionRun.create({
      data: { organizationId: org.id, scope: 'ORGANIZATION', status: 'COMPLETED' },
    });
    const globalRun = await prisma.retentionRun.create({
      data: { scope: 'GLOBAL', status: 'COMPLETED' },
    });
    const unattributedRun = await prisma.retentionRun.create({
      data: { scope: 'UNATTRIBUTED', status: 'COMPLETED' },
    });

    expect(organizationRun.organizationId).toBe(org.id);
    expect(globalRun.organizationId).toBeNull();
    expect(unattributedRun.organizationId).toBeNull();

    await expect(
      prisma.retentionRun.create({ data: { scope: 'ORGANIZATION', status: 'COMPLETED' } }),
    ).rejects.toThrow();
    await expect(
      prisma.retentionRun.create({ data: { organizationId: org.id, scope: 'GLOBAL', status: 'COMPLETED' } }),
    ).rejects.toThrow();
    await expect(
      prisma.retentionRun.create({ data: { organizationId: org.id, scope: 'UNATTRIBUTED', status: 'COMPLETED' } }),
    ).rejects.toThrow();
  });
});