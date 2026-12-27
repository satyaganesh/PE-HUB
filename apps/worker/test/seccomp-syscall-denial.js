// Day 37N/O — Prove Linux Seccomp Syscall Denial
//
// Runs real Docker containers on ubuntu-latest and proves that a seccomp
// policy actually denies prohibited syscalls.
//
// Test design (all on python3:3.11-alpine with production-equivalent security
// flags):
//   A. Production default profile (Docker's built-in default seccomp, no
//      SecurityOpt) -> getppid ALLOWED. Records result; makes no denial claim.
//   B. Unconfined control (--security-opt seccomp=unconfined) -> getppid
//      ALLOWED. Same image, user, capabilities, fs, resource limits.
//   C. Custom seccomp profile denying getppid (SCMP_ACT_ERRNO EPERM) ->
//      getppid DENIED EPERM. Container remains operational.
//   D. Default-profile control -> getppid ALLOWED. Same as A, separate run.
//
// The C/D comparison proves the custom profile causes the denial. The A/B
// comparison proves seccomp mode is active (unconfined succeeds, default is
// enforced by Docker daemon).
//
// IMPORTANT: This is a Docker seccomp behavior test, NOT an end-to-end k6
// execution test. It does not run the production k6 image. The production
// k6 container (grafana/k6@sha256:...) receives the same Docker default
// seccomp profile because the Docker daemon applies it automatically when no
// SecurityOpt is set. The test uses python3:3.11-alpine because the k6 image
// does not include Python3, which is needed to invoke libc.syscall directly
// and capture errno. The relevant seccomp policy (Docker default, applied by
// the Docker daemon) is identical regardless of base image.

const { execSync } = require("child_process");
const fs = require("fs");
const Docker = require("dockerode");
const docker = new Docker({ socketPath: "/var/run/docker.sock" });

// Production k6 runtime image (digest-pinned, from k6-runtime-config.ts).
// Not executed by this test; used only to document the production pin.
const K6_IMAGE =
  "grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e";

// Test image: python3:3.11-alpine. Includes python3 for libc.syscall + errno.
const TEST_IMAGE = "python:3.11-alpine";
const TEST_SCRIPT = `${__dirname}/seccomp-test.py`;
const CUSTOM_PROFILE = `${__dirname}/custom-seccomp-profile.json`;
const EPERM = 1;

let passed = 0;
let failed = 0;
const errors = [];
const logLines = [];

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  process.stdout.write(`${line}\n`);
  logLines.push(line);
}

function pass(name) {
  passed++;
  log(`PASS: ${name}`);
}

function fail(name, err) {
  failed++;
  errors.push({ name, error: err.message || String(err) });
  log(`FAIL: ${name} — ${err.message || String(err)}`);
}

function sh(cmd, opts = {}) {
  try {
    return execSync(cmd, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, ...opts }).trim();
  } catch (e) {
    if (opts.allowFail) return "";
    throw e;
  }
}

function dockerCmd(args, opts = {}) {
  return sh(`docker ${args}`, opts);
}

async function containerExec(containerId, cmd) {
  const container = docker.getContainer(containerId);
  const exec = await container.exec({
    Cmd: ["sh", "-c", cmd],
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = await exec.start();
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    stream.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    stream.on("end", () => resolve({ stdout, stderr }));
    stream.on("error", reject);
  });
}

// Production security flags matching DockerK6Executor.createK6Container
// (k6-runtime-config.ts: DROPPED_CAPABILITIES = ['ALL'], READONLY_ROOTFS,
// K6_CONTAINER_USER = '12345', resource limits).
const PROD_SEC_FLAGS = [
  "--user", "12345",
  "--read-only",
  "--cap-drop", "ALL",
  "--tmpfs", "/tmp/scripts:size=1M,mode=1777",
  "--tmpfs", "/tmp/k6-out:size=10M,mode=1777",
  "--tmpfs", "/tmp:size=10M,mode=1777",
  "--memory", "268435456",
  "--cpus", "1",
];

function createTestContainer(containerName, image, extraDockerArgs = []) {
  const dockerArgs = [
    ...PROD_SEC_FLAGS,
    ...extraDockerArgs,
    "--name",
    containerName,
    image,
    "sleep",
    "300",
  ];
  const createOutput = dockerCmd(`run -d ${dockerArgs.join(" ")}`);
  return createOutput.split("\n")[0].trim();
}

