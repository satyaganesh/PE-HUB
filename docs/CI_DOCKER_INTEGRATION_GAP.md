# Docker Integration Test Gap — Release Blocker

## Status: BLOCKED (not implemented)

## Problem

The existing `docker-k6-executor.spec.ts` tests use a mocked `dockerode` module. They do not validate actual Docker container execution. Specifically, the following behaviors are untested against a real Docker daemon:

- Container creation with security constraints (read-only rootfs, cap drop, seccomp, user, network mode)
- Network isolation (approved destinations reachable, public IPs blocked, metadata blocked)
- k6 script execution and summary artifact extraction
- Container cleanup (stop, kill, remove)
- Timeout enforcement and forced kill
- Seccomp fallback behavior on Docker Desktop

## Why Not Implemented

1. **Safety**: Exposing the Docker socket to untrusted PR code is a security risk. A workflow that runs real Docker containers on PR code could be exploited by malicious PRs to access the host system.
2. **Infrastructure**: Real container integration tests require a Docker daemon with network isolation, which adds complexity to the CI setup.
3. **Pinned image**: The k6 image (`grafana/k6@sha256:3d8e5c7f...`) must be pinned for reproducibility.
4. **Verification**: Cannot verify the integration test passes without a real GitHub Actions run.

## Proposed Design (for future implementation)

```yaml
# .github/workflows/docker-integration.yml
name: Docker Integration

on:
  push:
    branches: [main]
  # NOT triggered on pull_request to prevent untrusted code execution

jobs:
  docker-integration:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'npm'
      - run: npm ci
      - name: Start test HTTP target
        run: docker run -d --name test-target --network pehub-exec -p 8080:80 nginx:alpine
      - name: Create execution network
        run: docker network create --internal pehub-exec
      - name: Run Docker executor integration test
        working-directory: apps/worker
        env:
          DATABASE_URL: postgresql://postgres:pehub@localhost:5432/pehub_test?schema=public
          NODE_ENV: test
        run: npx jest test/docker-k6-executor.integration.spec.ts
      - name: Verify container cleanup
        run: |
          if docker ps -a --filter "name=pehub-k6" | grep -q pehub-k6; then
            echo "Container not cleaned up!"
            exit 1
          fi
      - name: Cleanup
        if: always()
        run: docker rm -f test-target; docker network rm pehub-exec
```

## Requirements for Implementation

1. A separate test file `docker-k6-executor.integration.spec.ts` that uses real dockerode (not mocked)
2. A local test HTTP target (e.g., nginx on an isolated Docker network)
3. Pinned k6 image digest
4. Container cleanup verification
5. Network isolation validation (public IP blocked, metadata blocked)
6. Trigger only on push to main (not PRs) for safety

## Impact

This is a **release blocker** for production deployment. The k6 execution path cannot be validated in CI without real Docker integration tests. Mocked tests provide unit-level coverage but do not guarantee the execution engine works correctly in a real container environment.
