import { Injectable, Logger, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { QueueService } from './queue.service';

@Injectable()
export class RecoveryScheduler implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RecoveryScheduler.name);

  private readonly intervalMs: number;
  private readonly enabled: boolean;

  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private activePromise: Promise<{ recovered: number; skipped: number; failed: number } | null> | null = null;

  private readonly queueService: QueueService;

  constructor(
    queueService: QueueService,
    @Optional() intervalMs?: number,
    @Optional() enabled?: boolean,
  ) {
    this.queueService = queueService;

    if (intervalMs === undefined) {
      const envRaw = process.env.RECOVERY_SCHEDULER_INTERVAL_MS;
      if (envRaw === undefined) {
        this.intervalMs = 30_000;
      } else {
        const parsed = Number(envRaw);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(
            `Invalid RECOVERY_SCHEDULER_INTERVAL_MS: ${JSON.stringify(envRaw)}. Expected a positive integer.`,
          );
        }
        this.intervalMs = parsed;
      }
    } else {
      if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
        throw new Error(
          `Invalid recovery scheduler interval: ${JSON.stringify(intervalMs)}. Expected a positive integer.`,
        );
      }
      this.intervalMs = intervalMs;
    }

    if (enabled !== undefined) {
      this.enabled = enabled;
    } else if (process.env.RECOVERY_SCHEDULER_ENABLED !== undefined) {
      this.enabled = process.env.RECOVERY_SCHEDULER_ENABLED === 'true';
    } else {
      this.enabled = process.env.NODE_ENV !== 'test';
    }
  }

  onModuleInit(): void {
    if (this.timer) {
      return;
    }
    if (!this.enabled || this.intervalMs <= 0) {
      this.logger.log('Recovery scheduler disabled', {
        enabled: this.enabled,
        intervalMs: this.intervalMs,
      });
      return;
    }
    this.logger.log('Recovery scheduler started', { intervalMs: this.intervalMs });
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const inFlight = this.activePromise;
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // tick() already logs and resolves; this guards against unexpected throws
      }
    }
    this.logger.log('Recovery scheduler stopped');
  }

  async tick(): Promise<{ recovered: number; skipped: number; failed: number } | null> {
    if (this.shuttingDown) {
      return null;
    }
    if (this.activePromise) {
      this.logger.debug('Recovery already in progress; skipping tick');
      return null;
    }
    const promise = (async (): Promise<{ recovered: number; skipped: number; failed: number } | null> => {
      try {
        const result = await this.queueService.recoverStaleLeases();
        this.logger.log('Stale-lease recovery completed', result);
        return result;
      } catch (err) {
        this.logger.error('Stale-lease recovery failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        this.activePromise = null;
      }
    })();
    this.activePromise = promise;
    return promise;
  }
}
