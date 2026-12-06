# DAY 08 — Project Management, Application Registration, Environments

## A. Day and Phase
Day 08 | Phase 1 | Project management, application registration, environments.

## B. Context
Project -> Application -> Environment hierarchy.

## C. Prerequisites
Day 06.

## D. Scope
- Project CRUD.
- Application registration (name, base URL, description).
- Environment (dev/staging/prod) with base URL overrides.
- Project membership scoping.

## E. Functional Requirements
- Create/list/update/delete projects.
- Register apps under project.
- Add environments.
- Target authorization flag (authorized for load testing).

## F. Technical Implementation Guidance
- projects, applications, environments modules and entities.
- TargetAuthorization entity.

## G. UI/UX Requirements
- Project list, project detail tabs, app/env forms.

## H. Security Requirements
- Store base URLs validated; SSRF protection for any URL usage; target authorization required before testing.

## I. Testing Requirements
- CRUD tests, authorization tests.

## J. Acceptance Criteria
- Full project/app/env CRUD works.

## K. Documentation
- docs/PROJECTS.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
