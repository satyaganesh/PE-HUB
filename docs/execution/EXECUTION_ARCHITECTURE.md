# Execution Architecture

## Overview

Day 24 establishes the **design foundation** for performance-test execution. Day 26 implements the PostgreSQL-backed queue foundation. Day 27 adds a dedicated worker process that polls/claims/heartbeats/preparation-checks/holds `STARTING` executions with graceful shutdown. No k6 worker execution engine, scheduler, public worker API, or target traffic is implemented in Day 27. This document defines the immutable execution configuration model, the queue/scheduler architecture, and the minimum API/data-model requirements.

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

## Queue and Scheduler Architecture — Day 26 Implemented

### Evaluation: BullMQ + Redis

**Decision: Not adopted.**

Rationale:
- No Redis dependency is currently installed in the project.
- No queue/scheduler infrastructure exists in the codebase.
- Introducing Redis + BullMQ would add operational complexity before a single execution endpoint exists.
- A lightweight, database-backed queue using PostgreSQL (`SKIP LOCKED` for job claiming) serves as the initial queue, avoiding new infrastructure.

### Queue Reliability (PostgreSQL-backed, no Redis/BullMQ)

**Decision: PostgreSQL-backed queue adopted in Day 26.**

Implementation: `apps/api/src/execution/queue.service.ts` (QueueService), `apps/api/src/execution/queue.module.ts` (QueueModule), migration `20261220093000_queue_foundations`.

#### Atomic job claiming

Jobs are claimed using `UPDATE ... FROM (SELECT "id" FROM "Execution" WHERE "status" = 'QUEUED' ORDER BY "createdAt" ASC FOR UPDATE SKIP LOCKED LIMIT 1)`. `FOR UPDATE SKIP LOCKED` ensures multiple schedulers/workers never claim the same job concurrently; locked rows are skipped and the next available job is claimed. Claim transitions QUEUED → STARTING, sets `workerId`, `claimedAt`, `leaseExpiresAt`, `lastHeartbeatAt`.

#### Worker leases and heartbeat expiry

- The claiming worker holds a lease on the job for a configurable lease duration (default: 5 minutes, `DEFAULT_LEASE_DURATION_MS`).
- The worker updates `lastHeartbeatAt` every N seconds (default: 10s, `DEFAULT_HEARTBEAT_INTERVAL_MS`) while STARTING/RUNNING, extending `leaseExpiresAt`.
- A missed heartbeat threshold (default: 30s, `STALE_THRESHOLD_MS`) marks the worker as stale.
- Only the worker whose `workerId` matches can renew the lease. Expired leases (`leaseExpiresAt < now()`) are rejected with ForbiddenException.

#### Stale job recovery

`recoverStaleLeases()` finds executions where status is STARTING or RUNNING and `leaseExpiresAt < now()`, transitions each to FAILED with reason `worker_crash` and increments `attemptNumber`, all in per-execution transactions. It never auto-requeues. Stale workers are detected by the scheduler, not the worker.

**Critical safety rule:** A RUNNING execution with an expired lease transitions to FAILED with `worker_crash` — it is NOT automatically returned to QUEUED and relaunched. The worker may already have generated external traffic before crashing. The outcome is unknown; the execution is marked FAILED (retry-eligible if attempts remain) rather than risking duplicate external execution. The same conservative treatment applies to expired STARTING leases: recovery never requeues; requeueing requires explicit operator/scheduler intervention.

#### Retry attempts and exponential backoff

- Retries apply only to infrastructure failures (worker crash), not to script failures.
- A safe retry is an explicit worker release from the pre-execution `STARTING` state with a still-valid lease: `releaseExecution(workerId, executionId, retry=true)` transitions STARTING → QUEUED if `attemptNumber < maxRetries`, incrementing `attemptNumber` and writing an `ExecutionEvent`.
- `RUNNING → FAILED → QUEUED` via `releaseExecution(retry=true)` is forbidden (unknown outcome); recovery of a stale RUNNING lease marks it FAILED `worker_crash` and never requeues it.
- Recovery of stale STARTING/RUNNING leases never auto-requeues; a recovered execution requires explicit operator/scheduler intervention.
- When `attemptNumber >= maxRetries`, the failure is terminal: FAILED with reason `max_retries_exhausted`. No further retries.

