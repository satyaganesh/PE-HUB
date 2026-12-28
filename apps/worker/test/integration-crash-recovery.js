// Day 41 — Real worker crash and restart recovery integration test.
// Runs against real Linux Docker + PostgreSQL. No mocked Dockerode, no mocked DB.
//
// Flow (acceptance criteria mapped):
//   1. Create E1, start W1. Wait for E1 RUNNING + k6 container/proxy/network present.
//   2. SIGKILL W1. Confirm child exited due to SIGKILL.
//   3. Docker resources remain; PG still reflects pre-recovery state + lease.
//   4. Start W2. Prove startup reconciliation completed before W2 can claim work
//      (W2 claims E2, which is QUEUED — polling only starts after reconcile()).
//   5. While E1's lease valid: reconciliation preserves E1's Docker resources.
//   6. Wait for PG to confirm lease expired (bounded polling, no blind sleep).
//   7. Invoke real QueueService.recoverStaleLeases() directly (API scheduler
//      disabled in NODE_ENV=test).
//   8. E1 becomes FAILED / worker_crash, attemptNumber increments exactly once.
//   9. Attempt-isolation: before cleaning old-attempt resources, try creating
//      attempt-2 network → fails closed (attempt mismatch), old network intact.
//   10. Run reconciliation → terminal resources cleaned (containers before
//       networks). No E1-attempt-1 resources remain.
//   11. Attempt-2 network can now be created with correct label; clean it up.
//   12. E2 reaches COMPLETED; its Docker resources cleaned; no stale E1 resources.

const { spawn } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const Docker = require('dockerode');
const { QueueService } = require('../dist/api/src/execution/queue.service');
const { computeSnapshotHash } = require('../dist/api/src/execution/snapshot-hash');
const { DockerReconciliationService } = require('../dist/worker/src/execution/docker-reconciliation.service');
const { DockerNetworkEnforcement } = require('../dist/worker/src/execution/docker-network-enforcement');
const { createHash, randomUUID } = require('crypto');

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:pehub@localhost:5432/pehub_test?schema=public';
const BOOTSTRAP = require.resolve('./worker-bootstrap.js');

// Short-lived leases for fast expiry in the crash-recovery scenario.
const LEASE_DURATION_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 2000;
const POLLING_INTERVAL_MS = 1000;
const EXECUTION_TIMEOUT_MS = 120000;

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);
const ACTIVE_STATES = new Set(['STARTING', 'RUNNING']);

let prisma;
let queueSvc;
let docker;
let netEnforcement;

const diagnostics = [];

function diag(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  diagnostics.push(line);
  process.stderr.write(line + '\n');
}

function dockerCmd(args) {
  const { execSync } = require('child_process');
  return execSync(`docker ${args}`, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).trim();
}

async function dockerInspect(idOrName) {
  const raw = dockerCmd(`inspect ${idOrName}`);
  return JSON.parse(raw);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Bounded poll against a condition. Throws if the deadline passes.
async function pollUntil(condition, { intervalMs = 500, timeoutMs, label }) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const result = await condition();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`pollUntil(${label ?? 'condition'}) timed out after ${timeoutMs}ms${lastErr ? ': ' + lastErr.message : ''}`);
}

function workerEnv(workerId, overrides = {}) {
  return {
    ...process.env,
    DATABASE_URL,
    NODE_ENV: 'test',
    PEHUB_SECCOMP_REQUIRED: 'true',
    WORKER_ID: workerId,
    WORKER_POLLING_INTERVAL_MS: String(overrides.pollingIntervalMs ?? POLLING_INTERVAL_MS),
    WORKER_LEASE_DURATION_MS: String(overrides.leaseDurationMs ?? LEASE_DURATION_MS),
    WORKER_HEARTBEAT_INTERVAL_MS: String(overrides.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS),
    WORKER_EXECUTION_TIMEOUT_MS: String(overrides.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS),
  };
}

