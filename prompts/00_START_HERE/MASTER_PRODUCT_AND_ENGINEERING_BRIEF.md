# Performance Engineering Hub (PE Hub) — Master Product and Engineering Brief

## 1. Product Vision
Performance Engineering Hub is an enterprise-grade Performance Testing and Engineering SaaS platform supporting the full performance engineering lifecycle: application understanding, test design, script generation, execution, analysis, reporting, and continuous governance.

## 2. Target Users
Individual performance engineers, QA teams, performance engineering teams, DevOps teams, developers, enterprise organizations.

## 3. Functional Modules
Module A Authentication/SaaS Foundation
Module B Project & Application Management
Module C Performance Strategy & Workload Modelling
Module D HAR Analysis & Script Generation
Module E Script Management
Module F Test Execution Engine
Module G Performance Analytics
Module H AI Performance Intelligence
Module I Reporting
Module J Governance & Integrations

## 4. Technology Stack
Frontend: Next.js App Router, React, TypeScript, Tailwind, shadcn/ui, charts.
Backend: NestJS modular monolith, TypeScript, REST + OpenAPI, PostgreSQL, Prisma, Redis+BullMQ where justified, RBAC, tenant isolation.
Execution: k6 OSS, Docker isolated workers, queue-based, resource limits, future distributed.
AI: provider-independent abstraction, external LLM adapters, optional Ollama, evidence-grounded.
Infra: GitHub, GitHub Actions, Docker Compose, AWS later, OpenTelemetry, Prometheus-compatible, structured logs, health checks, migrations.
Cost: open-source first, local dev, minimal paid services.

## 5. Architecture
Monorepo (apps/web, apps/api, packages/shared). NestJS modular monolith with domain modules. PostgreSQL multi-tenant with organization/project scoping. Redis+BullMQ for async jobs. k6 workers in Docker. Object storage abstraction for files. AI service isolated with evidence pipeline.

## 6. Data Model Overview
Core entities: User, Organization, Membership, Role, Project, Application, Environment, Service, Dependency, PerformanceObjective, SLA, SLO, WorkloadProfile, TestScenario, HARUpload, HARTransaction, CorrelationCandidate, TestData, TestScript, ScriptVersion, TestRun, ExecutionConfig, MetricSeries, Baseline, Regression, AIAnalysis, Report, AuditLog, Template, Integration, Quota.

## 7. Security Principles
Server-side tenant isolation, RBAC backend, secrets encrypted, no secrets in logs/reports/AI, untrusted input handling, SSRF/path traversal/injection protection, isolated k6 workers, target authorization, production overload safeguards, immutable runs/configs, audit logs, migrations, tests, evidence-grounded AI, human approval for destructive/external actions.

## 8. SaaS Design
Organization -> Project -> Application -> Environment hierarchy. Membership roles (owner, admin, member, viewer). Subscription-ready entitlements. Usage quotas and retention.

## 9. AI Architecture
Evidence model aggregates k6 summaries, time-series, thresholds, errors, percentiles, infra metrics, logs, previous runs. Provider abstraction. Prompts include only evidence, never secrets. Outputs distinguish observed facts vs hypotheses vs recommendations with confidence.

## 10. k6 Execution Architecture
API never runs k6. Queue (BullMQ) schedules. Docker worker pulls job, runs k6 with resource limits, streams logs/metrics, stores results. Immutable execution config snapshot. Cancellation, timeouts, target authorization.

## 11. Infrastructure Strategy
Local: Docker Compose (Postgres, Redis, MinIO, API, Web, worker). CI: GitHub Actions. Prod: AWS (ECS/Fargate, RDS, ElastiCache, S3) later, IaC (Terraform/CDK) low-cost.

## 12. Development Conventions
TypeScript strict, ESLint/Prettier, Prisma migrations, OpenAPI, tests per module, conventional commits, feature branches.

## 13. Global Acceptance Principles
Reliable end-to-end workflow over mock screens. Real data. No fake metrics in production. Tests pass. Security controls verified.
