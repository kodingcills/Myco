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
import { describe, expect, it } from "vitest";
import {
  RUN_STAMP_SCHEMA,
  resultTxtPath,
  runStampSha256,
} from "../../src/benchmark/upstream/r1-grade.ts";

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
touch "$STUB_DIR/started"
if [ -n "\${STUB_RUNNER:-}" ]; then
  bound="$(cd "$(dirname "$0")/../.." && pwd)/scripts/r1-runner-bound.mjs"
  exec node -e '
const { spawnSync } = require("node:child_process");
const r = spawnSync(process.execPath, [process.argv[1], "1600", "30", "python3", "-I", process.argv[2], process.argv[3], process.argv[4]], { stdio: ["inherit", "inherit", "inherit", "pipe"] });
process.exit(r.status ?? 1);
' "$bound" "$STUB_DIR/runner.py" "$STUB_RUNNER" "$STUB_DIR"
fi
if [ -n "\${STUB_SLEEP:-}" ]; then sleep "$STUB_SLEEP"; fi
exit "\${STUB_EXIT:-0}"
`;

/**
 * The stub runner, in its own session under the real bound. "ignore" ignores SIGTERM, SIGINT
 * and SIGHUP, and so does its grandchild; "slow" takes 6 s to stop after its first signal and
 * its grandchild dies at once. It records its pid, its parent's (the inner bound) and the
 * grandchild's.
 */
const RUNNER_PY = `import os, signal, sys, time
mode, d = sys.argv[1], sys.argv[2]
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

/** ps with one extra row, a descendant of the launcher that no signal can stop, while the
 * ghost file exists. */
const GHOST_PS = `#!/bin/bash
/bin/ps "$@" || exit $?
if [ "$*" = "-A -o pid=,ppid=,pgid=,stat=,lstart=" ] && [ -f "$STUB_DIR/ghost" ] && [ -f "$STUB_DIR/stub.pid" ]; then
  echo "99999999 $(cat "$STUB_DIR/stub.pid") 99999999 S Sun Dec  6 10:00:00 2026"
fi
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
  /** Replaces the real stamp check in the fake checkout (a mutant). */
  stampCheck?: string;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "myco-r1-drive-")));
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
  for (const s of ["vm-lock.sh", "r1-runner-bound.mjs", "r1-trial-procs.py"])
    symlinkSync(join(ROOT, "scripts", s), join(myco, "scripts", s));
  if (opts.stampCheck) writeFileSync(join(myco, "scripts/r1-stamp-check.ts"), opts.stampCheck);
  else symlinkSync(STAMP_CHECK, join(myco, "scripts/r1-stamp-check.ts"));
  writeFileSync(join(myco, "scripts/r1-launch.ts"), "// stub: never run\n");
  exe(join(myco, "node_modules/.bin/tsx"), STUB_TSX);
  writeFileSync(join(stub, "runner.py"), RUNNER_PY);
  const stamp = opts.stamp === undefined ? stampJson() : opts.stamp;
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
    ...opts.env,
  };
  const args = [osworld, myco, python, IMAGE, TASK, ARM, PREFIX, results, claude, GATE];
  return { dir, bin, stub, lock, myco, osworld, python, claude, results, env, args };
}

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

async function waitFor(path: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(50);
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
 * Runs the driver with a stub runner under the real bound, optionally signals it once the
 * runner and its grandchild are up, and polls until it exits: every poll checks the lock first
 * and the stub processes second, so a poll that sees the lock free and a stub alive proves the
 * lock was free while the stub lived.
 */
async function runWithRunner(
  mode: "ignore" | "slow",
  signal: NodeJS.Signals | null,
  env: Record<string, string>,
  driver = DRIVER,
) {
  const f = fixture({ env: { STUB_RUNNER: mode, ...env } });
  const child = spawn("bash", [driver, ...f.args], { env: f.env, stdio: "ignore" });
  let done = false;
  const exit = exited(child).then((e) => {
    done = true;
    return e;
  });
  await waitFor(join(f.stub, "runner-started"));
  const pids = ["stub", "inner-bound", "runner", "grandchild"].map((n) => readPid(f, n));
  expect(lockFree(f.lock)).toBe(false);
  if (signal) child.kill(signal);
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
  for (const pid of survivors) process.kill(pid, "SIGKILL");
  return { f, code, violations, polls, survivors, freeAfter: lockFree(f.lock) };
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
  // "ignore" survives every SIGTERM and must be SIGKILLed; "slow" needs 6 s inside the grace.
  it.each([
    ["ignore", "SIGTERM", 143, "1"],
    ["ignore", "SIGHUP", 129, "1"],
    ["ignore", "SIGINT", 130, "1"],
    ["slow", "SIGTERM", 143, "10"],
    ["slow", "SIGHUP", 129, "10"],
    ["slow", "SIGINT", 130, "10"],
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
    ["slow", "10"],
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
    const dir = mkdtempSync(join(tmpdir(), "myco-r1-drive-mutant-"));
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
    const check = readFileSync(STAMP_CHECK, "utf8").replace(
      '"../src/benchmark/upstream/r1-grade.ts"',
      JSON.stringify(join(ROOT, "src/benchmark/upstream/r1-grade.ts")),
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

  it("B1. exiting on a signal without stopping the trial fails the signal case", async () => {
    const m = mutant(
      "no-reap-on-signal",
      "    reap || keep_lock\n  fi\n  exit",
      "    true\n  fi\n  exit",
    );
    const r = await runWithRunner("ignore", "SIGTERM", { MYCO_R1_DRIVE_KILL_GRACE_S: "1" }, m);
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });

  it("B1. skipping the sweep after the wall cap fails the wall-cap case", async () => {
    const m = mutant(
      "no-reap-after-launch",
      'reap || keep_lock\nnote "TRIAL_PROCESSES_GONE"',
      'note "TRIAL_PROCESSES_GONE"',
    );
    const r = await runWithRunner(
      "ignore",
      null,
      { MYCO_R1_DRIVE_WALL_CAP_S: "3", MYCO_R1_DRIVE_KILL_GRACE_S: "1" },
      m,
    );
    expect(r.survivors.length > 0 || r.violations > 0).toBe(true);
  });
});