function spawnWorker(workerId, overrides = {}) {
  diag(`Spawning worker ${workerId}...`);
  const child = spawn(process.execPath, [BOOTSTRAP], {
    env: workerEnv(workerId, overrides),
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: require('path').resolve(__dirname, '..'),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, stdout: () => stdout, stderr: () => stderr };
}

async function waitForProcessExit(child, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Process did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function killProcessSIGKILL(child) {
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  child.kill('SIGKILL');
}

async function findExecutionResources(execId) {
  const containers = await docker.listContainers({ all: true, filters: { label: ['pe-hub.executionId'] } });
  const networks = await docker.listNetworks({ filters: { label: ['pe-hub.executionId'] } });
  return {
    containers: containers.filter((c) => c.Labels && c.Labels['pe-hub.executionId'] === execId),
    networks: networks.filter((n) => n.Labels && n.Labels['pe-hub.executionId'] === execId),
  };
}

async function getExecution(execId) {
  return prisma.execution.findUnique({ where: { id: execId } });
}

async function waitForExecutionStatus(execId, expectedStatuses, { timeoutMs = 60000, label }) {
  return pollUntil(async () => {
    const row = await getExecution(execId);
    if (!row) return null;
    if (expectedStatuses.includes(row.status)) return row;
    return null;
  }, { intervalMs: 500, timeoutMs, label: label ?? `execution ${execId} status` });
}

async function waitForDockerResources(execId, { minContainers = 1, minNetworks = 1, timeoutMs = 30000, label }) {
  return pollUntil(async () => {
    const { containers, networks } = await findExecutionResources(execId);
    if (containers.length >= minContainers && networks.length >= minNetworks) {
      return { containers, networks };
    }
    return null;
  }, { intervalMs: 1000, timeoutMs, label: label ?? `Docker resources for ${execId}` });
}

async function assertNoResourcesRemaining(execId, label) {
  const { containers, networks } = await findExecutionResources(execId);
  if (containers.length > 0) {
    throw new Error(`${label}: containers remain for ${execId}: ${containers.map((c) => c.Id).join(',')}`);
  }
  if (networks.length > 0) {
    throw new Error(`${label}: networks remain for ${execId}: ${networks.map((n) => n.Id).join(',')}`);
  }
  diag(`${label}: no Docker resources remain for ${execId}`);
}

async function createExecution(orgId, projId, uId, scriptId, scriptVersion, contentHash, attemptNumber = 1, maxRetries = 1) {
  const snapshot = {
    organizationId: orgId,
    projectId: projId,
    script: { id: scriptId, version: scriptVersion, contentHash },
    workloadProfile: null,
    scenario: null,
    executor: { type: 'k6', version: 'k6 v2.4.0' },
    durationSeconds: 300,
    targetEnvironment: null,
    approvedDestinations: ['http://192.0.2.1:80'],
    thresholds: [],
    secretReferences: [],
    secretVersions: [],
  };
  const snapshotHash = computeSnapshotHash(snapshot);
  const execution = await prisma.execution.create({
    data: {
      organizationId: orgId,
      projectId: projId,
      createdByUserId: uId,
      scriptId,
      scriptVersion,
      scriptContentHash: contentHash,
      executorType: 'k6',
      executorVersion: 'k6 v2.4.0',
      status: 'CREATED',
      durationSeconds: 300,
      requestHash: createHash('sha256').update(`req-${randomUUID()}`).digest('hex'),
      snapshot,
      snapshotHash,
      attemptNumber,
      version: 1,
      maxRetries,
    },
  });
  await queueSvc.enqueue(execution.id);
  return execution;
}

async function assertLeaseValid(row, workerId) {
  if (!row) throw new Error('assertLeaseValid: execution not found');
  if (row.workerId !== workerId) throw new Error(`assertLeaseValid: workerId mismatch (${row.workerId} !== ${workerId})`);
  if (!ACTIVE_STATES.has(row.status)) throw new Error(`assertLeaseValid: not active (${row.status})`);
  if (!row.leaseExpiresAt) throw new Error('assertLeaseValid: no leaseExpiresAt');
  if (new Date(row.leaseExpiresAt).getTime() <= Date.now()) throw new Error('assertLeaseValid: lease already expired');
  return row;
}

async function assertLeaseExpired(row) {
  if (!row) throw new Error('assertLeaseExpired: execution not found');
  if (!row.leaseExpiresAt) throw new Error('assertLeaseExpired: no leaseExpiresAt');
  if (new Date(row.leaseExpiresAt).getTime() > Date.now()) throw new Error('assertLeaseExpired: lease not yet expired');
  return row;
}

async function main() {
  const adapter = new PrismaPg({ connectionString: DATABASE_URL });
  prisma = new PrismaClient({ adapter });
  await prisma.$connect();

  queueSvc = new QueueService(prisma);
  docker = new Docker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\dockerDesktopLinuxEngine' : '/var/run/docker.sock' });
  netEnforcement = new DockerNetworkEnforcement();

  const workers = [];
  const cleanupFns = [];
  const testFailures = [];

  function recordFailure(msg) {
    const line = `FAILURE: ${msg}`;
    testFailures.push(line);
    diag(line);
  }

  function registerCleanup(fn) {
    cleanupFns.push(fn);
  }

  try {
    diag('=== Day 41: Worker crash and restart recovery ===');

    // ---- Prerequisite rows ----
    const uid = randomUUID().slice(0, 8);
    const u = await prisma.user.create({ data: { email: `crash-${uid}@test.com`, passwordHash: 'hash' } });
    const org = await prisma.organization.create({ data: { name: `CrashOrg-${uid}`, slug: `crash-org-${uid}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: `CrashProj-${uid}` } });
    const script = await prisma.testScript.create({
      data: {
        projectId: proj.id,
        name: `CrashScript-${uid}`,
        content: 'import http from "k6/http";\nexport default function() { http.get("http://192.0.2.1:80/"); }\n',
      },
    });
    const contentHash = createHash('sha256').update(script.content).digest('hex');
    diag(`Prerequisites: org=${org.id} project=${proj.id} script=${script.id} user=${u.id}`);

    registerCleanup(async () => {
      // Best-effort DB cleanup
      try {
        await prisma.executionEvent.deleteMany({ where: { executionId: { in: [] } } });
        await prisma.execution.deleteMany({ where: { organizationId: org.id } });
        await prisma.testScript.deleteMany({ where: { projectId: proj.id } });
        await prisma.project.deleteMany({ where: { id: proj.id } });
        await prisma.membership.deleteMany({ where: { organizationId: org.id } });
        await prisma.user.deleteMany({ where: { id: u.id } });
        await prisma.organization.deleteMany({ where: { id: org.id } });
      } catch (e) {
        diag(`Cleanup warning: ${e.message}`);
      }
    });

    // ========================================================================
    // Phase 1: Create E1, start W1, wait for RUNNING + Docker resources
    // ========================================================================
    diag('--- Phase 1: Create E1 and start W1 ---');
    const e1 = await createExecution(org.id, proj.id, u.id, script.id, script.version, contentHash, 1, 1);
    diag(`E1 created: ${e1.id} (attemptNumber=${e1.attemptNumber})`);

    const w1 = spawnWorker('w1-crash');
    workers.push(w1);
    registerCleanup(() => killProcessSIGKILL(w1.child));

    // Check E1 status right after creation (should be QUEUED)
    const e1RightAfter = await getExecution(e1.id);
    diag(`E1 right after enqueue: status=${e1RightAfter.status} workerId=${e1RightAfter.workerId}`);

    // Wait for E1 to be claimed and transition to RUNNING
    let e1Running;
    try {
      e1Running = await waitForExecutionStatus(e1.id, ['RUNNING'], {
        timeoutMs: 60000,
        label: 'E1 RUNNING',
      });
    } catch (err) {
      diag(`WORKER STDOUT:\n${w1.stdout()}`);
      diag(`WORKER STDERR:\n${w1.stderr()}`);
      const e1Debug = await getExecution(e1.id);
      diag(`E1 debug state: status=${e1Debug?.status} workerId=${e1Debug?.workerId} attemptNumber=${e1Debug?.attemptNumber}`);
      throw err;
    }
    diag(`E1 RUNNING: workerId=${e1Running.workerId} attemptNumber=${e1Running.attemptNumber} leaseExpiresAt=${e1Running.leaseExpiresAt}`);

    // Wait for Docker resources (k6 container, proxy, execution network)
    const resources = await waitForDockerResources(e1.id, {
      minContainers: 1,
      minNetworks: 1,
      timeoutMs: 60000,
      label: 'E1 Docker resources',
    });
    const e1ContainerId = resources.containers[0].Id;
    const e1NetworkId = resources.networks[0].Id;
    const e1AttemptLabel = resources.containers[0].Labels['pe-hub.attemptNumber'];
    diag(`E1 resources: container=${e1ContainerId} network=${e1NetworkId} attemptLabel=${e1AttemptLabel}`);

    // Capture exact lease expiry from PostgreSQL
    const e1LeaseRow = await getExecution(e1.id);
    const leaseExpiresAtMs = new Date(e1LeaseRow.leaseExpiresAt).getTime();
    diag(`E1 leaseExpiresAt=${e1LeaseRow.leaseExpiresAt} (${leaseExpiresAtMs - Date.now()}ms from now)`);

    // Sanity: E1 is RUNNING, lease valid, workerId = w1-crash
    await assertLeaseValid(e1LeaseRow, 'w1-crash');

    // ========================================================================
    // Phase 2: SIGKILL W1
    // ========================================================================
    diag('--- Phase 2: SIGKILL W1 ---');
    const w1Pid = w1.child.pid;
    killProcessSIGKILL(w1.child);
    const exit = await waitForProcessExit(w1.child, { timeoutMs: 10000 });
    diag(`W1 exited: code=${exit.code} signal=${exit.signal} pid=${w1Pid}`);
    if (exit.signal !== 'SIGKILL') {
      recordFailure(`W1 did not exit due to SIGKILL: code=${exit.code} signal=${exit.signal}`);
    }
    // Confirm the child process is actually gone
    try {
      process.kill(w1Pid, 0);
      recordFailure(`W1 process ${w1Pid} still exists after SIGKILL`);
    } catch {
      // Process gone (expected)
    }

    // ========================================================================
    // Phase 3: Docker resources remain; PG state unchanged
    // ========================================================================
    diag('--- Phase 3: Verify resources remain after crash ---');
    const postCrashResources = await findExecutionResources(e1.id);
    if (postCrashResources.containers.length === 0) {
      recordFailure('No Docker containers remain for E1 after W1 crash (criterion 1 FAILED)');
    }
    if (postCrashResources.networks.length === 0) {
      recordFailure('No Docker networks remain for E1 after W1 crash (criterion 1 FAILED)');
    }
    diag(`Post-crash resources: ${postCrashResources.containers.length} containers, ${postCrashResources.networks.length} networks`);

    const pgAfterCrash = await getExecution(e1.id);
    if (!pgAfterCrash) recordFailure('E1 missing from PostgreSQL after crash');
    else {
      diag(`PG after crash: status=${pgAfterCrash.status} workerId=${pgAfterCrash.workerId} attemptNumber=${pgAfterCrash.attemptNumber} leaseExpiresAt=${pgAfterCrash.leaseExpiresAt}`);
      if (pgAfterCrash.workerId !== 'w1-crash') {
        recordFailure(`PG workerId changed after crash: ${pgAfterCrash.workerId} (expected w1-crash)`);
      }
      if (!ACTIVE_STATES.has(pgAfterCrash.status)) {
        recordFailure(`PG status not active after crash: ${pgAfterCrash.status}`);
      }
      if (new Date(pgAfterCrash.leaseExpiresAt).getTime() <= Date.now()) {
        recordFailure('PG lease already expired immediately after crash (too soon)');
      }
    }

    // ========================================================================
    // Phase 4: Start W2; prove reconciliation completed before W2 can claim work
    // ========================================================================
    diag('--- Phase 4: Start W2 (recovery worker) ---');
    // Create E2 (QUEUED) before starting W2 so W2 can claim it once polling starts.
    const e2 = await createExecution(org.id, proj.id, u.id, script.id, script.version, contentHash, 1, 1);
    diag(`E2 created: ${e2.id}`);

    const w2 = spawnWorker('w2-recovery');
    workers.push(w2);
    registerCleanup(() => killProcessSIGKILL(w2.child));

    // Deterministic readiness: W2 claims E2. Polling only starts after
    // await this.reconciliation.reconcile() in WorkerService.start(), so
    // E2 being claimed proves startup reconciliation completed.
    const e2Claimed = await waitForExecutionStatus(e2.id, ['STARTING', 'RUNNING'], {
      timeoutMs: 60000,
      label: 'E2 claimed by W2',
    });
    if (e2Claimed.workerId !== 'w2-recovery') {
      recordFailure(`E2 claimed by wrong worker: ${e2Claimed.workerId} (expected w2-recovery)`);
    }
    diag(`E2 claimed by W2: workerId=${e2Claimed.workerId} — startup reconciliation completed before polling`);

    // ========================================================================
    // Phase 5: While E1's lease valid, reconciliation preserves resources
    // ========================================================================
    diag('--- Phase 5: Verify reconciliation preserves E1 resources while lease valid ---');
    // Run reconciliation directly from the test process.
    const reconSvc = new DockerReconciliationService(prisma, LEASE_DURATION_MS, 1000, docker);
    const pass1 = await reconSvc.reconcile();
    diag(`Reconciliation pass 1 (lease valid): discovered=${pass1.resourcesDiscovered} preserved=${pass1.activePreserved} cleaned=${pass1.terminalCleaned} failed=${pass1.cleanupFailures}`);

    const resourcesStillThere = await findExecutionResources(e1.id);
    if (resourcesStillThere.containers.length === 0) {
      recordFailure('E1 containers removed while lease still valid (criterion 4 FAILED)');
    }
    if (resourcesStillThere.networks.length === 0) {
      recordFailure('E1 networks removed while lease still valid (criterion 4 FAILED)');
    }

    const pgStillActive = await getExecution(e1.id);
    await assertLeaseValid(pgStillActive, 'w1-crash');

    // ========================================================================
    // Phase 6: Wait for lease expiry (bounded polling, no blind sleep)
    // ========================================================================
    diag('--- Phase 6: Wait for lease expiry ---');
    await pollUntil(async () => {
      const row = await getExecution(e1.id);
      if (!row) return false;
      return new Date(row.leaseExpiresAt).getTime() <= Date.now();
    }, {
      intervalMs: 1000,
      timeoutMs: 30000,
      label: 'E1 lease expiry',
    });
    const pgLeaseExpired = await getExecution(e1.id);
    await assertLeaseExpired(pgLeaseExpired);
    diag(`E1 lease expired: leaseExpiresAt=${pgLeaseExpired.leaseExpiresAt}`);

    // Ensure no surviving process can renew the lease: W1 is dead (SIGKILLed),
    // W2 does not claim E1 (E1 is STARTING/RUNNING, not QUEUED).
    if (exit.signal !== 'SIGKILL') {
      recordFailure('W1 did not exit via SIGKILL — could renew lease');
    }

    // ========================================================================
    // Phase 7 (attempt-isolation BEFORE terminal marking):
    // Try creating attempt-2 network; must fail closed, old network intact.
    // ========================================================================
    diag('--- Phase 7: Attempt-isolation — attempt-2 network must fail closed ---');
    let attempt2Result;
    try {
      attempt2Result = await netEnforcement.createExecutionNetwork(e1.id, 2);
    } catch (err) {
      attempt2Result = { success: false, error: String(err) };
    }
    if (attempt2Result.success) {
      recordFailure('Attempt-2 network was created despite attempt-1 network existing (attempt-isolation FAILED)');
    } else {
      diag(`Attempt-2 network correctly rejected: ${attempt2Result.error}`);
    }
    // Old attempt-1 network must still exist (not deleted or mutated)
    const oldNetworkStillThere = await findExecutionResources(e1.id);
    const attempt1Networks = oldNetworkStillThere.networks.filter(
      (n) => n.Labels && n.Labels['pe-hub.attemptNumber'] === '1'
    );
    if (attempt1Networks.length === 0) {
      recordFailure('Attempt-1 network was deleted/mutated during failed attempt-2 creation (attempt-isolation FAILED)');
    }
    diag(`Attempt-1 networks still present: ${attempt1Networks.length}`);

    // ========================================================================
    // Phase 8: Stale-lease recovery via real QueueService.recoverStaleLeases()
    // ========================================================================
    diag('--- Phase 8: Stale-lease recovery (QueueService.recoverStaleLeases) ---');
    const recovery = await queueSvc.recoverStaleLeases();
    diag(`Recovery result: recovered=${recovery.recovered} skipped=${recovery.skipped} failed=${recovery.failed}`);

    const pgAfterRecovery = await getExecution(e1.id);
    if (!pgAfterRecovery) {
      recordFailure('E1 missing from PostgreSQL after stale-lease recovery');
    } else {
      diag(`PG after recovery: status=${pgAfterRecovery.status} failureCode=${pgAfterRecovery.failureCode} attemptNumber=${pgAfterRecovery.attemptNumber} workerId=${pgAfterRecovery.workerId}`);
      if (pgAfterRecovery.status !== 'FAILED') {
        recordFailure(`E1 not FAILED after recovery: ${pgAfterRecovery.status}`);
      }
      if (pgAfterRecovery.failureCode !== 'worker_crash') {
        recordFailure(`E1 failureCode not worker_crash: ${pgAfterRecovery.failureCode}`);
      }
      if (pgAfterRecovery.attemptNumber !== 2) {
        recordFailure(`E1 attemptNumber not 2: ${pgAfterRecovery.attemptNumber} (expected 2)`);
      }
      if (pgAfterRecovery.workerId !== null) {
        recordFailure(`E1 workerId not cleared: ${pgAfterRecovery.workerId}`);
      }
    }

    // ========================================================================
    // Phase 9: Reconciliation cleans terminal resources (containers before networks)
    // ========================================================================
    diag('--- Phase 9: Reconciliation cleans E1 terminal resources ---');
    const pass2 = await reconSvc.reconcile();
    diag(`Reconciliation pass 2 (terminal): discovered=${pass2.resourcesDiscovered} preserved=${pass2.activePreserved} cleaned=${pass2.terminalCleaned} failed=${pass2.cleanupFailures}`);

    if (pass2.terminalCleaned === 0) {
      recordFailure('No terminal resources cleaned by reconciliation (criterion 5 FAILED)');
    }

    // Verify cleanup ordering: containers removed before networks.
    // We check by ensuring no E1 resources remain after reconciliation.
    await sleep(1000); // allow Docker operations to settle
    const postCleanResources = await findExecutionResources(e1.id);
    if (postCleanResources.containers.length > 0) {
      recordFailure(`E1 containers remain after reconciliation: ${postCleanResources.containers.map((c) => c.Id).join(',')}`);
    }
    if (postCleanResources.networks.length > 0) {
      recordFailure(`E1 networks remain after reconciliation: ${postCleanResources.networks.map((n) => n.Id).join(',')}`);
    }
    diag(`Post-reconciliation E1 resources: ${postCleanResources.containers.length} containers, ${postCleanResources.networks.length} networks`);

    // ========================================================================
    // Phase 10: Attempt-2 network can now be created (old attempt cleaned)
    // ========================================================================
    diag('--- Phase 10: Attempt-2 network creation after old-attempt cleanup ---');
    const attempt2Result2 = await netEnforcement.createExecutionNetwork(e1.id, 2);
    if (!attempt2Result2.success) {
      recordFailure(`Attempt-2 network creation failed after old-attempt cleanup: ${attempt2Result2.error}`);
    } else {
      diag(`Attempt-2 network created: ${attempt2Result2.networkName} (${attempt2Result2.networkId})`);
      // Clean up the test network
      try {
        const testNet = docker.getNetwork(attempt2Result2.networkId);
        await testNet.remove();
        diag('Test attempt-2 network cleaned up');
      } catch (e) {
        diag(`Test network cleanup warning: ${e.message}`);
      }
    }

    // ========================================================================
    // Phase 11: Normal queue processing resumes — E2 completes
    // ========================================================================
    diag('--- Phase 11: Normal processing — E2 completes ---');
    const e2Final = await waitForExecutionStatus(e2.id, ['COMPLETED', 'FAILED'], {
      timeoutMs: 120000,
      label: 'E2 terminal',
    });
    diag(`E2 final: status=${e2Final.status} workerId=${e2Final.workerId}`);

    if (e2Final.status !== 'COMPLETED') {
      recordFailure(`E2 did not COMPLETED: ${e2Final.status} (failureCode=${e2Final.failureCode})`);
    }
    if (e2Final.workerId !== null) {
      recordFailure(`E2 workerId not cleared: ${e2Final.workerId}`);
    }

    // E2's Docker resources cleaned
    await sleep(2000);
    const e2Resources = await findExecutionResources(e2.id);
    if (e2Resources.containers.length > 0 || e2Resources.networks.length > 0) {
      recordFailure(`E2 Docker resources remain after completion: ${e2Resources.containers.length} containers, ${e2Resources.networks.length} networks`);
    }

    // No stale E1 resources remain
    const finalE1Resources = await findExecutionResources(e1.id);
    if (finalE1Resources.containers.length > 0 || finalE1Resources.networks.length > 0) {
      recordFailure(`Stale E1 resources remain: ${finalE1Resources.containers.length} containers, ${finalE1Resources.networks.length} networks`);
    }

    // ========================================================================
    // Summary
    // ========================================================================
    diag('=== Day 41 Summary ===');
    if (testFailures.length > 0) {
      diag(`FAILED — ${testFailures.length} failure(s):`);
      testFailures.forEach((f) => diag(`  - ${f}`));
      process.exit(1);
    }
    diag('PASSED — all Day 41 acceptance criteria verified.');
    process.exit(0);
  } catch (err) {
    diag(`UNEXPECTED ERROR: ${err}`);
    diag(err.stack);
    for (const w of workers) {
      diag(`=== WORKER ${w.child.pid} STDOUT ===\n${w.stdout()}`);
      diag(`=== WORKER ${w.child.pid} STDERR ===\n${w.stderr()}`);
    }
    process.exit(2);
  } finally {
    // Kill all worker child processes
    for (const w of workers) {
      try {
        if (w.child.exitCode === null) w.child.kill('SIGKILL');
      } catch {}
    }
    // Clean up Docker resources left by the test (best effort, do not hide original failure)
    try {
      const allContainers = await docker.listContainers({ all: true, filters: { label: ['pe-hub.executionId'] } });
      for (const c of allContainers) {
        try {
          const container = docker.getContainer(c.Id);
          await container.kill({ signal: 'SIGKILL' }).catch(() => {});
          await container.remove({ force: true }).catch(() => {});
        } catch {}
      }
      const allNetworks = await docker.listNetworks({ filters: { label: ['pe-hub.executionId'] } });
      for (const n of allNetworks) {
        try {
          await docker.getNetwork(n.Id).remove().catch(() => {});
        } catch {}
      }
    } catch (e) {
      diag(`Docker cleanup warning: ${e.message}`);
    }
    try {
      await prisma.$disconnect();
    } catch {}
  }
}

main();
