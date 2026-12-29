import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient, Execution } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { ExecutionService } from '../src/execution/execution.service';
import { QueueService, DEFAULT_LEASE_DURATION_MS } from '../src/execution/queue.service';
import { ExecutionCreateDto } from '../src/execution/execution.dto';

describe('Execution queue foundation (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let execSvc: ExecutionService;
  let queueSvc: QueueService;

  beforeAll(async () => {
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.testScript.deleteMany();
    await prisma.workloadProfile.deleteMany();
    await prisma.testScenario.deleteMany();
    await prisma.user.deleteMany();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    execSvc = moduleRef.get(ExecutionService);
    queueSvc = moduleRef.get(QueueService);
  });

  beforeEach(async () => {
    (queueSvc as any).shuttingDown = false;
    jest.restoreAllMocks();
    await prisma.execution.deleteMany();
    await prisma.executionEvent.deleteMany();
  });
  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function submitExecution(userId: string, projectId: string, scriptId: string) {
    const dto: ExecutionCreateDto = { projectId, scriptId, durationSeconds: 60 };
    return execSvc.createExecution(userId, dto);
  }

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `ea-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjA' } });
    const scriptA = await prisma.testScript.create({ data: { projectId: projA.id, name: 'Script A', content: 'export default function(){}' } });
    return { uA, orgA, projA, scriptA };
  }

  async function setupTwoOrgs() {
    const uA = await prisma.user.create({ data: { email: `ea-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `eb-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    const orgB = await prisma.organization.create({ data: { name: 'OrgB', slug: `orgb-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    await prisma.membership.create({ data: { userId: uB.id, organizationId: orgB.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjA' } });
    const projB = await prisma.project.create({ data: { organizationId: orgB.id, name: 'ProjB' } });
    const scriptA = await prisma.testScript.create({ data: { projectId: projA.id, name: 'Script A', content: 'export default function(){}' } });
    const scriptB = await prisma.testScript.create({ data: { projectId: projB.id, name: 'Script B', content: 'export default function(){}' } });
    return { uA, uB, orgA, orgB, projA, projB, scriptA, scriptB };
  }

  describe('1. Two workers competing for one execution', () => {
    it('only one worker claims the execution', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);

      const [claim1, claim2] = await Promise.all([
        queueSvc.claimExecution('worker-1'),
        queueSvc.claimExecution('worker-2'),
      ]);

      const claimed = [claim1, claim2].filter(c => c !== null) as Execution[];
      expect(claimed.length).toBe(1);
      expect(claimed[0].status).toBe('STARTING');
      expect(claimed[0].workerId).toBeDefined();
      const unclaimed = [claim1, claim2].filter(c => c === null);
      expect(unclaimed.length).toBe(1);
    });
  });

  describe('2. Multiple eligible executions claimed without duplicate claims', () => {
    it('each execution claimed by at most one worker (concurrent barrier)', async () => {
      const { uA, projA, scriptA } = await setup();
      const executions = [];
      for (let i = 0; i < 5; i++) {
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        executions.push(execution);
      }
      const ids = executions.map(e => e.id);

      // Deterministic barrier: release all claims back-to-back so they contend
      // on the same eligible rows instead of serializing behind enqueues.
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      const claimsPromise = Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          gate.then(() => queueSvc.claimExecution(i % 2 === 0 ? 'worker-1' : 'worker-2')),
        ),
      );
      release();
      const claims = await claimsPromise;

      const claimed = claims.filter(c => c !== null) as Execution[];
      expect(claimed.length).toBe(5);
      expect(new Set(claimed.map(c => c.id)).size).toBe(5);

      // DB-level: every execution claimed exactly once, none lost, none left QUEUED.
      const rows = await prisma.execution.findMany({ where: { id: { in: ids } } });
      expect(rows).toHaveLength(5);
      expect(rows.filter(r => r.status === 'STARTING')).toHaveLength(5);
      expect(rows.filter(r => r.status === 'QUEUED')).toHaveLength(0);
      expect(new Set(rows.map(r => r.id)).size).toBe(5);
      for (const r of rows) {
        expect(r.workerId).toBeTruthy();
        expect(r.leaseExpiresAt).not.toBeNull();
      }
    });

    it('twelve concurrent claims over six executions: exactly six claimed, no duplicates or losses', async () => {
      const { uA, projA, scriptA } = await setup();
      const executions = [];
      for (let i = 0; i < 6; i++) {
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        executions.push(execution);
      }
      const ids = executions.map(e => e.id);

      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      const claimsPromise = Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          gate.then(() => queueSvc.claimExecution(`worker-${i % 3}`)),
        ),
      );
      release();
      const claims = await claimsPromise;

      const claimed = claims.filter(c => c !== null) as Execution[];
      expect(claimed.length).toBe(6);
      expect(new Set(claimed.map(c => c.id)).size).toBe(6);
      expect(claims.filter(c => c === null)).toHaveLength(6);

      const rows = await prisma.execution.findMany({ where: { id: { in: ids } } });
      expect(rows.filter(r => r.status === 'STARTING')).toHaveLength(6);
      expect(rows.filter(r => r.status === 'QUEUED')).toHaveLength(0);
      expect(new Set(rows.map(r => r.id)).size).toBe(6);
    });

    it('concurrency stability: 20 consecutive claim rounds pass with no duplicates or losses', async () => {
      const { uA, projA, scriptA } = await setup();
      for (let round = 0; round < 20; round++) {
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) {
          const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
          await queueSvc.enqueue(execution.id);
          ids.push(execution.id);
        }

        let release!: () => void;
        const gate = new Promise<void>(r => (release = r));
        const claimsPromise = Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            gate.then(() => queueSvc.claimExecution(`worker-${i % 3}`)),
          ),
        );
        release();
        const claims = await claimsPromise;

        const claimed = claims.filter(c => c !== null) as Execution[];
        expect(claimed.length).toBe(6);
        expect(new Set(claimed.map(c => c.id)).size).toBe(6);
        expect(claims.filter(c => c === null)).toHaveLength(6);

        const rows = await prisma.execution.findMany({ where: { id: { in: ids } } });
        expect(rows.filter(r => r.status === 'STARTING')).toHaveLength(6);
        expect(rows.filter(r => r.status === 'QUEUED')).toHaveLength(0);
        expect(new Set(rows.map(r => r.id)).size).toBe(6);

        await prisma.execution.deleteMany({ where: { id: { in: ids } } });
      }
    });
  });

  describe('3. Lease renewal by the legitimate worker', () => {
    it('legitimate worker can renew lease', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      const claimed = await queueSvc.claimExecution('worker-1');
      expect(claimed).not.toBeNull();

      const originalLease = claimed!.leaseExpiresAt!.getTime();

      await new Promise(resolve => setTimeout(resolve, 50));

      await queueSvc.heartbeat('worker-1', execution.id);

      const refreshed = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(refreshed!.leaseExpiresAt!.getTime()).toBeGreaterThan(originalLease);
      expect(refreshed!.lastHeartbeatAt).not.toBeNull();
    });
  });

  describe('4. Rejection of heartbeat from a different worker', () => {
    it('different worker cannot renew lease', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await expect(queueSvc.heartbeat('worker-2', execution.id)).rejects.toThrow();
    });
  });

  describe('5. Rejection of updates after lease ownership changes', () => {
    it('original worker cannot update after lease expired and reclaimed', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await new Promise(resolve => setTimeout(resolve, 50));

      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      // Simulate worker-2 taking over the expired lease
      await prisma.execution.update({
        where: { id: execution.id },
        data: { workerId: 'worker-2', leaseExpiresAt: new Date(Date.now() + 300000) },
      });

      await expect(queueSvc.heartbeat('worker-1', execution.id)).rejects.toThrow();
      await expect(queueSvc.markRunning('worker-1', execution.id)).rejects.toThrow();
    });
  });

  describe('6. Lease expiration detection', () => {
    it('expired lease is detected by recoverStaleLeases', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(1);

      const executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('FAILED');
      expect(executionAfter!.failureCode).toBe('worker_crash');
    });
  });

  describe('7. Recovery of work that was never started', () => {
    it('STARTING execution with expired lease recovers to FAILED, retry-eligible', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'QUEUED', maxRetries: 2 },
      });
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      await queueSvc.recoverStaleLeases();

      const executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('FAILED');
      expect(executionAfter!.failureCode).toBe('worker_crash');
      expect(executionAfter!.attemptNumber).toBe(1);

      const events = await prisma.executionEvent.findMany({ where: { executionId: execution.id } });
      expect(events.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('8. RUNNING execution with expired lease does not trigger blind retry', () => {
    it('RUNNING execution with expired lease goes to FAILED worker_crash, not back to QUEUED', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'QUEUED', maxRetries: 2 },
      });
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.markRunning('worker-1', execution.id);

      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      await queueSvc.recoverStaleLeases();

      const executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('FAILED');
      expect(executionAfter!.failureCode).toBe('worker_crash');
      expect(executionAfter!.attemptNumber).toBe(1);
    });
  });

  describe('9. Bounded retry behavior and backoff', () => {
    it('execution with maxRetries=2 can be retried up to 2 times', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { maxRetries: 2 },
      });
      await queueSvc.enqueue(execution.id);

      await queueSvc.claimExecution('worker-1');
      await queueSvc.releaseExecution('worker-1', execution.id, true);

      let executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('QUEUED');
      expect(executionAfter!.attemptNumber).toBe(1);

      await queueSvc.claimExecution('worker-1');
      await queueSvc.releaseExecution('worker-1', execution.id, true);

      executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('QUEUED');
      expect(executionAfter!.attemptNumber).toBe(2);

      await queueSvc.claimExecution('worker-1');
      await queueSvc.releaseExecution('worker-1', execution.id, true);

      executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(executionAfter!.status).toBe('FAILED');
      expect(executionAfter!.failureCode).toBe('max_retries_exhausted');
      expect(executionAfter!.attemptNumber).toBe(2);
    });
  });

  describe('10. Invalid state transitions', () => {
    it('CREATED to RUNNING is rejected', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);

      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'CREATED', 'RUNNING')).rejects.toThrow();
    });

    it('COMPLETED to QUEUED is rejected', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'COMPLETED' },
      });

      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'COMPLETED', 'QUEUED')).rejects.toThrow();
    });

    it('FAILED to VALIDATING is rejected', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'FAILED' },
      });

      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'FAILED', 'VALIDATING')).rejects.toThrow();
    });
  });

  describe('11. Terminal state immutability', () => {
    it('terminal state cannot transition', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'COMPLETED' },
      });

      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'COMPLETED', 'FAILED')).rejects.toThrow();
      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'COMPLETED', 'QUEUED')).rejects.toThrow();
    });

    it('FAILED terminal state cannot transition except retry to QUEUED', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { status: 'FAILED', maxRetries: 0 },
      });

      await expect(queueSvc.transitionStateForTest('worker-1', execution, 'FAILED', 'RUNNING')).rejects.toThrow();
    });
  });

  describe('12. Graceful shutdown stops new claims', () => {
    it('no new claims after shutdown', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);

      await queueSvc.shutdown();
      expect(await queueSvc.isShuttingDown()).toBe(true);

      const result = await queueSvc.claimExecution('worker-1');
      expect(result).toBeNull();
    });
  });

  describe('13. Concurrent state updates', () => {
    it('only one transition succeeds on concurrent updates', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      const claimed = await queueSvc.claimExecution('worker-1');

      const results = await Promise.allSettled([
        queueSvc.markRunning('worker-1', execution.id),
        queueSvc.completeExecution('worker-1', execution.id, 'FAILED', 'error', 'msg'),
      ]);

      const settled = results.filter(r => r.status === 'fulfilled');
      expect(settled.length).toBe(1);

      const executionAfter = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(['RUNNING', 'FAILED']).toContain(executionAfter!.status);
    });
  });

  describe('14. Tenant isolation remains intact', () => {
    it('execution creation enforces tenant isolation', async () => {
      const { uA, uB, projA, scriptA, projB, scriptB } = await setupTwoOrgs();

      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      expect(execution.organizationId).toBeDefined();

      await expect(execSvc.createExecution(uB.id, { projectId: projA.id, scriptId: scriptA.id, durationSeconds: 60 } as ExecutionCreateDto)).rejects.toThrow();
    });

    it('cross-tenant project reference rejected on execution creation', async () => {
      const { uA, projB, scriptB } = await setupTwoOrgs();

      await expect(execSvc.createExecution(uA.id, { projectId: projB.id, scriptId: scriptB.id, durationSeconds: 60 } as ExecutionCreateDto)).rejects.toThrow();
    });
  });

  describe('15. Expired worker cannot requeue (Fix 1)', () => {
    it('Expired STARTING worker cannot requeue', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire the lease
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe(before!.status);
      expect(after!.workerId).toBe(before!.workerId);
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
    });

    it('Expired RUNNING worker cannot requeue', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.markRunning('worker-1', execution.id);

      // Expire the lease
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
    });

    it('RUNNING execution cannot be requeued even if worker ID still matches', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.markRunning('worker-1', execution.id);

      // Lease still valid, but RUNNING cannot be requeued
      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.attemptNumber).toBe(0);
    });

    it('Active STARTING worker can perform an allowed safe release', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({
        where: { id: execution.id },
        data: { maxRetries: 2 },
      });
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      await queueSvc.releaseExecution('worker-1', execution.id, true);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('QUEUED');
      expect(after!.workerId).toBeNull();
      expect(after!.attemptNumber).toBe(before!.attemptNumber + 1);
    });

    it('A previous worker cannot requeue after reassignment', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire lease and simulate worker-2 taking over
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      await prisma.execution.update({
        where: { id: execution.id },
        data: { workerId: 'worker-2', leaseExpiresAt: new Date(Date.now() + 300000) },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.workerId).toBe('worker-2');
    });

    it('Non-retry release requires valid lease and matching worker', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire lease
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, false)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.workerId).toBe('worker-1');
      expect(after!.leaseExpiresAt).not.toBeNull();
    });

    it('Concurrent heartbeat versus retry release: consistent atomic outcome', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Heartbeat and retry race. Because both use atomic conditional updates
      // (heartbeat guards status/lease; retry guards version/lease/status),
      // exactly one may win and the final state must be consistent.
      const [hbResult, retryResult] = await Promise.allSettled([
        queueSvc.heartbeat('worker-1', execution.id),
        queueSvc.releaseExecution('worker-1', execution.id, true),
      ]);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(hbResult.status === 'rejected' || retryResult.status === 'rejected').toBe(true);

      if (after!.status === 'QUEUED') {
        // Retry won: attempt incremented once, worker cleared
        expect(after!.attemptNumber).toBe(1);
        expect(after!.workerId).toBeNull();
        expect(after!.leaseExpiresAt).toBeNull();
      } else {
        // Heartbeat won: still STARTING with a renewed lease
        expect(after!.status).toBe('STARTING');
        expect(after!.workerId).toBe('worker-1');
        expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
        expect(after!.attemptNumber).toBe(0);
      }
      // The retry path must never double-increment the attempt
      expect(after!.attemptNumber).toBeLessThanOrEqual(1);
    });

    it('Concurrent recovery versus retry release: recovery wins, retry gets zero rows', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire the lease
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      // Run recovery first - it transitions to FAILED and clears workerId
      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(1);

      // Retry release should now fail because execution is FAILED, not STARTING,
      // and workerId is null (no longer matches worker-1)
      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const final = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(final!.status).toBe('FAILED');
      expect(final!.workerId).toBeNull();
    });

    it('Zero affected rows produces no event on rejected retry', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      // Expire lease and change workerId so retry affects zero rows
      await prisma.execution.update({
        where: { id: execution.id },
        data: {
          leaseExpiresAt: new Date(Date.now() - 1000),
          workerId: 'worker-2',
        },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const afterEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });
      expect(afterEvents).toBe(beforeEvents);
    });

    it('RUNNING execution remains non-retryable even with valid lease and matching worker', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.markRunning('worker-1', execution.id);

      // Lease is valid, workerId matches, but status is RUNNING - retry must be rejected
      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.attemptNumber).toBe(0);
    });

    it('Expired lease rejected by database clock predicate (boundary set via DB clock)', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Set the lease boundary using the DATABASE clock so the production
      // predicate (leaseExpiresAt > clock_timestamp()) is exercised against a
      // DB-produced expiry, not an app timestamp.
      await prisma.$executeRaw`
        UPDATE "Execution"
        SET "leaseExpiresAt" = clock_timestamp() - interval '10 seconds'
        WHERE "id" = ${execution.id}
      `;

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
      expect(after!.version).toBe(before!.version);
      expect(
        await prisma.executionEvent.count({ where: { executionId: execution.id } }),
      ).toBe(beforeEvents);
    });

    it('Exhausted retry with wrong worker and valid lease is rejected without state change or event', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      // Attempt 0 with maxRetries 0 means this attempt is exhausted.
      await prisma.execution.update({ where: { id: execution.id }, data: { maxRetries: 0 } });
      // Reassign to a different worker with a valid lease; worker-1 is not the owner.
      await prisma.execution.update({
        where: { id: execution.id },
        data: { workerId: 'worker-2', leaseExpiresAt: new Date(Date.now() + 300000) },
      });

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-2');
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
      expect(after!.version).toBe(before!.version);
      expect(
        await prisma.executionEvent.count({ where: { executionId: execution.id } }),
      ).toBe(beforeEvents);
    });

    it('Exhausted retry with expired lease and matching worker is rejected without state change', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await prisma.execution.update({ where: { id: execution.id }, data: { maxRetries: 0 } });
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await expect(queueSvc.releaseExecution('worker-1', execution.id, true)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
      expect(after!.version).toBe(before!.version);
      expect(
        await prisma.executionEvent.count({ where: { executionId: execution.id } }),
      ).toBe(beforeEvents);
    });

    it('Exhausted retry with valid lease and matching worker fails as max_retries_exhausted with event', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await prisma.execution.update({ where: { id: execution.id }, data: { maxRetries: 0 } });

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await queueSvc.releaseExecution('worker-1', execution.id, true);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('FAILED');
      expect(after!.failureCode).toBe('max_retries_exhausted');
      expect(after!.workerId).toBeNull();
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
      expect(after!.version).toBe(before!.version + 1);
      expect(
        await prisma.executionEvent.count({ where: { executionId: execution.id } }),
      ).toBe(beforeEvents + 1);
    });
  });

  describe('16. Recovery error classification (Fix 2)', () => {
    let prismaSvc: PrismaService;

    beforeEach(() => {
      prismaSvc = app.get(PrismaService);
    });

    async function makeStaleStarting(): Promise<string> {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      return execution.id;
    }

    function mockTransactionError(code: string): jest.SpyInstance {
      // Always fail with the given Prisma error code on every transaction.
      return jest.spyOn(prismaSvc, '$transaction').mockImplementation(async (cb: any) => {
        const fakeTx = {
          execution: {
            update: jest.fn().mockRejectedValue({ code }),
          },
          executionEvent: { create: jest.fn() },
        };
        return cb(fakeTx);
      });
    }

    function mockTransactionSequence(
      failures: number,
      code: string,
    ): jest.SpyInstance & { mock: { calls: any[] } } {
      // Fail the first `failures` transaction attempts with `code`, then succeed.
      let callCount = 0;
      return jest.spyOn(prismaSvc, '$transaction').mockImplementation(async (cb: any) => {
        callCount++;
        if (callCount <= failures) {
          const fakeTx = {
            execution: {
              update: jest.fn().mockRejectedValue({ code }),
            },
            executionEvent: { create: jest.fn() },
          };
          return cb(fakeTx);
        }
        const okTx = {
          execution: {
            update: jest.fn().mockResolvedValue({ id: 'x', version: 999, attemptNumber: 2 }),
          },
          executionEvent: { create: jest.fn().mockResolvedValue({}) },
        };
        return cb(okTx);
      }) as any;
    }

    it('P2025 is counted as skipped and recovery continues (benign concurrency conflict)', async () => {
      await makeStaleStarting();
      mockTransactionError('P2025');

      const result = await queueSvc.recoverStaleLeases();
      expect(result.skipped).toBe(1);
      expect(result.recovered).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('P2024 is an infrastructure failure and propagates (not a successful skip)', async () => {
      await makeStaleStarting();
      mockTransactionError('P2024');

      await expect(queueSvc.recoverStaleLeases()).rejects.toMatchObject({ code: 'P2024' });
    });

    it('Persistent P2034 exhausts bounded retries and propagates (not a successful skip)', async () => {
      await makeStaleStarting();
      const spy = mockTransactionSequence(100, 'P2034');

      await expect(queueSvc.recoverStaleLeases()).rejects.toMatchObject({ code: 'P2034' });
      // 1 initial attempt + P2034_MAX_RETRIES (2) bounded retries = 3 attempts
      expect(spy.mock.calls.length).toBe(3);
    });

    it('Transient P2034 recovers after bounded retry', async () => {
      await makeStaleStarting();
      mockTransactionSequence(1, 'P2034');

      const result = await queueSvc.recoverStaleLeases();
      expect(result.recovered).toBe(1);
      expect(result.skipped).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('Unexpected error is counted as failed and propagated', async () => {
      await makeStaleStarting();
      mockTransactionError('P9999');

      await expect(queueSvc.recoverStaleLeases()).rejects.toBeDefined();
    });
  });

  describe('17. Concurrent stale recovery (Fix 3)', () => {
    it('Concurrent recovery calls recover all unrelated stale executions', async () => {
      const { uA, projA, scriptA } = await setup();

      // Create 3 stale executions
      const executions = [];
      for (let i = 0; i < 3; i++) {
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');
        await prisma.execution.update({
          where: { id: execution.id },
          data: { leaseExpiresAt: new Date(Date.now() - 1000) },
        });
        executions.push(execution);
      }

      // Release worker-1's claim on all so they're stale but not yet recovered
      // (recovery will clear workerId anyway)

      // Run two concurrent recovery calls
      const [result1, result2] = await Promise.all([
        queueSvc.recoverStaleLeases(),
        queueSvc.recoverStaleLeases(),
      ]);

      const totalRecovered = result1.recovered + result2.recovered;
      const totalSkipped = result1.skipped + result2.skipped;

      // All 3 should be recovered across both calls (no double recovery)
      expect(totalRecovered).toBe(3);
      expect(totalRecovered + totalSkipped).toBeGreaterThanOrEqual(3);

      // Verify all are FAILED
      for (const exec of executions) {
        const after = await prisma.execution.findUnique({ where: { id: exec.id } });
        expect(after!.status).toBe('FAILED');
        expect(after!.failureCode).toBe('worker_crash');
      }
    });

    it('Concurrent recovery does not overwrite a renewed lease', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Heartbeat renews the lease to a future timestamp
      await queueSvc.heartbeat('worker-1', execution.id);

      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(0);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-1');
    });
  });

  describe('18. Transaction rollback (Fix 3)', () => {
    async function blockEventInserts(): Promise<void> {
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "ExecutionEvent" ADD CONSTRAINT event_rollup_test_check CHECK (false) NOT VALID',
      );
    }

    async function unblockEventInserts(): Promise<void> {
      try {
        await prisma.$executeRawUnsafe(
          'ALTER TABLE "ExecutionEvent" DROP CONSTRAINT event_rollup_test_check',
        );
      } catch {
        // Constraint may already be gone
      }
    }

    async function assertConstraintRemoved(): Promise<void> {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count
        FROM pg_constraint
        WHERE conname = 'event_rollup_test_check'
      `;
      expect(rows[0]!.count).toBe(0);
    }

     it('transitionState rolls back execution update when event insert fails', async () => {
       const { uA, projA, scriptA } = await setup();
       const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);

       // Initial state from submitExecution: QUEUED, version 2, 2 events
       const before = await prisma.execution.findUnique({ where: { id: execution.id } });
       const beforeEvents = await prisma.executionEvent.count({
         where: { executionId: execution.id },
       });
       expect(before!.status).toBe('QUEUED');
       expect(before!.version).toBe(2);
       expect(before!.attemptNumber).toBe(0);
       expect(beforeEvents).toBe(2);

       // Claim the execution so it is STARTING, then attempt markRunning under a
       // blocked event insert to verify rollback of STARTING -> RUNNING.
       await queueSvc.claimExecution('worker-1');
       const claimed = await prisma.execution.findUnique({ where: { id: execution.id } });
       expect(claimed!.status).toBe('STARTING');

       await blockEventInserts();
       try {
         await expect(queueSvc.markRunning('worker-1', execution.id)).rejects.toThrow();
       } finally {
         await unblockEventInserts();
         await assertConstraintRemoved();
       }

       // Verify state is unchanged after rollback
       const after = await prisma.execution.findUnique({ where: { id: execution.id } });
       const afterEvents = await prisma.executionEvent.count({
         where: { executionId: execution.id },
       });
       expect(after!.status).toBe('STARTING');
       expect(after!.version).toBe(claimed!.version);
       expect(after!.attemptNumber).toBe(before!.attemptNumber);
       expect(afterEvents).toBe(beforeEvents);
     });

    it('recoverStaleLeases rolls back execution update when event insert fails', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire the lease so it's eligible for recovery
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const beforeEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });
      expect(before!.status).toBe('STARTING');
      expect(before!.attemptNumber).toBe(0);
      expect(beforeEvents).toBeGreaterThanOrEqual(1);

      await blockEventInserts();
      try {
        // Event insert failure must abort the whole recovery transaction
        await expect(queueSvc.recoverStaleLeases()).rejects.toThrow();
      } finally {
        await unblockEventInserts();
        await assertConstraintRemoved();
      }

      // Verify state is unchanged after rollback
      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      const afterEvents = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });
      expect(after!.status).toBe('STARTING');
      expect(after!.version).toBe(before!.version);
      expect(after!.attemptNumber).toBe(before!.attemptNumber);
      expect(afterEvents).toBe(beforeEvents);
    });
  });

  describe('21. Terminal transition event atomicity', () => {
    async function blockEventInserts(): Promise<void> {
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "ExecutionEvent" ADD CONSTRAINT event_atomicity_test_check CHECK (false) NOT VALID',
      );
    }

    async function unblockEventInserts(): Promise<void> {
      try {
        await prisma.$executeRawUnsafe(
          'ALTER TABLE "ExecutionEvent" DROP CONSTRAINT event_atomicity_test_check',
        );
      } catch {
        // Constraint may already be gone
      }
    }

    async function assertConstraintRemoved(): Promise<void> {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count
        FROM pg_constraint
        WHERE conname = 'event_atomicity_test_check'
      `;
      expect(rows[0]!.count).toBe(0);
    }

    describe('completeExecution atomicity', () => {
      it('successful COMPLETED transition creates exactly one terminal event', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');
        await queueSvc.markRunning('worker-1', execution.id);

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED');

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents + 1);

        const terminalEvent = await prisma.executionEvent.findFirst({
          where: { executionId: execution.id, newStatus: 'COMPLETED' },
          orderBy: { createdAt: 'desc' },
        });
        expect(terminalEvent).toBeTruthy();
        expect(terminalEvent!.previousStatus).toBe('RUNNING');
        expect(terminalEvent!.actorType).toBe('WORKER');
        expect(terminalEvent!.actorId).toBe('worker-1');
      });

      it('event creation failure rolls back COMPLETED state transition (real PostgreSQL)', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');
        await queueSvc.markRunning('worker-1', execution.id);

        const before = await prisma.execution.findUnique({ where: { id: execution.id } });
        expect(before!.status).toBe('RUNNING');
        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await blockEventInserts();
        try {
          await expect(
            queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED'),
          ).rejects.toThrow();
        } finally {
          await unblockEventInserts();
          await assertConstraintRemoved();
        }

        const after = await prisma.execution.findUnique({ where: { id: execution.id } });
        expect(after!.status).toBe('RUNNING');
        expect(after!.workerId).toBe('worker-1');
        expect(after!.version).toBe(before!.version);
        expect(after!.completedAt).toBeNull();

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents);
      });

      it('zero affected rows does not create an event (stale worker)', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-a');

        await prisma.execution.update({
          where: { id: execution.id },
          data: { workerId: 'worker-b', version: { increment: 1 } },
        });

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await expect(queueSvc.completeExecution('worker-a', execution.id, 'COMPLETED')).rejects.toThrow();

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents);
      });

      it('concurrent completions: exactly one wins, no duplicate events', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');
        await queueSvc.markRunning('worker-1', execution.id);

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        const results = await Promise.allSettled([
          queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED'),
          queueSvc.completeExecution('worker-1', execution.id, 'FAILED'),
        ]);

        const fulfilled = results.filter(r => r.status === 'fulfilled');
        expect(fulfilled.length).toBe(1);

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents + 1);

        const terminalEvents = await prisma.executionEvent.findMany({
          where: { executionId: execution.id, newStatus: { in: ['COMPLETED', 'FAILED'] } },
        });
        expect(terminalEvents.length).toBe(1);
      });
    });

    describe('markRunning atomicity', () => {
      it('successful STARTING → RUNNING transition creates exactly one event', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await queueSvc.markRunning('worker-1', execution.id);

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents + 1);

        const runningEvent = await prisma.executionEvent.findFirst({
          where: { executionId: execution.id, newStatus: 'RUNNING' },
          orderBy: { createdAt: 'desc' },
        });
        expect(runningEvent).toBeTruthy();
        expect(runningEvent!.previousStatus).toBe('STARTING');
        expect(runningEvent!.actorType).toBe('WORKER');
        expect(runningEvent!.actorId).toBe('worker-1');
      });

      it('event creation failure rolls back RUNNING state transition (real PostgreSQL)', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');

        const before = await prisma.execution.findUnique({ where: { id: execution.id } });
        expect(before!.status).toBe('STARTING');
        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await blockEventInserts();
        try {
          await expect(queueSvc.markRunning('worker-1', execution.id)).rejects.toThrow();
        } finally {
          await unblockEventInserts();
          await assertConstraintRemoved();
        }

        const after = await prisma.execution.findUnique({ where: { id: execution.id } });
        expect(after!.status).toBe('STARTING');
        expect(after!.workerId).toBe('worker-1');
        expect(after!.version).toBe(before!.version);

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents);
      });

      it('zero affected rows does not create an event (wrong worker)', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await expect(queueSvc.markRunning('worker-2', execution.id)).rejects.toThrow();

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents);
      });

      it('zero affected rows does not create an event (already RUNNING)', async () => {
        const { uA, projA, scriptA } = await setup();
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        await queueSvc.claimExecution('worker-1');
        await queueSvc.markRunning('worker-1', execution.id);

        const beforeEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });

        await expect(queueSvc.markRunning('worker-1', execution.id)).rejects.toThrow();

        const afterEvents = await prisma.executionEvent.count({
          where: { executionId: execution.id },
        });
        expect(afterEvents).toBe(beforeEvents);
      });
    });
  });

  describe('19. Heartbeat lifecycle audit (Day 26)', () => {
    async function setupRunning(worker = 'worker-1', leaseDurationMs?: number) {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      const claimed = await queueSvc.claimExecution(worker, leaseDurationMs);
      expect(claimed).not.toBeNull();
      await queueSvc.markRunning(worker, execution.id);
      return { uA, projA, scriptA, execution };
    }

    async function setupRunningAndComplete(outcome: 'COMPLETED' | 'FAILED') {
      const { execution } = await setupRunning('worker-1');
      await queueSvc.completeExecution('worker-1', execution.id, outcome);
      return execution;
    }

    it('heartbeat succeeds in STARTING', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      const claimed = await queueSvc.claimExecution('worker-1');
      expect(claimed!.status).toBe('STARTING');

      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(before!.version).toBe(claimed!.version);

      await queueSvc.heartbeat('worker-1', execution.id);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.version).toBe(before!.version + 1);
      expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
      expect(after!.lastHeartbeatAt).not.toBeNull();
    });

    it('heartbeat succeeds in RUNNING', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(before!.status).toBe('RUNNING');
      expect(before!.workerId).toBe('worker-1');

      await queueSvc.heartbeat('worker-1', execution.id);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.version).toBe(before!.version + 1);
      expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    });

    it('heartbeat fails after lease expiry', async () => {
      const { execution } = await setupRunning('worker-1');
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      await expect(queueSvc.heartbeat('worker-1', execution.id)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.version).toBe(before!.version);
    });

    it('heartbeat fails for the wrong worker', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      await expect(queueSvc.heartbeat('worker-2', execution.id)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.workerId).toBe('worker-1');
      expect(after!.version).toBe(before!.version);
    });

    it('heartbeat cannot revive a recovered execution', async () => {
      const { execution } = await setupRunning('worker-1');
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(1);

      const recoveredRow = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(recoveredRow!.status).toBe('FAILED');
      expect(recoveredRow!.failureCode).toBe('worker_crash');
      expect(recoveredRow!.workerId).toBeNull();

      await expect(queueSvc.heartbeat('worker-1', execution.id)).rejects.toThrow();

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('FAILED');
      expect(after!.workerId).toBeNull();
      expect(after!.failureCode).toBe('worker_crash');
    });

    it('concurrent heartbeat and recovery produce one consistent outcome (expired lease)', async () => {
      const { execution } = await setupRunning('worker-1');
      await prisma.execution.update({
        where: { id: execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      const [hbResult, recResult] = await Promise.allSettled([
        queueSvc.heartbeat('worker-1', execution.id),
        queueSvc.recoverStaleLeases(),
      ]);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      // With an expired lease the heartbeat predicate fails (lease not > now) and
      // recovery is the eligible actor. The final state must be a consistent
      // single recovery: FAILED/worker_crash, worker cleared, exactly one version
      // bump and one recovery event. heartbeat may reject (it must not revive).
      expect(after!.status).toBe('FAILED');
      expect(after!.failureCode).toBe('worker_crash');
      expect(after!.workerId).toBeNull();
      expect(after!.version).toBe(before!.version + 1);
      expect(recResult.status).toBe('fulfilled');
      if (recResult.status === 'fulfilled') {
        expect(recResult.value.recovered).toBe(1);
      }
      expect(hbResult.status).toBe('rejected');
    });

    it('concurrent heartbeat and recovery on a live lease: heartbeat wins, recovery does not overwrite', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      const [hbResult, recResult] = await Promise.allSettled([
        queueSvc.heartbeat('worker-1', execution.id),
        queueSvc.recoverStaleLeases(),
      ]);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      // Live lease: heartbeat is the eligible actor and renews; recovery must not
      // overwrite or fail the execution.
      expect(hbResult.status).toBe('fulfilled');
      expect(recResult.status).toBe('fulfilled');
      if (recResult.status === 'fulfilled') {
        expect(recResult.value.recovered).toBe(0);
      }
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
      expect(after!.version).toBe(before!.version + 1);
      expect(after!.failureCode).toBeNull();
    });

    it('heartbeat cannot modify terminal executions', async () => {
      const completed = await setupRunningAndComplete('COMPLETED');
      const completedBefore = await prisma.execution.findUnique({ where: { id: completed.id } });
      await expect(queueSvc.heartbeat('worker-1', completed.id)).rejects.toThrow();
      const completedAfter = await prisma.execution.findUnique({ where: { id: completed.id } });
      expect(completedAfter!.status).toBe('COMPLETED');
      expect(completedAfter!.workerId).toBeNull();
      expect(completedAfter!.version).toBe(completedBefore!.version);

      const failed = await setupRunningAndComplete('FAILED');
      const failedBefore = await prisma.execution.findUnique({ where: { id: failed.id } });
      await expect(queueSvc.heartbeat('worker-1', failed.id)).rejects.toThrow();
      const failedAfter = await prisma.execution.findUnique({ where: { id: failed.id } });
      expect(failedAfter!.status).toBe('FAILED');
      expect(failedAfter!.version).toBe(failedBefore!.version);
    });

    it('markRunning does not invalidate a subsequent heartbeat; version/events consistent', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(before!.status).toBe('RUNNING');
      const eventsBefore = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await queueSvc.heartbeat('worker-1', execution.id);

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.workerId).toBe('worker-1');
      expect(after!.version).toBe(before!.version + 1);
      // heartbeat renews the lease only; it writes no execution event.
      expect(await prisma.executionEvent.count({ where: { executionId: execution.id } })).toBe(
        eventsBefore,
      );
    });

    it('completeExecution makes further heartbeats impossible (version/events consistent)', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      const eventsBefore = await prisma.executionEvent.count({
        where: { executionId: execution.id },
      });

      await queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED');

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('COMPLETED');
      expect(after!.workerId).toBeNull();
      expect(after!.leaseExpiresAt).toBeNull();
      expect(after!.version).toBe(before!.version + 1);
      expect(await prisma.executionEvent.count({ where: { executionId: execution.id } })).toBe(
        eventsBefore + 1,
      );

      await expect(queueSvc.heartbeat('worker-1', execution.id)).rejects.toThrow();
      const afterHeartbeat = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(afterHeartbeat!.status).toBe('COMPLETED');
      expect(afterHeartbeat!.version).toBe(after!.version);
    });

    it('heartbeat rejects a stale expected version and accepts the current one', async () => {
      const { execution } = await setupRunning('worker-1');
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });

      await expect(
        queueSvc.heartbeat(
          'worker-1',
          execution.id,
          DEFAULT_LEASE_DURATION_MS,
          before!.version - 1,
        ),
      ).rejects.toThrow();

      await queueSvc.heartbeat(
        'worker-1',
        execution.id,
        DEFAULT_LEASE_DURATION_MS,
        before!.version,
      );

      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('RUNNING');
      expect(after!.version).toBe(before!.version + 1);
    });
  });

  describe('20. Atomic terminal transition ownership (Day 29)', () => {
    it('stale worker cannot complete after ownership change — zero rows affected, no terminal event', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);

      // Worker A claims the execution (STARTING)
      await queueSvc.claimExecution('worker-a', 60000);

      // Worker A reads the execution and passes pre-checks
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(before!.status).toBe('STARTING');
      expect(before!.workerId).toBe('worker-a');
      expect(before!.version).toBeDefined();

      // Worker B takes ownership (simulating concurrent reassignment)
      await prisma.execution.update({
        where: { id: execution.id },
        data: {
          workerId: 'worker-b',
          leaseExpiresAt: new Date(Date.now() + 60000),
          version: { increment: 1 },
        },
      });

      // Worker A attempts terminal transition with stale version/ownership
      let threw = false;
      try {
        await queueSvc.completeExecution('worker-a', execution.id, 'COMPLETED');
      } catch (err) {
        threw = true;
      }
      expect(threw).toBe(true);

      // Zero rows affected: execution state unchanged by Worker A
      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-b');
      expect(after!.version).toBe(before!.version + 1);

      // No terminal event created by Worker A
      const terminalEvents = await prisma.executionEvent.findMany({
        where: { executionId: execution.id, newStatus: 'COMPLETED' },
      });
      expect(terminalEvents.length).toBe(0);

      // Worker B can still complete successfully
      await queueSvc.markRunning('worker-b', execution.id);
      await queueSvc.completeExecution('worker-b', execution.id, 'COMPLETED');
      const finalState = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(finalState!.status).toBe('COMPLETED');
      expect(finalState!.workerId).toBeNull();
    }, 10000);

    it('lease expiry between read and update blocks stale worker transition — zero rows affected', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);

      // Worker A claims with a very short lease
      await queueSvc.claimExecution('worker-a', 100);

      // Worker A reads the execution (lease still valid)
      const before = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(before!.status).toBe('STARTING');
      expect(before!.workerId).toBe('worker-a');

      // Wait for lease to expire (100ms lease)
      await new Promise(resolve => setTimeout(resolve, 150));

      // Worker A attempts terminal transition with expired lease
      let threw = false;
      try {
        await queueSvc.completeExecution('worker-a', execution.id, 'COMPLETED');
      } catch (err) {
        threw = true;
      }
      expect(threw).toBe(true);

      // Zero rows affected: no state change, no terminal event
      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-a');

      const terminalEvents = await prisma.executionEvent.findMany({
        where: { executionId: execution.id, newStatus: 'COMPLETED' },
      });
      expect(terminalEvents.length).toBe(0);
    }, 10000);

    it('stale worker cannot markRunning after ownership change', async () => {
      const { uA, projA, scriptA } = await setup();
       const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);

       // Worker A claims (STARTING)
       await queueSvc.claimExecution('worker-a', 60000);

      // Worker B takes ownership
      await prisma.execution.update({
        where: { id: execution.id },
        data: {
          workerId: 'worker-b',
          leaseExpiresAt: new Date(Date.now() + 60000),
          version: { increment: 1 },
        },
      });

      // Worker A attempts markRunning with stale version/ownership
      let threw = false;
      try {
        await queueSvc.markRunning('worker-a', execution.id);
      } catch (err) {
        threw = true;
      }
      expect(threw).toBe(true);

      // State unchanged by Worker A
      const after = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe('worker-b');
      // claim incremented version to 3, reassignment incremented again to 4
      expect(after!.version).toBe(4);
    }, 10000);
  });
});
