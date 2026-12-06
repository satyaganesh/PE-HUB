# DAY 27 — Isolated Docker-based k6 Execution Workers

## A. Day and Phase
Day 27 | Phase 4 | Isolated Docker-based k6 execution workers.

## B. Context
Worker container runs k6 with resource limits; streams logs/metrics.

## C. Prerequisites
Day 26.

## D. Scope
- Dockerfile for worker.
- Worker service consumes queue, runs k6, reports results.
- Resource limits (CPU/mem/time).

## E. Functional Requirements
- Worker executes k6 and stores summary.

## F. Technical Implementation Guidance
- apps/worker, docker-compose worker service.

## G. UI/UX Requirements
N/A.

## H. Security Requirements
- Isolated network, no host access, timeouts, CPU/mem caps, target allowlist.

## I. Testing Requirements
- Worker integration test (smoke k6 run).

## J. Acceptance Criteria
- k6 run executes in worker and stores metrics.

## K. Documentation
- docs/WORKERS.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
