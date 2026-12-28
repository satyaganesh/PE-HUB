import { DockerReconciliationService } from '../src/execution/docker-reconciliation.service';

describe('DockerReconciliationService', () => {
  function makeDocker(containers: any[] = [], networks: any[] = []) {
    return {
      listContainers: jest.fn().mockResolvedValue(containers),
      listNetworks: jest.fn().mockResolvedValue(networks),
      getContainer: jest.fn((id: string) => ({
        stop: jest.fn().mockResolvedValue(undefined),
        remove: jest.fn().mockResolvedValue(undefined),
        id,
      })),
      getNetwork: jest.fn((id: string) => ({
        remove: jest.fn().mockResolvedValue(undefined),
        id,
      })),
    } as any;
  }

  it('cleans containers and networks for terminal executions', async () => {
    const containers = [{ Id: 'c1', Labels: { 'pe-hub.executionId': 'exec-1' } }];
    const networks = [{ Id: 'n1', Labels: { 'pe-hub.executionId': 'exec-1' } }];
    const docker = makeDocker(containers, networks);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([{ id: 'exec-1', status: 'FAILED', leaseExpiresAt: null }]),
        findUnique: jest.fn().mockResolvedValue({ status: 'FAILED', leaseExpiresAt: null }),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.terminalCleaned).toBe(2);
    expect(res.cleanupFailures).toBe(0);
  });

  it('preserves resources for valid active lease', async () => {
    const containers = [{ Id: 'c1', Labels: { 'pe-hub.executionId': 'exec-2' } }];
    const docker = makeDocker(containers, []);
    const future = new Date(Date.now() + 60_000);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([{ id: 'exec-2', status: 'RUNNING', leaseExpiresAt: future }]),
        findUnique: jest.fn(),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.activePreserved).toBe(1);
    expect(res.terminalCleaned).toBe(0);
    expect(docker.getContainer).not.toHaveBeenCalled();
  });

  it('preserves resources for expired but unrecovered execution', async () => {
    const containers = [{ Id: 'c1', Labels: { 'pe-hub.executionId': 'exec-3' } }];
    const docker = makeDocker(containers, []);
    const past = new Date(Date.now() - 60_000);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([{ id: 'exec-3', status: 'RUNNING', leaseExpiresAt: past }]),
        findUnique: jest.fn(),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.activePreserved).toBe(1);
    expect(res.terminalCleaned).toBe(0);
  });

  it('preserves all resources on DB failure', async () => {
    const containers = [{ Id: 'c1', Labels: { 'pe-hub.executionId': 'exec-4' } }];
    const docker = makeDocker(containers, []);
    const prisma = {
      execution: {
        findMany: jest.fn().mockRejectedValue(new Error('db down')),
        findUnique: jest.fn(),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.activePreserved).toBe(1);
    expect(res.terminalCleaned).toBe(0);
  });

  it('handles already-removed container idempotently', async () => {
    const containers = [{ Id: 'c1', Labels: { 'pe-hub.executionId': 'exec-5' } }];
    const docker = makeDocker(containers, []);
    docker.getContainer = jest.fn(() => ({
      stop: jest.fn().mockRejectedValue(new Error('not running')),
      remove: jest.fn().mockRejectedValue(new Error('no such container')),
    }));
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([{ id: 'exec-5', status: 'COMPLETED', leaseExpiresAt: null, attemptNumber: 1 }]),
        findUnique: jest.fn().mockResolvedValue({ status: 'COMPLETED', leaseExpiresAt: null, attemptNumber: 1 }),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.cleanupFailures).toBe(0);
    expect(res.terminalCleaned).toBeGreaterThan(0);
  });

  it('is coalesced: overlapping calls share one pass', async () => {
    const docker = makeDocker([], []);
    const prisma = {
      execution: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
    } as any;
    const svc = new DockerReconciliationService(prisma, 1000, 1000, docker);
    const [a, b] = await Promise.all([svc.reconcile(), svc.reconcile()]);
    expect(a).toBe(b);
  });

  it('quarantines missing-row resource during grace period', async () => {
    const containers = [{ Id: 'c9', Labels: { 'pe-hub.executionId': 'ghost-1' }, Created: Math.floor(Date.now() / 1000) }];
    const docker = makeDocker(containers, []);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as any;
    const clock = () => 1000;
    const svc = new DockerReconciliationService(prisma, 10_000, 1000, docker, clock);
    const res = await svc.reconcile();
    expect(res.unknownQuarantined).toBe(1);
    expect(res.terminalCleaned).toBe(0);
    expect(docker.getContainer).not.toHaveBeenCalled();
  });

  it('cleans quarantined resource after grace and second lookup confirms absent', async () => {
    const containers = [{ Id: 'c10', Labels: { 'pe-hub.executionId': 'ghost-2' }, Created: 0 }];
    const docker = makeDocker(containers, []);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as any;
    const clock = () => 100_000;
    const svc = new DockerReconciliationService(prisma, 10_000, 1000, docker, clock);
    const res = await svc.reconcile();
    expect(res.terminalCleaned).toBe(1);
    expect(prisma.execution.findUnique).toHaveBeenCalled();
  });

  it('preserves resource if execution appears during quarantine', async () => {
    const containers = [{ Id: 'c11', Labels: { 'pe-hub.executionId': 'ghost-3' }, Created: 0 }];
    const docker = makeDocker(containers, []);
    const prisma = {
      execution: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ id: 'ghost-3' }),
      },
    } as any;
    const clock = () => 100_000;
    const svc = new DockerReconciliationService(prisma, 10_000, 1000, docker, clock);
    const res = await svc.reconcile();
    expect(res.terminalCleaned).toBe(0);
    expect(res.activePreserved).toBe(1);
  });

  it('does not treat DB failure as missing execution', async () => {
    const containers = [{ Id: 'c12', Labels: { 'pe-hub.executionId': 'ghost-4' }, Created: 0 }];
    const docker = makeDocker(containers, []);
    const prisma = {
      execution: {
        findMany: jest.fn().mockRejectedValue(new Error('db down')),
        findUnique: jest.fn(),
      },
    } as any;
    const svc = new DockerReconciliationService(prisma, 10_000, 1000, docker);
    const res = await svc.reconcile();
    expect(res.activePreserved).toBe(1);
    expect(res.terminalCleaned).toBe(0);
    expect(prisma.execution.findUnique).not.toHaveBeenCalled();
  });
});
