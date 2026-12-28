import { RecoveryScheduler } from '../src/execution/recovery.scheduler';

describe('RecoveryScheduler', () => {
  let scheduler: RecoveryScheduler;
  let recoverStaleLeases: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    recoverStaleLeases = jest.fn().mockResolvedValue({ recovered: 0, skipped: 0, failed: 0 });
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.RECOVERY_SCHEDULER_INTERVAL_MS;
    delete process.env.RECOVERY_SCHEDULER_ENABLED;
    delete process.env.NODE_ENV;
  });

  function create(enabled: boolean, intervalMs: number) {
    const queueService = { recoverStaleLeases } as any;
    scheduler = new RecoveryScheduler(queueService, intervalMs, enabled);
    return scheduler;
  }

  it('does not start when disabled', () => {
    create(false, 50);
    scheduler.onModuleInit();
    jest.advanceTimersByTime(200);
    expect(recoverStaleLeases).not.toHaveBeenCalled();
  });

  it('does not start when interval is non-positive', () => {
    expect(() => create(true, -1)).toThrow(/Invalid recovery scheduler interval/);
  });

  it('invokes recovery at the configured interval', async () => {
    create(true, 50);
    scheduler.onModuleInit();
    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(2);
  });

  it('stops scheduling during shutdown', async () => {
    create(true, 50);
    scheduler.onModuleInit();
    await scheduler.onApplicationShutdown();
    jest.advanceTimersByTime(200);
    await Promise.resolve();
    expect(recoverStaleLeases).not.toHaveBeenCalled();
  });

  it('skips a tick when a previous recovery is still running (coalescing)', async () => {
    let resolveRecovery: (v: any) => void;
    recoverStaleLeases.mockImplementation(
      () => new Promise((resolve) => { resolveRecovery = resolve; }),
    );
    create(true, 50);
    scheduler.onModuleInit();

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);

    resolveRecovery!({ recovered: 1, skipped: 0, failed: 0 });
    await Promise.resolve();
    await Promise.resolve();

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(2);
  });

  it('handles recovery failure and allows subsequent ticks', async () => {
    recoverStaleLeases
      .mockRejectedValueOnce(new Error('db unavailable'))
      .mockResolvedValueOnce({ recovered: 0, skipped: 0, failed: 0 });

    create(true, 50);
    scheduler.onModuleInit();

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(2);
  });

  it('tick() returns null when shutting down', async () => {
    create(true, 50);
    await scheduler.onApplicationShutdown();
    const result = await scheduler.tick();
    expect(result).toBeNull();
    expect(recoverStaleLeases).not.toHaveBeenCalled();
  });

  it('tick() returns the recovery result on success', async () => {
    recoverStaleLeases.mockResolvedValue({ recovered: 2, skipped: 1, failed: 0 });
    create(true, 50);
    const result = await scheduler.tick();
    expect(result).toEqual({ recovered: 2, skipped: 1, failed: 0 });
  });

  it('tick() returns null on recovery failure', async () => {
    recoverStaleLeases.mockRejectedValue(new Error('boom'));
    create(true, 50);
    const result = await scheduler.tick();
    expect(result).toBeNull();
  });
});

