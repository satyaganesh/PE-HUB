# Execution Architecture

## Overview

Day 24 establishes the **design foundation** for performance-test execution. No execution engine, worker, queue, or scheduler is implemented in this checkpoint. This document defines the immutable execution configuration model, the queue/scheduler architecture evaluation, and the minimum API/data-model requirements for future implementation.

All execution resources inherit the A3 tenant-isolation pattern: every execution resource has an `organizationId` → `Project` → `Organization` ownership path resolved from the database, never client-supplied.

## Immutable Execution Configuration

An execution must capture an immutable snapshot of every input that affects its result, so a run never silently changes because the underlying script, workload profile, or environment is edited later.

### Configuration Snapshot Fields

| Field | Source | Immutability Mechanism |
|-------|--------|------------------------|
| `organizationId` | Resolved from DB via `authorizeProject` | Copied into execution record at submission |
| `projectId` | Resolved from DB via `authorizeProject` | Copied into execution record at submission |
| `scriptId` | TestScript ID | Copied into execution record |
| `scriptVersion` | TestScript.version at submission | Copied into execution record |
| `scriptContentHash` | SHA-256 of TestScript.content | Stored in execution record; verified before dispatch |
| `workloadProfileId` | WorkloadProfile ID | Copied into execution record |
| `workloadProfileVersion` | WorkloadProfile version field | Copied into execution record |
| `executorType` | `"k6"` | Copied into execution record |
| `executorVersion` | k6 version string | Copied into execution record |
| `durationSeconds` | Client-specified, validated | Copied into execution record |
| `loadProfile` | WorkloadProfile parameters (virtualUsers, arrivalRate, etc.) | Copied into execution record |
| `targetEnvironmentId` | Environment ID | Copied into execution record |
| `approvedDestinations` | Environment.baseUrl validated against allowlist | Stored as array in execution record |
| `thresholds` | PerformanceRequirement thresholds | Copied into execution record |
| `secretReferences` | Secret reference IDs (not values) | Stored as reference IDs only |
| `secretVersions` | Secret version/digest at submission | Stored alongside each reference ID to detect rotation |

### What Is NOT Stored in the Snapshot

- Plaintext secrets, API keys, tokens, or passwords.
- Secret values in any form.
- Mutable references that could change after submission (e.g., a live pointer to TestScript.content is replaced by `scriptContentHash`; a live pointer to WorkloadProfile parameters is replaced by the copied `loadProfile`).

### Secret Rotation and Deletion Behavior

The snapshot stores **secret reference IDs and their versions/digests**, never secret values.

- **Secret rotated after submission:** The execution continues to reference the version captured at submission. The worker resolves the secret version at execution time; if the secrets manager cannot serve the captured version, the execution transitions to FAILED with reason `secret_version_unavailable`. It is **not** silently re-bound to the new secret value, because that would change the execution inputs and break reproducibility.
- **Secret deleted after submission:** Same behavior — the execution fails with `secret_version_unavailable` rather than using a different or missing secret. The audit trail (snapshot + event log) records which secret version was referenced.
- **Reproducibility:** A re-run of the same execution uses the same snapshot (same script hash, same workload version, same secret references/versions), producing the same inputs. Rotating or deleting a secret does not alter a historical execution's snapshot; it only affects whether the worker can resolve the referenced version at execution time.

### Secret Handling

- Secrets are never stored in plaintext in execution snapshots.
- Secrets are never included in ordinary execution logs.
- If secret injection is ever required, it occurs via secret reference IDs resolved at execution time through a secrets manager, never embedded in the execution record.

## Idempotency and Concurrent Submission

### Idempotency key scope
The idempotency key is scoped to `(tenantId, projectId, idempotencyKey)`. Two executions in different tenants or different projects may legitimately reuse the same key without collision.

### Database uniqueness constraint
A unique constraint is enforced at the database level on `(organizationId, projectId, idempotencyKey)` with a partial/indexed condition for non-null keys. Application-level checks alone are **insufficient**; the DB constraint is the authoritative guard against duplicates.

### Request payload hashing
The submission payload (scriptId, workloadProfileId, durationSeconds, approvedDestinations, thresholds, etc.) is hashed (SHA-256) and stored alongside the idempotency key. This enables detection of the "same key, different payload" case.

### Behavior for concurrent requests using the same key
Concurrent submissions presenting the same idempotency key serialize on the DB unique constraint. The first request to insert wins and creates the execution. Concurrent losers receive the existing execution record (HTTP 200 with the prior record) and header `X-Duplicate: true`, rather than creating a duplicate execution.

### Behavior when the same key is reused with a different payload
If the same idempotency key is submitted with a different payload hash, the request is rejected with HTTP 409 Conflict and reason `idempotency_key_conflict`. The key is bound to its first payload; callers must use a new key for a different execution.

