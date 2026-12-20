# Implementation Log
- Day01: Monorepo scaffold (apps/web Next.js, apps/api NestJS, packages/shared). npm install. Builds pass.
- Day02: Next.js app shell baseline.
- A3 Step 2.4: HAR Module Tenant Isolation — secured POST /har/uploads and POST /har/parse with TenantAuthorizationService.authorizeProject(userId, projectId); client-supplied orgId validated against project's organizationId; added TenantModule import to HarModule; added test/har-tenant-isolation.e2e-spec.ts (14 tests).
- A3 Step 2.5: Scripts Module Tenant Isolation — secured POST /scripts/save with TenantAuthorizationService.authorizeProject(userId, projectId); derive userId from JWT req.user.sub; added TenantModule import to ScriptsModule; added test/scripts-tenant-isolation.e2e-spec.ts (9 tests). POST /scripts/generate is stateless (no DB resource) and remains JWT-guarded.
