import { Injectable } from '@nestjs/common';

export type WorkerHealthStatus = 'starting' | 'healthy' | 'degraded' | 'stopped';

export interface WorkerHealthResponse {
  readonly status: WorkerHealthStatus;
  readonly workerId: string;
  readonly activeExecutions: number;
  readonly timestamp: string;
}

@Injectable()
export class WorkerHealth {
  private status: WorkerHealthStatus = 'starting';
  private readonly workerId: string;
  private activeExecutionCount = 0;

  constructor(workerId: string) {
    this.workerId = workerId;
  }

  setStarting(): void {
    this.status = 'starting';
  }

  setHealthy(): void {
    this.status = 'healthy';
  }

  setDegraded(): void {
    this.status = 'degraded';
  }

  setStopped(): void {
    this.status = 'stopped';
  }

  setActiveExecutionCount(count: number): void {
    this.activeExecutionCount = count;
  }

  getHealth(): WorkerHealthResponse {
    return {
      status: this.status,
      workerId: this.workerId,
      activeExecutions: this.activeExecutionCount,
      timestamp: new Date().toISOString(),
    };
  }
}
