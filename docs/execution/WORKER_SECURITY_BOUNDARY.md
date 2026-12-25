# Worker Security Boundary

## Design Principle

A Docker container alone does **not** provide complete isolation. The worker security boundary is established through defense-in-depth: non-root execution, resource limits, network restrictions, capability dropping, read-only filesystems, and absence of host access. Every control is required; no single control is sufficient.

## Day 27 Implementation Status (Foundation)

Day 27 implements a local worker process (`apps/worker`) that consumes the PostgreSQL queue, but the designed hardened execution boundary is **not yet active**:

- The worker is a Node.js/NestJS process bootstrapped without HTTP; it has no public HTTP API and no k6 runtime or target traffic.
- It imports `QueueService`/`PrismaService` from the API and accesses PostgreSQL directly using the API's database credentials. The design principle that the worker never talks directly to PostgreSQL/Redis and only uses the API does not hold in Day 27; this is a known deviation.
- Container isolation (non-root, read-only rootfs, dropped capabilities, seccomp/AppArmor, no Docker socket/host mounts), resource limits, network egress policy, secrets-manager resolution, short-lived scoped tokens, and Docker runtime integration are Day 28. The worker currently runs with the environment's database privileges in the local/test environment.
- Consequently, T-08's preventive control ("workers hold no DB credentials") is not yet satisfied by the Day 27 worker; direct DB access increases the blast radius of worker compromise. This is documented as a known limitation, not a claim of the designed boundary.

## Execution Environment Requirements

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
