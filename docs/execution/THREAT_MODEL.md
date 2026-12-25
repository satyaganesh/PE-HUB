# Execution Threat Model

## Scope

This threat model covers the Day 24 execution architecture and security foundation for PE Hub. It identifies threats to the performance-test execution subsystem, the components that execute k6 scripts, and the data flowing between the API, queue, workers, and target systems.

Day 24 was a design artifact only. Day 26 implemented the PostgreSQL queue foundation, and Day 27 added a local worker process that polls/claims/heartbeats/preparation-checks/holds STARTING executions with graceful shutdown. The Day 27 worker has no public HTTP API, no k6 runtime, and no target traffic, but it accesses PostgreSQL directly with the API's database credentials and has no container isolation yet (see Day 27 status below).

## Threat Inventory

| ID | Threat | Severity | Attack Path | Preventive Controls | Detection Controls | Residual Risk |
|----|--------|----------|-------------|---------------------|--------------------|---------------|
| T-01 | Malicious or modified k6 script | High | Attacker submits a script containing `exec()`, `require('child_process')`, network exfiltration, or destructive filesystem operations | Script content hash verified against stored TestScript; worker runs in isolated container with no host filesystem access; read-only rootfs where feasible; non-root user; no `exec`/`spawn` capability in the k6 runtime boundary | Container exit-code and anomaly monitoring; execution result diff against baseline | Medium — sandbox limits blast radius but k6 itself is a network-capable runtime |
| T-02 | Arbitrary code execution inside worker | Critical | Attacker escapes the k6 sandbox (e.g., via Node.js native addons if k6 is extended) and executes arbitrary commands on the worker host | Worker runs as non-root; no Docker socket mounted; no host volume mounts; read-only rootfs; minimal capabilities; seccomp profile; user namespace mapping | Host-level process monitoring; container runtime alerts; EDR on worker host | Medium — defense-in-depth reduces but does not eliminate escape risk |
| T-03 | SSRF / internal network access | High | Script targets internal/private endpoints (metadata service, internal APIs, databases) from the worker | Outbound network allowlist; block private/reserved IP ranges (IPv4 RFC 1918, RFC 6598 CGNAT, link-local, loopback, unspecified, multicast, reserved; IPv6 loopback, unique-local, link-local, unspecified, multicast; IPv4-mapped IPv6); block cloud metadata endpoints (169.254.0.0/16); DNS rebinding protection; destination validation at submission time AND at connection time; reject multiple A/AAAA records where any address is prohibited; block redirects to prohibited destinations; ignore/honor only safe proxy env vars; normalize hostnames and reject alternate IP representations (octal, hex, dword) | Network egress logs; worker outbound connection alerts; IDS signatures for private IP contact | Low-Medium — allowlist + IP blocking reduces risk but DNS rebinding and redirect-to-private require ongoing enforcement; not a complete guarantee |
| T-04 | Cloud metadata endpoint access | High | Script queries 169.254.169.254 to obtain IAM credentials or instance metadata | Explicit block of 169.254.0.0/16 at the network/iptables level; no cloud instance profile attached to workers; metadata service disabled where possible | Outbound connection logs; alerts on metadata IP contact | Low — network-level block is reliable |
| T-05 | Cross-tenant script/project/execution access | Critical | Tenant A submits an execution referencing Tenant B's TestScript, Project, or execution ID | Every execution resource carries `organizationId` and `projectId` resolved from DB (never client-trusted); `authorizeProject(userId, projectId)` on every execution endpoint; execution IDs are opaque and unguessable; no ID enumeration | API access logs; failed authorization alerts; cross-tenant query audit | Low — follows established A3 tenant-isolation pattern |
| T-06 | Secret exposure via HAR/scripts/logs/reports | Medium | API keys, tokens, or credentials embedded in HAR entries, script content, execution logs, or metrics reports are stored or transmitted in plaintext | Secret redaction at ingest (HAR parsing) and at log emission; secrets never written to execution snapshots; execution artifacts access-controlled by tenant; no plaintext secrets in DB | Log scanning for secret patterns; artifact access auditing | Medium — redaction depends on accurate pattern detection |
| T-07 | Resource exhaustion (CPU/memory/disk/network/duration) | High | Malformed or intentionally aggressive workload causes worker overload, disk fill, or network saturation | Per-execution CPU/memory limits; execution-time max (hard kill); disk quota for artifacts; network bandwidth shaping; per-tenant concurrent execution quota | Container resource metrics; execution-timeout alerts; disk-full alerts | Medium — limits mitigate but noisy-tenant effects remain possible on shared hosts |
| T-08 | Worker compromise → API/DB/host access | Critical | Compromised worker uses embedded credentials to access the API, database, Redis, host filesystem, or Docker socket | Workers hold no DB credentials and no unrestricted API credentials; short-lived scoped tokens only for artifact upload; no Docker socket; no host mounts; worker-to-API via restricted service account | Authentication failure spikes; anomalous artifact uploads; egress to API/DB from worker IPs | Medium — scoped tokens limit blast radius |
| T-09 | Duplicate/retried/concurrent executions | Medium | Identical execution submitted multiple times (client retry, network retry) causing duplicate load against targets | Idempotency key on execution submission; idempotency stored per tenant per time window; duplicate detection before queue dispatch | Duplicate submission logs; idempotency cache hit/miss metrics | Low — idempotency key is reliable if client participates |
| T-10 | High-volume traffic against targets | Medium | Attacker uses PE Hub as a traffic amplification tool against third-party systems | Target allowlisting (only approved destinations); rate limiting per tenant per target; execution duration caps; require explicit target approval in project/environment | Outbound traffic volume alerts; target-specific rate-limit metrics | Medium — allowlist + rate limit reduces but does not eliminate abuse |

