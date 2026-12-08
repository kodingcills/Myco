/**
 * #1193: scripts/r1-evidence-drive.sh launching the R1 runner through scripts/r1-runner-docker.sh
 * inside the pinned Linux runner image, with fakes only: a stub `docker` on PATH that simulates
 * docker's client/daemon split (spawning a detached container worker outside `docker run`'s
 * process group), a stub `df`, a scratch VM lock path, and the real `scripts/r1-runner-docker.sh`,
 * `scripts/r1-runner-bound.mjs`, `scripts/r1-trial-procs.py`, `scripts/r1-stamp-check.ts` and
 * `scripts/r1-evidence-watchdog.sh`. No VM, real Docker, model call or real lock is touched.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RUN_STAMP_SCHEMA,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const DRIVER = join(ROOT, "scripts/r1-evidence-drive.sh");
const WATCHDOG = join(ROOT, "scripts/r1-evidence-watchdog.sh");
const WRAPPER = join(ROOT, "scripts/r1-runner-docker.sh");
const STAMP_CHECK = join(ROOT, "scripts/r1-stamp-check.ts");
const REAL_TSX = join(ROOT, "node_modules/.bin/tsx");

const FLEET_IMAGE = `127.0.0.1:5000/myco-r1-fleet@sha256:${"b".repeat(64)}`;
const RUNNER_IMAGE =
  "127.0.0.1:55097/myco-r1-runner@sha256:8ee5798395b5f1c79f320c4ef630878058216f6d3683f3c39943ad2afeeb0716";
const CLAUDE_CONFIG_DIR = "/var/lib/myco/claude-config";
const TASK = "ef9d12bd";
const PREFIX = "r1l-test";
const RUN_ID = `${PREFIX}-${TASK}`;
const CONTAINER_NAME = `myco-r1-runner-${RUN_ID}`;
const GATE = "/opt/gate mcp --evidence-root /tmp/ev --task {taskId} --run {runId}";
const SLOW = { timeout: 120_000 };

type Fields = Record<string, unknown>;

const LINUX_HOST = {
  os: "linux",
  kernel: "6.8.0-117-generic",
  arch: "arm64",
  container: true,
  userns: {
    apparmorRestrictUnprivilegedUserns: "0",
    unprivilegedUsernsClone: "1",
    maxUserNamespaces: "15447",
  },
};

const DARWIN_HOST = {
  os: "darwin",
  kernel: "24.6.0",
  arch: "arm64",
  container: false,
  userns: {
    apparmorRestrictUnprivilegedUserns: null,
    unprivilegedUsernsClone: null,
    maxUserNamespaces: null,
  },
};

function stampFields(over: Fields = {}): Fields {
  const body: Fields = {
    schema: RUN_STAMP_SCHEMA,
    runId: RUN_ID,
    taskId: TASK,
    arm: "self-check",
    resultTxt: resultTxtPath("claude-sonnet-5-5", "chrome", TASK),
    harness: { commit: "c".repeat(40) },
    imports: { layout: "x", staged: {}, checkout: {} },
    routeSha256: "d".repeat(64),
    turnTimeout: { seconds: 100, source: "explicit" },
    recordingUpdate: "off",
    runnerHost: LINUX_HOST,
    ...over,
  };
  for (const [k, v] of Object.entries(body)) if (v === undefined) delete body[k];
  return { ...body, sha256: runStampSha256(body as never) };
}
const stampJson = (over: Fields = {}) => `${JSON.stringify(stampFields(over))}\n`;
const shaOf = (over: Fields = {}) => stampFields(over).sha256 as string;

/**
 * Host tsx stub: passes r1-stamp-check.ts through to the real tsx; records any host r1-launch.ts
 * invocation, checks the lock, and writes the fixture stamp into the run dir.
 */
const STUB_TSX = `#!/bin/bash
case "$1" in */r1-stamp-check.ts) exec "$REAL_TSX" "$@" ;; esac
echo "--- host-call" >> "$STUB_DIR/host-calls"
printf '%s\\n' "$@" >> "$STUB_DIR/host-calls"
if python3 -I -c '
import fcntl, sys
f = open(sys.argv[1], "a")
try:
    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
' "$MYCO_VM_LOCK_PATH"; then echo free > "$STUB_DIR/lock-during"; else echo held > "$STUB_DIR/lock-during"; fi
root= prefix= task=
while [ $# -gt 0 ]; do
  case "$1" in
    --results-root) root=$2; shift ;;
    --run-prefix) prefix=$2; shift ;;
    --task) task=$2; shift ;;
  esac
  shift
done
run="$root/$prefix-$task"
mkdir "$run"
if [ -f "$STUB_DIR/stamp.json" ]; then cat "$STUB_DIR/stamp.json" > "$run/myco-run-stamp.json"; fi
exit "\${STUB_EXIT:-0}"
`;

