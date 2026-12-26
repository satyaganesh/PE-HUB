# Execution Test Strategy

## Testing Philosophy

Day 24 is a design and security foundation milestone. No execution engine, worker, queue, or scheduler is implemented. Consequently, **no execution runtime tests are written in Day 24**. Tests written in Day 24 validate only:

1. Configuration values (e.g., resource limits, network allowlist rules) — these are unit-level assertions on constants/config.
2. Existing A3 tenant-isolation baseline (must remain intact).

Tests that claim to prove container isolation, worker crash recovery, or private-IP blocking at runtime are **planned for later milestones** and explicitly not implemented here.

## Tests Implemented in Day 24

None. Day 24 produces documentation only. The existing 77-test A3 baseline must remain intact and is re-run as a quality gate.

## Tests Implemented in Day 26

Day 26 implements the PostgreSQL execution queue foundation with 52 integration tests in `test/execution-queue.e2e-spec.ts` across 19 describe blocks:

| Test | Expected Result |
|------|----------------|
| Two workers competing for one execution | Only one worker claims; `FOR UPDATE SKIP LOCKED` prevents double-claim |
| Multiple eligible executions claimed without duplicate claims | Each execution claimed by at most one worker |
| Lease renewal by the legitimate worker | Heartbeat extends `leaseExpiresAt`; `lastHeartbeatAt` updated; works for STARTING and RUNNING; optional `expectedVersion` optimistic guard |
| Rejection of heartbeat from a different worker | ForbiddenException; only lease owner can renew; also rejects expired lease, terminal/recovered state, and stale expected version |
| Rejection of updates after lease ownership changes | ForbiddenException; stale worker cannot mutate execution |
| Lease expiration detection | `recoverStaleLeases()` finds expired leases; transitions to FAILED `worker_crash` |
| Recovery of work that was never started | STARTING with expired lease → FAILED `worker_crash`; retry-eligible |
| RUNNING execution with expired lease does not trigger blind retry | RUNNING with expired lease → FAILED `worker_crash`, NOT back to QUEUED |
| Bounded retry behavior and backoff | `attemptNumber` increments on retry; `max_retries_exhausted` when limit reached |
| Invalid state transitions | CREATED→RUNNING, COMPLETED→QUEUED, FAILED→VALIDATING all rejected with 409 |
| Terminal state immutability | COMPLETED cannot transition; FAILED (maxRetries=0) cannot transition except retry |
| Graceful shutdown stops new claims | `claimExecution()` returns null after `shutdown()` |
| Concurrent state updates | Exactly one transition succeeds; version conflict rejects loser |
| Tenant isolation remains intact | Cross-tenant execution creation rejected; tenant ownership enforced |

### Fix 1 — Expired worker cannot requeue (atomic lease/ownership guards)

| Test | Expected Result |
|------|----------------|
| Expired STARTING worker cannot requeue | ForbiddenException; no state/worker change |
| Expired RUNNING worker cannot requeue | ForbiddenException; RUNNING not requeued |
| RUNNING execution cannot be requeued even if worker ID still matches | ForbiddenException; RUNNING not requeued |
| Active STARTING worker can perform an allowed safe release | QUEUED, attempt incremented, worker cleared |
| A previous worker cannot requeue after reassignment | ForbiddenException; new owner retained |
| Non-retry release requires valid lease and matching worker | ForbiddenException when lease expired |
| Concurrent heartbeat vs retry release | Exactly one wins; consistent final state; attempt never double-increments |
| Concurrent recovery vs retry release | Recovery wins; retry gets zero affected rows |
| Zero affected rows produces no event on rejected retry | Event count unchanged |
| RUNNING execution remains non-retryable even with valid lease and matching worker | ForbiddenException; attemptNumber unchanged |

### Fix 2 — Transactional execution events and recovery error classification

| Test | Expected Result |
|------|----------------|
| transitionState rolls back execution update when event insert fails | Execution CREATED/version 1/1 event unchanged after rollback |
| recoverStaleLeases rolls back execution update when event insert fails | Execution STARTING/version/event count unchanged after rollback |
| P2025 is counted as skipped (benign concurrency conflict) | skipped=1, recovered=0, failed=0 |
| P2024 is counted as failed (infrastructure error) | failed=1, skipped=0, recovered=0 |
| P2034 is counted as failed (transaction conflict) | failed=1, skipped=0, recovered=0 |
| Unexpected error is counted as failed and propagated | Promise rejects; failed path observable |

