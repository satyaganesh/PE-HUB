/**
 * Day 28 isolated k6 runtime configuration.
 *
 * All controls here are enforced by the DockerK6Executor when it launches a k6
 * execution container. Values are constants (not user-controlled) so the
 * runtime boundary cannot be widened by an execution submission.
 */

/**
 * Immutable k6 runtime image pin.
 *
 * Pinned by sha256 digest (not a mutable tag) so the exact image bytes are
 * fixed for the lifetime of this milestone. The digest was recorded when the
 * image was pulled and verified to be k6 v2.4.0. Rotating this digest without
 * a security review would change the code executed inside the sandbox.
 */
export const K6_RUNTIME_IMAGE = 'grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e';
export const K6_RUNTIME_VERSION = 'k6 v2.4.0';

/**
 * sha256 digest portion of the pinned image, exposed for tests that assert
 * the runtime uses a digest pin and not a mutable tag.
 */
export const K6_RUNTIME_IMAGE_DIGEST = 'sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e';

/**
 * Name of the isolated execution network. It is an internal bridge network:
 * containers attached can reach each other via Docker embedded DNS, but there
 * is no external gateway, so there is no internet, no host access, and no
 * cloud-metadata reachability from inside a k6 container.
 *
 * IPv6 is explicitly disabled (EnableIPv6: false) and the IPAM config is
 * IPv4-only, so the k6 process cannot obtain an IPv6 address or route via
 * IPv6 to bypass the isolation policy.
 */
export const EXECUTION_NETWORK = 'pehub-execution-net';

/**
 * IPv4-only subnet for the execution network. No IPv6 range is configured.
 */
export const EXECUTION_NETWORK_SUBNET = '10.99.0.0/16';
export const EXECUTION_NETWORK_GATEWAY = '10.99.0.1';

/**
 * Name of the controlled local test application container. This is the only
 * destination a k6 execution may reach in Day 28. The test app is started by
 * the test harness on EXECUTION_NETWORK; the executor never starts it.
 */
export const LOCAL_TEST_APP_CONTAINER = 'pehub-local-test-app';
export const LOCAL_TEST_APP_PORT = 8080;

/**
 * Bounded output directory inside the container, backed by a tmpfs mount.
 * k6 writes its JSON summary here; the worker retrieves it via
 * container.getArchive (no host directory is mounted for output).
 */
export const RUNTIME_OUTPUT_DIR = '/tmp/k6-out';
export const RUNTIME_OUTPUT_SIZE = '10M';

/**
 * Writable tmpfs directory inside the container that holds the instrumented
 * k6 script before execution. The script is written here via `docker exec`
 * (base64-encoded) and executed from this path. Keeping it on a tmpfs (not
 * the read-only rootfs) preserves the read-only rootfs restriction while
 * avoiding host bind mounts.
 */
export const RUNTIME_SCRIPT_DIR = '/tmp/scripts';
export const RUNTIME_SCRIPT_SIZE = '1M';

/**
 * Resource limits applied to every k6 execution container.
 */
export interface RuntimeResourceLimits {
  readonly memoryBytes: number;
  readonly cpuQuota: number;
  readonly cpuPeriod: number;
  readonly pidsLimit: number;
  readonly executionTimeoutMs: number;
}

export const DEFAULT_RUNTIME_LIMITS: RuntimeResourceLimits = {
  memoryBytes: 256 * 1024 * 1024,
  cpuQuota: 100000,
  cpuPeriod: 100000,
  pidsLimit: 64,
  executionTimeoutMs: 5 * 60 * 1000,
};

/**
 * Maximum bytes of stdout/stderr retained from a k6 run. Output beyond this
 * is truncated so a noisy script cannot exhaust worker memory or disk.
 */
export const MAX_CAPTURED_OUTPUT_BYTES = 1_000_000;

/**
 * Dropped Linux capabilities for the k6 container. All capabilities are
 * dropped and none are added. k6 only needs basic process + network ops.
 */
export const DROPPED_CAPABILITIES = ['ALL'];

/**
 * Whether a seccomp profile is REQUIRED for execution (production policy).
 * When true, the executor fails closed (throws) if seccomp cannot be applied.
 * When false (development), the executor falls back to no seccomp with a WARN.
 * Controlled by PEHUB_SECCOMP_REQUIRED env var; defaults to true when NODE_ENV=production.
 */
export function seccompRequired(): boolean {
  return (
    process.env.PEHUB_SECCOMP_REQUIRED === 'true' ||
    (process.env.PEHUB_SECCOMP_REQUIRED !== 'false' && process.env.NODE_ENV === 'production')
  );
}

/**
 * seccomp profile: 'default' keeps Docker's default restrictive profile
 * (blocks dangerous syscalls). Explicitly declared so the choice is visible
 * and auditable rather than implicit.
 */
export function SECCOMP_PROFILE(): string {
  return process.env.PEHUB_SECCOMP_PROFILE || 'default';
}

/**
 * Read-only rootfs is mandatory. A tmpfs is provided only at RUNTIME_OUTPUT_DIR
 * for k6's summary export; no other writable host-backed storage exists.
 */
export const READONLY_ROOTFS = true;

/**
 * The k6 image runs as non-root UID 12345 by default. Declared explicitly so
 * the non-root requirement is visible and asserted in tests.
 */
export const K6_CONTAINER_USER = '12345';

/**
 * Working directory inside the container (matches the k6 image default).
 */
export const K6_CONTAINER_WORKDIR = '/home/k6';

/**
 * Assert that an image reference is pinned by sha256 digest, not a mutable
 * tag. Throws for any tag reference (including 'latest').
 */
export function assertImmutableImagePin(image: string): void {
  if (!/^[^@]+@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error(`Runtime image must be pinned by sha256 digest, got: ${image}`);
  }
}

/**
 * Egress proxy image for destination-aware network enforcement.
 * The proxy runs alongside k6 and enforces the approved destination allowlist.
 * Built from apps/worker/Dockerfile.proxy.
 */
export const EGRESS_PROXY_IMAGE = 'pe-hub-egress-proxy:latest';
export const EGRESS_PROXY_PORT = 3128;
export const EGRESS_PROXY_MEMORY_BYTES = 128 * 1024 * 1024; // 128MB
export const EGRESS_PROXY_CPU_QUOTA = 50000; // 0.5 CPU
export const EGRESS_PROXY_CPU_PERIOD = 100000;

/**
 * Extract the hex sha256 digest from a pinned image reference.
 */
export function imageDigest(image: string): string {
  const match = image.match(/@sha256:([0-9a-f]{64})$/);
  if (!match) {
    throw new Error(`No sha256 digest in image reference: ${image}`);
  }
  return match[1];
}
