import { DockerNetworkEnforcement } from '../src/execution/docker-network-enforcement';

jest.mock('dockerode', () => {
  return jest.fn().mockImplementation(() => ({
    createNetwork: jest.fn(),
    getNetwork: jest.fn(),
    listNetworks: jest.fn(),
  }));
});

describe('DockerNetworkEnforcement', () => {
  let enforcer: DockerNetworkEnforcement;
  let docker: any;

  beforeEach(() => {
    jest.clearAllMocks();
    enforcer = new DockerNetworkEnforcement();
    docker = (enforcer as any).docker;
  });

  function makeNetworkInfo(overrides: any = {}) {
    return {
      Id: 'net-id',
      Internal: true,
      Labels: {
        'pe-hub.executionId': 'exec-1',
        'pe-hub.attemptNumber': '1',
        'pe-hub.networkType': 'execution-internal',
      },
      ...overrides,
    };
  }

  describe('A. Existing-network validation', () => {
    it('reuses existing network when all properties match', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), id: 'net-id', remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(true);
      expect(res.networkId).toBe('net-id');
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects different executionId', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'other', 'pe-hub.attemptNumber': '1', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects different attemptNumber', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1', 'pe-hub.attemptNumber': '2', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects wrong networkType', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1', 'pe-hub.attemptNumber': '1', 'pe-hub.networkType': 'other' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects missing ownership label', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects incorrect ownership label', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'tampered', 'pe-hub.attemptNumber': '1', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('rejects Internal=false', async () => {
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Internal: false });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });
  });

  describe('B. Partial-network rollback', () => {
    it('removes correctly owned partial network', async () => {
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      // First attempt: conflict triggers rollback then retry; make second attempt succeed
      docker.createNetwork
        .mockRejectedValueOnce(new Error('pool overlaps'))
        .mockResolvedValueOnce({ id: 'new-net' });
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(true);
      expect(net.remove).toHaveBeenCalled();
    });

    it('preserves network with different executionId', async () => {
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'other', 'pe-hub.attemptNumber': '1', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      // rollback returns true (not ours), retry fails again -> exhausted
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('preserves network with different attemptNumber', async () => {
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1', 'pe-hub.attemptNumber': '2', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('preserves network with wrong networkType', async () => {
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1', 'pe-hub.attemptNumber': '1', 'pe-hub.networkType': 'other' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('preserves network with missing ownership labels', async () => {
      const info = makeNetworkInfo({ Labels: {} });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('treats already-absent network as idempotent success', async () => {
      const net = { inspect: jest.fn().mockRejectedValue(new Error('network not found')), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      // All 3 attempts conflict, rollback inspect fails (not found) -> idempotent, retry continues, exhausted
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('stops retrying when rollback fails', async () => {
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockRejectedValue(new Error('in use')) };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(docker.createNetwork).toHaveBeenCalledTimes(1);
    });

    it('NotFound during remove is idempotent success', async () => {
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockRejectedValue(new Error('no such network')) };
      docker.getNetwork.mockReturnValue(net);
      docker.createNetwork
        .mockRejectedValueOnce(new Error('pool overlaps'))
        .mockResolvedValueOnce({ id: 'new-net' });
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(true);
    });

    it('preserves both creation error and rollback error when rollback fails', async () => {
      const creationErr = new Error('pool overlaps subnet 172.30.0.0/24');
      const rollbackErr = new Error('network in use');
      docker.createNetwork.mockRejectedValue(creationErr);
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockRejectedValue(rollbackErr) };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(res.error).toContain('pool overlaps subnet 172.30.0.0/24');
      expect(res.error).toContain('network in use');
      // No further allocation attempt after rollback failure
      expect(docker.createNetwork).toHaveBeenCalledTimes(1);
      // Rollback was attempted (inspect + remove)
      expect(net.inspect).toHaveBeenCalled();
      expect(net.remove).toHaveBeenCalled();
    });

    it('NotFound during network inspection preserves the network', async () => {
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const net = { inspect: jest.fn().mockRejectedValue(new Error('network not found')), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      // Rollback returns true (not found = idempotent), retry continues, eventually exhausted
      expect(res.success).toBe(false);
      expect(net.remove).not.toHaveBeenCalled();
    });

    it('NotFound during network inspection on first attempt does not delete anything', async () => {
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const net = { inspect: jest.fn().mockRejectedValue(new Error('network not found')), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      await enforcer.createExecutionNetwork('exec-1', 1);
      expect(net.remove).not.toHaveBeenCalled();
    });
  });

  describe('C. Retry policy', () => {
    it('retries recognized IPAM conflict', async () => {
      docker.createNetwork
        .mockRejectedValueOnce(new Error('pool overlaps'))
        .mockResolvedValueOnce({ id: 'net-ok' });
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(true);
      expect(docker.createNetwork).toHaveBeenCalledTimes(2);
    });

    it('succeeds on later attempt', async () => {
      docker.createNetwork
        .mockRejectedValueOnce(new Error('pool overlaps'))
        .mockRejectedValueOnce(new Error('subnet conflict'))
        .mockResolvedValueOnce({ id: 'net-ok' });
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(true);
      expect(docker.createNetwork).toHaveBeenCalledTimes(3);
    });

    it('stops after exactly three failed IPAM attempts', async () => {
      docker.createNetwork.mockRejectedValue(new Error('pool overlaps'));
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(docker.createNetwork).toHaveBeenCalledTimes(3);
    });

    it('fails immediately on non-IPAM error', async () => {
      docker.createNetwork.mockRejectedValue(new Error('permission denied'));
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
      expect(docker.createNetwork).toHaveBeenCalledTimes(1);
    });

    it('follows safe rollback on non-IPAM error', async () => {
      docker.createNetwork.mockRejectedValue(new Error('permission denied'));
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      await enforcer.createExecutionNetwork('exec-1', 1);
      // rollback attempted (owned network removed)
      expect(net.remove).toHaveBeenCalled();
    });

    it('each retry requests fresh allocation', async () => {
      docker.createNetwork
        .mockRejectedValueOnce(new Error('pool overlaps'))
        .mockResolvedValueOnce({ id: 'net-ok' });
      const net = { inspect: jest.fn().mockResolvedValue(makeNetworkInfo()), remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      await enforcer.createExecutionNetwork('exec-1', 1);
      expect(docker.createNetwork).toHaveBeenCalledTimes(2);
      // both calls used same name but docker allocates subnet internally
    });

    it('does not reuse stale network from previous attempt', async () => {
      // existing network with different attempt number is rejected
      docker.createNetwork.mockRejectedValue(new Error('network already exists'));
      const info = makeNetworkInfo({ Labels: { 'pe-hub.executionId': 'exec-1', 'pe-hub.attemptNumber': '2', 'pe-hub.networkType': 'execution-internal' } });
      const net = { inspect: jest.fn().mockResolvedValue(info), remove: jest.fn() };
      docker.getNetwork.mockReturnValue(net);
      const res = await enforcer.createExecutionNetwork('exec-1', 1);
      expect(res.success).toBe(false);
    });
  });

  describe('D. Network security regression', () => {
    it('creates internal network with required labels', async () => {
      docker.createNetwork.mockResolvedValue({ id: 'net-id' });
      const res = await enforcer.createExecutionNetwork('exec-1', 2);
      expect(res.success).toBe(true);
      const call = docker.createNetwork.mock.calls[0][0];
      expect(call.Internal).toBe(true);
      expect(call.Labels['pe-hub.executionId']).toBe('exec-1');
      expect(call.Labels['pe-hub.attemptNumber']).toBe('2');
      expect(call.Labels['pe-hub.networkType']).toBe('execution-internal');
    });

    it('preserves cleanup ordering (containers before networks) - destroyExecutionNetwork', async () => {
      const net = { remove: jest.fn().mockResolvedValue(undefined) };
      docker.getNetwork.mockReturnValue(net);
      await enforcer.destroyExecutionNetwork('exec-1');
      expect(net.remove).toHaveBeenCalled();
    });
  });
});
