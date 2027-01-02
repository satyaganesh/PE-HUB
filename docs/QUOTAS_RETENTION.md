# Quotas, Storage, and Retention

Day 40 adds per-organization execution quotas, storage quotas with a reconciled usage
counter, and automatic retention for finished executions and reports. All quotas and
retention settings are tenant-scoped and enforced by the API.

## Data model

- `OrganizationQuota` (one row per organization, created lazily on first use):
  - `monthlyExecutionLimit` (`Int?`, default 1000; `null` disables the execution quota)
  - `storageLimitBytes` (`BigInt?`, default 1 GiB; `null` disables the storage quota)
  - `storageUsedBytes` (`BigInt`, maintained counter)
  - `retentionDays` (`Int`, default 30)
- `RetentionRun` (audit row per cleanup): `scope` (`ORGANIZATION`, `GLOBAL`, or
  `UNATTRIBUTED`), `status` (`RUNNING`, `COMPLETED`, `COMPLETED_WITH_ERRORS`,
  `FAILED`, `ABANDONED`), organization-specific counts, freed bytes,
  physical-deletion counts, orphan counts, error messages, and start/end timestamps.
  `ORGANIZATION` runs require an `organizationId` and are returned by
  `GET /organizations/:id/usage`; `GLOBAL` runs have a null organization and
  contain only global orphan-reconciliation activity; `UNATTRIBUTED` runs preserve
  historical audit rows whose organization can no longer be recovered. Foreign key
  and indexes support organization history and stale-run recovery. A database CHECK
  constraint enforces that `ORGANIZATION` has a non-null `organizationId` while
  `GLOBAL` and `UNATTRIBUTED` have a null one.
- `ArtifactReservation` (durable storage lease): `state` (`PENDING`, `PUBLISHED`,
  `RELEASED`), `publishedAt`, `metadataDeletedAt`, and optional `leaseUntil`. A
  `PENDING` reservation is written before/around the file and is distinguishable from
  a genuinely orphaned file.
- `Execution.submittedAt` starts the monthly period. The period is the UTC calendar
  month; all executions created in the current month count, including pending
  executions that will run later.

The storage counter is authoritative for quota decisions but is reconciled against the
database on every usage read and recomputed during retention. `FileRecord.size` and
`ExecutionArtifact.size` are the two persistent storage components.

## Quota enforcement

### Execution quota

`POST /executions` opens a transaction that locks the `Organization` row
(`SELECT ... FOR UPDATE`) and calls `QuotasService.checkExecutionQuota`. The check
creates the default quota when missing and compares executions submitted in the current
UTC month against `monthlyExecutionLimit`. When the limit is reached the API returns
`403 Forbidden` with `Monthly execution quota exceeded` and no execution row is created.

The row lock serializes concurrent execution creations for the same organization.
Different organizations do not contend on the same lock.

### Atomic lazy initialization

`GET /organizations/:id/quota`, `GET /organizations/:id/usage`, and
`PATCH /organizations/:id/quota` all serialize initialization on the `Organization`
row. The lazy insert itself is also atomic:
`INSERT ... ON CONFLICT (organizationId) DO NOTHING`, followed by a re-read if the
insert did not claim the row. Concurrent first requests therefore produce exactly one
`OrganizationQuota` row; a losing insert does not fail. Updates are serialized by the
same organization lock and preserve normal patch semantics (last successful write
wins). Database failures are still propagated; a unique conflict during initialization
is resolved by re-reading, not turned into success.

Pending approvals are not executions and do not consume execution quota; only rows in
the `Execution` table count.

### Storage quota

`StorageService.save` and `saveArtifact` reserve storage in the same transaction that
writes the metadata/file. `reserveStorage` locks the organization, computes the actual
database usage (file records plus artifacts), takes the maximum of that value and the
stored counter, and rejects the write with `403 Forbidden` / `Storage quota exceeded`
when `effective + size > storageLimitBytes`. It then increments the counter by `size`.

`releaseStorage` decrements the counter when a file or artifact is removed. Retention
recomputes the counter from remaining rows instead of relying on deltas, so it repairs
drift as well as releases freed bytes. `GET /organizations/:id/usage` also recomputes
the counter from the database and persists the corrected value.

Uploads larger than the existing 10 MB request limit and artifacts larger than 1 MB
remain bounded by the existing service rules; the quota check is additional.

## Retention

`RetentionService.cleanupExpired` creates a separate audit run for every organization
it cleans. For organization-scoped cleanup it creates one `RetentionRun` with
`scope='ORGANIZATION'` and that organization's ID. For unscoped/scheduled cleanup it
creates an organization run for every eligible organization and then one
`RetentionRun` with `scope='GLOBAL'` and a null organization for global orphan
reconciliation. Global runs never contain organization cleanup counts and are never
returned by `GET /organizations/:id/usage`.

For each organization, in order:

1. Resolves the retention window from the organization quota (30 days default) or the
   `retentionDays` option.
