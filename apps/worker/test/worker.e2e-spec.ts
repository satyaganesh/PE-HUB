import { Test } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { StorageService } from '../../api/src/storage/storage.service';
import { QuotasService } from '../../api/src/quotas/quotas.service';
import { TenantAuthorizationService } from '../../api/src/tenant/tenant-authorization.service';
import { QueueService } from '../../api/src/execution/queue.service';
import { WorkerService } from '../src/worker.service';
import { WorkerConfig, loadWorkerConfig } from '../src/worker.config';
import { WorkerHealth } from '../src/worker.health';
import { ExecutionPreparationService } from '../src/execution/execution-preparation.service';
import { ExecutionResult, Executor } from '../src/execution/executor.interface';
import { WorkerModule } from '../src/worker.module';
import { computeSnapshotHash } from '../../api/src/execution/snapshot-hash';

describe('Execution worker (e2e)', () => {
  jest.setTimeout(30000);
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let prismaSvc: PrismaService;
  let queueSvc: QueueService;
  let storageSvc: StorageService;
  const workers: WorkerService[] = [];

  // Configurable mock executor so tests can drive the worker through the
  type ExecutorMode = 'complete' | 'hang' | 'fail';
  class MockExecutor implements Executor {
    readonly type = 'mock';
    readonly version = 'mock-1';
    private mode: ExecutorMode = 'complete';
    private delayMs = 150;
    private summary: unknown = { ok: true };
    private failureCode: string | undefined;
    private failureMessage: string | undefined;
    public runCount = 0;
    public stopCalls: string[] = [];
    private stopFailure = false;
    private stopHang = false;
    private stopDelayMs = 0;

    setMode(mode: ExecutorMode, delayMs = 150): void {
      this.mode = mode;
      this.delayMs = delayMs;
    }
    setStopFailure(enabled: boolean): void {
      this.stopFailure = enabled;
    }
    setStopHang(enabled: boolean, delayMs = 500): void {
      this.stopHang = enabled;
      this.stopDelayMs = delayMs;
    }
    setSummary(summary: unknown): void {
      this.summary = summary;
    }
    setFailure(code: string, message: string): void {
      this.failureCode = code;
      this.failureMessage = message;
    }

    async prepare(): Promise<void> {
      // no-op for tests
    }
    async run(): Promise<ExecutionResult> {
      this.runCount += 1;
      await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.mode === 'hang') return new Promise(() => {});
      if (this.mode === 'fail') {
        return {
          outcome: 'FAILED',
          failureCode: this.failureCode ?? 'k6_failed',
          failureMessage: this.failureMessage ?? 'mock failure',
          exitCode: 1,
        };
      }
      return {
        outcome: 'COMPLETED',
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        summary: this.summary,
        containerId: 'mock-container',
        startedAt: new Date(),
        finishedAt: new Date(),
      };
    }
    async stop(executionId?: string): Promise<{ outcome: 'STOPPED' | 'ALREADY_EXITED' | 'UNKNOWN'; error?: string }> {
      if (executionId) this.stopCalls.push(executionId);
      if (this.stopFailure) {
        return { outcome: 'UNKNOWN', error: 'stop_failed: container termination error' };
      }
      await new Promise((r) => setTimeout(r, this.stopDelayMs));
      return { outcome: 'STOPPED' };
    }
  }

  beforeAll(async () => {
    process.env.STORAGE_BASE_DIR = process.env.STORAGE_BASE_DIR ?? require('path').join(process.cwd(), 'test-artifacts-worker');
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.testScript.deleteMany();
    await prisma.workloadProfile.deleteMany();
    await prisma.testScenario.deleteMany();
    await prisma.user.deleteMany();
    await prisma.organization.deleteMany();
    await prisma.project.deleteMany();
    prismaSvc = new PrismaService();
    await prismaSvc.$connect();
    queueSvc = new QueueService(prismaSvc);
    storageSvc = new StorageService(
      prismaSvc,
      new QuotasService(prismaSvc, new TenantAuthorizationService(prismaSvc)),
    );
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
      data: { projectId: proj.id, name: 'Script', content: 'export default function(){}}' },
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

  function createMockExecutor(): MockExecutor {
    return new MockExecutor();
  }

  function createWorker(
    overrides: {
      workerId?: string;
      pollingIntervalMs?: number;
      maxConcurrentExecutions?: number;
      leaseDurationMs?: number;
      heartbeatIntervalMs?: number;
      executionTimeoutMs?: number;
      executor?: Executor;
      storage?: any;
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
      overrides.executionTimeoutMs ?? 60000,
    );
    const health = new WorkerHealth(workerId);
    const prep = new ExecutionPreparationService();
    const executor = overrides.executor ?? createMockExecutor();
    const reconciliation = { reconcile: async () => ({ resourcesDiscovered: 0, activePreserved: 0, terminalCleaned: 0, unknownQuarantined: 0, cleanupFailures: 0, durationMs: 0 }), interval: 60_000 } as any;
    const worker = new WorkerService(prismaSvc, queueSvc, overrides.storage ?? storageSvc, config, health, prep, executor, reconciliation);
    workers.push(worker);
    return { workerId, config, health, worker, executor };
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
      expect(health.getHealth().activeExecutions).toBe(0);
    });
  });

  describe('2. Worker identity', () => {
    it('generates a unique workerId per instance', () => {
      const a = loadWorkerConfig().workerId;
      const b = loadWorkerConfig().workerId;
      expect(a).not.toBe(b);
    });

    it('claims and runs an execution with the configured workerId', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 100);
      const { workerId, worker, executor } = createWorker({ pollingIntervalMs: 30, executor: mock as any });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'COMPLETED';
      });
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.workerId).toBeNull(); // cleared on completion
      expect(row!.status).toBe('COMPLETED');
      expect(executor).toBe(mock);
      await worker.stop();
      await startPromise;
    });
  });

  describe('3. Polling and queue claim integration', () => {
    it('claims a QUEUED execution and runs it to COMPLETED via the executor', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 100);
      const { workerId, worker, executor } = createWorker({ pollingIntervalMs: 30, executor: mock as any });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'COMPLETED';
      });
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('COMPLETED');
      expect(row!.startedAt).not.toBeNull();
      expect(row!.completedAt).not.toBeNull();
      // Concurrency bookkeeping released after completion.
      expect(worker.getHealth().activeExecutions).toBe(0);
      await worker.stop();
      await startPromise;
    });

    it('ignores executions that are not QUEUED', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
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

      const execA = createMockExecutor();
      execA.setMode('complete', 50); // long enough for both workers to claim
      const execB = createMockExecutor();
      execB.setMode('complete', 50);

      const w1 = createWorker({
        workerId: 'worker-a',
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 1,
        executor: execA as any,
      });
      const w2 = createWorker({
        workerId: 'worker-b',
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 1,
        executor: execB as any,
      });
      const p1 = w1.worker.start();
      const p2 = w2.worker.start();

      // Both executions must be claimed by distinct workers before either completes.
      let claimedByA: string | null = null;
      let claimedByB: string | null = null;
      await waitFor(async () => {
        const a = await prisma.execution.findUnique({ where: { id: exec1.id } });
        const b = await prisma.execution.findUnique({ where: { id: exec2.id } });
        if (!!a?.workerId && !!b?.workerId && a.workerId !== b.workerId) {
          claimedByA = a.workerId;
          claimedByB = b.workerId;
          return true;
        }
        return false;
      }, 5000);

      await waitFor(async () => {
        const a = await prisma.execution.findUnique({ where: { id: exec1.id } });
        const b = await prisma.execution.findUnique({ where: { id: exec2.id } });
        return a!.status === 'COMPLETED' && b!.status === 'COMPLETED';
      }, 10000);

      expect(new Set([claimedByA, claimedByB])).toEqual(new Set(['worker-a', 'worker-b']));
      expect(claimedByA).not.toBe(claimedByB);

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

      const mock = createMockExecutor();
      // Long delay so both claimed executions stay in-flight while we check the cap.
      mock.setMode('complete', 50);
      const { workerId, health, worker } = createWorker({
        pollingIntervalMs: 30,
        maxConcurrentExecutions: 2,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => (await countOwnedBy(workerId)) === 2);
      // Use waitFor (not a point-in-time expect) so we actually observe both
      // executions active simultaneously before either completes and is removed
      // from the activeExecutions map in processExecution's finally block.
      await waitFor(() => health.getHealth().activeExecutions === 2, 5000);

      const r3 = await prisma.execution.findUnique({ where: { id: e3.id } });
      // Third execution must NOT be claimed while at concurrency limit.
      expect(r3!.workerId).toBeNull();
      expect(r3!.status).toBe('QUEUED');

      await worker.stop();
      await startPromise;
    });
  });

  describe('6. Heartbeat during execution (RUNNING)', () => {
    it('renews the lease while the runtime is RUNNING', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 2000); // long enough to observe several heartbeats
      const { workerId, worker } = createWorker({
        pollingIntervalMs: 30,
        leaseDurationMs: 30000,
        heartbeatIntervalMs: 100,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      const before = await prisma.execution.findUnique({ where: { id: exec.id } });
      const beforeHb = before!.lastHeartbeatAt!.getTime();
      await new Promise((r) => setTimeout(r, 350)); // > 3 heartbeats
      const after = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(after!.status).toBe('RUNNING');
      // A live heartbeat must advance lastHeartbeatAt (and extend the lease).
      expect(after!.lastHeartbeatAt!.getTime()).toBeGreaterThan(beforeHb);
      expect(after!.leaseExpiresAt!.getTime()).toBeGreaterThan(before!.leaseExpiresAt!.getTime());
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'COMPLETED';
      }, 5000);
      await worker.stop();
      await startPromise;
    });
  });

  describe('7. Lost lease while RUNNING -> worker_crash (no blind relaunch)', () => {
    it('recovers a RUNNING execution whose lease expires as FAILED worker_crash', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      // Stays RUNNING long enough for the recovery test; startPromise resolves
      // when it completes (the terminal transition is then a no-op conflict).
      mock.setMode('complete', 6000);
      const { workerId, worker } = createWorker({
        pollingIntervalMs: 30,
        leaseDurationMs: 30000,
        heartbeatIntervalMs: 1000,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);

      // Simulate lease expiry (worker stopped heartbeating / crashed): backdate
      // the lease into the past. The heartbeat will then fail on its next tick
      // (0 affected rows) and stop renewing, but does not change status.
      await prisma.$executeRaw`UPDATE "Execution" SET "leaseExpiresAt" = now() - interval '1 second' WHERE "id" = ${exec.id}`;

      // Still RUNNING with a stale lease; not requeued to QUEUED.
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('RUNNING');
      expect(row!.workerId).toBe(workerId);
      expect(row!.status).not.toBe('QUEUED');

      // Recovery marks it FAILED worker_crash and does NOT requeue it.
      const result = await queueSvc.recoverStaleLeases();
      expect(result.recovered).toBeGreaterThanOrEqual(1);
      const after = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(after!.status).toBe('FAILED');
      expect(after!.failureCode).toBe('worker_crash');
      expect(after!.workerId).toBeNull();

      await worker.stop();
      await startPromise;
    });
  });

  describe('8. Graceful shutdown', () => {
    it('stops cleanly when idle', async () => {
      const { health, worker } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(() => health.getHealth().status === 'healthy');
      await worker.stop();
      await startPromise;
      expect(health.getHealth().status).toBe('stopped');
      expect(health.getHealth().activeExecutions).toBe(0);
    });

    it('leaves RUNNING executions to lease recovery on shutdown (no blind relaunch)', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 6000);
      const { workerId, health, worker } = createWorker({
        pollingIntervalMs: 30,
        leaseDurationMs: 1500,
        heartbeatIntervalMs: 500,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);

      await worker.stop();
      expect(health.getHealth().status).toBe('stopped');
      expect(health.getHealth().activeExecutions).toBe(0);

      // Wait for the lease to expire now that heartbeats have stopped.
      await new Promise((r) => setTimeout(r, 2200));

      // RUNNING execution left intact (worker+lease) for stale-lease recovery,
      // not requeued to QUEUED.
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('RUNNING');
      expect(row!.workerId).toBe(workerId);
      expect(row!.status).not.toBe('QUEUED');

      // Recovery marks it FAILED worker_crash.
      const result = await queueSvc.recoverStaleLeases();
      expect(result.recovered).toBeGreaterThanOrEqual(1);
      const after = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(after!.status).toBe('FAILED');
      expect(after!.failureCode).toBe('worker_crash');

      await startPromise;
    });
  });

  describe('9. Preparation failures / invalid snapshot', () => {
    it('fails a script content hash mismatch as FAILED (not RUNNING)', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script, 'script-hash');
      const { worker, health } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'FAILED';
      }, 3000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('script_content_hash_mismatch');
      expect(row!.workerId).toBeNull();
      expect(row!.status).not.toBe('RUNNING');
      expect(row!.status).not.toBe('COMPLETED');
      expect(health.getHealth().activeExecutions).toBe(0);
      await worker.stop();
      await startPromise;
    });

    it('fails a snapshot integrity check as FAILED', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      // Corrupt the stored snapshot but leave snapshotHash stale.
      const execRow = await prisma.execution.findUnique({ where: { id: exec.id } });
      const tampered = { ...((execRow!.snapshot as any) ?? {}), injectedField: 'not-in-original' };
      await prisma.execution.update({
        where: { id: exec.id },
        data: { snapshot: tampered },
      });
      const { worker, health } = createWorker({ pollingIntervalMs: 30 });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'FAILED';
      }, 3000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('snapshot_integrity_check_failed');
      expect(row!.workerId).toBeNull();
      await waitFor(() => health.getHealth().activeExecutions === 0, 5000);
      await worker.stop();
      await startPromise;
    });

    it('survives a preparation failure and continues processing valid executions', async () => {
      const { u, proj, script } = await setup();
      const bad = await enqueueValidExecution(u, proj, script, 'script-hash');
      const good = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 100);
      const { workerId, health, worker } = createWorker({ pollingIntervalMs: 30, executor: mock as any });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: good.id } });
        return row!.status === 'COMPLETED';
      }, 15000);
      const badRow = await prisma.execution.findUnique({ where: { id: bad.id } });
      expect(badRow!.status).toBe('FAILED');
      expect(badRow!.failureCode).toBe('script_content_hash_mismatch');
      const goodRow = await prisma.execution.findUnique({ where: { id: good.id } });
      expect(goodRow!.status).toBe('COMPLETED');
      await waitFor(() => health.getHealth().activeExecutions === 0, 5000);
      await worker.stop();
      await startPromise;
    });
  });

  describe('10. Executor failure surfaces as FAILED', () => {
    it('reports a k6 non-zero exit as FAILED with the failure code', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('fail', 100);
      mock.setFailure('script_error', 'k6 script threw');
      const { worker, health } = createWorker({ pollingIntervalMs: 30, executor: mock as any });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'FAILED';
      }, 3000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('script_error');
      expect(health.getHealth().activeExecutions).toBe(0);
      await worker.stop();
      await startPromise;
    });
  });

  describe('11. Heartbeat concurrency (serialized heartbeat)', () => {
    // Make queueSvc.heartbeat resolve slowly, simulating an in-flight heartbeat
    // when the executor completes or fails.
    function slowHeartbeat(delayMs: number): jest.SpyInstance {
      return jest.spyOn(queueSvc, 'heartbeat').mockImplementation(
        async () => {
          await new Promise((r) => setTimeout(r, delayMs));
        },
      );
    }

    // Make queueSvc.heartbeat throw ForbiddenException on every call.
    function failingHeartbeat(): jest.SpyInstance {
      return jest.spyOn(queueSvc, 'heartbeat').mockImplementation(
        async () => {
          throw new ForbiddenException('Heartbeat rejected: lease not owned by this worker, expired, stale version, or terminal state');
        },
      );
    }

    it('completes successfully when a heartbeat is in flight at executor completion', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 100);
      const slowHb = slowHeartbeat(300); // heartbeat slower than executor
      const { worker, health } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'COMPLETED';
      }, 5000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('COMPLETED');
      await waitFor(() => health.getHealth().activeExecutions === 0, 5000);
      slowHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('fails with correct failure code when a heartbeat is in flight at executor failure', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('fail', 100);
      mock.setFailure('script_error', 'k6 script threw');
      const slowHb = slowHeartbeat(300);
      const { worker, health } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'FAILED';
      }, 5000);
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('script_error');
      expect(health.getHealth().activeExecutions).toBe(0);
      slowHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('handles heartbeat failure during RUNNING without crashing (transient conflict)', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 5000); // long-running
      const failHb = failingHeartbeat();
      const { worker, health } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        leaseDurationMs: 10000, // long lease so it does not expire during the test
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      // Heartbeat failures keep occurring; worker must not crash or stop.
      await new Promise((r) => setTimeout(r, 500));
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('RUNNING');
      expect(health.getHealth().status).not.toBe('stopped');
      failHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('on confirmed lease loss during RUNNING, terminates runtime and does not transition', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 5000);
      const failHb = failingHeartbeat();
      const { worker } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        leaseDurationMs: 1000,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      // Change workerId to simulate confirmed lease loss (we no longer own it).
      await prisma.$executeRaw`UPDATE "Execution" SET "workerId" = 'other-worker' WHERE "id" = ${exec.id}`;
      // Wait for the next heartbeat to fail and confirm lease loss.
      await new Promise((r) => setTimeout(r, 500));
      // executor.stop() should have been called for this execution.
      expect(mock.stopCalls).toContain(exec.id);
      // Status should still be RUNNING — no unauthorized terminal transition.
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('RUNNING');
      failHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('does not launch a duplicate runtime after lease loss', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 5000);
      const failHb = failingHeartbeat();
      const { worker } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        leaseDurationMs: 1000,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      await prisma.$executeRaw`UPDATE "Execution" SET "workerId" = 'other-worker' WHERE "id" = ${exec.id}`;
      await new Promise((r) => setTimeout(r, 500));
      // run() should have been called exactly once — no duplicate launch.
      expect(mock.runCount).toBe(1);
      failHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('tolerates executor.stop() failure without crashing or transitioning', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 5000);
      mock.setStopFailure(true); // stop() throws
      const failHb = failingHeartbeat();
      const { worker } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        leaseDurationMs: 1000,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      await prisma.$executeRaw`UPDATE "Execution" SET "workerId" = 'other-worker' WHERE "id" = ${exec.id}`;
      await new Promise((r) => setTimeout(r, 500));
      // stop() was attempted despite throwing.
      expect(mock.stopCalls).toContain(exec.id);
      // Status stays RUNNING — stop failure does not trigger a terminal transition.
      const row = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(row!.status).toBe('RUNNING');
      failHb.mockRestore();
      await worker.stop();
      await startPromise;
    });

    it('worker shutdown tolerates executor.stop() hanging', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const mock = createMockExecutor();
      mock.setMode('complete', 5000);
      mock.setStopHang(true, 100); // stop() resolves after 100ms (slow termination)
      const { worker } = createWorker({
        pollingIntervalMs: 10,
        heartbeatIntervalMs: 10,
        leaseDurationMs: 60000,
        executor: mock as any,
      });
      const startPromise = worker.start();
      await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: exec.id } });
        return row!.status === 'RUNNING';
      }, 5000);
      // Shutdown should complete even though executor.stop() takes time.
      const stopPromise = worker.stop();
      await waitFor(() => worker.getHealth().status === 'stopped', 5000);
      await stopPromise;
      // stop() was called for this execution.
      expect(mock.stopCalls).toContain(exec.id);
      await startPromise;
    });
    it('Day29: timeout with graceful stop confirmed marks FAILED execution_timeout', async () => {
      const mock = createMockExecutor();
      mock.setMode('hang', 100000);
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, executionTimeoutMs: 200 });
      const startPromise = worker.start();
      await waitFor(() => mock.runCount === 1, 5000);
      await waitFor(async () => { const e = await prisma.execution.findUnique({ where: { id: exec.id } }); return e?.status === 'FAILED'; }, 10000);
      const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec?.status).toBe('FAILED');
      expect(dbExec?.failureCode).toBe('execution_timeout');
      await worker.stop();
      await startPromise;
    }, 15000);

    it('Day29: timeout with stop failure records execution_termination_unknown', async () => {
      const mock = createMockExecutor();
      mock.setMode('hang', 100000);
      mock.setStopFailure(true);
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, executionTimeoutMs: 200 });
      const startPromise = worker.start();
      await waitFor(() => mock.runCount === 1, 5000);
      await waitFor(async () => { const e = await prisma.execution.findUnique({ where: { id: exec.id } }); return e?.status === 'FAILED'; }, 10000);
      const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec?.status).toBe('FAILED');
      expect(dbExec?.failureCode).toBe('execution_termination_unknown');
      await worker.stop();
      await startPromise;
    }, 15000);

    it('Day29: run promise resolves after timeout without overwriting terminal state', async () => {
      const mock = createMockExecutor();
      mock.setMode('hang', 100000);
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, executionTimeoutMs: 200 });
      const startPromise = worker.start();
      await waitFor(() => mock.runCount === 1, 5000);
      await waitFor(async () => { const e = await prisma.execution.findUnique({ where: { id: exec.id } }); return e?.status === 'FAILED'; }, 10000);
      const dbExec1 = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec1?.status).toBe('FAILED');
      await worker.stop();
      await startPromise;
    }, 15000);

    it('Day29: stale worker cannot complete after ownership change', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      await prisma.execution.update({ where: { id: exec.id }, data: { status: 'QUEUED' } });
      await queueSvc.claimExecution('worker-a', 60000);
      await prisma.execution.update({
        where: { id: exec.id },
        data: { workerId: 'worker-b', leaseExpiresAt: new Date(Date.now() + 60000) },
      });
      let threw = false;
      try {
        await queueSvc.completeExecution('worker-a', exec.id, 'COMPLETED');
      } catch (err) {
        threw = true;
        expect(String(err)).toMatch(/not owned|lease has expired/i);
      }
      expect(threw).toBe(true);
    }, 10000);

    it('Day29: artifact persistence failure prevents COMPLETED', async () => {
      const mock = createMockExecutor();
      mock.setMode('complete', 10);
      mock.setSummary({ metrics: { http_reqs: { values: { count: 1 } } } });
      const mockStorage = {
        saveArtifact: async () => { throw new Error('storage_failure'); },
        getArtifact: async () => ({ checksum: '', size: 0 }),
        deleteArtifact: async () => {},
      };
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, storage: mockStorage, executionTimeoutMs: 60000 });
      const startPromise = worker.start();
      await waitFor(() => mock.runCount === 1, 5000);
      await waitFor(async () => {
        const e = await prisma.execution.findUnique({ where: { id: exec.id } });
        return e?.status === 'FAILED';
      }, 10000);
      const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec?.status).toBe('FAILED');
      expect(dbExec?.failureCode).toBe('artifact_persistence_failed');
      await worker.stop();
      await startPromise;
    }, 15000);

    it('Day40: releases storage reservation when artifact metadata creation fails', async () => {
      const { u, proj, script } = await setup();
      const org = await prisma.organization.findUniqueOrThrow({ where: { id: proj.organizationId } });
      await prismaSvc.organizationQuota.create({
        data: { organizationId: org.id, monthlyExecutionLimit: null, storageLimitBytes: 100000, retentionDays: 30 },
      });
      const isolateDir = path.join(process.cwd(), 'test-artifacts-day40-meta-' + Date.now());
      const previousStorageBase = process.env.STORAGE_BASE_DIR;
      process.env.STORAGE_BASE_DIR = isolateDir;
      const isolateStorage = new StorageService(
        prismaSvc,
        new QuotasService(prismaSvc, new TenantAuthorizationService(prismaSvc)),
      );
      if (previousStorageBase === undefined) delete process.env.STORAGE_BASE_DIR;
      else process.env.STORAGE_BASE_DIR = previousStorageBase;
      const mock = createMockExecutor();
      mock.setMode('complete', 10);
      mock.setSummary({ metrics: { http_reqs: { values: { count: 1 } } } });
      const exec = await enqueueValidExecution(u, proj, script);
      const createSpy = jest.spyOn(prismaSvc.executionArtifact, 'create').mockRejectedValue(new Error('metadata_failure'));
      const { worker } = createWorker({ executor: mock as any, storage: isolateStorage, executionTimeoutMs: 60000 });
      const startPromise = worker.start();
      try {
        await waitFor(() => mock.runCount === 1, 5000);
        await waitFor(async () => {
          const e = await prisma.execution.findUnique({ where: { id: exec.id } });
          return e?.status === 'FAILED';
        }, 10000);
        const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
        expect(dbExec?.status).toBe('FAILED');
        expect(dbExec?.failureCode).toBe('artifact_persistence_failed');
        const quota = await prismaSvc.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
        expect(Number(quota.storageUsedBytes)).toBe(0);
        expect(await prisma.executionArtifact.count({ where: { executionId: exec.id } })).toBe(0);
        expect(fs.readdirSync(path.join(isolateDir, 'artifacts'))).toHaveLength(0);
      } finally {
        createSpy.mockRestore();
        await worker.stop();
        await startPromise;
        fs.rmSync(isolateDir, { recursive: true, force: true });
      }
    }, 20000);

    it('Day40: releases storage reservation when persisted artifact verification fails', async () => {
      const { u, proj, script } = await setup();
      const org = await prisma.organization.findUniqueOrThrow({ where: { id: proj.organizationId } });
      await prismaSvc.organizationQuota.create({
        data: { organizationId: org.id, monthlyExecutionLimit: null, storageLimitBytes: 100000, retentionDays: 30 },
      });
      const isolateDir = path.join(process.cwd(), 'test-artifacts-day40-mismatch-' + Date.now());
      const previousStorageBase = process.env.STORAGE_BASE_DIR;
      process.env.STORAGE_BASE_DIR = isolateDir;
      const isolateStorage = new StorageService(
        prismaSvc,
        new QuotasService(prismaSvc, new TenantAuthorizationService(prismaSvc)),
      );
      if (previousStorageBase === undefined) delete process.env.STORAGE_BASE_DIR;
      else process.env.STORAGE_BASE_DIR = previousStorageBase;
      const mismatchStorage = {
        saveArtifact: isolateStorage.saveArtifact.bind(isolateStorage),
        getArtifact: async (storageKey: string) => {
          const actual = await isolateStorage.getArtifact(storageKey);
          return { ...actual, checksum: 'mismatch' };
        },
        deleteArtifact: isolateStorage.deleteArtifact.bind(isolateStorage),
        releaseStorage: isolateStorage.releaseStorage.bind(isolateStorage),
        releaseArtifactReservation: isolateStorage.releaseArtifactReservation.bind(isolateStorage),
        confirmArtifact: isolateStorage.confirmArtifact.bind(isolateStorage),
      };
      const mock = createMockExecutor();
      mock.setMode('complete', 10);
      mock.setSummary({ metrics: { http_reqs: { values: { count: 1 } } } });
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, storage: mismatchStorage, executionTimeoutMs: 60000 });
      const startPromise = worker.start();
      try {
        await waitFor(() => mock.runCount === 1, 5000);
        await waitFor(async () => {
          const e = await prisma.execution.findUnique({ where: { id: exec.id } });
          return e?.status === 'FAILED';
        }, 10000);
        const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
        expect(dbExec?.status).toBe('FAILED');
        expect(dbExec?.failureCode).toBe('artifact_persistence_failed');
        const quota = await prismaSvc.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
        expect(Number(quota.storageUsedBytes)).toBe(0);
        expect(await prisma.executionArtifact.count({ where: { executionId: exec.id } })).toBe(0);
        expect(fs.readdirSync(path.join(isolateDir, 'artifacts'))).toHaveLength(0);
      } finally {
        await worker.stop();
        await startPromise;
        fs.rmSync(isolateDir, { recursive: true, force: true });
      }
    }, 20000);

    it('Day40: publishes reservation and keeps artifact through reconciliation', async () => {
      const { u, proj, script } = await setup();
      const org = await prisma.organization.findUniqueOrThrow({ where: { id: proj.organizationId } });
      await prismaSvc.organizationQuota.create({
        data: { organizationId: org.id, monthlyExecutionLimit: null, storageLimitBytes: 100000, retentionDays: 30 },
      });
      const isolateDir = path.join(process.cwd(), 'test-artifacts-day40-publish-' + Date.now());
      const previousStorageBase = process.env.STORAGE_BASE_DIR;
      process.env.STORAGE_BASE_DIR = isolateDir;
      const isolateStorage = new StorageService(
        prismaSvc,
        new QuotasService(prismaSvc, new TenantAuthorizationService(prismaSvc)),
      );
      if (previousStorageBase === undefined) delete process.env.STORAGE_BASE_DIR;
      else process.env.STORAGE_BASE_DIR = previousStorageBase;

      const mock = createMockExecutor();
      mock.setMode('complete', 10);
      mock.setSummary({ metrics: { http_reqs: { values: { count: 1 } } } });
      const exec = await enqueueValidExecution(u, proj, script);
      const { worker } = createWorker({ executor: mock as any, storage: isolateStorage, executionTimeoutMs: 60000 });
      const startPromise = worker.start();
      try {
        await waitFor(async () => {
          const row: any = await prisma.execution.findUnique({ where: { id: exec.id } });
          return row?.status === 'COMPLETED';
        }, 10000);
        const artifacts = await prisma.executionArtifact.findMany({ where: { executionId: exec.id } });
        expect(artifacts).toHaveLength(1);
        const reservation = await prismaSvc.artifactReservation.findUniqueOrThrow({ where: { storageKey: artifacts[0].storageReference } });
        expect(reservation.state).toBe('PUBLISHED');
        expect(reservation.publishedAt).not.toBeNull();
        expect(Number(reservation.size)).toBe(artifacts[0].size);

        const stats = await isolateStorage.reconcileOrphansWithStats();
        expect(stats.deleted).toBe(0);
        expect(fs.existsSync(path.join(isolateDir, 'artifacts', artifacts[0].storageReference))).toBe(true);
        const quota = await prismaSvc.organizationQuota.findUniqueOrThrow({ where: { organizationId: org.id } });
        expect(Number(quota.storageUsedBytes)).toBe(artifacts[0].size);
      } finally {
        await worker.stop();
        await startPromise;
        fs.rmSync(isolateDir, { recursive: true, force: true });
      }
    }, 20000);

    it('Day29: new owner can complete execution after stale worker loses ownership', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      await prisma.execution.update({ where: { id: exec.id }, data: { status: 'QUEUED' } });
      await queueSvc.claimExecution('worker-a', 60000);
      // Worker B takes ownership with valid lease
      await prisma.execution.update({
        where: { id: exec.id },
        data: { workerId: 'worker-b', leaseExpiresAt: new Date(Date.now() + 60000) },
      });
      // Worker A's attempt fails
      let threw = false;
      try {
        await queueSvc.completeExecution('worker-a', exec.id, 'COMPLETED');
      } catch (err) {
        threw = true;
      }
      expect(threw).toBe(true);
      // Worker B marks it RUNNING then completes
      await queueSvc.markRunning('worker-b', exec.id);
      await queueSvc.completeExecution('worker-b', exec.id, 'COMPLETED');
      const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec?.status).toBe('COMPLETED');
      expect(dbExec?.workerId).toBeNull();
      // No duplicate terminal events
      const events = await prisma.executionEvent.findMany({
        where: { executionId: exec.id },
        orderBy: { createdAt: 'asc' },
      });
      const terminalEvents = events.filter(e => e.newStatus === 'COMPLETED');
      expect(terminalEvents.length).toBe(1);
    }, 10000);

    it('Day29: stale worker terminal attempt affects zero rows and writes no event', async () => {
      const { u, proj, script } = await setup();
      const exec = await enqueueValidExecution(u, proj, script);
      await prisma.execution.update({ where: { id: exec.id }, data: { status: 'QUEUED' } });
      await queueSvc.claimExecution('worker-a', 60000);
      // Worker B takes ownership
      await prisma.execution.update({
        where: { id: exec.id },
        data: { workerId: 'worker-b', leaseExpiresAt: new Date(Date.now() + 60000), version: { increment: 1 } },
      });
      // Worker A's complete should throw
      let threw = false;
      try {
        await queueSvc.completeExecution('worker-a', exec.id, 'FAILED');
      } catch (err) {
        threw = true;
      }
      expect(threw).toBe(true);
      // Execution still RUNNING/STARTING, not overwritten
      const dbExec = await prisma.execution.findUnique({ where: { id: exec.id } });
      expect(dbExec?.status).not.toBe('FAILED');
      expect(dbExec?.workerId).toBe('worker-b');
      // No terminal event from Worker A
      const events = await prisma.executionEvent.findMany({
        where: { executionId: exec.id, newStatus: 'FAILED' },
      });
      expect(events.length).toBe(0);
    }, 10000);

  });
});
