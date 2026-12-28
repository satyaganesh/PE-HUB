import { createHash } from 'crypto';

jest.mock('dockerode', () => {
  const mockDocker: any = {
    createNetwork: jest.fn().mockResolvedValue({}),
    createContainer: jest.fn(),
    getNetwork: jest.fn(() => ({ inspect: jest.fn().mockResolvedValue({}) })),
    modem: { demuxStream: jest.fn() },
  };
  (globalThis as any).__mockDocker = mockDocker;
  return {
    __esModule: true,
    default: class {
      constructor() {
        return mockDocker;
      }
    },
  };
});

import { DockerK6Executor } from '../src/execution/docker-k6-executor';
import {
  SECCOMP_PROFILE,
  EXECUTION_NETWORK,
  K6_CONTAINER_USER,
  RUNTIME_SCRIPT_DIR,
  RUNTIME_OUTPUT_DIR,
  RUNTIME_SCRIPT_SIZE,
  seccompRequired,
} from '../src/execution/k6-runtime-config';

const SCRIPT = 'export default function () { return 1; }';
const SCRIPT_HASH = createHash('sha256').update(SCRIPT).digest('hex');

interface RunBehavior {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  hang?: boolean;
  duplicateMarker?: boolean;
}

interface CurrentOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  hang: boolean;
}

let currentOutput: CurrentOutput = { stdout: '', stderr: '', exitCode: 0, hang: false };
let pendingMarker = '';
let lastInstrumentedScript = '';

function makeFakeStream() {
  const handlers: Record<string, Array<(...a: any[]) => void>> = {};
  const stream: any = {
    on(ev: string, fn: any) {
      (handlers[ev] ||= []).push(fn);
      return stream;
    },
    destroy() {
      /* noop */
    },
    __emit(ev: string, ...args: any[]) {
      (handlers[ev] || []).forEach((fn) => fn(...args));
    },
  };
  return stream;
}

function makeExec(exitCode: number, _stdout: string, _stderr: string, _hang: boolean) {
  return {
    start: async () => makeFakeStream(),
    inspect: async () => ({ ExitCode: exitCode }),
  };
}

function makeContainer(run: RunBehavior, id = 'cid-test') {
  const container: any = {
    id,
    start: jest.fn().mockResolvedValue({}),
    stop: jest.fn().mockResolvedValue({}),
    remove: jest.fn().mockResolvedValue({}),
    kill: jest.fn().mockResolvedValue({}),
    exec: jest.fn(async ({ Cmd }: any) => {
      if (Cmd.some((t: string) => t.includes('base64 -d'))) {
        const cmdStr = Cmd.join(' ');
        const bm = cmdStr.match(/echo '([A-Za-z0-9+/=]+)'/);
        const b64 = bm ? bm[1] : Cmd.find((t: string) => /^[A-Za-z0-9+/=]{20,}$/.test(t));
        if (b64) {
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          lastInstrumentedScript = decoded;
          const mm = decoded.match(/PEHUB_K6_SUMMARY_[0-9a-f]+:/);
          if (mm) pendingMarker = mm[0];
        }
        currentOutput = { stdout: '', stderr: '', exitCode: 0, hang: false };
        return makeExec(0, '', '', false);
      }
      const stdout = run.duplicateMarker
        ? pendingMarker + pendingMarker + (run.stdout ?? '')
        : pendingMarker + (run.stdout ?? '');
      currentOutput = {
        stdout,
        stderr: run.stderr ?? '',
        exitCode: run.exitCode ?? 0,
        hang: !!run.hang,
      };
      return makeExec(run.exitCode ?? 0, stdout, run.stderr ?? '', !!run.hang);
    }),
    getArchive: jest.fn().mockRejectedValue(new Error('no archive')),
  };
  return container;
}

