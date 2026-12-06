/**
 * scripts/r1-evidence-drive.sh (#1158), with fakes only: a stub launcher in place of the Myco
 * checkout's tsx, a scratch VM lock path, and docker, df and pgrep shadowed on PATH. No VM,
 * Docker, model call or real lock is touched. The mutation block applies each of the issue's
 * three mutants to a copy of the driver and checks that a case here fails on it.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const DRIVER = join(ROOT, "scripts/r1-evidence-drive.sh");
const IMAGE = `127.0.0.1:5000/myco-r1-fleet@sha256:${"b".repeat(64)}`;
const SHA = "a".repeat(64);
const TASK = "ef9d12bd";
const PREFIX = "r1e-test";
const ARM = "gate-before-done";
const RUN_ID = `${PREFIX}-${TASK}`;
const GATE = "/opt/gate mcp --evidence-root /tmp/ev --task {taskId} --run {runId}";

/** The launcher stub: records its argv, whether the lock is held, then writes a stamp. */
const STUB_TSX = `#!/bin/bash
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
root= prefix= task= arm=
while [ $# -gt 0 ]; do
  case "$1" in
    --results-root) root=$2; shift ;;
    --run-prefix) prefix=$2; shift ;;
    --task) task=$2; shift ;;
    --arm) arm=$2; shift ;;
  esac
  shift
done
run="$root/$prefix-$task"
mkdir "$run"
id="$prefix-$task"
tt=",\\"turnTimeout\\":{\\"seconds\\":\${STUB_TT_SECONDS:-100},\\"source\\":\\"explicit\\"}"
case "\${STUB_STAMP:-explicit}" in
  explicit) ;;
  defaulted) tt=",\\"turnTimeout\\":{\\"seconds\\":100,\\"source\\":\\"defaulted\\"}" ;;
  no-tt) tt= ;;
  mismatch) id="other-$task" ;;
esac
case "\${STUB_STAMP:-explicit}" in
  none) ;;
  garbage) printf '{"runId": ' > "$run/myco-run-stamp.json" ;;
  *) printf '{"schema":"myco.osworld.run-stamp/1","runId":"%s","taskId":"%s","arm":"%s"%s,"sha256":"%s"}\\n' \\
       "$id" "$task" "$arm" "$tt" "${SHA}" > "$run/myco-run-stamp.json" ;;
esac
touch "$STUB_DIR/started"
if [ -n "\${STUB_SLEEP:-}" ]; then sleep "$STUB_SLEEP"; fi
exit "\${STUB_EXIT:-0}"
`;

interface Fixture {
  dir: string;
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

function fixture(extraEnv: Record<string, string> = {}): Fixture {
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
  exe(join(bin, "pgrep"), "#!/bin/bash\nexit 1\n");
  exe(
    join(bin, "df"),
    '#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\nfree=$FAKE_DF_FREE_KIB\necho "fake 99999999 1 $free 1% /"\n',
  );
  symlinkSync(join(ROOT, "scripts/vm-lock.sh"), join(myco, "scripts/vm-lock.sh"));
  symlinkSync(join(ROOT, "scripts/r1-runner-bound.mjs"), join(myco, "scripts/r1-runner-bound.mjs"));
  writeFileSync(join(myco, "scripts/r1-launch.ts"), "// stub: never run\n");
  exe(join(myco, "node_modules/.bin/tsx"), STUB_TSX);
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
    MYCO_VM_LOCK_PATH: lock,
    FAKE_DF_FREE_KIB: String(50 * 1024 * 1024),
    ...extraEnv,
  };
  const args = [osworld, myco, python, IMAGE, TASK, ARM, PREFIX, results, claude, GATE];
  return { dir, stub, lock, myco, osworld, python, claude, results, env, args };
}