2. Selects terminal executions (`COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`) older
   than the cutoff and excludes every execution referenced by any `Report`.
3. For each execution, in one database transaction:
   - deletes its `ExecutionArtifact` rows and the `Execution` row,
   - marks the matching `ArtifactReservation` rows with `metadataDeletedAt` (they remain
     as physical-deletion tombstones),
   - recomputes remaining storage from `FileRecord` and remaining `ExecutionArtifact`
     rows and writes it to `OrganizationQuota.storageUsedBytes`,
   - increments the run's committed `deletedExecutions`, metadata `deletedArtifacts`,
     and `freedBytes` counters.
4. After the transaction commits, deletes the artifact files and deletes their
   reservations. Successful physical deletions increment the run's
   `physicalDeletedArtifacts` and `physicalDeletedBytes`; failures are recorded and the
   reservation remains as a tombstone for a later run. `freedBytes` is quota/metadata
   bytes reclaimed by deleting metadata; `physicalDeletedBytes` is bytes actually
   removed from storage. A metadata commit with a physical failure therefore has
   `freedBytes > physicalDeletedBytes` and a recorded error.
5. Deletes old reports (older than the cutoff) after execution cleanup, incrementing
   `deletedReports` in the same transaction as each report deletion.
6. Completes pending physical deletions from earlier runs (reservations with
   `metadataDeletedAt` and no metadata), then releases stale unpublished reservations
   whose lease/expiry has passed. Releasing a stale `PENDING` reservation decrements
   quota and counts it as physical/quota recovery; it is not counted as an executed
   artifact deletion.
7. Organization-scoped unreserved orphan files are not attributed to an organization.
   Global orphan reconciliation (including unreserved files and stale temp files older
   than the write grace period) runs in the separate `GLOBAL` run.

The scheduler first attempts a PostgreSQL advisory lock for global cleanup. If another
API instance holds it, the tick skips. Otherwise it processes organizations
independently, each under its own per-organization advisory lock, then runs global
orphan reconciliation under the global lock. A failure for one organization is recorded
on that organization's run and does not abort the other organizations. A global run
never duplicates organization counts.

`RetentionRun` is updated with `COMPLETED` when there are no errors and
`COMPLETED_WITH_ERRORS` otherwise. Per-resource errors never abort cleanup of other
resources. Counts are committed incrementally with each successful metadata deletion,
so a crashed run preserves committed partial work.

### Stale RUNNING recovery

A `RUNNING` run is recoverable only when its cleanup lock is not held. The scheduler
calls `recoverStaleRuns` before cleanup: for each `RUNNING` run it attempts the same
per-organization advisory lock (or the global lock for a `GLOBAL` run). If the lock can
be acquired, no live cleanup owns it, so the run is marked `ABANDONED` with
`completedAt` and an error note while preserving its committed partial counts. If the
lock is held, the run is live and is not modified. Recovery only updates rows still in
`RUNNING`, so repeated recovery is idempotent. Crashed API processes release PostgreSQL
session locks when their connection closes, so a crashed run becomes recoverable without
an arbitrary age threshold; a live but stuck cleanup remains protected.

### Scheduler

`RetentionScheduler` runs `cleanupExpired` every 24 hours by default. It is disabled in
`NODE_ENV=test` unless explicitly enabled, and can be controlled with:

- `RETENTION_SCHEDULER_ENABLED` (`true`/`false`; default enabled outside tests)
- `RETENTION_SCHEDULER_INTERVAL_MS` (default 86400000, positive integer)

A single in-process active-run guard skips overlapping ticks within one instance.
Across API instances, `cleanupExpired()` takes a PostgreSQL session-level advisory lock
before any work and skips the tick if another instance holds it. Per-organization work
additionally takes a per-organization advisory lock, so two instances cannot process the
same organization concurrently. Locks are released in `finally` and automatically when
the session/connection dies, including after a crash. The scheduler also runs stale-run
recovery first. The timer is unref'd and shutdown clears it, waiting for an in-flight
cleanup to finish.

## Accounting definitions

- `deletedExecutions` / `deletedReports`: metadata rows deleted.
- `deletedArtifacts`: `ExecutionArtifact` metadata rows deleted.
- `freedBytes`: storage quota/database bytes reclaimed by metadata deletion or by
  releasing a stale unpublished reservation. It does not guarantee that the bytes were
  physically removed.
- `physicalDeletedArtifacts` / `physicalDeletedBytes`: artifact files physically removed
  from storage, including pending completions from earlier runs.
- `orphanArtifactsDeleted`: unreserved/global orphan files removed by a `GLOBAL` run.
  They are never attributed to an organization.
- A metadata commit before physical deletion can therefore show
  `freedBytes > physicalDeletedBytes` plus an error; the next run completes the physical
  deletion and updates the physical counters. Metadata deletion, physical deletion, and
  orphan reconciliation are distinct operations with distinct counters.