/**
 * Detached container worker simulating a running container inside dockerd (in its own session,
 * outside `docker run`'s process group so SIGKILLing `docker run` leaves this process alive, just
 * like real Docker). Modes:
 * - "fast": writes stamp and exits immediately.
 * - "ignore": ignores SIGTERM, SIGINT and SIGHUP; sleeps until SIGKILLed via `docker kill`.
 * - "slow": exits 2 s after SIGTERM.
 */
const CONTAINER_WORKER_PY = `import os, signal, sys, time
mode, stub_dir, cname = sys.argv[1], sys.argv[2], sys.argv[3]
os.setsid()
pid_file = os.path.join(stub_dir, f"container-{cname}.pid")
with open(pid_file + ".tmp", "w") as f:
    f.write(str(os.getpid()))
os.rename(pid_file + ".tmp", pid_file)
if mode == "ignore":
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)
elif mode == "slow":
    def on_term(*_):
        time.sleep(2)
        os._exit(0)
    signal.signal(signal.SIGTERM, on_term)
open(os.path.join(stub_dir, "container-started"), "w").close()
while True:
    time.sleep(1)
`;

/**
 * Stub `docker` CLI on PATH simulating `stat` probe, `run`, `inspect`, `kill`, and `rm -f`.
 * Records every `docker run` (other than `--entrypoint stat`) into `$STUB_DIR/docker-run-calls`
 * (one arg per line per call) and every `docker` command into `$STUB_DIR/docker-ops`.
 */
const STUB_DOCKER = `#!/bin/bash
set -u
sub=\${1:-}
echo "$*" >> "$STUB_DIR/docker-ops"

case "$sub" in
  run)
    # Socket GID probe from r1-runner-docker.sh
    for a in "$@"; do
      if [ "$a" = "--entrypoint" ]; then
        echo 991
        exit 0
      fi
    done

    {
      echo "--- docker-run"
      printf '%s\\n' docker "$@"
    } >> "$STUB_DIR/docker-run-calls"
    echo $$ > "$STUB_DIR/docker-run.pid"

    if python3 -I -c '
import fcntl, sys
f = open(sys.argv[1], "a")
try:
    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
' "$MYCO_VM_LOCK_PATH"; then echo free > "$STUB_DIR/lock-during"; else echo held > "$STUB_DIR/lock-during"; fi

    cname= root= prefix= task=
    args=("$@")
    i=0
    while [ "$i" -lt "\${#args[@]}" ]; do
      case "\${args[$i]}" in
        --name) cname=\${args[$((i+1))]}; i=$((i+1)) ;;
        --results-root) root=\${args[$((i+1))]}; i=$((i+1)) ;;
        --run-prefix) prefix=\${args[$((i+1))]}; i=$((i+1)) ;;
        --task) task=\${args[$((i+1))]}; i=$((i+1)) ;;
      esac
      i=$((i+1))
    done

    if [ -n "$root" ] && [ -n "$prefix" ] && [ -n "$task" ]; then
      run="$root/$prefix-$task"
      mkdir -p "$run"
      if [ -f "$STUB_DIR/stamp.json" ]; then
        cat "$STUB_DIR/stamp.json" > "$run/myco-run-stamp.json"
      fi
    fi

    mode=\${STUB_CONTAINER_MODE:-fast}
    if [ "$mode" = fast ]; then
      exit "\${STUB_EXIT:-0}"
    fi

    # Spawn detached container worker outside docker-run's process group (real client/daemon split).
    python3 -I "$STUB_DIR/container_worker.py" "$mode" "$STUB_DIR" "$cname" </dev/null >/dev/null 2>&1 &
    while [ ! -f "$STUB_DIR/container-$cname.pid" ]; do sleep 0.01; done
    cpid=$(cat "$STUB_DIR/container-$cname.pid")

    # Forward SIGTERM to container like real docker run (if container ignores it, docker run waits).
    trap 'kill -TERM "$cpid" 2>/dev/null || true' TERM INT HUP QUIT
    while kill -0 "$cpid" 2>/dev/null; do
      sleep 0.05 &
      wait $! 2>/dev/null || true
    done
    rm -f "$STUB_DIR/container-$cname.pid"
    exit "\${STUB_EXIT:-0}"
    ;;

  inspect)
    cname="\${@: -1}"
    if [ -f "$STUB_DIR/ghost-container" ]; then
      echo true
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      if kill -0 "$cpid" 2>/dev/null; then
        echo true
        exit 0
      fi
      echo false
      exit 0
    fi
    echo "Error: No such object: $cname" >&2
    exit 1
    ;;

  kill)
    sig=KILL
    cname=""
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        --signal=*) sig=\${1#--signal=} ;;
        -s|--signal) sig=$2; shift ;;
        *) cname=$1 ;;
      esac
      shift
    done
    if [ -f "$STUB_DIR/ghost-container" ]; then
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      kill "-$sig" "$cpid" 2>/dev/null || true
      exit 0
    fi
    echo "Error: No such container: $cname" >&2
    exit 1
    ;;

  rm)
    cname="\${@: -1}"
    if [ -f "$STUB_DIR/ghost-container" ]; then
      exit 0
    fi
    pidfile="$STUB_DIR/container-$cname.pid"
    if [ -f "$pidfile" ]; then
      cpid=$(cat "$pidfile")
      kill -KILL "$cpid" 2>/dev/null || true
      rm -f "$pidfile"
      exit 0
    fi
    echo "Error: No such container: $cname" >&2
    exit 1
    ;;

  *)
    echo "stub docker: unexpected subcommand: $*" >&2
    exit 1
    ;;
esac
`;

