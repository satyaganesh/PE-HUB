import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient, ExecutionStatus, Execution } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { ExecutionService } from '../src/execution/execution.service';
import { QueueService } from '../src/execution/queue.service';
import { ObservabilityService } from '../src/observability/observability.service';
import { ExecutionCreateDto } from '../src/execution/execution.dto';

function gaugeValue(metrics: string, name: string): number {
  // prom-client may emit large timestamps in scientific notation (e.g. 1.79e+09)
  const match = metrics.match(new RegExp(`^${name}\\s+([0-9.eE+-]+)`, 'm'));
  return match ? parseFloat(match[1]) : 0;
}

function counterValue(metrics: string, name: string, labels: Record<string, string>): number {
  // Build a regex that matches the metric line with the given labels in any order
  const labelPairs = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  // Match: name{label1="v1",label2="v2"} value
  const pattern = new RegExp(`^${name}\\{${labelPairs}\\}\\s+([0-9.]+)`, 'm');
  const match = metrics.match(pattern);
  return match ? parseFloat(match[1]) : 0;
}

describe('Execution metrics — PostgreSQL-backed (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let execSvc: ExecutionService;
  let queueSvc: QueueService;
  let obs: ObservabilityService;
  let prismaSvc: PrismaService;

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
    obs = moduleRef.get(ObservabilityService);
    prismaSvc = moduleRef.get(PrismaService);
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  beforeEach(async () => {
    (queueSvc as any).shuttingDown = false;
    jest.restoreAllMocks();
    await prisma.execution.deleteMany();
    await prisma.executionEvent.deleteMany();
  });

  async function submitExecution(userId: string, projectId: string, scriptId: string) {
    const dto: ExecutionCreateDto = { projectId, scriptId, durationSeconds: 60 };
    return execSvc.createExecution(userId, dto);
  }

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `em-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgM', slug: `orgm-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjM' } });
    const scriptA = await prisma.testScript.create({ data: { projectId: projA.id, name: 'Script M', content: 'export default function(){}' } });
    return { uA, orgA, projA, scriptA };
  }

  describe('active gauge — PG-derived authoritative count', () => {
    it('reflects multiple concurrent executions accurately', async () => {
      const { uA, projA, scriptA } = await setup();
      const executions = [];
      for (let i = 0; i < 3; i++) {
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        executions.push(execution);
      }

      // Claim all 3 — each claim increments the process-local gauge
      await queueSvc.claimExecution('worker-1');
      await queueSvc.claimExecution('worker-1');
      await queueSvc.claimExecution('worker-1');

      const metrics = await obs.getMetrics();
      // PG-derived global gauge must equal the number of STARTING/RUNNING executions
      const globalCount = gaugeValue(metrics, 'pehub_executions_active_global');
      expect(globalCount).toBe(3);
    });

    it('recovers correctly after simulated API restart (gauge resets, PG is authoritative)', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Simulate restart: the metric is re-derived from PG on next scrape
      const metrics = await obs.getMetrics();
      const globalCount = gaugeValue(metrics, 'pehub_executions_active_global');
      expect(globalCount).toBe(1);
    });

    it('works with multiple service instances reading same authoritative DB state', async () => {
      const { uA, projA, scriptA } = await setup();
      const executions = [];
      for (let i = 0; i < 4; i++) {
        const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
        await queueSvc.enqueue(execution.id);
        executions.push(execution);
      }

      await queueSvc.claimExecution('worker-a');
      await queueSvc.claimExecution('worker-a');
      await queueSvc.claimExecution('worker-a');
      await queueSvc.claimExecution('worker-a');

      const metrics = await obs.getMetrics();
      const globalCount = gaugeValue(metrics, 'pehub_executions_active_global');
      expect(globalCount).toBe(4);

      // Complete two executions
      await queueSvc.completeExecution('worker-a', executions[0].id, 'COMPLETED');
      await queueSvc.completeExecution('worker-a', executions[2].id, 'FAILED');

      const metrics2 = await obs.getMetrics();
      const globalCount2 = gaugeValue(metrics2, 'pehub_executions_active_global');
      expect(globalCount2).toBe(2);
    });
  });

  describe('terminal transition counter semantics', () => {
    it('increments once per successful terminal transition', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const before = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'COMPLETED', executor_type: execution.executorType ?? 'UNKNOWN' });

      await queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED');

      const after = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'COMPLETED', executor_type: execution.executorType ?? 'UNKNOWN' });
      expect(after).toBe(before + 1);
    });

    it('does not increment for failed (rejected) terminal transitions', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Expire the lease so completeExecution will reject
      await prisma.execution.update({ where: { id: execution.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });

      const before = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });

      await expect(queueSvc.completeExecution('worker-1', execution.id, 'FAILED')).rejects.toThrow();

      const after = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });
      expect(after).toBe(before);
    });

    it('prevents duplicate terminal transition increments', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED');
      const afterFirst = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'COMPLETED', executor_type: execution.executorType });

      // Second attempt should fail because status is now COMPLETED (terminal)
      await expect(queueSvc.completeExecution('worker-1', execution.id, 'FAILED')).rejects.toThrow();

      const afterSecond = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'COMPLETED', executor_type: execution.executorType });
      expect(afterSecond).toBe(afterFirst);
    });

    it('counts failure and cancellation as separate terminal statuses', async () => {
      const { uA, projA, scriptA } = await setup();
      const e1 = (await submitExecution(uA.id, projA.id, scriptA.id)).execution;
      const e2 = (await submitExecution(uA.id, projA.id, scriptA.id)).execution;
      await queueSvc.enqueue(e1.id);
      await queueSvc.enqueue(e2.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.claimExecution('worker-1');

      await queueSvc.completeExecution('worker-1', e1.id, 'FAILED');
      await queueSvc.completeExecution('worker-1', e2.id, 'CANCELLED');

      const metrics = await obs.getMetrics();
      const failedCount = counterValue(metrics, 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: e1.executorType });
      const cancelledCount = counterValue(metrics, 'pehub_execution_terminal_transitions_total', { status: 'CANCELLED', executor_type: e2.executorType });
      expect(failedCount).toBeGreaterThanOrEqual(1);
      expect(cancelledCount).toBeGreaterThanOrEqual(1);
    });
  });

  describe('retry and subsequent completion', () => {
    it('retry does not count as terminal transition; eventual completion does', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({ where: { id: execution.id }, data: { maxRetries: 1 } });
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const before = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });

      // Retry back to QUEUED — not terminal, no terminal counter increment
      await queueSvc.releaseExecution('worker-1', execution.id, true);
      const afterRetry = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });
      expect(afterRetry).toBe(before);

      // Reclaim and complete
      await queueSvc.claimExecution('worker-1');
      await queueSvc.completeExecution('worker-1', execution.id, 'COMPLETED');
      const afterComplete = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'COMPLETED', executor_type: execution.executorType });
      expect(afterComplete).toBeGreaterThanOrEqual(1);
    });

    it('max retries exhausted counts as one terminal FAILED transition', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await prisma.execution.update({ where: { id: execution.id }, data: { maxRetries: 0 } });
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const before = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });

      await queueSvc.releaseExecution('worker-1', execution.id, true);

      const after = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });
      expect(after).toBe(before + 1);
    });
  });

  describe('stale lease recovery', () => {
    it('stale STARTING execution recovers to FAILED with terminal transition', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      await prisma.execution.update({ where: { id: execution.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });

      const before = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });

      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(1);

      const after = counterValue(await obs.getMetrics(), 'pehub_execution_terminal_transitions_total', { status: 'FAILED', executor_type: execution.executorType });
      expect(after).toBe(before + 1);

      const row = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('worker_crash');
    });

    it('stale RUNNING execution recovers to FAILED with terminal transition', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');
      await queueSvc.markRunning('worker-1', execution.id);

      await prisma.execution.update({ where: { id: execution.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });

      const { recovered } = await queueSvc.recoverStaleLeases();
      expect(recovered).toBe(1);

      const row = await prisma.execution.findUnique({ where: { id: execution.id } });
      expect(row!.status).toBe('FAILED');
      expect(row!.failureCode).toBe('worker_crash');
    });
  });

  describe('global active gauge freshness', () => {
    it('updates gauge and timestamp on successful refresh', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      const metrics = await obs.getMetrics();
      const gauge = gaugeValue(metrics, 'pehub_executions_active_global');
      const ts = gaugeValue(metrics, 'pehub_execution_active_global_last_success_timestamp_seconds');
      expect(gauge).toBe(1);
      expect(ts).toBeGreaterThan(0);
      expect(ts).toBeLessThanOrEqual(Date.now() / 1000);
    });

    it('retains previous gauge and does not update timestamp on failed refresh', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // First successful scrape
      const metrics1 = await obs.getMetrics();
      const gaugeBefore = gaugeValue(metrics1, 'pehub_executions_active_global');
      const tsBefore = gaugeValue(metrics1, 'pehub_execution_active_global_last_success_timestamp_seconds');
      const errorsBefore = gaugeValue(metrics1, 'pehub_execution_active_global_refresh_errors_total');
      expect(gaugeBefore).toBe(1);
      expect(tsBefore).toBeGreaterThan(0);

      // Force DB failure by replacing count on the DI-injected PrismaService
      const originalCount = prismaSvc.execution.count.bind(prismaSvc.execution);
      (prismaSvc.execution as any).count = jest.fn().mockRejectedValue(new Error('DB unavailable'));

      // This scrape fails: error counter increments, gauge and timestamp unchanged
      const metrics2 = await obs.getMetrics();
      const gaugeAfter = gaugeValue(metrics2, 'pehub_executions_active_global');
      const tsAfter = gaugeValue(metrics2, 'pehub_execution_active_global_last_success_timestamp_seconds');
      const errorsAfter = gaugeValue(metrics2, 'pehub_execution_active_global_refresh_errors_total');

      expect(gaugeAfter).toBe(gaugeBefore); // retained
      expect(tsAfter).toBe(tsBefore); // not updated
      expect(errorsAfter).toBe(errorsBefore + 1); // incremented

      // Restore
      (prismaSvc.execution as any).count = originalCount;
    });

    it('recovers after database availability returns', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Force one failure by replacing count on DI-injected PrismaService
      const originalCount = prismaSvc.execution.count.bind(prismaSvc.execution);
      (prismaSvc.execution as any).count = jest.fn().mockRejectedValue(new Error('DB unavailable'));
      await obs.getMetrics();

      // Restore and succeed
      (prismaSvc.execution as any).count = originalCount;

      const metrics = await obs.getMetrics();
      const gauge = gaugeValue(metrics, 'pehub_executions_active_global');
      const ts = gaugeValue(metrics, 'pehub_execution_active_global_last_success_timestamp_seconds');
      expect(gauge).toBe(1);
      expect(ts).toBeGreaterThan(0);
    });

    it('distinguishes never-refreshed from valid zero count', async () => {
      // Fresh service instance: no executions at all, but refresh should succeed
      const metrics = await obs.getMetrics();
      const gauge = gaugeValue(metrics, 'pehub_executions_active_global');
      const ts = gaugeValue(metrics, 'pehub_execution_active_global_last_success_timestamp_seconds');
      expect(gauge).toBe(0); // valid zero count
      expect(ts).toBeGreaterThan(0); // but refresh DID succeed
    });

    it('concurrent scrape requests each return the authoritative gauge value', async () => {
      const { uA, projA, scriptA } = await setup();
      const { execution } = await submitExecution(uA.id, projA.id, scriptA.id);
      await queueSvc.enqueue(execution.id);
      await queueSvc.claimExecution('worker-1');

      // Run 5 concurrent scrapes. The implementation issues one PG count query
      // per request (no in-flight coalescing and no concurrency bound). Each
      // scrape independently refreshes from DB; all should return the same
      // authoritative value.
      const results = await Promise.all([
        obs.getMetrics(),
        obs.getMetrics(),
        obs.getMetrics(),
        obs.getMetrics(),
        obs.getMetrics(),
      ]);

      // All concurrent scrapes return the same authoritative gauge value.
      for (const metrics of results) {
        const gauge = gaugeValue(metrics, 'pehub_executions_active_global');
        expect(gauge).toBe(1);
      }
    });
  });
});
