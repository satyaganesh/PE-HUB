# DAY 01 — Repository Foundation

## A. Day and Phase
- Day: 01
- Phase: 1 — Foundation and SaaS Core
- Feature: Repository inspection, architecture decisions, project setup, monorepo foundation
- Business objective: Establish a clean, scalable monorepo scaffold for PE Hub with documented architecture and developer workflow.

## B. Context
PE Hub is an enterprise SaaS performance engineering platform (see MASTER_PRODUCT_AND_ENGINEERING_BRIEF.md). Today we establish the repository foundation only. No business features yet.

## C. Prerequisites
- Empty or new repository at project root.
- If existing files present, inspect first; do not overwrite unrelated work.
- Verify git status before changes.

## D. Scope
- Monorepo with apps/web, apps/api, packages/shared.
- Root tooling: pnpm workspaces, TypeScript, ESLint, Prettier, Husky (optional), .env.example.
- Docker Compose for local Postgres + Redis (optional MinIO).
- README with setup instructions.
- Architecture decision records (ADRs) documenting stack choices.

## E. Functional Requirements
- `pnpm install` succeeds.
- `pnpm dev` starts web + api (or documented scripts).
- Web shows placeholder landing page.
- API exposes `/health` returning 200.
- Shared package exports a common type.

## F. Technical Implementation Guidance
- apps/web: Next.js 14+ App Router, TypeScript, Tailwind.
- apps/api: NestJS, TypeScript.
- packages/shared: tsconfig + types.
- Root package.json workspaces.
- .gitignore, .env.example.
- docker-compose.yml with postgres:16, redis:7.

## G. UI/UX Requirements
- Minimal landing page with product name and theme toggle placeholder.

## H. Security Requirements
- No secrets committed; .env.example only placeholders.
- .gitignore excludes .env, node_modules, dist.

## I. Testing Requirements
- API health endpoint test (supertest).
- Web builds (`next build`).

## J. Acceptance Criteria
- `pnpm install` and `pnpm build` succeed.
- `/health` returns 200.
- Docker Compose starts Postgres + Redis.

## K. Documentation
- README.md with setup.
- docs/ARCHITECTURE.md.

## L. Git and Repository Discipline
Inspect git status, preserve unrelated changes, review diff, no destructive ops, no commit unless requested, report changed files.

## M. Final Completion Report
Report implemented, files created/modified, DB changes, APIs, tests, security, limitations, verification steps, next-day prerequisites, suggested commit message. STOP after completion.
