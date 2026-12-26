// Day 28 Part 3 — Dockerode Integration Test
// Path: WorkerService → DockerK6Executor → isolated k6 container → local nginx → terminal state
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const Docker = require('dockerode');
const { WorkerService } = require('../dist/worker/src/worker.service');
const { WorkerConfig } = require('../dist/worker/src/worker.config');
const { WorkerHealth } = require('../dist/worker/src/worker.health');
const { ExecutionPreparationService } = require('../dist/worker/src/execution/execution-preparation.service');
const { QueueService } = require('../dist/api/src/execution/queue.service');
const { PrismaService } = require('../dist/api/src/prisma/prisma.service');
const { StorageService } = require('../dist/api/src/storage/storage.service');
const { computeSnapshotHash } = require('../dist/api/src/execution/snapshot-hash');
const { createHash, randomUUID } = require('crypto');
const path = require('path');

const DATABASE_URL = 'postgresql://postgres:pehub@localhost:5432/pehub_test?schema=public';
const NETWORK = 'pehub-execution-net';
const SUBNET = '10.99.0.0/16';
const GATEWAY = '10.99.0.1';
const TEST_APP = 'pehub-local-test-app';
const K6_DIGEST = 'grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e';

let prisma, prismaSvc, queueSvc, worker, docker;
let testAppIp, appContainerId;

function dockerCmd(args) {
  const { execSync } = require('child_process');
  return execSync(`docker ${args}`, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).trim();
}

async function ensureNetwork() {
  try {
    dockerCmd(`network create --driver bridge --internal --subnet ${SUBNET} --gateway ${GATEWAY} ${NETWORK}`);
    console.log('  Network created:', NETWORK);
  } catch (e) {
    try {
      dockerCmd(`network inspect ${NETWORK}`);
      console.log('  Network already exists:', NETWORK);
    } catch (e2) {
      throw new Error(`Cannot create or verify network: ${e2.message}`);
    }
  }
}

async function startTestApp() {
  try { dockerCmd(`rm -f ${TEST_APP}`); } catch {}
  const id = dockerCmd(`run -d --name ${TEST_APP} --network ${NETWORK} nginx:alpine`);
  appContainerId = id.substring(0, 12);
  await new Promise(r => setTimeout(r, 3000));

  const inspect = JSON.parse(dockerCmd(`inspect ${TEST_APP}`));
  const netSettings = inspect[0].NetworkSettings.Networks[NETWORK];
  testAppIp = netSettings.IPAddress;
  console.log('  Test app started:', appContainerId, 'IP:', testAppIp);
  return testAppIp;
}

async function cleanup() {
  try { dockerCmd(`rm -f ${TEST_APP}`); } catch {}
  try { dockerCmd(`network rm ${NETWORK}`); } catch {}
  console.log('  Cleanup complete');
}