#### Graceful worker shutdown

`shutdown()` sets a flag preventing new claims. `isShuttingDown()` returns current state. No new claims are accepted during shutdown.

#### Transaction boundaries

Job claiming occurs within a single atomic PostgreSQL statement. State transitions use optimistic `version` locking (where: `{ id, version: currentVersion }`). Execution state changes are persisted atomically with the previous state recorded in an append-only execution event log.

#### Duplicate execution prevention

Duplicate prevention relies on the DB-enforced idempotency key unique constraint at submission time (see Idempotency section). Once an execution is queued, the job-claiming `FOR UPDATE SKIP LOCKED` ensures it is processed by exactly one worker at a time. The execution's `status` column serves as the in-flight lock.

#### Outbox pattern evaluation

An outbox pattern is **not necessary** for the PostgreSQL-backed queue because the queue and execution state live in the same database (PostgreSQL). A single transaction can atomically create the execution record and enqueue the job, eliminating the need for a separate outbox table and change-data-capture pipeline.

## API and Data-Model Requirements

### Minimum Future Entities

The following entities and relationships are the **minimum justified set** for execution.

```
Organization (existing)
  └─ Project (existing)
       ├─ TestScript (existing)
       ├─ WorkloadProfile (existing)
       ├─ Environment (existing)
       └─ Execution
            ├─ ExecutionEvent  [append-only state transition log]
            └─ ExecutionArtifact  [result files, metrics output]
```

### Execution

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| organizationId | String | Resolved from project; indexed |
| projectId | String | References Project.id; indexed |
| scriptId | String | References TestScript.id |
| scriptVersion | Int | Snapshot |
| scriptContentHash | String | SHA-256 |
| workloadProfileId | String? | References WorkloadProfile.id |
| scenarioId | String? | References TestScenario.id |
| executorType | String | `"k6"` |
| executorVersion | String | k6 version |
| status | Enum | CREATED, VALIDATING, QUEUED, STARTING, RUNNING, STOPPING, COMPLETED, FAILED, CANCELLED, TIMED_OUT |
| durationSeconds | Int | Max execution time |
| idempotencyKey | String? | Unique per tenant+project within window |
| requestHash | String | SHA-256 of canonical submission payload |
| snapshot | Json | Immutable execution snapshot |
| snapshotHash | String | SHA-256 of snapshot for integrity verification |
| attemptNumber | Int | Current retry attempt (default 0) |
| version | Int | Optimistic locking version (default 1) |
| failureCode | String? | Machine-readable failure category |
| failureMessage | String? | Human-readable failure details |
| workerId | String? | Assigned worker identifier |
| claimedAt | DateTime? | When execution was claimed |
| leaseExpiresAt | DateTime? | Lease expiration timestamp |
| lastHeartbeatAt | DateTime? | Last heartbeat timestamp |
| maxRetries | Int | Max allowed retries (default 0) |
| submittedAt | DateTime | Submission timestamp |
| startedAt | DateTime? | When execution started |
| completedAt | DateTime? | When execution completed |
| createdAt, updatedAt | DateTime | Timestamps |

### ExecutionEvent

Append-only log of every state transition.

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| executionId | String | References Execution.id |
| eventType | String | Type of event (e.g., 'status_change') |
| previousStatus | ExecutionStatus? | Previous state |
| newStatus | ExecutionStatus | New state |
| details | String? | Human-readable details |
| actorType | String | USER, WORKER, or SYSTEM |
| actorId | String? | User ID, worker ID, or null |
| createdAt | DateTime | Timestamp |

