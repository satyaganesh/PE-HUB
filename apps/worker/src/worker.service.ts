import { Injectable, Inject, Logger, ConflictException, ForbiddenException } from '@nestjs/common';
import { Execution } from '@prisma/client';
import { createHash } from 'crypto';
import { QueueService } from '../../api/src/execution/queue.service';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { StorageService } from '../../api/src/storage/storage.service';
import { WorkerConfig } from './worker.config';
import { WorkerHealth } from './worker.health';
import { ExecutionPreparationService } from './execution/execution-preparation.service';
import { DockerReconciliationService } from './execution/docker-reconciliation.service';
import { ExecutionResult, Executor, EXECUTOR, TerminationResult } from './execution/executor.interface';

interface ActiveExecution {
  abortController: AbortController;
  heartbeatInterval: NodeJS.Timeout | null;
  heartbeatPromise: Promise<void> | null;
  heartbeatStopped: boolean;
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);
  private running = false;
  private activeExecutions = new Map<string, ActiveExecution>();
  private reconciliationTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queueSvc: QueueService,
    private readonly storage: StorageService,
    private readonly config: WorkerConfig,
    private readonly health: WorkerHealth,
    private readonly preparation: ExecutionPreparationService,
    @Inject(EXECUTOR) private readonly executor: Executor,
    private readonly reconciliation: DockerReconciliationService,
  ) {}

  async start(): Promise<void> {
    this.running = true;
    this.health.setStarting();
    this.logger.log('Worker started', { workerId: this.config.workerId });
    this.health.setHealthy();

    // Durable reconciliation before claiming new work.
    try {
      await this.reconciliation.reconcile();
    } catch (err) {
      this.logger.error('Startup reconciliation failed', { error: String(err) });
    }
    const interval = this.reconciliation.interval;
    this.reconciliationTimer = setInterval(() => {
      void this.reconciliation.reconcile().catch((e) =>
        this.logger.error('Reconciliation pass failed', { error: String(e) }),
      );
    }, interval);
    this.reconciliationTimer.unref?.();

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
    if (this.reconciliationTimer) {
      clearInterval(this.reconciliationTimer);
      this.reconciliationTimer = null;
    }
    this.health.setDegraded();

    // Snapshot the IDs before aborting so this loop still sees every in-flight
    // execution even as processExecution finally-blocks clean up the map.
    const executionIds = [...this.activeExecutions.keys()];

    // Stop heartbeats first so no further lease renewals are sent.
    for (const { abortController } of this.activeExecutions.values()) {
      abortController.abort();
    }

    // Terminate active runtimes so they do not keep generating traffic after
    // shutdown. Outcomes are left to stale-lease recovery (no unauthorized
    // terminal transition is attempted here).
    for (const executionId of executionIds) {
      try {
        await this.executor.stop(executionId);
      } catch {
        // best effort; runtime may already be gone
      }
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
      heartbeatPromise: null,
      heartbeatStopped: false,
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
      if (entry.heartbeatStopped) return;
      // Serialize heartbeats: if one is already in flight, this tick defers
      // to it so overlapping asynchronous heartbeat requests never occur.
      if (entry.heartbeatPromise) return;

      const p = (async (): Promise<void> => {
        try {
          await this.queueSvc.heartbeat(
            this.config.workerId,
            execution.id,
            this.config.leaseDurationMs,
          );
        } catch (err) {
          await this.handleHeartbeatError(err, entry, execution);
        } finally {
          entry.heartbeatPromise = null;
        }
      })();
      entry.heartbeatPromise = p;
      await p;
    };

    let terminationResult: TerminationResult | undefined;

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

        // Fetch the script content (not stored in the snapshot) and verify its
        // hash against the execution record before handing it to the runtime.
        const script = await this.prisma.testScript.findUnique({
          where: { id: execution.scriptId },
          select: { content: true },
        });
        if (!script) {
          throw new Error('missing_script: TestScript not found');
        }
        const contentHash = createHash('sha256').update(script.content).digest('hex');
        if (contentHash !== execution.scriptContentHash) {
          throw new Error('script_content_hash_mismatch: script content hash does not match execution record');
        }

        // Build the transient runtime snapshot: the stored snapshot carries only
        // the content hash; the executor needs the actual script content via stdin.
        const runtimeSnapshot = {
          ...(execution.snapshot as Record<string, unknown>),
          script: {
            ...((execution.snapshot as Record<string, unknown>).script as Record<string, unknown>),
            content: script.content,
          },
        };

        // Transition STARTING -> RUNNING only once the runtime is about to start.
        // Heartbeat may bump the version concurrently; retry on conflict. If the
        // execution is no longer ours, release it and do not run.
        const running = await this.markRunningWithRetry(execution.id);
        if (!running) {
          return;
        }

        // Start the isolated k6 runtime and wait for it to finish. This is the
        // actual execution boundary: user code runs inside the container, not here.
        // A worker-level timeout enforces the configured executionTimeoutMs even
        // when the k6 runtime itself does not terminate.
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        let runPromise: Promise<ExecutionResult> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            reject(new Error('execution_timeout'));
          }, this.config.executionTimeoutMs);
        });
        let result: ExecutionResult;
        try {
          runPromise = this.executor.run(execution.id, runtimeSnapshot, execution.attemptNumber);
          // Attach a catch handler so a late rejection after timeout cannot
          // produce an unhandled promise rejection.
          runPromise.catch(() => {});
          result = await Promise.race([runPromise, timeoutPromise]);
        } catch (err) {
          if (timedOut || String(err).includes('execution_timeout')) {
            // Terminate the container with a bounded timeout.
            try {
              terminationResult = await Promise.race([
                this.executor.stop(execution.id),
                new Promise<TerminationResult>((resolve) =>
                  setTimeout(() => resolve({ outcome: 'UNKNOWN', error: 'stop_bounded_timeout' }), 15_000),
                ),
              ]);
            } catch {
              terminationResult = { outcome: 'UNKNOWN' as const, error: 'stop_exception' };
            }
            if (terminationResult.outcome === 'UNKNOWN') {
              this.logger.error('Container termination unknown after timeout', {
                workerId: this.config.workerId,
                executionId: execution.id,
                error: terminationResult.error,
              });
            }
            // Wait for the original run promise to settle (bounded) so we
            // don't leave a dangling promise.
            if (runPromise) {
              try {
                await Promise.race([
                  runPromise,
                  new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
                ]);
              } catch {
                // ignore; run promise may have rejected
              }
            }
          }
          throw err;
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }

        // Stop scheduling new heartbeats, clear the interval, and await any
        // in-flight heartbeat before persisting the terminal outcome. This
        // prevents a concurrent heartbeat from bumping the version and causing
        // a spurious version conflict on the terminal transition.
        entry.heartbeatStopped = true;
        if (entry.heartbeatInterval) {
          clearInterval(entry.heartbeatInterval);
          entry.heartbeatInterval = null;
        }
        if (entry.heartbeatPromise) {
          await entry.heartbeatPromise;
        }

        // If the worker is shutting down or the lease was lost during
        // execution, the runtime was already terminated via executor.stop().
        // Do not attempt an unauthorized terminal transition.
        if (entry.abortController.signal.aborted) {
          return;
        }

        // Persist the k6 summary artifact BEFORE the terminal transition for
        // COMPLETED executions. If artifact persistence fails, the execution
        // is marked FAILED instead of COMPLETED (no misleading COMPLETED state
        // when the required result artifact is unavailable).
        if (result.outcome === 'COMPLETED' && result.summary) {
          try {
            await this.persistExecutionArtifact(execution.id, execution.organizationId, 'k6_summary', result.summary);
          } catch (artifactErr) {
            this.logger.warn('Artifact persistence failed before terminal transition; marking FAILED', {
              workerId: this.config.workerId,
              executionId: execution.id,
              error: sanitizeFailureMessage(String(artifactErr)),
            });
            // Mark FAILED instead of COMPLETED
            try {
              await this.queueSvc.completeExecution(
                this.config.workerId,
                execution.id,
                'FAILED',
                'artifact_persistence_failed',
                sanitizeFailureMessage(String(artifactErr)),
              );
            } catch {
              // Lease may already be lost; nothing further to do.
            }
            return;
          }
        }

        if (result.outcome === 'COMPLETED') {
          await this.queueSvc.completeExecution(this.config.workerId, execution.id, 'COMPLETED');
          this.logger.log('Execution completed', {
            workerId: this.config.workerId,
            executionId: execution.id,
            exitCode: result.exitCode,
          });
        } else {
          await this.queueSvc.completeExecution(
            this.config.workerId,
            execution.id,
            'FAILED',
            result.failureCode ?? 'k6_failed',
            result.failureMessage,
          );
          this.logger.warn('Execution failed', {
            workerId: this.config.workerId,
            executionId: execution.id,
            exitCode: result.exitCode,
            error: sanitizeFailureMessage(result.failureMessage ?? ''),
          });
        }

        // Also persist artifact for FAILED executions that have a summary
        // (best-effort, non-blocking).
        if (result.outcome === 'FAILED' && result.summary) {
          try {
            await this.persistExecutionArtifact(execution.id, execution.organizationId, 'k6_summary', result.summary);
          } catch {
            this.logger.warn('Artifact persistence failed; execution outcome unchanged', {
              workerId: this.config.workerId,
              executionId: execution.id,
            });
          }
        }
        } catch (err) {
        // Any failure before or during runtime terminates FAILED without
        // requeuing. A runtime startup failure is not reported as success.
        this.logger.warn('Execution failed before or during runtime', {
          workerId: this.config.workerId,
          executionId: execution.id,
          error: sanitizeFailureMessage(String(err)),
        });
        // Stop heartbeats before the terminal FAILED write.
        entry.heartbeatStopped = true;
        if (entry.heartbeatInterval) {
          clearInterval(entry.heartbeatInterval);
          entry.heartbeatInterval = null;
        }
        if (entry.heartbeatPromise) {
          await entry.heartbeatPromise;
        }

        // If the worker is shutting down or the lease was lost during
        // execution, do not attempt an unauthorized terminal transition.
        if (entry.abortController.signal.aborted) {
          return;
        }

        try {
          await this.queueSvc.completeExecution(
            this.config.workerId,
            execution.id,
            'FAILED',
            (err as { failureCode?: string; code?: string })?.failureCode ??
              (err as { code?: string })?.code ??
              (String(err).includes('execution_timeout')
                ? (terminationResult?.outcome === 'UNKNOWN' ? 'execution_termination_unknown' : 'execution_timeout')
                : 'execution_failed'),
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

  /**
   * Handle a heartbeat failure. Distinguishes transient database errors from
   * confirmed lease loss by re-reading the execution to check whether this
   * worker still owns it. On confirmed lease loss (or an uncertain error that
   * cannot be ruled out), stops scheduling heartbeats, aborts processing, and
   * requests runtime termination. Does NOT attempt an unauthorized terminal
   * transition — the outcome is unknown and must be resolved by stale-lease
   * recovery.
   */
  private async handleHeartbeatError(
    err: unknown,
    entry: ActiveExecution,
    execution: Execution,
  ): Promise<void> {
    const isForbidden =
      err instanceof ForbiddenException ||
      String(err).includes('Heartbeat rejected');

    let stillOwned = false;
    if (isForbidden) {
      // Re-read to determine whether we still own the execution despite the
      // heartbeat failure. A version conflict from a concurrent heartbeat is
      // transient; an expired lease, wrong worker, or terminal status is
      // confirmed loss.
      try {
        const exec = await this.prisma.execution.findUnique({ where: { id: execution.id } });
        stillOwned = !!exec &&
          exec.workerId === this.config.workerId &&
          (exec.status === 'STARTING' || exec.status === 'RUNNING') &&
          exec.leaseExpiresAt! > new Date();
      } catch {
        // Cannot re-read: uncertain. Treat as not owned to be safe.
        stillOwned = false;
      }
    }

    if (stillOwned) {
      // Transient: lease still valid (likely a version bump from an earlier
      // heartbeat). Continue processing without aborting.
      this.logger.warn('Heartbeat transient conflict, lease still valid', {
        workerId: this.config.workerId,
        executionId: execution.id,
      });
      return;
    }

    // Confirmed lease loss or uncertain heartbeat error: stop scheduling
    // heartbeats, abort processing, and request runtime termination. Do not
    // attempt a terminal transition — the outcome is unknown.
    entry.heartbeatStopped = true;
    entry.abortController.abort();
    this.logger.warn('Heartbeat confirmed lease loss, terminating runtime', {
      workerId: this.config.workerId,
      executionId: execution.id,
    });
    try {
      await this.executor.stop(execution.id);
    } catch {
      // best effort; runtime may already be gone
    }
  }

  /**
   * Transition STARTING -> RUNNING, retrying on optimistic version conflicts
   * caused by concurrent heartbeat updates. Returns false (and releases the
   * execution) if it is no longer owned by this worker in STARTING state, so
   * the caller does not launch a runtime for an execution it no longer owns.
   */
  private async markRunningWithRetry(executionId: string): Promise<boolean> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.queueSvc.markRunning(this.config.workerId, executionId);
        return true;
      } catch (err) {
        lastErr = err;
        const isConflict =
          err instanceof ConflictException ||
          (err as { code?: string }).code === 'P2025' ||
          String(err).includes('Transition not allowed') ||
          String(err).includes('Version conflict');
        if (!isConflict) {
          throw err;
        }
        // Re-read to confirm we still own a STARTING execution before retrying.
        const exec = await this.prisma.execution.findUnique({ where: { id: executionId } });
        if (!exec || exec.status !== 'STARTING' || exec.workerId !== this.config.workerId) {
          await this.releaseQuietly(executionId);
          return false;
        }
        await this.sleep(50);
      }
    }
    throw lastErr;
  }

  private async persistExecutionArtifact(
    executionId: string,
    organizationId: string,
    artifactType: string,
    content: unknown,
  ): Promise<void> {
    const summaryStr = typeof content === 'string' ? content : JSON.stringify(content);
    const buf = Buffer.from(summaryStr, 'utf8');

    // Persist the content bytes and a durable reservation FIRST. Only after the
    // bytes are durably stored do we create the ExecutionArtifact metadata
    // record. Never return a successful artifact record when its content was
    // not persisted.
    let storageKey: string | undefined;
    try {
      const result = await this.storage.saveArtifact(buf, 'application/json', organizationId);
      storageKey = result.storageKey;
      // Validate the persisted bytes round-trip correctly before committing
      // metadata. If verification fails, remove the content and release the
      // reservation exactly once.
      const verify = await this.storage.getArtifact(storageKey);
      if (verify.checksum !== result.checksum || verify.size !== buf.length) {
        await this.storage.deleteArtifact(storageKey).catch(() => {});
        await this.storage.releaseArtifactReservation(storageKey).catch(() => {});
        throw new Error('artifact_persistence_checksum_mismatch: persisted bytes failed round-trip verification');
      }
    } catch (err) {
      if (storageKey) {
        // saveArtifact committed a quota reservation; a later failure must
        // release it so the reservation does not leak into quota usage.
        await this.storage.releaseArtifactReservation(storageKey).catch(() => {});
      }
      throw err;
    }

    try {
      await this.prisma.executionArtifact.create({
        data: {
          executionId,
          artifactType,
          storageReference: storageKey!,
          contentType: 'application/json',
          size: buf.length,
          checksum: createHash('sha256').update(summaryStr).digest('hex'),
        },
      });

      // Best-effort publish marker. The ExecutionArtifact row is authoritative:
      // reconciliation never deletes a file whose metadata exists, so a failed
      // marker update cannot turn a valid artifact into an orphan.
      try {
        await this.prisma.artifactReservation.updateMany({
          where: { storageKey: storageKey!, state: 'PENDING' },
          data: { state: 'PUBLISHED', status: 'PUBLISHED', publishedAt: new Date(), executionId, updatedAt: new Date() },
        });
      } catch (err) {
        this.logger.warn('Artifact reservation publish update failed; metadata is authoritative', {
          executionId,
          storageKey: storageKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      // Metadata-write failure after storage succeeded: remove the orphaned
      // content and release the quota reservation so the execution is marked
      // FAILED without persistent artifact usage.
      await this.storage.deleteArtifact(storageKey!).catch(() => {});
      await this.storage.releaseArtifactReservation(storageKey!).catch(() => {});
      throw err;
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
