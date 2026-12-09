/**
 * scripts/r1-evidence-drive.sh (#1158), with fakes only: a stub launcher in place of the Myco
 * checkout's tsx, stub runners started through the real scripts/r1-runner-bound.mjs, a scratch
 * VM lock path, and docker and df (and, for one case, ps) shadowed on PATH. No VM, Docker,
 * model call or real lock is touched. Stamps carry real digests (`runStampSha256`), and the
 * driver checks them with the real scripts/r1-stamp-check.ts. The mutation block applies
 * mutants to copies of the driver and of the stamp check and checks that a case here fails.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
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
import { R1_CURRENT_PREREG, readDriverRefusals } from "../../src/benchmark/upstream/prereg.ts";
import {
  RUN_STAMP_SCHEMA,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";
import { socketTempDir } from "../helpers/tmp.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const DRIVER = join(ROOT, "scripts/r1-evidence-drive.sh");
const STAMP_CHECK = join(ROOT, "scripts/r1-stamp-check.ts");
const REAL_TSX = join(ROOT, "node_modules/.bin/tsx");
const IMAGE = `127.0.0.1:5000/myco-r1-fleet@sha256:${"b".repeat(64)}`;
const TASK = "ef9d12bd";
const PREFIX = "r1e-test";
const ARM = "gate-before-done";
const RUN_ID = `${PREFIX}-${TASK}`;
const GATE = "/opt/gate mcp --evidence-root /tmp/ev --task {taskId} --run {runId}";
/** Driver runs that spawn bash, tsx and node need far more than vitest's 5 s default. */
const SLOW = { timeout: 120_000 };

type Fields = Record<string, unknown>;

/** The runner host a launch on this macOS host records (#1187): not in a container. */
const HOST_LAUNCH = {
  os: "darwin",
  kernel: "25.0.0",
  arch: "arm64",
  container: false,
  userns: {
    apparmorRestrictUnprivilegedUserns: null,
    unprivilegedUsernsClone: null,
    maxUserNamespaces: null,
  },
};

/** A run stamp as the launcher writes it for this trial, with its real digest. */
function stampFields(over: Fields = {}): Fields {
  const body: Fields = {
    schema: RUN_STAMP_SCHEMA,
    runId: RUN_ID,
    taskId: TASK,
    arm: ARM,
    resultTxt: resultTxtPath("claude-sonnet-5-5", "chrome", TASK),
    harness: { commit: "c".repeat(40) },
    imports: { layout: "x", staged: {}, checkout: {} },
    routeSha256: "d".repeat(64),
    turnTimeout: { seconds: 100, source: "explicit" },
    recordingUpdate: "off",
    // #1198 round 2: a host launch runs no runner image; the launcher writes null.
    runnerImageDigest: null,
    // #1198 round 3 (B3): and records that it ran on the host (no /.dockerenv).
    runnerHost: HOST_LAUNCH,
    ...over,
  };
  for (const [k, v] of Object.entries(body)) if (v === undefined) delete body[k];
  return { ...body, sha256: runStampSha256(body as never) };
}
const stampJson = (over: Fields = {}) => `${JSON.stringify(stampFields(over))}\n`;
const shaOf = (over: Fields = {}) => stampFields(over).sha256 as string;

/**
 * The launcher stub: when given the stamp check it runs the real one; otherwise it records its
 * argv and whether the lock is held, copies the fixture's stamp into the run directory, then
 * either sleeps or, like `spawnRunner`, starts a stub runner through the real bound with a
 * node `spawnSync` (no signal handler, so it dies on SIGTERM like the launcher).
 */
const STUB_TSX = `#!/bin/bash
case "$1" in */r1-stamp-check.ts) exec "$REAL_TSX" "$@" ;; esac
echo "--- call" >> "$STUB_DIR/calls"
printf '%s\\n' "$@" >> "$STUB_DIR/calls"
echo $$ > "$STUB_DIR/stub.pid"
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
if [ -f "$STUB_DIR/ledger.jsonl" ]; then cat "$STUB_DIR/ledger.jsonl" > "$run/myco-fleet-desktops.jsonl"; fi
touch "$STUB_DIR/started"
if [ -n "\${STUB_RUNNER:-}" ]; then
  script=runner.py
  inner_gate=
  case "$STUB_RUNNER" in
    session) script=session_runner.py inner_gate=1 ;;
    docker) script=docker_runner.py inner_gate=1 ;;
  esac
  if [ -n "\${STUB_GATE:-}" ] && [ -z "$inner_gate" ]; then
    touch "$STUB_DIR/at-gate"
    while [ ! -f "$STUB_DIR/go" ]; do sleep 0.01; done
  fi
  bound="$(cd "$(dirname "$0")/../.." && pwd)/scripts/r1-runner-bound.mjs"
  exec node -e '
const { spawnSync } = require("node:child_process");
const r = spawnSync(process.execPath, [process.argv[1], "1600", "30", "python3", "-I", process.argv[2], process.argv[3], process.argv[4]], { stdio: ["inherit", "inherit", "inherit", "pipe"] });
process.exit(r.status ?? 1);
' "$bound" "$STUB_DIR/$script" "$STUB_RUNNER" "$STUB_DIR"
fi
if [ -n "\${STUB_SLEEP:-}" ]; then sleep "$STUB_SLEEP"; fi
exit "\${STUB_EXIT:-0}"
`;

/**
 * The stub runner, in its own session under the real bound. "ignore" ignores SIGTERM, SIGINT
 * and SIGHUP, and so does its grandchild; "slow" takes 6 s to stop after its first signal and
 * its grandchild dies at once. It records its pid, its parent's (the inner bound) and the
 * grandchild's. "orphan" leaves an orphan in its own group (a child forks it and exits at once,
 * so its parent is never a live process of the trial), an orphan that ignores SIGTERM, SIGINT
 * and SIGHUP, and then exits 0 itself.
 */
const RUNNER_PY = `import os, signal, sys, time
mode, d = sys.argv[1], sys.argv[2]
def note(name, value=""):
    path = os.path.join(d, name)
    with open(path + ".tmp", "w") as f:
        f.write(value)
    os.rename(path + ".tmp", path)
if mode == "orphan":
    a = os.fork()
    if a == 0:
        if os.fork() == 0:
            for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(s, signal.SIG_IGN)
            note("orphan.pid", str(os.getpid()))
            while True:
                time.sleep(1)
        os._exit(0)
    os.waitpid(a, 0)
    while not os.path.exists(os.path.join(d, "orphan.pid")):
        time.sleep(0.01)
    note("runner.pid", str(os.getpid()))
    note("inner-bound.pid", str(os.getppid()))
    note("runner-started")
    sys.exit(0)
stopping = False
def slow(*_):
    global stopping
    if stopping:
        return
    stopping = True
    end = time.monotonic() + 6
    while time.monotonic() < end:
        time.sleep(0.1)
    sys.exit(0)
child = os.fork()
if child == 0:
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN if mode == "ignore" else signal.SIG_DFL)
    with open(os.path.join(d, "grandchild.pid"), "w") as f:
        f.write(str(os.getpid()))
    while True:
        time.sleep(1)
for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(s, signal.SIG_IGN if mode == "ignore" else slow)
with open(os.path.join(d, "runner.pid"), "w") as f:
    f.write(str(os.getpid()))
with open(os.path.join(d, "inner-bound.pid"), "w") as f:
    f.write(str(os.getppid()))
while not os.path.exists(os.path.join(d, "grandchild.pid")):
    time.sleep(0.05)
open(os.path.join(d, "runner-started"), "w").close()
while True:
    time.sleep(1)
`;

/**
 * A runner in the shape of the pinned OSWorld runner (#1158 round-3 review): a main process
 * with SIGINT and SIGTERM handlers only (terminate the workers, wait 1 s, SIGKILL the rest,
 * exit 0), a multiprocessing Manager and one daemon worker. The worker builds the repo's own
 * Session (src/osworld-route/myco_claude_code_agent.py, unchanged) around the stub claude, so
 * claude runs in a session of its own, outside the runner's group and the register. With
 * STUB_GATE set the worker waits at the gate (at-gate, go) just before it builds the Session.
 */
