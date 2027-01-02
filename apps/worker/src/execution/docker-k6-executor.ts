import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PassThrough } from 'stream';
import Docker from 'dockerode';
import { Execution, ExecutionStatus } from '@prisma/client';
import { PrismaService } from '../../../api/src/prisma/prisma.service';
import { QueueService } from '../../../api/src/execution/queue.service';
import { computeSnapshotHash } from '../../../api/src/execution/snapshot-hash';
import { ExecutionResult, Executor, K6_EXECUTOR_TYPE, TerminationResult, TerminationOutcome } from './executor.interface';
import {
  K6_RUNTIME_IMAGE,
  K6_RUNTIME_VERSION,
  K6_RUNTIME_IMAGE_DIGEST,
  EXECUTION_NETWORK,
  EXECUTION_NETWORK_SUBNET,
  EXECUTION_NETWORK_GATEWAY,
  LOCAL_TEST_APP_CONTAINER,
  LOCAL_TEST_APP_PORT,
  RUNTIME_OUTPUT_DIR,
  RUNTIME_SCRIPT_DIR,
  RUNTIME_SCRIPT_SIZE,
  RUNTIME_OUTPUT_SIZE,
  DEFAULT_RUNTIME_LIMITS,
  MAX_CAPTURED_OUTPUT_BYTES,
  DROPPED_CAPABILITIES,
  SECCOMP_PROFILE,
  seccompRequired,
  READONLY_ROOTFS,
  K6_CONTAINER_USER,
  K6_CONTAINER_WORKDIR,
  assertImmutableImagePin,
} from './k6-runtime-config';
import { validateDestination } from './ssrf-validator';
import { validateRedirectChain } from './redirect-validator';
import {
  EGRESS_PROXY_IMAGE,
  EGRESS_PROXY_PORT,
  EGRESS_PROXY_MEMORY_BYTES,
  EGRESS_PROXY_CPU_QUOTA,
  EGRESS_PROXY_CPU_PERIOD,
} from './k6-runtime-config';
import { DockerNetworkEnforcement } from './docker-network-enforcement';
import { extractFileFromTar } from './tar-util';

assertImmutableImagePin(K6_RUNTIME_IMAGE);

interface RuntimeSnapshot {
  script: { content: string; contentHash: string; version: number };
  executor: { type: string; version: string };
  approvedDestinations: string[];
  durationSeconds: number;
  [key: string]: unknown;
}

interface ContainerResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly summary: any | null;
  readonly startedAt: Date;
  readonly finishedAt: Date;
  readonly timedOut: boolean;
}

interface StreamBuffers {
  stdout: Buffer[];
  stderr: Buffer[];
}

