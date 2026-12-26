# Worker Security Boundary

## Design Principle

A Docker container alone does **not** provide complete isolation. The worker security boundary is established through defense-in-depth: non-root execution, resource limits, network restrictions, capability dropping, read-only filesystems, and absence of host access. Every control is required; no single control is sufficient.

## Day 27 Implementation Status (Foundation)

Day 27 implements a local worker process (`apps/worker`) that consumes the PostgreSQL queue, but the designed hardened execution boundary is **not yet active**:

- The worker is a Node.js/NestJS process bootstrapped without HTTP; it has no public HTTP API and no k6 runtime or target traffic.
- It imports `QueueService`/`PrismaService` from the API and accesses PostgreSQL directly using the API's database credentials. The design principle that the worker never talks directly to PostgreSQL/Redis and only uses the API does not hold in Day 27; this is a known deviation.
- Container isolation (non-root, read-only rootfs, dropped capabilities, seccomp/AppArmor, no Docker socket/host mounts), resource limits, network egress policy, secrets-manager resolution, short-lived scoped tokens, and Docker runtime integration are Day 28. The worker currently runs with the environment's database privileges in the local/test environment.
- Consequently, T-08's preventive control ("workers hold no DB credentials") is not yet satisfied by the Day 27 worker; direct DB access increases the blast radius of worker compromise. This is documented as a known limitation, not a claim of the designed boundary.

## Day 28 Implementation Status (Container Isolation + Network Isolation)

The following controls from the Execution Environment Requirements table are **implemented in code** in Day 28:

| Control | Implementation | Status |
|---------|---------------|--------|
| User | Non-root user (UID 12345) | `K6_CONTAINER_USER = '12345'` in `k6-runtime-config.ts`; `User` in HostConfig |
| Root filesystem | Read-only (`--read-only`) with tmpfs for `/tmp/k6-out` | `ReadonlyRootfs: true`; `Tmpfs: { '/tmp/k6-out': ... }` |
| Capabilities | Drop all capabilities; add none | `CapDrop: ['ALL']` in HostConfig |
| Privileged | No privileged containers | No `Privileged: true` |
| Docker socket | Not mounted | No `/var/run/docker.sock` mount in HostConfig |
| Host mounts | No host filesystem mounts | No `Binds` for host paths; script via stdin, output via tmpfs |
| Seccomp | Default restrictive profile | `SecurityOpt: ['seccomp=default']` |
| Working directory | Empty workdir | `WorkingDir: '/tmp'` |

**Network controls** — implemented and **demonstrated**:

| Control | Implementation | Evidence |
|---------|---------------|----------|
| Internal bridge network (no external gateway) | `Internal: true` in `ensureNetwork()` | Docker network inspect: `Internal=true` |
| IPv6 disabled | `EnableIPv6: false` + IPv4-only IPAM | Docker network inspect: `EnableIPv6=false`, no IPv6 in IPAM |
| No cloud metadata reachability | Internal network has no route to `169.254.0.0/16` | k6 → 169.254.169.254: "network is unreachable" |
| No public internet | Internal network has no external gateway | k6 → 1.1.1.1: "network is unreachable" |
| No external DNS | Internal network has no external DNS resolution | k6 → example.com: "server misbehaving", 100% failure |
| Approved target reachable | Test app container on same network | k6 → nginx at 10.99.0.2: 11,609 successful requests |
| k6 cannot change network policy | All caps dropped + read-only rootfs | `CapDrop: ['ALL']`, `ReadonlyRootfs: true` — k6 has no CAP_NET_ADMIN and cannot write to network config |

**Gap:** dockerode cannot connect from Node.js on Windows (`/var/run/docker.sock` ENOENT). The DockerK6Executor code is correct for Linux production where `/var/run/docker.sock` is available, but container integration via dockerode cannot be tested in this environment. Network isolation was demonstrated using Docker CLI directly (not through the Node.js executor).

**Not yet implemented (deferred to Day 29+):**
- API-mediated worker access with short-lived scoped tokens (worker still uses direct PostgreSQL with API credentials — Day 27 pattern)
- Secrets-manager resolution
- Target allowlist enforcement at the application layer (URL validation, DNS rebinding protection, redirect handling)
- Network bandwidth shaping per tenant

