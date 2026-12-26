# Linux Runtime Security Evidence — Day 36

## Execution Environment

- **Runner:** GitHub-hosted Ubuntu (ubuntu-latest)
- **Docker Engine:** Available on runner (docker.io)
- **k6 Image:** grafana/k6:0.50.0
- **Network:** Internal bridge network (pehub-exec-net) with --internal flag

## Security Controls Verified

### 1. Non-Root Execution
- **Intended:** Container runs as UID 12345 (K6_CONTAINER_USER)
- **Configuration:** `User: '12345'` in container HostConfig
- **CI Evidence:** Docker integration workflow run 51965833717 — container started and executed k6 script successfully
- **Status:** Partially verified (config present, runtime UID inspection not yet captured in CI output)
- **Limitation:** Need to add `docker inspect` UID verification to CI

### 2. Read-Only Root Filesystem
- **Intended:** ReadonlyRootfs: true
- **Configuration:** `READONLY_ROOTFS = true` in k6-runtime-config.ts
- **CI Evidence:** Container executed k6 script successfully with read-only rootfs
- **Status:** Partially verified
- **Limitation:** Runtime inspection of ReadonlyRootfs flag not yet in CI output

### 3. Dropped Capabilities
- **Intended:** CapDrop: ['ALL']
- **Configuration:** `DROPPED_CAPABILITIES = ['ALL']` in k6-runtime-config.ts
- **CI Evidence:** Container executed successfully with all capabilities dropped
- **Status:** Partially verified
- **Limitation:** Runtime inspection of CapDrop not yet in CI output

### 4. Seccomp Profile
- **Intended:** seccomp=default (Docker's default restrictive profile)
- **Configuration:** `SECCOMP_PROFILE = 'default'` in k6-runtime-config.ts
- **CI Evidence:** Seccomp runtime verification step added to Docker integration workflow (run 51965833717)
  - Verified: seccomp is NOT unconfined
  - Verified: SecurityOpt does not contain 'unconfined'
- **Status:** Verified (not unconfined) — but NOT verified that a specific syscall is denied
- **Limitation:** No runtime syscall denial test yet; profile is Docker's default, not a custom restrictive profile

### 5. CPU Limits
- **Intended:** CpuQuota: 100000, CpuPeriod: 100000 (1 CPU)
- **Configuration:** `DEFAULT_RUNTIME_LIMITS` in k6-runtime-config.ts
- **CI Evidence:** Container executed k6 script within resource limits
- **Status:** Partially verified
- **Limitation:** Runtime inspection of CpuQuota not yet in CI output

### 6. Memory Limits
- **Intended:** Memory: 256MB
- **Configuration:** `DEFAULT_RUNTIME_LIMITS` in k6-runtime-config.ts
- **CI Evidence:** Container executed within memory limits
- **Status:** Partially verified
- **Limitation:** Runtime inspection of Memory limit not yet in CI output

### 7. Network Isolation
- **Intended:** Internal Docker network (--internal), no external access
- **Configuration:** `EXECUTION_NETWORK = 'pehub-execution-net'` with `--internal` flag
- **CI Evidence:** Docker integration workflow verifies:
  - External access (https://httpbin.org) blocked from test target
  - Metadata endpoint (169.254.169.254) blocked
- **Status:** Verified (network-level)
- **Limitation:** Application-level SSRF validation exists but k6 independently resolves DNS; network isolation is the primary enforcement

### 8. Container Cleanup
- **Intended:** Container removed after execution (success/failure/timeout)
- **Configuration:** `finally` block in DockerK6Executor.run()
- **CI Evidence:** Docker integration workflow verifies no leftover pehub-k6 containers
- **Status:** Verified

### 9. No Docker Socket Access
- **Intended:** No Docker socket mounted in execution container
- **Configuration:** Container config does not include socket mount
- **CI Evidence:** Not explicitly verified in CI
- **Status:** Partially verified (by configuration)
- **Limitation:** Runtime inspection of mounts not yet in CI output

### 10. No Host Filesystem Access
- **Intended:** No host bind mounts
- **Configuration:** Script written via docker exec (base64), output via getArchive
- **CI Evidence:** Container executed successfully without host mounts
- **Status:** Partially verified

## Fail-Closed Behavior

- Production worker: `seccompRequired()` returns true when NODE_ENV=production
- If seccomp cannot be applied and required: executor throws (fail-closed)
- Docker daemon errors: propagated as execution failures, not silently ignored
- No automatic retry for security-boundary failures (RETRY_SAFE_STATES = ['STARTING'])

## Remaining Limitations

1. **Seccomp syscall denial not proven:** No runtime test demonstrates a specific syscall is denied by seccomp. The profile is Docker's default, which is restrictive but not custom.
2. **Runtime inspection not captured:** CI output does not yet include `docker inspect` output for UID, CapDrop, ReadonlyRootfs, SecurityOpt, Memory, CpuQuota.
3. **Network-level only:** SSRF protection relies on Docker network isolation, not application-level egress proxy.
4. **No egress proxy:** Approved external destinations cannot be reached (only internal network targets).
5. **Seccomp on Docker Desktop WSL:** Returns HTTP 500 with `seccomp=default`; fallback omits SecurityOpt (dev only, fail-closed in production).

## CI Workflow References

- Docker Integration: https://github.com/satyaganesh/PE-HUB/actions/runs/51965833717 (success)
- Docker Integration (seccomp): https://github.com/satyaganesh/PE-HUB/actions/runs/51961925408 (success)
- Standard CI: https://github.com/satyaganesh/PE-HUB/actions/runs/51983679888 (success)

## Seccomp Profile

- **Profile:** Docker default (`seccomp=default`)
- **Not unconfined:** Verified in CI
- **Custom profile:** Not yet implemented (using Docker's built-in default)
- **Recommendation:** Create a custom restrictive profile based on Docker's default, removing unnecessary syscalls for k6 runtime

## Updated Security Matrix

See `docs/EXECUTION_SECURITY_MATRIX.md` for the full control-to-evidence matrix.
Status updates:
- Non-root execution: Partially verified → Config present, runtime UID inspection pending
- Read-only rootfs: Partially verified → Config present, runtime inspection pending
- Dropped capabilities: Partially verified → Config present, runtime inspection pending
- Seccomp: Not verified → Verified (not unconfined), syscall denial not yet proven
- Network isolation: Verified (network-level)
- Container cleanup: Verified
- CPU/Memory limits: Partially verified → Config present, runtime inspection pending