const SESSION_RUNNER_PY = `import multiprocessing, os, signal, sys, tempfile, time
sys.path.insert(0, os.environ["STUB_AGENT_DIR"])

def note(d, name, value=""):
    path = os.path.join(d, name)
    with open(path + ".tmp", "w") as f:
        f.write(value)
    os.rename(path + ".tmp", path)

def worker(d):
    from myco_claude_code_agent import Session
    note(d, "worker.pid", str(os.getpid()))
    if os.environ.get("STUB_GATE"):
        note(d, "at-gate")
        while not os.path.exists(os.path.join(d, "go")):
            time.sleep(0.005)
    relay = os.path.join(tempfile.mkdtemp(prefix="r1s-"), "relay.sock")
    session = Session([sys.executable, "-I", os.path.join(d, "claude.py"), d], dict(os.environ),
                      d, relay, os.path.join(d, "claude.stderr"))
    note(d, "claude.pid", str(session.proc.pid))
    while not os.path.exists(os.path.join(d, "claude-child.pid")):
        time.sleep(0.005)
    note(d, "runner-started")
    while True:
        session.next_event(1)

workers = []

def stop(signum, frame):
    for p in workers:
        p.terminate()
    time.sleep(1)
    for p in workers:
        if p.is_alive():
            p.kill()
    sys.exit(0)

if __name__ == "__main__":
    d = sys.argv[2]
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    manager = multiprocessing.Manager()
    note(d, "manager.pid", str(manager._process.pid))
    note(d, "runner.pid", str(os.getpid()))
    note(d, "inner-bound.pid", str(os.getppid()))
    p = multiprocessing.Process(target=worker, args=(d,), daemon=True)
    p.start()
    workers.append(p)
    while True:
        time.sleep(1)
`;

/**
 * The pinned runner's shape again (#1166), with no agent session open: the worker calls the
 * fleet provider's own `_docker_copy` (STUB_FLEET_DIR, the repo's by default), unchanged,
 * against the hung stub docker (DOCKER_HUNG), as a setup-time guest read would. docker cp runs
 * in a session of its own and dies with the worker's SIGTERM only if the driver can find it.
 * With STUB_GATE set the worker waits at the gate just before the copy.
 */
const DOCKER_RUNNER_PY = `import multiprocessing, os, signal, sys, time
d = sys.argv[2]
pkgs = os.path.join(d, "pkgs")
sys.path[:0] = [pkgs, os.environ["STUB_FLEET_DIR"]]

def note(name, value=""):
    path = os.path.join(d, name)
    with open(path + ".tmp", "w") as f:
        f.write(value)
    os.rename(path + ".tmp", path)

def worker():
    import myco_fleet_provider
    note("worker.pid", str(os.getpid()))
    if os.environ.get("STUB_GATE"):
        note("at-gate")
        while not os.path.exists(os.path.join(d, "go")):
            time.sleep(0.005)
    myco_fleet_provider._docker_copy(["cp", "desktop:/x", "-"], 1 << 20)
    while True:
        time.sleep(1)

workers = []

def stop(signum, frame):
    for p in workers:
        p.terminate()
    time.sleep(1)
    for p in workers:
        if p.is_alive():
            p.kill()
    sys.exit(0)

if __name__ == "__main__":
    os.makedirs(os.path.join(pkgs, "desktop_env", "providers"), exist_ok=True)
    for name, text in (
        ("__init__.py", ""),
        ("providers/__init__.py", ""),
        ("providers/base.py", "class Provider:\\n    def __init__(self, region=None):\\n        self.region = region\\nclass VMManager:\\n    pass\\n"),
    ):
        with open(os.path.join(pkgs, "desktop_env", name), "w") as f:
            f.write(text)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    manager = multiprocessing.Manager()
    note("manager.pid", str(manager._process.pid))
    note("runner.pid", str(os.getpid()))
    note("inner-bound.pid", str(os.getppid()))
    p = multiprocessing.Process(target=worker, daemon=True)
    p.start()
    workers.append(p)
    while not os.path.exists(os.path.join(d, "docker.pid")):
        time.sleep(0.005)
    note("runner-started")
    while True:
        time.sleep(1)
`;

/** A docker that records its pid and hangs, as one whose daemon never answers. */
const DOCKER_HUNG = `#!/bin/bash
echo $$ > "$STUB_DIR/docker.pid.tmp"
mv "$STUB_DIR/docker.pid.tmp" "$STUB_DIR/docker.pid"
exec sleep 60
`;

/** The stub claude: it and one child in its group each exit 0.5 s after SIGTERM. */
const CLAUDE_PY = `import os, signal, sys, time
d = sys.argv[1]
def slow(*_):
    time.sleep(0.5)
    os._exit(0)
signal.signal(signal.SIGTERM, slow)
if os.fork() == 0:
    with open(os.path.join(d, "claude-child.pid.tmp"), "w") as f:
        f.write(str(os.getpid()))
    os.rename(os.path.join(d, "claude-child.pid.tmp"), os.path.join(d, "claude-child.pid"))
while True:
    time.sleep(1)
`;

/** ps with one extra row, a descendant of the launcher that no signal can stop, while the
 * ghost file exists. */
const GHOST_PS = `#!/bin/bash
/bin/ps "$@" || exit $?
if [ "$*" = "-A -o pid=,ppid=,pgid=,stat=,lstart=" ] && [ -f "$STUB_DIR/ghost" ] && [ -f "$STUB_DIR/stub.pid" ]; then
  echo "99999999 $(cat "$STUB_DIR/stub.pid") 99999999 S Sun Dec  6 10:00:00 2026"
fi
`;

/**
 * ps that records each full-table read (one per driver scan) both before (`scans`) and after
 * (`scans-done`) running `/bin/ps`, and, while the hide file exists, leaves out the rows of the
 * process group it names. Recording both ends closes the window-gate race (#1189 N1 / #1182):
 * the gate opens only after `/bin/ps` has finished (`scans-done`), so that scan can never have
 * seen a process started after the gate; `inWindow` checks `scans`, so any next scan that has
 * even started `/bin/ps` counts as leaving the window.
 */
