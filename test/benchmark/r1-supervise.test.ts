/**
 * scripts/r1-supervise.sh with fakes only: a stub watchdog in a fake Myco checkout (it writes
 * the watchdog log, a RECORD.md line and an END line as the real watchdog and driver do), a
 * four-task fake pre-registration, and df, colima and uptime shadowed on PATH. No VM, Docker,
 * model call, VM lock or real driver is touched.
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SUPERVISE = join(ROOT, "scripts/r1-supervise.sh");
const TASKS = ["t0", "t1", "t2", "t3"];
const ARMS = ["no-gate", "gate-before-done", "self-check"];
const SLOW = { timeout: 60_000 };

const STUB_WATCHDOG = `#!/bin/bash
task=$5 arm=$6 prefix=$7 root=$8
run=$prefix-$task
log=$root/drive-logs/$run.watchdog.log
[ -e "$log" ] && exit 3
mkdir -p "$root/drive-logs"
echo "x WATCHDOG DRIVER_START" >> "$log"
echo "$run $arm" >> "$STUB_DIR/calls"
if [ -f "$STUB_DIR/refuse-once" ]; then
  rm "$STUB_DIR/refuse-once"
  echo "x WATCHDOG END driver_exit=10 reason=DRIVER_EXIT elapsed=0s" >> "$log"
  exit 0
fi
sleep "$(cat "$STUB_DIR/sleep" 2>/dev/null || echo 0)"
mkdir -p "$root/$run/claude-code"
if [ -f "$STUB_DIR/limit-once" ]; then
  rm "$STUB_DIR/limit-once"
  echo "Claude AI usage limit reached" > "$root/$run/claude-code/claude.stderr"
fi
echo "- run $run, task $task, arm $arm: launch exit 0" >> "$root/RECORD.md"
echo "x WATCHDOG END driver_exit=0 reason=DRIVER_EXIT elapsed=1s" >> "$log"
`;

const FAKE_DF = `#!/bin/bash
free=104857600
[ -f "$STUB_DIR/df-free" ] && free=$(cat "$STUB_DIR/df-free")
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "fake 209715200 1 $free 1% /"
`;
const FAKE_COLIMA = `#!/bin/bash
echo "$@" >> "$STUB_DIR/colima-calls"
[ -f "$STUB_DIR/colima-down" ] && exit 1
exit 0
`;
const FAKE_UPTIME = `#!/bin/bash
load=0.50
[ -f "$STUB_DIR/load" ] && load=$(cat "$STUB_DIR/load")
echo "10:00  up 1 day, 2 users, load averages: $load 1.00 1.00"
`;

let dir = "";
const children: ChildProcess[] = [];

function setup() {
  dir = mkdtempSync(join(tmpdir(), "myco-supervise-test-"));
  const myco = join(dir, "myco");
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const results = join(dir, "results");
  for (const d of [join(myco, "scripts"), bin, stub, results]) mkdirSync(d, { recursive: true });
  const exe = (p: string, body: string) => {
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  exe(join(myco, "scripts/r1-evidence-watchdog.sh"), STUB_WATCHDOG);
  exe(join(bin, "df"), FAKE_DF);
  exe(join(bin, "colima"), FAKE_COLIMA);
  exe(join(bin, "uptime"), FAKE_UPTIME);
  const prereg = join(dir, "prereg.json");
  writeFileSync(
    prereg,
    JSON.stringify({
      arms: ARMS.map((id) => ({ id })),
      armBSplit: {
        decidable: ["t1"],
        uncertainOnRealFiles: ["t3"],
        uncertain: ["t0"],
        unsupported: [],
        profileFamily: ["t2"],
      },
    }),
  );
  const tasks = join(dir, "tasks.txt");
  writeFileSync(tasks, `${TASKS.join("\n")}\n`);
  return { myco, bin, stub, results, prereg, tasks };
}

type Env = ReturnType<typeof setup>;

function start(e: Env, extra: Record<string, string> = {}, tasks = e.tasks) {
  const child = spawn(
    "bash",
    [SUPERVISE, e.myco, e.prereg, tasks, "img@sha256:abc", e.results, "mr1t", "/opt/gate {taskId}"],
    {
      env: {
        PATH: `${e.bin}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        STUB_DIR: e.stub,
        MYCO_R1_SUPERVISE_POLL_S: "1",
        MYCO_R1_SUPERVISE_LOAD_POLL_S: "1",
        MYCO_R1_SUPERVISE_LOCK_RETRY_S: "0",
        MYCO_R1_SUPERVISE_LIMIT_SLEEP_S: "1",
        ...extra,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  children.push(child);
  const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
  return { child, exited };
}

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const lines = (p: string) => read(p).split("\n").filter(Boolean);
const calls = (e: Env) => lines(join(e.stub, "calls"));
const records = (e: Env) => lines(join(e.results, "RECORD.md"));

async function until(pred: () => boolean, ms = 30_000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The (task, arm) pairs of RECORD.md, ignoring trials a ledger marks USAGE_LIMIT. */
function recordedPairs(e: Env) {
  const limited = new Set(
    lines(join(e.results, "supervise/ledger.tsv"))
      .map((l) => l.split("\t"))
      .filter((f) => f[1] === "USAGE_LIMIT")
      .map((f) => f[0]),
  );
  return records(e)
    .map((l) => /^- run (\S+), task (\S+), arm (\S+):/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && !limited.has(m[1]))
    .map((m) => `${m[2]} ${m[3]}`);
}

