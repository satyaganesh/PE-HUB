export interface ExecutionResult {
  readonly outcome: 'COMPLETED' | 'FAILED';
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly artifacts?: Array<{
    readonly artifactType: string;
    readonly storageReference: string;
    readonly contentType: string;
    readonly size: number;
    readonly checksum: string;
  }>;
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
  run(executionId: string, snapshot: unknown): Promise<ExecutionResult>;

  /**
   * Request a graceful stop of an in-flight execution.
   */
  stop(executionId: string): Promise<void>;
}

export const K6_EXECUTOR_TYPE = 'k6';