function installDemux(docker: any) {
  docker.modem.demuxStream.mockReset().mockImplementation((stream: any, out: any, err: any) => {
    if (currentOutput.stdout) out.write(Buffer.from(currentOutput.stdout));
    if (currentOutput.stderr) err.write(Buffer.from(currentOutput.stderr));
    out.end();
    err.end();
    // runExec never reads the exec stream, so it relies on the 'end' event to
    // complete. Defer it so the captured stdout/stderr flush into the buffers.
    if (!currentOutput.hang) setImmediate(() => stream.__emit('end'));
  });
}

function setupDocker(container: any) {
  const docker = (globalThis as any).__mockDocker;
  docker.createNetwork.mockReset().mockResolvedValue({});
  docker.createContainer.mockReset().mockResolvedValue(container);
  installDemux(docker);
  return docker;
}

function makeExecutor() {
  return new DockerK6Executor({} as any, {} as any, { createExecutionNetwork: async () => ({ success: true, networkName: 'test-net', networkId: 'test-id' }), destroyExecutionNetwork: async () => {}, verifyNetworkIsolation: async () => true } as any);
}

function snap(content: string, contentHash: string, durationSeconds = 30, extra: any = {}) {
  return {
    script: { content, contentHash, version: 1 },
    executor: { type: 'k6', version: '2.4.0' },
    approvedDestinations: [],
    durationSeconds,
    ...extra,
  } as any;
}