interface Fixture {
  dir: string;
  bin: string;
  stub: string;
  lock: string;
  myco: string;
  osworld: string;
  python: string;
  claude: string;
  results: string;
  env: NodeJS.ProcessEnv;
  args: string[];
}

interface FixtureOptions {
  arm?: string;
  gate?: string;
  runnerImage?: string | null;
  claudeConfigDir?: string | null;
  hostPlaceholders?: boolean;
  stamp?: string | null;
  env?: Record<string, string>;
  wrapper?: string;
  stampCheck?: string;
}

const made: Fixture[] = [];
const spawned: ChildProcess[] = [];
const scratch: string[] = [];

function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const dir = scratchDir("myco-r1-linux-drive-");
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const myco = join(dir, "myco");
  const osworld = join(dir, "osworld");
  const results = join(dir, "results");
  for (const d of [bin, stub, join(myco, "scripts"), join(myco, "node_modules/.bin"), osworld])
    mkdirSync(d, { recursive: true });
  const exe = (path: string, body: string) => writeFileSync(path, body, { mode: 0o755 });
  exe(join(bin, "docker"), STUB_DOCKER);
  exe(
    join(bin, "df"),
    '#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\nfree=$FAKE_DF_FREE_KIB\necho "fake 99999999 1 $free 1% /"\n',
  );
  symlinkSync(join(ROOT, "scripts/vm-lock.sh"), join(myco, "scripts/vm-lock.sh"));
  symlinkSync(join(ROOT, "scripts/r1-runner-bound.mjs"), join(myco, "scripts/r1-runner-bound.mjs"));
  symlinkSync(join(ROOT, "scripts/r1-trial-procs.py"), join(myco, "scripts/r1-trial-procs.py"));
  symlinkSync(DRIVER, join(myco, "scripts/r1-evidence-drive.sh"));
  if (opts.wrapper) writeFileSync(join(myco, "scripts/r1-runner-docker.sh"), opts.wrapper);
  else symlinkSync(WRAPPER, join(myco, "scripts/r1-runner-docker.sh"));
  if (opts.stampCheck) writeFileSync(join(myco, "scripts/r1-stamp-check.ts"), opts.stampCheck);
  else symlinkSync(STAMP_CHECK, join(myco, "scripts/r1-stamp-check.ts"));
  writeFileSync(join(myco, "scripts/r1-launch.ts"), "// stub: never run\n");
  exe(join(myco, "node_modules/.bin/tsx"), STUB_TSX);
  writeFileSync(join(stub, "container_worker.py"), CONTAINER_WORKER_PY);

  const arm = opts.arm ?? "self-check";
  const gate = opts.gate ?? (arm === "gate-before-done" ? GATE : "");
  const stamp = opts.stamp === undefined ? stampJson({ arm }) : opts.stamp;
  if (stamp !== null) writeFileSync(join(stub, "stamp.json"), stamp);

  const python = join(dir, "python");
  const claude = join(dir, "claude");
  exe(python, "#!/bin/bash\nexit 99\n");
  exe(claude, "#!/bin/bash\nexit 99\n");
  const lock = join(dir, "scratch-vm.lock");
  const env: NodeJS.ProcessEnv = {
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(
      delimiter,
    ),
    HOME: dir,
    STUB_DIR: stub,
    REAL_TSX,
    MYCO_VM_LOCK_PATH: lock,
    FAKE_DF_FREE_KIB: String(50 * 1024 * 1024),
    ...(opts.runnerImage === null
      ? {}
      : { MYCO_R1_RUNNER_IMAGE: opts.runnerImage ?? RUNNER_IMAGE }),
    ...(opts.claudeConfigDir === null
      ? {}
      : { MYCO_R1_CLAUDE_CONFIG_DIR: opts.claudeConfigDir ?? CLAUDE_CONFIG_DIR }),
    ...opts.env,
  };
  const args = [
    opts.hostPlaceholders ? "-" : osworld,
    myco,
    opts.hostPlaceholders ? "-" : python,
    FLEET_IMAGE,
    TASK,
    arm,
    PREFIX,
    results,
    opts.hostPlaceholders ? "-" : claude,
    gate,
  ];
  const f = { dir, bin, stub, lock, myco, osworld, python, claude, results, env, args };
  made.push(f);
  return f;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && !r.stdout.includes("Z");
}

