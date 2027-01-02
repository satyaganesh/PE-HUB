import { Injectable, Logger, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { RetentionService } from './retention.service';

@Injectable()
export class RetentionScheduler implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RetentionScheduler.name);

  private readonly intervalMs: number;
  private readonly enabled: boolean;

  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private activePromise: Promise<unknown> | null = null;

  constructor(
    private retention: RetentionService,
    @Optional() intervalMs?: number,
    @Optional() enabled?: boolean,
  ) {
    if (intervalMs === undefined) {
      const envRaw = process.env.RETENTION_SCHEDULER_INTERVAL_MS;
      if (envRaw === undefined) {
        this.intervalMs = 24 * 60 * 60 * 1000;
      } else {
        const parsed = Number(envRaw);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid RETENTION_SCHEDULER_INTERVAL_MS: ${JSON.stringify(envRaw)}. Expected a positive integer.`);
        }
        this.intervalMs = parsed;
      }
    } else {
      if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
        throw new Error(`Invalid retention scheduler interval: ${JSON.stringify(intervalMs)}. Expected a positive integer.`);
      }
      this.intervalMs = intervalMs;
    }

    if (enabled !== undefined) {
      this.enabled = enabled;
    } else if (process.env.RETENTION_SCHEDULER_ENABLED !== undefined) {
      this.enabled = process.env.RETENTION_SCHEDULER_ENABLED === 'true';
    } else {
      this.enabled = process.env.NODE_ENV !== 'test';
    }
  }

  onModuleInit(): void {
    if (this.timer) return;
    if (!this.enabled || this.intervalMs <= 0) {
      this.logger.log('Retention scheduler disabled', { enabled: this.enabled, intervalMs: this.intervalMs });
      return;
    }
    this.logger.log('Retention scheduler started', { intervalMs: this.intervalMs });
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
    if (this.activePromise) {
      try {
        await this.activePromise;
      } catch {
        // tick() already logs; this guards against unexpected throws.
      }
    }
    this.logger.log('Retention scheduler stopped');
  }

  async tick(): Promise<unknown> {
    if (this.shuttingDown) return null;
    if (this.activePromise) {
      this.logger.debug('Retention cleanup already in progress; skipping tick');
      return null;
    }
    const promise = (async () => {
      try {
        await this.retention.recoverStaleRuns?.();
        const result = await this.retention.cleanupExpired();
        this.logger.log('Retention cleanup completed', result);
        return result;
      } catch (err) {
        this.logger.error('Retention cleanup failed', {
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