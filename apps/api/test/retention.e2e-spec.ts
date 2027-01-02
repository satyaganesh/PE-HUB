import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { StorageService } from '../src/storage/storage.service';
import { RetentionService } from '../src/retention/retention.service';
import * as fs from 'fs';
import * as path from 'path';

describe('Day 40 retention cleanup (e2e)', () => {
  let app: INestApplication;
  let storage: StorageService;
  let retention: RetentionService;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let storageBase: string;
  let artifactDir: string;

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function createUser(email: string, organizationId: string, role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER') {
    const user = await prisma.user.create({ data: { email, passwordHash: await argon2.hash('password123') } });
    await prisma.membership.create({ data: { userId: user.id, organizationId, role } });
    return user;
  }

  async function makeTenant() {
    const owner = await prisma.user.create({ data: { email: `owner-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: `Retention Org ${uid()}`, slug: `retention-org-${uid()}` } });
    await prisma.membership.create({ data: { userId: owner.id, organizationId: org.id, role: 'OWNER' } });
    const project = await prisma.project.create({ data: { organizationId: org.id, name: `Retention Project ${uid()}` } });
    const script = await prisma.testScript.create({ data: { projectId: project.id, name: 'Retention Script', content: 'export default function(){}' } });
    return { org, owner, project, script };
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
    const artifact = await prisma.executionArtifact.create({
      data: {
        executionId,
        artifactType: 'test_summary',
        storageReference: storageKey,
        contentType: 'application/json',
        size: actualSize,
        checksum,
      },
    });
    return { artifact, size: actualSize };
  }

  async function addReport(executionId: string, orgId: string, projectId: string, ownerId: string) {
    return prisma.report.create({
      data: {
        organizationId: orgId,
        projectId,
        executionId,
        title: 'Referenced report',
        createdById: ownerId,
        status: 'READY',
        content: {},
      },
    });
  }

  async function cleanup(organizationId?: string, retentionDays = 1) {
    return retention.cleanupExpired(organizationId ? { organizationId, retentionDays } : { retentionDays });
  }

  beforeAll(async () => {
    storageBase = path.join(process.cwd(), 'test-artifacts-day40-retention-' + Date.now());
    process.env.STORAGE_BASE_DIR = storageBase;
    artifactDir = path.join(storageBase, 'artifacts');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    storage = app.get(StorageService);
    retention = app.get(RetentionService);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    if (fs.existsSync(storageBase)) fs.rmSync(storageBase, { recursive: true, force: true });
  });

  it('deletes expired eligible executions and artifacts while keeping recent resources', async () => {
    const { org, owner, project, script } = await makeTenant();
    const old = await createExecution(org.id, project.id, script.id, owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const oldArtifact = await addArtifact(old.id, org.id, 100);
    const recent = await createExecution(org.id, project.id, script.id, owner.id, new Date());
    const recentArtifact = await addArtifact(recent.id, org.id, 50);

    const result = await cleanup(org.id, 1);

    expect(result.deletedExecutions).toBe(1);
    expect(result.deletedArtifacts).toBe(1);
    expect(result.freedBytes).toBe(BigInt(100));
    const quota = await prisma.organizationQuota.findUnique({ where: { organizationId: org.id } });
    expect(quota).not.toBeNull();
    expect(Number(quota!.storageUsedBytes)).toBe(50);
    expect(await prisma.execution.count({ where: { id: old.id } })).toBe(0);
    expect(await prisma.execution.count({ where: { id: recent.id } })).toBe(1);
    expect(fs.existsSync(path.join(artifactDir, oldArtifact.artifact.storageReference))).toBe(false);
    expect(fs.existsSync(path.join(artifactDir, recentArtifact.artifact.storageReference))).toBe(true);
  });

  it('protects expired executions referenced by valid reports and their artifacts', async () => {
    const { org, owner, project, script } = await makeTenant();
    const old = await createExecution(org.id, project.id, script.id, owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const { artifact } = await addArtifact(old.id, org.id, 80);
    const report = await addReport(old.id, org.id, project.id, owner.id);

    const result = await cleanup(org.id, 1);

    expect(result.deletedExecutions).toBe(0);
    expect(result.deletedArtifacts).toBe(0);
    expect(await prisma.execution.count({ where: { id: old.id } })).toBe(1);
    expect(await prisma.report.count({ where: { id: report.id } })).toBe(1);
    expect(fs.existsSync(path.join(artifactDir, artifact.storageReference))).toBe(true);
  });

  it('never deletes cross-tenant resources when cleaning a specific organization', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const oldA = await createExecution(a.org.id, a.project.id, a.script.id, a.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const oldB = await createExecution(b.org.id, b.project.id, b.script.id, b.owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(oldA.id, a.org.id, 40);
    await addArtifact(oldB.id, b.org.id, 40);

    const result = await cleanup(a.org.id, 1);

    expect(result.deletedExecutions).toBe(1);
    expect(await prisma.execution.count({ where: { id: oldA.id } })).toBe(0);
    expect(await prisma.execution.count({ where: { id: oldB.id } })).toBe(1);
  });

  it('is idempotent on repeated cleanup', async () => {
    const { org, owner, project, script } = await makeTenant();
    const old = await createExecution(org.id, project.id, script.id, owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    await addArtifact(old.id, org.id, 60);

    const first = await cleanup(org.id, 1);
    const second = await cleanup(org.id, 1);

    expect(first.deletedExecutions).toBe(1);
    expect(second.deletedExecutions).toBe(0);
    expect(second.deletedArtifacts).toBe(0);
    expect(second.freedBytes).toBe(BigInt(0));
  });

  it('rolls back metadata and quota on execution deletion failure, then retries cleanly', async () => {
    const { org, owner, project, script } = await makeTenant();
    const broken = await createExecution(org.id, project.id, script.id, owner.id, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
    const valid = await createExecution(org.id, project.id, script.id, owner.id, new Date(Date.now() - 9 * 24 * 60 * 60 * 1000));
    const brokenArtifact = await addArtifact(broken.id, org.id, 50);
    await addArtifact(valid.id, org.id, 70);

    await prisma.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION retention_block_delete_fn() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated delete failure'; END; $$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER retention_block_delete BEFORE DELETE ON "Execution" FOR EACH ROW EXECUTE FUNCTION retention_block_delete_fn()`,
    );

    try {
      const first = await cleanup(org.id, 1);
      expect(first.deletedExecutions).toBe(0);
      expect(first.errors.length).toBeGreaterThan(0);
      expect(await prisma.execution.count({ where: { id: broken.id } })).toBe(1);
      expect(await prisma.execution.count({ where: { id: valid.id } })).toBe(1);
      const quota = await prisma.organizationQuota.findUnique({ where: { organizationId: org.id } });
      expect(Number(quota!.storageUsedBytes)).toBe(120);
      expect(fs.existsSync(path.join(artifactDir, brokenArtifact.artifact.storageReference))).toBe(true);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS retention_block_delete ON "Execution"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS retention_block_delete_fn()`);
    }

    const second = await cleanup(org.id, 1);
    expect(second.deletedExecutions).toBe(2);
    expect(second.errors).toHaveLength(0);
    expect(await prisma.execution.count({ where: { id: broken.id } })).toBe(0);
    expect(await prisma.execution.count({ where: { id: valid.id } })).toBe(0);
    const quota = await prisma.organizationQuota.findUnique({ where: { organizationId: org.id } });
    expect(Number(quota!.storageUsedBytes)).toBe(0);
    expect(fs.existsSync(path.join(artifactDir, brokenArtifact.artifact.storageReference))).toBe(false);
  });
});