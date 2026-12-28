# Observability — Day 38

## Overview

PE Hub exposes Prometheus-compatible metrics on the API service via `prom-client`. Distributed tracing is deferred; no OpenTelemetry SDK is initialized and no spans are exported.

## Components

### Prometheus Metrics Endpoint

- **Path:** `GET /metrics`
- **Format:** Prometheus text exposition format (via `prom-client`)
- **Content-Type:** `text/plain; version=0.0.4; charset=utf-8`
- **Authentication:** Protected by `JwtAuthGuard` — a valid Bearer JWT is required; unauthenticated requests return `401`
- **Default metrics:** `pehub_process_*` (process CPU, memory, heap, etc.)
- **Custom metrics:**
  - `pehub_http_requests_total` (labels: method, route, status_code) — Counter
  - `pehub_http_request_duration_seconds` (labels: method, route, status_code) — Histogram
  - `pehub_execution_terminal_transitions_total` (labels: status, executor_type) — Counter, process-local. Increments once per successful terminal transition (COMPLETED, FAILED, CANCELLED, TIMED_OUT) handled by THIS API instance. Not a durable global total. Resets on process restart.
  - `pehub_executions_active_global` — Gauge, PostgreSQL-derived. Authoritative count of executions in STARTING or RUNNING state, derived from `SELECT COUNT(*) FROM "Execution" WHERE status IN ('STARTING', 'RUNNING')` at scrape time. Same value on every API replica.
  - `pehub_execution_active_global_last_success_timestamp_seconds` — Gauge. Unix timestamp of the last successful PostgreSQL refresh. Zero means no successful refresh has occurred.
  - `pehub_execution_active_global_refresh_errors_total` — Counter. Total number of failed PostgreSQL refresh attempts. No sensitive labels.

## Query Plan (measured)

The `pehub_executions_active_global` gauge queries:

```sql
SELECT COUNT(*) FROM "Execution" WHERE status IN ('STARTING', 'RUNNING');
```

Supported by `Execution_status_idx` (btree on `status`, defined in `apps/api/prisma/schema.prisma:290`).

Measured EXPLAIN (ANALYZE, BUFFERS) with 10,000 rows (1,250 matching):

```
Index Only Scan using "Execution_status_idx" on "Execution"
  Index Cond: (status = ANY ('{STARTING,RUNNING}'::"ExecutionStatus"[]))
  Heap Fetches: 2500
  Buffers: shared hit=633
Planning Time: 0.184 ms
Execution Time: 0.966 ms
```

Notes:
- The planner chooses an **index-only scan** but still performs **heap fetches** (2,500 in this measurement) because PostgreSQL must consult the visibility map to determine tuple visibility.
- Execution time scales with the number of matching rows. With 0 rows, execution time is ~0.06 ms.
- For tables growing beyond ~100K rows, consider a partial index: `CREATE INDEX ON "Execution" (status) WHERE status IN ('STARTING', 'RUNNING')`.

## Multi-Replica Prometheus Guidance

- Every API replica executes the same query against the same PostgreSQL database and returns the identical `pehub_executions_active_global` value.
- **Do NOT sum** `pehub_executions_active_global` across replicas — each replica returns the same global count, so summing would multiply it.
- Use `max()` for cross-replica aggregation:
  ```promql
  max by (job) (pehub_executions_active_global)
  ```
- `pehub_execution_terminal_transitions_total` is process-local; summing across instances is valid for cluster-wide totals.
- Monitor freshness separately per replica using `pehub_execution_active_global_last_success_timestamp_seconds`.
- Do not interpret an unchanged active gauge as evidence of staleness — the gauge may legitimately remain at the same value if no executions changed state. Use the freshness timestamp and error counter instead.

## Recommended Prometheus Alerts

```yaml
groups:
  - name: pehub-observability
    rules:
      - alert: PehubExecutionActiveGlobalStale
        expr: time() - pehub_execution_active_global_last_success_timestamp_seconds > 300
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "PostgreSQL-derived execution active gauge is stale on {{ $labels.instance }}"
          description: "No successful refresh of pehub_executions_active_global for more than 5 minutes on {{ $labels.instance }}."

      - alert: PehubExecutionActiveGlobalRefreshErrors
        expr: increase(pehub_execution_active_global_refresh_errors_total[5m]) > 0
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "PostgreSQL refresh errors for execution active gauge on {{ $labels.instance }}"
          description: "pehub_execution_active_global_refresh_errors_total is increasing on {{ $labels.instance }}."

      - alert: PehubApiScrapeDown
        expr: up{job="pehub-api"} == 0
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "PE Hub API scrape target is down"
          description: "Prometheus cannot scrape the /metrics endpoint on {{ $labels.instance }}."
```

## Environment Variables

None specific to observability. Metrics are always available via `GET /metrics`.

## Usage

### Retrieving metrics

```bash
curl -H "Authorization: Bearer <JWT>" http://localhost:3001/metrics
```

## Testing

- `apps/api/test/observability.e2e-spec.ts` — Tests that /metrics requires auth and returns Prometheus text format with expected metric names
- `apps/api/test/execution-metrics.e2e-spec.ts` — PostgreSQL-backed tests for execution metric transitions, terminal counter semantics, retry/recovery behavior, and gauge freshness
- `apps/api/test/observability-http-metrics.e2e-spec.ts` — HTTP metric cardinality, route normalization, and status code counting

## Limitations

- Distributed tracing is deferred. No OpenTelemetry SDK is initialized, no spans are created or exported, and no trace pipeline exists.
- Metrics are not pushed to a remote Prometheus server; scrape the /metrics endpoint directly
- `pehub_executions_active_global` requires a database connection at scrape time; if PostgreSQL is unavailable, the previous gauge value is retained (stale) and an error counter is incremented
- `pehub_execution_terminal_transitions_total` is process-local and resets on process restart
- Lint: 4 pre-existing `no-useless-assignment` errors in `apps/api/src/execution/queue.service.ts` (confirmed present in Day 37 baseline commit `1314e01`)