function stopLeftovers(): void {
  const kill = (target: number) => {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  for (const child of spawned.splice(0)) if (child.pid && child.exitCode === null) kill(-child.pid);
  for (const f of made.splice(0)) {
    rmSync(join(f.stub, "ghost-container"), { force: true });
    for (const name of ["docker-run.pid", `container-${CONTAINER_NAME}.pid`]) {
      const p = join(f.stub, name);
      if (existsSync(p)) {
        const pid = Number(readFileSync(p, "utf8").trim());
        if (pid > 1) kill(pid);
      }
    }
  }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}
afterEach(stopLeftovers);

function drive(f: Fixture, driver = DRIVER, env: Record<string, string> = {}) {
  return spawnSync("bash", [driver, ...f.args], {
    encoding: "utf8",
    timeout: 90_000,
    env: { ...f.env, ...env },
  });
}

function dockerRunCalls(f: Fixture): string[][] {
  const path = join(f.stub, "docker-run-calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("--- docker-run\n")
    .slice(1)
    .map((c) => c.split("\n").slice(0, -1));
}

function hostCalls(f: Fixture): string[][] {
  const path = join(f.stub, "host-calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("--- host-call\n")
    .slice(1)
    .map((c) => c.split("\n").slice(0, -1));
}

function lockFree(lock: string): boolean {
  const r = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      'import fcntl,sys\nf=open(sys.argv[1],"a")\ntry:\n fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(1)',
      lock,
    ],
    { encoding: "utf8" },
  );
  return r.status === 0;
}

function record(f: Fixture): string | null {
  const path = join(f.results, "RECORD.md");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(path: string, ms = 30_000, every = 25): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(every);
  }
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((res) => child.on("exit", (code, signal) => res({ code, signal })));
}

function expectedDockerRunArgv(f: Fixture, arm: string, gate = ""): string[] {
  return [
    "docker",
    "run",
    "--rm",
    "--init",
    "--name",
    CONTAINER_NAME,
    "--network",
    "host",
    "--security-opt",
    "seccomp=unconfined",
    "--security-opt",
    "apparmor=unconfined",
    "--security-opt",
    "systempaths=unconfined",
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "--group-add",
    "991",
    "-v",
    `${f.results}:${f.results}`,
    "-v",
    `${CLAUDE_CONFIG_DIR}:/home/runner/.claude-config`,
    "-e",
    "CLAUDE_CONFIG_DIR=/home/runner/.claude-config",
    RUNNER_IMAGE,
    "launch",
    "--results-root",
    f.results,
    "--run-prefix",
    PREFIX,
    "--task",
    TASK,
    "--arm",
    arm,
    "--provider",
    "myco-fleet",
    "--model",
    "claude-sonnet-5-5",
    "--max-steps",
    "32",
    "--task-timeout",
    "100",
    "--turn-timeout",
    "100",
    "--image",
    FLEET_IMAGE,
    ...(gate ? ["--gate-cmd", gate] : []),
  ];
}

/** Check used by both the acceptance test and the named mutants. */
function armCLaunchesExactDockerRun(driver = DRIVER, wrapper?: string): boolean {
  const f = fixture({ arm: "self-check", hostPlaceholders: true, wrapper });
  const r = drive(f, driver);
  const runs = dockerRunCalls(f);
  if (r.status !== 0 || runs.length !== 1 || hostCalls(f).length !== 0) return false;
  const argv = runs[0] ?? [];
  if (argv.includes("--privileged")) return false;
  return JSON.stringify(argv) === JSON.stringify(expectedDockerRunArgv(f, "self-check"));
}

/**
 * Runs the driver with a detached container worker that ignores SIGTERM (or exits slowly), acts
 * once the container is running, and polls lock + container liveness until the driver exits.
 */