async function main() {
  const adapter = new PrismaPg({ connectionString: DATABASE_URL });
  prisma = new PrismaClient({ adapter });
  await prisma.$connect();
  prismaSvc = new PrismaService();
  await prismaSvc.$connect();
  queueSvc = new QueueService(prismaSvc);

  // Use the platform-appropriate Docker endpoint so the verification client
  // matches the executor (WSL/Linux => Unix socket; Windows => Desktop pipe).
  const dockerSocket = process.platform === 'win32'
    ? '\\\\.\\pipe\\dockerDesktopLinuxEngine'
    : '/var/run/docker.sock';
  docker = new Docker({ socketPath: dockerSocket });

  console.log('=== Day 28 Part 3: Dockerode Integration Test ===\n');

  try {
    console.log('1. Creating execution network...');
    await ensureNetwork();

    console.log('2. Starting local test app...');
    await startTestApp();

    console.log('3. Creating test execution...');
    const uid = randomUUID().slice(0, 8);
    const u = await prisma.user.create({ data: { email: `int-${uid}@test.com`, passwordHash: 'hash' } });
    const org = await prisma.organization.create({ data: { name: `Org-${uid}`, slug: `org-${uid}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: `Proj-${uid}` } });

    const scriptContent = `import http from 'k6/http';\nexport default function() {\n  http.get('http://${testAppIp}/');\n}\n`;
    const script = await prisma.testScript.create({
      data: { projectId: proj.id, name: 'IntScript', content: scriptContent },
    });

    const contentHash = createHash('sha256').update(scriptContent).digest('hex');
    const snapshot = {
      organizationId: org.id,
      projectId: proj.id,
      script: { id: script.id, version: script.version, contentHash },
      workloadProfile: null,
      scenario: null,
      executor: { type: 'k6', version: 'k6 v2.4.0' },
      durationSeconds: 10,
      targetEnvironment: null,
      approvedDestinations: [`http://${testAppIp}`],
      thresholds: [],
      secretReferences: [],
      secretVersions: [],
    };
    const snapshotHash = computeSnapshotHash(snapshot);

    const execution = await prisma.execution.create({
      data: {
        organizationId: org.id,
        projectId: proj.id,
        createdByUserId: u.id,
        scriptId: script.id,
        scriptVersion: script.version,
        scriptContentHash: contentHash,
        executorType: 'k6',
        executorVersion: 'k6 v2.4.0',
        status: 'CREATED',
        durationSeconds: 10,
        requestHash: createHash('sha256').update('req').digest('hex'),
        snapshot: snapshot,
        snapshotHash,
        attemptNumber: 0,
        version: 1,
        maxRetries: 0,
      },
    });
    await queueSvc.enqueue(execution.id);
    console.log('  Execution created:', execution.id);

    console.log('4. Creating WorkerService with DockerK6Executor...');
    const { DockerK6Executor } = require('../dist/worker/src/execution/docker-k6-executor');
    const executor = new DockerK6Executor(prismaSvc, queueSvc);

    const config = new WorkerConfig('integration-worker', DATABASE_URL, 50, 5, 60000, 1000);
    const health = new WorkerHealth('integration-worker');
    const prep = new ExecutionPreparationService();
    const storageSvc = new StorageService(prismaSvc);
    worker = new WorkerService(prismaSvc, queueSvc, storageSvc, config, health, prep, executor);

    console.log('5. Running execution through WorkerService → DockerK6Executor...');
    const startPromise = worker.start();

    let completed = false;
    for (let i = 0; i < 120; i++) {
      const row = await prisma.execution.findUnique({ where: { id: execution.id } });
      if (row.status === 'COMPLETED' || row.status === 'FAILED') {
        completed = true;
        console.log('  Execution reached terminal state:', row.status);
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }

    if (!completed) {
      throw new Error('Execution did not reach terminal state within timeout');
    }

    console.log('6. Verifying results...');
    const row = await prisma.execution.findUnique({ where: { id: execution.id } });
    console.log('  Status:', row.status);
    console.log('  Failure code:', row.failureCode);
    console.log('  Failure message:', row.failureMessage);
    console.log('  Started at:', row.startedAt);
    console.log('  Completed at:', row.completedAt);
    console.log('  Worker ID:', row.workerId);

    if (row.status !== 'COMPLETED') {
      throw new Error(`Expected COMPLETED, got ${row.status}`);
    }
    console.log('  ✅ Execution completed successfully');

    if (!row.startedAt || !row.completedAt) {
      throw new Error('startedAt or completedAt not set');
    }
    console.log('  ✅ startedAt and completedAt are set');

    if (row.workerId !== null) {
      throw new Error('Expected workerId to be null after completion');
    }
    console.log('  ✅ workerId cleared on terminal state');

    console.log('7. Verifying execution artifact (summary)...');
    const artifacts = await prisma.executionArtifact.findMany({ where: { executionId: execution.id } });
    if (artifacts.length === 0) {
      throw new Error('No execution artifacts found');
    }
    const summaryArtifact = artifacts.find(a => a.artifactType === 'k6_summary');
    if (!summaryArtifact) {
      throw new Error('No k6_summary artifact found');
    }
    console.log('  ✅ k6_summary artifact exists');
    console.log('  Artifact size:', summaryArtifact.size, 'bytes');
    console.log('  Artifact checksum:', summaryArtifact.checksum.substring(0, 16) + '...');

    console.log('8. Verifying container cleanup...');
    const containers = await docker.listContainers({ all: true });
    const k6Containers = containers.filter(c =>
      c.Image && c.Image.includes('grafana/k6')
    );
    if (k6Containers.length > 0) {
      throw new Error(`k6 containers still running: ${k6Containers.length}`);
    }
    console.log('  ✅ No k6 containers remaining');

    console.log('9. Verifying worker health...');
    const h = health.getHealth();
    console.log('  Health status:', h.status);
    console.log('  Active executions:', h.activeExecutions);
    if (h.activeExecutions !== 0) {
      throw new Error('Expected 0 active executions after completion');
    }
    console.log('  ✅ Worker health is clean');

    await worker.stop();
    await startPromise;

    console.log('\n=== ALL PART 3 VERIFICATIONS PASSED ===');
  } finally {
    await cleanup();
    if (worker) {
      try { await worker.stop(); } catch {}
    }
    await prismaSvc.$disconnect();
    await prisma.$disconnect();
  }
}

main().catch(e => {
  console.error('INTEGRATION TEST FAILED:', e.message);
  process.exit(1);
});
