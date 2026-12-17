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
  renameSync,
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
 * what it exits with. STUB_KEEPER makes it answer SIGTERM as the driver does when a trial
 * process survived SIGKILL: it leaves a keeper behind in its own group and exits 125.
 * STUB_REFUSE exits with that code at once, before it makes the driver's log directory, as the
 * driver refuses a held lock (10).
 */
const STUB_DRIVER = `#!/bin/bash
echo "--- call" >> "$STUB_DIR/calls"
printf '%s\\n' "$@" >> "$STUB_DIR/calls"
if [ -n "\${STUB_REFUSE:-}" ]; then exit "$STUB_REFUSE"; fi
if [ -n "\${STUB_IGNORE_TERM:-}" ]; then trap '' TERM HUP INT; fi
if [ -n "\${STUB_KEEPER:-}" ]; then
  trap 'sleep 300 </dev/null >/dev/null 2>&1 & echo $! > "$STUB_DIR/keeper.pid"; exit 125' TERM
fi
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

/**
 * The real date, except that while stub/date-stall exists it marks stub/date-stalled and takes
 * 1 s first, so the watchdog is inside a note (waiting for it) for a known second (#1166).
 */
const FAKE_DATE = `#!/bin/bash
if [ -f "$STUB_DIR/date-stall" ]; then
  touch "$STUB_DIR/date-stalled"
  sleep 1
fi
exec /bin/date "$@"
`;

/**
 * A BASH_ENV hook (the round-1 verifier's, #1166): in the watchdog's own shell (not the driver,
 * not a subshell) a DEBUG trap sends SIGTERM to the watchdog just before the command RACE_MODE
 * names runs, once, and marks stub/race-fired. "a" is recording the driver's pid; "c" is arming
 * the EXIT trap right after the log is created. Bash 3.2 runs no such hook, so the cases using
 * it are skipped there.
 */
const RACE_HOOK = `case "$0" in
  *r1-evidence-drive.sh) ;;
  *)
    set -o functrace
    trap '
      if [ -z "\${RACE_DONE:-}" ] && [ "\${BASHPID:-}" = "$$" ]; then
        case "\${RACE_MODE:-}" in
          a) if [[ $BASH_COMMAND == driver_pid=?* ]]; then RACE_DONE=1; touch "$STUB_DIR/race-fired"; kill -TERM $$; fi ;;
          c) if [[ $BASH_COMMAND == trap*on_exit*EXIT ]]; then RACE_DONE=1; touch "$STUB_DIR/race-fired"; kill -TERM $$; fi ;;
        esac
      fi
    ' DEBUG
    ;;