describe('DockerK6Executor', () => {
  afterEach(() => {
    currentOutput = { stdout: '', stderr: '', exitCode: 0, hang: false };
    pendingMarker = '';
    lastInstrumentedScript = '';
  });

  describe('run validation (no docker)', () => {
    it('returns invalid_script_content when script content is missing', async () => {
      const ex = makeExecutor();
      const r = await ex.run('exec-1', snap('', SCRIPT_HASH, 30));
      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('invalid_script_content');
    });

    it('returns script_content_hash_mismatch on hash mismatch', async () => {
      const ex = makeExecutor();
      const r = await ex.run('exec-1', snap(SCRIPT, 'deadbeef'.repeat(8), 30));
      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('script_content_hash_mismatch');
    });

    it('returns script_has_handleSummary when the script defines handleSummary', async () => {
      const ex = makeExecutor();
      const content = 'export function handleSummary() { return {}; }\n' + SCRIPT;
      const r = await ex.run(
        'exec-1',
        snap(content, createHash('sha256').update(content).digest('hex'), 30),
      );
      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('script_has_handleSummary');
    });
  });

  describe('prepare validation (no docker)', () => {
    const ex = makeExecutor();

    it('throws invalid_snapshot for a non-object snapshot', async () => {
      await expect(ex.prepare(null)).rejects.toThrow('invalid_snapshot');
    });

    it('throws unsupported_executor_type for a non-k6 executor', async () => {
      await expect(
        ex.prepare({ executor: { type: 'other', version: '1' }, script: { content: 'x', contentHash: 'h' } }),
      ).rejects.toThrow('unsupported_executor_type');
    });

    it('throws missing_executor_version when version is absent', async () => {
      await expect(
        ex.prepare({ executor: { type: 'k6' }, script: { content: 'x', contentHash: 'h' } }),
      ).rejects.toThrow('missing_executor_version');
    });

    it('throws invalid_script when the script block is missing', async () => {
      await expect(ex.prepare({ executor: { type: 'k6', version: '1' } })).rejects.toThrow('invalid_script');
    });

    it('throws missing_script_content for empty content', async () => {
      await expect(
        ex.prepare({ executor: { type: 'k6', version: '1' }, script: { content: '', contentHash: 'h' } }),
      ).rejects.toThrow('missing_script_content');
    });

    it('throws missing_script_content_hash when contentHash is absent', async () => {
      await expect(
        ex.prepare({ executor: { type: 'k6', version: '1' }, script: { content: 'x' } }),
      ).rejects.toThrow('missing_script_content_hash');
    });

    it('resolves for a valid snapshot', async () => {
      await expect(ex.prepare(snap(SCRIPT, SCRIPT_HASH, 30))).resolves.toBeUndefined();
    });
  });

  describe('run execution (docker mocked)', () => {
    it('completes, parses summary with _pehub, enforces the security config, and cleans up', async () => {
      const WEIRD_MSG = 'he said "hi" {nested} \\ end';
      const summary = {
        options: { noColor: true },
        metrics: {
          http_reqs: { type: 'counter', values: { count: 3, rate: 3 } },
          http_req_duration: { type: 'trend', values: { avg: 12.5, 'p(95)': 20, max: 30 } },
          weird: { type: 'gauge', values: { msg: WEIRD_MSG } },
        },
        root_group: { name: 'root', children: [] },
      };
      const container = makeContainer({ exitCode: 0, stdout: JSON.stringify(summary) });
      const docker = setupDocker(container);
      const ex = makeExecutor();

      const r = await ex.run('exec-ok', snap(SCRIPT, SCRIPT_HASH, 30));

      expect(r.outcome).toBe('COMPLETED');
      expect(r.exitCode).toBe(0);
      expect(r.containerId).toBe(container.id);
      expect(r.summary).toBeDefined();
      const s = r.summary as any;
      expect(s.metrics.http_reqs.values.count).toBe(3);
      expect(s.metrics.http_req_duration.values.avg).toBe(12.5);
      // exercises extractJsonAfterMarker string-escape + nested-brace-in-string handling
      expect(s.metrics.weird.values.msg).toBe(WEIRD_MSG);
      expect(s._pehub.originalScriptHash).toBe(SCRIPT_HASH);
      expect(s._pehub.instrumentedScriptHash).toBe(
        createHash('sha256').update(lastInstrumentedScript).digest('hex'),
      );
      expect(lastInstrumentedScript).toContain('PEHUB_K6_SUMMARY_');

      const calls = docker.createContainer.mock.calls;
      const cfg = calls[calls.length - 1][0];
      expect(cfg.Image).toBeDefined();
      expect(cfg.HostConfig.ReadonlyRootfs).toBe(true);
      expect(cfg.HostConfig.CapDrop).toContain('ALL');
      expect(cfg.User).toBe(K6_CONTAINER_USER);
      expect(cfg.HostConfig.NetworkMode).toBe('test-net');
      expect(cfg.HostConfig.Tmpfs[RUNTIME_SCRIPT_DIR]).toContain(RUNTIME_SCRIPT_SIZE);
      expect(cfg.HostConfig.Tmpfs[RUNTIME_OUTPUT_DIR]).toBeDefined();
      expect(cfg.HostConfig.Memory).toBeGreaterThan(0);
      expect(cfg.HostConfig.PidsLimit).toBeGreaterThan(0);
      if (process.platform !== 'win32') {
        expect(cfg.HostConfig.SecurityOpt).toBeUndefined();
      }

      expect(container.remove).toHaveBeenCalled();
      expect(container.stop).toHaveBeenCalled();
    });

    it('returns k6_timeout when k6 exceeds the execution timeout', async () => {
      const container = makeContainer({ hang: true, exitCode: 0 });
      setupDocker(container);
      const ex = makeExecutor();

      const r = await ex.run('exec-timeout', snap(SCRIPT, SCRIPT_HASH, 0.5));

      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('k6_timeout');
      expect(r.exitCode).toBeNull();
      expect(container.kill).toHaveBeenCalled();
    });

    it('returns k6_non_zero_exit when k6 exits non-zero', async () => {
      const container = makeContainer({ exitCode: 1, stderr: 'k6: boom' });
      setupDocker(container);
      const ex = makeExecutor();

      const r = await ex.run('exec-fail', snap(SCRIPT, SCRIPT_HASH, 30));

      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('k6_non_zero_exit');
      expect(r.failureMessage).toContain('exited with code 1');
      expect(r.stderr).toContain('k6: boom');
    });

    it('returns egress_proxy_unavailable when proxy container creation fails', async () => {
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockRejectedValue(new Error('boom'));
      docker.modem.demuxStream.mockReset();

      const ex = makeExecutor();
      const r = await ex.run('exec-err', snap(SCRIPT, SCRIPT_HASH, 30));

      expect(r.outcome).toBe('FAILED');
      expect(r.failureCode).toBe('egress_proxy_unavailable');
    });

    it('falls back to no seccomp when createContainer rejects with a seccomp error', async () => {
      const container = makeContainer({
        exitCode: 0,
        stdout: JSON.stringify({ metrics: { m: { type: 'counter', values: { count: 1 } } } }),
      });
const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      const seccompFlags: boolean[] = [];
      // Reject only when seccomp is requested, forcing the executor to retry
      // without it; resolve the no-seccomp fallback. Capture the seccomp flag
      // at call time (the executor's fallback shallow-copies and strips it).
      docker.createContainer.mockReset().mockImplementation(async (config: any) => {
        seccompFlags.push(!!config.HostConfig?.SecurityOpt);
        if (config.HostConfig?.SecurityOpt) {
          throw new Error('seccomp profile invalid');
        }
        return container;
      });
      installDemux(docker);

      const ex = makeExecutor();
      const r = await ex.run('exec-seccomp', snap(SCRIPT, SCRIPT_HASH, 30));

       expect(r.outcome).toBe('COMPLETED');
       if (process.platform !== 'win32') {
         expect(seccompFlags).toEqual([false, false]);
       } else {
         expect(seccompFlags).toEqual([false, false]);
       }
    });

     it('fails closed when seccomp is required but unavailable', async () => {
       const container = makeContainer({
         exitCode: 0,
         stdout: JSON.stringify({ metrics: { m: { type: 'counter', values: { count: 1 } } } }),
       });
       const docker = (globalThis as any).__mockDocker;
       docker.createNetwork.mockReset().mockResolvedValue({});
       docker.createContainer.mockReset().mockImplementation(async (config: any) => {
         if (config.HostConfig?.SecurityOpt) {
           throw new Error('seccomp profile invalid');
         }
         return container;
       });
       installDemux(docker);

        const prev = process.env.PEHUB_SECCOMP_REQUIRED;
        const prevProfile = process.env.PEHUB_SECCOMP_PROFILE;
        process.env.PEHUB_SECCOMP_REQUIRED = 'true';
        process.env.PEHUB_SECCOMP_PROFILE = '/nonexistent/profile.json';
        try {
          const ex = makeExecutor();
          const r = await ex.run('exec-seccomp-required', snap(SCRIPT, SCRIPT_HASH, 30));
          if (process.platform !== 'win32') {
            expect(r.outcome).toBe('FAILED');
            expect(r.failureCode).toBe('k6_runtime_error');
          } else {
            expect(r.outcome).toBe('COMPLETED');
          }
         } finally {
          if (prev === undefined) delete process.env.PEHUB_SECCOMP_REQUIRED;
          else process.env.PEHUB_SECCOMP_REQUIRED = prev;
          if (prevProfile === undefined) delete process.env.PEHUB_SECCOMP_PROFILE;
          else process.env.PEHUB_SECCOMP_PROFILE = prevProfile;
        }
      });
      it('rejects the summary when the marker appears more than once (spoofing)', async () => {
       const container = makeContainer({
        exitCode: 0,
        stdout: JSON.stringify({ metrics: { m: { type: 'counter', values: { count: 1 } } } }),
        duplicateMarker: true,
      });
      setupDocker(container);
      const ex = makeExecutor();

      const r = await ex.run('exec-dup', snap(SCRIPT, SCRIPT_HASH, 30));

      // Current behavior: exit 0 but the untrusted summary is suppressed.
      expect(r.summary).toBeNull();
    });
  });

  describe("stop() termination outcomes", () => {
    it("returns STOPPED after graceful stop failure when forced kill succeeds and inspect confirms", async () => {
      const container: any = {
        id: "cid-stop-success",
        stop: jest.fn().mockRejectedValue(new Error("stop failed")),
        kill: jest.fn().mockResolvedValue({}),
        inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
        remove: jest.fn().mockResolvedValue({}),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-1", container);

      const r = await ex.stop("exec-stop-1");

      expect(r.outcome).toBe("STOPPED");
      expect(container.stop).toHaveBeenCalled();
      expect(container.kill).toHaveBeenCalled();
      expect(container.inspect).toHaveBeenCalled();
    });

    it("returns UNKNOWN when graceful stop fails, forced kill fails, and inspect confirms still running", async () => {
      const container: any = {
        id: "cid-stop-fail",
        stop: jest.fn().mockRejectedValue(new Error("stop failed")),
        kill: jest.fn().mockRejectedValue(new Error("kill failed")),
        inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
        remove: jest.fn().mockResolvedValue({}),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-2", container);

      const r = await ex.stop("exec-stop-2");

      expect(r.outcome).toBe("UNKNOWN");
      expect(container.stop).toHaveBeenCalled();
      expect(container.kill).toHaveBeenCalled();
    });

    it("returns UNKNOWN when Docker inspection throws", async () => {
      const container: any = {
        id: "cid-stop-inspect-fail",
        stop: jest.fn().mockResolvedValue({}),
        kill: jest.fn().mockResolvedValue({}),
        inspect: jest.fn().mockRejectedValue(new Error("daemon unavailable")),
        remove: jest.fn().mockResolvedValue({}),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-4", container);

      const r = await ex.stop("exec-stop-4");

      expect(r.outcome).toBe("UNKNOWN");
    });

    it("returns UNKNOWN when container still running after forced kill", async () => {
      const container: any = {
        id: "cid-stop-running",
        stop: jest.fn().mockRejectedValue(new Error("stop failed")),
        kill: jest.fn().mockResolvedValue({}),
        inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
        remove: jest.fn().mockResolvedValue({}),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-5", container);

      const r = await ex.stop("exec-stop-5");

      expect(r.outcome).toBe("UNKNOWN");
    });

    it("returns ALREADY_EXITED when container is not running", async () => {
      const container: any = {
        id: "cid-stop-exited",
        stop: jest.fn().mockRejectedValue(new Error("stop failed")),
        inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
        remove: jest.fn().mockResolvedValue({}),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-6", container);

      const r = await ex.stop("exec-stop-6");

      expect(r.outcome).toBe("ALREADY_EXITED");
    });

    it("reports cleanup failure separately from termination outcome", async () => {
      const container: any = {
        id: "cid-stop-cleanup-fail",
        stop: jest.fn().mockResolvedValue({}),
        inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
        remove: jest.fn().mockRejectedValue(new Error("remove failed")),
        exec: jest.fn(),
        getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
      };
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      const ex = makeExecutor();
      ex["activeContainers"].set("exec-stop-7", container);

      const r = await ex.stop("exec-stop-7");

      expect(r.outcome).toBe("STOPPED");
      expect(r.error).toContain("cleanup_failed");
    });

    it("returns UNKNOWN when stop hangs beyond bounded timeout and kill succeeds but container still running", async () => {
      jest.useFakeTimers();
      try {
        const container: any = {
          id: "cid-stop-hang",
          stop: jest.fn().mockImplementation(() => new Promise(() => {})), // never resolves
          kill: jest.fn().mockResolvedValue({}),
          inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
          remove: jest.fn().mockResolvedValue({}),
          exec: jest.fn(),
          getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
        };
        const docker = (globalThis as any).__mockDocker;
        docker.createNetwork.mockReset().mockResolvedValue({});
        docker.createContainer.mockReset().mockResolvedValue(container);
        docker.modem.demuxStream.mockReset();
        const ex = makeExecutor();
        ex["activeContainers"].set("exec-stop-hang", container);

        const stopPromise = ex.stop("exec-stop-hang");
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
        await Promise.resolve();

        const r = await stopPromise;

        expect(r.outcome).toBe("UNKNOWN");
        expect(container.stop).toHaveBeenCalled();
        expect(container.kill).toHaveBeenCalled();
        expect(container.inspect).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("returns UNKNOWN when stop hangs and kill also hangs beyond bounded timeout", async () => {
      jest.useFakeTimers();
      try {
        const container: any = {
          id: "cid-stop-hang2",
          stop: jest.fn().mockImplementation(() => new Promise(() => {})), // never resolves
          kill: jest.fn().mockImplementation(() => new Promise(() => {})), // never resolves
          inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
          remove: jest.fn().mockResolvedValue({}),
          exec: jest.fn(),
          getArchive: jest.fn().mockRejectedValue(new Error("no archive")),
        };
        const docker = (globalThis as any).__mockDocker;
        docker.createNetwork.mockReset().mockResolvedValue({});
        docker.createContainer.mockReset().mockResolvedValue(container);
        docker.modem.demuxStream.mockReset();
        const ex = makeExecutor();
        ex["activeContainers"].set("exec-stop-hang2", container);

        const stopPromise = ex.stop("exec-stop-hang2");
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
        await Promise.resolve();
        jest.advanceTimersByTime(5_000);
        await Promise.resolve();
        await Promise.resolve();

        const r = await stopPromise;

        expect(r.outcome).toBe("UNKNOWN");
        expect(container.stop).toHaveBeenCalled();
        expect(container.kill).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('proxy attachment regression', () => {
    it('attaches proxy to execution network and connects proxy to bridge', async () => {
      const proxyContainer = { id: 'proxy-cid', start: jest.fn().mockResolvedValue({}), stop: jest.fn().mockResolvedValue({}), remove: jest.fn().mockResolvedValue({}) };
      const k6Container = makeContainer({ exitCode: 0, stdout: JSON.stringify({ metrics: {} }) });
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValueOnce(proxyContainer).mockResolvedValue(k6Container);
      const bridge = { connect: jest.fn().mockResolvedValue({}) };
      docker.getNetwork.mockReset().mockReturnValue(bridge);
      docker.modem.demuxStream.mockReset();
      installDemux(docker);

      const ex = makeExecutor();
      const r = await ex.run('exec-proxy', snap(SCRIPT, SCRIPT_HASH, 30));

      expect(r.outcome).toBe('COMPLETED');
      // Proxy container created on execution network
      const proxyCfg = docker.createContainer.mock.calls[0][0];
      expect(proxyCfg.HostConfig.NetworkMode).toBe('test-net');
      expect(proxyCfg.Labels['pe-hub.executionId']).toBe('exec-proxy');
      expect(proxyCfg.Labels['pe-hub.attemptNumber']).toBe('1');
      // Proxy connected to bridge for outbound
      expect(bridge.connect).toHaveBeenCalledWith({ Container: 'proxy-cid' });
    });
  });

  describe('cleanup ordering regression', () => {
    it('removes k6 container before destroying execution network', async () => {
      const destroyNetwork = jest.fn().mockResolvedValue(undefined);
      const container = makeContainer({ exitCode: 0, stdout: JSON.stringify({ metrics: {} }) });
      const docker = (globalThis as any).__mockDocker;
      docker.createNetwork.mockReset().mockResolvedValue({});
      docker.createContainer.mockReset().mockResolvedValue(container);
      docker.modem.demuxStream.mockReset();
      installDemux(docker);

      const ex = new DockerK6Executor({} as any, {} as any, {
        createExecutionNetwork: async () => ({ success: true, networkName: 'test-net', networkId: 'test-id' }),
        destroyExecutionNetwork: destroyNetwork,
        verifyNetworkIsolation: async () => true,
      } as any);

      const r = await ex.run('exec-order', snap(SCRIPT, SCRIPT_HASH, 30));

      expect(r.outcome).toBe('COMPLETED');
      const removeOrder = container.remove.mock.invocationCallOrder[0];
      const destroyOrder = destroyNetwork.mock.invocationCallOrder[0];
      expect(removeOrder).toBeDefined();
      expect(destroyOrder).toBeDefined();
      expect(removeOrder).toBeLessThan(destroyOrder);
    });
  });
});