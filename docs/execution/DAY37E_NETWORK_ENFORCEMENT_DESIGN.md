# Day 37E — Network-Level Egress Enforcement Design

## Status: Architecture Design (Implementation requires Linux)

## Problem Statement
Docker bridge networking and HTTP_PROXY/HTTPS_PROXY environment variables do not prevent direct upstream connections from k6 containers. A network-level enforcement mechanism is required.

## Options Evaluated

### Option A: Linux Network Namespace per Execution (Recommended)
- Create a dedicated Linux network namespace for each k6 execution
- Configure iptables/nftables rules restricting egress to only the assigned proxy IP:port
- Block all direct upstream connections (IPv4 + IPv6)
- Proxy runs in the default namespace or its own namespace with controlled routing

### Option B: Dedicated Egress Gateway with Firewall
- Proxy container acts as the sole egress gateway
- iptables rules on Docker host restrict k6 container's egress to proxy only
- More complex to manage across concurrent executions

### Option C: Container Network Policy (iptables on Docker bridge)
- Apply iptables rules to the Docker bridge interface
- Filter by container IP, restricting to proxy destination only
- Simpler but less isolated than namespace approach

## Recommended Architecture: Option A (Network Namespace)

### Design
1. **Proxy Container**: Runs in Docker bridge network with a known IP
2. **k6 Container**: Created with `--network=none` (no network access)
3. **Network Namespace**: Create a veth pair connecting k6 to a dedicated bridge
4. **Firewall Rules**: iptables rules on the namespace bridge:
   - ALLOW: k6 → proxy IP:port (TCP)
   - ALLOW: proxy → approved upstream IPs (from immutable snapshot)
   - DENY: k6 → any other destination (IPv4 + IPv6)
   - DENY: k6 → metadata endpoints (169.254.169.254, etc.)
   - DENY: k6 → private/loopback/link-local ranges

### Enforcement Rules
```
# In k6 network namespace
iptables -P OUTPUT DROP
iptables -A OUTPUT -d <proxy_ip> -p tcp --dport <proxy_port> -j ACCEPT
iptables -A OUTPUT -o lo -j ACCEPT
ip6tables -P OUTPUT DROP
ip6tables -A OUTPUT -d <proxy_ipv6> -p tcp --dport <proxy_port> -j ACCEPT
```

### Cleanup
- Delete network namespace
- Remove veth pairs
- Remove bridge interfaces
- Remove iptables rules

### Failure Handling
- If namespace creation fails → execution fails, k6 not started
- If firewall rules fail → execution fails, k6 not started
- If proxy crashes → k6 loses connectivity (no direct fallback)

### IPv6 Enforcement
- ip6tables rules mirror iptables rules
- k6 container has no IPv6 route except to proxy
- DNS resolution in namespace returns only allowed addresses

### Concurrent Execution Isolation
- Each execution gets its own network namespace
- Separate veth pairs and bridge interfaces
- Independent firewall rules
- No shared network state between executions

### Seccomp Follow-up
- Current: Seccomp mode 2 (filtering) verified
- Required: Prove specific syscall denial (e.g., ptrace, mount, clone with newns)
- Need positive control (allowed syscall succeeds) and negative control (blocked syscall fails)

## Implementation Status
- [ ] Network namespace creation in DockerK6Executor
- [ ] Firewall rule application
- [ ] IPv6 enforcement
- [ ] Cleanup on all terminal paths
- [ ] Failure handling
- [ ] Real Linux integration tests
- [ ] Seccomp syscall denial proof

## Blockers
- Requires Linux host with CAP_NET_ADMIN capability
- GitHub Actions ubuntu-latest runner has Docker but network namespace creation requires privileged mode or CAP_NET_ADMIN
- Implementation cannot be tested on Windows development machine

## Next Steps
1. Implement network namespace management in DockerK6Executor
2. Add iptables/nftables rule application
3. Create Linux integration tests for bypass prevention
4. Update CI workflow with CAP_NET_ADMIN capability
5. Capture before/after firewall rule evidence