### Key retention and expiry
Idempotency keys are retained for a configurable window (default: 24 hours) per `(tenantId, projectId)`. Keys older than the window may be purged; after expiry, the same key may legitimately be used for a new execution.

### Retry after failed submission
A submission that failed before reaching a terminal state (e.g., validation error, queue capacity 429) may be retried with the same idempotency key. Because no execution record was created (or it was rolled back), the retry is treated as a fresh submission within the key's retention window. A submission that reached a terminal state is not "failed" — it is COMPLETED/FAILED/CANCELLED/TIMED_OUT — and resubmission with the same key returns the existing terminal execution as a duplicate.

## Queue and Scheduler Architecture

### Evaluation: BullMQ + Redis

**Decision: Not adopted in Day 24.**

Rationale:
- No Redis dependency is currently installed in the project.
- No queue/scheduler infrastructure exists in the codebase.
- Introducing Redis + BullMQ would add operational complexity (Redis deployment, connection management, worker processes) before a single execution endpoint exists.
- The task explicitly states: "Do not introduce Redis/BullMQ dependencies merely because they are in the original product vision. Justify the choice."

**Recommended approach for Day 24 design:** A lightweight, database-backed queue using PostgreSQL (`SKIP LOCKED` for job claiming) can serve as the initial queue, avoiding new infrastructure. Migration to BullMQ/Redis should be re-evaluated once execution volume justifies it (high concurrency, delayed jobs, priority scheduling).

### Queue Reliability (PostgreSQL-backed, no Redis/BullMQ)

**Decision: Not adopted in Day 24.** BullMQ + Redis is not introduced; no Redis dependency exists and no queue/scheduler infrastructure exists in the codebase. The following is the design for the initial PostgreSQL-backed queue, to be implemented in Day 25+. Migration to BullMQ/Redis should be re-evaluated once execution volume justifies it (high concurrency, delayed jobs, priority scheduling).

#### Atomic job claiming
Jobs are claimed using `UPDATE ... SET state = 'STARTING', claimed_by = $worker_id, claimed_at = now() WHERE id = $job_id AND state = 'QUEUED' AND ... FOR UPDATE SKIP LOCKED`. `FOR UPDATE SKIP LOCKED` ensures multiple schedulers/workers never claim the same job concurrently; locked rows are skipped and the next available job is claimed.

#### Worker leases and heartbeat expiry
- The claiming worker holds a lease on the job for a configurable lease duration (default: 5 minutes).
- The worker updates `last_heartbeat_at` on the execution record every N seconds (default: 10s) while RUNNING.
- A missed heartbeat threshold (default: 30s = 3 missed beats) marks the worker as stale.
- On lease expiry without a fresh heartbeat, the job is eligible to be reclaimed by another worker (reclaim transition: STARTING/RUNNING → FAILED with reason `worker_crash`, retry-eligible if attempts remain).

#### Stale job recovery
Executions assigned to a stale worker transition RUNNING → FAILED with reason `worker_crash` and are eligible for retry (if retry count remains). Stale worker containers are reaped; their ephemeral storage is cleaned. The scheduler, not the worker, owns stale-job detection.

#### Retry attempts and exponential backoff
- Retries apply only to infrastructure failures (worker crash, container start failure, secret version unavailable due to transient secrets-manager error), not to script failures (non-zero k6 exit).
- Max retry count is configurable per execution (default: 0; recommended max: 2).
- Each retry increments `attempt_number`, resets the lease, and re-queues the job with exponential backoff (base delay configurable, e.g., 2s, 4s, 8s).
- Script failures are never retried automatically; the user must resubmit.

#### Maximum retry policy
When `retryCount >= maxRetries` and the execution still fails, the terminal state is FAILED with reason `max_retries_exhausted`. No further retries are attempted.

#### Graceful worker shutdown
On shutdown signal, the worker finishes the current execution or transitions it to STOPPING; no mid-k6 kill unless the execution timeout is reached. The worker acknowledges shutdown completion before exiting. Unclaimed QUEUED jobs are unaffected; claimed-but-not-started jobs are released back to QUEUED on graceful shutdown.

#### Transaction boundaries
- Job claiming, state transition, and heartbeat updates each occur within a single database transaction.
- Execution state changes are persisted atomically with the previous state recorded in an append-only execution event log.
- The API submission transaction (create execution + insert idempotency key) is a single transaction; on failure it rolls back entirely.

#### Crash between claiming a job and starting execution
If the worker crashes after claiming (state = STARTING) but before starting execution (state ≠ RUNNING), the lease expires after the heartbeat threshold. The scheduler reclaims the job: STARTING → FAILED with reason `worker_crash`, retry-eligible.