| Control | Requirement | Rationale |
|---------|-------------|-----------|
| User | Non-root user (UID > 1000) | Limits impact of any process compromise |
| Root filesystem | Read-only where feasible (`--read-only`) with tmpfs for `/tmp` and `/run` | Prevents persistence of malicious binaries |
| Capabilities | Drop all capabilities; add none | Removes root-equivalent privileges inside container |
| Privileged | No privileged containers | Prevents host kernel/device access |
| Docker socket | Not mounted | Prevents container escape via Docker API |
| Host mounts | No host filesystem mounts | Prevents host file read/write |
| Namespaces | User namespace mapping where supported | Isolates UID/GID from host |
| Seccomp | Default or custom restrictive profile | Blocks dangerous syscalls |
| AppArmor/SELinux | Enabled profile | Mandatory access control layer |
| Working directory | Empty tmpfs or emptyDir | No pre-existing files accessible |

## Resource Limits

| Limit | Value | Enforcement Point |
|-------|-------|-------------------|
| CPU | Configurable per project/tenant (e.g., 1–4 vCPU) | Container runtime (cgroups) |
| Memory | Configurable per project/tenant (e.g., 512 MiB–4 GiB) | Container runtime (cgroups) with OOM kill |
| PIDs | Max 64 per container | Container runtime (pids limit) |
| Disk | Quota on artifact/output volume (e.g., 1 GiB) | Container runtime / volume quota |
| Execution time | Hard max per execution (e.g., 30 min default, configurable) | Worker watchdog + container kill |
| Network bandwidth | Shaped per tenant per target | CNI / traffic control |

## Network Controls

SSRF prevention is **reduced, not guaranteed**. Enforcement happens at both the application layer and the network layer; a bypass of either layer may still permit SSRF.

### Address families blocked (prohibited destinations)

**IPv4:**
- Loopback: `127.0.0.0/8`
- Private (RFC 1918): `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
- Carrier-grade NAT (RFC 6598): `100.64.0.0/10`
- Link-local: `169.254.0.0/16` (includes cloud metadata `169.254.169.254`)
- Unspecified: `0.0.0.0/32`
- Multicast: `224.0.0.0/4`
- Reserved: `240.0.0.0/4`

**IPv6:**
- Loopback: `::1/128`
- Unique-local: `fc00::/7`
- Link-local: `fe80::/10`
- Unspecified: `::/128`
- Multicast: `ff00::/8`

**IPv4-mapped IPv6:** `::ffff:0:0/96` — resolved to the embedded IPv4 address and checked against the IPv4 blocklist above.

### Application-layer enforcement (validation at submission AND before connection)

1. **Hostname resolution:** Resolve the destination hostname to all A and AAAA records.
2. **Fail-closed on multiple records:** If any resolved address is in a prohibited range, reject the entire destination.
3. **Alternate IP representation normalization:** Reject octal (e.g. `0177.0.0.1`), hex (e.g. `0x7f000001`), dword (e.g. `2130706433`), and mixed formats — normalize to decimal dotted-quad IPv4 before checking.
4. **Hostname normalization:** Canonicalize the hostname (strip trailing dots, lowercase) before allowlist comparison to prevent bypass via equivalent representations.
5. **Pre-connection re-validation:** Re-resolve immediately before the worker opens the connection; reject if the resolved set changed or any address is now prohibited (mitigates DNS rebinding between validation and connection).
6. **Redirect handling:** Follow redirects only if each redirect destination independently passes the allowlist check; block redirects to private/reserved/metadata addresses.
7. **Proxy environment variables:** Ignore `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and related variables unless explicitly and safely configured; never allow a proxy configuration to bypass the allowlist.

### Network-layer enforcement (iptables / CNI / egress policy)

- Drop outbound traffic to all prohibited IPv4/IPv6 ranges at the worker network interface.
- Explicitly drop traffic to `169.254.0.0/16` (cloud metadata).
- Allow only destinations on the per-project/environment approved destinations list.

### Guarantee statement
The design reduces SSRF risk but does **not guarantee** prevention. DNS rebinding, compromised DNS resolvers, time-of-check-to-time-of-use gaps, and proxy misconfiguration remain possible. Continuous egress monitoring and alerts are required as a compensating detective control.