@Injectable()
export class DockerK6Executor implements Executor {
  readonly type = K6_EXECUTOR_TYPE;
  readonly version = K6_RUNTIME_VERSION;
  private readonly logger = new Logger(DockerK6Executor.name);
  private readonly docker: Docker;
  private readonly activeContainers = new Map<string, Docker.Container>();
  private static readonly SUMMARY_MARKER = 'PEHUB_K6_SUMMARY:';
  private networkEnsured = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queueSvc: QueueService,
    private readonly networkEnforcement: DockerNetworkEnforcement,
  ) {
    // On Windows (Docker Desktop), the daemon is exposed via a named pipe.
    // On Linux, it is exposed via a Unix domain socket at /var/run/docker.sock.
    const dockerSocket = process.platform === 'win32'
      ? '\\\\.\\pipe\\dockerDesktopLinuxEngine'
      : '/var/run/docker.sock';
    this.docker = new Docker({ socketPath: dockerSocket });
  }

  async prepare(snapshot: unknown): Promise<void> {
    const s = snapshot as RuntimeSnapshot | undefined;
    if (!s || typeof s !== 'object') {
      throw new Error('invalid_snapshot: snapshot is not an object');
    }
    if (s.executor?.type !== K6_EXECUTOR_TYPE) {
      throw new Error(`unsupported_executor_type: ${s.executor?.type ?? 'undefined'}`);
    }
    if (!s.executor.version) {
      throw new Error('missing_executor_version: snapshot missing executor version');
    }
    if (!s.script || typeof s.script !== 'object') {
      throw new Error('invalid_script: snapshot script is invalid');
    }
    if (typeof s.script.content !== 'string' || s.script.content.length === 0) {
      throw new Error('missing_script_content: snapshot script has no content');
    }
    if (typeof s.script.contentHash !== 'string' || s.script.contentHash.length === 0) {
      throw new Error('missing_script_content_hash: snapshot script has no contentHash');
    }

    // SSRF validation: validate all approved destinations
    const approvedDestinations = s.approvedDestinations ?? [];
    for (const dest of approvedDestinations) {
      let hostname: string;
      try {
        const url = new globalThis.URL(dest.includes('://') ? dest : `https://${dest}`);
        hostname = url.hostname;
      } catch {
        throw new Error(`invalid_destination: ${dest} is not a valid URL`);
      }
      const result = await validateDestination(hostname);
      if (!result.allowed) {
        throw new Error(`ssrf_blocked: destination ${dest} blocked: ${result.reason}`);
      }
    }
  }

  async run(executionId: string, snapshot: unknown, attemptNumber: number = 1): Promise<ExecutionResult> {
    const s = snapshot as RuntimeSnapshot;
    const script = s.script?.content as string | undefined;
    if (!script || typeof script !== 'string') {
      return this.failResult('invalid_script_content', 'Script content is missing or invalid');
    }

    // Verify original script hash
    const originalHash = createHash('sha256').update(script).digest('hex');
    if (originalHash !== s.script?.contentHash) {
      return this.failResult('script_content_hash_mismatch', 'Script content hash does not match snapshot');
    }

    // Re-validate approved destinations at connection time (DNS rebinding protection)
    const approvedDestinations = s.approvedDestinations ?? [];
    for (const dest of approvedDestinations) {
      let hostname: string;
      try {
        const url = new globalThis.URL(dest.includes('://') ? dest : `https://${dest}`);
        hostname = url.hostname;
      } catch {
        return this.failResult('invalid_destination', `Invalid destination URL: ${dest}`);
      }
      const result = await validateDestination(hostname);
      if (!result.allowed) {
        return this.failResult('ssrf_blocked', `Destination ${dest} blocked at connection time: ${result.reason}`);
      }
    }

    // Check if script already defines handleSummary (do not overwrite)
    const hasHandleSummary = /export\s+function\s+handleSummary|export\s+const\s+handleSummary|function\s+handleSummary/.test(script);
    if (hasHandleSummary) {
      // Cannot safely inject - fail
      return this.failResult('script_has_handleSummary', 'Script already defines handleSummary; cannot instrument safely');
    }

    // Generate instrumented script deterministically
    const summaryNonce = randomBytes(16).toString('hex');
const summaryMarker = 'PEHUB_K6_SUMMARY_' + summaryNonce + ':';
    // Write the summary to the container tmpfs (deterministic, independent of
    // stdout/stderr stream routing) and also emit a marker on stdout for the
    // fast path. The executor reads the file via getArchive as the fallback.
    const handleSummaryFn = [
      '',
      'export function handleSummary(data) {',
      `  console.log('${summaryMarker}' + JSON.stringify(data));`,
      `  return { '${RUNTIME_OUTPUT_DIR}/summary.json': JSON.stringify(data) };`,
      '}',
      '',
    ].join('\n');
    const instrumentedScript = script + handleSummaryFn;
    const instrumentedHash = createHash('sha256').update(instrumentedScript).digest('hex');

    await this.ensureNetwork();

    // Create execution-specific Docker internal network for egress enforcement
    const networkBoundary = await this.networkEnforcement.createExecutionNetwork(executionId, attemptNumber);
    if (!networkBoundary.success) {
      this.logger.error('Network enforcement setup failed - execution rejected', {
        executionId,
        error: networkBoundary.error,
      });
      return this.failResult('network_enforcement_failed', `Network boundary creation failed: ${networkBoundary.error}`);
    }
    const networkName = networkBoundary.networkName;
    if (!networkName) {
      this.logger.error('Network enforcement setup failed - no network name', {
        executionId,
      });
      return this.failResult('network_enforcement_failed', 'Network boundary creation failed: no network name');
    }

    // Start egress proxy on the execution-specific internal network
    let proxyContainer: Docker.Container | undefined;
    const proxyName = `egress-proxy-${executionId}`;
    try {
      proxyContainer = await this.createProxyContainer(executionId, approvedDestinations, networkName, attemptNumber);
      this.activeContainers.set(`proxy-${executionId}`, proxyContainer);
      await proxyContainer.start();
      this.logger.log('Egress proxy started', { executionId, proxyName });

      // Connect proxy to default bridge for outbound access (proxy needs external reachability)
      try {
        const bridge = this.docker.getNetwork('bridge');
        if (typeof bridge?.connect === 'function') {
          await bridge.connect({ Container: proxyContainer.id });
          this.logger.log('Proxy connected to default bridge for outbound access', { executionId });
        } else {
          this.logger.warn('Docker network connect API unavailable - proxy may lack outbound access', {
            executionId,
          });
        }
      } catch (bridgeErr) {
        this.logger.warn('Could not connect proxy to default bridge - proxy may lack outbound access', {
          executionId,
          error: String(bridgeErr),
        });
      }
    } catch (proxyErr) {
      this.logger.error('Egress proxy startup failed - execution rejected', {
        executionId,
        error: (proxyErr as Error).message,
      });
      if (proxyContainer) {
        try { await proxyContainer.remove({ force: true }); } catch { /* best effort */ }
      }
      return this.failResult('egress_proxy_unavailable', `Egress proxy failed to start: ${(proxyErr as Error).message}`);
    }

    let container: Docker.Container | undefined;
    const startedAt = new Date();
    try {
      container = await this.createK6Container(instrumentedScript, executionId, networkName, true, attemptNumber);
      this.activeContainers.set(executionId, container);
      try {
        await container.start();
      } catch (startErr) {
        // Docker Desktop WSL may not have the default seccomp profile loaded.
        // Recreate without seccomp if start fails with seccomp error.
         if (process.platform !== 'win32' && /seccomp/i.test(String((startErr as Error).message))) {
            if (seccompRequired()) {
             this.logger.error('seccomp required but unavailable at start - execution rejected', {
               executionId,
               error: (startErr as Error).message,
             });
             throw startErr;
           }
           this.logger.warn('seccomp unavailable at start, development fallback recreating without seccomp', {
             executionId,
             error: (startErr as Error).message,
           });
          this.activeContainers.delete(executionId);
          try { await container.remove({ force: true }); } catch { /* best effort */ }
          container = await this.createK6Container(instrumentedScript, executionId, networkName, false, attemptNumber);
          this.activeContainers.set(executionId, container);
          await container.start();
        } else {
          throw startErr;
        }
      }

      const result = await this.runContainerUntilExit(container, instrumentedScript, s.durationSeconds, originalHash, instrumentedHash, summaryMarker);
      this.activeContainers.delete(executionId);

      if (result.exitCode === 0) {
        return {
          outcome: 'COMPLETED',
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          summary: result.summary,
          containerId: container.id,
          startedAt,
          finishedAt: result.finishedAt,
        };
      }
      if (result.timedOut) {
        return {
          outcome: 'FAILED',
          failureCode: 'k6_timeout',
          failureMessage: `k6 exceeded the execution timeout of ${(s.durationSeconds && s.durationSeconds > 0 ? Math.min(s.durationSeconds * 1000, DEFAULT_RUNTIME_LIMITS.executionTimeoutMs) : DEFAULT_RUNTIME_LIMITS.executionTimeoutMs)}ms`,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          summary: result.summary,
          containerId: container.id,
          startedAt,
          finishedAt: result.finishedAt,
        };
      }
      return {
        outcome: 'FAILED',
        failureCode: 'k6_non_zero_exit',
        failureMessage: `k6 exited with code ${result.exitCode}`,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        summary: result.summary,
        containerId: container.id,
        startedAt,
        finishedAt: result.finishedAt,
      };
    } catch (err) {
      this.activeContainers.delete(executionId);
      this.logger.error('k6 runtime execution failed', {
        workerId: undefined,
        executionId,
        error: String(err),
      });
      return {
        outcome: 'FAILED',
        failureCode: 'k6_runtime_error',
        failureMessage: String(err),
        startedAt,
        finishedAt: new Date(),
      };
    } finally {
      await this.removeContainer(container);
      // Clean up proxy container
      const proxyContainer = this.activeContainers.get(`proxy-${executionId}`);
      if (proxyContainer) {
        try { await proxyContainer.stop({ t: 5 }); } catch { /* best effort */ }
        try { await proxyContainer.remove({ force: true }); } catch { /* best effort */ }
        this.activeContainers.delete(`proxy-${executionId}`);
      }
      // Clean up execution network boundary
      try {
        await this.networkEnforcement.destroyExecutionNetwork(executionId);
      } catch (cleanupErr) {
        this.logger.error('Network boundary cleanup failed', { executionId, error: String(cleanupErr) });
      }
      this.activeContainers.delete(executionId);
    }
  }

  async stop(executionId: string): Promise<TerminationResult> {
    const container = this.activeContainers.get(executionId);
    if (!container) {
      // Container not tracked in memory. Attempt to find it via Docker by label
      // before concluding it has already exited. Absence from the in-memory map
      // alone is NOT proof of termination.
      try {
        const containers = await this.docker.listContainers({
          all: true,
          filters: { label: [`pe-hub.executionId=${executionId}`] },
        });
        if (containers.length === 0) {
          // No container with this execution ID exists in Docker at all.
          // This could mean it was already removed or never created.
          // Cannot reliably establish it is not still running elsewhere,
          // so return UNKNOWN rather than falsely claiming ALREADY_EXITED.
          return { outcome: 'UNKNOWN', error: 'container_not_tracked_and_not_found_in_docker' };
        }
        // Found a container; inspect it.
        const found = this.docker.getContainer(containers[0].Id);
        const info = await found.inspect();
        if (!info.State.Running) {
          this.activeContainers.delete(executionId);
          return { outcome: 'ALREADY_EXITED' };
        }
        // Still running; proceed to stop it below using the found container.
        // Fall through to normal stop logic with this container.
        return await this.stopContainer(found, executionId);
      } catch {
        // Docker inspection failed; cannot establish state.
        return { outcome: 'UNKNOWN', error: 'docker_inspection_failed' };
      }
    }

    return await this.stopContainer(container, executionId);
  }

  private async stopContainer(container: Docker.Container, executionId: string): Promise<TerminationResult> {
    let terminationOutcome: TerminationOutcome;
    let cleanupError: string | undefined;

    // 1. Request graceful termination with bounded timeout.
    try {
      await Promise.race([
        container.stop({ t: 5 }),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('stop_timeout')), 10_000),
        ),
      ]);
      terminationOutcome = 'STOPPED';
    } catch (err) {
      const msg = String(err);
      const isAlreadyStopped =
        msg.includes('already stopped') ||
        msg.includes('is not running') ||
        msg.includes('404');

      if (!isAlreadyStopped) {
        try {
          await Promise.race([
            container.kill({ signal: 'SIGKILL' }),
            new Promise<void>((_, reject) =>
              setTimeout(() => reject(new Error('kill_timeout')), 5_000),
            ),
          ]);
          terminationOutcome = 'STOPPED';
        } catch (killErr) {
          try {
            const info = await container.inspect();
            if (!info.State.Running) {
              terminationOutcome = 'ALREADY_EXITED';
            } else {
              terminationOutcome = 'UNKNOWN';
            }
          } catch {
            terminationOutcome = 'UNKNOWN';
          }
        }
      } else {
        try {
          const info = await container.inspect();
          if (!info.State.Running) {
            terminationOutcome = 'ALREADY_EXITED';
          } else {
            terminationOutcome = 'UNKNOWN';
          }
        } catch {
          terminationOutcome = 'UNKNOWN';
        }
      }
    }

    // 2. Verify final container state via inspect.
    if (terminationOutcome !== 'UNKNOWN') {
      try {
        const info = await container.inspect();
        if (info.State.Running) {
          terminationOutcome = 'UNKNOWN';
        }
      } catch {
        if (terminationOutcome === 'STOPPED') {
          terminationOutcome = 'UNKNOWN';
        }
      }
    }

    // 3. Close output streams and release resources.
    this.activeContainers.delete(executionId);

    // 4. Attempt container removal (report failures separately).
    try {
      await container.remove({ force: true });
    } catch (removeErr) {
      cleanupError = String(removeErr);
    }

    return {
      outcome: terminationOutcome,
      ...(cleanupError ? { error: `cleanup_failed: ${cleanupError}` } : {}),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Container lifecycle                                                */
  /* ------------------------------------------------------------------ */

  private async ensureNetwork(): Promise<void> {
    if (this.networkEnsured) return;
    try {
      await this.docker.createNetwork({
        Name: EXECUTION_NETWORK,
        Internal: true,
        EnableIPv6: false,
        CheckDuplicate: true,
        Driver: 'bridge',
        IPAM: {
          Driver: 'default',
          Config: [
            {
              Subnet: EXECUTION_NETWORK_SUBNET,
              Gateway: EXECUTION_NETWORK_GATEWAY,
            },
          ],
        },
      });
      this.logger.log('Execution network created', { network: EXECUTION_NETWORK });
    } catch (err) {
      // Network likely already exists (CheckDuplicate). Proceed if inspectable.
      try {
        await this.docker.getNetwork(EXECUTION_NETWORK).inspect();
        this.networkEnsured = true;
        return;
      } catch {
        this.logger.warn('Could not create or verify execution network', { error: String(err) });
      }
    }
    this.networkEnsured = true;
  }

  private async createK6Container(
    script: string,
    executionId: string,
    networkName: string,
    useSeccomp = true,
    attemptNumber: number = 1,
  ): Promise<Docker.Container> {
    const config = {
      Image: K6_RUNTIME_IMAGE,
      Entrypoint: ['/bin/sh'],
      Cmd: ['-c', 'sleep 3600'],
      User: K6_CONTAINER_USER,
      WorkingDir: RUNTIME_SCRIPT_DIR,
      Tty: false,
      HostConfig: {
        NetworkMode: networkName,
        ReadonlyRootfs: READONLY_ROOTFS,
        Tmpfs: {
          [RUNTIME_SCRIPT_DIR]: `size=${RUNTIME_SCRIPT_SIZE},mode=1777`,
          [RUNTIME_OUTPUT_DIR]: `size=${RUNTIME_OUTPUT_SIZE},mode=1777`,
        },
        CapDrop: DROPPED_CAPABILITIES,
        ...(process.platform !== 'win32' && useSeccomp && SECCOMP_PROFILE() !== 'default'
          ? { SecurityOpt: [`seccomp=${SECCOMP_PROFILE()}`] }
          : {}),
        Memory: DEFAULT_RUNTIME_LIMITS.memoryBytes,
        CpuQuota: DEFAULT_RUNTIME_LIMITS.cpuQuota,
        CpuPeriod: DEFAULT_RUNTIME_LIMITS.cpuPeriod,
        PidsLimit: DEFAULT_RUNTIME_LIMITS.pidsLimit,
        AutoRemove: false,
      },
      Env: [
        `HTTP_PROXY=http://egress-proxy-${executionId}:${EGRESS_PROXY_PORT}`,
        `HTTPS_PROXY=http://egress-proxy-${executionId}:${EGRESS_PROXY_PORT}`,
        `http_proxy=http://egress-proxy-${executionId}:${EGRESS_PROXY_PORT}`,
        `https_proxy=http://egress-proxy-${executionId}:${EGRESS_PROXY_PORT}`,
      ],
      Labels: {
        'pe-hub.executionId': executionId,
        'pe-hub.executor': K6_EXECUTOR_TYPE,
        'pe-hub.attemptNumber': String(attemptNumber),
      },
    } as Docker.ContainerCreateOptions;
    try {
      return await this.docker.createContainer(config);
    } catch (err) {
      // Docker Desktop WSL may not have the default seccomp profile loaded.
      // Retry without seccomp when the error indicates seccomp decoding failure.
       if (process.platform !== 'win32' && /seccomp/i.test(String((err as Error).message))) {
         // Production policy: when seccomp is required, fail closed rather than
         // silently running without the profile.
          if (seccompRequired()) {
            this.logger.error('seccomp required but unavailable - execution rejected', {
              executionId,
              error: (err as Error).message,
            });
            throw err;
           }
          this.logger.warn('seccomp profile unavailable, development fallback to no seccomp', {
            executionId,
            error: (err as Error).message,
          });
          const fallback = {
            ...config,
            HostConfig: { ...(config.HostConfig as object) },
          } as Docker.ContainerCreateOptions;
          delete (fallback.HostConfig as Record<string, unknown>).SecurityOpt;
          return await this.docker.createContainer(fallback);
        }
      throw err;
    }
  }

  private async createProxyContainer(
    executionId: string,
    approvedDestinations: string[],
    networkName: string,
    attemptNumber: number = 1,
  ): Promise<Docker.Container> {
    const proxyConfig = {
      Image: EGRESS_PROXY_IMAGE,
      Entrypoint: ['/bin/sh'],
      Cmd: ['-c', 'node /proxy.js'],
      User: '1000',
      WorkingDir: '/app',
      Tty: false,
      Env: [
        `APPROVED_DESTINATIONS=${JSON.stringify(approvedDestinations)}`,
        `PROXY_PORT=${EGRESS_PROXY_PORT}`,
      ],
      HostConfig: {
        NetworkMode: networkName,
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'size=10M,mode=1777' },
        CapDrop: ['ALL'],
        Memory: EGRESS_PROXY_MEMORY_BYTES,
        CpuQuota: EGRESS_PROXY_CPU_QUOTA,
        CpuPeriod: EGRESS_PROXY_CPU_PERIOD,
        PidsLimit: 32,
        AutoRemove: false,
      },
      Labels: {
        'pe-hub.executionId': executionId,
        'pe-hub.component': 'egress-proxy',
        'pe-hub.attemptNumber': String(attemptNumber),
      },
    } as Docker.ContainerCreateOptions;

    return await this.docker.createContainer(proxyConfig);
  }

  private async runContainerUntilExit(
    container: Docker.Container,
    script: string,
    durationSeconds: number | undefined,
    originalHash?: string,
    instrumentedHash?: string,
    summaryMarkerParam?: string,
  ): Promise<ContainerResult> {
    const startedAt = new Date();
    const timeoutMs = (durationSeconds && durationSeconds > 0
      ? Math.min(durationSeconds * 1000, DEFAULT_RUNTIME_LIMITS.executionTimeoutMs)
      : DEFAULT_RUNTIME_LIMITS.executionTimeoutMs);

    const buffers: StreamBuffers = { stdout: [], stderr: [] };

    // Deliver the instrumented script via `docker exec` instead of stdin.
    // This Docker/daemon stack does not reliably deliver stdin EOF to the
    // container through the attach stream (k6 would hang waiting for EOF), and
    // putArchive is blocked by the read-only rootfs. The script is base64-encoded
    // and decoded into RUNTIME_SCRIPT_DIR (a writable tmpfs) by an exec, then
    // k6 runs from that path. No host bind mount is used and the read-only
    // rootfs is preserved.
    let exitCode: number | null;
    let timedOut: boolean;

    const scriptB64 = Buffer.from(script, 'utf8').toString('base64');
    const writeCmd = ['/bin/sh', '-c', `echo '${scriptB64}' | base64 -d > ${RUNTIME_SCRIPT_DIR}/script.js`];
    const writeResult = await this.runExec(container, writeCmd, Math.min(timeoutMs, 30_000), buffers);
    if (writeResult.timedOut) {
      try { await container.kill({ signal: 'SIGKILL' }); } catch { /* best effort */ }
      throw new Error('k6_write_timeout');
    }
    if (writeResult.exitCode !== 0) {
      throw new Error(`failed_to_write_script: exit ${writeResult.exitCode}`);
    }

    const runCmd = ['/bin/sh', '-c', `k6 run ${RUNTIME_SCRIPT_DIR}/script.js`];
    const runResult = await this.runExec(container, runCmd, timeoutMs, buffers);
    exitCode = runResult.exitCode;
    timedOut = runResult.timedOut;
    if (timedOut) {
      try { await container.kill({ signal: 'SIGKILL' }); } catch { /* best effort */ }
      exitCode = null;
    }

    const stdoutText = this.truncate(buffers.stdout);
    const stderrText = this.truncate(buffers.stderr);
    // k6 v2.4.0 handleSummary emits the summary marker; depending on the k6
    // version/stream routing it may arrive on stdout or stderr, so search both.
    const summarySource = stdoutText + '\n' + stderrText;

    let summary: unknown | null;
    const summaryMarker = summaryMarkerParam ?? DockerK6Executor.SUMMARY_MARKER;
    // Check for duplicate markers (spoofing detection)
    const markerCount = (summarySource.match(new RegExp(summaryMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
    if (markerCount > 1) {
      // Duplicate markers - reject (potential spoofing)
      summary = null;
    } else {
      const jsonStr = this.extractJsonAfterMarker(summarySource, summaryMarker) ?? '';
        // Bounded payload size check (1MB max)
        if (jsonStr.length > 1_000_000) {
          summary = null;
        } else {
          try {
            const parsed = JSON.parse(jsonStr.trim());
            // Validate: must be object with metrics
            if (parsed && typeof parsed === 'object' && parsed.metrics && typeof parsed.metrics === 'object') {
              const metrics = parsed.metrics as Record<string, unknown>;
              const metricKeys = Object.keys(metrics);
              // Reject empty metrics
              if (metricKeys.length === 0) {
                summary = null;
              } else {
                // Validate numeric values in at least one metric
                let hasValidMetric = false;
                for (const key of metricKeys) {
                  const m = metrics[key] as Record<string, unknown> | undefined;
                  if (m && typeof m === 'object' && m.values && typeof m.values === 'object') {
                    const vals = m.values as Record<string, unknown>;
                    if (Object.values(vals).some((v) => typeof v === 'number' && isFinite(v))) {
                      hasValidMetric = true;
                      break;
                    }
                  }
                }
                if (hasValidMetric) {
                  // Attach script hash metadata to summary
                  if (parsed && typeof parsed === 'object') {
                    (parsed as Record<string, unknown>)._pehub = {
                      originalScriptHash: originalHash ?? null,
                      instrumentedScriptHash: instrumentedHash ?? null,
                    };
                  }
                  summary = parsed;
                } else {
                  summary = null;
                }
              }
            } else {
              summary = null;
            }
          } catch {
            // Malformed JSON - leave summary null
            summary = null;
}
      }

  }

    // Fallback: try reading summary.json from container (forward-compat)
    if (summary === null) {
      try {
        const summaryBuf = await this.getContainerFile(
          container,
          RUNTIME_OUTPUT_DIR + '/summary.json',
          'summary.json',
        );
        if (summaryBuf) {
          summary = JSON.parse(summaryBuf.toString('utf8'));
        }
      } catch {
        // Summary file missing or malformed is not fatal; stdout/stderr remain.
        summary = null;
      }
    }

    const finishedAt = new Date();
    return {
      exitCode,
      stdout: stdoutText,
      stderr: stderrText,
      summary,
      startedAt,
      finishedAt,
      timedOut,
    };
  }

  /**
   * Run a command inside the container via `docker exec`, capturing demuxed
   * stdout/stderr and the exit code. Rejects/collects into buffers. On timeout
   * the caller kills the container and receives timedOut=true.
   */
  private async runExec(
    container: Docker.Container,
    cmd: string[],
    timeoutMs: number,
    buffers: StreamBuffers,
  ): Promise<{ exitCode: number | null; timedOut: boolean }> {
    const exec = await container.exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      User: K6_CONTAINER_USER,
    });
    const stream = await exec.start({ hijack: true, stdin: false });

    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    (this.docker as { modem: { demuxStream: (s: any, a: any, b: any) => void } }).modem
      .demuxStream(stream, stdoutStream, stderrStream);

    stdoutStream.on('data', (c: any) => buffers.stdout.push(Buffer.from(c)));
    stderrStream.on('data', (c: any) => buffers.stderr.push(Buffer.from(c)));

    let timedOut = false;
    let finished = false;
    const done = new Promise<void>((resolve) => {
      stream.on('end', () => { finished = true; resolve(); });
      stream.on('error', () => { finished = true; resolve(); });
      setTimeout(() => { if (!finished) resolve(); }, timeoutMs + 5000);
    });
    const timeout = new Promise<void>((resolve) =>
      setTimeout(() => { if (!timedOut) { timedOut = true; resolve(); } }, timeoutMs),
    );
    await Promise.race([done, timeout]);

    if (timedOut) {
      try { stream.destroy(); } catch { /* best effort */ }
      return { exitCode: null, timedOut: true };
    }

    let exitCode: number | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const insp = await exec.inspect();
        if (insp && insp.ExitCode !== null && insp.ExitCode !== undefined) {
          exitCode = insp.ExitCode;
          break;
        }
      } catch {
        // retry briefly; inspect may lag behind stream end
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { exitCode, timedOut: false };
  }

  /* ------------------------------------------------------------------ */
  /* Helpers                                                            */
  /* ------------------------------------------------------------------ */

  private async getContainerFile(
    container: Docker.Container,
    containerPath: string,
    fileName: string,
  ): Promise<Buffer | null> {
    const stream = await container.getArchive(containerPath);
    const chunks: Buffer[] = [];
    for await (const chunk of stream as unknown as AsyncIterable<any>) {
      chunks.push(Buffer.from(chunk));
    }
    const tar = Buffer.concat(chunks);
    return extractFileFromTar(tar, fileName);
  }

  private truncate(chunks: Buffer[]): string {
    let total = 0;
    const kept: Buffer[] = [];
    for (const c of chunks) {
      if (total + c.length > MAX_CAPTURED_OUTPUT_BYTES) {
        kept.push(c.subarray(0, MAX_CAPTURED_OUTPUT_BYTES - total));
        break;
      }
      kept.push(c);
      total += c.length;
    }
    return Buffer.concat(kept).toString('utf8');
  }

  private async removeContainer(container: Docker.Container | undefined): Promise<void> {
    if (!container) return;
    try {
      await container.stop({ t: 5 });
    } catch {
      // ignore
    }
    try {
      await container.remove({ force: true });
    } catch {
      // ignore
    }
  }

  private failResult(
    failureCode: string,
    failureMessage: string,
    startedAt?: Date,
  ): ExecutionResult {
    return {
      outcome: 'FAILED',
      failureCode,
      failureMessage,
      startedAt,
      finishedAt: new Date(),
    };
  }

  /**
   * Extract a balanced JSON object that starts at the first '{' after the given
   * marker. Handles log-wrapped output (e.g. msg="MARKER {json}") and trailing
   * log quoting by brace/bracket matching with string-escape awareness.
   */
  private extractJsonAfterMarker(text: string, marker: string): string | null {
    const markerIdx = text.indexOf(marker);
    if (markerIdx === -1) return null;
    const start = text.indexOf('{', markerIdx + marker.length);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') {
        inStr = true;
      } else if (c === '{' || c === '[') {
        depth++;
      } else if (c === '}' || c === ']') {
        depth--;
    if (depth === 0) {
      const raw = text.substring(start, i + 1);
      try { return JSON.parse('"' + raw + '"'); } catch { return raw; }
    }
      }
    }
    // Fallback: log-wrapped output may defeat brace/string tracking; take up
    // to the last '}' in the text (the summary is the only JSON object).
    const lastBrace = text.lastIndexOf('}');
    if (lastBrace >= start) {
      const raw = text.substring(start, lastBrace + 1);
      try { return JSON.parse('"' + raw + '"'); } catch { return raw; }
    }
    return null;
  }
}
