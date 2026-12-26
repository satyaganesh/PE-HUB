import { NetworkEnforcementService, CommandRunner } from '../src/execution/network-enforcement.service';

describe('NetworkEnforcementService', () => {
  let service: NetworkEnforcementService;
  let mockRunner: CommandRunner;

  beforeEach(() => {
    mockRunner = {
      run: jest.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    };
    service = new NetworkEnforcementService(mockRunner);
  });

  it('should report unsupported on Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(service.isPlatformSupported()).toBe(false);
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('should fail to create network on unsupported platform', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const result = await service.createExecutionNetwork({
      executionId: 'test-123',
      proxyIp: '10.0.0.1',
      proxyPort: 3128,
      approvedDestinations: [{ hostname: 'example.com', port: 443 }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('only supported on Linux');
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('should create network namespace on Linux', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const result = await service.createExecutionNetwork({
      executionId: 'test-123',
      proxyIp: '10.0.0.1',
      proxyPort: 3128,
      approvedDestinations: [{ hostname: 'example.com', port: 443 }],
    });
    expect(result.success).toBe(true);
    expect(result.namespaceName).toBe('pehub-exec-test-123');
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('should fail when namespace creation fails', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mockRunner.run = jest.fn().mockResolvedValueOnce({ stdout: '', stderr: 'Permission denied', exitCode: 1 });
    const result = await service.createExecutionNetwork({
      executionId: 'test-456',
      proxyIp: '10.0.0.1',
      proxyPort: 3128,
      approvedDestinations: [{ hostname: 'example.com', port: 443 }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Failed to create namespace');
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('should destroy network idempotently', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await service.destroyExecutionNetwork('test-789');
    await service.destroyExecutionNetwork('test-789');
    expect(mockRunner.run).toHaveBeenCalled();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });
});
