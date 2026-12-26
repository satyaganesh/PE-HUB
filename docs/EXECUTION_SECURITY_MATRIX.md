# Execution Security Control-to-Evidence Matrix

| # | Control | Expected Behavior | Implementation | Test Method | Evidence | Status |
|---|---------|-------------------|----------------|-------------|----------|--------|
| 1 | Non-root execution | Container runs as UID 1000 | k6-runtime-config.ts K6_CONTAINER_USER | Inspect HostConfig.User | Config defines user; runtime unverified | Partially verified |
| 2 | Read-only rootfs | Root filesystem read-only | k6-runtime-config.ts READONLY_ROOTFS | Inspect HostConfig.ReadonlyRootfs | Config defines flag; runtime unverified | Partially verified |
| 3 | Dropped capabilities | CapDrop: ALL | k6-runtime-config.ts DROPPED_CAPABILITIES | Inspect HostConfig.CapDrop | Config defines list; runtime unverified | Partially verified |
| 4 | Seccomp | Default profile applied | k6-runtime-config.ts SECCOMP_PROFILE | Inspect HostConfig.SecurityOpt | NOT verified - Docker Desktop WSL returns HTTP 500; fallback omits SecurityOpt | Not verified |
| 5 | Network isolation | Internal network, no external access | k6-runtime-config.ts EXECUTION_NETWORK | Docker integration test | --internal flag in CI workflow; not yet run | Partially verified |
| 6 | Private IP blocking | RFC1918/CGNAT/link-local/loopback blocked | Threat model T-03 | Unit tests | Documented; app-level validation not implemented in executor | Not verified |
| 7 | Metadata blocking | 169.254.169.254 unreachable | Threat model T-04 | Docker integration test | --internal network blocks external by design | Partially verified |
| 8 | Redirect/DNS rebinding | Redirects to private IPs blocked | Threat model T-03 | Integration test | Documented; not implemented | Not verified |
| 9 | CPU limits | Container CPU quota enforced | k6-runtime-config.ts DEFAULT_RUNTIME_LIMITS | Docker integration test | Config defines limits; runtime unverified | Partially verified |
| 10 | Memory limits | Container memory limit enforced | k6-runtime-config.ts DEFAULT_RUNTIME_LIMITS | Docker integration test | Config defines limits; runtime unverified | Partially verified |
| 11 | Timeout enforcement | Execution killed after duration | worker.service.ts executionTimeoutMs | Integration test | Implemented; not tested with real container | Partially verified |
| 12 | Forced termination | executor.stop() has 15s timeout | executor.interface.ts TerminationResult | Unit tests | Implemented and tested | Partially verified |
| 13 | Unknown termination | execution_termination_unknown never retries | queue.service.ts RETRY_SAFE_STATES | API integration tests | Implemented and verified | Verified |
| 14 | Artifact tenant isolation | Artifacts only accessible by owner | execution controller authorizeProject() | E2E tenant tests | 173 API tests pass | Verified |
| 15 | Container cleanup (success) | Container removed after success | Docker executor finally block | Docker integration test | Implemented; runtime unverified | Partially verified |
| 16 | Container cleanup (failure) | Container removed after failure | Docker executor finally block | Docker integration test | Implemented; runtime unverified | Partially verified |
| 17 | Docker socket isolation | No socket mount in container | Container config | Docker integration test | Config does not mount socket; runtime unverified | Partially verified |

## Summary
- Verified: 2 (unknown termination, artifact tenant isolation)
- Partially verified: 12
- Not verified: 3 (seccomp, private IP blocking, redirect/DNS rebinding)

## Blockers
- Seccomp: Docker Desktop WSL returns HTTP 500; requires Linux CI runtime evidence
- Private IP blocking: Application-level validation not implemented
- Redirect/DNS rebinding: Not implemented
- Docker integration: Workflow created; pending first run
