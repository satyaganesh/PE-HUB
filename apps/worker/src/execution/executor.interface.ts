export interface ExecutionResult {
  readonly outcome: 'COMPLETED' | 'FAILED';
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly summary?: unknown;
  readonly containerId?: string;
  readonly startedAt?: Date;
  readonly finishedAt?: Date;
  readonly artifacts?: Array<{
    readonly artifactType: string;
    readonly storageReference: string;
    readonly contentType: string;
    readonly size: number;
    readonly checksum: string;
  }>;
}

export type TerminationOutcome = 'STOPPED' | 'ALREADY_EXITED' | 'UNKNOWN';

export interface TerminationResult {
  readonly outcome: TerminationOutcome;
  readonly error?: string;
}

export interface Executor {
  readonly type: string;
  readonly version: string;

  /**
   * Validate that this executor can run the given execution snapshot.
   * Throws if the snapshot is invalid or unsupported for this executor.
   */
  prepare(snapshot: unknown): Promise<void>;

  /**
   * Execute the workload. Day 28 (k6 runtime) implements this.
   * Must not be called in Day 27.
   */
  run(executionId: string, snapshot: unknown, attemptNumber?: number): Promise<ExecutionResult>;

  /**
   * Request termination of an in-flight execution.
   * Returns an explicit outcome: STOPPED (confirmed), ALREADY_EXITED, or UNKNOWN.
   */
  stop(executionId: string): Promise<TerminationResult>;
}

export const K6_EXECUTOR_TYPE = 'k6';

/**
 * NestJS injection token for the Executor abstraction. Interfaces are erased at
 * runtime, so a Symbol is used so the WorkerModule can bind a concrete
 * executor (DockerK6Executor in production, a mock in tests) to the
 * WorkerService's Executor dependency.
 */
export const EXECUTOR = Symbol('Executor');
