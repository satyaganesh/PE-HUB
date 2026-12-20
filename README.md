# Performance Engineering Hub (PE Hub)

Enterprise-grade Performance Testing and Engineering SaaS platform.

## Architecture
- Frontend: Next.js App Router, React, TypeScript, Tailwind, shadcn/ui
- Backend: NestJS modular monolith, Prisma, PostgreSQL, JWT auth
- Execution: k6 OSS (planned)
- AI: provider-independent (planned)

## Completed
- A1 Authentication: PASSED (31 tests)
- A2 RBAC: PASSED (35 tests)
- A3 Step 2.1 TenantAuthorizationService: PASSED (44 tests)
- A3 Step 2.2 Projects tenant isolation: PASSED
- A3 Step 2.3 Performance tenant isolation: PASSED (54 tests, 9 suites)
- A3 Step 2.4 HAR Module Tenant Isolation: PASSED (14 e2e tests)
- A3 Step 2.5 Scripts Module Tenant Isolation: PASSED (9 e2e tests)

## Day 24 (Complete — Design Only)
- Execution Architecture and Security Foundation: design docs created under docs/execution/. No execution engine, worker, queue, scheduler, or execution endpoints implemented.

## Day 25 (Complete — Implementation)
- Execution data model and submission API: PASSED (30 e2e tests).
  - Prisma models: Execution, ExecutionEvent, ExecutionArtifact; ExecutionStatus enum.
  - Migrations: 20261220090000_execution_data_model, 20261220091500_remove_workload_profile_version.
  - Endpoints: POST /executions (idempotent, returns 200 + X-Duplicate: true on duplicate, 201 on create), GET /executions/:id (tenant-isolated).
  - Idempotency: DB unique constraint on [organizationId, projectId, idempotencyKey]; same key + different payload → 409.
  - Immutable snapshot: SHA-256 content + request hash; snapshot stored as JSONB.

## Outstanding
- 41 npm audit vulnerabilities (non-blocking for dev) — outstanding dependency-security review item. Do not silently dismiss or make unrelated dependency upgrades during this checkpoint.

## Setup
- npm install
- Start Postgres: docker run -d --name pehub-postgres -e POSTGRES_PASSWORD=pehub -e POSTGRES_DB=pehub -p 5432:5432 postgres:16
- cd apps/api && npx prisma migrate deploy
- npm run dev (root)

## Tests
- cd apps/api && npm test
- Typecheck: npx tsc --noEmit
- Build: npm run build
