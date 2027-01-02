import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { AppModule } from '../../api/src/app.module';
import { WorkerModule } from '../src/worker.module';
import { WorkerService } from '../src/worker.service';
import { QueueService } from '../../api/src/execution/queue.service';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { StorageService } from '../../api/src/storage/storage.service';
import { ExecutionService } from '../../api/src/execution/execution.service';
import { DockerReconciliationService } from '../src/execution/docker-reconciliation.service';

import { execSync } from 'child_process';

const dockerAvailable = (() => {
  try {
    execSync('docker info', { stdio: 'ignore', timeout: 5000 });
    execSync('docker image inspect pe-hub-egress-proxy:latest', { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
})();

if (!dockerAvailable && process.env.CI === 'true') {
  throw new Error('Docker/proxy prerequisites required in CI but unavailable');
}

jest.setTimeout(180000);

const describeDocker = dockerAvailable ? describe : describe.skip;

describeDocker('Execution E2E vertical slice', () => {
  let apiApp: INestApplication;
  let workerApp: any;
  let worker: WorkerService;
  let workerStartPromise: Promise<void>;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  let token: string;
  let userId: string;
  let orgId: string;
  let projectId: string;
  let scriptId: string;
  let executionId: string;

  const uid = () => randomUUID().slice(0, 8);

  beforeAll(async () => {
    process.env.WORKER_POLLING_INTERVAL_MS = '1000';
    process.env.WORKER_LEASE_DURATION_MS = '60000';
    process.env.WORKER_HEARTBEAT_INTERVAL_MS = '2000';
    process.env.WORKER_EXECUTION_TIMEOUT_MS = '120000';
    process.env.STORAGE_BASE_DIR = process.env.STORAGE_BASE_DIR ?? (process.cwd() + '/test-artifacts-e2e-' + Date.now());

    const apiModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    apiApp = apiModule.createNestApplication();
    await apiApp.init();

    const workerModule = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    workerApp = workerModule.createNestApplication();
    await workerApp.init();
    worker = workerModule.get(WorkerService);
    workerStartPromise = worker.start();

    // setup user/org/project/script
    const u = await prisma.user.create({ data: { email: `e2e-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    userId = u.id;
    const org = await prisma.organization.create({ data: { name: `E2EOrg-${uid()}`, slug: `e2e-org-${uid()}` } });
    orgId = org.id;
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: 'E2EProj' } });
    projectId = proj.id;
    const script = await prisma.testScript.create({ data: { projectId: proj.id, name: 'E2EScript', content: 'export default function() {}' } });
    scriptId = script.id;

    const login = await request(apiApp.getHttpServer()).post('/auth/login').send({ email: u.email, password: 'password123' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    try { await worker.stop(); } catch { /* ignore */ }
    try { await workerApp.close(); } catch { /* ignore */ }
    try { await apiApp.close(); } catch { /* ignore */ }
    await prisma.executionEvent.deleteMany({ where: { execution: { projectId } } });
    await prisma.executionArtifact.deleteMany({ where: { execution: { projectId } } });
    await prisma.execution.deleteMany({ where: { projectId } });
    await prisma.testScript.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.membership.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('completes the full execution journey', async () => {
    // 1. POST /executions
    const payload = { projectId, scriptId, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] };
    const createRes = await request(apiApp.getHttpServer())
      .post('/executions')
      .set('Authorization', `Bearer ${token}`)
      .send(payload);
    expect(createRes.status).toBe(201);
    executionId = createRes.body.id;
    expect(createRes.body.status).toBe('QUEUED');

    // 2. CREATED + QUEUED events + row in Postgres (automatic dispatch)
    const row0 = await prisma.execution.findUnique({ where: { id: executionId } });
    expect(row0).not.toBeNull();
    expect(row0!.status).toBe('QUEUED');
    const events0 = await prisma.executionEvent.findMany({ where: { executionId }, orderBy: { createdAt: 'asc' } });
    expect(events0.length).toBeGreaterThanOrEqual(2);
    expect(events0[0].newStatus).toBe('CREATED');
    expect(events0.some((e) => e.newStatus === 'QUEUED')).toBe(true);

    // 4. Poll until terminal
    const deadline = Date.now() + 90000;
    let finalStatus: string | null = null;
    while (Date.now() < deadline) {
      const r = await request(apiApp.getHttpServer())
        .get(`/executions/${executionId}`)
        .set('Authorization', `Bearer ${token}`);
      finalStatus = r.body.status;
      if (finalStatus === 'COMPLETED' || finalStatus === 'FAILED' || finalStatus === 'TIMED_OUT') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(finalStatus).toBe('COMPLETED');

    // 5. Terminal event history
    const finalEvents = await prisma.executionEvent.findMany({ where: { executionId }, orderBy: { createdAt: 'asc' } });
    expect(finalEvents.some((e) => e.newStatus === 'COMPLETED')).toBe(true);

    // 6. Artifact via HTTP
    const artRes = await request(apiApp.getHttpServer())
      .get(`/executions/${executionId}/artifacts/k6_summary`)
      .set('Authorization', `Bearer ${token}`);
    expect(artRes.status).toBe(200);
    const body = artRes.body;
    // supertest may parse JSON; ensure buffer non-empty
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    expect(raw.length).toBeGreaterThan(0);
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    expect(parsed).toHaveProperty('metrics');
    expect(Object.keys(parsed.metrics).length).toBeGreaterThan(0);

    // 7. Checksum consistency
    const storedArtifact = await prisma.executionArtifact.findFirst({ where: { executionId, artifactType: 'k6_summary' } });
    expect(storedArtifact).not.toBeNull();
    expect(artRes.headers['x-artifact-checksum']).toBe(storedArtifact!.checksum);

    // 8. Tenant authorization on artifact retrieval
    const otherUser = await prisma.user.create({ data: { email: `other-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const otherOrg = await prisma.organization.create({ data: { name: `OtherOrg-${uid()}`, slug: `other-org-${uid()}` } });
    await prisma.membership.create({ data: { userId: otherUser.id, organizationId: otherOrg.id, role: 'MEMBER' } });
    const otherLogin = await request(apiApp.getHttpServer()).post('/auth/login').send({ email: otherUser.email, password: 'password123' });
    const otherToken = otherLogin.body.accessToken;
    const crossRes = await request(apiApp.getHttpServer())
      .get(`/executions/${executionId}/artifacts/k6_summary`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(crossRes.status).toBeGreaterThanOrEqual(400);
    // cleanup other user
    await prisma.membership.deleteMany({ where: { userId: otherUser.id } });
    await prisma.organization.deleteMany({ where: { id: otherOrg.id } });
    await prisma.user.deleteMany({ where: { id: otherUser.id } });
  });
});