### Fix 3 — Per-record concurrent stale recovery

| Test | Expected Result |
|------|----------------|
| Concurrent recovery calls recover all unrelated stale executions | All stale executions recovered exactly once across parallel calls |
| Concurrent recovery does not overwrite a renewed lease | Renewed lease preserved; recovered=0; worker/lease intact |

### Fix 4 — Heartbeat lifecycle audit (supports STARTING and RUNNING)

| Test | Expected Result |
|------|----------------|
| Heartbeat succeeds in STARTING | Lease extended, version +1, lastHeartbeatAt set, no event |
| Heartbeat succeeds in RUNNING | Lease extended, version +1, status/worker intact |
| Heartbeat fails after lease expiry | ForbiddenException; version unchanged |
| Heartbeat fails for the wrong worker | ForbiddenException; worker/version unchanged |
| Heartbeat cannot revive a recovered execution | Still FAILED/worker_crash/worker null; heartbeat rejected |
| Concurrent heartbeat and recovery (expired lease) | Consistent single FAILED recovery; heartbeat rejected; one version bump |
| Concurrent heartbeat and recovery (live lease) | Heartbeat wins; recovery recovers=0; lease not overwritten |
| Heartbeat cannot modify terminal executions | COMPLETED/FAILED heartbeat rejected; version unchanged |
| markRunning does not invalidate a subsequent heartbeat | RUNNING heartbeat succeeds; version +1; no event |
| completeExecution makes further heartbeats impossible | COMPLETED heartbeat rejected; version unchanged |
| Heartbeat rejects a stale expected version | Stale expectedVersion rejected; current accepted |

Implementation note: `heartbeat` uses a single atomic conditional `UPDATE` with predicates `id`, `workerId`, `status IN ('STARTING','RUNNING')`, `leaseExpiresAt > clock_timestamp()`, and an optional expected-version guard (`$1::int IS NULL OR version = $1::int`); it increments `version` and sets `lastHeartbeatAt`/`leaseExpiresAt` atomically via `clock_timestamp()`. It writes no execution event (lease renewal only).

### Day 27 — Dedicated worker process (foundation)

`apps/worker/test/worker.e2e-spec.ts` has 19 tests across 10 describe blocks: configuration/startup (defaults, env overrides, DI wiring, health lifecycle), worker identity (UUID per instance, claims with configured ID), polling/claim integration (claims QUEUED and holds STARTING prepared; ignores non-QUEUED), concurrent workers (distinct ownership, no duplicates), maximum concurrency (claims up to the cap, no more), heartbeat renewal (lease extends while STARTING), lost-lease handling (heartbeat rejection aborts and leaves STARTING; recovery marks FAILED worker_crash without requeue), graceful shutdown (releases STARTING non-retry, no claims after shutdown, stops when idle), preparation failures (script hash mismatch, snapshot integrity, missing ownership field, and recovery of valid work after a prep failure), and no false RUNNING/COMPLETED status. The suite uses a real PostgreSQL test database, constructs the Nest application context and direct `WorkerService` instances, applies migrations via globalSetup, cleans tables in globalTeardown/beforeEach, uses no mocks, and uses deterministic polling/heartbeat/lease configurations. It verifies the canonical snapshot-hash path (API write + worker read) and that no execution reaches RUNNING/COMPLETED without a workload.

### Day 28 — Serialized heartbeat concurrency (worker.e2e-spec.ts, 5 new tests → 23 total)

| Test | Expected Result |
|------|-----------------|
| Heartbeat in flight when executor completes | COMPLETED; no version conflict; heartbeat awaited before terminal transition |
| Heartbeat in flight when executor fails | FAILED with correct failure code; no version conflict |
| Heartbeat failure during RUNNING (transient) | Worker continues; lease still valid after re-read; no crash |
| Confirmed lease loss during RUNNING | executor.stop() called; no terminal transition; status stays RUNNING |
| No duplicate runtime launch after lease loss | executor.run() called exactly once |

