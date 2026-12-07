/**
 * scripts/r1-evidence-watchdog.sh (#1158), with fakes only: a stub driver in place of the fake
 * Myco checkout's scripts/r1-evidence-drive.sh, and df shadowed on PATH. The stub records its
 * argv, its pid, session and process group (and its parent's, the watchdog's), starts a child in
 * its own group, writes a progress.log line where the driver writes it, and then sleeps or
 * exits. No VM, Docker, model call, VM lock or real driver is touched. The mutation block applies
 * mutants to copies of the watchdog and checks that a case here fails.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const WATCHDOG = join(ROOT, "scripts/r1-evidence-watchdog.sh");
const TASK = "ef9d12bd";
const PREFIX = "r1w-test";
const RUN_ID = `${PREFIX}-${TASK}`;
const GATE = "/opt/gate mcp --evidence-root /tmp/ev --task {taskId} --run {runId}";
const SLOW = { timeout: 60_000 };

/**
 * The stub driver. STUB_IGNORE_TERM makes it and its child ignore SIGTERM, SIGHUP and SIGINT,
 * so only SIGKILL stops them; STUB_SLEEP (default 300 s) and STUB_EXIT set how long it runs and
 * what it exits with.
 */
const STUB_DRIVER = `#!/bin/bash
echo "--- call" >> "$STUB_DIR/calls"
printf '%s\\n' "$@" >> "$STUB_DIR/calls"
if [ -n "\${STUB_IGNORE_TERM:-}" ]; then trap '' TERM HUP INT; fi
python3 -I -c '
import os, signal, sys
me, pp = int(sys.argv[1]), int(sys.argv[2])
ign = sum(signal.getsignal(s) == signal.SIG_IGN for s in (signal.SIGINT, signal.SIGQUIT))
print(me, os.getsid(me), os.getpgid(me), pp, os.getsid(pp), os.getpgid(pp), ign)
' "$$" "$PPID" > "$STUB_DIR/ids.tmp"
mv "$STUB_DIR/ids.tmp" "$STUB_DIR/ids"
mkdir -p "$8/drive-logs/$7-$5"
echo "2026-12-07T00:00:00Z STUB_PROGRESS line" >> "$8/drive-logs/$7-$5/progress.log"
sleep "\${STUB_SLEEP:-300}" &
echo $! > "$STUB_DIR/child.pid"
touch "$STUB_DIR/started"
wait $!
exit "\${STUB_EXIT:-0}"
`;

/** df -Pk for any path: free KiB from stub/df-free, else 100 GiB. */
const FAKE_DF = `#!/bin/bash
free=104857600
if [ -f "$STUB_DIR/df-free" ]; then free=$(cat "$STUB_DIR/df-free"); fi
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "fake 209715200 1 $free 1% /"
`;

interface Fixture {
  dir: string;
  stub: string;
  myco: string;
  results: string;
  env: NodeJS.ProcessEnv;
  args: string[];
}

const made: Fixture[] = [];
const running: ChildProcess[] = [];

function fixture(opts: { env?: Record<string, string>; driver?: boolean } = {}): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "myco-r1-watchdog-")));
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const myco = join(dir, "myco");
  const results = join(dir, "results");
  for (const d of [bin, stub, join(myco, "scripts")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "df"), FAKE_DF);
  chmodSync(join(bin, "df"), 0o755);
  if (opts.driver !== false) writeFileSync(join(myco, "scripts/r1-evidence-drive.sh"), STUB_DRIVER);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: process.env.HOME,
    STUB_DIR: stub,
    MYCO_R1_WATCHDOG_INTERVAL_S: "1",
    ...opts.env,
  };
  const args = [
    join(dir, "osworld"),
    myco,
    "/usr/bin/python3",
    "img@sha256:abc",
    TASK,
    "gate-before-done",
    PREFIX,
    results,
    "/usr/bin/claude",
    GATE,
  ];
  const f = { dir, stub, myco, results, env, args };
  made.push(f);
  return f;
}

const logPath = (f: Fixture) => join(f.results, "drive-logs", `${RUN_ID}.watchdog.log`);
const readLog = (f: Fixture) => (existsSync(logPath(f)) ? readFileSync(logPath(f), "utf8") : "");
const calls = (f: Fixture) => {
  const p = join(f.stub, "calls");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("--- call\n")
    .slice(1)
    .map((c) => c.split("\n").slice(0, -1));
};

