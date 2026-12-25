import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { QueueService } from '../../api/src/execution/queue.service';
import { WorkerService } from '../src/worker.service';
import { WorkerConfig, loadWorkerConfig } from '../src/worker.config';
import { WorkerHealth } from '../src/worker.health';
import { ExecutionPreparationService } from '../src/execution/execution-preparation.service';
import { WorkerModule } from '../src/worker.module';
import { computeSnapshotHash } from '../../api/src/execution/snapshot-hash';

describe('Execution worker (e2e)', () => {
  jest.setTimeout(20000);
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let prismaSvc: PrismaService;
  let queueSvc: QueueService;
  const workers: WorkerService[] = [];

  beforeAll(async () => {
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.testScript.deleteMany();
    await prisma.workloadProfile.deleteMany();
    await prisma.testScenario.deleteMany();
    await prisma.user.deleteMany();
    prismaSvc = new PrismaService();
    await prismaSvc.$connect();
    queueSvc = new QueueService(prismaSvc);
  });

  beforeEach(async () => {
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
  });

  afterEach(async () => {
    for (const w of workers) {
      try {
        await w.stop();
      } catch {
        // ignore cleanup errors
      }
    }
    workers.length = 0;
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
  });

  afterAll(async () => {
    await prismaSvc.$disconnect();
    await prisma.$disconnect();
  });

  const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');

  function buildSnapshot(proj: any, script: any, tamper?: string): Record<string, unknown> {
    const contentHash = sha256(script.content);
    let scriptBlock: Record<string, unknown> = { id: script.id, version: script.version, contentHash };
    if (tamper === 'script-hash') {
      scriptBlock = { ...scriptBlock, contentHash: 'deadbeefdeadbeefdeadbeefdeadbeef' };
    }
    const snapshot: Record<string, unknown> = {
      organizationId: proj.organizationId,
      projectId: proj.id,
      script: scriptBlock,
      workloadProfile: null,
      scenario: null,
      executor: { type: 'k6', version: 'k6-0.0.0-not-installed' },
      durationSeconds: 60,
      targetEnvironment: null,
      approvedDestinations: [],
      thresholds: [],
      secretReferences: [],
      secretVersions: [],
    };
    if (tamper === 'missing-field') {
      delete snapshot['organizationId'];
    }
    return snapshot;
  }

  async function setup() {
    const uid = randomUUID().slice(0, 8);
    const u = await prisma.user.create({
      data: { email: `w-${uid}@test.com`, passwordHash: 'hash' },
    });
    const org = await prisma.organization.create({
      data: { name: `Org-${uid}`, slug: `org-${uid}` },
    });
    await prisma.membership.create({
      data: { userId: u.id, organizationId: org.id, role: 'MEMBER' },
    });
    const proj = await prisma.project.create({
      data: { organizationId: org.id, name: `Proj-${uid}` },
    });
    const script = await prisma.testScript.create({
      data: { projectId: proj.id, name: 'Script', content: 'export default function(){}' },
    });
    return { u, org, proj, script };
  }

  async function enqueueValidExecution(
    u: any,
    proj: any,
    script: any,
    tamper?: string,
  ) {
    const snapshot = buildSnapshot(proj, script, tamper);
    const snapshotHash = computeSnapshotHash(snapshot);
    const execution = await prisma.execution.create({
      data: {
        organizationId: proj.organizationId,
        projectId: proj.id,
        createdByUserId: u.id,
        scriptId: script.id,
        scriptVersion: script.version,
        scriptContentHash: sha256(script.content),
        executorType: 'k6',
        executorVersion: 'k6-0.0.0-not-installed',
        status: 'CREATED',
        durationSeconds: 60,
        requestHash: sha256('req'),
        snapshot: snapshot as any,
        snapshotHash,
        attemptNumber: 0,
        version: 1,
        maxRetries: 0,
      },
    });
    await queueSvc.enqueue(execution.id);
    return execution;
  }

  async function corruptSnapshotIntegrity(executionId: string) {
    // Mutate the stored snapshot but leave snapshotHash stale, simulating
    // tampering/corruption so the integrity check fails.
    const exec = await prisma.execution.findUnique({ where: { id: executionId } });
    const tampered = {
      ...((exec!.snapshot as any) ?? {}),
      injectedField: 'not-in-original',
    };
    await prisma.execution.update({
      where: { id: executionId },
      data: { snapshot: tampered },
    });
  }

  function createWorker(
    overrides: {
      workerId?: string;
      pollingIntervalMs?: number;
      maxConcurrentExecutions?: number;
      leaseDurationMs?: number;
      heartbeatIntervalMs?: number;
    } = {},
  ) {
    const workerId = overrides.workerId ?? randomUUID();
    const config = new WorkerConfig(
      workerId,
      process.env.DATABASE_URL!,
      overrides.pollingIntervalMs ?? 50,
      overrides.maxConcurrentExecutions ?? 5,
      overrides.leaseDurationMs ?? 60000,
      overrides.heartbeatIntervalMs ?? 100,
    );
    const health = new WorkerHealth(workerId);
    const prep = new ExecutionPreparationService();
    const worker = new WorkerService(prismaSvc, queueSvc, config, health, prep);
    workers.push(worker);
    return { workerId, config, health, worker };
  }

  async function waitFor(
    fn: () => Promise<boolean> | boolean,
    timeoutMs = 3000,
    intervalMs = 50,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error('waitFor timed out');
  }

  async function countOwnedBy(workerId: string): Promise<number> {
    return prisma.execution.count({ where: { workerId } });
  }

  describe('1. Configuration and startup', () => {
    it('loads defaults when no worker env is set', () => {
      const saved = {
        WORKER_ID: process.env.WORKER_ID,
        WORKER_POLLING_INTERVAL_MS: process.env.WORKER_POLLING_INTERVAL_MS,
        WORKER_MAX_CONCURRENT_EXECUTIONS: process.env.WORKER_MAX_CONCURRENT_EXECUTIONS,
      };
      try {
        delete process.env.WORKER_ID;
        delete process.env.WORKER_POLLING_INTERVAL_MS;
        delete process.env.WORKER_MAX_CONCURRENT_EXECUTIONS;
        const cfg = loadWorkerConfig();
        expect(cfg.workerId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        expect(cfg.pollingIntervalMs).toBe(5000);
        expect(cfg.maxConcurrentExecutions).toBe(5);
        expect(cfg.leaseDurationMs).toBe(300000);
        expect(cfg.heartbeatIntervalMs).toBe(10000);
      } finally {
        if (saved.WORKER_ID !== undefined) process.env.WORKER_ID = saved.WORKER_ID;
        if (saved.WORKER_POLLING_INTERVAL_MS !== undefined)
          process.env.WORKER_POLLING_INTERVAL_MS = saved.WORKER_POLLING_INTERVAL_MS;
        if (saved.WORKER_MAX_CONCURRENT_EXECUTIONS !== undefined)
          process.env.WORKER_MAX_CONCURRENT_EXECUTIONS = saved.WORKER_MAX_CONCURRENT_EXECUTIONS;
      }
    });

    it('respects configured env overrides', () => {
      const saved = {
        WORKER_ID: process.env.WORKER_ID,
        WORKER_POLLING_INTERVAL_MS: process.env.WORKER_POLLING_INTERVAL_MS,
        WORKER_MAX_CONCURRENT_EXECUTIONS: process.env.WORKER_MAX_CONCURRENT_EXECUTIONS,
        WORKER_LEASE_DURATION_MS: process.env.WORKER_LEASE_DURATION_MS,
        WORKER_HEARTBEAT_INTERVAL_MS: process.env.WORKER_HEARTBEAT_INTERVAL_MS,
      };
      try {
        process.env.WORKER_ID = 'fixed-worker';
        process.env.WORKER_POLLING_INTERVAL_MS = '123';
        process.env.WORKER_MAX_CONCURRENT_EXECUTIONS = '7';
        process.env.WORKER_LEASE_DURATION_MS = '777';
        process.env.WORKER_HEARTBEAT_INTERVAL_MS = '888';
        const cfg = loadWorkerConfig();
        expect(cfg.workerId).toBe('fixed-worker');
        expect(cfg.pollingIntervalMs).toBe(123);
        expect(cfg.maxConcurrentExecutions).toBe(7);
        expect(cfg.leaseDurationMs).toBe(777);
        expect(cfg.heartbeatIntervalMs).toBe(888);
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('NestJS WorkerModule wires all dependencies (DI)', async () => {
      const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
      expect(moduleRef.get(WorkerService)).toBeDefined();
      expect(moduleRef.get(WorkerHealth)).toBeDefined();
      expect(moduleRef.get(WorkerConfig)).toBeDefined();
      expect(moduleRef.get(ExecutionPreparationService)).toBeDefined();
      expect(moduleRef.get(QueueService)).toBeDefined();
      expect(moduleRef.get(WorkerHealth).getHealth().status).toBe('starting');
      await moduleRef.close();
    });

    it('reports healthy/starting lifecycle on start and stopped on stop', async () => {
      const { health, worker } = createWorker();
      const startPromise = worker.start();
      await waitFor(() => health.getHealth().status === 'healthy');
      expect(health.getHealth().workerId).toBeDefined();
      await worker.stop();
      await startPromise;
      expect(health.getHealth().status).toBe('stopped');
    });
  });

  describe('2. Worker identity', () => {
    it('generates a unique workerId per instance', () => {
      const a = loadWorkerConfig().workerId;
      const b = loadWorkerConfig().workerId;
      expect(a).not.toBe(b);
    });

    it('claims executions with the configured workerId', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { workerId, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 1);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.workerId).toBe(workerId);
      await worker.stop();
      await startPromise;
    });
  });

  describe('3. Polling and queue claim integration', () => {
    it('claims a QUEUED execution and holds it in STARTING prepared', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { workerId, health, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 1);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('STARTING');
      expect(row!.workerId).toBe(workerId);
      expect(row!.claimedAt).not.toBeNull();
      expect(row!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
      // Day 27: prepared but NOT RUNNING (no workload executed) and NOT COMPLETED.
      expect(row!.status).not.toBe('RUNNING');
      expect(row!.status).not.toBe('COMPLETED');
      expect(health.getHealth().activeExecutions).toBe(1);
      await worker.stop();
      await startPromise;
    });

    it('ignores executions that are not QUEUED', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      // Move it out of QUEUED to STARTING owned by another worker.
      await queueSvc.claimExecution('other-worker');
      const { workerId, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await new Promise((r) => setTimeout(r, 400));
      expect(await countOwnedBy(workerId)).toBe(0);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.workerId).toBe('other-worker');
      await worker.stop();
      await startPromise;
    });
  });

  describe('4. Concurrent workers / no duplicate ownership', () => {
    it('two workers claim distinct executions with no duplicate ownership', async () => {
      const { u, proj, script } = await setup();
      const exec1 = await enqueueValidExecution(u, proj, script);
      const exec2 = await enqueueValidExecution(u, proj, script);

      const w1 = createWorker({
        workerId: 'worker-a',
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 1,
      });
      const w2 = createWorker({
        workerId: 'worker-b',
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 1,
      });
      const p1 = w1.worker.start();
      const p2 = w2.worker.start();

      // Wait for the invariant (both owned by distinct workers) rather than a
      // specific claim order; individual polls can observe intermediate states.
      await waitFor(
        async () => {
          const a = await prisma.execution.findUnique({ where: { id: exec1.id } });
          const b = await prisma.execution.findUnique({ where: { id: exec2.id } });
          return !!a?.workerId && !!b?.workerId && a.workerId !== b.workerId;
        },
        5000,
      );

      const r1 = await prisma.execution.findUnique({ where: { id: exec1.id } });
      const r2 = await prisma.execution.findUnique({ where: { id: exec2.id } });
      // Claim order is non-deterministic; assert distinct ownership, not which
      // worker got which execution.
      expect(new Set([r1!.workerId, r2!.workerId])).toEqual(
        new Set(['worker-a', 'worker-b']),
      );
      expect(r1!.workerId).not.toBe(r2!.workerId);

      await w1.worker.stop();
      await w2.worker.stop();
      await p1;
      await p2;
    });
  });

  describe('5. Maximum concurrency enforcement', () => {
    it('claims up to maxConcurrentExecutions and no more', async () => {
      const { u, proj, script } = await setup();
      const e1 = await enqueueValidExecution(u, proj, script);
      const e2 = await enqueueValidExecution(u, proj, script);
      const e3 = await enqueueValidExecution(u, proj, script);

      const { workerId, health, worker } = createWorker({
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 2,
      });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) >= 2);
      expect(health.getHealth().activeExecutions).toBe(2);

      const r1 = await prisma.execution.findUnique({ where: { id: e1.id } });
      const r2 = await prisma.execution.findUnique({ where: { id: e2.id } });
      const r3 = await prisma.execution.findUnique({ where: { id: e3.id } });
      expect(r1!.workerId).toBe(workerId);
      expect(r2!.workerId).toBe(workerId);
      // Third execution must NOT be claimed while at concurrency limit.
      expect(r3!.workerId).toBeNull();
      expect(r3!.status).toBe('QUEUED');

      await worker.stop();
      await startPromise;
    });
  });

  describe('6. Heartbeat lifecycle', () => {
    it('renews the lease while holding a STARTING execution', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { workerId, worker } = createWorker({
        pollingIntervalMs: 30,
        leaseDurationMs: 30000,
        heartbeatIntervalMs: 500,
      });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 1);

      const before = await prisma.execution.findUnique({ where: { id: exec.id } });
      const beforeLease = before!.leaseExpiresAt!.getTime();
      expect(before!.lastHeartbeatAt).not.toBeNull();

      await new Promise((r) => setTimeout(r, 1200)); // > 2 heartbeats

      const after = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(beforeLease);
      expect(after!.status).toBe('STARTING');
      expect(after!.workerId).toBe(workerId);
      await worker.stop();
      await startPromise;
    });
  });

  describe('7. Lost lease handling', () => {
    it('relinquishes the execution when the lease expires and a heartbeat fails', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { workerId, worker } = createWorker({
        pollingIntervalMs: 30,
        leaseDurationMs: 1200,
        heartbeatIntervalMs: 4000,
      });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 1);

      // Wait for the lease to expire and a heartbeat attempt to fail -> abort.
      await waitFor(() => worker.getHealth().activeExecutions === 0, 10000);
      const health = worker.getHealth();
      expect(health.activeExecutions).toBe(0);

      // The execution is still STARTING with a stale lease (not requeued).
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('STARTING');
      expect(row!.workerId).toBe(workerId);

      // Recovery marks it FAILED worker_crash and does NOT requeue it.
      const result = await queueSvc.recoverStaleLeases();
      expect(result.recovered).toBeGreaterThanOrEqual(1);
      const after = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(after!.status).toBe('FAILED');
      expect(after!.failureCode).toBe('worker_crash');
      expect(after!.workerId).toBeNull();
      expect(after!.status).not.toBe('QUEUED');

      await worker.stop();
      await startPromise;
    });
  });

  describe('8. Graceful shutdown', () => {
    it('releases STARTING executions and stops claiming on shutdown', async () => {
      const { u, proj, script } = await setup();
      const e1 = await enqueueValidExecution(u, proj, script);
      const e2 = await enqueueValidExecution(u, proj, script);
      const { workerId, health, worker } = createWorker({
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 5,
      });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 2);

      await worker.stop();
      await startPromise;

      // Released STARTING executions: worker/lease cleared, stays STARTING (reclaimable).
      for (const execution of [e1, e2]) {
        const released = await prisma.execution.findUnique({ where: { id: execution.id } });
        expect(released!.status).toBe('STARTING');
        expect(released!.workerId).toBeNull();
        expect(released!.leaseExpiresAt).toBeNull();
      }

      // An execution queued after shutdown must not be claimed.
      const e4 = await enqueueValidExecution(u, proj, script);
      await new Promise((r) => setTimeout(r, 500));
      const r4 = await prisma.execution.findUnique({ where: { id: e4.id } });
      expect(r4!.status).toBe('QUEUED');
      expect(r4!.workerId).toBeNull();

      expect(health.getHealth().status).toBe('stopped');
      expect(health.getHealth().activeExecutions).toBe(0);
    });

    it('stops cleanly when idle', async () => {
      const { health, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(() => health.getHealth().status === 'healthy');
      await worker.stop();
      await startPromise;
      expect(health.getHealth().status).toBe('stopped');
      expect(health.getHealth().activeExecutions).toBe(0);
    });
  });

  describe('9. Preparation failures / invalid snapshot', () => {
    it('fails a script content hash mismatch as FAILED (not RUNNING)', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script, 'script-hash');
      const { workerId, health, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => (await prisma.execution.findUnique({ where: { id: exec.id } }))!.status === 'FAILED', 3000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('script_content_hash_mismatch');
      expect(row!.workerId).toBeNull();
      expect(health.getHealth().activeExecutions).toBe(0);
      // No RUNNING/COMPLETED.
      expect(row!.status).not.toBe('RUNNING');
      expect(row!.status).not.toBe('COMPLETED');
      await worker.stop();
      await startPromise;
    });

    it('fails a snapshot integrity check as FAILED', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      await corruptSnapshotIntegrity(exec.id);
      const { worker, health } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(
        async () => (await prisma.execution.findUnique({ where: { id: exec.id } }))!.status === 'FAILED',
        3000,
      );
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('snapshot_integrity_check_failed');
      expect(row!.workerId).toBeNull();
      expect(health.getHealth().activeExecutions).toBe(0);
      await worker.stop();
      await startPromise;
    });

    it('fails a missing required snapshot field as FAILED', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script, 'missing-field');
      const { worker, health } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(
        async () => (await prisma.execution.findUnique({ where: { id: exec.id } }))!.status === 'FAILED',
        3000,
      );
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('missing_ownership_fields');
      expect(row!.workerId).toBeNull();
      expect(health.getHealth().activeExecutions).toBe(0);
      await worker.stop();
      await startPromise;
    });

    it('survives a preparation failure and continues processing valid executions', async () => {
      const { u, proj, script } = await setup();
      const bad = await enqueueValidExecution(u, proj, script, 'script-hash');
      const good = await enqueueValidExecution(u, proj, script);
      const { workerId, health, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();

      await waitFor(
        async () =>
          (await prisma.execution.findUnique({ where: { id: good.id } }))!.workerId ===
            workerId && health.getHealth().activeExecutions === 1,
        3000,
      );
      // Bad one is FAILED (prep failure) but the worker kept going and claimed the good one.
      const badRow = await prisma.execution.findUnique({ where: { id: bad.id } });
      expect(badRow!.status).toBe('FAILED');
      expect(badRow!.failureCode).toBe('script_content_hash_mismatch');
      const goodRow = await prisma.execution.findUnique({ where: { id: good.id } });
      expect(goodRow!.status).toBe('STARTING');
      expect(goodRow!.workerId).toBe(workerId);
      expect(health.getHealth().activeExecutions).toBe(1);
      await worker.stop();
      await startPromise;
    });
  });

  describe('10. No false RUNNING or COMPLETED status', () => {
    it('never marks RUNNING or COMPLETED without executing a workload', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { workerId, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 1);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      // Prepared and owned, but still STARTING (not RUNNING, not COMPLETED).
      expect(row!.status).toBe('STARTING');
      expect(row!.status).not.toBe('RUNNING');
      expect(row!.status).not.toBe('COMPLETED');
      // No COMPLETED executions exist at all.
      expect(await prisma.execution.count({ where: { status: 'COMPLETED' } })).toBe(0);
      await worker.stop();
      await startPromise;
    });
  });
});