esac
`;

/** The major version of the bash these tests run the watchdog with (the one on PATH). */
const BASH_MAJOR = Number(
  spawnSync("bash", ["-c", 'echo "$BASH_VERSINFO"'], { encoding: "utf8" }).stdout.trim(),
);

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
const mutantDirs: string[] = [];

function fixture(opts: { env?: Record<string, string>; driver?: boolean } = {}): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "myco-r1-watchdog-")));
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const myco = join(dir, "myco");
  const results = join(dir, "results");
  for (const d of [bin, stub, join(myco, "scripts")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "df"), FAKE_DF);
  chmodSync(join(bin, "df"), 0o755);
  writeFileSync(join(bin, "date"), FAKE_DATE);
  chmodSync(join(bin, "date"), 0o755);
  writeFileSync(join(dir, "race-hook.bash"), RACE_HOOK);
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
  for (const name of ["child.pid", "keeper.pid"]) {
    const c = join(f.stub, name);
    if (existsSync(c)) out.push(Number(readFileSync(c, "utf8").trim()));
  }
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
    // A stub just sent SIGKILL may still write one more file here before it dies; retry
    // instead of failing on ENOTEMPTY (seen once on a loaded macOS runner, #1202 round 3).
    rmSync(f.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const dir of mutantDirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

async function wallCapKills(
  script = WATCHDOG,
  ignoreTerm = false,
  stubSleep?: string,
): Promise<boolean> {
  const f = fixture({
    env: {
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: "1",
      ...(ignoreTerm ? { STUB_IGNORE_TERM: "1" } : {}),
      ...(stubSleep !== undefined ? { STUB_SLEEP: stubSleep } : {}),
    },
  });
  let pids: number[] = [];
  const r = await run(f, script, () => {
    pids = stubPids(f);
  });
  await new Promise((res) => setTimeout(res, 300));
  const ends = endLine(r.log);
  const exit = ignoreTerm ? 137 : 143;
  const breach = /WATCHDOG BREACH WALL_CAP elapsed (\d+)s cap 2s/.exec(r.log);
  return (
    pids.length === 2 &&
    r.code === 70 &&
    r.log.includes("WATCHDOG WALL_CAP_OVERRIDE 2s") &&
    breach !== null &&
    Number(breach[1]) >= 2 &&
    (!ignoreTerm || r.log.includes("WATCHDOG STOP SIGKILL to group")) &&
    ends.length === 1 &&
    (ends[0] ?? "").includes(`driver_exit=${exit} reason=WALL_CAP`) &&
    pids.every((p) => !isAlive(p)) &&
    calls(f).length === 1
  );
}

/**
 * #1299: a test wall-cap override set well above the run's length must not trigger a premature
 * WALL_CAP breach; the driver runs through at least one monitor tick and exits normally.
 */
async function wallCapOverrideAllowsNormalExit(script = WATCHDOG): Promise<boolean> {
  const f = fixture({
    env: {
      MYCO_R1_WATCHDOG_WALL_CAP_S: "300",
      STUB_SLEEP: "2",
    },
  });
  const r = await run(f, script);
  const ends = endLine(r.log);
  return (
    r.code === 0 &&
    r.log.includes("WATCHDOG WALL_CAP_OVERRIDE 300s") &&
    r.log.includes("WATCHDOG LIVE ") &&
    !r.log.includes("WATCHDOG BREACH WALL_CAP") &&
    !r.log.includes("WATCHDOG STOP") &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=0 reason=DRIVER_EXIT") &&
    calls(f).length === 1
  );
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * #1166 (mutant A of the #1178 verifier): at the wall cap the stub answers SIGTERM by leaving a
 * keeper in its own group and exiting 125. SIGKILL is sent only while the driver lives, so the
 * keeper must outlive the watchdog.
 */
async function keeperOutlivesExit125(script = WATCHDOG): Promise<boolean> {
  const f = fixture({
    env: {
      STUB_KEEPER: "1",
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: "2",
    },
  });
  const r = await run(f, script);
  await sleep(300);
  const keeper = join(f.stub, "keeper.pid");
  const keeperAlive = existsSync(keeper) && isAlive(Number(readFileSync(keeper, "utf8").trim()));
  const ends = endLine(r.log);
  return (
    keeperAlive &&
    r.code === 70 &&
    !r.log.includes("WATCHDOG STOP SIGKILL") &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=125 reason=WALL_CAP")
  );
}

/**
 * #1166 (mutant B of the #1178 verifier): SIGTERM to the watchdog while the driver ignores it,
 * then SIGHUP during the kill grace. The second signal must change nothing: one END, for the
 * first signal, and the SIGKILL still sent.
 */
async function secondSignalInGraceEndsOnce(script = WATCHDOG): Promise<boolean> {
  const f = fixture({ env: { STUB_IGNORE_TERM: "1", MYCO_R1_WATCHDOG_KILL_GRACE_S: "3" } });
  let pids: number[] = [];
  const r = await run(f, script, async (child) => {
    pids = stubPids(f);
    child.kill("SIGTERM");
    const until = Date.now() + 15_000;
    while (!readLog(f).includes("WATCHDOG STOP SIGTERM")) {
      if (Date.now() > until) throw new Error("the watchdog never stopped the driver");
      await sleep(20);
    }
    await sleep(300);
    child.kill("SIGHUP");
  });
  await sleep(300);
  const ends = endLine(r.log);
  return (
    pids.length === 2 &&
    r.code === 143 &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=137 reason=SIGNAL_TERM") &&
    r.log.includes("WATCHDOG STOP SIGKILL to group") &&
    pids.every((p) => !isAlive(p))
  );
}

/** The ps state of each pid still alive, for a failure message. */
function psState(pids: number[]): string {
  const r = spawnSync("ps", ["-o", "pid=,stat=,command=", "-p", pids.join(",")], {
    encoding: "utf8",
  });
  return r.stdout.trim() || "(none alive)";
}

/**
 * Waits up to `ms` for `done`. On a timeout it throws with the watchdog's log and the ps state
 * of the watchdog and the driver, so a case that cannot end fails with its evidence instead of
 * at vitest's timeout with none (#1166: the group-SIGINT case once timed out on macOS CI).
 */
async function endsWithin(
  done: Promise<number | null>,
  ms: number,
  f: Fixture,
  pids: number[],
): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((r) => {
    timer = setTimeout(() => r("late"), ms);
  });
  const first = await Promise.race([done, late]);
  clearTimeout(timer);
  if (first === "late")
    throw new Error(
      `the watchdog did not exit within ${ms} ms\n--- ps\n${psState(pids)}\n--- log\n${readLog(f)}`,
    );
  return first;
}

/**
 * #1166 races (a) and (c), hit on purpose with the BASH_ENV hook. (a): SIGTERM just before the
 * driver's pid is recorded must still stop the driver and log END for SIGNAL_TERM. (c): SIGTERM
 * just after the log is created must still log END (driver_exit=unknown) and start no driver.
 */
async function raceHandled(mode: "a" | "c", script = WATCHDOG): Promise<boolean> {
  const f = fixture({
    env: { RACE_MODE: mode, STUB_SLEEP: "4", MYCO_R1_WATCHDOG_KILL_GRACE_S: "5" },
  });
  f.env.BASH_ENV = join(f.dir, "race-hook.bash");
  const r = await run(f, script);
  await sleep(300);
  const fired = existsSync(join(f.stub, "race-fired"));
  const ends = endLine(r.log);
  if (mode === "a") {
    // The SIGTERM lands while the driver is still starting (often before the shim's setsid),
    // so it may never have run: the stopped pid is the one the STOP line names.
    const stopped = Number(/WATCHDOG STOP SIGTERM to group (\d+)/.exec(r.log)?.[1] ?? 0);
    return (
      fired &&
      r.code === 143 &&
      ends.length === 1 &&
      /driver_exit=(143|137) reason=SIGNAL_TERM/.test(ends[0] ?? "") &&
      stopped > 1 &&
      !isAlive(stopped) &&
      calls(f).length <= 1 &&
      stubPids(f).every((p) => !isAlive(p))
    );
  }
  return (
    fired &&
    r.code === 143 &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=unknown reason=SIGNAL_TERM") &&
    calls(f).length === 0
  );
}

/**
 * #1166 (verifier N3): the mask in on_exit, alone. At the wall cap, with a driver that ignores
 * SIGTERM, a SIGHUP during the kill grace must change nothing: one END for WALL_CAP, SIGKILL
 * still sent, exit 70.
 */
async function signalInBreachGraceIgnored(script = WATCHDOG): Promise<boolean> {
  const f = fixture({
    env: {
      STUB_IGNORE_TERM: "1",
      MYCO_R1_WATCHDOG_WALL_CAP_S: "2",
      MYCO_R1_WATCHDOG_KILL_GRACE_S: "3",
    },
  });
  let pids: number[] = [];
  const r = await run(f, script, async (child) => {
    pids = stubPids(f);
    const until = Date.now() + 15_000;
    while (!readLog(f).includes("WATCHDOG STOP SIGTERM")) {
      if (Date.now() > until) throw new Error("the watchdog never stopped the driver");
      await sleep(20);
    }
    await sleep(300);
    child.kill("SIGHUP");
  });
  await sleep(300);
  const ends = endLine(r.log);
  return (
    pids.length === 2 &&
    r.code === 70 &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=137 reason=WALL_CAP") &&
    r.log.includes("WATCHDOG STOP SIGKILL to group") &&
    !r.log.includes("WATCHDOG SIGNAL HUP") &&
    pids.every((p) => !isAlive(p))
  );
}

/**
 * #1166: the mask in on_signal, alone. SIGTERM to the watchdog while date is slow (so the
 * watchdog sits in its SIGNAL note for a second), then SIGHUP inside that second: END is for
 * SIGNAL_TERM, exit 143, and no SIGNAL HUP line.
 */
async function signalInSignalNoteIgnored(script = WATCHDOG): Promise<boolean> {
  const f = fixture({ env: { MYCO_R1_WATCHDOG_INTERVAL_S: "300" } });
  const r = await run(f, script, async (child) => {
    const until = Date.now() + 15_000;
    while (!readLog(f).includes("WATCHDOG DRIVER_START")) {
      if (Date.now() > until) throw new Error("no DRIVER_START line");
      await sleep(20);
    }
    writeFileSync(join(f.stub, "date-stall"), "");
    child.kill("SIGTERM");
    await waitFor(join(f.stub, "date-stalled"));
    await sleep(200);
    child.kill("SIGHUP");
    await sleep(100);
    rmSync(join(f.stub, "date-stall"), { force: true });
  });
  const ends = endLine(r.log);
  return (
    r.code === 143 &&
    ends.length === 1 &&
    (ends[0] ?? "").includes("driver_exit=143 reason=SIGNAL_TERM") &&
    !r.log.includes("WATCHDOG SIGNAL HUP")
  );
}

/**
 * One group SIGINT to a watchdog (run with `bash`) that leads its own group, sent the moment
 * the stub driver has started: whether it acted on it (exit 130, SIGNAL INT, END for
 * SIGNAL_INT, driver stopped). Bounded at 30 s, like the case above.
 */
async function groupSigintActedOn(bash: string): Promise<boolean> {
  const f = fixture({ env: { STUB_SLEEP: "300", MYCO_R1_WATCHDOG_KILL_GRACE_S: "5" } });
  const child = spawn(bash, [WATCHDOG, ...f.args], { env: f.env, stdio: "ignore", detached: true });
  running.push(child);
  const done = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  await waitFor(join(f.stub, "started"));
  const [pid] = ids(f);
  process.kill(-(child.pid as number), "SIGINT");
  const code = await endsWithin(done, 30_000, f, [child.pid as number, pid as number]);
  const log = readLog(f);
  return (
    code === 130 &&
    log.includes("WATCHDOG SIGNAL INT") &&
    (endLine(log)[0] ?? "").includes("driver_exit=143 reason=SIGNAL_INT") &&
    !isAlive(pid as number)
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

  it("does not breach the wall cap early when MYCO_R1_WATCHDOG_WALL_CAP_S exceeds the run's length", async () => {
    expect(await wallCapOverrideAllowsNormalExit()).toBe(true);
  });

  it("never SIGKILLs the group after the driver exited 125: its lock keeper outlives the watchdog", async () => {
    expect(await keeperOutlivesExit125()).toBe(true);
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

  it("a second signal during the kill grace gives one END, for the first signal, and the SIGKILL is still sent", async () => {
    expect(await secondSignalInGraceEndsOnce()).toBe(true);
  });

  it.skipIf(BASH_MAJOR < 4)(
    "race (a): SIGTERM just before the driver's pid is recorded still stops the driver and logs END",
    async () => {
      expect(await raceHandled("a")).toBe(true);
    },
  );

  it.skipIf(BASH_MAJOR < 4)(
    "race (c): SIGTERM just after the log is created still logs END and starts no driver",
    async () => {
      expect(await raceHandled("c")).toBe(true);
    },
  );

  it("a signal during the kill grace of a wall-cap stop changes nothing (the on_exit mask)", async () => {
    expect(await signalInBreachGraceIgnored()).toBe(true);
  });

  it("a second signal while the first is being logged changes nothing (the on_signal mask)", async () => {
    expect(await signalInSignalNoteIgnored()).toBe(true);
  });

  it("40 group SIGINTs under /bin/bash, sent the moment the driver started, are all acted on", {
    timeout: 180_000,
  }, async () => {
    const bash = existsSync("/bin/bash") ? "/bin/bash" : "bash";
    let acted = 0;
    for (let batch = 0; batch < 10; batch++) {
      const results = await Promise.all([0, 1, 2, 3].map(() => groupSigintActedOn(bash)));
      acted += results.filter(Boolean).length;
    }
    expect(acted).toBe(40);
  });

  it("SIGINT to the watchdog's own group never reaches the driver", async () => {
    // The watchdog leads its own group here, so a group signal is what a terminal would send.
    // A 5 s kill grace: a driver that outlived the watchdog's SIGTERM fails the driver_exit=143
    // check below within seconds, instead of hiding behind the default 120 s grace (#1166).
    const f = fixture({ env: { STUB_SLEEP: "300", MYCO_R1_WATCHDOG_KILL_GRACE_S: "5" } });
    const child = spawn("bash", [WATCHDOG, ...f.args], {
      env: f.env,
      stdio: "ignore",
      detached: true,
    });
    running.push(child);
    const done = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    await waitFor(join(f.stub, "started"));
    const [pid] = ids(f);
    process.kill(-(child.pid as number), "SIGINT");
    expect(await endsWithin(done, 30_000, f, [child.pid as number, pid as number])).toBe(130);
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

  it("after a driver refusal the run id is used up (exit 3) until the log is renamed aside, as the header says", async () => {
    const f = fixture({ env: { STUB_REFUSE: "10" } });
    const first = await run(f);
    expect(first.code).toBe(10);
    expect(endLine(first.log)[0]).toContain("driver_exit=10 reason=DRIVER_EXIT");
    expect(existsSync(join(f.results, "drive-logs", RUN_ID))).toBe(false);
    delete f.env.STUB_REFUSE;
    f.env.STUB_SLEEP = "0";
    const retry = await run(f);
    expect(retry.code).toBe(3);
    expect(retry.stderr).toContain("REFUSED: WATCHDOG_LOG_EXISTS");
    expect(calls(f)).toHaveLength(1);
    const aside = join(f.results, "drive-logs", `${RUN_ID}.watchdog.refused-1.log`);
    renameSync(logPath(f), aside);
    const renamed = await run(f);
    expect(renamed.code).toBe(0);
    expect(endLine(renamed.log)[0]).toContain("driver_exit=0 reason=DRIVER_EXIT");
    expect(calls(f)).toHaveLength(2);
    expect(readFileSync(aside, "utf8")).toBe(first.log);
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
  /** A mutant copy of the watchdog in a temp directory removed after the test (#1166). */
  function mutant(name: string, from: string, to: string, all = false): string {
    expect(source.includes(from), `${name}: mutation target not found`).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "myco-r1-watchdog-mutant-"));
    mutantDirs.push(dir);
    const path = join(dir, `${name}.sh`);
    writeFileSync(path, all ? source.replaceAll(from, to) : source.replace(from, to));
    return path;
  }

  it("A. sending SIGKILL whether or not the driver lives fails the exit-125 keeper case", async () => {
    const m = mutant(
      "kill-after-exit",
      '  if alive; then\n    note "STOP SIGKILL',
      '  if true; then\n    note "STOP SIGKILL',
    );
    expect(await keeperOutlivesExit125(m)).toBe(false);
  });

  it("removing only the on_exit mask fails the wall-cap grace case", async () => {
    const m = mutant(
      "no-exit-mask",
      "  trap '' HUP INT QUIT TERM\n  local status=$1\n",
      "  local status=$1\n",
    );
    expect(await signalInBreachGraceIgnored(m)).toBe(false);
  });

  it("removing only the on_signal mask fails the signal-note case", async () => {
    const m = mutant(
      "no-signal-mask",
      "  trap '' HUP INT QUIT TERM\n  reason=SIGNAL_$1\n",
      "  reason=SIGNAL_$1\n",
    );
    expect(await signalInSignalNoteIgnored(m)).toBe(false);
  });

  it.skipIf(BASH_MAJOR < 4)(
    "acting on a remembered signal only after the launch (no first dispatch) fails race (c)",
    async () => {
      const m = mutant(
        "no-first-dispatch",
        "trap 'on_exit $?' EXIT\ndispatch\n",
        "trap 'on_exit $?' EXIT\n",
      );
      expect(await raceHandled("c", m)).toBe(false);
    },
  );

  it.skipIf(BASH_MAJOR < 4)(
    "never acting on a signal remembered during the launch (no second dispatch) fails race (a)",
    async () => {
      const m = mutant(
        "no-second-dispatch",
        "trap 'on_signal TERM 143' TERM\ndispatch\n",
        "trap 'on_signal TERM 143' TERM\n",
      );
      expect(await raceHandled("a", m)).toBe(false);
    },
  );

  it.skipIf(BASH_MAJOR < 4)("no deferral traps at all (round 1) fails race (c)", async () => {
    const m = mutant(
      "no-deferral",
      "trap 'defer HUP 129' HUP\ntrap 'defer INT 130' INT\ntrap 'defer QUIT 131' QUIT\ntrap 'defer TERM 143' TERM\n",
      "",
    );
    expect(await raceHandled("c", m)).toBe(false);
  });

  it("B. removing the signal masks fails the second-signal-in-grace case", async () => {
    const m = mutant("no-signal-masks", "  trap '' HUP INT QUIT TERM\n", "", true);
    expect(source.split("  trap '' HUP INT QUIT TERM\n")).toHaveLength(3);
    expect(await secondSignalInGraceEndsOnce(m)).toBe(false);
  });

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
      '"$WALL_CAP_EXIT") reason=WALL_CAP',
      '"$WALL_CAP_EXIT") driver_pid= reason=WALL_CAP',
    );
    expect(await wallCapKills(m)).toBe(false);
  });

  it("breaching the wall cap at once whenever MYCO_R1_WATCHDOG_WALL_CAP_S is set fails the override normal-exit case (#1299)", async () => {
    const m = mutant(
      "premature-wall-cap-override",
      '    if [ "$elapsed" -ge "$wall_cap" ]; then',
      '    if [ "$elapsed" -ge "$wall_cap" ] || [ "$wall_cap" != "$WALL_CAP_DEFAULT_S" ]; then',
    );
    expect(await wallCapOverrideAllowsNormalExit(m)).toBe(false);
  });

  it("comparing elapsed with -lt instead of -ge on the wall cap fails the override normal-exit case (#1299)", async () => {
    const m = mutant(
      "wall-cap-lt",
      '    if [ "$elapsed" -ge "$wall_cap" ]; then',
      '    if [ "$elapsed" -lt "$wall_cap" ]; then',
    );
    expect(await wallCapOverrideAllowsNormalExit(m)).toBe(false);
  });

  it("ignoring MYCO_R1_WATCHDOG_WALL_CAP_S at assignment fails the override normal-exit and wall-cap cases (#1299)", async () => {
    const m = mutant(
      "ignore-wall-cap-override-assign",
      `wall_cap=\${MYCO_R1_WATCHDOG_WALL_CAP_S:-$WALL_CAP_DEFAULT_S}`,
      "wall_cap=$WALL_CAP_DEFAULT_S",
    );
    expect(await wallCapOverrideAllowsNormalExit(m)).toBe(false);
    expect(await wallCapKills(m, false, "4")).toBe(false);
  });

  it("comparing elapsed against WALL_CAP_DEFAULT_S instead of wall_cap fails the wall-cap case (#1299)", async () => {
    const m = mutant(
      "ignore-wall-cap-override-check",
      '    if [ "$elapsed" -ge "$wall_cap" ]; then',
      '    if [ "$elapsed" -ge "$WALL_CAP_DEFAULT_S" ]; then',
    );
    expect(await wallCapKills(m, false, "4")).toBe(false);
  });
});