#### Crash after execution finishes but before completion is persisted
If k6 finishes (exit code 0) but the worker crashes before persisting COMPLETED, the lease expires. The scheduler sees the execution in STARTING or RUNNING (last known state) with an expired lease and transitions it to FAILED with reason `worker_crash`. Because results were not persisted, the execution is treated as not successfully completed and is retry-eligible. There is a small window where a finished-but-unpersisted execution is misclassified as failed; this is accepted as a trade-off for availability, and idempotency keys prevent duplicate submissions from compounding the issue.

#### Duplicate execution prevention
Duplicate prevention relies on the DB-enforced idempotency key unique constraint at submission time (see Idempotency section). Once an execution is queued, the job-claiming `FOR UPDATE SKIP LOCKED` ensures it is processed by exactly one worker at a time. There is no separate dedup table for in-flight jobs; the execution's `state` column serves as the in-flight lock.

#### Outbox pattern evaluation
An outbox pattern is **not necessary** for Day 25's initial PostgreSQL-backed queue because the queue and execution state live in the same database (PostgreSQL). A single transaction can atomically create the execution record and enqueue the job, eliminating the need for a separate outbox table and change-data-capture pipeline. If the architecture later splits the queue into a separate database or service (e.g., migrating to BullMQ/Redis), the outbox pattern should be re-evaluated at that point.


## API and Data-Model Requirements

### Minimum Future Entities

The following entities and relationships are the **minimum justified set** for execution. No speculative models or migrations are created in Day 24.

```
Organization (existing)
  └─ Project (existing)
       ├─ TestScript (existing)
       ├─ WorkloadProfile (existing)
       ├─ Environment (existing)
       └─ Execution (NEW)
            ├─ ExecutionEvent (NEW)  [append-only state transition log]
            └─ ExecutionArtifact (NEW)  [result files, metrics output]
```

### Execution (NEW)

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| organizationId | String | Resolved from project; indexed |
| projectId | String | References Project.id; indexed |
| scriptId | String | References TestScript.id |
| scriptVersion | Int | Snapshot |
| scriptContentHash | String | SHA-256 |
| workloadProfileId | String | References WorkloadProfile.id |
| executorType | String | `"k6"` |
| executorVersion | String | k6 version |
| state | Enum | CREATED, VALIDATING, QUEUED, STARTING, RUNNING, STOPPING, COMPLETED, FAILED, CANCELLED, TIMED_OUT |
| durationSeconds | Int | Max execution time |
| idempotencyKey | String? | Unique per tenant+project within window |
| approvedDestinations | String[] | Validated target URLs |
| createdByUserId | String | References User.id |
| createdAt, updatedAt | DateTime | |
| startedAt, completedAt | DateTime? | Timestamps |
| retryCount | Int | Current attempt |
| maxRetries | Int | Max allowed |
| failureReason | String? | Machine-readable failure category |
| failureMessage | String? | Human-readable details |
| workerId | String? | Assigned worker identifier |
| lastHeartbeatAt | DateTime? | For crash detection |

### ExecutionEvent (NEW)

Append-only log of every state transition.

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| executionId | String | References Execution.id |
| fromState | Enum? | Previous state |
| toState | Enum | New state |
| reason | String? | Machine-readable transition reason |
| actor | String? | User ID, worker ID, or "system" |
| createdAt | DateTime | |

### ExecutionArtifact (NEW)

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| executionId | String | References Execution.id |
| kind | String | `"metrics"`, `"log"`, `"report"`, `"trace"` |
| storageKey | String | Reference to object storage (not file path) |
| sizeBytes | Int | |
| createdAt | DateTime | |

### API Endpoints (Future, Not Implemented in Day 24)

| Method | Route | Purpose |
|--------|-------|---------|
| POST | `/executions` | Submit a new execution (CREATED → VALIDATING) |
| GET | `/executions/:id` | Get execution state and summary |
| GET | `/executions` | List executions for tenant/project (with filters) |
| POST | `/executions/:id/cancel` | Request cancellation |
| GET | `/executions/:id/artifacts` | List artifacts |
| GET | `/executions/:id/events` | Get state transition history |

### Ownership Path

Every execution resource resolves ownership as:
`Execution → Project (projectId) → Organization (organizationId)`

Authorization uses `TenantAuthorizationService.authorizeProject(userId, projectId)` on every execution endpoint, consistent with A3 Steps 2.2–2.5.

## Assumptions

- PostgreSQL is the single source of truth for execution state.
- The API is the trust anchor; workers are untrusted.
- Object storage (or API-served artifacts) holds execution results; no worker-to-worker state sharing.
- No distributed state machine is implemented in Day 24; state transitions are simple API-controlled updates.
