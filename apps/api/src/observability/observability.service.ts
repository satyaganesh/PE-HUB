import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { register, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

@Injectable()
export class ObservabilityService {
  // Prometheus metrics
  readonly httpRequestsTotal: Counter;
  readonly httpRequestDuration: Histogram;
  // Process-local counter: increments once per successful terminal transition
  // handled by THIS API instance. NOT a durable global total.
  readonly executionTerminalTransitionsTotal: Counter;
  // Global gauge: derived from PostgreSQL at scrape time. Authoritative count
  // of executions in STARTING or RUNNING state. Same value on every replica.
  readonly executionsActiveGlobal: Gauge;
  // Unix timestamp of the last successful PostgreSQL refresh. Zero means no
  // successful refresh has ever occurred, distinguishing a never-refreshed
  // process from one that legitimately reports zero active executions.
  readonly executionsActiveGlobalLastSuccessTimestamp: Gauge;
  // Counter of failed PostgreSQL refresh attempts. No sensitive labels.
  readonly executionsActiveGlobalRefreshErrorsTotal: Counter;

  constructor(private readonly prisma: PrismaService) {
    // Default metrics (process, CPU, memory)
    collectDefaultMetrics({ prefix: 'pehub_' });

    // Custom application metrics
    this.httpRequestsTotal = new Counter({
      name: 'pehub_http_requests_total',
      help: 'Total number of HTTP requests',
      labelNames: ['method', 'route', 'status_code'],
    });

    this.httpRequestDuration = new Histogram({
      name: 'pehub_http_request_duration_seconds',
      help: 'Duration of HTTP requests in seconds',
      labelNames: ['method', 'route', 'status_code'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    });

    this.executionTerminalTransitionsTotal = new Counter({
      name: 'pehub_execution_terminal_transitions_total',
      help: 'Process-local count of execution terminal transitions handled by this API instance. Not a durable global total.',
      labelNames: ['status', 'executor_type'],
    });

    this.executionsActiveGlobal = new Gauge({
      name: 'pehub_executions_active_global',
      help: 'Authoritative count of executions in STARTING or RUNNING state, derived from PostgreSQL at scrape time.',
    });

    this.executionsActiveGlobalLastSuccessTimestamp = new Gauge({
      name: 'pehub_execution_active_global_last_success_timestamp_seconds',
      help: 'Unix timestamp of the last successful PostgreSQL refresh for pehub_executions_active_global. Zero means no successful refresh has occurred.',
    });

    this.executionsActiveGlobalRefreshErrorsTotal = new Counter({
      name: 'pehub_execution_active_global_refresh_errors_total',
      help: 'Total number of failed PostgreSQL refresh attempts for pehub_executions_active_global.',
    });
  }

  async getMetrics(): Promise<string> {
    // Refresh the global active gauge from PostgreSQL before serializing.
    // This is a cheap indexed COUNT on the status column.
    try {
      const count = await this.prisma.execution.count({
        where: { status: { in: ['STARTING', 'RUNNING'] } },
      });
      this.executionsActiveGlobal.set(count);
      this.executionsActiveGlobalLastSuccessTimestamp.set(Date.now() / 1000);
    } catch {
      this.executionsActiveGlobalRefreshErrorsTotal.inc();
      // Leave previous value; gauge will be stale but not crash the scrape.
    }
    return register.metrics();
  }

  getContentType(): string {
    return register.contentType;
  }

  observeHttpRequest(
    method: string,
    route: string,
    statusCode: string,
    durationSeconds: number,
  ): void {
    this.httpRequestsTotal.inc({ method, route, status_code: statusCode });
    this.httpRequestDuration.observe({ method, route, status_code: statusCode }, durationSeconds);
  }

  recordTerminalTransition(status: string, executorType: string): void {
    this.executionTerminalTransitionsTotal.inc({ status, executor_type: executorType });
  }
}
