# DAY 06 — Organizations, Memberships, Invitations, Roles, Permissions

## A. Day and Phase
Day 06 | Phase 1 | Organizations, memberships, invitations, roles, permissions.

## B. Context
Multi-tenant org scoping. RBAC roles: owner, admin, member, viewer.

## C. Prerequisites
Day 05 auth.

## D. Scope
- Organization CRUD (create, list, update).
- Membership management.
- Invitations by email with token.
- Role assignment.
- Permission guards (org-level).
- Tenant isolation middleware/filter.

## E. Functional Requirements
- Create org, invite member, accept invitation, change role, remove member.
- All queries scoped by organizationId.
- Permission checks server-side.

## F. Technical Implementation Guidance
- organizations, memberships, invitations modules.
- Guards: OrgMemberGuard, RolesGuard.
- Decorators: @Roles, @OrgId.

## G. UI/UX Requirements
- Org settings page, members list, invite dialog, role badges.

## H. Security Requirements
- Tenant isolation enforced server-side; no cross-org access; invitation tokens single-use/expiring; audit log sensitive actions.

## I. Testing Requirements
- Cross-tenant access tests (must fail).
- Role permission tests.

## J. Acceptance Criteria
- Multi-org isolation verified by tests.

## K. Documentation
- docs/MULTI_TENANCY.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