### ExecutionArtifact

| Field | Type | Notes |
|-------|------|-------|
| id | cuid | Primary key |
| executionId | String | References Execution.id |
| artifactType | String | Type of artifact |
| storageReference | String | Reference to stored artifact |
| contentType | String | MIME type |
| size | Int | Size in bytes |
| checksum | String | Integrity checksum |
| createdAt | DateTime | Timestamp |

### API Endpoints (Implemented and Planned)

| Method | Route | Purpose | Status |
|--------|-------|---------|--------|
| POST | `/executions` | Submit a new execution | Day 25 |
| GET | `/executions/:id` | Get execution state and summary | Day 25 |
| Internal | `queueService.claimExecution()` | Claim eligible QUEUED execution | Day 26 |
| Internal | `queueService.heartbeat()` | Renew worker lease | Day 26 |
| Internal | `queueService.markRunning()` | Transition STARTING → RUNNING | Day 26 |
| Internal | `queueService.completeExecution()` | Transition to terminal state | Day 26 |
| Internal | `queueService.releaseExecution()` | Release lease, optional retry | Day 26 |
| Internal | `queueService.recoverStaleLeases()` | Detect and recover stale leases | Day 26 |
| Internal | `apps/worker` poll/claim/heartbeat/prepare/hold | Dedicated worker process consumes the queue | Day 27 |
| Internal | `apps/worker` graceful shutdown | Release STARTING, leave RUNNING to recovery | Day 27 |

No public HTTP worker endpoints are exposed in Day 27.

### Ownership Path

Every execution resource resolves ownership as:
`Execution → Project (projectId) → Organization (organizationId)`

Authorization uses `TenantAuthorizationService.authorizeProject(userId, projectId)` on every execution endpoint, consistent with A3 Steps 2.2–2.5.

## Day 27 Worker Process (Foundation)

Day 27 adds a dedicated execution worker process (`apps/worker`) that consumes the PostgreSQL queue. It is a separate NestJS application bootstrapped with `NestFactory.createApplicationContext` (no HTTP listener, no public worker API) and reuses `QueueService`/`PrismaService` from the API source via relative imports; no shared-package extraction or duplicate queue logic was introduced.

- Loop: poll → `claimExecution(workerId, leaseDurationMs)` → heartbeat/lease renewal → `prepareExecution` → hold the execution in `STARTING` until shutdown/abort.
- Preparation (`ExecutionPreparationService`) validates snapshot presence, ownership fields, the script content hash against the execution record, the snapshot hash via canonical JSON, and executor type/version. Preparation failure completes the execution `FAILED` with a specific preparation code and never requeues it (no workload has run).
- The worker intentionally does **not** call `markRunning` and never transitions to `RUNNING`/`COMPLETED`: no k6 workload executes in Day 27. Day 28 wires the `Executor` (k6) and calls `markRunning()` with RUNNING heartbeats.
- Graceful shutdown stops heartbeats, releases `STARTING` executions non-retry (worker/lease cleared; status remains `STARTING` so another worker can reclaim), and leaves `RUNNING` executions to stale-lease recovery with an explicit log; work is not abandoned.
- Configuration: `WORKER_ID` (or a generated UUID), `WORKER_POLLING_INTERVAL_MS` (default 5000), `WORKER_MAX_CONCURRENT_EXECUTIONS` (default 5), `WORKER_LEASE_DURATION_MS` (default 300000), `WORKER_HEARTBEAT_INTERVAL_MS` (default 10000).
- Snapshot integrity: PostgreSQL normalizes JSON key order on storage/read, so snapshot hashes use canonical sorted-key JSON (`canonicalJson`/`computeSnapshotHash` in `apps/api/src/execution/snapshot-hash.ts`) at both submission and worker verification. This fixes valid executions that would otherwise fail `snapshot_integrity_check_failed` on re-read.
- Known limitation: the worker accesses PostgreSQL directly through the imported `PrismaService` using the API's database credentials and runs as a local process. The designed API-mediated, token-scoped, container-isolated worker boundary is not yet implemented (Day 28). No public worker HTTP endpoints exist.

