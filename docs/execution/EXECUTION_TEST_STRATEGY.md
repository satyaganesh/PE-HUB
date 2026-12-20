# Execution Test Strategy

## Testing Philosophy

Day 24 is a design and security foundation milestone. No execution engine, worker, queue, or scheduler is implemented. Consequently, **no execution runtime tests are written in Day 24**. Tests written in Day 24 validate only:

1. Configuration values (e.g., resource limits, network allowlist rules) — these are unit-level assertions on constants/config.
2. Existing A3 tenant-isolation baseline (must remain intact).

Tests that claim to prove container isolation, worker crash recovery, or private-IP blocking at runtime are **planned for later milestones** and explicitly not implemented here.

## Tests Implemented in Day 24

None. Day 24 produces documentation only. The existing 77-test A3 baseline must remain intact and is re-run as a quality gate.

## Tests Planned for Day 25+

### Cross-tenant Execution Access

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Tenant A submits execution referencing Tenant B's TestScript | 403 Forbidden | Day 25+ |
| Tenant A reads Tenant B's execution | 403 Forbidden | Day 25+ |
| Tenant A cancels Tenant B's execution | 403 Forbidden | Day 25+ |

### Unauthorized Execution Submission

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Unauthenticated POST /executions | 401 Unauthorized | Day 25+ |
| Execution with nonexistent projectId | 404 Not Found | Day 25+ |
| Execution with client-supplied orgId that does not own project | 403 Forbidden | Day 25+ |

### Invalid Execution State Transitions

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Transition COMPLETED → QUEUED | 409 Conflict | Day 25+ |
| Transition CREATED → RUNNING | 409 Conflict | Day 25+ |
| Cancel already-terminal execution | 409 Conflict or 200 (idempotent) | Day 25+ |

### Duplicate Submission and Idempotency

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Same idempotency_key submitted twice | Returns existing execution; X-Duplicate header | Day 25+ |
| Same idempotency_key across tenants | Treated as distinct (no cross-tenant collision) | Day 25+ |

### Worker Timeout and Crash Recovery

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Execution exceeds max duration | TIMED_OUT; worker killed | Day 25+ |
| Worker heartbeat missed (stale) | Execution → FAILED with `worker_crash`; retry eligible | Day 25+ |
| Worker container fails to start | Execution → FAILED; retry eligible | Day 25+ |

### Lifecycle Concurrency

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Concurrent cancel and complete on RUNNING | Exactly one terminal state wins; loser gets 409 | Day 25+ |
| Cancel racing with worker crash | STOPPING takes precedence → CANCELLED | Day 25+ |
| Invalid transition (e.g., COMPLETED → QUEUED) | 409 `transition_not_allowed` | Day 25+ |
| Optimistic version conflict on concurrent transition | Loser gets 409 `version_conflict` | Day 25+ |
| Cancel already-terminal execution | 200 idempotent; no state change | Day 25+ |
| Timeout exceeded | RUNNING → TIMED_OUT; terminal | Day 25+ |

### Resource-Limit Enforcement

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| CPU limit enforced | Container cannot exceed allocated CPU | Day 25+ |
| Memory limit enforced | OOM kill if exceeded | Day 25+ |
| Execution duration cap | Hard kill at max duration | Day 25+ |
| Per-tenant concurrency quota exceeded | 429 Too Many Requests | Day 25+ |

### Target Allowlist Enforcement

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Script targets non-allowlisted URL | Validation fails; execution not queued | Day 25+ |
| Script targets private IP (RFC 1918) | Network blocked at runtime | Day 25+ |
| Script targets 169.254.169.254 (metadata) | Network blocked at runtime | Day 25+ |

### Secret Redaction

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| HAR with API key in headers | Key redacted in stored parsedJson/logs | Day 25+ |
| Script containing token | Token redacted in execution output | Day 25+ |
| Execution snapshot | No plaintext secret values | Day 25+ |

### Immutable Execution Snapshot

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Edit TestScript after submission | Execution still references original scriptContentHash | Day 25+ |
| Edit WorkloadProfile after submission | Execution still references original parameters | Day 25+ |
| Re-run execution | Same inputs produce same snapshot | Day 25+ |

### Secret Rotation and Deletion

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Secret rotated after submission | Execution references captured version; FAILED with `secret_version_unavailable` if version not servable | Day 25+ |
| Secret deleted after submission | Execution FAILED with `secret_version_unavailable`; snapshot unchanged | Day 25+ |
| Execution snapshot contains no plaintext secret values | Secret fields contain only reference IDs + versions/digests | Day 25+ |

### Idempotency and Concurrent Submission

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Same idempotency_key submitted twice (same payload) | Returns existing execution; X-Duplicate header | Day 25+ |
| Same idempotency_key across tenants | Treated as distinct (no cross-tenant collision) | Day 25+ |
| Same idempotency_key with different payload | 409 Conflict `idempotency_key_conflict` | Day 25+ |
| Concurrent submissions with same key | Exactly one execution created; losers get X-Duplicate | Day 25+ |
| Failed submission retried with same key | Treated as fresh submission within retention window | Day 25+ |
| Idempotency key expired | Key may be reused for a new execution | Day 25+ |

### Queue Reliability

| Test | Expected Result | Milestone |
|------|----------------|-----------|
| Job claimed via FOR UPDATE SKIP LOCKED | No double-claim by concurrent workers | Day 25+ |
| Worker heartbeat missed (stale) | Execution → FAILED with `worker_crash`; retry eligible | Day 25+ |
| Worker crash between claim and start | STARTING → FAILED `worker_crash`; retry eligible | Day 25+ |
| Worker crash after finish before persist | Treated as failed; retry eligible | Day 25+ |
| Max retries exhausted | Terminal FAILED `max_retries_exhausted` | Day 25+ |
| Exponential backoff applied | Retry delays increase (2s, 4s, 8s...) | Day 25+ |
| Graceful worker shutdown | Current execution finishes or STOPPING; no mid-k6 kill | Day 25+ |
| Outbox not needed (single DB) | Atomic submission transaction | Day 25+ |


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
