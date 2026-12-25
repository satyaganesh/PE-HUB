export class WorkerConfig {
  constructor(
    readonly workerId: string,
    readonly databaseUrl: string,
    readonly pollingIntervalMs: number,
    readonly maxConcurrentExecutions: number,
    readonly leaseDurationMs: number,
    readonly heartbeatIntervalMs: number,
  ) {}
}

export function loadWorkerConfig(): WorkerConfig {
  return new WorkerConfig(
    process.env.WORKER_ID ?? crypto.randomUUID(),
    process.env.DATABASE_URL ?? '',
    Number(process.env.WORKER_POLLING_INTERVAL_MS ?? '5000'),
    Number(process.env.WORKER_MAX_CONCURRENT_EXECUTIONS ?? '5'),
    Number(process.env.WORKER_LEASE_DURATION_MS ?? '300000'),
    Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS ?? '10000'),
  );
}