const ALL_PAIRS = TASKS.flatMap((t) => ARMS.map((a) => `${t} ${a}`)).sort();

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("r1-supervise.sh", () => {
  it(
    "runs every trial once, task by task, with the arm order rotating (abc, bca, cab)",
    SLOW,
    async () => {
      const e = setup();
      const { exited } = start(e);
      expect(await exited).toBe(0);
      expect(calls(e)).toEqual([
        "mr1ta-t0 no-gate",
        "mr1tb-t0 gate-before-done",
        "mr1tc-t0 self-check",
        "mr1tb-t1 gate-before-done",
        "mr1tc-t1 self-check",
        "mr1ta-t1 no-gate",
        "mr1tc-t2 self-check",
        "mr1ta-t2 no-gate",
        "mr1tb-t2 gate-before-done",
        "mr1ta-t3 no-gate",
        "mr1tb-t3 gate-before-done",
        "mr1tc-t3 self-check",
      ]);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      expect(read(join(e.results, "supervise/progress.txt"))).toMatch(
        /state=COMPLETE done 12\/12 last=mr1tc-t3\(RECORDED\) causes: RECORDED=12/,
      );
    },
  );

  it(
    "resumes at the right trial after a SIGKILL mid-trial, with no duplicate RECORD line",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(join(e.stub, "sleep"), "2");
      const first = start(e);
      await until(() => calls(e).length === 5);
      first.child.kill("SIGKILL");
      await first.exited;
      // Trial 5 is still running under its (orphaned) watchdog; the restart must wait for it,
      // not launch it again.
      writeFileSync(join(e.stub, "sleep"), "0");
      const second = start(e);
      expect(await second.exited).toBe(0);
      const ids = calls(e).map((c) => c.split(" ")[0]);
      expect(ids.length).toBe(12);
      expect(new Set(ids).size).toBe(12);
      const recordIds = records(e).map((l) => l.split(" ")[2]);
      expect(recordIds.length).toBe(12);
      expect(new Set(recordIds).size).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      expect(read(join(e.results, "supervise/supervise.log"))).toMatch(
        /CLASSIFIED trial 5\/12 mr1tc-t1 RECORDED/,
      );
    },
  );

  it("pauses on a usage limit and reruns only that trial, under a new run id", SLOW, async () => {
    const e = setup();
    writeFileSync(join(e.stub, "limit-once"), "");
    const { exited } = start(e);
    expect(await exited).toBe(0);
    expect(calls(e).slice(0, 3)).toEqual([
      "mr1ta-t0 no-gate",
      "mr1ta-r1-t0 no-gate",
      "mr1tb-t0 gate-before-done",
    ]);
    expect(calls(e).length).toBe(13);
    const log = read(join(e.results, "supervise/supervise.log"));
    expect(log).toMatch(
      /USAGE_LIMIT_PAUSE mr1ta-t0: sleeping 1s until the reset, then rerunning this trial only/,
    );
    expect(read(join(e.results, "supervise/ledger.tsv"))).toMatch(
      /^mr1ta-t0\tUSAGE_LIMIT\tt0\tno-gate\t/m,
    );
    // Nothing skipped: every pair has exactly one counted record.
    expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    expect(read(join(e.results, "supervise/progress.txt"))).toMatch(/done 12\/12 .*USAGE_LIMIT=1/);
  });

  it(
    "retries a held lock under the next suffixed run prefix and keeps the refused log",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(join(e.stub, "refuse-once"), "");
      const { exited } = start(e);
      expect(await exited).toBe(0);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      const logs = readdirSync(join(e.results, "drive-logs"));
      expect(logs).toContain("mr1ta-t0.watchdog.log");
      expect(read(join(e.results, "drive-logs/mr1ta-t0.watchdog.log"))).toMatch(/driver_exit=10/);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "stops before launching when colima is down (exit 6) or disk is at the floor (exit 3)",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(join(e.stub, "colima-down"), "");
      expect(await start(e).exited).toBe(6);
      expect(calls(e)).toEqual([]);
      expect(read(join(e.stub, "colima-calls"))).toMatch(/status -p myco-r1/);
      rmSync(join(e.stub, "colima-down"));
      writeFileSync(join(e.stub, "df-free"), "10485760");
      expect(await start(e).exited).toBe(3);
      expect(calls(e)).toEqual([]);
      expect(read(join(e.results, "supervise/progress.txt"))).toMatch(
        /state=STOPPED_DISK done 0\/12/,
      );
    },
  );

  it("waits while the 1-minute load is 10 or more", SLOW, async () => {
    const e = setup();
    writeFileSync(join(e.stub, "load"), "10.00");
    const { exited } = start(e);
    await until(() => read(join(e.results, "supervise/supervise.log")).includes("LOAD_WAIT"));
    expect(calls(e)).toEqual([]);
    writeFileSync(join(e.stub, "load"), "9.99");
    expect(await exited).toBe(0);
    expect(calls(e).length).toBe(12);
  });

  it("allows one supervisor per results root (exit 11)", SLOW, async () => {
    const e = setup();
    writeFileSync(join(e.stub, "sleep"), "3");
    const first = start(e);
    await until(() => calls(e).length === 1);
    expect(await start(e).exited).toBe(11);
    first.child.kill("SIGKILL");
  });

  it(
    "refuses a task list that is not exactly the pre-registered tasks (exit 2)",
    SLOW,
    async () => {
      const e = setup();
      const short = join(dir, "short.txt");
      writeFileSync(short, "t0\nt1\nt2\n");
      expect(await start(e, {}, short).exited).toBe(2);
      const dup = join(dir, "dup.txt");
      writeFileSync(dup, "t0\nt1\nt2\nt3\nt3\n");
      expect(await start(e, {}, dup).exited).toBe(2);
      expect(calls(e)).toEqual([]);
    },
  );
});
