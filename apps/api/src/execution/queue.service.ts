import { Injectable, ConflictException, NotFoundException, ForbiddenException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Execution, ExecutionStatus } from '@prisma/client';
import { ObservabilityService } from '../observability/observability.service';

export const DEFAULT_LEASE_DURATION_MS = 300_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
export const STALE_THRESHOLD_MS = 30_000;

// Bounded retry policy for P2034 (serialization/deadlock transaction conflict)
// during stale-lease recovery. Small and bounded: a persistent conflict still
// propagates as a failure rather than being silently swallowed or reported as
// successful recovery.
const P2034_MAX_RETRIES = 2;
const P2034_RETRY_BASE_DELAY_MS = 5;

const VALID_TRANSITIONS: Record<ExecutionStatus, ExecutionStatus[]> = {
  CREATED: ['VALIDATING', 'QUEUED'],
  VALIDATING: ['QUEUED', 'FAILED'],
  QUEUED: ['STARTING', 'CANCELLED'],
  STARTING: ['RUNNING', 'FAILED'],
  RUNNING: ['COMPLETED', 'FAILED', 'STOPPING', 'TIMED_OUT'],
  STOPPING: ['CANCELLED', 'COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['QUEUED'],
  CANCELLED: [],
  TIMED_OUT: [],
};

const TERMINAL_STATES: ExecutionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];

// States from which a worker may explicitly release back to QUEUED for retry.
// RUNNING is intentionally excluded: a RUNNING execution with an unknown outcome
// must never be automatically requeued.
const RETRY_SAFE_STATES: ExecutionStatus[] = ['STARTING'];

type TransitionOutcome = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';

interface StaleRecoveryResult {
  recovered: number;
  skipped: number;
  failed: number;
}

@Injectable()
export class QueueService {
  private shuttingDown = false;

  constructor(private prisma: PrismaService, @Optional() private readonly observability?: ObservabilityService) {}

  private emitExecutionMetric(
    fn: (obs: ObservabilityService) => void,
  ): void {
    if (this.observability) {
      try {
        fn(this.observability);
      } catch {
        // Metrics emission must never fail an execution transition.
      }
    }
  }

  async enqueue(executionId: string): Promise<Execution> {
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Execution not found');
    return this.transitionState(null, execution, 'CREATED', 'QUEUED');
  }

  async claimExecution(workerId: string, leaseDurationMs = DEFAULT_LEASE_DURATION_MS): Promise<Execution | null> {
    if (this.shuttingDown) return null;

    const result = await this.prisma.$queryRawUnsafe<Execution[]>(`
      UPDATE "Execution" e
      SET "status" = 'STARTING',
          "workerId" = $1,
          "claimedAt" = now(),
          "leaseExpiresAt" = now() + ($2 * interval '1 millisecond'),
          "lastHeartbeatAt" = now(),
          "version" = e."version" + 1,
          "updatedAt" = now()
      FROM (
        SELECT "id" FROM "Execution"
        WHERE "status" = 'QUEUED'
        ORDER BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      ) AS locked
      WHERE e."id" = locked."id"
      RETURNING e.*
    `, workerId, leaseDurationMs);

    const claimed = result[0] ?? null;
    return claimed;
  }

