# Execution Architecture — Destination-Aware Egress Security (Day 36B)

## Current Architecture

### Network Isolation Layer
- Docker --internal network (pehub-exec-net, 10.99.0.0/16)
- No external gateway, no internet access from k6 container
- IPv6 disabled
- Only containers on same network can communicate

### Application-Level SSRF Validation
- ssrf-validator.ts: validates destination hostnames/IPs before execution
- redirect-validator.ts: validates redirect chains
- Wired into DockerK6Executor.prepare() and run()
- Limitation: k6 independently resolves DNS inside container

### What Is Enforced vs Not Enforced

| Control | Enforcement Layer | Status |
|---------|-------------------|--------|
| External internet access | Docker --internal network | Enforced |
| Cloud metadata (169.254.169.254) | Docker --internal network | Enforced |
| Private IP ranges (RFC 1918) | Docker --internal network | Enforced (outside network) |
| Approved internal target | Docker network + app validation | Enforced |
| DNS rebinding | NOT enforced | Gap |
| Redirect bypass | NOT enforced | Gap |
| Destination allowlist | App-level only (pre-execution) | Partially enforced |
| TLS verification | k6 default (enabled) | Enforced by k6 |

## Proposed Architecture: Egress Proxy (Option A)

### Design
1. Deploy local HTTP CONNECT proxy on Docker network
2. k6 configured via HTTP_PROXY/HTTPS_PROXY env vars
3. Proxy validates each request destination against SSRF rules
4. Proxy resolves DNS and validates every resolved IP
5. Proxy connects to validated address (no second DNS resolution)
6. Proxy validates redirect chains independently

### Network Topology
k6 container (no direct egress) -> HTTP_PROXY -> egress-proxy container -> validated destination or BLOCKED

### Failure Handling
- If proxy cannot start: execution fails with egress_proxy_unavailable
- If destination blocked: execution fails with egress_blocked reason
- No automatic retry for security initialization failures
- Containers cleaned up on failure

## Implementation Status: NOT IMPLEMENTED

This document proposes the architecture. Implementation requires:
1. Egress proxy implementation
2. Integration with DockerK6Executor
3. k6 proxy environment variable configuration
4. Destination validation in proxy
5. Comprehensive integration tests

## Current Enforcement Boundary

Until egress proxy is implemented, security boundary relies on:
1. Docker --internal network (blocks all external access)
2. Application-level SSRF validation (pre-execution, in worker)
3. k6 built-in TLS verification

What this does NOT protect against:
- DNS rebinding within internal network
- Redirects to other containers on same network
- Direct IP access within internal subnet

What this DOES protect against:
- All external internet access
- Cloud metadata endpoints
- Private IP ranges outside Docker network
- Host network access
- Docker socket access

## Recommendation

Implement egress proxy as separate milestone with dedicated implementation, tests, and verification.