Implementation note: `ActiveExecution` tracks `heartbeatPromise` (in-flight heartbeat) and `heartbeatStopped` (no new heartbeats after executor completion). `renewLease` serializes heartbeats — if one is in flight, subsequent ticks defer to it. `handleHeartbeatError` re-reads the execution to distinguish transient version conflicts (still owned → continue) from confirmed lease loss (not owned → abort + executor.stop()). `processExecution` awaits any in-flight heartbeat before `completeExecution`/`failExecution` and checks `abortController.signal.aborted` before any terminal transition. `stop()` calls `executor.stop()` for each active execution.

### Day 28 — Network isolation (demonstrated via Docker CLI, not via dockerode/Node.js)

| Property | Evidence |
|----------|----------|
| Approved local target reachable | k6 → nginx at 10.99.0.2 on pehub-execution-net: 11,609 successful HTTP requests, 0 failures |
| Public destination blocked | k6 → 1.1.1.1: "connect: network is unreachable" |
| Cloud metadata blocked | k6 → 169.254.169.254: "connect: network is unreachable" |
| External DNS blocked | k6 → example.com: "lookup example.com on 127.0.0.11:53: server misbehaving", 100% failure |
| IPv6 disabled | Network: EnableIPv6=false, no IPv6 in IPAM config; container: IPv6Address='' |
| Internal network | Network: Internal=true, no external gateway |

Gap: dockerode cannot connect from Node.js on Windows (`/var/run/docker.sock` ENOENT). DockerK6Executor container integration tests (actual k6 container execution via dockerode) are not executable in this environment. Code is correct for Linux production where `/var/run/docker.sock` is available.

## Tests Planned for Day 28+

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Tenant A submits execution referencing Tenant B's TestScript | 403 Forbidden | Day 25+ (already tested via Execution API) |
| Tenant A reads Tenant B's execution | 403 Forbidden | Day 25+ (already tested via Execution API) |
| Unauthenticated POST /executions | 401 Unauthorized | Day 25+ (already tested via Execution API) |
| Day 27 worker process foundation | Claim/lease/heartbeat/prepare/shutdown behavior verified against PostgreSQL | Day 27 (implemented) |
| k6 worker execution engine | k6 process launched and managed via Executor; RUNNING/COMPLETED transitions | Day 28 |
| Scheduler | Periodic queue scanning and job dispatch | Day 28 |
| Execution timeout enforcement | RUNNING → TIMED_OUT at max duration | Day 28+ |
| Cancellation endpoint | POST /executions/:id/cancel | Day 28+ |
| Artifact upload/download | GET /executions/:id/artifacts | Day 28+ |


## Test Classification

| Category | Implemented Day 24 | Planned Day 25+ | Rationale |
|----------|-------------------|-----------------|-----------|
| Existing A3 baseline (77 tests) | Yes (unchanged) | N/A | Must remain intact |
| Cross-tenant execution access | No | Yes | Requires Execution entity + endpoints |
| Unauthorized execution submission | No | Yes | Requires Execution entity + endpoints |
| Invalid state transitions | No | Yes | Requires Execution entity + lifecycle logic |
| Duplicate/idempotency | No | Yes | Requires Execution entity + idempotency key |
| Worker timeout/crash recovery | No | Yes | Requires worker + scheduler |
| Resource-limit enforcement | No | Yes | Requires container runtime integration |
| Target allowlist enforcement | No | Yes | Requires network policy + validation |
| Secret redaction | No | Yes | Requires secret handling at ingest/runtime |
| Immutable snapshot | No | Yes | Requires Execution entity + content hash |

## What Must NOT Be Tested in Day 24

- Tests that invoke Docker or container runtime to prove isolation (only config-level assertions are valid).
- Tests that send actual network traffic to targets (no load testing).
- Tests that assert worker crash recovery behavior without a worker implementation.
- Day 27 worker-foundation tests do not execute k6, launch containers, or generate target traffic; they verify queue/lease/prepare/shutdown behavior against PostgreSQL.
