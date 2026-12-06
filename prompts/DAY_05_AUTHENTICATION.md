# DAY 05 — Authentication

## A. Day and Phase
Day 05 | Phase 1 | Authentication, registration, login, session management.

## B. Context
JWT or session-based auth with refresh tokens. Secure password handling.

## C. Prerequisites
Day 04 DB schema User.

## D. Scope
- Register, login, logout, refresh token.
- Password hashing (argon2).
- JWT access + refresh (httpOnly cookie for refresh).
- Auth guards.
- Current user endpoint.

## E. Functional Requirements
- POST /auth/register, /auth/login, /auth/refresh, /auth/logout.
- GET /auth/me.
- Validation on inputs.
- Account lockout baseline (optional).

## F. Technical Implementation Guidance
- auth module, jwt strategy, guards, dto.
- Refresh token stored hashed in DB or Redis.

## G. UI/UX Requirements
- Login/register pages with validation, loading states, error messages.

## H. Security Requirements
- Argon2, httpOnly secure cookies, CSRF protection for cookie auth, rate limiting, no user enumeration.

## I. Testing Requirements
- Unit tests for auth service.
- E2E register/login flow.

## J. Acceptance Criteria
- User can register/login and access protected route.

## K. Documentation
- docs/AUTH.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