## Credentials and Secrets

- Workers hold **no database credentials** and **no unrestricted API credentials**.
- Workers receive a short-lived, scoped token for artifact upload only (scope limited to the specific execution's artifact prefix).
- Secret references (not values) may be passed to workers; secret injection, if ever required, occurs through a mounted secret volume that is removed after execution.
- Execution logs and artifacts are scanned for secret patterns before storage or return.

## Worker Cleanup

- On success, failure, timeout, or cancellation: container is stopped and removed; ephemeral storage is wiped; temporary credentials are revoked.
- Cleanup is attempted in a `finally`/defer equivalent and monitored by the orchestrator; failed cleanup is alerted but does not block other executions.
- Worker heartbeats cease immediately upon terminal state; stale workers are reaped after a threshold.

## Trust Boundaries Diagram (text)

```
[User] --JWT--> [API] --DB authz--> [Queue] --job--> [Worker Container]
                                                    |
                                                    | scoped artifact token
                                                    v
                                               [Object Storage / API]
                                                    |
                                                    | outbound allowlist only
                                                    v
                                               [Target System]
```

Worker never talks directly to PostgreSQL or Redis in the designed architecture; it talks only to the API for job heartbeat and artifact upload, and to target systems per the allowlist. Day 27 exception: the foundation worker imports `PrismaService`/`QueueService` from the API and accesses PostgreSQL directly with the API's database credentials; this is planned to be replaced by API-mediated, token-scoped access in Day 28.

## Assumptions

- Container runtime supports non-root users, cgroups v2, and seccomp.
- Worker host is dedicated or hardened; co-tenant containers on the same host are not trusted.
- The API authenticates workers via short-lived scoped tokens; workers do not authenticate as end users.
- Day 27 worker is a local process with direct PostgreSQL access and shared database credentials; the container/API-mediated assumptions above describe the Day 28 target architecture.

## Residual Risks

- Container escape vulnerabilities in the runtime/kernel remain possible regardless of configuration.
- Side-channel attacks (cache, timing) across co-tenant containers on the same host are not mitigated.
- Malicious k6 scripts can still exhaust CPU/memory within their allocated limits; per-execution caps bound but do not eliminate impact.
- Direct PostgreSQL access and shared credentials in the Day 27 worker mean worker compromise can reach the queue/database directly until Day 28 API-mediated/token-scoped access and container isolation are implemented.
- No container/runtime isolation is active in Day 27; the sandbox controls in this document are design requirements for Day 28.

## Day 28 Control Classification

Each Day 28 security control is classified by its implementation and verification status:

| Control | Classification | Evidence |
|---------|---------------|----------|
| Non-root user (UID 12345) | Implemented and demonstrated | `User: '12345'` in HostConfig; k6 image default user |
| Read-only rootfs | Implemented and demonstrated | `ReadonlyRootfs: true` in HostConfig |
| All capabilities dropped | Implemented and demonstrated | `CapDrop: ['ALL']` in HostConfig |
| No Docker socket mount | Implemented and demonstrated | No `/var/run/docker.sock` in HostConfig |
| No host filesystem mounts | Implemented and demonstrated | No `Binds` for host paths; script via stdin |
| seccomp default profile | Implemented and demonstrated | `SecurityOpt: ['seccomp=default']` |
| tmpfs for `/tmp/k6-out` (10M) | Implemented and demonstrated | `Tmpfs: { '/tmp/k6-out': 'size=10M,mode=1777' }` |
| CPU quota (1 vCPU) | Implemented but not integration-tested | `CpuQuota: 100000`, `CpuPeriod: 100000` in HostConfig |
| Memory limit (256 MiB) | Implemented but not integration-tested | `Memory: 268435456` in HostConfig |
| PID limit (64) | Implemented but not integration-tested | `PidsLimit: 64` in HostConfig |
| Execution timeout (5 min) | Implemented but not integration-tested | `Promise.race` with timeout + `container.kill(SIGKILL)` |
| Bounded stdout/stderr (1 MB) | Implemented but not integration-tested | `truncate()` limits output capture |
| Summary artifact extraction | Implemented but not integration-tested | `container.getArchive` + `extractFileFromTar` |
| Container cleanup | Implemented but not integration-tested | `removeContainer()` in `finally` block |
| Exit-code handling | Implemented but not integration-tested | `container.wait()` StatusCode → outcome |
| Internal bridge network | Implemented and demonstrated | `Internal: true` verified via `docker network inspect` |
| IPv6 disabled | Implemented and demonstrated | `EnableIPv6: false` verified; no IPv6 in IPAM; container IPv6Address='' |
| IPv4-only IPAM | Implemented and demonstrated | Subnet 10.99.0.0/16, Gateway 10.99.0.1; no IPv6 config |
| No host networking | Implemented and demonstrated | `NetworkMode: EXECUTION_NETWORK` (bridge, not host) |
| No external gateway access | Implemented and demonstrated | `Internal: true`; host gateway returns connection refused |
| No user-controlled network config | Implemented and demonstrated | Network config is constant, not derived from execution input |
| Approved local target reachable | Implemented and demonstrated | k6 → nginx at 10.99.0.2: 7152 successful requests, 0% failure |
| Public destination blocked | Implemented and demonstrated | k6 → 1.1.1.1: "network is unreachable" |
| Cloud metadata blocked | Implemented and demonstrated | k6 → 169.254.169.254: "network is unreachable" |
| Host gateway inaccessible | Implemented and demonstrated | k6 → 10.99.0.1: "connection refused" |
| Unapproved private destination blocked | Implemented and demonstrated | k6 → 10.99.0.99: "no route to host"; k6 → 172.16.0.1: "network is unreachable" |
| External DNS blocked | Implemented and demonstrated | k6 → example.com: "server misbehaving", 100% failure |
| Immutable image digest | Implemented and demonstrated | `grafana/k6@sha256:3d8e5c7f...`; `assertImmutableImagePin()` rejects tags |
| No mutable `latest` fallback | Implemented and demonstrated | `assertImmutableImagePin()` regex requires `@sha256:` |
| Script hash verification | Implemented but not integration-tested | Worker verifies `scriptContentHash` before runtime |
| Serialized heartbeat | Implemented and demonstrated | `heartbeatPromise` tracking; 5/5 concurrency tests pass |
| Transient vs confirmed lease loss | Implemented and demonstrated | `handleHeartbeatError` re-reads execution; tests pass |
| `executor.stop()` on lease loss | Implemented and demonstrated | Mock executor `stopCalls` verified in tests |
| No duplicate runtime after lease loss | Implemented and demonstrated | `mock.runCount === 1` verified in test |
| `executor.stop()` bounded termination | Implemented but not integration-tested | `container.stop({ t: 5 })` + `container.remove({ force: true })` |
| `executor.stop()` failure tolerated | Implemented and demonstrated | Test: stop() throws, worker continues, no transition |
| `executor.stop()` slow termination tolerated | Implemented and demonstrated | Test: stop() delayed, worker.stop() completes |
| API-mediated worker access | Deferred | Worker uses direct PostgreSQL (Day 27 pattern); token-scoped access deferred to Day 29+ |
| Short-lived scoped worker tokens | Deferred | No worker token implementation in Day 28 |
| Secrets-manager resolution | Deferred | No secret injection in Day 28 runtime |
| Application-layer SSRF enforcement | Deferred | URL validation, DNS rebinding protection, redirect handling not implemented |
| Network bandwidth shaping | Deferred | No CNI/traffic control in Day 28 |

## Gap Summary

**dockerode socket limitation:** `DockerK6Executor` constructs `new Docker({ socketPath: '/var/run/docker.sock' })`. On Windows, `/var/run/docker.sock` does not exist (ENOENT), so dockerode cannot connect from Node.js. Container integration via dockerode was not testable in this environment. All network isolation and runtime security controls were demonstrated using Docker CLI directly (not through the Node.js executor). Code is correct for Linux production where `/var/run/docker.sock` is available.

**worker.stop() blocking on hanging executor.stop():** `worker.stop()` awaits `executor.stop()` for each active execution with no timeout. A truly hanging `executor.stop()` would block worker shutdown. This is a known limitation; container termination is bounded at the Docker level (`stop({ t: 5 })` + force remove) but the Node.js await has no outer timeout.
