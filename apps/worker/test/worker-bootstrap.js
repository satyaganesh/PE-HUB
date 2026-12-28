// Day 41 — Worker bootstrap for crash/recovery testing.
// Starts the real WorkerService as a standalone process so it can be SIGKILLed.
// No mocked Dockerode — uses real Docker daemon via dockerode.

const { WorkerService } = require('../dist/worker/src/worker.service');
const { WorkerConfig } = require('../dist/worker/src/worker.config');
const { WorkerHealth } = require('../dist/worker/src/worker.health');
const { ExecutionPreparationService } = require('../dist/worker/src/execution/execution-preparation.service');
const { QueueService } = require('../dist/api/src/execution/queue.service');
const { PrismaService } = require('../dist/api/src/prisma/prisma.service');
const { StorageService } = require('../dist/api/src/storage/storage.service');
const { DockerK6Executor } = require('../dist/worker/src/execution/docker-k6-executor');
const { DockerNetworkEnforcement } = require('../dist/worker/src/execution/docker-network-enforcement');
const { DockerReconciliationService } = require('../dist/worker/src/execution/docker-reconciliation.service');

const DATABASE_URL = process.env.DATABASE_URL;
const WORKER_ID = process.env.WORKER_ID || 'crash-test-worker';
const POLLING_INTERVAL_MS = Number(process.env.WORKER_POLLING_INTERVAL_MS || '2000');
const LEASE_DURATION_MS = Number(process.env.WORKER_LEASE_DURATION_MS || '30000');
const HEARTBEAT_INTERVAL_MS = Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS || '5000');
const EXECUTION_TIMEOUT_MS = Number(process.env.WORKER_EXECUTION_TIMEOUT_MS || '120000');

let shuttingDown = false;

async function main() {
  const prisma = new PrismaService();
  await prisma.$connect();

  const queueSvc = new QueueService(prisma);
  const config = new WorkerConfig(WORKER_ID, DATABASE_URL, POLLING_INTERVAL_MS, 5, LEASE_DURATION_MS, HEARTBEAT_INTERVAL_MS, EXECUTION_TIMEOUT_MS);
  const health = new WorkerHealth(WORKER_ID);
  const prep = new ExecutionPreparationService();
  const storageSvc = new StorageService(prisma);
  const networkEnforcement = new DockerNetworkEnforcement();
  const executor = new DockerK6Executor(prisma, queueSvc, networkEnforcement);
  const reconciliation = new DockerReconciliationService(prisma);

  const worker = new WorkerService(prisma, queueSvc, storageSvc, config, health, prep, executor, reconciliation);

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await worker.stop(); } catch {}
    await prisma.$disconnect();
    process.exit(0);
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  console.log(`[bootstrap] WorkerService starting: workerId=${WORKER_ID}`);
  await worker.start();
}

main().catch((err) => {
  console.error('[bootstrap] Fatal:', err);
  process.exit(1);
});