function drive(f: Fixture, driver = DRIVER, env: Record<string, string> = {}) {
  return spawnSync("bash", [driver, ...f.args], {
    encoding: "utf8",
    timeout: 30_000,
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

function recordLine(seconds: number, exit: number, suffix = ""): string {
  return `- run ${RUN_ID}, task ${TASK}, arm ${ARM}: turn-timeout ${seconds} s (explicit), launch exit ${exit}, stamp sha256 ${SHA}${suffix}\n`;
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
  const f = fixture({ STUB_TT_SECONDS: "77" });
  const r = drive(f, driver);
  return r.status === 0 && record(f) === recordLine(77, 0);
}

/** The RECORD.md line for an ordinary trial: exactly one line, values from the stamp. */
function recordsExactLine(driver: string): boolean {
  const f = fixture();
  const r = drive(f, driver);
  return r.status === 0 && record(f) === recordLine(100, 0);
}

async function waitFor(path: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((res) => child.on("exit", (code, signal) => res({ code, signal })));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("r1-evidence-drive.sh launch", () => {
  it("1. calls the launcher once with --max-steps 32, --task-timeout 100, --turn-timeout 100 and no --plumbing", () => {
    expect(launchesWithExactArgv(DRIVER)).toBe(true);
  });

  it("never calls docker", () => {
    const f = fixture();
    expect(drive(f).status).toBe(0);
    expect(existsSync(join(f.stub, "docker-calls"))).toBe(false);
  });
});

describe("r1-evidence-drive.sh RECORD.md", () => {
  it("2. appends exactly one line read from the stamp", () => {
    expect(recordsExactLine(DRIVER)).toBe(true);
  });

  it("2. takes the turn timeout from the stamp, not from the driver's option", () => {
    expect(recordsTurnTimeoutFromStamp(DRIVER)).toBe(true);
  });

  it("records a failed launch with its exit code and appends to an existing record", () => {
    const f = fixture({ STUB_EXIT: "1" });
    mkdirSync(f.results);
    writeFileSync(join(f.results, "RECORD.md"), "# record\n");
    expect(drive(f).status).toBe(1);
    expect(record(f)).toBe(`# record\n${recordLine(100, 1)}`);
  });

  it.each([
    ["none", 20, "STAMP_MISSING"],
    ["garbage", 21, "STAMP_UNPARSEABLE"],
    ["no-tt", 22, "TURN_TIMEOUT_MISSING"],
    ["defaulted", 23, "TURN_TIMEOUT_NOT_EXPLICIT"],
    ["mismatch", 24, "STAMP_MISMATCH"],
  ])("3. refuses a %s stamp with exit %i (%s) and writes no line", (stamp, status, code) => {
    const f = fixture({ STUB_STAMP: stamp });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(status);
    expect(r.stderr).toContain(`REFUSED: ${code}`);
    expect(record(f)).toBeNull();
    expect(calls(f)).toHaveLength(1);
    expect(lockFree(f.lock)).toBe(true);
  });
});

describe("r1-evidence-drive.sh lock and exit paths", () => {
  it("4. holds the lock during the launch and frees it after success", () => {
    const f = fixture();
    expect(drive(f).status).toBe(0);
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(lockFree(f.lock)).toBe(true);
  });

  it("4, 5. frees the lock after a launcher failure and never relaunches", () => {
    const f = fixture({ STUB_EXIT: "1" });
    expect(drive(f).status).toBe(1);
    expect(readFileSync(join(f.stub, "lock-during"), "utf8").trim()).toBe("held");
    expect(calls(f)).toHaveLength(1);
    expect(lockFree(f.lock)).toBe(true);
  });

  it("4, 5. stops the launch at the wall cap, records exit 124, frees the lock, no relaunch", () => {
    const f = fixture({ STUB_SLEEP: "30", MYCO_R1_DRIVE_WALL_CAP_S: "1" });
    const r = drive(f);
    expect(r.status, r.stderr).toBe(124);
    expect(calls(f)).toHaveLength(1);
    expect(record(f)).toBe(recordLine(100, 124, ", wall cap override 1 s"));
    const pid = Number(readFileSync(join(f.stub, "stub.pid"), "utf8"));
    expect(alive(pid)).toBe(false);
    expect(lockFree(f.lock)).toBe(true);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "4. on %s stops the launch, exits %i, frees the lock",
    async (signal, status) => {
      const f = fixture({ STUB_SLEEP: "30" });
      const child = spawn("bash", [DRIVER, ...f.args], { env: f.env, stdio: "ignore" });
      const done = exited(child);
      await waitFor(join(f.stub, "started"));
      expect(lockFree(f.lock)).toBe(false);
      child.kill(signal);
      const { code } = await done;
      expect(code).toBe(status);
      const pid = Number(readFileSync(join(f.stub, "stub.pid"), "utf8"));
      expect(alive(pid)).toBe(false);
      expect(lockFree(f.lock)).toBe(true);
      expect(record(f)).toBeNull();
      expect(calls(f)).toHaveLength(1);
    },
    30_000,
  );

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
    const f = fixture({ FAKE_DF_FREE_KIB: String(10 * 1024 * 1024 - 1) });
    const r = drive(f);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("REFUSED: DISK_FLOOR");
    expect(existsSync(f.lock)).toBe(false);
    expect(calls(f)).toHaveLength(0);
  });

  it("refuses a held lock with vm-lock's exit 10 and does not launch", () => {
    const f = fixture();
    const holder = spawnSync(
      "bash",
      [
        "-c",
        `source "$1"; vm_lock_acquire other-driver || exit "$?"; bash "$2" "\${@:3}"`,
        "h",
      ].concat([join(ROOT, "scripts/vm-lock.sh"), DRIVER, ...f.args]),
      { encoding: "utf8", timeout: 30_000, env: f.env },
    );
    expect(holder.status, holder.stderr).toBe(10);
    expect(holder.stderr).toContain("REFUSED_VM_LOCKED");
    expect(calls(f)).toHaveLength(0);
  });

  it("refuses gate-before-done without a gate command", () => {
    const f = fixture();
    f.args[9] = "";
    const r = drive(f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("REFUSED: GATE_CMD_MISSING");
    expect(calls(f)).toHaveLength(0);
  });
});

describe("r1-evidence-drive.sh mutants", () => {
  const source = readFileSync(DRIVER, "utf8");
  function mutant(name: string, from: string, to: string): string {
    expect(source.includes(from), `${name}: mutation target not found`).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "myco-r1-drive-mutant-"));
    const path = join(dir, `${name}.sh`);
    writeFileSync(path, source.replace(from, to));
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
});