describe('RecoveryScheduler lifecycle and configuration', () => {
  let scheduler: RecoveryScheduler;
  let recoverStaleLeases: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    recoverStaleLeases = jest.fn().mockResolvedValue({ recovered: 0, skipped: 0, failed: 0 });
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.RECOVERY_SCHEDULER_INTERVAL_MS;
    delete process.env.RECOVERY_SCHEDULER_ENABLED;
    delete process.env.NODE_ENV;
  });

  function createWithArgs(enabled: boolean | undefined, intervalMs: number | undefined) {
    const queueService = { recoverStaleLeases } as any;
    scheduler = new RecoveryScheduler(queueService, intervalMs, enabled);
    return scheduler;
  }

  function createFromEnv() {
    const queueService = { recoverStaleLeases } as any;
    scheduler = new RecoveryScheduler(queueService);
    return scheduler;
  }

  it('rejects invalid / non-positive interval and stays disabled', async () => {
    expect(() => createWithArgs(true, -1)).toThrow(/Invalid recovery scheduler interval/);
    expect(() => createWithArgs(true, 0)).toThrow(/Invalid recovery scheduler interval/);
    expect(() => createWithArgs(true, 1.5)).toThrow(/Invalid recovery scheduler interval/);
  });

  it('defaults to 30s interval when no interval is provided', async () => {
    const s = createWithArgs(true, undefined);
    expect((s as any).intervalMs).toBe(30_000);
    s.onModuleInit();
    jest.advanceTimersByTime(30_000 - 1);
    await Promise.resolve();
    expect(recoverStaleLeases).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);
  });

  it('parses RECOVERY_SCHEDULER_ENABLED=true to enable even in NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    process.env.RECOVERY_SCHEDULER_ENABLED = 'true';
    process.env.RECOVERY_SCHEDULER_INTERVAL_MS = '20';
    const s = createFromEnv();
    s.onModuleInit();
    jest.advanceTimersByTime(20);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);
  });

  it('parses RECOVERY_SCHEDULER_ENABLED=false to disable even in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.RECOVERY_SCHEDULER_ENABLED = 'false';
    process.env.RECOVERY_SCHEDULER_INTERVAL_MS = '20';
    const s = createFromEnv();
    s.onModuleInit();
    jest.advanceTimersByTime(200);
    await Promise.resolve();
    expect(recoverStaleLeases).not.toHaveBeenCalled();
  });

  it('defaults to disabled when NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    process.env.RECOVERY_SCHEDULER_INTERVAL_MS = '20';
    const s = createFromEnv();
    s.onModuleInit();
    jest.advanceTimersByTime(200);
    await Promise.resolve();
    expect(recoverStaleLeases).not.toHaveBeenCalled();
  });

  it('throws on invalid RECOVERY_SCHEDULER_INTERVAL_MS env value', () => {
    process.env.NODE_ENV = 'production';
    process.env.RECOVERY_SCHEDULER_INTERVAL_MS = 'abc';
    expect(() => createFromEnv()).toThrow(/Invalid RECOVERY_SCHEDULER_INTERVAL_MS/);
  });

  it('defaults to enabled when NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.RECOVERY_SCHEDULER_INTERVAL_MS = '20';
    const s = createFromEnv();
    s.onModuleInit();
    jest.advanceTimersByTime(20);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);
  });

  it('starts recovery only once per process even if onModuleInit is called twice', async () => {
    const s = createWithArgs(true, 50);
    s.onModuleInit();
    s.onModuleInit(); // duplicate registration must not leak a second timer
    jest.advanceTimersByTime(50);
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);
  });

  it('application shutdown awaits in-flight recovery before returning', async () => {
    jest.useRealTimers();
    let resolveRecovery: (v: any) => void;
    recoverStaleLeases.mockImplementation(
      () => new Promise((resolve) => { resolveRecovery = resolve; }),
    );
    const s = createWithArgs(true, 50);
    // Drive tick directly so we control recovery without a live timer.
    const tickPromise = s.tick();
    await new Promise((r) => setTimeout(r, 5)); // ensure tick has started (activePromise set)
    expect((s as any).activePromise).toBeTruthy();

    const shutdownPromise = s.onApplicationShutdown();
    resolveRecovery!({ recovered: 1, skipped: 0, failed: 0 });
    await Promise.all([shutdownPromise, tickPromise]);

    expect((s as any).shuttingDown).toBe(true);
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);
  });

  it('recovery failure is followed by a successful subsequent tick', async () => {
    recoverStaleLeases
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ recovered: 1, skipped: 0, failed: 0 });

    const s = createWithArgs(true, 50);
    s.onModuleInit();

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(recoverStaleLeases).toHaveBeenCalledTimes(2);
  });
});