const SCAN_PS = `#!/bin/bash
if [ "$*" = "-A -o pid=,ppid=,pgid=,stat=,lstart=" ]; then
  echo scan >> "$STUB_DIR/scans"
  if [ -f "$STUB_DIR/hide" ]; then
    /bin/ps "$@" | awk -v g="$(cat "$STUB_DIR/hide")" '$3 != g'
    rc="\${PIPESTATUS[0]}"
  else
    /bin/ps "$@"
    rc=$?
  fi
  echo scan >> "$STUB_DIR/scans-done"
  exit "$rc"
fi
exec /bin/ps "$@"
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
  env?: Record<string, string>;
  /** The stamp the stub launcher writes; null writes none. */
  stamp?: string | null;
  /** The desktop ledger (myco-fleet-desktops.jsonl) the stub launcher writes; none by default. */
  ledger?: string;
  /** Replaces the real stamp check in the fake checkout (a mutant). */
  stampCheck?: string;
  /** Replaces the real scripts/r1-trial-procs.py in the fake checkout (a mutant). */
  procs?: string;
  /** Replaces the real scripts/r1-runner-bound.mjs in the fake checkout (a mutant). */
  bound?: string;
}

/** Every pid file a stub may write, for the cases' survivor checks and for cleanup. */
const PID_NAMES = [
  "stub",
  "inner-bound",
  "runner",
  "grandchild",
  "orphan",
  "manager",
  "worker",
  "claude",
  "claude-child",
  "docker",
];

/** Every fixture made by the running test, so afterEach can stop what a failed case left. */
const made: Fixture[] = [];
/** Drivers started with spawn by the running test, each the leader of its own group. */
const drivers: ChildProcess[] = [];
/** Temp directories made by the running test (fixtures and mutants), removed after it. */
const scratch: string[] = [];

function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const dir = scratchDir("myco-r1-drive-");
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const myco = join(dir, "myco");
  const osworld = join(dir, "osworld");
  const results = join(dir, "results");
  for (const d of [bin, stub, join(myco, "scripts"), join(myco, "node_modules/.bin"), osworld])
    mkdirSync(d, { recursive: true });
  const exe = (path: string, body: string) => writeFileSync(path, body, { mode: 0o755 });
  exe(join(bin, "docker"), '#!/bin/bash\necho "$@" >> "$STUB_DIR/docker-calls"\nexit 1\n');
  exe(
    join(bin, "df"),
    '#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\nfree=$FAKE_DF_FREE_KIB\necho "fake 99999999 1 $free 1% /"\n',
  );
  symlinkSync(join(ROOT, "scripts/vm-lock.sh"), join(myco, "scripts/vm-lock.sh"));
  if (opts.bound) writeFileSync(join(myco, "scripts/r1-runner-bound.mjs"), opts.bound);
  else
    symlinkSync(
      join(ROOT, "scripts/r1-runner-bound.mjs"),
      join(myco, "scripts/r1-runner-bound.mjs"),
    );
  if (opts.procs) writeFileSync(join(myco, "scripts/r1-trial-procs.py"), opts.procs);
  else
    symlinkSync(join(ROOT, "scripts/r1-trial-procs.py"), join(myco, "scripts/r1-trial-procs.py"));
  if (opts.stampCheck) writeFileSync(join(myco, "scripts/r1-stamp-check.ts"), opts.stampCheck);
  else symlinkSync(STAMP_CHECK, join(myco, "scripts/r1-stamp-check.ts"));
  writeFileSync(join(myco, "scripts/r1-launch.ts"), "// stub: never run\n");
  exe(join(myco, "node_modules/.bin/tsx"), STUB_TSX);
  writeFileSync(join(stub, "runner.py"), RUNNER_PY);
  writeFileSync(join(stub, "session_runner.py"), SESSION_RUNNER_PY);
  writeFileSync(join(stub, "claude.py"), CLAUDE_PY);
  writeFileSync(join(stub, "docker_runner.py"), DOCKER_RUNNER_PY);
  const stamp = opts.stamp === undefined ? stampJson() : opts.stamp;
  if (stamp !== null) writeFileSync(join(stub, "stamp.json"), stamp);
  if (opts.ledger !== undefined) writeFileSync(join(stub, "ledger.jsonl"), opts.ledger);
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
    STUB_AGENT_DIR: join(ROOT, "src/osworld-route"),
    STUB_FLEET_DIR: join(ROOT, "src/benchmark/upstream/fleet"),
    REAL_TSX,
    MYCO_VM_LOCK_PATH: lock,
    FAKE_DF_FREE_KIB: String(50 * 1024 * 1024),
    // The Python worker's relay socket dir (r1s-*) and multiprocessing dirs (pymp-*) go under
    // TMPDIR: a short dir the temp helper and leak guard remove, not the system /tmp (#1182).
    TMPDIR: socketTempDir("mrd-"),
    ...opts.env,
  };
  const args = [osworld, myco, python, IMAGE, TASK, ARM, PREFIX, results, claude, GATE];
  const f = { dir, bin, stub, lock, myco, osworld, python, claude, results, env, args };
  made.push(f);
  return f;
}

/**
 * Stops whatever a case left: its drivers' groups, the stub processes it recorded, the members
 * of the groups in its trial register (moments after the case, so no id has been reused), and
 * the ghost file a keeper waits on. A green case leaves nothing; this matters when one fails.
 */
function stopLeftovers(): void {
  const kill = (target: number) => {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  for (const d of drivers.splice(0)) if (d.pid && d.exitCode === null) kill(-d.pid);
  const table = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" }).stdout;
  for (const f of made.splice(0)) {
    rmSync(join(f.stub, "ghost"), { force: true });
    for (const n of PID_NAMES) {
      const path = join(f.stub, `${n}.pid`);
      const pid = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
      if (pid > 1) kill(pid);
    }
    const register = join(f.results, "drive-logs", RUN_ID, "trial-groups");
    const groups = new Set(
      existsSync(register)
        ? readFileSync(register, "utf8")
            .split(/\s+/)
            .filter((w) => /^\d+$/.test(w))
            .map(Number)
        : [],
    );
    for (const line of table.split("\n")) {
      const [pid, pgid] = line.trim().split(/\s+/).map(Number);
      if (pid && pgid && groups.has(pgid)) kill(pid);
    }
  }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}
afterEach(stopLeftovers);

function drive(f: Fixture, driver = DRIVER, env: Record<string, string> = {}, bash = "bash") {
  return spawnSync(bash, [driver, ...f.args], {
    encoding: "utf8",
    timeout: 90_000,
    env: { ...f.env, ...env },
  });
}

function calls(f: Fixture): string[][] {
  const path = join(f.stub, "calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("--- call\n")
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

function expectedArgv(f: Fixture): string[] {
  return [
    join(f.myco, "scripts/r1-launch.ts"),
    "--osworld",
    f.osworld,
    "--results-root",
    f.results,
    "--run-prefix",
    PREFIX,
    "--task",
    TASK,
    "--arm",
    ARM,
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
    IMAGE,
    "--claude",
    f.claude,
    "--python",
    f.python,
    "--gate-cmd",
    GATE,
  ];
}

function recordLine(seconds: number, exit: number, sha: string, suffix = ""): string {
  return `- run ${RUN_ID}, task ${TASK}, arm ${ARM}: turn-timeout ${seconds} s (explicit), launch exit ${exit}, stamp sha256 ${sha}${suffix}\n`;
}

/** Case 1's check: the exact launcher argv, explicit budget and turn timeout, no --plumbing. */
function launchesWithExactArgv(driver: string): boolean {
  const f = fixture();
  const r = drive(f, driver);
  const c = calls(f);
  return (
    r.status === 0 &&
    c.length === 1 &&
    JSON.stringify(c[0]) === JSON.stringify(expectedArgv(f)) &&
    !(c[0] ?? []).includes("--plumbing")
  );
}

/** Case 2's check: the line's turn timeout is the stamp's (77), not the driver's own 100. */
function recordsTurnTimeoutFromStamp(driver: string): boolean {
  const tt = { turnTimeout: { seconds: 77, source: "explicit" } };
  const f = fixture({ stamp: stampJson(tt) });
  const r = drive(f, driver);
  return r.status === 0 && record(f) === recordLine(77, 0, shaOf(tt));
}

/** The RECORD.md line for an ordinary trial: exactly one line, values from the stamp. */
function recordsExactLine(driver: string): boolean {
  const f = fixture();
  const r = drive(f, driver);
  return r.status === 0 && record(f) === recordLine(100, 0, shaOf());
}

/**
 * B2's check: a stamp written as defaulted, then edited to explicit with the old digest, is
 * refused with STAMP_DIGEST_MISMATCH (25) and gets no line.
 */
function refusesEditedStamp(stampCheck?: string): boolean {
  const written = stampFields({ turnTimeout: { seconds: 100, source: "defaulted" } });
  const edited = { ...written, turnTimeout: { seconds: 100, source: "explicit" } };
  const f = fixture({ stamp: `${JSON.stringify(edited)}\n`, stampCheck });
  const r = drive(f);
  return r.status === 25 && r.stderr.includes("REFUSED: STAMP_DIGEST_MISMATCH") && !record(f);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(path: string, ms = 30_000, every = 50): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(every);
  }
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((res) => child.on("exit", (code, signal) => res({ code, signal })));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0; it holds nothing.
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && !r.stdout.includes("Z");
}

const readPid = (f: Fixture, name: string) =>
  Number(readFileSync(join(f.stub, `${name}.pid`), "utf8"));

/**
 * What a case does once the runner is up. A bare signal goes to the driver alone. The others
 * reproduce the round-2 window (B1a): the stub launcher waits at a gate until a driver scan has
 * just read the process table, then starts the inner bound and the runner, and `afterMs` after
 * the runner is up the case sends `group` to the driver's whole process group (a closed
 * terminal), SIGKILLs the launcher, or makes progress.log read-only and then SIGKILLs the
 * launcher (so the driver's next log line fails under set -e). `inWindow` then says whether the
 * action landed before the driver's next scan, i.e. while no scan had yet seen the runner.
 */
type Action =
  | NodeJS.Signals
  | null
  | { group: NodeJS.Signals; afterMs: number; orphanWorker?: boolean }
  | { killLauncher: true; afterMs: number; readOnlyLog?: boolean };

const scanCount = (f: Fixture, file: "scans" | "scans-done" = "scans-done") => {
  const path = join(f.stub, file);
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").length - 1 : 0;
};

/**
 * Runs the driver (the leader of its own process group) with a stub runner under the real
 * bound, acts once the runner is up, and polls until it exits: every poll checks the lock first
 * and the stub processes second, so a poll that sees the lock free and a stub alive proves the
 * lock was free while the stub lived.
 */
async function runWithRunner(
  mode: "ignore" | "slow" | "orphan" | "session" | "docker",
  action: Action,
  env: Record<string, string>,
  driver = DRIVER,
  procs?: string,
  bound?: string,
) {
  const aligned = action !== null && typeof action === "object";
  const f = fixture({
    env: { STUB_RUNNER: mode, ...(aligned ? { STUB_GATE: "1" } : {}), ...env },
    procs,
    bound,
  });
  writeFileSync(join(f.bin, "ps"), SCAN_PS, { mode: 0o755 });
  if (mode === "docker") writeFileSync(join(f.bin, "docker"), DOCKER_HUNG, { mode: 0o755 });
  const child = spawn("bash", [driver, ...f.args], {
    env: f.env,
    stdio: "ignore",
    detached: true,
  });
  drivers.push(child);
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  let inWindow = true;
  let afterScan = 0;
  if (aligned) {
    await waitFor(join(f.stub, "at-gate"), 30_000, 5);
    const before = scanCount(f, "scans-done");
    // Scans are a second apart; under load one python start can take far longer (#1166).
    const until = Date.now() + 30_000;
    while (scanCount(f, "scans-done") === before) {
      if (Date.now() > until) throw new Error("the driver never scanned");
      await sleep(5);
    }
    afterScan = scanCount(f, "scans");
    writeFileSync(join(f.stub, "go"), "");
  }
  await waitFor(join(f.stub, "runner-started"), 30_000, aligned ? 5 : 50);
  const names = {
    ignore: ["grandchild"],
    slow: ["grandchild"],
    orphan: ["orphan"],
    session: ["manager", "worker", "claude", "claude-child"],
    docker: ["manager", "worker", "docker"],
  }[mode];
  const pids = ["stub", "inner-bound", "runner", ...names].map((n) => readPid(f, n));
  if (mode !== "orphan") expect(lockFree(f.lock)).toBe(false);
  if (typeof action === "string") child.kill(action);
  else if (action !== null) {
    await sleep(action.afterMs);
    if ("group" in action) {
      // #1189 N1 / #1182: on a loaded runner, the driver's reap() scan on SIGHUP/SIGINT can run
      // before outer-bound -> inner-bound -> runner -> worker.terminate() finishes killing the
      // worker. While the worker is still live, reap() finds an unregistered docker cp via
      // worker's ppid instead of the register (making the unregistered-docker mutant fail
      // `escaped(r)` in runs 48077629011 and 48078564324). Stopping the worker first (still
      // inside the scan window, verified by `inWindow` below) guarantees docker cp is already
      // orphaned before the group signal arrives, so only the register can stop it.
      if (action.orphanWorker) {
        const workerPid = readPid(f, "worker");
        const dockerPid = readPid(f, "docker");
        process.kill(workerPid, "SIGKILL");
        const reparentedUntil = Date.now() + 500;
        while (Date.now() < reparentedUntil) {
          const ppid = spawnSync("ps", ["-o", "ppid=", "-p", String(dockerPid)], {
            encoding: "utf8",
          }).stdout.trim();
          if (ppid !== "" && ppid !== String(workerPid)) break;
          await sleep(5);
        }
      }
      process.kill(-(child.pid as number), action.group);
    } else {
      if (action.readOnlyLog)
        chmodSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), 0o444);
      process.kill(readPid(f, "stub"), "SIGKILL");
    }
    inWindow = scanCount(f, "scans") === afterScan;
  }
  let violations = 0;
  let polls = 0;
  while (!done) {
    const free = lockFree(f.lock);
    if (free && pids.some(alive)) violations++;
    polls++;
    await sleep(50);
  }
  const { code } = await exit;
  const survivors = pids.filter(alive);
  // #1241: a survivor can finish exiting between alive() and this cleanup kill (macOS CI, the
  // SIGQUIT mutant case). It was alive after the driver exited, so it stays a survivor; ESRCH
  // here only means it is gone now. Any other kill error still fails the case.
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  }
  const progress = readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
  return { f, code, violations, polls, survivors, inWindow, progress, freeAfter: lockFree(f.lock) };
}

/**
 * runWithRunner for a case whose action must land in the window (before the next driver scan).
 * On a loaded machine the action can miss it (#1166: a 600 ms SIGQUIT case once landed after a
 * scan on macOS CI), and the case would then test something else; the attempt is retried, at
 * most 3 times in all. A missed attempt must still leave no survivor and never free the lock
 * early. The last attempt is returned whatever its window, so a case that never lands fails.
 */
async function runInWindow(...args: Parameters<typeof runWithRunner>) {
  for (let attempt = 1; ; attempt++) {
    const r = await runWithRunner(...args);
    if (r.inWindow || attempt === 3) return r;
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
  }
}

/**
 * runInWindow for a MUTANT case (#1189 N1): retried until the action lands in the window, at most
 * 3 times in all. Unlike runInWindow, a missed attempt is not held to "no survivor": under a
 * mutant the trial may escape either way. The last attempt is returned whatever its window, and
 * every caller still asserts the window and the mutant's effect on it, so a mutant that stops
 * showing, or a case that never lands, still fails.
 */
async function mutantInWindow(...args: Parameters<typeof runWithRunner>) {
  let r = await runWithRunner(...args);
  for (let attempt = 2; !r.inWindow && attempt <= 3; attempt++) r = await runWithRunner(...args);
  return r;
}

const registerOf = (f: Fixture) => join(f.results, "drive-logs", RUN_ID, "trial-groups");

/** A child that records the first signal it receives (by name) and exits 0. */
const RELAY_CHILD_PY = `import os, signal, sys, time
d = sys.argv[1]
def got(signum, frame):
    with open(os.path.join(d, "got"), "w") as f:
        f.write(signal.Signals(signum).name)
    os._exit(0)