async function runWithContainer(
  mode: "ignore" | "slow",
  action: NodeJS.Signals | "kill-docker-run" | null,
  env: Record<string, string>,
  driver = DRIVER,
) {
  const f = fixture({
    arm: "self-check",
    hostPlaceholders: true,
    env: { STUB_CONTAINER_MODE: mode, ...env },
  });
  const child = spawn("bash", [driver, ...f.args], {
    env: f.env,
    stdio: "ignore",
    detached: true,
  });
  spawned.push(child);
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  await waitFor(join(f.stub, "container-started"), 30_000, 25);
  const cpid = Number(readFileSync(join(f.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim());
  const drpid = Number(readFileSync(join(f.stub, "docker-run.pid"), "utf8").trim());
  const pids = [drpid, cpid];
  expect(lockFree(f.lock)).toBe(false);
  expect(alive(cpid)).toBe(true);

  if (action === "kill-docker-run") process.kill(drpid, "SIGKILL");
  else if (action !== null) child.kill(action);

  let violations = 0;
  let polls = 0;
  while (!done) {
    const free = lockFree(f.lock);
    if (free && pids.some(alive)) violations++;
    polls++;
    await sleep(40);
  }
  const { code } = await exit;
  const survivors = pids.filter(alive);
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  const progress = readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
  return { f, code, violations, polls, survivors, progress, freeAfter: lockFree(f.lock) };
}

describe("#1193: r1-evidence-drive.sh Linux runner launch and argv", SLOW, () => {
  it("launches arm (c) through r1-runner-docker.sh with exact docker run argv: pinned digest, three security-opts, never --privileged, no secret mounts, and writes RECORD.md from the stamp", () => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "self-check", turnTimeout: { seconds: 77, source: "explicit" } }),
    });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls(f)).toHaveLength(0);
    const runs = dockerRunCalls(f);
    expect(runs).toHaveLength(1);
    const argv = runs[0] as string[];
    expect(argv).toEqual(expectedDockerRunArgv(f, "self-check"));
    expect(argv).not.toContain("--privileged");
    expect(argv).not.toContain("--osworld");
    expect(argv).not.toContain("--python");
    expect(argv).not.toContain("--claude");
    expect(argv).not.toContain("--plumbing");
    // Mounts and env carry no secrets: only socket, results, and Claude config dir path.
    const mounts: string[] = [];
    const envFlags: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "-v") mounts.push(argv[i + 1] as string);
      if (argv[i] === "-e") envFlags.push(argv[i + 1] as string);
    }
    expect(mounts).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      `${f.results}:${f.results}`,
      `${CLAUDE_CONFIG_DIR}:/home/runner/.claude-config`,
    ]);
    expect(envFlags).toEqual(["CLAUDE_CONFIG_DIR=/home/runner/.claude-config"]);
    for (const m of mounts) expect(m).not.toMatch(/\.env|credentials|secrets|\.ssh/i);
    // Lock was held during docker run and released after.
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(lockFree(f.lock)).toBe(true);
    // RECORD.md line uses the stamp's turn timeout (77) and sha256.
    const expectedSha = shaOf({
      arm: "self-check",
      turnTimeout: { seconds: 77, source: "explicit" },
    });
    expect(record(f)).toBe(
      `- run ${RUN_ID}, task ${TASK}, arm self-check: turn-timeout 77 s (explicit), launch exit 0, stamp sha256 ${expectedSha}\n`,
    );
  });

  it("refuses arm (c) without MYCO_R1_RUNNER_IMAGE, unpinned runner image, or missing/invalid CLAUDE_CONFIG_DIR before acquiring the lock", () => {
    const cases: [string, FixtureOptions, string][] = [
      [
        "arm (c) without runner image",
        { arm: "self-check", runnerImage: null },
        "RUNNER_IMAGE_REQUIRED",
      ],
      [
        "unpinned runner image tag",
        { arm: "self-check", runnerImage: "127.0.0.1:55097/myco-r1-runner:latest" },
        "RUNNER_IMAGE_NOT_DIGEST_PINNED",
      ],
      [
        "short digest runner image",
        { arm: "self-check", runnerImage: "127.0.0.1:55097/myco-r1-runner@sha256:abcd" },
        "RUNNER_IMAGE_NOT_DIGEST_PINNED",
      ],
      [
        "missing CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: null },
        "CLAUDE_CONFIG_DIR_MISSING",
      ],
      [
        "relative CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "relative/config" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "traversal CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/var/../etc" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "colon in CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/var/lib:ro" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
      [
        "root CLAUDE_CONFIG_DIR",
        { arm: "self-check", claudeConfigDir: "/" },
        "CLAUDE_CONFIG_DIR_INVALID",
      ],
    ];
    for (const [label, opts, code] of cases) {
      const f = fixture(opts);
      const r = drive(f);
      expect(r.status, label).toBe(2);
      expect(r.stderr, label).toContain(`REFUSED: ${code}`);
      expect(existsSync(f.lock), label).toBe(false);
      expect(dockerRunCalls(f), label).toHaveLength(0);
      expect(hostCalls(f), label).toHaveLength(0);
      expect(record(f), label).toBeNull();
    }
  });
});