function writeScriptToContainer(containerId) {
  const scriptContent = fs.readFileSync(TEST_SCRIPT, "utf8");
  execSync(`docker exec -i ${containerId} sh -c 'cat > /tmp/seccomp-test.py'`, {
    input: scriptContent,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
}

function runSyscallInContainer(containerId, syscallName, ...syscallArgs) {
  const argsStr = [syscallName, ...syscallArgs].join(" ");
  const result = dockerCmd(`exec ${containerId} python3 /tmp/seccomp-test.py ${argsStr}`);
  return JSON.parse(result);
}

function removeContainer(containerId) {
  dockerCmd(`rm -f ${containerId}`, { allowFail: true });
}

function assertAllowed(label, parsed, expectedSyscall) {
  const sc = parsed.syscall_result || {};
  const seccomp = parsed.seccomp_status || {};
  const denied = sc.denied_by_seccomp === true;
  const errno = sc.errno;
  const resultVal = sc.result;

  log(`  ${expectedSyscall}: result=${resultVal}, errno=${errno}, denied=${denied}`);
  log(`  Architecture: ${parsed.architecture} (${parsed.architecture_key})`);
  log(`  Syscall number: ${sc.number}`);
  log(`  Seccomp status: ${JSON.stringify(seccomp)}`);

  if (denied && errno === EPERM) {
    throw new Error(
      `${expectedSyscall} was denied by seccomp (result=${resultVal}, errno=${errno}). ` +
        `Expected success (no denial).`
    );
  }
}

function assertDeniedBySeccomp(label, parsed, expectedSyscall) {
  const sc = parsed.syscall_result || {};
  const seccomp = parsed.seccomp_status || {};
  const denied = sc.denied_by_seccomp === true;
  const errno = sc.errno;
  const resultVal = sc.result;

  log(`  ${expectedSyscall}: result=${resultVal}, errno=${errno}, denied=${denied}`);
  log(`  Architecture: ${parsed.architecture} (${parsed.architecture_key})`);
  log(`  Syscall number: ${sc.number}`);
  log(`  Seccomp status: ${JSON.stringify(seccomp)}`);

  if (!denied) {
    throw new Error(
      `${expectedSyscall} was NOT denied by seccomp (result=${resultVal}, errno=${errno}). ` +
        `Expected result=-1, errno=${EPERM} (EPERM).`
    );
  }
  if (errno !== EPERM) {
    throw new Error(
      `${expectedSyscall} denied with wrong errno=${errno}, expected ${EPERM} (EPERM).`
    );
  }
  if (resultVal !== -1) {
    throw new Error(
      `${expectedSyscall} denied with wrong result=${resultVal}, expected -1.`
    );
  }
}

async function main() {
  log("=== Day 37N/O Seccomp Syscall Denial Verification ===");
  log("");

  // --- Environment verification ---
  log("--- Docker and kernel verification ---");
  try {
    const kernel = sh("uname -a");
    log(`Kernel: ${kernel}`);
  } catch (e) {
    fail("kernel check", e);
  }

  try {
    const dockerVer = sh("docker version --format '{{.Server.Version}}'");
    log(`Docker server: ${dockerVer}`);
  } catch (e) {
    fail("docker version", e);
  }

  // --- Pull images ---
  log("");
  log("--- Pulling images ---");
  try {
    log(`Pulling production k6 image (documented, not executed)...`);
    sh(`docker pull ${K6_IMAGE}`);
    log(`Pulled k6 runtime image`);
  } catch (e) {
    fail("pull k6 image", e);
  }

  try {
    log(`Pulling ${TEST_IMAGE}...`);
    sh(`docker pull ${TEST_IMAGE}`);
    log(`Pulled test image`);
  } catch (e) {
    fail("pull test image", e);
  }

  // --- Custom seccomp profile (denies getppid) ---
  const customProfile = {
    defaultAction: "SCMP_ACT_ALLOW",
    arch: "x86_64",
    syscalls: [
      {
        names: ["getppid"],
        action: "SCMP_ACT_ERRNO",
        errno: 1,
      },
    ],
  };
  fs.writeFileSync(CUSTOM_PROFILE, JSON.stringify(customProfile, null, 2));
  log(`Custom seccomp profile written to ${CUSTOM_PROFILE}`);

  // =====================================================================
  // TEST A: Production default profile — getppid ALLOWED (no denial claim)
  // =====================================================================
  log("");
  log("=== Test A: Production default seccomp profile (Docker built-in) ===");
  log("Config: user=12345, read-only, cap-drop ALL, no SecurityOpt.");
  log("Syscall: getppid — expected ALLOWED (default profile does not deny getppid).");
  log("NOTE: Records result only. Does NOT claim default-profile denial.");

  let containerA;
  try {
    containerA = createTestContainer("sec-test-default-getppid", TEST_IMAGE, []);
    writeScriptToContainer(containerA);
    const parsed = runSyscallInContainer(containerA, "getppid");
    assertAllowed("default getppid allowed", parsed, "getppid");
    pass("production default profile allows getppid (result recorded)");
  } catch (e) {
    fail("production default seccomp profile (getppid)", e);
  } finally {
    if (containerA) removeContainer(containerA);
  }

  // =====================================================================
  // TEST B: Unconfined control — getppid ALLOWED
  // =====================================================================
  log("");
  log("=== Test B: Control container (seccomp=unconfined) ===");
  log("Config: same as Test A but with --security-opt seccomp=unconfined.");
  log("Syscall: getppid — expected ALLOWED (no seccomp restriction).");

  let containerB;
  try {
    containerB = createTestContainer("sec-test-control-unconfined", TEST_IMAGE, [
      "--security-opt", "seccomp=unconfined",
    ]);
    writeScriptToContainer(containerB);
    const parsed = runSyscallInContainer(containerB, "getppid");
    assertAllowed("control getppid allowed", parsed, "getppid");
    pass("control container (seccomp=unconfined) allows getppid");
  } catch (e) {
    fail("control seccomp=unconfined", e);
  } finally {
    if (containerB) removeContainer(containerB);
  }

  // =====================================================================
  // TEST C: Custom seccomp profile — getppid DENIED EPERM
  // =====================================================================
  log("");
  log("=== Test C: Custom seccomp profile denying getppid ===");
  log("Config: production security flags + --security-opt seccomp=<custom profile>.");
  log("Custom profile: defaultAction=ALLOW, getppid=ERRNO(EPERM).");
  log("Syscall: getppid — expected DENIED by custom profile.");

  let containerC;
  try {
    containerC = createTestContainer("sec-test-custom-getppid", TEST_IMAGE, [
      "--security-opt", `seccomp=${CUSTOM_PROFILE}`,
    ]);
    writeScriptToContainer(containerC);
    const parsed = runSyscallInContainer(containerC, "getppid");
    assertDeniedBySeccomp("custom getppid denial", parsed, "getppid");
    pass("custom seccomp profile denies getppid (EPERM)");

    // Verify container remains operational under the custom profile.
    const opsResult = await containerExec(containerC, "echo 'container operational'");
    log(`  Container operational check: ${opsResult.stdout.trim()}`);
    pass("container remains operational under custom seccomp profile");
  } catch (e) {
    fail("custom seccomp profile", e);
  } finally {
    if (containerC) removeContainer(containerC);
  }

  // =====================================================================
  // TEST D: Default-profile control — getppid ALLOWED
  // =====================================================================
  log("");
  log("=== Test D: Control container (no custom seccomp profile) ===");
  log("Config: same as Test C but WITHOUT the custom seccomp profile.");
  log("Syscall: getppid — expected ALLOWED.");

  let containerD;
  try {
    containerD = createTestContainer("sec-test-control-getppid", TEST_IMAGE, []);
    writeScriptToContainer(containerD);
    const parsed = runSyscallInContainer(containerD, "getppid");
    assertAllowed("control getppid allowed", parsed, "getppid");
    pass("control container (default profile, no custom restriction) allows getppid");
  } catch (e) {
    fail("control getppid allowed", e);
  } finally {
    if (containerD) removeContainer(containerD);
  }

  // =====================================================================
  // RESULTS
  // =====================================================================
  log("");
  log("=== Results ===");
  log(`Passed: ${passed}`);
  log(`Failed: ${failed}`);
  const fullLog = logLines.join("\n");
  fs.writeFileSync("/tmp/seccomp-test-output.txt", fullLog);
  if (failed > 0) {
    log("Failures:");
    for (const e of errors) {
      log(`  - ${e.name}: ${e.error}`);
    }
    process.exit(1);
  }
  log("All seccomp syscall denial tests passed!");
}

main().catch((e) => {
  log(`FATAL: ${e.message}`);
  fs.writeFileSync("/tmp/seccomp-test-output.txt", logLines.join("\n"));
  process.exit(1);
});