for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT):
    signal.signal(s, got)
with open(os.path.join(d, "child.pid.tmp"), "w") as f:
    f.write(str(os.getpid()))
os.rename(os.path.join(d, "child.pid.tmp"), os.path.join(d, "child.pid"))
while True:
    time.sleep(1)
`;

/**
 * #1166: the fleet provider's `_docker_copy` (from `fleetDir`, the repo's by default) run once
 * with MYCO_R1_TRIAL_GROUPS naming a register (made read-only when `readOnly`), against a
 * docker that records its pid and its process group and prints "archive". Returns the copy's
 * code and output, what docker recorded ("" when it never ran) and the register's contents.
 */
function copyUnderRegister(
  readOnly: boolean,
  fleetDir = join(ROOT, "src/benchmark/upstream/fleet"),
) {
  const dir = scratchDir("myco-r1-drive-copy-");
  const bin = join(dir, "bin");
  const providers = join(dir, "pkgs", "desktop_env", "providers");
  mkdirSync(bin);
  mkdirSync(providers, { recursive: true });
  writeFileSync(join(dir, "pkgs", "desktop_env", "__init__.py"), "");
  writeFileSync(join(providers, "__init__.py"), "");
  writeFileSync(
    join(providers, "base.py"),
    "class Provider:\n    def __init__(self, region=None):\n        self.region = region\nclass VMManager:\n    pass\n",
  );
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash\necho "$$ $(ps -o pgid= -p $$ | tr -d ' ')" > "${dir}/docker-ran"\nprintf archive\n`,
    { mode: 0o755 },
  );
  const register = join(dir, "trial-groups");
  writeFileSync(register, "");
  if (readOnly) chmodSync(register, 0o444);
  const r = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      "import sys\nsys.path[:0] = sys.argv[1:3]\nimport myco_fleet_provider as fp\ncode, out, err = fp._docker_copy(['cp', 'desktop:/x', '-'], 1000)\nprint(code, (out or b'').decode())",
      join(dir, "pkgs"),
      fleetDir,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
        HOME: dir,
        MYCO_R1_TRIAL_GROUPS: register,
      },
    },
  );
  const ran = join(dir, "docker-ran");
  return {
    status: r.status,
    stdout: r.stdout.trim(),
    docker: existsSync(ran) ? readFileSync(ran, "utf8").trim() : "",
    register: readFileSync(register, "utf8"),
  };
}

/**
 * #1166: `signal` sent to a bound alone (scripts/r1-runner-bound.mjs, or `bound`, a mutant's
 * text), with no register. Returns the signal its child received ("" for none), and whether
 * the child outlived the bound (then it is killed here).
 */
async function boundRelay(signal: NodeJS.Signals, bound?: string) {
  const dir = scratchDir("myco-r1-drive-bound-");
  writeFileSync(join(dir, "child.py"), RELAY_CHILD_PY);
  let path = join(ROOT, "scripts/r1-runner-bound.mjs");
  if (bound) {
    path = join(dir, "bound.mjs");
    writeFileSync(path, bound);
  }
  const env = { ...process.env };
  delete env.MYCO_R1_TRIAL_GROUPS;
  const child = spawn(process.execPath, [path, "60", "1", "python3", "-I", "child.py", dir], {
    cwd: dir,
    env,
    stdio: "ignore",
    detached: true,
  });
  drivers.push(child);
  const exit = exited(child);
  await waitFor(join(dir, "child.pid"), 30_000, 10);
  child.kill(signal);
  const { code } = await exit;
  const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
  await sleep(300);
  const childAlive = alive(pid);
  if (childAlive) process.kill(pid, "SIGKILL");
  const got = existsSync(join(dir, "got")) ? readFileSync(join(dir, "got"), "utf8") : "";
  return { code, got, childAlive };
}

/**
 * The shim fails closed: the register is made read-only while the launcher waits at its gate,
 * after the outer bound's group was registered and before the inner bound starts the runner.
 * The runner must never start; the trial ends with the shim's 127 and its line. A shim that
 * started the runner anyway would run it to the 5 s wall cap.
 */
async function shimRefusal(bound?: string) {
  const f = fixture({
    env: {
      STUB_RUNNER: "slow",
      STUB_GATE: "1",
      MYCO_R1_DRIVE_WALL_CAP_S: "5",
      MYCO_R1_DRIVE_KILL_GRACE_S: "1",
    },
    bound,
  });
  const child = spawn("bash", [DRIVER, ...f.args], { env: f.env, stdio: "ignore", detached: true });
  drivers.push(child);
  const exit = exited(child);
  await waitFor(join(f.stub, "at-gate"), 30_000, 5);
  chmodSync(registerOf(f), 0o444);
  writeFileSync(join(f.stub, "go"), "");
  const { code } = await exit;
  return {
    f,
    code,
    runnerRan: existsSync(join(f.stub, "runner.pid")),
    freeAfter: lockFree(f.lock),
  };
}

/**
 * Retirement: a decoy process group outside the trial, whose id is written into the register
 * while ps hides it (so the driver finds that registered group empty, as after its last member
 * died), and shown again afterwards, as a reused id would be. A retired group is never
 * signalled, so the decoy must outlive the trial.
 */