- `ArtifactReservation.state`: `PENDING` means bytes are reserved but metadata has not
  been published; `PUBLISHED` means metadata exists (or is being published);
  `RELEASED` means the reservation was released. Reconciliation uses
  `metadataDeletedAt`, lease/expiry, and metadata presence to decide whether a file is
  a valid pending artifact or a genuine orphan.

## Known limitations

- Global unreserved orphan accounting is infrastructure-level and is intentionally not
  attributed to any organization.
- Physical deletion that fails permanently leaves a tombstoned reservation and an
  orphan file; it is retried by later organization/global cleanup runs. The error is
  recorded on the run that first observed it.
- A live but indefinitely stuck cleanup holds its advisory lock and will not be
  marked abandoned; recovery is based on lock liveness, not an age threshold.

## API

All endpoints require a JWT and an organization membership. Quota reads are available to
any member; updates require `OWNER` or `ADMIN`.

- `GET /organizations/:id/quota` - quota settings and current counter.
- `PATCH /organizations/:id/quota` - update `monthlyExecutionLimit`,
  `storageLimitBytes`, or `retentionDays`. `null` clears a limit (unlimited);
  `retentionDays` must be at least 1.
- `GET /organizations/:id/usage` - usage plus retention status and estimated cost.

`GET /organizations/:id/usage` returns:

```json
{
  "organizationId": "…",
  "period": { "start": "…", "end": "…", "timezone": "UTC" },
  "executions": { "used": 0, "limit": 1000, "remaining": 1000, "percentage": 0 },
  "storage": { "usedBytes": 0, "limitBytes": 1073741824, "remainingBytes": 1073741824, "percentage": 0 },
  "retention": {
    "retentionDays": 30,
    "lastRun": null
  },
  "estimatedCost": {
    "currency": "USD",
    "executionCostUsd": 0,
    "storageCostUsd": 0,
    "totalCostUsd": 0,
    "estimated": true,
    "assumptions": [
      "Execution cost assumes USD 0.001 per execution run.",
      "Storage cost assumes USD 0.023 per GB-month of persisted artifact/file bytes.",
      "Values are estimates for planning and are not an actual cloud invoice."
    ]
  }
}
```

Cost figures are planning estimates only. Execution cost is `used * 0.001`; storage
cost is `usedBytes / 1e9 * 0.023`. They are not invoices.

## Web dashboard

The protected page
`apps/web/src/app/(app)/organizations/[orgId]/usage/page.tsx` calls the usage endpoint
and shows execution and storage usage bars, remaining amounts, retention days, the last
cleanup run (status and counts), and the estimated cost with an explicit `ESTIMATED`
label and the assumptions. The organization page links to it. The API client methods
are `getOrganizationQuota`, `updateOrganizationQuota`, and `getOrganizationUsage`
in `apps/web/src/lib/api.ts`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEFAULT_MONTHLY_EXECUTION_QUOTA` | `1000` | Default monthly execution limit for new quota rows |
| `DEFAULT_STORAGE_QUOTA_BYTES` | `1073741824` (1 GiB) | Default storage limit for new quota rows |
| `DEFAULT_RETENTION_DAYS` | `30` | Default retention window for new quota rows |
| `RETENTION_DAYS` | `30` | Fallback retention window when a quota has no value |
| `RETENTION_SCHEDULER_ENABLED` | enabled outside `test` | Enables the retention scheduler |
| `RETENTION_SCHEDULER_INTERVAL_MS` | `86400000` | Retention scheduler interval |

The monthly execution quota counts all executions in the UTC month, not only completed
runs. Storage usage counts file records and execution artifacts currently referenced in
the database; physical files without metadata are treated as orphans and removed by
reconciliation.

## Tests

- `apps/api/test/quota.e2e-spec.ts` - quota defaults, usage calculations, PATCH
  authorization/validation, 403 when exceeded, and concurrent creation behavior.
- `apps/api/test/retention.e2e-spec.ts` - expired cleanup, report protection, tenant
  isolation, idempotency, and rollback/retry when execution deletion fails.
- `apps/api/test/retention-remediation.e2e-spec.ts` - per-organization runs plus a
  separate global run, per-organization failure isolation, stale RUNNING lock-based
  recovery with preserved counts and idempotence, physical-deletion failure accounting
  and pending completion, global orphan accounting separation, and concurrent
  service-instance global cleanup exclusion.
- `apps/api/test/artifact-persistence.e2e-spec.ts` - artifact persistence, PENDING/PUBLISHED
  reservation states, reconciliation safety, stale pending cleanup, and storage counter
  behavior through `StorageService`.
- `apps/worker/test/worker.e2e-spec.ts` - worker Day 40 cases for metadata-failure cleanup,
  checksum mismatch cleanup, and PUBLISHED reservation/artifact survival through reconciliation.
- Web `usage/page.test.tsx` - dashboard rendering, labels, cost estimate, and retention
  display with mocked API responses.

Run API e2e tests with `DATABASE_URL` pointing at `pehub_test` and `NODE_ENV=test`
(the API jest global setup applies migrations to that database).