# Execution Lifecycle

## States

| State | Meaning | Terminal? |
|-------|---------|-----------|
| CREATED | Execution record persisted; inputs validated against tenant/project/script ownership | No |
| VALIDATING | Script, workload profile, and target destinations are being validated | No |
| QUEUED | Execution accepted into the queue, awaiting a worker | No |
| STARTING | Worker assigned; container/image being prepared | No |
| RUNNING | k6 test actively executing | No |
| STOPPING | Graceful shutdown requested (cancel or completion drain) | No |
| COMPLETED | Execution finished successfully; results and artifacts stored | Yes |
| FAILED | Execution terminated due to error (script error, infrastructure failure, validation failure) | Yes |
| CANCELLED | Execution stopped by user request before completion | Yes |
| TIMED_OUT | Execution exceeded its maximum duration | Yes |

## State Transition Table

| From → To | Authorized Owner | Trigger | Precondition | Invalid Transition Behavior |
|-----------|------------------|---------|--------------|-----------------------------|
| CREATED → VALIDATING | API | Submission accepted | Tenant/project/script authorization passed | 409 if authorization fails or project/script not found |
| VALIDATING → QUEUED | API | Validation passed | Script content hash matches snapshot; targets allowlisted | 409 if validation fails (→ FAILED instead) |
| VALIDATING → FAILED | API | Validation failed | Invalid script, unknown project, disallowed target | — |
| QUEUED → STARTING | Scheduler | Worker available | Tenant concurrency quota not exceeded | 409 if quota exceeded (stays QUEUED) |
| QUEUED → CANCELLED | API | User cancel | Execution owner requests cancel | 409 if already terminal |
| STARTING → RUNNING | Worker | Container started | Worker heartbeat registered | 409 if lease expired (→ FAILED worker_crash) |
| STARTING → FAILED | Worker/Scheduler | Container failed to start | Image pull error, runtime error | — |
| RUNNING → COMPLETED | Worker | k6 exit code 0 | Results published | 409 if execution not RUNNING |
| RUNNING → FAILED | Worker | k6 non-zero exit or script error | Error captured | — |
| RUNNING → STOPPING | API/Scheduler | User cancel or timeout | Stop signal sent to worker | 409 if execution not RUNNING |
| STOPPING → CANCELLED | Worker | Cancel acknowledged | Cleanup complete | 409 if not in STOPPING |
| STOPPING → COMPLETED | Worker | Drain finished | Partial results stored | 409 if not in STOPPING |
| STOPPING → FAILED | Worker | Stop error | Cleanup error logged | — |
| RUNNING → TIMED_OUT | Scheduler/Watchdog | Max duration exceeded | Worker killed | — |

Invalid transitions (e.g., CREATED → RUNNING, COMPLETED → QUEUED, FAILED → VALIDATING) return HTTP 409 with a `transition_not_allowed` error code, including the current state and requested next state.

## Terminal-State Immutability

Once an execution reaches a terminal state (COMPLETED, FAILED, CANCELLED, TIMED_OUT):
- No further state transitions are permitted.
- The execution record, snapshot fields, and result artifacts are immutable.
- Cancellation of an already-terminal execution returns success without error (idempotent) and does not change state.
- Any attempted mutation of a terminal execution returns 409.

## Retry Transitions

- Retries apply only to infrastructure failures (worker crash, container start failure, transient secrets-manager error), not to script failures (non-zero k6 exit).
- A safe retry is an explicit worker release from the pre-execution `STARTING` state with a still-valid lease: `releaseExecution(workerId, executionId, retry=true)` transitions `STARTING → QUEUED`, increments `attempt_number`, and creates a new execution event.
- `RUNNING → FAILED → QUEUED` via `releaseExecution(retry=true)` is forbidden: a RUNNING execution with an unknown outcome must never be automatically relaunch. Recovery of a stale RUNNING lease transitions it to FAILED `worker_crash` and does not requeue it.
- Stale-lease recovery (`recoverStaleLeases`) never auto-requeues. Expired `STARTING` or `RUNNING` leases transition to FAILED `worker_crash` and increment `attempt_number`; requeueing a recovered execution requires explicit operator/scheduler intervention (no auto-requeue in this milestone).
- Max retry count is configurable per execution (default: 0; recommended max: 2). When `attemptNumber >= maxRetries`, a further safe release terminates the execution as FAILED `max_retries_exhausted` instead of requeueing.
- Each retry uses exponential backoff (base delay configurable, e.g., 2s, 4s, 8s) before re-queuing.

## Cancellation Racing

### Cancellation vs. completion
- If cancellation is requested while RUNNING, the scheduler sends a stop signal; the worker forwards SIGTERM to k6, waits a grace period, then SIGKILL if needed. The execution transitions RUNNING → STOPPING → CANCELLED.
- If k6 completes and the worker persists COMPLETED before the cancel signal is processed, the execution is already terminal (COMPLETED). The cancel request is idempotent: returns success without changing state.
- The transition that persists first (COMPLETED or CANCELLED) wins; the loser is rejected with 409 because the state is now terminal.

### Worker failure racing with cancellation
- If the worker crashes (lease expires) while a cancel is pending, the scheduler marks the execution FAILED with reason `worker_crash`. The cancel request then finds a terminal state and returns success without change.
- If cancellation is processed while the worker is mid-crash-recovery, the STOPPING state takes precedence: the worker is instructed to stop, and the execution transitions to CANCELLED rather than FAILED.

## Timeout Enforcement

- A per-execution maximum duration (default: 30 minutes, configurable) is enforced by a watchdog independent of the worker.
- When the duration is exceeded, the watchdog transitions RUNNING → TIMED_OUT and kills the worker container.
- TIMED_OUT is terminal; retries are not automatic (unless explicitly configured as an infrastructure failure, which timeouts are not).

## Optimistic Locking and Version Conflicts

- Every state transition uses optimistic locking: the execution record carries a `version` column (incremented on each transition). A transition succeeds only if the `version` in the WHERE clause matches the current value.
- Concurrent cancel/complete/timeout events serialize at the database layer; exactly one transition succeeds. Concurrent losers receive 409 with reason `version_conflict`.
- The `version` column is also used for heartbeat updates to ensure a stale worker cannot overwrite a newer state.

## State Persistence Across API Restarts

- All execution state is stored in PostgreSQL (the source of truth), not in memory.
- In-memory caches (if any) are treated as read-through and rebuilt from DB on restart.
- No execution state is held in the API process heap; restarts do not lose execution progress.

## Concurrency Summary

Only one transition may succeed for a given execution at a time. The combination of `FOR UPDATE SKIP LOCKED` (job claiming), optimistic `version` locking (state transitions), and terminal-state immutability ensures that concurrent cancel/complete/timeout/retry events cannot corrupt execution state.