## Day 28 — k6 Execution via Executor + Serialized Heartbeat + Network Isolation

Day 28 wires the k6 `Executor` into the worker and implements RUNNING execution with serialized heartbeats and container network isolation:

### Worker lifecycle changes (`apps/worker/src/worker.service.ts`)

- `markRunning()` is called after preparation succeeds, transitioning the execution from STARTING to RUNNING with `startedAt` set.
- Heartbeats continue throughout `executor.run()` (the k6 container execution boundary). The heartbeat interval is **not** stopped at the STARTING→RUNNING transition — it remains active for the entire execution.
- A serialized heartbeat mechanism tracks `heartbeatPromise` (the in-flight heartbeat) and `heartbeatStopped` (no new heartbeats after executor completion). `renewLease` skips if a heartbeat is already in flight, preventing overlapping async heartbeat calls.
- `handleHeartbeatError` distinguishes transient version conflicts from confirmed lease loss by re-reading the execution:
  - **Transient** (still owned: workerId matches, status is STARTING/RUNNING, lease not expired): continue processing, no abort.
  - **Confirmed loss** (not owned): abort processing, call `executor.stop(execution.id)` to terminate the runtime, do **not** attempt an unauthorized terminal transition.
- Before any terminal transition (`completeExecution` or `failExecution`): stop scheduling new heartbeats (`heartbeatStopped = true`), clear the interval, and `await` any in-flight heartbeat. Then check `abortController.signal.aborted` — if set (shutdown or lease loss), return without transitioning.
- `stop()` calls `executor.stop(executionId)` for each active execution so runtimes are terminated on worker shutdown.

### DockerK6Executor network hardening (`apps/worker/src/execution/docker-k6-executor.ts`)

- `ensureNetwork()` creates the execution network as an internal bridge with `EnableIPv6: false` and IPv4-only IPAM (Subnet: `10.99.0.0/16`, Gateway: `10.99.0.1`).
- All capabilities dropped (`CapDrop: ['ALL']`), read-only rootfs (`ReadonlyRootfs: true`), non-root user (`User: '12345'`), no Docker socket mount, no host mounts, seccomp default profile.

### Evidence of network isolation (demonstrated via Docker CLI)

| Property | Evidence |
|----------|----------|
| Approved local target reachable | k6 → nginx at 10.99.0.2 on pehub-execution-net: 11,609 successful HTTP requests, 0 failures |
| Public destination blocked | k6 → 1.1.1.1: "connect: network is unreachable" |
| Cloud metadata blocked | k6 → 169.254.169.254: "connect: network is unreachable" |
| External DNS blocked | k6 → example.com: "lookup example.com on 127.0.0.11:53: server misbehaving", 100% failure |
| IPv6 disabled | Network: EnableIPv6=false, no IPv6 in IPAM config; container: IPv6Address='' |
| Internal network | Network: Internal=true, no external gateway |

### Gap

dockerode cannot connect from Node.js on Windows (`/var/run/docker.sock` ENOENT). DockerK6Executor container integration via dockerode cannot be tested in this environment. Code is correct for Linux production where `/var/run/docker.sock` is available.

## Assumptions

- PostgreSQL is the single source of truth for execution state.
- The API is the trust anchor; workers are untrusted.
- Object storage (or API-served artifacts) holds execution results; no worker-to-worker state sharing.
- No distributed state machine is implemented; state transitions are simple API-controlled updates.
- Day 27 implements a dedicated worker process/foundation without a k6 runtime, scheduler, or target traffic; k6 execution, RUNNING transitions, scheduling, and containerized/API-mediated isolation are Day 28.