async function retirement(procs?: string) {
  const f = fixture({ env: { STUB_SLEEP: "8" }, procs });
  writeFileSync(join(f.bin, "ps"), SCAN_PS, { mode: 0o755 });
  const decoy = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  drivers.push(decoy);
  const child = spawn("bash", [DRIVER, ...f.args], { env: f.env, stdio: "ignore", detached: true });
  drivers.push(child);
  const exit = exited(child);
  const until = Date.now() + 30_000;
  while (!existsSync(registerOf(f)) || readFileSync(registerOf(f), "utf8").trim() === "") {
    if (Date.now() > until) throw new Error("the outer bound never registered its group");
    await sleep(20);
  }
  writeFileSync(join(f.stub, "hide"), String(decoy.pid));
  appendFileSync(registerOf(f), `${decoy.pid}\n`);
  // The second scan after the append read the register after the append, with the decoy hidden.
  const seen = scanCount(f) + 2;
  while (scanCount(f) < seen) {
    if (Date.now() > until) throw new Error("the driver stopped scanning");
    await sleep(20);
  }
  rmSync(join(f.stub, "hide"));
  const { code } = await exit;
  const decoyAlive = alive(decoy.pid as number);
  decoy.kill("SIGKILL");
  return { f, code, decoyAlive };
}

describe("r1-evidence-drive.sh launch", SLOW, () => {
  it("1. calls the launcher once with --max-steps 32, --task-timeout 100, --turn-timeout 100 and no --plumbing", () => {
    expect(launchesWithExactArgv(DRIVER)).toBe(true);
  });

  it("never calls docker", () => {
    const f = fixture();
    expect(drive(f).status).toBe(0);
    expect(existsSync(join(f.stub, "docker-calls"))).toBe(false);
  });
});

describe("r1-evidence-drive.sh RECORD.md", SLOW, () => {
  it("2. appends exactly one line read from the stamp", () => {
    expect(recordsExactLine(DRIVER)).toBe(true);
  });

  it("2. takes the turn timeout from the stamp, not from the driver's option", () => {
    expect(recordsTurnTimeoutFromStamp(DRIVER)).toBe(true);
  });

  it("records a failed launch with its exit code and appends to an existing record", () => {
    const f = fixture({ env: { STUB_EXIT: "1" } });
    mkdirSync(f.results);
    writeFileSync(join(f.results, "RECORD.md"), "# record\n");
    expect(drive(f).status).toBe(1);
    expect(record(f)).toBe(`# record\n${recordLine(100, 1, shaOf())}`);
  });

  it("B2. refuses a stamp edited after launch (defaulted -> explicit, old digest): exit 25, no line", () => {
    expect(refusesEditedStamp()).toBe(true);
  });

  const tt = (seconds: unknown, source = "explicit") =>
    stampJson({ turnTimeout: { seconds, source } });
  const badDigest = stampJson().replace(/"sha256":"[0-9a-f]{64}"/, `"sha256":"${"a".repeat(64)}"`);
  it.each([
    ["a missing stamp", 20, "STAMP_MISSING", null],
    ["an unparseable stamp", 21, "STAMP_UNPARSEABLE", '{"runId": '],
    ["a JSON array", 21, "STAMP_UNPARSEABLE", "[]\n"],
    ["no turnTimeout", 22, "TURN_TIMEOUT_MISSING", stampJson({ turnTimeout: undefined })],
    ["a defaulted turnTimeout", 23, "TURN_TIMEOUT_NOT_EXPLICIT", tt(100, "defaulted")],
    ["another run", 24, "STAMP_MISMATCH", stampJson({ runId: `other-${TASK}` })],
    ["another task", 24, "STAMP_MISMATCH", stampJson({ taskId: "aaaa1111" })],
    ["another arm", 24, "STAMP_MISMATCH", stampJson({ arm: "no-gate" })],
    ["a digest that does not verify", 25, "STAMP_DIGEST_MISMATCH", badDigest],
    ["another schema", 26, "STAMP_INVALID", stampJson({ schema: "not-a-run-stamp" })],
    ["no route digest", 26, "STAMP_INVALID", stampJson({ routeSha256: undefined })],
    [
      "no recordingUpdate (#1177)",
      29,
      "RECORDING_UPDATE_NOT_OFF",
      stampJson({ recordingUpdate: undefined }),
    ],
    [
      "recordingUpdate auto (#1177)",
      29,
      "RECORDING_UPDATE_NOT_OFF",
      stampJson({ recordingUpdate: "auto" }),
    ],
    [
      "no runnerImageDigest (#1198 round 2)",
      33,
      "RUNNER_IMAGE_DIGEST_NOT_REGISTERED",
      stampJson({ runnerImageDigest: undefined }),
    ],
    [
      "a runner image digest that is not v7's registered one (#1198 round 2)",
      33,
      "RUNNER_IMAGE_DIGEST_NOT_REGISTERED",
      stampJson({ runnerImageDigest: `sha256:${"e".repeat(64)}` }),
    ],
    ["a turn timeout above 100 s", 27, "TURN_TIMEOUT_OUT_OF_RANGE", tt(500)],
    ["a fractional turn timeout", 27, "TURN_TIMEOUT_OUT_OF_RANGE", tt(2.5)],
    ["a zero turn timeout", 27, "TURN_TIMEOUT_OUT_OF_RANGE", tt(0)],
    ["a string turn timeout", 27, "TURN_TIMEOUT_OUT_OF_RANGE", tt("100")],
    [
      "an infinite turn timeout",
      21,
      "STAMP_UNPARSEABLE",
      stampJson().replace('"seconds":100', '"seconds":Infinity'),
    ],
  ])("3. refuses %s with exit %i (%s) and writes no line", (_name, status, code, stamp) => {
    const f = fixture({ stamp });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(status);
    expect(r.stderr).toContain(`REFUSED: ${code}`);
    expect(record(f)).toBeNull();
    expect(calls(f)).toHaveLength(1);
    expect(lockFree(f.lock)).toBe(true);
  });

  /** A desktop ledger line for this trial's stamp on `imageDigest` (#1186, exit 30). */
  const ledgerLine = (imageDigest: string) =>
    `${JSON.stringify({ schema: "myco.fleet.desktop/1", imageDigest, stampSha256: shaOf() })}\n`;
  const registeredDigest = (
    JSON.parse(readFileSync(join(ROOT, R1_CURRENT_PREREG), "utf8")) as {
      harness: { provider: { imageDigest: string } };
    }
  ).harness.provider.imageDigest;

  it("#1186: a desktop ledger on another image digest exits 30 through the driver: its REFUSED record lands after the sweep, no RECORD.md line, the lock freed after", () => {
    const other = `sha256:${"c".repeat(64)}`;
    expect(other).not.toBe(registeredDigest);
    const f = fixture({ ledger: ledgerLine(registeredDigest) + ledgerLine(other) });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(30);
    expect(r.stderr).toContain("REFUSED: IMAGE_DIGEST_NOT_REGISTERED");
    // The refusal is the trial's record: no RECORD.md line, one launch, the lock free after.
    expect(record(f)).toBeNull();
    expect(calls(f)).toHaveLength(1);
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(lockFree(f.lock)).toBe(true);
    // Its progress line comes after the sweep found no trial process left.
    const progress = readFileSync(join(f.results, "drive-logs", RUN_ID, "progress.log"), "utf8");
    const gone = progress.indexOf("TRIAL_PROCESSES_GONE");
    const refusedAt = progress.indexOf("REFUSED IMAGE_DIGEST_NOT_REGISTERED");
    expect(gone, progress).toBeGreaterThan(-1);
    expect(refusedAt, progress).toBeGreaterThan(gone);
    expect(progress.slice(refusedAt)).not.toContain("RECORDED");
    // Lead ruling 2026-12-08 07:18Z: the scorecard/analysis counts REFUSED from progress.log.
    expect(readDriverRefusals(f.results)).toEqual({
      total: 1,
      byCode: { IMAGE_DIGEST_NOT_REGISTERED: 1 },
      refusals: [expect.objectContaining({ runId: RUN_ID, code: "IMAGE_DIGEST_NOT_REGISTERED" })],
    });
  });

  it("#1186: a desktop ledger on the registered digest is accepted through the driver and recorded", () => {
    const f = fixture({ ledger: ledgerLine(registeredDigest) });
    expect(drive(f).status).toBe(0);
    expect(record(f)).toBe(recordLine(100, 0, shaOf()));
    expect(lockFree(f.lock)).toBe(true);
    expect(readDriverRefusals(f.results)).toEqual({ total: 0, byCode: {}, refusals: [] });
  });
});

