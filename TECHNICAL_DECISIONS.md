# Technical Decisions
- npm workspaces instead of pnpm (pnpm not installed).
- NestJS 10, Next.js 16.
- Port 3001 for API.
- HAR tenant isolation: TenantAuthorizationService.authorizeProject(userId, projectId) resolves project→organization from DB and verifies membership; client-supplied orgId cross-checked against project.organizationId to prevent orgId confusion; never trust client-supplied orgId/projectId as proof of ownership.
- Scripts tenant isolation: POST /scripts/save requires userId from JWT context; TenantAuthorizationService.authorizeProject resolves project→organization and verifies membership before creating TestScript; client-supplied projectId is never trusted as proof of ownership. POST /scripts/generate is stateless (no persisted resource) and remains JWT-guarded only.
