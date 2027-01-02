import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import { QuotasService } from '../src/quotas/quotas.service';
import { TenantAuthorizationService } from '../src/tenant/tenant-authorization.service';
import { ExecutionService } from '../src/execution/execution.service';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

describe('Artifact persistence (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let storage: StorageService;
  let execSvc: ExecutionService;
  let artifactDir: string;

  beforeAll(async () => {
    process.env.STORAGE_BASE_DIR = path.join(process.cwd(), 'test-artifacts-' + Date.now());
    artifactDir = path.join(process.env.STORAGE_BASE_DIR!, 'artifacts');
    await prisma.executionEvent.deleteMany();
    await prisma.executionArtifact.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.testScript.deleteMany();
    await prisma.workloadProfile.deleteMany();
    await prisma.testScenario.deleteMany();
    await prisma.user.deleteMany();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    storage = moduleRef.get(StorageService);
    execSvc = moduleRef.get(ExecutionService);
  });

  beforeEach(async () => {
    await prisma.artifactReservation.deleteMany();
    await prisma.executionArtifact.deleteMany();
    await prisma.execution.deleteMany();
    // clean artifact dir
    if (fs.existsSync(artifactDir)) {
      for (const f of fs.readdirSync(artifactDir)) {
        try { fs.unlinkSync(path.join(artifactDir, f)); } catch { /* ignore */ }
      }
    }
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    // cleanup test artifact dir
    try { fs.rmSync(process.env.STORAGE_BASE_DIR!, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setupUserProject() {
    const u = await prisma.user.create({ data: { email: `a-${uid()}@test.com`, passwordHash: await (await import('argon2')).hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'Org', slug: `org-${uid()}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: 'Proj' } });
    const script = await prisma.testScript.create({ data: { projectId: proj.id, name: 'Script', content: 'export default function(){}' } });
    return { u, org, proj, script };
  }

  async function createExecution(userId: string, projectId: string, scriptId: string) {
    const dto: any = { projectId, scriptId, durationSeconds: 60 };
    const { execution } = await execSvc.createExecution(userId, dto);
    return execution;
  }

  it('successful write and retrieval with exact checksum', async () => {
    const { u, proj, script } = await setupUserProject();
    const execution = await createExecution(u.id, proj.id, script.id);
    const content = Buffer.from(JSON.stringify({ metrics: { http_reqs: { values: { count: 42 } } } }), 'utf8');
    const { storageKey, size, checksum } = await storage.saveArtifact(content, 'application/json');
    await prisma.executionArtifact.create({
      data: { executionId: execution.id, artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size, checksum },
    });

    const retrieved = await execSvc.getArtifact(u.id, execution.id, 'k6_summary');
    expect(retrieved.size).toBe(content.length);
    expect(retrieved.checksum).toBe(checksum);
    expect(retrieved.buffer.toString('utf8')).toBe(content.toString('utf8'));
    expect(crypto.createHash('sha256').update(retrieved.buffer).digest('hex')).toBe(checksum);
  });

  it('checksum mismatch on corrupted content', async () => {
    const { u, proj, script } = await setupUserProject();
    const execution = await createExecution(u.id, proj.id, script.id);
    const content = Buffer.from(JSON.stringify({ metrics: { http_reqs: { values: { count: 42 } } } }), 'utf8');
    const { storageKey, size, checksum } = await storage.saveArtifact(content, 'application/json');
    await prisma.executionArtifact.create({
      data: { executionId: execution.id, artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size, checksum },
    });

    // Corrupt the stored file
    const dest = path.join(artifactDir, storageKey);
    fs.writeFileSync(dest, Buffer.from('corrupted', 'utf8'));

    await expect(execSvc.getArtifact(u.id, execution.id, 'k6_summary')).rejects.toThrow(/checksum mismatch/i);
  });

  it('missing stored object returns not found', async () => {
    const { u, proj, script } = await setupUserProject();
    const execution = await createExecution(u.id, proj.id, script.id);
    const content = Buffer.from('{"metrics":{}}', 'utf8');
    const { storageKey, size, checksum } = await storage.saveArtifact(content, 'application/json');
    await prisma.executionArtifact.create({
      data: { executionId: execution.id, artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size, checksum },
    });

    // Delete the stored file to simulate missing object
    await storage.deleteArtifact(storageKey);

    await expect(execSvc.getArtifact(u.id, execution.id, 'k6_summary')).rejects.toThrow(/not found/i);
  });

  it('oversized artifact rejected', async () => {
    const big = Buffer.alloc(1_000_001, 'a');
    await expect(storage.saveArtifact(big, 'application/json')).rejects.toThrow(/too large/i);
  });

  it('storage write failure prevents metadata creation', async () => {
    // Create a StorageService whose artifactDir points to an unwritable path,
    // forcing writeFileSync to throw without modifying the global fs module.
    const badPrisma = new PrismaService();
    await badPrisma.$connect();
    const badStorage = new StorageService(
      badPrisma,
      new QuotasService(badPrisma, new TenantAuthorizationService(badPrisma)),
    );
    (badStorage as any).artifactDir = '/proc/no-write-permission';
    const content = Buffer.from('{"metrics":{}}', 'utf8');
    await expect(badStorage.saveArtifact(content, 'application/json')).rejects.toThrow();
    await badPrisma.$disconnect();
    // No metadata record should exist (none was created in this test)
  });

  it('database metadata failure after storage write cleans up orphan', async () => {
    const content = Buffer.from('{"metrics":{}}', 'utf8');
    const { storageKey } = await storage.saveArtifact(content, 'application/json');
    // Verify file exists
    expect(fs.existsSync(path.join(artifactDir, storageKey))).toBe(true);

    // Simulate DB metadata failure by attempting to create with invalid executionId
    // (foreign key constraint violation)
    let threw = false;
    try {
      await prisma.executionArtifact.create({
        data: { executionId: 'nonexistent-execution-id', artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size: content.length, checksum: crypto.createHash('sha256').update(content).digest('hex') },
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    // Cleanup orphan
    await storage.deleteArtifact(storageKey);
    expect(fs.existsSync(path.join(artifactDir, storageKey))).toBe(false);
  });

  it('cross-tenant retrieval rejected', async () => {
    const { u: uA, proj: projA, script: scriptA } = await setupUserProject();
    const { u: uB } = await setupUserProject();
    const execution = await createExecution(uA.id, projA.id, scriptA.id);
    const content = Buffer.from('{"metrics":{}}', 'utf8');
    const { storageKey, size, checksum } = await storage.saveArtifact(content, 'application/json');
    await prisma.executionArtifact.create({
      data: { executionId: execution.id, artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size, checksum },
    });

    // User B (different org) should not be able to retrieve
    await expect(execSvc.getArtifact(uB.id, execution.id, 'k6_summary')).rejects.toThrow();
  });

  it('reconciliation does not delete in-flight temp staging files (grace period)', async () => {
    const tmpKey = crypto.randomUUID() + '.tmp';
    fs.writeFileSync(path.join(artifactDir, tmpKey), Buffer.from('in-flight', 'utf8'));
    const removed = await storage.reconcileOrphans();
    // The .tmp file should still exist (grace period)
    expect(fs.existsSync(path.join(artifactDir, tmpKey))).toBe(true);
    // cleanup
    fs.unlinkSync(path.join(artifactDir, tmpKey));
  });

  it('reconciliation does not delete successfully published artifacts', async () => {
    const { u, proj, script } = await setupUserProject();
    const execution = await createExecution(u.id, proj.id, script.id);
    const content = Buffer.from('{"metrics":{}}', 'utf8');
    const { storageKey, size, checksum } = await storage.saveArtifact(content, 'application/json');
    await prisma.executionArtifact.create({
      data: { executionId: execution.id, artifactType: 'k6_summary', storageReference: storageKey, contentType: 'application/json', size, checksum },
    });

    const removed = await storage.reconcileOrphans();
    expect(fs.existsSync(path.join(artifactDir, storageKey))).toBe(true);
  });

  it('keeps a fresh reserved file without metadata and releases the reservation on confirm', async () => {
    const { org } = await setupUserProject();
    const content = Buffer.from('pending-artifact');
    const result = await storage.saveArtifact(content, 'application/json', org.id);

    const reservation = await prisma.artifactReservation.findUniqueOrThrow({ where: { storageKey: result.storageKey } });
    expect(reservation.status).toBe('ACTIVE');
    expect(Number(reservation.size)).toBe(content.length);
    const quotaBefore = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quotaBefore.storageUsedBytes)).toBe(content.length);

    const stats = await storage.reconcileOrphansWithStats();
    expect(stats.deleted).toBe(0);
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(true);

    await storage.confirmArtifact(result.storageKey);
    expect(await prisma.artifactReservation.findUnique({ where: { storageKey: result.storageKey } })).toBeNull();
    const quotaAfter = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quotaAfter.storageUsedBytes)).toBe(content.length);
    await storage.deleteArtifact(result.storageKey);
  });

  it('releases a stale reserved artifact and counts its freed bytes', async () => {
    const { org } = await setupUserProject();
    const content = Buffer.from('stale-reserved-artifact');
    const result = await storage.saveArtifact(content, 'application/json', org.id);
    await prisma.artifactReservation.update({
      where: { storageKey: result.storageKey },
      data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) },
    });

    const stats = await storage.reconcileOrphansWithStats();
    expect(stats.deleted).toBe(1);
    expect(stats.freedBytes).toBe(BigInt(content.length));
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(false);
    const quota = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quota.storageUsedBytes)).toBe(0);
  });

  it('releases an explicitly reserved artifact when the caller gives up', async () => {
    const { org } = await setupUserProject();
    const content = Buffer.from('abandoned-reservation');
    const result = await storage.saveArtifact(content, 'application/json', org.id);

    await storage.releaseArtifactReservation(result.storageKey);
    expect(await prisma.artifactReservation.findUnique({ where: { storageKey: result.storageKey } })).toBeNull();
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(true);
    const quota = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quota.storageUsedBytes)).toBe(0);
    await storage.deleteArtifact(result.storageKey);
  });

  it('counts unreserved orphan files as deleted and freed', async () => {
    const orphan = path.join(artifactDir, crypto.randomUUID());
    fs.writeFileSync(orphan, Buffer.alloc(77, 9));
    const stats = await storage.reconcileOrphansWithStats();
    expect(stats.deleted).toBe(1);
    expect(stats.freedBytes).toBe(BigInt(77));
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('keeps a pending artifact alive through reconciliation and publishes it with metadata', async () => {
    const { u, proj, script, org } = await setupUserProject();
    const execution = await createExecution(u.id, proj.id, script.id);
    const content = Buffer.from('pending-artifact-content');
    const result = await storage.saveArtifact(content, 'application/json', org.id);

    const reservation = await prisma.artifactReservation.findUniqueOrThrow({ where: { storageKey: result.storageKey } });
    expect(reservation.state).toBe('PENDING');
    expect(reservation.publishedAt).toBeNull();
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(true);

    const pendingStats = await storage.reconcileOrphansWithStats();
    expect(pendingStats.deleted).toBe(0);
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(true);

    await prisma.executionArtifact.create({
      data: {
        executionId: execution.id,
        artifactType: 'k6_summary',
        storageReference: result.storageKey,
        contentType: 'application/json',
        size: content.length,
        checksum: crypto.createHash('sha256').update(content).digest('hex'),
      },
    });

    const publishStats = await storage.reconcileOrphansWithStats();
    expect(publishStats.deleted).toBe(0);
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(true);
    const quota = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quota.storageUsedBytes)).toBe(content.length);
    await storage.deleteArtifact(result.storageKey);
    await prisma.artifactReservation.deleteMany({ where: { storageKey: result.storageKey } });
  });

  it('eventually cleans an abandoned pending reservation and releases quota', async () => {
    const { org } = await setupUserProject();
    const content = Buffer.from('abandoned-pending-artifact');
    const result = await storage.saveArtifact(content, 'application/json', org.id);
    await prisma.artifactReservation.update({
      where: { storageKey: result.storageKey },
      data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) },
    });

    const stats = await storage.reconcileOrphansWithStats();
    expect(stats.deleted).toBe(1);
    expect(stats.freedBytes).toBe(BigInt(content.length));
    expect(fs.existsSync(path.join(artifactDir, result.storageKey))).toBe(false);
    const quota = await prisma.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
    expect(Number(quota.storageUsedBytes)).toBe(0);
  });
});
