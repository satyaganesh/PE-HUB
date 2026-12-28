import { Injectable, Logger, Optional } from '@nestjs/common';
import Docker from 'dockerode';
import { PrismaService } from '../../../api/src/prisma/prisma.service';

export interface ReconciliationCounters {
  resourcesDiscovered: number;
  activePreserved: number;
  terminalCleaned: number;
  unknownQuarantined: number;
  cleanupFailures: number;
  durationMs: number;
}

@Injectable()
export class DockerReconciliationService {
  private readonly logger = new Logger(DockerReconciliationService.name);
  private readonly docker: Docker;
  private running = false;
  private activePromise: Promise<ReconciliationCounters> | null = null;

  private readonly graceMs: number;
  private readonly intervalMs: number;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() graceMs?: number,
    @Optional() intervalMs?: number,
    @Optional() docker?: Docker,
    @Optional() clock?: () => number,
  ) {
    this.docker = docker ?? new Docker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\dockerDesktopLinuxEngine' : '/var/run/docker.sock' });
    this.graceMs = graceMs ?? Number(process.env.RECONCILIATION_ORPHAN_GRACE_MS ?? 300_000);
    this.intervalMs = intervalMs ?? Number(process.env.RECONCILIATION_INTERVAL_MS ?? 60_000);
    this.clock = clock ?? (() => Date.now());
  }

  private readonly clock: () => number;

  get interval(): number { return this.intervalMs; }

  async reconcile(): Promise<ReconciliationCounters> {
    if (this.activePromise) {
      this.logger.debug('Reconciliation already in progress; skipping');
      return this.activePromise;
    }
    const promise = this.runPass();
    this.activePromise = promise;
    try {
      return await promise;
    } finally {
      this.activePromise = null;
    }
  }

  private async runPass(): Promise<ReconciliationCounters> {
    const start = this.clock();
    const counters: ReconciliationCounters = {
      resourcesDiscovered: 0,
      activePreserved: 0,
      terminalCleaned: 0,
      unknownQuarantined: 0,
      cleanupFailures: 0,
      durationMs: 0,
    };

    let containers: Docker.ContainerInfo[];
    let networks: Docker.NetworkInspectInfo[];
    try {
      containers = await this.docker.listContainers({ all: true, filters: { label: ['pe-hub.executionId'] } });
      networks = await this.docker.listNetworks({ filters: { label: ['pe-hub.executionId'] } });
    } catch (err) {
      this.logger.error('Docker unavailable during reconciliation', { error: String(err) });
      counters.durationMs = this.clock() - start;
      return counters;
    }

    // Group by executionId
    const execIds = new Set<string>();
    for (const c of containers) {
      const id = c.Labels?.['pe-hub.executionId'];
      if (id) execIds.add(id);
    }
    for (const n of networks) {
      const id = (n as any).Labels?.['pe-hub.executionId'];
      if (id) execIds.add(id);
    }
    counters.resourcesDiscovered = containers.length + networks.length;

    // Batch DB lookup
    let rows: { id: string; status: string; leaseExpiresAt: Date | null; attemptNumber: number }[] = [];
    let dbOk = true;
    try {
      rows = await (this.prisma as any).execution.findMany({
        where: { id: { in: [...execIds] } },
        select: { id: true, status: true, leaseExpiresAt: true, attemptNumber: true },
      });
    } catch (err) {
      dbOk = false;
      this.logger.error('Database unavailable during reconciliation; preserving all resources', { error: String(err) });
    }

    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const execId of execIds) {
      const row = byId.get(execId);

      // DB failure or absent row handling
      if (!dbOk) {
        // preserve
        counters.activePreserved += 1;
        continue;
      }

      if (!row) {
        // Orphan candidate: quarantine with grace period + second lookup
        const ownedResources = [
          ...containers.filter((c) => c.Labels?.['pe-hub.executionId'] === execId),
          ...networks.filter((n) => (n as any).Labels?.['pe-hub.executionId'] === execId),
        ];
        // Check age via Docker Created timestamp
        const newestCreated = Math.max(...ownedResources.map((r: any) => (r.Created ?? r.created ?? this.clock() / 1000) * 1000));
        if (this.clock() - newestCreated < this.graceMs) {
          counters.unknownQuarantined += 1;
          this.logger.warn('Quarantined orphan resource (grace period)', { executionId: execId });
          continue;
        }
        // Second DB lookup
        let second: any;
        try {
          second = await (this.prisma as any).execution.findUnique({ where: { id: execId }, select: { id: true } });
        } catch (err) {
          this.logger.error('Second DB lookup failed; preserving resources', { executionId: execId, error: String(err) });
          counters.activePreserved += 1;
          continue;
        }
        if (second) {
          // row appeared; re-evaluate next pass
          counters.activePreserved += 1;
          continue;
        }
        // Confirmed orphan: clean
        await this.cleanExecution(execId, containers, networks, counters, undefined);
        continue;
      }

      const terminal = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'STOPPED', 'CANCELLED'].includes(row.status);
      const activeValidLease =
        (row.status === 'STARTING' || row.status === 'RUNNING') &&
        row.leaseExpiresAt !== null &&
        new Date(row.leaseExpiresAt).getTime() > this.clock();

      if (activeValidLease) {
        counters.activePreserved += 1;
        continue;
      }

      if (!terminal) {
        // Expired but not yet recovered (or unknown status) -> preserve
        counters.activePreserved += 1;
        continue;
      }

      // Terminal -> clean all resources for this execution. No attempt is in
      // flight after a terminal transition, so old-attempt resources left over
      // from a crashed previous attempt must be reclaimed as well.
      await this.cleanExecution(execId, containers, networks, counters, undefined);
    }

    counters.durationMs = this.clock() - start;
    this.logger.log('Reconciliation pass completed', counters);
    return counters;
  }

  private async cleanExecution(
    execId: string,
    containers: Docker.ContainerInfo[],
    networks: Docker.NetworkInspectInfo[],
    counters: ReconciliationCounters,
    expectedAttempt: number | undefined,
  ): Promise<void> {
    // Re-check authoritative state immediately before deletion to close the
    // race between initial lookup and cleanup. If the execution has become
    // active or acquired a valid lease, preserve its resources.
    try {
      const fresh = await (this.prisma as any).execution.findUnique({
        where: { id: execId },
        select: { status: true, leaseExpiresAt: true },
      });
      if (!fresh) {
        // still absent; proceed only if still beyond grace (handled by caller)
      } else {
        const terminal = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'STOPPED', 'CANCELLED'].includes(fresh.status);
        const activeValidLease =
          (fresh.status === 'STARTING' || fresh.status === 'RUNNING') &&
          fresh.leaseExpiresAt !== null &&
          new Date(fresh.leaseExpiresAt).getTime() > this.clock();
        if (!terminal || activeValidLease) {
          this.logger.log('Skipping cleanup; execution no longer terminal/eligible', { executionId: execId, status: fresh.status });
          return;
        }
      }
    } catch (err) {
      this.logger.error('Re-check failed; preserving resources', { executionId: execId, error: String(err) });
      return;
    }
    const execContainers = containers
      .filter((c) => c.Labels?.['pe-hub.executionId'] === execId)
      .filter((c) => {
        const labelAttempt = c.Labels?.['pe-hub.attemptNumber'];
        // Legacy resources without attempt label are eligible (backward compat).
        if (labelAttempt === undefined || labelAttempt === '') return true;
        if (expectedAttempt === undefined) return true;
        return labelAttempt === String(expectedAttempt);
      });
    const execNetworks = networks
      .filter((n) => (n as any).Labels?.['pe-hub.executionId'] === execId)
      .filter((n) => {
        const labelAttempt = (n as any).Labels?.['pe-hub.attemptNumber'];
        if (labelAttempt === undefined || labelAttempt === '') return true;
        if (expectedAttempt === undefined) return true;
        return labelAttempt === String(expectedAttempt);
      });

    // Containers first
    for (const c of execContainers) {
      try {
        const container = this.docker.getContainer(c.Id);
        try { await container.stop({ t: 2 }); } catch { /* may already be stopped */ }
        await container.remove({ force: true });
        counters.terminalCleaned += 1;
      } catch (err) {
        const msg = String(err);
        if (/not found|404|no such/i.test(msg)) {
          // Already removed: idempotent success.
          counters.terminalCleaned += 1;
          this.logger.debug('Resource already removed', { executionId: execId, resourceId: c.Id, resourceType: 'container' });
          continue;
        }
        counters.cleanupFailures += 1;
        this.logger.error('Container cleanup failed', {
          executionId: execId,
          resourceId: c.Id,
          resourceType: 'container',
          error: msg,
        });
      }
    }

    // Networks after containers
    for (const n of execNetworks) {
      try {
        const net = this.docker.getNetwork(n.Id);
        await net.remove();
        counters.terminalCleaned += 1;
      } catch (err) {
        const msg = String(err);
        if (/not found|404|no such/i.test(msg)) {
          counters.terminalCleaned += 1;
          this.logger.debug('Resource already removed', { executionId: execId, resourceId: n.Id, resourceType: 'network' });
          continue;
        }
        counters.cleanupFailures += 1;
        this.logger.error('Network cleanup failed', {
          executionId: execId,
          resourceId: n.Id,
          resourceType: 'network',
          error: msg,
        });
      }
    }
  }
}