## Assumptions

- Workers are ephemeral and untrusted; the API is the sole trust anchor.
- Tenant isolation follows the A3 pattern: every execution resource has an `organizationId` → `Project` → `Organization` path resolved from the database, never client-supplied.
- k6 OSS is the execution runtime; no custom Node.js code runs inside workers beyond k6 itself.

## SSRF and Outbound Network Security — Detailed Enforcement

SSRF prevention is **not guaranteed** by any single control. The following defense-in-depth layers are required; a bypass of any one layer may still permit SSRF.

### Address families covered
- **IPv4**: loopback (127.0.0.0/8), private (RFC 1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), carrier-grade NAT (RFC 6598: 100.64.0.0/10), link-local (169.254.0.0/16), unspecified (0.0.0.0/32), multicast (224.0.0.0/4), reserved (240.0.0.0/4).
- **IPv6**: loopback (::1/128), unique-local (fc00::/7), link-local (fe80::/10), unspecified (::/128), multicast (ff00::/8).
- **IPv4-mapped IPv6**: ::ffff:0:0/96 (e.g., ::ffff:127.0.0.1) — resolved to the embedded IPv4 address and checked against the IPv4 blocklist.
- **Hostnames**: resolved to all A and AAAA records; if **any** resolved address is prohibited, the entire destination is rejected.

### Enforcement layers

**Application layer (validation at submission and before connection):**
- Resolve the destination hostname to all A/AAAA records at submission time.
- Reject if any record resolves to a prohibited address family/range.
- Reject alternate IP representations: octal (0177.0.0.1), hex (0x7f000001), dword (2130706433), and mixed formats — normalize to decimal dotted-quad before checking.
- Reject hostnames that resolve to multiple addresses where any address is prohibited (fail-closed).
- Record resolved IP set in the immutable execution snapshot for audit.

**Connection time (re-validation):**
- Re-resolve immediately before the worker opens the connection; reject if the resolved set changed or any address is now prohibited (mitigates DNS rebinding between validation and connection).
- Follow redirects only to destinations that independently pass the allowlist check; block redirects to private/reserved/metadata addresses.
- Ignore `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and related environment variables unless explicitly and safely configured; never allow a proxy to bypass the allowlist.

**Network layer (iptables/CNI/egress policy):**
- Drop outbound traffic to all prohibited IPv4/IPv6 ranges at the worker network interface.
- Explicitly drop traffic to 169.254.0.0/16 (cloud metadata).
- Allow only destinations on the per-project/environment approved list.

### Guarantee statement
SSRF risk is **reduced, not eliminated**. DNS rebinding, compromised DNS resolvers, and time-of-check-to-time-of-use gaps between validation and connection mean the design reduces but does not guarantee SSRF prevention. Continuous egress monitoring and alerts are required as a compensating detective control.

## Day 27 Implementation Status (Foundation)

Day 27 adds a local worker process (`apps/worker`) that polls/claims/heartbeats/preparation-checks/holds STARTING executions and shuts down gracefully. It has no public HTTP API, no k6 runtime, and no target traffic. However:

- The worker accesses PostgreSQL directly through the imported `PrismaService` using the API's database credentials. T-08's preventive control that workers hold no DB credentials is therefore not yet satisfied; a compromised worker could directly read/modify queue state in Day 27.
- Container isolation (non-root, read-only rootfs, seccomp, no Docker socket/host mounts, egress policy) and token-mediated API access are not active; they are Day 28 requirements. The threat-model controls remain design requirements until then.
- No k6 execution or target traffic is generated, so T-01/T-03/T-07/T-10 runtime exposure is not yet realized; the queue/lease/prep/shutdown behavior is tested against PostgreSQL.

## Residual Risk Summary

- **High**: Malicious k6 script escaping sandbox (T-01/T-02) — mitigated by container isolation but not eliminated.
- **Medium**: Resource exhaustion on shared worker hosts (T-07) — requires per-tenant quotas and monitoring.
- **Medium**: SSRF / internal network access (T-03) — allowlist + IP blocking + re-validation reduces risk but does not guarantee prevention.
- **Low**: Cloud metadata access (T-04) — network-level block is reliable when enforced.
- **Low**: Cross-tenant access (T-05) — follows established A3 tenant-isolation pattern.
- **Low**: Duplicate submissions (T-09) — DB-enforced idempotency key.
- **Medium**: High-volume traffic against targets (T-10) — allowlist + rate limit reduces but does not eliminate abuse.

