import { Injectable, Logger } from '@nestjs/common';
import { Execution } from '@prisma/client';
import { QueueService } from '../../api/src/execution/queue.service';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { WorkerConfig } from './worker.config';
import { WorkerHealth } from './worker.health';
import { ExecutionPreparationService } from './execution/execution-preparation.service';

interface ActiveExecution {
  abortController: AbortController;
  heartbeatInterval: NodeJS.Timeout | null;
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);
  private running = false;
  private activeExecutions = new Map<string, ActiveExecution>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queueSvc: QueueService,
    private readonly config: WorkerConfig,
    private readonly health: WorkerHealth,
    private readonly preparation: ExecutionPreparationService,
  ) {}

  async start(): Promise<void> {
    this.running = true;
    this.health.setStarting();
    this.logger.log('Worker started', { workerId: this.config.workerId });
    this.health.setHealthy();

    while (this.running) {
      try {
        await this.pollOnce();
      } catch (err) {
        this.logger.error('Poll loop error', {
          workerId: this.config.workerId,
          error: sanitizeFailureMessage(String(err)),
        });
        await this.sleep(this.config.pollingIntervalMs);
      }
    }

    this.health.setStopped();
    this.logger.log('Worker stopped', { workerId: this.config.workerId });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.health.setDegraded();

    // Snapshot the IDs before aborting so this loop still sees every in-flight
    // execution even as processExecution finally-blocks clean up the map.
    const executionIds = [...this.activeExecutions.keys()];

    // Stop heartbeats first so no further lease renewals are sent.
    for (const { abortController } of this.activeExecutions.values()) {
      abortController.abort();
    }

    // Relinquish owned executions without abandoning them.
    // - STARTING: non-retry release clears worker/lease, stays STARTING so
    //   another worker can reclaim it (clean handoff, not abandoned).
    // - RUNNING: cannot safely requeue (unknown outcome); leave the lease intact
    //   so the normal stale-lease recovery marks it FAILED worker_crash rather
    //   than being blindly relaunched. (Not reachable in Day 27, which never
    //   transitions to RUNNING, but kept for robustness on later milestones.)
    const releases: Promise<void>[] = [];
    for (const executionId of executionIds) {
      const exec = await this.prisma.execution.findUnique({
        where: { id: executionId },
        select: { status: true },
      });
      if (exec?.status === 'STARTING') {
        releases.push(
          this.queueSvc
            .releaseExecution(this.config.workerId, executionId, false)
            .catch(() => {
              // Lease may already be expired or lost; nothing further to do.
            }),
        );
      } else {
        this.logger.log('Leaving non-STARTING execution to lease recovery', {
          workerId: this.config.workerId,
          executionId,
        });
      }
    }
    await Promise.all(releases);

    this.activeExecutions.clear();
    this.health.setActiveExecutionCount(0);
    this.health.setStopped();
  }

  getHealth() {
    return this.health.getHealth();
  }

  private async pollOnce(): Promise<void> {
    if (this.activeExecutions.size >= this.config.maxConcurrentExecutions) {
      await this.sleep(this.config.pollingIntervalMs);
      return;
    }

    let execution: Execution | null;
    try {
      execution = await this.queueSvc.claimExecution(
        this.config.workerId,
        this.config.leaseDurationMs,
      );
    } catch (err) {
      this.logger.error('Claim failed', {
        workerId: this.config.workerId,
        error: sanitizeFailureMessage(String(err)),
      });
      await this.sleep(this.config.pollingIntervalMs);
      return;
    }

    if (!execution) {
      await this.sleep(this.config.pollingIntervalMs);
      return;
    }

    // Register the slot immediately after the atomic claim so the concurrency
    // limit and health count cover every execution the worker owns, including
    // the short window before preparation starts. The entry is removed exactly
    // once in processExecution's finally block.
    const entry: ActiveExecution = {
      abortController: new AbortController(),
      heartbeatInterval: null,
    };
    this.activeExecutions.set(execution.id, entry);
    this.health.setActiveExecutionCount(this.activeExecutions.size);

    void this.processExecution(execution, entry);
  }

  private async processExecution(
    execution: Execution,
    entry: ActiveExecution,
  ): Promise<void> {
    const renewLease = async (): Promise<void> => {
      if (entry.abortController.signal.aborted) return;
      try {
        await this.queueSvc.heartbeat(
          this.config.workerId,
          execution.id,
          this.config.leaseDurationMs,
        );
      } catch (err) {
        // Heartbeat rejected: lease lost, worker mismatch, or terminal state.
        // We no longer own this execution; stop processing it without mutating
        // its state further.
        this.logger.warn('Heartbeat rejected, relinquishing execution', {
          workerId: this.config.workerId,
          executionId: execution.id,
        });
        entry.abortController.abort();
      }
    };

    try {
      // Register the lease immediately after claiming (STARTING heartbeat).
      await renewLease();
      if (entry.abortController.signal.aborted) {
        // Initial heartbeat failed: release so another worker can reclaim.
        await this.releaseQuietly(execution.id);
        return;
      }

      entry.heartbeatInterval = setInterval(
        renewLease,
        this.config.heartbeatIntervalMs,
      );

      try {
        // Phase 4: Execution preparation boundary.
        await this.preparation.prepare(execution);
        this.logger.log('Execution preparation validated', {
          workerId: this.config.workerId,
          executionId: execution.id,
        });

        // Day 27: no k6 runtime is integrated, so the worker does NOT transition
        // to RUNNING. RUNNING implies an actively executing workload; none has
        // executed yet. The execution stays in STARTING with a live heartbeat,
        // prepared and ready for the k6 runtime that Day 28 wires in via the
        // Executor interface. When Day 28 starts executing, it will call
        // markRunning() and heartbeat RUNNING; the same QueueService.heartbeat
        // path serves both states.
        this.logger.log('Execution prepared (awaiting k6 runtime, Day 28)', {
          workerId: this.config.workerId,
          executionId: execution.id,
        });

        // Hold the STARTING lease until the worker is shut down (abort). No RUNNING
        // or COMPLETED transition occurs without an actual workload executing.
        await new Promise<void>((resolve) => {
          entry.abortController.signal.addEventListener(
            'abort',
            () => resolve(),
            { once: true },
          );
        });
      } catch (err) {
        // Preparation failed — terminate as FAILED without requeuing. No workload
        // has executed, so this is not a script failure.
        this.logger.warn('Execution preparation failed', {
          workerId: this.config.workerId,
          executionId: execution.id,
          error: sanitizeFailureMessage(String(err)),
        });
        try {
          await this.queueSvc.completeExecution(
            this.config.workerId,
            execution.id,
            'FAILED',
            (err as { failureCode?: string; code?: string })?.failureCode ??
              (err as { code?: string })?.code ??
              'preparation_failed',
            sanitizeFailureMessage(String(err)),
          );
        } catch {
          // Lease may already be lost; nothing further to do.
        }
      }
    } finally {
      if (entry.heartbeatInterval) clearInterval(entry.heartbeatInterval);
      this.activeExecutions.delete(execution.id);
      this.health.setActiveExecutionCount(this.activeExecutions.size);
    }
  }

  private async releaseQuietly(executionId: string): Promise<void> {
    try {
      await this.queueSvc.releaseExecution(
        this.config.workerId,
        executionId,
        false,
      );
    } catch {
      // Lease already lost or state changed; nothing further to do.
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function sanitizeFailureMessage(message: string): string {
  return message.replace(/[^\w\s.:-]/g, '').slice(0, 1000);
}
