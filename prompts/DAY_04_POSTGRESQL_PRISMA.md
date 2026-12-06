# DAY 04 — Database and Prisma

## A. Day and Phase
Day 04 | Phase 1 | PostgreSQL, Prisma, initial database design, migrations.

## B. Context
Multi-tenant SaaS. Prisma ORM. Initial schema.

## C. Prerequisites
Day 03 backend; Postgres running (Docker).

## D. Scope
- Prisma setup, schema with User, Organization, Membership, Role.
- Migrations.
- Seed script (dev only).
- PrismaService in NestJS.

## E. Functional Requirements
- Migrate up/down.
- Seed creates admin user (dev).
- Tenant scoping fields (organizationId).

## F. Technical Implementation Guidance
- prisma/schema.prisma.
- src/prisma/prisma.service.ts.
- migration scripts in package.json.

## G. UI/UX Requirements
N/A.

## H. Security Requirements
- No plaintext passwords; hash with bcrypt/argon2.
- DB credentials from env.

## I. Testing Requirements
- Migration test on clean DB.

## J. Acceptance Criteria
- `prisma migrate dev` succeeds; seed works.

## K. Documentation
- docs/DATABASE.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