/**
 * [pid, sid, pgid, parent pid, parent sid, parent pgid, how many of SIGINT and SIGQUIT it
 * inherited ignored] as the stub recorded them.
 */
function ids(f: Fixture): number[] {
  return readFileSync(join(f.stub, "ids"), "utf8").trim().split(/\s+/).map(Number);
}
function stubPids(f: Fixture): number[] {
  const out: number[] = [];
  const p = join(f.stub, "ids");
  if (existsSync(p)) out.push(ids(f)[0] as number);
  const c = join(f.stub, "child.pid");
  if (existsSync(c)) out.push(Number(readFileSync(c, "utf8").trim()));
  return out;
}
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie is dead for these purposes.
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && !r.stdout.trim().startsWith("Z");
}

async function waitFor(path: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface Run {
  code: number | null;
  stderr: string;
  log: string;
  watchdogPid: number;
}

/** Runs the watchdog to its end; `during` acts once the stub has started. */
function run(
  f: Fixture,
  script = WATCHDOG,
  during?: (child: ChildProcess) => Promise<void> | void,
): Promise<Run> {
  const child = spawn("bash", [script, ...f.args], {
    env: f.env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  running.push(child);
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += d;
  });
  const done = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  return (async () => {
    if (during) {
      await Promise.race([waitFor(join(f.stub, "started")), done]);
      await during(child);
    }
    const code = await done;
    return { code, stderr, log: readLog(f), watchdogPid: child.pid as number };
  })();
}

const endLine = (log: string) => log.split("\n").filter((l) => l.includes(" WATCHDOG END "));

afterEach(() => {
  for (const c of running.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  for (const f of made.splice(0)) {
    for (const pid of stubPids(f)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    rmSync(f.dir, { recursive: true, force: true });
  }
});

// Case checks, shared with the mutation block: each returns whether the watchdog passed.

async function startsInNewSession(script = WATCHDOG): Promise<boolean> {
  const f = fixture({ env: { STUB_SLEEP: "1" } });
  const r = await run(f, script);
  const [pid, sid, pgid, ppid, psid, ppgid, ignored] = ids(f);
  return (
    r.code === 0 &&
    ignored === 0 &&
    ppid === r.watchdogPid &&
    sid === pid &&
    pgid === pid &&
    sid !== psid &&
    pgid !== ppgid &&
    r.log.includes(`DRIVER_START pid ${pid} pgid ${pid}`)
  );
}

async function signalStopsAndEnds(
  signal: "SIGTERM" | "SIGHUP",
  script = WATCHDOG,
): Promise<boolean> {
  const f = fixture();
  let pids: number[] = [];
  const r = await run(f, script, async (child) => {
    pids = stubPids(f);
    child.kill(signal);
  });
  const name = signal.slice(3);
  const code = signal === "SIGTERM" ? 143 : 129;
  const ends = endLine(r.log);
  return (
    pids.length === 2 &&
    r.code === code &&
    r.log.includes(`WATCHDOG SIGNAL ${name}`) &&
    r.log.includes("WATCHDOG STOP SIGTERM to group") &&
    ends.length === 1 &&
    (ends[0] ?? "").includes(`driver_exit=143 reason=SIGNAL_${name}`) &&
    pids.every((p) => !isAlive(p)) &&
    calls(f).length === 1
  );
}

async function wallCapKills(script = WATCHDOG, ignoreTerm = false): Promise<boolean> {
  const f = fixture({
    env: {
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: "1",
      ...(ignoreTerm ? { STUB_IGNORE_TERM: "1" } : {}),
    },
  });
  let pids: number[] = [];
  const r = await run(f, script, () => {
    pids = stubPids(f);
  });
  await new Promise((res) => setTimeout(res, 300));
  const ends = endLine(r.log);
  const exit = ignoreTerm ? 137 : 143;
  return (
    pids.length === 2 &&
    r.code === 70 &&
    r.log.includes("WATCHDOG WALL_CAP_OVERRIDE 2s") &&
    r.log.includes("WATCHDOG BREACH WALL_CAP") &&
    (!ignoreTerm || r.log.includes("WATCHDOG STOP SIGKILL to group")) &&
    ends.length === 1 &&
    (ends[0] ?? "").includes(`driver_exit=${exit} reason=WALL_CAP`) &&
    pids.every((p) => !isAlive(p)) &&
    calls(f).length === 1
  );
}

describe("r1-evidence-watchdog.sh session", SLOW, () => {
  it("starts the driver in a new session and group, apart from the watchdog's", async () => {
    expect(await startsInNewSession()).toBe(true);
  });

  it("passes the driver's arguments through unchanged, an empty GATE_CMD included", async () => {
    const f = fixture({ env: { STUB_SLEEP: "0" } });
    f.args[9] = "";
    const r = await run(f);
    expect(r.code).toBe(0);
    expect(calls(f)).toEqual([f.args]);
  });
});

describe("r1-evidence-watchdog.sh liveness and END", SLOW, () => {
  it("logs LIVE lines with elapsed, disk and the last progress line, then END with the driver's exit code", async () => {
    const f = fixture({ env: { STUB_SLEEP: "3", STUB_EXIT: "7" } });
    const r = await run(f);
    expect(r.code).toBe(7);
    const live = r.log.split("\n").filter((l) => l.includes(" WATCHDOG LIVE "));
    expect(live.length).toBeGreaterThanOrEqual(2);
    expect(live.at(-1)).toMatch(
      /WATCHDOG LIVE elapsed=\d+s disk_free=104857600KiB progress: .*STUB_PROGRESS line$/,
    );
    const ends = endLine(r.log);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatch(/WATCHDOG END driver_exit=7 reason=DRIVER_EXIT elapsed=\d+s$/);
    expect(r.log).not.toContain("WATCHDOG STOP");
  });

  it("never relaunches a driver that fails", async () => {
    const f = fixture({ env: { STUB_SLEEP: "0", STUB_EXIT: "1" } });
    const r = await run(f);
    await new Promise((res) => setTimeout(res, 1500));
    expect(r.code).toBe(1);
    expect(calls(f)).toHaveLength(1);
    expect(endLine(r.log)[0]).toContain("driver_exit=1 reason=DRIVER_EXIT");
  });
});

describe("r1-evidence-watchdog.sh outer bounds", SLOW, () => {
  it("stops the driver's group at the wall cap with SIGTERM and logs the reason", async () => {
    expect(await wallCapKills()).toBe(true);
  });

  it("sends SIGKILL to a group that ignores SIGTERM after the grace", async () => {
    expect(await wallCapKills(WATCHDOG, true)).toBe(true);
  });

  it("stops the driver's group below the disk floor and logs the reason", async () => {
    const f = fixture({ env: { MYCO_R1_WATCHDOG_KILL_GRACE_S: "1" } });
    let pids: number[] = [];
    const r = await run(f, WATCHDOG, () => {
      pids = stubPids(f);
      writeFileSync(join(f.stub, "df-free"), "1048576\n");
    });
    expect(pids).toHaveLength(2);
    expect(r.code).toBe(71);
    expect(r.log).toContain("WATCHDOG BREACH DISK_FLOOR free 1048576KiB floor 2097152KiB");
    expect(endLine(r.log)[0]).toContain("driver_exit=143 reason=DISK_FLOOR");
    for (const p of pids) expect(isAlive(p)).toBe(false);
    expect(calls(f)).toHaveLength(1);
  });

  it("never acts on a df it cannot read", async () => {
    const f = fixture({ env: { STUB_SLEEP: "2" } });
    writeFileSync(join(f.stub, "df-free"), "n/a\n");
    const r = await run(f);
    expect(r.code).toBe(0);
    expect(r.log).toContain("disk_free=unknownKiB");
    expect(endLine(r.log)[0]).toContain("driver_exit=0 reason=DRIVER_EXIT");
  });
});

describe("r1-evidence-watchdog.sh signalled", SLOW, () => {
  it("SIGTERM to the watchdog is logged, stops the driver's group and still writes END", async () => {
    expect(await signalStopsAndEnds("SIGTERM")).toBe(true);
  });

  it("SIGHUP to the watchdog is logged, stops the driver's group and still writes END", async () => {
    expect(await signalStopsAndEnds("SIGHUP")).toBe(true);
  });

  it("SIGINT to the watchdog's own group never reaches the driver", async () => {
    // The watchdog leads its own group here, so a group signal is what a terminal would send.
    const f = fixture({ env: { STUB_SLEEP: "300" } });
    const child = spawn("bash", [WATCHDOG, ...f.args], {
      env: f.env,
      stdio: "ignore",
      detached: true,
    });
    running.push(child);
    const done = new Promise((r) => child.on("close", (code) => r(code)));
    await waitFor(join(f.stub, "started"));
    const [pid] = ids(f);
    process.kill(-(child.pid as number), "SIGINT");
    expect(await done).toBe(130);
    const log = readLog(f);
    expect(log).toContain("WATCHDOG SIGNAL INT");
    // The driver was stopped by the watchdog's SIGTERM, not by the group SIGINT.
    expect(endLine(log)[0]).toContain("driver_exit=143 reason=SIGNAL_INT");
    expect(isAlive(pid as number)).toBe(false);
  });
});

describe("r1-evidence-watchdog.sh refusals", SLOW, () => {
  it("refuses a missing driver with exit 2 and writes no log", async () => {
    const f = fixture({ driver: false });
    const r = await run(f);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("REFUSED: DRIVER_MISSING");
    expect(existsSync(logPath(f))).toBe(false);
    expect(calls(f)).toHaveLength(0);
  });

  it("refuses an existing watchdog log with exit 3 and leaves it untouched", async () => {
    const f = fixture();
    mkdirSync(join(f.results, "drive-logs"), { recursive: true });
    writeFileSync(logPath(f), "earlier\n");
    const r = await run(f);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("REFUSED: WATCHDOG_LOG_EXISTS");
    expect(readLog(f)).toBe("earlier\n");
    expect(calls(f)).toHaveLength(0);
  });

  it("refuses a wrong argument count, a bad run id and bad overrides with exit 2", async () => {
    const cases: [(f: Fixture) => void, string][] = [
      [(f) => f.args.pop(), "USAGE"],
      [
        (f) => {
          f.args[6] = "../x";
        },
        "RUN_PREFIX_INVALID",
      ],
      [
        (f) => {
          f.env.MYCO_R1_WATCHDOG_WALL_CAP_S = "2401";
        },
        "WALL_CAP_INVALID",
      ],
      [
        (f) => {
          f.env.MYCO_R1_WATCHDOG_KILL_GRACE_S = "0";
        },
        "KILL_GRACE_INVALID",
      ],
      [
        (f) => {
          f.env.MYCO_R1_WATCHDOG_INTERVAL_S = "301";
        },
        "INTERVAL_INVALID",
      ],
    ];
    for (const [mutate, refusal] of cases) {
      const f = fixture();
      mutate(f);
      const r = await run(f);
      expect(r.code, refusal).toBe(2);
      expect(r.stderr).toContain(`REFUSED: ${refusal}`);
      expect(calls(f)).toHaveLength(0);
    }
  });
});

describe("r1-evidence-watchdog.sh mutants", SLOW, () => {
  const source = readFileSync(WATCHDOG, "utf8");
  function mutant(name: string, from: string, to: string): string {
    expect(source.includes(from), `${name}: mutation target not found`).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "myco-r1-watchdog-mutant-"));
    const path = join(dir, `${name}.sh`);
    writeFileSync(path, source.replace(from, to));
    return path;
  }

  it("dropping the new session fails the session case", async () => {
    const m = mutant("no-new-session", "os.setsid()\nos.execvp", "os.execvp");
    expect(await startsInNewSession(m)).toBe(false);
  });

  it("starting the driver with SIGINT and SIGQUIT still ignored fails the session case", async () => {
    const m = mutant(
      "no-signal-reset",
      "signal.signal(signal.SIGINT, signal.SIG_DFL)\nsignal.signal(signal.SIGQUIT, signal.SIG_DFL)\n",
      "",
    );
    expect(await startsInNewSession(m)).toBe(false);
  });

  it("dropping the END line on a signal fails the SIGTERM and SIGHUP cases", async () => {
    const m = mutant(
      "no-end-on-signal",
      '  note "SIGNAL $1"\n  exit "$2"',
      '  note "SIGNAL $1"\n  trap - EXIT\n  exit "$2"',
    );
    expect(await signalStopsAndEnds("SIGTERM", m)).toBe(false);
    expect(await signalStopsAndEnds("SIGHUP", m)).toBe(false);
  });

  it("dropping the kill on the wall cap fails the wall-cap case", async () => {
    const m = mutant(
      "no-kill-on-wall-cap",
      '    breach WALL_CAP "$WALL_CAP_EXIT"',
      '    driver_pid=\n    breach WALL_CAP "$WALL_CAP_EXIT"',
    );
    expect(await wallCapKills(m)).toBe(false);
  });
});
