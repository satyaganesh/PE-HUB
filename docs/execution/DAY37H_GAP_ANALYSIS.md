# Day 37H — Critical Architectural Gap Analysis

## Status: NOT ACCEPTED — Fundamental topology gap identified

## Critical Finding

The current `NetworkEnforcementService` implementation creates Linux network namespaces and veth pairs on the **host**, but Docker containers do **not** automatically join these namespaces. The k6 container is created with `NetworkMode: EXECUTION_NETWORK` (a Docker bridge network), which is completely independent of the host network namespace created by the service.

### What This Means

1. The firewall rules installed in the host namespace (`pehub-exec-<id>`) do **not** restrict the k6 container's traffic.
2. The k6 container can still reach any destination on the Docker bridge network, including upstream targets directly.
3. The proxy environment variables are the **only** thing preventing direct access — and those can be bypassed.
4. The network namespace creation gives a false sense of security.

### Why This Happened

Docker manages container networking through its own network stack (bridge, overlay, macvlan). Host network namespaces created with `ip netns add` are not automatically accessible to Docker containers. To place a Docker container in a specific network namespace, you would need to:

- Create the container with `--network=none`
- Use `nsenter` or Docker's `--network=container:<proxy>` to share a namespace
- Or use a Docker network plugin that integrates with host namespaces

### Current Topology (What Actually Happens)

```
Host
├── Docker Bridge: pehub-exec-net (172.x.x.x/16)
│   ├── k6 container (NetworkMode: pehub-exec-net) ← NOT in enforced namespace
│   └── proxy container (NetworkMode: pehub-exec-net)
└── Host Network Namespace: pehub-exec-<id> ← Firewall rules here are IRRELEVANT
    ├── veth pair (host ↔ namespace)
    └── iptables rules (never applied to k6 traffic)
```

### What Would Be Required for Real Enforcement

**Option 1: Docker container in host namespace (Recommended)**
- Create k6 container with `--network=none`
- Use `nsenter --net=/var/run/netns/<name>` to move container into namespace
- Or use Docker's `--network=container:<proxy>` to share proxy's network namespace

**Option 2: Docker network with iptables on bridge interface**
- Apply iptables rules to the Docker bridge interface (docker0 or custom bridge)
- Filter by container IP address
- This is simpler but less isolated

**Option 3: eBPF-based enforcement**
- Use eBPF programs attached to the Docker bridge
- Filter by container identity (cgroup)
- Most robust but complex

### Recommended Fix

The most practical approach for Docker-based execution:

1. Create the k6 container with `NetworkMode: 'none'` (no network access)
2. Create the proxy container on the Docker bridge network (so it can reach upstreams)
3. Use Docker's `--network=container:<proxy_container_id>` to make k6 share the proxy's network namespace
4. Apply firewall rules on the proxy's network namespace to restrict k6's egress to proxy only

OR:

1. Keep both containers on the Docker bridge network
2. Apply iptables rules on the Docker bridge interface filtering by container IP
3. This prevents k6 from reaching anything except the proxy

### Files Changed (commit 4ed567a)
- `apps/worker/src/execution/network-enforcement.service.ts` — creates host namespaces (NOT effective for Docker containers)
- `apps/worker/src/execution/docker-k6-executor.ts` — calls createExecutionNetwork but k6 still uses Docker bridge
- `apps/worker/src/worker.module.ts` — registers NetworkEnforcementService
- `apps/worker/test/network-enforcement.spec.ts` — unit tests (mocked)
- `apps/worker/test/docker-k6-executor.spec.ts` — updated constructor call

### Remaining Work Required
1. Rewrite NetworkEnforcementService to work with Docker's network model (bridge interface iptables, not host namespaces)
2. Modify createK6Container to use `NetworkMode: 'none'` or attach to enforced namespace
3. Implement actual iptables rules on the Docker bridge interface
4. Prove on Linux that k6 container traffic is actually restricted

### Acceptance Status
Day 37H is **NOT ACCEPTED**. The network enforcement is architecturally ineffective because Docker containers do not participate in host-created network namespaces.