  async heartbeat(
    workerId: string,
    executionId: string,
    leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
    expectedVersion?: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Acquire row lock to serialize with releaseExecution and prevent
      // concurrent heartbeat/release from both succeeding.
      const rows = await tx.$queryRaw<
        Array<{ version: number; status: string; workerId: string | null; leaseExpiresAt: Date | null }>
      >`
        SELECT "version", "status", "workerId", "leaseExpiresAt"
        FROM "Execution"
        WHERE "id" = ${executionId}
        FOR UPDATE
      `;

      const execution = rows[0];
      if (!execution) {
        throw new NotFoundException('Execution not found');
      }

      if (execution.workerId !== workerId) {
        throw new ForbiddenException('Heartbeat rejected: worker mismatch');
      }
      if (!['STARTING', 'RUNNING'].includes(execution.status)) {
        throw new ForbiddenException('Heartbeat rejected: invalid status');
      }
      if (!execution.leaseExpiresAt || new Date(execution.leaseExpiresAt) <= new Date()) {
        throw new ForbiddenException('Heartbeat rejected: lease expired');
      }
      if (expectedVersion !== undefined && execution.version !== expectedVersion) {
        throw new ForbiddenException('Heartbeat rejected: version conflict');
      }

      const affected = await tx.$executeRaw`
        UPDATE "Execution"
        SET "lastHeartbeatAt" = clock_timestamp(),
            "leaseExpiresAt" = clock_timestamp() + (${leaseDurationMs} * interval '1 millisecond'),
            "version" = "version" + 1,
            "updatedAt" = clock_timestamp()
        WHERE "id" = ${executionId}
          AND "workerId" = ${workerId}
          AND "status" IN ('STARTING', 'RUNNING')
          AND "leaseExpiresAt" > clock_timestamp()
      `;

      if (affected === 0) {
        throw new ForbiddenException('Heartbeat rejected: conditional update failed');
      }
    });
  }

  async markRunning(workerId: string, executionId: string): Promise<void> {
    // Pre-read for early not-found feedback only. All authorization predicates
    // are enforced atomically by the conditional UPDATE below.
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Execution not found');

    // Atomic conditional UPDATE enforces: execution ID, worker ownership,
    // expected current status (STARTING), and expected version. No lease check
    // is needed here — the lease was established at claim time.
    const affected = await this.prisma.$executeRaw`
      UPDATE "Execution"
      SET "status" = 'RUNNING',
          "version" = "version" + 1,
          "updatedAt" = clock_timestamp(),
          "startedAt" = clock_timestamp()
      WHERE "id" = ${executionId}
        AND "workerId" = ${workerId}
        AND "status" = 'STARTING'
        AND "version" = ${execution.version}
    `;

    if (affected === 0) {
      throw new ForbiddenException(
        `Cannot mark execution ${executionId} RUNNING: not owned, wrong status, ` +
          'or version conflict',
      );
    }

    await this.prisma.executionEvent.create({
      data: {
        executionId,
        eventType: 'status_change',
        previousStatus: execution.status,
        newStatus: 'RUNNING',
        actorType: 'WORKER',
        actorId: workerId,
        details: `Transition STARTING → RUNNING`,
      },
    });
  }

  async completeExecution(
    workerId: string | null,
    executionId: string,
    outcome: TransitionOutcome,
    failureCode?: string,
    failureMessage?: string,
  ): Promise<void> {
    // Pre-read for early not-found feedback only. All authorization and
    // lease-validity predicates are enforced atomically by the conditional
    // UPDATE below using the database clock.
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Execution not found');

    // Atomic conditional UPDATE enforces every predicate at the database level:
    // execution ID, worker ownership, expected current status, unexpired lease
    // (database clock), and expected version (optimistic concurrency).
    const affected = await this.prisma.$executeRaw`
      UPDATE "Execution"
      SET "status" = ${outcome},
          "version" = "version" + 1,
          "updatedAt" = clock_timestamp(),
          "completedAt" = clock_timestamp(),
          "workerId" = NULL,
          "claimedAt" = NULL,
          "leaseExpiresAt" = NULL,
          "lastHeartbeatAt" = NULL,
          "failureCode" = ${failureCode ?? null},
          "failureMessage" = ${failureMessage ?? null}
      WHERE "id" = ${executionId}
        AND "workerId" = ${workerId}
        AND "status" = ${execution.status}
        AND "version" = ${execution.version}
        AND "leaseExpiresAt" > clock_timestamp()
    `;

    if (affected === 0) {
      // Could not atomically satisfy all predicates: worker mismatch, wrong
      // status, expired lease, or version conflict. Do not create a terminal
      // event — no misleading event record for a transition that did not occur.
      throw new ForbiddenException(
        `Cannot transition execution ${executionId}: not owned, wrong status, ` +
          'expired lease, or version conflict',
      );
    }

    this.emitExecutionMetric((obs) => obs.recordTerminalTransition(outcome, execution.executorType));

    // Create terminal event only after the conditional update succeeded.
    await this.prisma.executionEvent.create({
      data: {
        executionId,
        eventType: 'status_change',
        previousStatus: execution.status,
        newStatus: outcome,
        actorType: workerId ? 'WORKER' : 'SYSTEM',
        actorId: workerId ?? null,
        details: `Transition ${execution.status} → ${outcome}`,
      },
    });
  }

  async releaseExecution(workerId: string, executionId: string, retry = false): Promise<void> {
    // Read only for early-not-found and early worker-ownership feedback.
    // All authoritative authorization and lease validation happens inside the
    // conditional database mutation below, which uses the database clock
    // (clock_timestamp()) so there is no app-now time-of-check/time-of-use gap.
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Execution not found');

    if (retry) {
      // Retry is only permitted from the pre-execution STARTING state, with a
      // valid lease and matching worker ID. RUNNING is explicitly excluded:
      // a RUNNING execution with an unknown outcome must never be requeued.
      // Every predicate is enforced inside the single conditional UPDATE so
      // there is no time-of-check/time-of-use gap between read and write.
      if (execution.attemptNumber < execution.maxRetries) {
        await this.prisma.$transaction(async (tx) => {
          // Acquire row lock to serialize with heartbeat
          await tx.$queryRaw`
            SELECT "id" FROM "Execution" WHERE "id" = ${executionId} FOR UPDATE
          `;

          // Re-read after lock to get current state
          const current = await tx.execution.findUnique({ where: { id: executionId } });
          if (!current) throw new NotFoundException('Execution not found');

          // Re-validate all predicates with current state
          if (current.workerId !== workerId) {
            throw new ForbiddenException('Cannot retry: worker mismatch');
          }
          if (current.status !== 'STARTING') {
            throw new ForbiddenException('Cannot retry: not in STARTING state');
          }
          if (!current.leaseExpiresAt || new Date(current.leaseExpiresAt) <= new Date()) {
            throw new ForbiddenException('Cannot retry: lease expired');
          }
          if (current.version !== execution.version) {
            throw new ForbiddenException('Cannot retry: version conflict');
          }

          const affected = await tx.$executeRaw`
            UPDATE "Execution"
            SET "status" = 'QUEUED',
                "workerId" = NULL,
                "claimedAt" = NULL,
                "leaseExpiresAt" = NULL,
                "lastHeartbeatAt" = NULL,
                "attemptNumber" = "attemptNumber" + 1,
                "version" = "version" + 1,
                "updatedAt" = clock_timestamp()
            WHERE "id" = ${executionId}
              AND "workerId" = ${workerId}
              AND "status" = 'STARTING'
              AND "version" = ${current.version}
              AND "leaseExpiresAt" > clock_timestamp()
          `;

          if (affected === 0) {
            throw new ForbiddenException(
              'Cannot retry: execution not in STARTING state, worker mismatch, ' +
                'lease expired, or version conflict',
            );
          }

          await tx.executionEvent.create({
            data: {
              executionId,
              eventType: 'status_change',
              previousStatus: 'STARTING',
              newStatus: 'QUEUED',
              actorType: 'WORKER',
              actorId: workerId,
              details: `Retry attempt ${execution.attemptNumber + 1}`,
            },
          });
        });
      } else {
        // Max retries exhausted: terminate as FAILED without requeuing.
        // Identical conditional guards (id, workerId, status=STARTING, expected
        // version, lease not expired at DB mutation time via clock_timestamp()).
        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Execution" WHERE "id" = ${executionId} FOR UPDATE
          `;
          const affected = await tx.$executeRaw`
            UPDATE "Execution"
            SET "status" = 'FAILED',
                "failureCode" = 'max_retries_exhausted',
                "failureMessage" = 'Maximum retry attempts exhausted',
                "workerId" = NULL,
                "claimedAt" = NULL,
                "leaseExpiresAt" = NULL,
                "lastHeartbeatAt" = NULL,
                "version" = "version" + 1,
                "updatedAt" = clock_timestamp()
            WHERE "id" = ${executionId}
              AND "workerId" = ${workerId}
              AND "status" = 'STARTING'
              AND "version" = ${execution.version}
              AND "leaseExpiresAt" > clock_timestamp()
          `;

          if (affected === 0) {
            throw new ConflictException(
              'Cannot exhaust retries: execution not in STARTING state, worker mismatch, ' +
                'lease expired, or version conflict',
            );
          }

          this.emitExecutionMetric((obs) => obs.recordTerminalTransition('FAILED', execution.executorType));

          await tx.executionEvent.create({
            data: {
              executionId,
              eventType: 'status_change',
              previousStatus: 'STARTING',
              newStatus: 'FAILED',
              actorType: 'WORKER',
              actorId: workerId,
              details: 'Max retries exhausted',
            },
          });
        });
      }

      return;
    }

    // Non-retry release: clear worker fields from any owned non-terminal state,
    // but only if the lease is still valid per the database clock. Does not
    // change status, attempt number, or write an event.
    const affected = await this.prisma.$executeRaw`
      UPDATE "Execution"
      SET "workerId" = NULL,
          "claimedAt" = NULL,
          "leaseExpiresAt" = NULL,
          "lastHeartbeatAt" = NULL,
          "version" = "version" + 1,
          "updatedAt" = clock_timestamp()
      WHERE "id" = ${executionId}
        AND "workerId" = ${workerId}
        AND "status" NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT')
        AND "leaseExpiresAt" > clock_timestamp()
    `;

    if (affected === 0) {
      throw new ForbiddenException(
        'Cannot release: execution not owned by this worker, lease expired, terminal state, or version conflict',
      );
    }
  }

  async recoverStaleLeases(): Promise<StaleRecoveryResult> {
    const now = new Date();
    const staleExecutions = await this.prisma.execution.findMany({
      where: {
        status: { in: ['STARTING', 'RUNNING'] as ExecutionStatus[] },
        leaseExpiresAt: { lt: now },
      },
    });

    let recovered = 0;
    let skipped = 0;
    let failed = 0;

    for (const exec of staleExecutions) {
      try {
        await this.recoverStaleExecution(exec, now);
        recovered++;
      } catch (err) {
        const prismaErr = err as { code?: string };
        // P2025: the conditional UPDATE found no row for this execution,
        // i.e. a concurrent transaction already changed its version/lease/status.
        // That is a benign per-record concurrency conflict: skip it and
        // continue safely with the remaining stale executions.
        if (prismaErr.code === 'P2025') {
          skipped++;
        }
        // P2024: connection pool timeout / infrastructure failure. This is an
        // infrastructure failure, not a benign concurrency conflict. Count it
        // as failed and PROPAGATE it so the caller cannot mistake an outage for
        // successful recovery; do not silently continue.
        else if (prismaErr.code === 'P2024') {
          failed++;
          throw err;
        }
        // P2034: serialization/deadlock transaction conflict. Apply a small
        // bounded retry policy; if it persists, count as failed and PROPAGATE.
        // Do not silently continue and do not report success.
        else if (prismaErr.code === 'P2034') {
          let lastError: unknown = err;
          let resolved = false;
          for (let attempt = 0; attempt < P2034_MAX_RETRIES && !resolved; attempt++) {
            if (attempt > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, P2034_RETRY_BASE_DELAY_MS * attempt),
              );
            }
            try {
              await this.recoverStaleExecution(exec, now);
              resolved = true;
            } catch (retryErr) {
              lastError = retryErr;
              const retryCode = (retryErr as { code?: string }).code;
              // Only retry on P2034; any other error is non-retryable and
              // should propagate immediately.
              if (retryCode !== 'P2034') {
                failed++;
                throw retryErr;
              }
            }
          }
          if (!resolved) {
            failed++;
            throw lastError;
          }
          // Recovered successfully via bounded retry: count as recovered.
          recovered++;
          continue;
        }
        // Any other database error: count as failed and propagate so it is
        // visible to the caller rather than silently swallowed.
        else {
          failed++;
          throw err;
        }
      }
    }

    return { recovered, skipped, failed };
  }

  private async recoverStaleExecution(exec: Execution, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.execution.update({
        where: {
          id: exec.id,
          version: exec.version,
          leaseExpiresAt: { lt: now },
          status: { in: ['STARTING', 'RUNNING'] as ExecutionStatus[] },
        },
        data: {
          status: 'FAILED',
          failureCode: 'worker_crash',
          failureMessage: 'Worker lease expired before completion',
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          attemptNumber: { increment: 1 },
          version: { increment: 1 },
          updatedAt: now,
        },
      });

      if (!updated) {
        throw new ForbiddenException('Stale recovery conflict: version or lease changed');
      }

      this.emitExecutionMetric((obs) => obs.recordTerminalTransition('FAILED', exec.executorType));

      await tx.executionEvent.create({
        data: {
          executionId: exec.id,
          eventType: 'status_change',
          previousStatus: exec.status,
          newStatus: 'FAILED',
          actorType: 'SYSTEM',
          actorId: null,
          details: 'Worker lease expired; recovered by scheduler',
        },
      });
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
  }

  async isShuttingDown(): Promise<boolean> {
    return this.shuttingDown;
  }

  async transitionStateForTest(
    workerId: string | null,
    execution: Execution,
    fromStatus: ExecutionStatus,
    toStatus: ExecutionStatus,
  ): Promise<Execution> {
    return this.transitionState(workerId, execution, fromStatus, toStatus);
  }

  private async transitionState(
    workerId: string | null,
    execution: Execution,
    fromStatus: ExecutionStatus,
    toStatus: ExecutionStatus,
    extraData?: Record<string, unknown>,
  ): Promise<Execution> {
    const allowed = VALID_TRANSITIONS[fromStatus];
    if (!allowed || !allowed.includes(toStatus)) {
      throw new ConflictException(`Transition not allowed: ${fromStatus} → ${toStatus}`);
    }

    if (TERMINAL_STATES.includes(fromStatus)) {
      throw new ConflictException(`Cannot transition from terminal state: ${fromStatus}`);
    }

    const where: Record<string, unknown> = { id: execution.id, version: execution.version };
    const data: Record<string, unknown> = {
      status: toStatus,
      version: { increment: 1 },
      updatedAt: new Date(),
    };

    if (toStatus === 'FAILED') {
      data.failureCode = (extraData?.failureCode as string) ?? 'unknown';
      data.failureMessage = (extraData?.failureMessage as string) ?? null;
    }

    if (extraData?.completedAt) {
      data.completedAt = extraData.completedAt as Date;
    }

    if (extraData?.startedAt) {
      data.startedAt = extraData.startedAt as Date;
    }

    if (extraData?.workerId !== undefined) {
      data.workerId = extraData.workerId;
    }
    if (extraData?.claimedAt !== undefined) {
      data.claimedAt = extraData.claimedAt;
    }
    if (extraData?.leaseExpiresAt !== undefined) {
      data.leaseExpiresAt = extraData.leaseExpiresAt;
    }
    if (extraData?.lastHeartbeatAt !== undefined) {
      data.lastHeartbeatAt = extraData.lastHeartbeatAt;
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.execution.update({ where, data } as any);

        await tx.executionEvent.create({
          data: {
            executionId: execution.id,
            eventType: 'status_change',
            previousStatus: fromStatus,
            newStatus: toStatus,
            actorType: workerId ? 'WORKER' : 'SYSTEM',
            actorId: workerId ?? null,
            details: (extraData?.details as string) ?? `Transition ${fromStatus} → ${toStatus}`,
          },
        });

        return updated;
      });

      return result as Execution;
    } catch (err) {
      const prismaErr = err as { code?: string };
      if (prismaErr.code === 'P2025') {
        throw new ConflictException(`Version conflict or status mismatch on ${execution.id}`);
      }
      throw err;
    }
  }
}
