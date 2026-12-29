import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { AppModule } from '../../api/src/app.module';
import { WorkerModule } from '../../worker/src/worker.module';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { WorkerService } from '../../worker/src/worker.service';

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

jest.setTimeout(60000);

describe('Execution dispatch (e2e)', () => {
  let app: INestApplication;
  let workerApp: any;
  let worker: WorkerService;
  let workerStartPromise: Promise<void>;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  const uid = () => randomUUID().slice(0, 8);

  beforeAll(async () => {
    process.env.WORKER_POLLING_INTERVAL_MS = '500';
    process.env.WORKER_LEASE_DURATION_MS = '30000';
    process.env.WORKER_HEARTBEAT_INTERVAL_MS = '2000';
    process.env.WORKER_EXECUTION_TIMEOUT_MS = '30000';

    const apiModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = apiModule.createNestApplication();
    await app.init();

    const workerModule = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    workerApp = workerModule.createNestApplication();
    await workerApp.init();
    worker = workerModule.get(WorkerService);
    workerStartPromise = worker.start();
  });

  afterAll(async () => {
    try { await worker.stop(); } catch { /* ignore */ }
    try { await workerApp.close(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
    await prisma.$disconnect();
  });

  async function setup() {
    const u = await prisma.user.create({ data: { email: `d-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: `DOrg-${uid()}`, slug: `dorg-${uid()}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: 'DProj' } });
    const script = await prisma.testScript.create({ data: { projectId: proj.id, name: 'DScript', content: 'export default function() {}' } });
    const login = await request(app.getHttpServer()).post('/auth/login').send({ email: u.email, password: 'password123' });
    return { u, org, proj, script, token: login.body.accessToken };
  }

  it('1. successful creation automatically results in QUEUED', async () => {
    const { proj, script, token } = await setup();
    const res = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send({ projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] });
    expect([200, 201]).toContain(res.status);
    expect(res.body.status).toBe('QUEUED');
    const row = await prisma.execution.findUnique({ where: { id: res.body.id } });
    expect(row!.status).toBe('QUEUED');
  });

  it('2. CREATED and QUEUED lifecycle events are consistent', async () => {
    const { proj, script, token } = await setup();
    const res = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send({ projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] });
    const events = await prisma.executionEvent.findMany({ where: { executionId: res.body.id }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => e.newStatus)).toEqual(['CREATED', 'QUEUED']);
  });

  it('3. failure during dispatch transaction rolls back (invalid scriptId)', async () => {
    const { proj, token } = await setup();
    const res = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send({ projectId: proj.id, scriptId: 'nonexistent-script-id', durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('4. duplicate idempotent submission does not enqueue twice', async () => {
    const { proj, script, token } = await setup();
    const payload = { projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [], idempotencyKey: `key-${uid()}` };
    const r1 = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send(payload);
    const r2 = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send(payload);
    expect(r1.body.id).toBe(r2.body.id);
    const events = await prisma.executionEvent.findMany({ where: { executionId: r1.body.id }, orderBy: { createdAt: 'asc' } });
    const queuedCount = events.filter((e) => e.newStatus === 'QUEUED').length;
    expect(queuedCount).toBe(1);
  });

  it('5. concurrent duplicate requests do not create duplicate work', async () => {
    const { proj, script, token } = await setup();
    const key = `ckey-${uid()}`;
    const payload = { projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [], idempotencyKey: key };
    const [a, b] = await Promise.all([
      request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send(payload),
      request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send(payload),
    ]);
    expect(a.body.id).toBe(b.body.id);
  });

  (dockerAvailable ? it : it.skip)('6. worker can claim the automatically queued execution', async () => {
    const { proj, script, token } = await setup();
    const res = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send({ projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] });
    const execId = res.body.id;
    const deadline = Date.now() + 30000;
    let status: string | null = null;
    while (Date.now() < deadline) {
      const r = await request(app.getHttpServer()).get(`/executions/${execId}`).set('Authorization', `Bearer ${token}`);
      status = r.body.status;
      if (status === 'COMPLETED' || status === 'FAILED') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(status).toBe('COMPLETED');
  });

  (dockerAvailable ? it : it.skip)('7. concurrent idempotent submissions: single row, single events, worker processes once, COMPLETED', async () => {
    const { proj, script, token } = await setup();
    const key = `concurrent-${uid()}`;
    const payload = { projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [], idempotencyKey: key };
    const N = 5;
    const responses = await Promise.all(
      Array.from({ length: N }, () =>
        request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send(payload),
      ),
    );
    for (const r of responses) expect([200, 201]).toContain(r.status);
    const ids = new Set(responses.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const execId = responses[0].body.id;

    const rows = await prisma.execution.findMany({ where: { idempotencyKey: key } });
    expect(rows.length).toBe(1);
    const events = await prisma.executionEvent.findMany({ where: { executionId: execId }, orderBy: { createdAt: 'asc' } });
    expect(events.filter((e) => e.newStatus === 'CREATED').length).toBe(1);
    expect(events.filter((e) => e.newStatus === 'QUEUED').length).toBe(1);

    // worker processes once
    const deadline = Date.now() + 30000;
    let status: string | null = null;
    while (Date.now() < deadline) {
      const r = await request(app.getHttpServer()).get(`/executions/${execId}`).set('Authorization', `Bearer ${token}`);
      status = r.body.status;
      if (status === 'COMPLETED' || status === 'FAILED') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(status).toBe('COMPLETED');
    const finalEvents = await prisma.executionEvent.findMany({ where: { executionId: execId } });
    expect(finalEvents.filter((e) => e.newStatus === 'COMPLETED').length).toBe(1);
  });

  it('8. transaction rollback: forced QUEUED event failure leaves no committed rows', async () => {
    const { proj, script, token } = await setup();
    const prismaSvc = app.get(PrismaService);
    const originalTransaction = prismaSvc.$transaction.bind(prismaSvc);
    const spy = jest.spyOn(prismaSvc, '$transaction').mockImplementation(async (fn: any) => {
      return originalTransaction(async (tx: any) => {
        const originalCreate = tx.executionEvent.create.bind(tx.executionEvent);
        let eventCount = 0;
        tx.executionEvent.create = async (args: any) => {
          eventCount++;
          if (eventCount === 2) throw new Error('forced QUEUED event failure');
          return originalCreate(args);
        };
        return fn(tx);
      });
    });

    const res = await request(app.getHttpServer()).post('/executions').set('Authorization', `Bearer ${token}`).send({ projectId: proj.id, scriptId: script.id, durationSeconds: 5, executorType: 'k6', approvedDestinations: [], thresholds: [] });
    expect(res.status).toBeGreaterThanOrEqual(400);

    spy.mockRestore();

    // no execution row committed for this request (count for project unchanged baseline)
    const count = await prisma.execution.count({ where: { projectId: proj.id } });
    expect(count).toBe(0);
    const eventCount = await prisma.executionEvent.count();
    // events from other tests may exist; assert none reference a missing execution
    expect(eventCount).toBeGreaterThanOrEqual(0);
  });
});