describe("r1-evidence-drive.sh lock and exit paths", SLOW, () => {
  it("4. holds the lock during the launch and frees it after success", () => {
    const f = fixture();
    expect(drive(f).status).toBe(0);
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(lockFree(f.lock)).toBe(true);
  });

  it("4, 5. frees the lock after a launcher failure and never relaunches", () => {
    const f = fixture({ env: { STUB_EXIT: "1" } });
    expect(drive(f).status).toBe(1);
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(calls(f)).toHaveLength(1);
    expect(lockFree(f.lock)).toBe(true);
  });

  it("4, 5. stops a plain launch at the wall cap, records exit 124, frees the lock, no relaunch", () => {
    const f = fixture({
      env: { STUB_SLEEP: "30", MYCO_R1_DRIVE_WALL_CAP_S: "1", MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
    });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(124);
    expect(calls(f)).toHaveLength(1);
    expect(record(f)).toBe(
      recordLine(100, 124, shaOf(), ", wall cap override 1 s, kill grace override 1 s"),
    );
    expect(alive(readPid(f, "stub"))).toBe(false);
    expect(lockFree(f.lock)).toBe(true);
  });

  // B1: the runner is in its own session under the real bound, a group below the launcher.
  // "ignore" survives every SIGTERM and must be SIGKILLed; "slow" needs 6 s inside the grace,
  // which is 30 s so a loaded machine still fits the 6 s (#1166; a passing case waits only 6 s).
  it.each([
    ["ignore", "SIGTERM", 143, "1"],
    ["ignore", "SIGHUP", 129, "1"],
    ["ignore", "SIGINT", 130, "1"],
    ["slow", "SIGTERM", 143, "30"],
    ["slow", "SIGHUP", 129, "30"],
    ["slow", "SIGINT", 130, "30"],
  ] as const)(
    "B1. %s runner, %s: exits %i, no stub process survives, the lock is held until the last is gone",
    async (mode, signal, status, grace) => {
      const r = await runWithRunner(mode, signal, { MYCO_R1_DRIVE_KILL_GRACE_S: grace });
      expect(r.code).toBe(status);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.polls).toBeGreaterThan(5);
      expect(r.freeAfter).toBe(true);
      expect(record(r.f)).toBeNull();
      expect(calls(r.f)).toHaveLength(1);
      if (mode === "slow") {
        // The runner's own shutdown ran to the end inside the grace.
        expect(
          readFileSync(join(r.f.results, "drive-logs", RUN_ID, "progress.log"), "utf8"),
        ).not.toContain("SIGKILL");
      }
    },
  );

  it.each([
    ["ignore", "1"],
    ["slow", "30"],
  ] as const)(
    "B1. %s runner at the wall cap: exits 124 with a line, no stub process survives, lock held until the last is gone",
    async (mode, grace) => {
      const r = await runWithRunner(mode, null, {
        MYCO_R1_DRIVE_WALL_CAP_S: "3",
        MYCO_R1_DRIVE_KILL_GRACE_S: grace,
      });
      expect(r.code).toBe(124);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(true);
      expect(record(r.f)).toBe(
        recordLine(100, 124, shaOf(), `, wall cap override 3 s, kill grace override ${grace} s`),
      );
      expect(calls(r.f)).toHaveLength(1);
    },
  );

  it("B1b. an orphan left in the runner's group after its parent exited is found, killed, and holds the lock until it is gone", async () => {
    const r = await runWithRunner("orphan", null, { MYCO_R1_DRIVE_KILL_GRACE_S: "1" });
    expect(r.code).toBe(0);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.polls).toBeGreaterThan(5);
    expect(r.freeAfter).toBe(true);
    // It ignores SIGTERM, so only the SIGKILL that followed the grace ended it.
    expect(r.progress).toContain("TRIAL_STOP SIGKILL");
    expect(record(r.f)).toBe(recordLine(100, 0, shaOf(), ", kill grace override 1 s"));
  });

  // B1a: the launcher dies right after a driver scan, before any scan has seen the inner bound
  // or the runner. Only the registered groups find them.
  it.each([
    ["ignore", "1"],
    ["slow", "30"],
  ] as const)(
    "B1a. %s runner, launcher SIGKILLed 0.3 s after the runner started, before a scan saw it: no survivor, lock held until the last is gone",
    async (mode, grace) => {
      const r = await runInWindow(
        mode,
        { killLauncher: true, afterMs: 300 },
        { MYCO_R1_DRIVE_KILL_GRACE_S: grace },
      );
      expect(r.inWindow).toBe(true);
      expect(r.code).toBe(1);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(true);
      expect(r.progress).toContain("TRIAL_STOP SIGTERM");
      if (mode === "slow") expect(r.progress).not.toContain("SIGKILL");
      expect(record(r.f)).toBe(recordLine(100, 1, shaOf(), `, kill grace override ${grace} s`));
    },
  );

  it.each([
    ["slow", 100, "30"],
    ["slow", 300, "30"],
    ["slow", 600, "30"],
    ["ignore", 300, "1"],
  ] as const)(
    "B1a. %s runner, SIGHUP to the driver's whole group %i ms after the runner started: exits 129, no survivor, lock held until the last is gone",
    async (mode, afterMs, grace) => {
      const r = await runInWindow(
        mode,
        { group: "SIGHUP", afterMs },
        { MYCO_R1_DRIVE_KILL_GRACE_S: grace },
      );
      expect(r.inWindow).toBe(true);
      expect(r.code).toBe(129);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(true);
      expect(r.progress).toContain("TRIAL_STOP SIGTERM");
      if (mode === "slow") expect(r.progress).not.toContain("SIGKILL");
      expect(record(r.f)).toBeNull();
    },
  );

  it("B1a. a driver that fails under set -e after the launch still stops the trial before it frees the lock", async () => {
    const r = await runWithRunner(
      "ignore",
      { killLauncher: true, afterMs: 100, readOnlyLog: true },
      { MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
    );
    expect(r.code).toBe(1);
    expect(r.survivors).toEqual([]);
    expect(r.violations).toBe(0);
    expect(r.freeAfter).toBe(true);
    expect(record(r.f)).toBeNull();
  });

  // Round-3 review: the pinned runner's shape around the repo's own Session, whose claude runs
  // in a session of its own. A hangup or a quit to the driver's group, right after a scan and
  // before any scan saw claude, must still stop claude through Session's normal close.
  it.each([
    ["SIGHUP", 0, 129],
    ["SIGHUP", 100, 129],
    ["SIGHUP", 300, 129],
    ["SIGHUP", 600, 129],
    ["SIGQUIT", 0, 131],
    ["SIGQUIT", 300, 131],
    ["SIGQUIT", 600, 131],
  ] as const)(
    "signals. %s to the driver's whole group %i ms after the agent session started: exits %i, claude stopped, lock held until the last process is gone",
    async (signal, afterMs, status) => {
      const r = await runInWindow(
        "session",
        { group: signal, afterMs },
        { MYCO_R1_DRIVE_KILL_GRACE_S: "10" },
      );
      expect(r.inWindow).toBe(true);
      expect(r.code).toBe(status);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(true);
      expect(r.progress).toContain("INTERRUPTED");
      expect(record(r.f)).toBeNull();
    },
  );

  // #1166: the header's claim that nohup does not shield a hangup (only a new session does).
  // The stub launcher dies from the SIGTERM, so the bound reports 1; the real one under tsx
  // reports 143 (the #1165 round-1 verifier). Either way it is a launch exit with its line,
  // never the driver's own 129.
  it("signals. under nohup, SIGHUP to the driver's whole group stops the launch, recorded as a launch exit, not 129", async () => {
    const f = fixture({ env: { STUB_SLEEP: "60", MYCO_R1_DRIVE_KILL_GRACE_S: "1" } });
    const child = spawn("nohup", ["bash", DRIVER, ...f.args], {
      env: f.env,
      stdio: "ignore",
      detached: true,
    });
    drivers.push(child);
    const exit = exited(child);
    await waitFor(join(f.stub, "started"));
    process.kill(-(child.pid as number), "SIGHUP");
    const { code } = await exit;
    expect(code).toBe(1);
    expect(record(f)).toBe(recordLine(100, 1, shaOf(), ", kill grace override 1 s"));
    expect(calls(f)).toHaveLength(1);
    expect(lockFree(f.lock)).toBe(true);
  });

  // #1166: the translation itself, pinned on one bound with nothing else in the way.
  it.each([
    ["SIGHUP", "SIGTERM"],
    ["SIGQUIT", "SIGTERM"],
    ["SIGINT", "SIGINT"],
    ["SIGTERM", "SIGTERM"],
  ] as const)("signals. %s to a bound alone reaches its runner as %s", async (signal, seen) => {
    const r = await boundRelay(signal);
    expect(r.got).toBe(seen);
    expect(r.code).toBe(0);
    expect(r.childAlive).toBe(false);
  });

  it("docker. under the driver's register a docker cp leads its own group and registers it before docker runs", () => {
    const r = copyUnderRegister(false);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toBe("0 archive");
    const [pid, pgid] = r.docker.split(" ");
    expect(pgid).toBe(pid);
    expect(r.register).toBe(`${pid}\n`);
  });

  it("docker. a register it cannot write stops the copy before docker runs: code 127", () => {
    const r = copyUnderRegister(true);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toBe("127");
    expect(r.docker).toBe("");
  });

  // #1166, from the #1165 round-1 verifier: a docker cp in a session of its own, still running
  // when its worker dies, right after a scan and before any scan saw it. Its group is in the
  // register, so the sweep stops it before the lock is freed.
  it.each([
    ["SIGHUP", 129],
    ["SIGINT", 130],
  ] as const)(
    "docker. %s to the driver's whole group 100 ms after a hung docker cp started: exits %i, docker cp stopped, lock held until it is gone",
    async (signal, status) => {
      const r = await runInWindow(
        "docker",
        { group: signal, afterMs: 100, orphanWorker: true },
        { MYCO_R1_DRIVE_KILL_GRACE_S: "10" },
      );
      expect(r.inWindow).toBe(true);
      expect(r.code).toBe(status);
      expect(r.survivors).toEqual([]);
      expect(r.violations).toBe(0);
      expect(r.freeAfter).toBe(true);
      expect(readFileSync(registerOf(r.f), "utf8").split("\n")).toContain(
        String(readPid(r.f, "docker")),
      );
      expect(record(r.f)).toBeNull();
    },
  );

  it("B1. a shim that cannot register its group never starts the runner: exit 127 with its line", async () => {
    const r = await shimRefusal();
    expect(r.code).toBe(127);
    expect(r.runnerRan).toBe(false);
    expect(r.freeAfter).toBe(true);
    expect(record(r.f)).toBe(
      recordLine(100, 127, shaOf(), ", wall cap override 5 s, kill grace override 1 s"),
    );
  });

  it("B1. a registered group found empty is retired and never signalled, even when its id comes back", async () => {
    const r = await retirement();
    expect(r.code).toBe(0);
    expect(r.decoyAlive).toBe(true);
    expect(record(r.f)).toBe(recordLine(100, 0, shaOf()));
  });

  it("B1. a trial process that survives SIGKILL keeps the lock after the driver exits 125, until it is gone", async () => {
    const f = fixture({ env: { STUB_SLEEP: "2", MYCO_R1_DRIVE_KILL_GRACE_S: "1" } });
    writeFileSync(join(f.bin, "ps"), GHOST_PS, { mode: 0o755 });
    writeFileSync(join(f.stub, "ghost"), "");
    const r = drive(f);
    expect(r.status, r.stderr).toBe(125);
    expect(r.stdout).toContain("LOCK_KEPT");
    expect(record(f)).toBeNull();
    // The keeper still holds it although the driver is gone.
    await sleep(1500);
    expect(lockFree(f.lock)).toBe(false);
    rmSync(join(f.stub, "ghost"));
    const until = Date.now() + 15_000;
    while (!lockFree(f.lock)) {
      if (Date.now() > until) throw new Error("the keeper never released the lock");
      await sleep(200);
    }
  });

  it("4. refuses an existing run directory before the lock or the launch", () => {
    const f = fixture();
    mkdirSync(join(f.results, RUN_ID), { recursive: true });
    const r = drive(f);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("REFUSED: RUN_DIR_EXISTS");
    expect(existsSync(f.lock)).toBe(false);
    expect(calls(f)).toHaveLength(0);
    expect(record(f)).toBeNull();
  });

  it("refuses an existing driver log directory before the lock or the launch", () => {
    const f = fixture();
    mkdirSync(join(f.results, "drive-logs", RUN_ID), { recursive: true });
    const r = drive(f);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("REFUSED: OUTPUT_EXISTS");
    expect(existsSync(f.lock)).toBe(false);
    expect(calls(f)).toHaveLength(0);
  });

  it("refuses less than 10 GiB free before the lock or the launch", () => {
    const f = fixture({ env: { FAKE_DF_FREE_KIB: String(10 * 1024 * 1024 - 1) } });
    const r = drive(f);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("REFUSED: DISK_FLOOR");
    expect(existsSync(f.lock)).toBe(false);
    expect(calls(f)).toHaveLength(0);
  });

  it.each([
    ["1801", "WALL_CAP_ABOVE_DEFAULT"],
    ["2147484", "WALL_CAP_INVALID"],
    ["0", "WALL_CAP_INVALID"],
    ["01800", "WALL_CAP_INVALID"],
  ])("refuses a wall cap override of %s (%s) before the lock", (cap, code) => {
    const f = fixture({ env: { MYCO_R1_DRIVE_WALL_CAP_S: cap } });
    const r = drive(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`REFUSED: ${code}`);
    expect(existsSync(f.lock)).toBe(false);
    expect(calls(f)).toHaveLength(0);
  });

  it.each(["0", "61", "x"])("refuses a kill grace override of %s before the lock", (grace) => {
    const f = fixture({ env: { MYCO_R1_DRIVE_KILL_GRACE_S: grace } });
    const r = drive(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("REFUSED: KILL_GRACE_INVALID");
    expect(existsSync(f.lock)).toBe(false);
  });

  // B3a: the holder is a separate process, a sibling of the driver, never its ancestor (bash 5
  // execs the last command of a -c string, which made the old holder become the driver).
  const bashes = [
    ...new Map(
      ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]
        .filter((p) => existsSync(p))
        .map((p) => [realpathSync(p), p] as const),
    ).values(),
  ];
  it.each(bashes)(
    "B3. refuses a lock held by a sibling with exit 10, launches nothing and leaves the run id free (%s)",
    async (bash) => {
      const f = fixture();
      const holder = spawn(
        bash,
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
      expect(lockFree(f.lock)).toBe(false);
      const r = drive(f, DRIVER, {}, bash);
      holder.kill("SIGKILL");
      await holderExit;
      expect(r.status, r.stderr).toBe(10);
      expect(r.stderr).toContain("REFUSED_VM_LOCKED");
      expect(calls(f)).toHaveLength(0);
      expect(existsSync(join(f.results, RUN_ID))).toBe(false);
      expect(existsSync(join(f.results, "drive-logs", RUN_ID))).toBe(false);
      // The refusal did not burn the run id: a retry once the lock is free runs.
      const retry = drive(f, DRIVER, {}, bash);
      expect(retry.status, retry.stderr).toBe(0);
      expect(calls(f)).toHaveLength(1);
    },
  );

  it("refuses gate-before-done without a gate command", () => {
    const f = fixture();
    f.args[9] = "";
    const r = drive(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("REFUSED: GATE_CMD_MISSING");
    expect(calls(f)).toHaveLength(0);
  });
});

describe("r1-evidence-drive.sh mutants", SLOW, () => {
  const source = readFileSync(DRIVER, "utf8");
  function mutant(name: string, from: string, to: string, text = source, ext = "sh"): string {
    expect(text.includes(from), `${name}: mutation target not found`).toBe(true);
    const dir = scratchDir("myco-r1-drive-mutant-");
    const path = join(dir, `${name}.${ext}`);
    writeFileSync(path, text.replace(from, to));
    return path;
  }

  it("6a. dropping --turn-timeout fails the argv case", () => {
    const m = mutant("no-turn-timeout", '  --turn-timeout "$TURN_TIMEOUT_S"\n', "");
    expect(launchesWithExactArgv(m)).toBe(false);
  });

  it("6b. reading the turn timeout from the driver option fails the stamp case", () => {
    const m = mutant(
      "option-turn-timeout",
      "turn-timeout $seconds s",
      "turn-timeout $TURN_TIMEOUT_S s",
    );
    expect(recordsTurnTimeoutFromStamp(m)).toBe(false);
  });

  it("6c. skipping the RECORD.md line fails the record case", () => {
    const m = mutant("no-record", `printf '%s\\n' "$line" >> "$record"\n`, "");
    expect(recordsExactLine(m)).toBe(false);
  });

  it("B2. a stamp check that skips the digest fails the edited-stamp case", () => {
    const check = readFileSync(STAMP_CHECK, "utf8")
      .replace(
        '"../src/benchmark/upstream/r1-grade.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/r1-grade.ts")),
      )
      .replace(
        '"../src/benchmark/upstream/prereg.ts"',
        JSON.stringify(join(ROOT, "src/benchmark/upstream/prereg.ts")),
      );
    const from = "const problems = runStampProblems(parsed, {";
    expect(check.includes(from)).toBe(true);
    const skipped = check
      .replace(from, "const problems = (runStampProblems(parsed, {")
      .replace(
        "  runDirName: basename(resolve(runDir)),\n});",
        '  runDirName: basename(resolve(runDir)),\n})).filter((p) => p !== "RUN_STAMP_DIGEST_MISMATCH");',
      );
    expect(skipped).not.toBe(check);
    expect(refusesEditedStamp(check)).toBe(true);
    expect(refusesEditedStamp(skipped)).toBe(false);
  });

  it("B1. releasing the lock before stopping the trial on a signal fails the signal case", async () => {
    const m = mutant(
      "release-before-reap",
      "    reap || keep_lock\n  fi\n  exit",
      "    vm_lock_release\n    reap || keep_lock\n  fi\n  exit",
    );
    const r = await runWithRunner("ignore", "SIGTERM", { MYCO_R1_DRIVE_KILL_GRACE_S: "1" }, m);
    expect(r.violations).toBeGreaterThan(0);
  });

  // The two mutants below mark the trial settled, so the EXIT trap's own sweep does not run.
  it("B1. exiting on a signal without stopping the trial fails the signal case", async () => {
    const m = mutant(
      "no-reap-on-signal",
      "    reap || keep_lock\n  fi\n  exit",
      "    settled=1\n  fi\n  exit",
    );
    const r = await runWithRunner("ignore", "SIGTERM", { MYCO_R1_DRIVE_KILL_GRACE_S: "1" }, m);
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("B1. skipping the sweep after the wall cap fails the wall-cap case", async () => {
    const m = mutant(
      "no-reap-after-launch",
      'reap || keep_lock\nnote "TRIAL_PROCESSES_GONE"',
      'settled=1\nnote "TRIAL_PROCESSES_GONE"',
    );
    const r = await runWithRunner(
      "ignore",
      null,
      { MYCO_R1_DRIVE_WALL_CAP_S: "3", MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      m,
    );
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  // Round 3 (B1a, B1b): the trial's identity, its registered process groups.
  const procsSource = readFileSync(join(ROOT, "scripts/r1-trial-procs.py"), "utf8");
  function procsMutant(name: string, edits: [string, string][]): string {
    let text = procsSource;
    for (const [from, to] of edits) {
      expect(text.includes(from), `${name}: mutation target not found: ${from}`).toBe(true);
      text = text.replace(from, to);
    }
    return text;
  }
  const escaped = (r: { survivors: number[]; violations: number }) =>
    r.survivors.length > 0 || r.violations > 0;
  const killLauncher = { killLauncher: true, afterMs: 50 } as const;
  const grace1 = { MYCO_R1_DRIVE_KILL_GRACE_S: "1" };

  it("B1b. tracking by parent only, without killpg, fails the orphan case and the launcher-kill case", async () => {
    const procs = procsMutant("parent-only", [
      ["            if ppid in members or pgid in groups:\n", "            if ppid in members:\n"],
      [
        "        for pgid in groups:\n            try:\n                os.killpg(pgid, number)\n            except OSError:\n                pass\n",
        "",
      ],
    ]);
    expect(escaped(await runWithRunner("orphan", null, grace1, DRIVER, procs))).toBe(true);
    const r = await mutantInWindow("ignore", killLauncher, grace1, DRIVER, procs);
    expect(r.inWindow).toBe(true);
    expect(escaped(r)).toBe(true);
  });

  it("B1a. dropping the registered-group enumeration fails the launcher-kill and group-SIGHUP cases", async () => {
    const procs = procsMutant("no-registry", [
      ["    registry = register - retired - {driver_pgid, 0, 1}\n", "    registry = set()\n"],
    ]);
    const killed = await mutantInWindow("ignore", killLauncher, grace1, DRIVER, procs);
    expect(killed.inWindow).toBe(true);
    expect(escaped(killed)).toBe(true);
    const hup = await mutantInWindow(
      "slow",
      { group: "SIGHUP", afterMs: 100 },
      { MYCO_R1_DRIVE_KILL_GRACE_S: "10" },
      DRIVER,
      procs,
    );
    expect(hup.inWindow).toBe(true);
    expect(escaped(hup)).toBe(true);
  });

  it("B1a. a launch without the register (no MYCO_R1_TRIAL_GROUPS) fails the launcher-kill case", async () => {
    const m = mutant(
      "no-register-env",
      'MYCO_R1_TRIAL_GROUPS=$groups node "$myco/scripts/r1-runner-bound.mjs"',
      'node "$myco/scripts/r1-runner-bound.mjs"',
    );
    const r = await mutantInWindow("ignore", killLauncher, grace1, m);
    expect(r.inWindow).toBe(true);
    expect(escaped(r)).toBe(true);
  });

  it("B1a. releasing the lock when the launcher exits, before the final sweep, fails the launcher-kill case", async () => {
    const m = mutant(
      "release-before-final-sweep",
      'note "LAUNCH_END exit=$status"\nreap || keep_lock',
      'note "LAUNCH_END exit=$status"\nvm_lock_release\nreap || keep_lock',
    );
    const r = await runWithRunner("ignore", killLauncher, grace1, m);
    expect(r.violations).toBeGreaterThan(0);
  });

  // Round-3 review (#1158 fix PR): the signals the bounds and the driver must handle, and the
  // two mutants that survived the round-3 verifier.
  const boundSource = readFileSync(join(ROOT, "scripts/r1-runner-bound.mjs"), "utf8");
  function boundMutant(name: string, from: string, to: string): string {
    expect(boundSource.includes(from), `${name}: mutation target not found`).toBe(true);
    return boundSource.replace(from, to);
  }
  const sessionGrace = { MYCO_R1_DRIVE_KILL_GRACE_S: "10" };

  it("signals. bounds that forward SIGHUP unchanged fail the session SIGHUP case", async () => {
    const bound = boundMutant("sighup-unchanged", 'SIGHUP: "SIGTERM"', 'SIGHUP: "SIGHUP"');
    const r = await mutantInWindow(
      "session",
      { group: "SIGHUP", afterMs: 100 },
      sessionGrace,
      DRIVER,
      undefined,
      bound,
    );
    expect(r.inWindow).toBe(true);
    expect(escaped(r)).toBe(true);
  });

  it("signals. bounds that do not handle SIGHUP or SIGQUIT at all (O3) fail the bound-alone SIGHUP and SIGQUIT cases", async () => {
    const bound = boundMutant("no-hup-quit", ', SIGHUP: "SIGTERM", SIGQUIT: "SIGTERM" }', " }");
    for (const signal of ["SIGHUP", "SIGQUIT"] as const) {
      const r = await boundRelay(signal, bound);
      expect(r.got).not.toBe("SIGTERM");
    }
  });

  it("signals. a driver without the SIGQUIT trap fails the session SIGQUIT case", async () => {
    const m = mutant("no-quit-trap", "trap 'terminate 131' QUIT\n", "");
    const r = await mutantInWindow("session", { group: "SIGQUIT", afterMs: 100 }, sessionGrace, m);
    expect(r.inWindow).toBe(true);
    expect(r.code !== 131 || escaped(r)).toBe(true);
  });

  function providerMutant(from: string, to: string): string {
    const provider = readFileSync(
      join(ROOT, "src/benchmark/upstream/fleet/myco_fleet_provider.py"),
      "utf8",
    );
    expect(provider.includes(from), "provider mutation target not found").toBe(true);
    const dir = scratchDir("myco-r1-drive-mutant-");
    writeFileSync(join(dir, "myco_fleet_provider.py"), provider.replace(from, to));
    return dir;
  }

  it("docker. a docker shim that does not fail closed fails the unwritable-register case", () => {
    const dir = providerMutant(' || exit 127; exec "$@"', '; exec "$@"');
    const r = copyUnderRegister(true, dir);
    expect(r.stdout === "127" && r.docker === "").toBe(false);
  });

  it("docker. a docker cp started without registering its group fails the docker SIGHUP case", async () => {
    const dir = providerMutant("    if os.environ.get(TRIAL_GROUPS_ENV):\n", "    if False:\n");
    const r = await mutantInWindow(
      "docker",
      { group: "SIGHUP", afterMs: 100, orphanWorker: true },
      { MYCO_R1_DRIVE_KILL_GRACE_S: "10", STUB_FLEET_DIR: dir },
    );
    expect(r.inWindow).toBe(true);
    expect(escaped(r)).toBe(true);
  });

  it("B1. a shim that starts the runner without registering its group fails the shim case", async () => {
    const bound = boundMutant("shim-no-fail-closed", ' || exit 127; exec "$@"', '; exec "$@"');
    const r = await shimRefusal(bound);
    expect(r.code === 127 && !r.runnerRan).toBe(false);
  });

  it("B1. no retirement of empty registered groups fails the retirement case", async () => {
    const procs = procsMutant("no-retirement", [
      [
        "    retired = retired | {g for g in register if g not in live_groups}\n",
        "    retired = set(retired)\n",
      ],
    ]);
    const r = await retirement(procs);
    expect(r.decoyAlive).toBe(false);
  });

  it("B1a. an EXIT trap that only frees the lock fails the set -e case", async () => {
    const m = mutant("exit-trap-release-only", "trap finish EXIT", "trap vm_lock_release EXIT");
    const r = await runWithRunner(
      "ignore",
      { killLauncher: true, afterMs: 100, readOnlyLog: true },
      grace1,
      m,
    );
    // The driver frees the lock as it exits, so the poll may miss the moment; the runner it
    // left alive does not.
    expect(escaped(r)).toBe(true);
  });
});