describe("#1193: lock, container sweep, and watchdog guarantees", SLOW, () => {
  it("refuses a held VM lock (exit 10) without calling docker and leaves the run id free", async () => {
    const f = fixture({ arm: "self-check", hostPlaceholders: true });
    const holder = spawn(
      "bash",
      [
        "-c",
        'source "$1"; vm_lock_acquire other-driver || exit "$?"; echo held; exec sleep 60',
        "holder",
        join(ROOT, "scripts/vm-lock.sh"),
      ],
      { env: f.env, stdio: ["ignore", "pipe", "inherit"] },
    );
    const holderExit = exited(holder);
    await new Promise<void>((res, rej) => {
      let out = "";
      holder.stdout?.on("data", (d) => {
        out += String(d);
        if (out.includes("held")) res();
      });
      holder.on("exit", () => rej(new Error("holder exited before holding the lock")));
    });
    const r = drive(f);
    holder.kill("SIGKILL");
    await holderExit;
    expect(r.status, r.stderr).toBe(10);
    expect(r.stderr).toContain("REFUSED_VM_LOCKED");
    expect(dockerRunCalls(f)).toHaveLength(0);
    expect(existsSync(join(f.results, RUN_ID))).toBe(false);
    // Retry succeeds once the lock is free.
    const retry = drive(f);
    expect(retry.status, retry.stderr).toBe(0);
    expect(dockerRunCalls(f)).toHaveLength(1);
  });

  it.each([
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGQUIT", 131],
  ] as const)(
    "sweep stops an ignore-SIGTERM container on %s (exit %i) and frees the lock only after it is gone",
    async (signal, status) => {
      const r = await runWithContainer("ignore", signal, { MYCO_R1_DRIVE_KILL_GRACE_S: "1" });
      expect(r.code).toBe(status);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.polls).toBeGreaterThan(5);
      expect(r.freeAfter).toBe(true);
      expect(r.progress).toContain("TRIAL_STOP SIGKILL");
      expect(record(r.f)).toBeNull();
      expect(dockerRunCalls(r.f)).toHaveLength(1);
    },
  );

  it("wall cap stops an ignore-SIGTERM container (even after docker run is SIGKILLed by the bound), records exit 124, and frees the lock only after the container is gone", async () => {
    const r = await runWithContainer("ignore", null, {
      MYCO_R1_DRIVE_WALL_CAP_S: "2",
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    });
    expect(r.code).toBe(124);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(r.progress).toContain("LAUNCH_WALL_CAP_REACHED");
    expect(r.progress).toContain("TRIAL_STOP SIGKILL");
    expect(record(r.f)).toBe(
      `- run ${RUN_ID}, task ${TASK}, arm self-check: turn-timeout 100 s (explicit), launch exit 124, stamp sha256 ${shaOf({ arm: "self-check" })}, wall cap override 2 s, kill grace override 1 s\n`,
    );
  });

  it("when docker run CLI is SIGKILLed directly while the container is still running, the sweep stops the container before releasing the lock", async () => {
    const r = await runWithContainer("ignore", "kill-docker-run", {
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    });
    expect(r.code).toBe(1);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(r.progress).toContain("TRIAL_STOP SIGKILL");
  });

  it("if a container survives docker kill, the driver exits 125 and the keeper holds the lock until the container is absent", async () => {
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      env: { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
    });
    writeFileSync(join(f.stub, "ghost-container"), "");
    const r = drive(f);
    expect(r.status, r.stderr).toBe(125);
    expect(r.stdout).toContain("LOCK_KEPT");
    expect(record(f)).toBeNull();
    await sleep(1500);
    expect(lockFree(f.lock)).toBe(false);
    rmSync(join(f.stub, "ghost-container"));
    const until = Date.now() + 15_000;
    while (!lockFree(f.lock)) {
      if (Date.now() > until)
        throw new Error("keeper never released the lock after container left");
      await sleep(200);
    }
  });

  it("watchdog wrapping the Linux-runner driver keeps its new session, wall cap, disk floor, always-END, and container sweep", async () => {
    // 1. Happy path under watchdog
    const ok = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      env: { MYCO_R1_WATCHDOG_INTERVAL_S: "1" },
    });
    const r = spawnSync("bash", [WATCHDOG, ...ok.args], {
      encoding: "utf8",
      timeout: 90_000,
      env: ok.env,
    });
    expect(r.status, r.stderr).toBe(0);
    const okLog = readFileSync(join(ok.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8");
    expect(okLog).toContain("WATCHDOG START");
    expect(okLog).toContain("WATCHDOG DRIVER_START");
    expect(okLog).toContain("WATCHDOG END driver_exit=0 reason=DRIVER_EXIT");
    expect(dockerRunCalls(ok)).toHaveLength(1);
    expect(record(ok)).toContain(`run ${RUN_ID}, task ${TASK}, arm self-check:`);
    expect(lockFree(ok.lock)).toBe(true);

    // 2. Watchdog wall cap stops an ignore-SIGTERM container and logs END
    const cap = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      env: {
        STUB_CONTAINER_MODE: "ignore",
        MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
        MYCO_R1_WATCHDOG_KILL_GRACE_S: "10",
        MYCO_R1_WATCHDOG_INTERVAL_S: "1",
        MYCO_R1_DRIVE_KILL_GRACE_S: "1",
      },
    });
    const child = spawn("bash", [WATCHDOG, ...cap.args], {
      env: cap.env,
      stdio: "ignore",
      detached: true,
    });
    spawned.push(child);
    let done = false;
    const exit = exited(child).then((e) => {
      done = true;
      return e;
    });
    await waitFor(join(cap.stub, "container-started"), 30_000, 25);
    const cpid = Number(
      readFileSync(join(cap.stub, `container-${CONTAINER_NAME}.pid`), "utf8").trim(),
    );
    let violations = 0;
    while (!done) {
      if (lockFree(cap.lock) && alive(cpid)) violations++;
      await sleep(40);
    }
    const { code } = await exit;
    expect(code).toBe(70);
    expect(alive(cpid)).toBe(false);
    expect(violations).toBe(0);
    expect(lockFree(cap.lock)).toBe(true);
    const capLog = readFileSync(join(cap.results, "drive-logs", `${RUN_ID}.watchdog.log`), "utf8");
    expect(capLog).toContain("WATCHDOG BREACH WALL_CAP");
    expect(capLog).toContain("WATCHDOG END driver_exit=143 reason=WALL_CAP");
  });
});

