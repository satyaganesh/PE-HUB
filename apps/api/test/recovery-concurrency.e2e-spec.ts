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
  const match = metrics.match(new RegExp(`^${name}\\s+([0-9.eE+-]+)`, 'm'));
  return match ? parseFloat(match[1]) : 0;
}

function counterValue(metrics: string, name: string, labels: Record<string, string>): number {
  const labelPairs = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',');
  const pattern = new RegExp(`^${name}\\{${labelPairs}\\}\\s+([0-9.]+)`, 'm');
  const match = metrics.match(pattern);
  return match ? parseFloat(match[1]) : 0;
}

describe('Concurrent stale-lease recovery (PostgreSQL)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let execSvc: ExecutionService;
  let prismaSvc: PrismaService;
  let obs: ObservabilityService;
  let queueSvcA: QueueService;
  let queueSvcB: QueueService;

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
    prismaSvc = moduleRef.get(PrismaService);
    obs = moduleRef.get(ObservabilityService);

    // Two independent QueueService instances sharing the same PrismaService and
    // ObservabilityService. Sharing obs lets us assert a single process-local
    // metric increment across both callers (proving "one transition per recovery").
    queueSvcA = new QueueService(prismaSvc, obs);
    queueSvcB = new QueueService(prismaSvc, obs);
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  beforeEach(async () => {
    await prisma.executionEvent.deleteMany();
    await prisma.execution.deleteMany();
  });

  async function setup() {
    const u = await prisma.user.create({ data: { email: `cr-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'OrgCR', slug: `orgcr-${uid()}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: 'ProjCR' } });
    const script = await prisma.testScript.create({ data: { projectId: proj.id, name: 'Script CR', content: 'export default function(){}' } });
    return { u, proj, script };
  }

  async function submitAndClaim(userId: string, projectId: string, scriptId: string) {
    const dto: ExecutionCreateDto = { projectId, scriptId, durationSeconds: 60 };
    const { execution } = await execSvc.createExecution(userId, dto);
    await (queueSvcA as any).enqueue(execution.id);
    const claimed = await queueSvcA.claimExecution('worker-cr');
    if (!claimed) throw new Error('claim failed');
    return claimed;
  }

  it('concurrent recovery of an expired STARTING lease yields exactly one FAILED/worker_crash transition', async () => {
    const { u, proj, script } = await setup();
    const claimed = await submitAndClaim(u.id, proj.id, script.id);

    // Backdate lease using DB time semantics: set leaseExpiresAt in the past.
    await prisma.execution.update({
      where: { id: claimed.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    const beforeEvents = await prisma.executionEvent.count({ where: { executionId: claimed.id } });
    const beforeVersion = (await prisma.execution.findUnique({ where: { id: claimed.id } }))!.version;
    const beforeAttempt = (await prisma.execution.findUnique({ where: { id: claimed.id } }))!.attemptNumber;
    const beforeMetrics = await obs.getMetrics();
    const beforeCounter = counterValue(beforeMetrics, 'pehub_execution_terminal_transitions_total', {
      status: 'FAILED',
      executor_type: claimed.executorType ?? 'UNKNOWN',
    });

    // Genuinely concurrent recovery through two independent callers.
    const results = await Promise.all([
      queueSvcA.recoverStaleLeases(),
      queueSvcB.recoverStaleLeases(),
    ]);

    // Exactly one caller reports recovered=1; the other reports recovered=0
    // (P2025 conflict skipped) OR also 0 if it found no stale row.
    const totalRecovered = results.reduce((s, r) => s + r.recovered, 0);
    const totalSkipped = results.reduce((s, r) => s + r.skipped, 0);
    // At least one recovery must have succeeded; conflicts are skipped (not failed).
    expect(totalRecovered).toBe(1);
    // No propagation of P2024/P2034 (failed must be 0).
    expect(results.reduce((s, r) => s + r.failed, 0)).toBe(0);

    const after = await prisma.execution.findUnique({ where: { id: claimed.id } });
    expect(after!.status).toBe('FAILED');
    expect(after!.failureCode).toBe('worker_crash');
    // Version and attempt incremented exactly once.
    expect(after!.version).toBe(beforeVersion + 1);
    expect(after!.attemptNumber).toBe(beforeAttempt + 1);
    expect(after!.workerId).toBeNull();
    expect(after!.leaseExpiresAt).toBeNull();

    // Exactly one new terminal transition event (STARTING -> FAILED).
    const afterEvents = await prisma.executionEvent.count({ where: { executionId: claimed.id } });
    const newEvents = afterEvents - beforeEvents;
    expect(newEvents).toBe(1);
    const terminalEvent = await prisma.executionEvent.findFirst({
      where: { executionId: claimed.id, newStatus: 'FAILED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(terminalEvent).toBeTruthy();
    expect(terminalEvent!.previousStatus).toBe('STARTING');
    expect(terminalEvent!.actorType).toBe('SYSTEM');

    // No duplicate/contradictory events: only one FAILED event for this execution.
    const failedEvents = await prisma.executionEvent.count({
      where: { executionId: claimed.id, newStatus: 'FAILED' },
    });
    expect(failedEvents).toBe(1);

    // Process-local metric: exactly one increment (the winning caller).
    const afterMetrics = await obs.getMetrics();
    const afterCounter = counterValue(afterMetrics, 'pehub_execution_terminal_transitions_total', {
      status: 'FAILED',
      executor_type: claimed.executorType ?? 'UNKNOWN',
    });
    expect(afterCounter).toBe(beforeCounter + 1);
  });

  it('concurrent recovery of an expired RUNNING lease yields exactly one FAILED/worker_crash transition', async () => {
    const { u, proj, script } = await setup();
    const claimed = await submitAndClaim(u.id, proj.id, script.id);
    await queueSvcA.markRunning('worker-cr', claimed.id);

    await prisma.execution.update({
      where: { id: claimed.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    const beforeEvents = await prisma.executionEvent.count({ where: { executionId: claimed.id } });
    const beforeVersion = (await prisma.execution.findUnique({ where: { id: claimed.id } }))!.version;

    const results = await Promise.all([
      queueSvcA.recoverStaleLeases(),
      queueSvcB.recoverStaleLeases(),
    ]);

    expect(results.reduce((s, r) => s + r.recovered, 0)).toBe(1);
    expect(results.reduce((s, r) => s + r.failed, 0)).toBe(0);

    const after = await prisma.execution.findUnique({ where: { id: claimed.id } });
    expect(after!.status).toBe('FAILED');
    expect(after!.failureCode).toBe('worker_crash');
    expect(after!.version).toBe(beforeVersion + 1);

    const newEvents = (await prisma.executionEvent.count({ where: { executionId: claimed.id } })) - beforeEvents;
    expect(newEvents).toBe(1);
  });

  it('renewed (non-expired) lease is not recovered by concurrent calls', async () => {
    const { u, proj, script } = await setup();
    const claimed = await submitAndClaim(u.id, proj.id, script.id);
    // Lease is still valid (not backdated). Recovery should skip it.
    const beforeStatus = (await prisma.execution.findUnique({ where: { id: claimed.id } }))!.status;

    const results = await Promise.all([
      queueSvcA.recoverStaleLeases(),
      queueSvcB.recoverStaleLeases(),
    ]);

    expect(results.reduce((s, r) => s + r.recovered, 0)).toBe(0);
    const after = await prisma.execution.findUnique({ where: { id: claimed.id } });
    expect(after!.status).toBe(beforeStatus);
    expect(after!.status).toBe('STARTING');
  });
});