describe("#1193: arm (c) runnerHost refusals and arms (a)/(b) unaffected", SLOW, () => {
  it("accepts arm (c) on Linux with unblocked userns (Ubuntu 24.04 =0 and Debian/22.04 null)", () => {
    for (const userns of [
      LINUX_HOST.userns,
      {
        apparmorRestrictUnprivilegedUserns: null,
        unprivilegedUsernsClone: null,
        maxUserNamespaces: "15447",
      },
    ]) {
      const f = fixture({
        arm: "self-check",
        hostPlaceholders: true,
        stamp: stampJson({ arm: "self-check", runnerHost: { ...LINUX_HOST, userns } }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(0);
      expect(record(f)).not.toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    }
  });

  it.each([
    ["non-Linux runnerHost (darwin)", 31, "RUNNER_HOST_NOT_LINUX", DARWIN_HOST],
    ["missing runnerHost", 31, "RUNNER_HOST_NOT_LINUX", undefined],
    [
      "Ubuntu 24.04 AppArmor userns restriction (=1)",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, apparmorRestrictUnprivilegedUserns: "1" },
      },
    ],
    [
      "unprivileged_userns_clone=0",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, unprivilegedUsernsClone: "0" },
      },
    ],
    [
      "max_user_namespaces=0",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, maxUserNamespaces: "0" },
      },
    ],
    [
      "max_user_namespaces=null",
      32,
      "RUNNER_USERNS_BLOCKED",
      {
        ...LINUX_HOST,
        userns: { ...LINUX_HOST.userns, maxUserNamespaces: null },
      },
    ],
  ])(
    "refuses arm (c) with %s (exit %i, %s), writes no RECORD.md line, and frees the lock",
    (_label, status, code, runnerHost) => {
      const f = fixture({
        arm: "self-check",
        hostPlaceholders: true,
        stamp: stampJson({ arm: "self-check", runnerHost }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(status);
      expect(r.stderr).toContain(`REFUSED: ${code}`);
      expect(record(f)).toBeNull();
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)(
    "arm %s is unaffected on host when MYCO_R1_RUNNER_IMAGE is unset (never calls docker, accepts darwin runnerHost)",
    (arm, gate) => {
      const f = fixture({
        arm,
        gate,
        runnerImage: null,
        claudeConfigDir: null,
        stamp: stampJson({ arm, runnerHost: DARWIN_HOST }),
      });
      const r = drive(f);
      expect(r.status, r.stderr).toBe(0);
      expect(dockerRunCalls(f)).toHaveLength(0);
      expect(hostCalls(f)).toHaveLength(1);
      expect(record(f)).toBe(
        `- run ${RUN_ID}, task ${TASK}, arm ${arm}: turn-timeout 100 s (explicit), launch exit 0, stamp sha256 ${shaOf({ arm, runnerHost: DARWIN_HOST })}\n`,
      );
      expect(lockFree(f.lock)).toBe(true);
    },
  );

  it.each([
    ["no-gate", ""],
    ["gate-before-done", GATE],
  ] as const)("arm %s can also launch through the Linux runner image when set", (arm, gate) => {
    const f = fixture({ arm, gate, hostPlaceholders: true });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls(f)).toHaveLength(0);
    expect(dockerRunCalls(f)).toEqual([expectedDockerRunArgv(f, arm, gate)]);
    expect(record(f)).not.toBeNull();
    expect(lockFree(f.lock)).toBe(true);
  });
});

describe("#1193: named mutants", SLOW, () => {
  const driverSource = readFileSync(DRIVER, "utf8");
  const wrapperSource = readFileSync(WRAPPER, "utf8");

  function driverMutant(name: string, from: string, to: string): string {
    expect(driverSource.includes(from), `${name}: mutation target not found`).toBe(true);
    const dir = scratchDir("myco-r1-linux-mutant-");
    const path = join(dir, `${name}.sh`);
    writeFileSync(path, driverSource.replace(from, to));
    return path;
  }

  it("mutant: arm (c) launched on the host (bypassing r1-runner-docker.sh) fails the arm (c) docker run argv test", () => {
    expect(armCLaunchesExactDockerRun(DRIVER)).toBe(true);
    const m = driverMutant(
      "arm-c-launched-on-host",
      'if [ -n "$runner_image" ]; then\n  runner_container="myco-r1-runner-$run_id"',
      'if [ -n "$runner_image" ] && [ "$arm" != "$SELF_CHECK_ARM" ]; then\n  runner_container="myco-r1-runner-$run_id"',
    );
    const f = fixture({ arm: "self-check" });
    const r = drive(f, m);
    expect(dockerRunCalls(f)).toHaveLength(0);
    expect(hostCalls(f)).toHaveLength(1);
    expect(r.status).toBe(0);
    // And our exact-argv check catches it:
    expect(armCLaunchesExactDockerRun(m)).toBe(false);
  });

  it("mutant: dropping RUNNER_IMAGE_REQUIRED lets arm (c) without MYCO_R1_RUNNER_IMAGE launch on the host", () => {
    const m = driverMutant(
      "arm-c-no-runner-image-refusal",
      'if [ "$arm" = "$SELF_CHECK_ARM" ] && [ -z "$runner_image" ]; then\n  refuse RUNNER_IMAGE_REQUIRED 2\nfi',
      "# mutant: refusal dropped",
    );
    const f = fixture({ arm: "self-check", runnerImage: null, claudeConfigDir: null });
    const r = drive(f, m);
    expect(r.status).not.toBe(2);
    expect(r.stderr).not.toContain("REFUSED: RUNNER_IMAGE_REQUIRED");
    expect(hostCalls(f)).toHaveLength(1);
  });

  it("mutant: lock freed before the container stops fails the ignore-SIGTERM container sweep test", async () => {
    const m = driverMutant(
      "lock-freed-before-container-stops",
      'container_gone() {\n  if [ -z "$runner_container" ]; then return 0; fi',
      "container_gone() {\n  return 0",
    );
    const r = await runWithContainer(
      "ignore",
      "kill-docker-run",
      {
        MYCO_R1_DRIVE_KILL_GRACE_S: "1",
      },
      m,
    );
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("mutant: adding --privileged to r1-runner-docker.sh fails the exact docker run argv test", () => {
    const from = "argv=(docker run --rm --init)\n";
    expect(wrapperSource.includes(from), "privileged-added: mutation target not found").toBe(true);
    const mutatedWrapper = wrapperSource.replace(
      from,
      "argv=(docker run --rm --init --privileged)\n",
    );
    expect(armCLaunchesExactDockerRun(DRIVER, mutatedWrapper)).toBe(false);
  });

  it("mutant: skipping the arm (c) runnerHost check in r1-stamp-check.ts fails the non-Linux refusal test", () => {
    const check = readFileSync(STAMP_CHECK, "utf8")
      .replace(
        '"../src/benchmark/upstream/r1-grade.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/r1-grade.ts")),
      )
      .replace(
        '"../src/benchmark/upstream/prereg.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/prereg.ts")),
      );
    const from = 'if (arm === "self-check") {';
    expect(check.includes(from)).toBe(true);
    const mutatedCheck = check.replace(from, "if (false) {");
    const f = fixture({
      arm: "self-check",
      hostPlaceholders: true,
      stamp: stampJson({ arm: "self-check", runnerHost: DARWIN_HOST }),
      stampCheck: mutatedCheck,
    });
    const r = drive(f);
    expect(r.status).not.toBe(31);
    expect(r.stderr).not.toContain("REFUSED: RUNNER_HOST_NOT_LINUX");
  });
});
