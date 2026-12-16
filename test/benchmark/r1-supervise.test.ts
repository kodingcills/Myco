/**
 * scripts/r1-supervise.sh and scripts/r1-supervise-classify.ts with fakes only: a stub watchdog
 * in a fake Myco checkout (it writes the watchdog log, the route's on-disk files under
 * `<run>/claude-code/<run id>/`, a RECORD.md line and an END line as the real watchdog, route and
 * driver do), a four-task fake pre-registration, and df, colima and uptime shadowed on PATH. No
 * VM, Docker, model call, VM lock or real driver is touched.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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
import { afterAll, afterEach, describe, expect, it, onTestFinished } from "vitest";
import {
  classifyRunDir,
  classifyTraj,
  classifyTrial,
} from "../../scripts/r1-supervise-classify.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const SUPERVISE = join(ROOT, "scripts/r1-supervise.sh");
const TASKS = ["t0", "t1", "t2", "t3"];
const ARMS = ["no-gate", "gate-before-done", "self-check"];
const SLOW = { timeout: 90_000 };

/** The route's record of an errored Claude result (myco_claude_code_agent.py), no free text. */
const TURN_ERROR_EPISODE =
  '{"event": "turn-end", "isError": true, "numTurns": 1, "subtype": "success", "turn": 1}\n' +
  '{"code": "CLAUDE_TURN_ERROR", "event": "harness-fault"}\n';
const CLEAN_EPISODE =
  '{"event": "turn-end", "isError": false, "numTurns": 3, "subtype": "success", "turn": 1}\n';
const LIMIT_STDERR = "Claude AI usage limit reached\n";
const RATE_429_STDERR = "API Error (429 rate_limit_error) - Retrying in 1 seconds (attempt 1/10)\n";

/**
 * Control files in $STUB_DIR, each consumed by the next launch that sees it ("-always" files are
 * not consumed): refuse10-once (lock held), refuse2-always (RUNNER_IMAGE_REQUIRED), disk3-once
 * (DISK_FLOOR), exists3-once (RUN_DIR_EXISTS), stamp30-once (exit 30, no RECORD line),
 * limit-once (usage-limit text on stderr), turnerr-once / turnerr-always (the route's turn-error
 * records with an empty stderr), rate429-once (a 429 retry line on a trial that completed),
 * cleanlimit-once / cleanlimit-epoch-once / cleanlimit-wait-once (a quota reported as a clean
 * result: the claimless result text as the DONE step's `response` in traj.jsonl, as upstream
 * lib_run_single writes it; the epoch variant is round 2's exact repro, `|<now+3600>`; the WAIT
 * variant is the gate arm's replaced DONE), traj-missing-once / traj-empty-once /
 * traj-malformed-once / traj-array-once (broken traj.jsonl), sleep (seconds the trial runs).
 * Every other trial writes a traj.jsonl with a tool step and a DONE step whose response ends in
 * the claim line, as a real trial does. The stub writes its pid to $STUB_DIR/wpid.
 */
const STUB_WATCHDOG = `#!/bin/bash
myco=$2 task=$5 arm=$6 prefix=$7 root=$8
run=$prefix-$task
log=$root/drive-logs/$run.watchdog.log
[ -e "$log" ] && exit 3
echo $$ > "$STUB_DIR/wpid"
mkdir -p "$root/drive-logs"
echo "x WATCHDOG DRIVER_START" >> "$log"
echo "$run $arm $(date +%s)" >> "$STUB_DIR/calls"
take() { [ -f "$STUB_DIR/$1" ] && { rm "$STUB_DIR/$1"; return 0; }; return 1; }
refuse() { echo "REFUSED: $1" >> "$log"; echo "x WATCHDOG END driver_exit=$2 reason=DRIVER_EXIT elapsed=0s" >> "$log"; exit "$2"; }
take refuse10-once && refuse VM_LOCKED 10
if [ -n "\${MYCO_VM_LOCK_PATH:-}" ] && [ -e "$MYCO_VM_LOCK_PATH" ] && ! python3 -I "$STUB_DIR/check-lock.py" "$MYCO_VM_LOCK_PATH"; then
  refuse VM_LOCKED 10
fi
if [ -f "$STUB_DIR/fake-driver" ]; then
  bash "$myco/scripts/r1-evidence-drive.sh" "$@" &
  sleep 0.2
  exit 0
fi
[ -f "$STUB_DIR/refuse2-always" ] && refuse RUNNER_IMAGE_REQUIRED 2
take disk3-once && refuse DISK_FLOOR 3
[ -f "$STUB_DIR/disk3-always" ] && refuse DISK_FLOOR 3
take exists3-once && refuse RUN_DIR_EXISTS 3
sleep "$(cat "$STUB_DIR/sleep" 2>/dev/null || echo 0)"
rd=$root/$run/claude-code/$run
mkdir -p "$rd"
: > "$rd/claude.stderr"
printf '%s\\n' '${CLEAN_EPISODE.trim()}' > "$rd/episode.jsonl"
if take limit-once; then printf '%s' '${LIMIT_STDERR}' > "$rd/claude.stderr"; fi
if take limit-epoch-once; then printf 'Claude AI usage limit reached|%s\\n' "$(( $(date +%s) - 25 ))" > "$rd/claude.stderr"; fi
if take auth-once; then printf 'Please run /login\\n' > "$rd/claude.stderr"; fi
if take billing-once; then printf 'Credit balance is too low\\n' > "$rd/claude.stderr"; fi
if take stderr-dir-once; then rm -f "$rd/claude.stderr"; mkdir -p "$rd/claude.stderr"; fi
if take turnerr-once || [ -f "$STUB_DIR/turnerr-always" ]; then printf '%s' '${TURN_ERROR_EPISODE}' > "$rd/episode.jsonl"; fi
if take turnerr-only-once; then printf '{"event": "turn-end", "isError": true, "numTurns": 1, "subtype": "error", "turn": 1}\\n' > "$rd/episode.jsonl"; fi
if take rate429-once; then printf '%s' '${RATE_429_STDERR}' > "$rd/claude.stderr"; fi
td=$root/$run/pyautogui/screenshot/claude-code/libreoffice_calc/$task
mkdir -p "$td"
tool='{"step_num": 1, "action": {"action_type": "tool_use", "name": "computer"}, "response": "Opening the file.", "reward": 0, "done": false}'
done_step() { printf '{"step_num": 2, "action": {"action_type": "%s", "raw_response": "%s"}, "response": "%s", "reward": 0, "done": true}' "$1" "$2" "$2"; }
if take cleanlimit-epoch-once; then
  msg="Claude AI usage limit reached|$(( $(date +%s) + 3600 ))"
  printf '{"step_num": 1, "action": {"action_type": "DONE", "raw_response": "%s"}, "response": "%s", "reward": 0, "done": true}\\n' "$msg" "$msg" > "$td/traj.jsonl"
elif take cleanlimit-short-epoch-once; then
  msg="Claude AI usage limit reached|$(( $(date +%s) - 25 ))"
  printf '{"step_num": 1, "action": {"action_type": "DONE", "raw_response": "%s"}, "response": "%s", "reward": 0, "done": true}\\n' "$msg" "$msg" > "$td/traj.jsonl"
elif take cleanlimit-once; then
  printf '%s\\n%s\\n' "$tool" "$(done_step DONE 'Claude AI usage limit reached')" > "$td/traj.jsonl"
elif take cleanlimit-wait-once; then
  printf '%s\\n%s\\n' "$tool" "$(done_step WAIT 'Claude AI usage limit reached')" > "$td/traj.jsonl"
elif take traj-missing-once; then
  :
elif take traj-empty-once; then
  : > "$td/traj.jsonl"
elif take traj-malformed-once; then
  printf '%s\\n{"step_num": 2, "action": \\n' "$tool" > "$td/traj.jsonl"
elif take traj-array-once; then
  printf '%s\\n{"step_num": 2, "action": {"action_type": "DONE"}, "response": ["Claude AI usage limit reached"], "reward": 0, "done": true}\\n' "$tool" > "$td/traj.jsonl"
else
  printf '%s\\n%s\\n' "$tool" "$(done_step DONE 'Saved the sheet.\\nDONE')" > "$td/traj.jsonl"
fi
if take stamp30-once; then refuse IMAGE_DIGEST_NOT_REGISTERED 30; fi
echo "- run $run, task $task, arm $arm: launch exit 0" >> "$root/RECORD.md"
echo "x WATCHDOG END driver_exit=0 reason=DRIVER_EXIT elapsed=1s" >> "$log"
`;

const FAKE_DF = `#!/bin/bash
[ -f "$STUB_DIR/df-broken" ] && exit 1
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
/** Every temp dir this file made (a test may call setup() more than once). */
const dirs: string[] = [];
/**
 * Every supervisor the tests start runs as the leader of its own process group (`detached`).
 * The stub watchdog it starts with nohup, and that stub's `sleep`, stay in that group even when
 * a test SIGKILLs the supervisor or the stub on purpose, so killing the group reaps them all.
 * Without it a stub left sleeping after a test wakes later and recreates its results directory
 * under a sandbox the leak guard has already removed (#1234).
 */
const groups = new Set<number>();
const children: ChildProcess[] = [];

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** SIGKILL every process group the tests started, then wait (bounded) until each is gone. */
async function reapGroups(timeoutMs = 10_000): Promise<void> {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  const t0 = Date.now();
  while ([...groups].some(groupAlive)) {
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(
        `process groups still alive after ${timeoutMs} ms: ${[...groups].filter(groupAlive).join(", ")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  groups.clear();
  children.length = 0;
}

/** Synchronous last resort if the worker exits before the hooks run. */
process.on("exit", () => {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), "myco-supervise-test-"));
  dirs.push(dir);
  const myco = join(dir, "myco");
  const bin = join(dir, "bin");
  const stub = join(dir, "stub");
  const results = join(dir, "results");
  const config = join(dir, "claude-config");
  for (const d of [join(myco, "scripts"), bin, stub, results, config])
    mkdirSync(d, { recursive: true });
  const exe = (p: string, body: string) => {
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  exe(join(myco, "scripts/r1-evidence-watchdog.sh"), STUB_WATCHDOG);
  exe(join(bin, "df"), FAKE_DF);
  exe(join(bin, "colima"), FAKE_COLIMA);
  exe(join(bin, "uptime"), FAKE_UPTIME);
  writeFileSync(
    join(stub, "check-lock.py"),
    [
      "import fcntl, os, sys",
      "fd = os.open(sys.argv[1], os.O_RDONLY)",
      "try:",
      "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
      "except BlockingIOError:",
      "    sys.exit(1)",
      "finally:",
      "    os.close(fd)",
      "",
    ].join("\n"),
  );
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
  return { myco, bin, stub, results, prereg, tasks, config };
}

type Env = ReturnType<typeof setup>;

function start(
  e: Env,
  extra: Record<string, string | undefined> = {},
  tasks = e.tasks,
  flags: string[] = [],
) {
  const env: Record<string, string> = {};
  const all: Record<string, string | undefined> = {
    PATH: `${e.bin}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    STUB_DIR: e.stub,
    MYCO_VM_LOCK_PATH: join(e.stub, "vm.lock"),
    MYCO_R1_RUNNER_IMAGE: `127.0.0.1:5000/myco-r1-runner@sha256:${"a".repeat(64)}`,
    MYCO_R1_CLAUDE_CONFIG_DIR: e.config,
    MYCO_R1_SUPERVISE_POLL_S: "1",
    MYCO_R1_SUPERVISE_LOAD_POLL_S: "1",
    MYCO_R1_SUPERVISE_LOCK_RETRY_S: "0",
    MYCO_R1_SUPERVISE_LIMIT_SLEEP_S: "1",
    MYCO_R1_SUPERVISE_RATE_BACKOFF_S: "1",
    ...extra,
  };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) env[k] = v;
  const child = spawn(
    "bash",
    [
      SUPERVISE,
      ...flags,
      e.myco,
      e.prereg,
      tasks,
      "img@sha256:abc",
      e.results,
      "mr1t",
      "/opt/gate {taskId}",
    ],
    { env, stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  children.push(child);
  if (child.pid !== undefined) groups.add(child.pid);
  // Reap this spawn's group when its test ends, pass, fail or timeout (afterEach and afterAll
  // reap every group again).
  onTestFinished(() => reapGroups());
  const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
  return { child, exited };
}

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const lines = (p: string) => read(p).split("\n").filter(Boolean);
const calls = (e: Env) =>
  lines(join(e.stub, "calls")).map((l) => l.split(" ").slice(0, 2).join(" "));
const callTimes = (e: Env) => lines(join(e.stub, "calls")).map((l) => Number(l.split(" ")[2]));
const records = (e: Env) => lines(join(e.results, "RECORD.md"));
const supLog = (e: Env) => read(join(e.results, "supervise/supervise.log"));
const progressLine = (e: Env) => read(join(e.results, "supervise/progress.txt"));
const touch = (e: Env, name: string, body = "") => writeFileSync(join(e.stub, name), body);

/**
 * Poll progress.txt (every 100 ms, at most `ms`) until it matches `want`. Throws with the last
 * line seen if it never does, or at once if the line shows the trial recorded or the run
 * complete, which a pause must never pass through.
 */
async function waitForProgress(e: Env, want: RegExp, ms = 20_000): Promise<string> {
  const t0 = Date.now();
  let last = "";
  for (;;) {
    last = progressLine(e);
    if (want.test(last)) return last;
    if (/state=COMPLETE|\(RECORDED\)/.test(last))
      throw new Error(`progress passed through a recorded or complete state: ${last.trim()}`);
    if (Date.now() - t0 > ms)
      throw new Error(`progress never matched ${want} within ${ms} ms; last: ${last.trim()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function until(pred: () => boolean, ms = 30_000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The (task, arm) pairs of RECORD.md, ignoring run ids the ledger marks as a harness cause. */
function recordedPairs(e: Env) {
  const harness = new Set(
    lines(join(e.results, "supervise/ledger.tsv"))
      .map((l) => l.split("\t"))
      .filter((f) =>
        /USAGE_LIMIT|RATE_LIMIT|UNREADABLE|AUTH|BILLING|CLASSIFIER_FAILED/.test(f[1] ?? ""),
      )
      .map((f) => f[0]),
  );
  return records(e)
    .map((l) => /^- run (\S+), task (\S+), arm (\S+):/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && !harness.has(m[1]))
    .map((m) => `${m[2]} ${m[3]}`);
}

const ALL_PAIRS = TASKS.flatMap((t) => ARMS.map((a) => `${t} ${a}`)).sort();

async function cleanUp(): Promise<void> {
  try {
    await reapGroups();
  } finally {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    dir = "";
  }
}

afterEach(cleanUp, 20_000);
// Runs after the file whatever happened in it (vitest runs afterAll after a test timeout too):
// nothing the file started may outlive it and write under its sandbox.
afterAll(cleanUp, 20_000);

describe("r1-supervise-classify.ts (the repo's own vocabulary, src/pilot/claude-cli.ts)", () => {
  it("names a usage limit from stderr text, with or without a Claude fault", () => {
    expect(classifyTrial(LIMIT_STDERR, CLEAN_EPISODE)).toBe("USAGE_LIMIT");
    expect(classifyTrial(LIMIT_STDERR, TURN_ERROR_EPISODE)).toBe("USAGE_LIMIT");
  });
  it("reads a Claude turn error with no text (the route keeps no result text) as a possible limit", () => {
    expect(classifyTrial("", TURN_ERROR_EPISODE)).toBe("POSSIBLE_USAGE_LIMIT");
    expect(classifyTrial("", '{"code": "CLAUDE_EXITED", "event": "harness-fault"}\n')).toBe(
      "POSSIBLE_USAGE_LIMIT",
    );
  });
  it("keeps a transient 429 apart from the quota", () => {
    expect(classifyTrial(RATE_429_STDERR, CLEAN_EPISODE)).toBe("CLEAN");
    expect(classifyTrial(RATE_429_STDERR, TURN_ERROR_EPISODE)).toBe("TRANSIENT_RATE_LIMIT");
  });
  it("stops on a lost login or billing text, and is clean otherwise", () => {
    expect(classifyTrial("Please run /login\n", TURN_ERROR_EPISODE)).toBe("AUTH");
    expect(classifyTrial("Credit balance is too low\n", CLEAN_EPISODE)).toBe("BILLING");
    expect(classifyTrial("", CLEAN_EPISODE)).toBe("CLEAN");
    expect(classifyTrial("", '{"code": "TASK_TIME_UP", "event": "harness-fault"}\n')).toBe("CLEAN");
  });
  it("reads a turn-end isError record without a CLAUDE_TURN_ERROR follow-up as POSSIBLE_USAGE_LIMIT (N6)", () => {
    expect(
      classifyTrial(
        "",
        '{"event": "turn-end", "isError": true, "numTurns": 1, "subtype": "error", "turn": 1}\n',
      ),
    ).toBe("POSSIBLE_USAGE_LIMIT");
  });
});

describe("r1-supervise-classify.ts classifyRunDir (R8, R11)", () => {
  it("ranks POSSIBLE_USAGE_LIMIT above missing traj.jsonl (R8) and fails closed without claude-code/ (R11)", () => {
    const base = mkdtempSync(join(tmpdir(), "myco-classify-dir-"));
    dirs.push(base);
    const noRoute = join(base, "no-route");
    mkdirSync(noRoute);
    expect(classifyRunDir(noRoute)).toBe("UNREADABLE");

    const faultNoTraj = join(base, "fault-no-traj");
    const route = join(faultNoTraj, "claude-code", "r1");
    mkdirSync(route, { recursive: true });
    writeFileSync(join(route, "claude.stderr"), "");
    writeFileSync(
      join(route, "episode.jsonl"),
      '{"event": "turn-end", "isError": true, "numTurns": 1, "subtype": "error", "turn": 1}\n',
    );
    expect(classifyRunDir(faultNoTraj)).toBe("POSSIBLE_USAGE_LIMIT");
  });
});

describe("r1-supervise-classify.ts classifyTraj (claimless clean result in traj.jsonl)", () => {
  const step = (type: string, response: unknown) =>
    JSON.stringify({ step_num: 2, action: { action_type: type }, response, reward: 0, done: true });
  const tool = JSON.stringify({ step_num: 1, action: { action_type: "tool_use" }, response: "ok" });
  it("names the quota in a claimless DONE or WAIT response (classOfClaimlessCleanResult)", () => {
    expect(
      classifyTraj(`${tool}\n${step("DONE", "Claude AI usage limit reached|1765000000")}\n`),
    ).toBe("USAGE_LIMIT");
    expect(classifyTraj(`${step("WAIT", "You've hit your limit · resets 3am")}\n`)).toBe(
      "USAGE_LIMIT",
    );
  });
  it("never reclassifies a real claim, and reads only claim steps", () => {
    expect(classifyTraj(`${step("DONE", "I hit the usage limit earlier.\nDONE")}\n`)).toBe("CLEAN");
    expect(classifyTraj(`${step("WAIT", "Checked.\nNOT DONE")}\n`)).toBe("CLEAN");
    expect(
      classifyTraj(
        `${JSON.stringify({ action: { action_type: "tool_use" }, response: "usage limit reached" })}\n`,
      ),
    ).toBe("CLEAN");
  });
  it("fails closed: empty, malformed, non-object or array-wrapped response is UNREADABLE", () => {
    expect(classifyTraj("")).toBe("UNREADABLE");
    expect(classifyTraj("\n\n")).toBe("UNREADABLE");
    expect(classifyTraj(`${tool}\n{"step_num": 2, "action": \n`)).toBe("UNREADABLE");
    expect(classifyTraj(`${tool}\n[1, 2]\n`)).toBe("UNREADABLE");
    expect(classifyTraj(`${tool}\n"DONE"\n`)).toBe("UNREADABLE");
    expect(classifyTraj(`${step("DONE", ["Claude AI usage limit reached"])}\n`)).toBe("UNREADABLE");
    expect(classifyTraj(`${step("DONE", null)}\n`)).toBe("UNREADABLE");
  });
});

describe("r1-supervise.sh", () => {
  it(
    "a quota reported as a clean result (round 2's exact traj.jsonl repro) pauses instead of RECORDED",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "cleanlimit-epoch-once");
      const s = start(e);
      await until(() => supLog(e).includes("USAGE_LIMIT_PAUSE"));
      expect(read(join(e.results, "supervise/ledger.tsv"))).toMatch(
        /^mr1ta-t0\tUSAGE_LIMIT\tt0\tno-gate\t/m,
      );
      // The supervisor rewrites progress.txt just after the log line: poll for the pause state
      // (bounded), never accepting a RECORDED or COMPLETE state on the way.
      const paused = await waitForProgress(e, /state=PAUSED_USAGE_LIMIT until .* done 0\/12/);
      expect(paused).toMatch(/state=PAUSED_USAGE_LIMIT until .* done 0\/12/);
      // The reset epoch (now + 3600) sets the sleep: no further launch while it lasts.
      expect(supLog(e)).toMatch(/USAGE_LIMIT_PAUSE mr1ta-t0: USAGE_LIMIT; sleeping 36[0-3]\ds/);
      await new Promise((r) => setTimeout(r, 2000));
      expect(calls(e)).toEqual(["mr1ta-t0 no-gate"]);
      s.child.kill("SIGKILL");
    },
  );

  it(
    "a clean-result quota in a DONE or WAIT response reruns only that trial, then the run completes",
    SLOW,
    async () => {
      for (const control of ["cleanlimit-once", "cleanlimit-wait-once"]) {
        const e = setup();
        touch(e, control);
        expect(await start(e).exited).toBe(0);
        expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
        expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
        expect(progressLine(e)).toMatch(/done 12\/12 .*USAGE_LIMIT=1/);
      }
    },
  );

  it(
    "fails closed on a missing, empty, malformed or array-wrapped traj.jsonl (exit 8), then continues after a restart",
    SLOW,
    async () => {
      for (const control of [
        "traj-missing-once",
        "traj-empty-once",
        "traj-malformed-once",
        "traj-array-once",
      ]) {
        const e = setup();
        touch(e, control);
        expect(await start(e).exited).toBe(8);
        expect(calls(e)).toEqual(["mr1ta-t0 no-gate"]);
        expect(progressLine(e)).toMatch(/state=STOPPED_UNREADABLE done 0\/12/);
        expect(await start(e).exited).toBe(0);
        expect(calls(e)[1]).toBe("mr1ta-r1-t0 no-gate");
        expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      }
    },
  );

  it(
    "relaunches a trial whose supervisor and watchdog both died with no RECORD or END (N4)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "sleep", "30");
      const first = start(e);
      await until(() => calls(e).length === 1);
      process.kill(Number(read(join(e.stub, "wpid")).trim()), "SIGKILL");
      first.child.kill("SIGKILL");
      await first.exited;
      touch(e, "sleep", "0");
      expect(await start(e).exited).toBe(0);
      expect(supLog(e)).toMatch(/RELAUNCH mr1ta-t0: LOST_NO_END/);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      const recordIds = records(e).map((l) => l.split(" ")[2]);
      expect(new Set(recordIds).size).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "runs every trial once, task by task, with the arm order rotating (abc, bca, cab)",
    SLOW,
    async () => {
      const e = setup();
      expect(await start(e).exited).toBe(0);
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
      expect(progressLine(e)).toMatch(
        /state=COMPLETE done 12\/12 last=mr1tc-t3\(RECORDED\) causes: RECORDED=12/,
      );
    },
  );

  it(
    "resumes at the right trial after a SIGKILL mid-trial, with no duplicate RECORD line",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "sleep", "2");
      const first = start(e);
      await until(() => calls(e).length === 5);
      first.child.kill("SIGKILL");
      await first.exited;
      touch(e, "sleep", "0");
      expect(await start(e).exited).toBe(0);
      const ids = calls(e).map((c) => c.split(" ")[0]);
      expect(ids.length).toBe(12);
      expect(new Set(ids).size).toBe(12);
      const recordIds = records(e).map((l) => l.split(" ")[2]);
      expect(new Set(recordIds).size).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      expect(supLog(e)).toMatch(/CLASSIFIED trial 5\/12 mr1tc-t1 RECORDED/);
    },
  );

  it(
    "checkpoint matches the whole run id: a near-miss RECORD line does not skip a trial (mutant: substring match)",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(
        join(e.results, "RECORD.md"),
        "- run mr1ta-t00, task t00, arm no-gate: launch exit 0\n- run xmr1ta-t0, task t9, arm no-gate: launch exit 0\n",
      );
      expect(await start(e).exited).toBe(0);
      expect(calls(e)[0]).toBe("mr1ta-t0 no-gate");
      expect(calls(e).length).toBe(12);
    },
  );

  it(
    "refuses a takeover when RECORD.md holds a planned (task, arm) under another run id",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(
        join(e.results, "RECORD.md"),
        "- run other-t0, task t0, arm self-check: launch exit 0\n",
      );
      expect(await start(e).exited).toBe(2);
      writeFileSync(
        join(e.results, "RECORD.md"),
        "- run mr1ta-t0, task t0, arm self-check: launch exit 0\n",
      );
      expect(await start(e).exited).toBe(2);
      expect(calls(e)).toEqual([]);
    },
  );

  it(
    "a usage limit on stderr pauses for the reset, then reruns only that trial under a new run id",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "limit-once");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).slice(0, 3)).toEqual([
        "mr1ta-t0 no-gate",
        "mr1ta-r1-t0 no-gate",
        "mr1tb-t0 gate-before-done",
      ]);
      expect(calls(e).length).toBe(13);
      expect(supLog(e)).toMatch(
        /USAGE_LIMIT_PAUSE mr1ta-t0: USAGE_LIMIT; sleeping 1s, then rerunning this trial only \(rerun 1\/3\)/,
      );
      expect(read(join(e.results, "supervise/ledger.tsv"))).toMatch(
        /^mr1ta-t0\tUSAGE_LIMIT\tt0\tno-gate\t/m,
      );
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      expect(progressLine(e)).toMatch(/done 12\/12 .*USAGE_LIMIT=1/);
    },
  );

  it(
    "the limit pause really waits before the rerun (mutant: rerun with no pause)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "limit-once");
      expect(await start(e, { MYCO_R1_SUPERVISE_LIMIT_SLEEP_S: "4" }).exited).toBe(0);
      const t = callTimes(e);
      expect((t[1] ?? 0) - (t[0] ?? 0)).toBeGreaterThanOrEqual(4);
    },
  );

  it(
    "a Claude turn error with empty stderr (the route's exact records) pauses and reruns, never RECORDED",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "turnerr-once");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      expect(read(join(e.results, "supervise/ledger.tsv"))).toMatch(
        /^mr1ta-t0\tPOSSIBLE_USAGE_LIMIT\t/m,
      );
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it("caps reruns of one trial and stops (exit 7) instead of looping", SLOW, async () => {
    const e = setup();
    touch(e, "turnerr-always");
    expect(await start(e, { MYCO_R1_SUPERVISE_MAX_RERUNS: "2" }).exited).toBe(7);
    expect(calls(e)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate", "mr1ta-r2-t0 no-gate"]);
    expect(progressLine(e)).toMatch(/state=STOPPED_RERUN_CAP done 0\/12/);
    // The cap is read from the ledger: a restart stops again without a launch.
    expect(await start(e, { MYCO_R1_SUPERVISE_MAX_RERUNS: "2" }).exited).toBe(7);
    expect(calls(e).length).toBe(3);
  });

  it("a transient 429 on a trial that completed is RECORDED, not a limit", SLOW, async () => {
    const e = setup();
    touch(e, "rate429-once");
    expect(await start(e).exited).toBe(0);
    expect(calls(e).length).toBe(12);
    expect(progressLine(e)).toMatch(/causes: RECORDED=12$/m);
  });

  it(
    "a pre-launch driver refusal (exit 2) stops with exit 9 and is retried only after a restart",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "refuse2-always");
      expect(await start(e).exited).toBe(9);
      expect(calls(e)).toEqual(["mr1ta-t0 no-gate"]);
      expect(records(e)).toEqual([]);
      expect(progressLine(e)).toMatch(/state=STOPPED_PRELAUNCH_REFUSED done 0\/12/);
      rmSync(join(e.stub, "refuse2-always"));
      expect(await start(e).exited).toBe(0);
      expect(calls(e)[1]).toBe("mr1ta-r1-t0 no-gate");
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "refuses to start without the runner environment (exit 2, nothing launched)",
    SLOW,
    async () => {
      const e = setup();
      expect(await start(e, { MYCO_R1_RUNNER_IMAGE: undefined }).exited).toBe(2);
      expect(await start(e, { MYCO_R1_CLAUDE_CONFIG_DIR: undefined }).exited).toBe(2);
      expect(await start(e, { MYCO_R1_CLAUDE_CONFIG_DIR: join(dir, "missing") }).exited).toBe(2);
      expect(await start(e, { MYCO_R1_CLAUDE_CONFIG_DIR: "relative/dir" }).exited).toBe(2);
      expect(calls(e)).toEqual([]);
    },
  );

  it(
    "retries a held lock under the next suffixed run prefix and keeps the refused log",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "refuse10-once");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      expect(readdirSync(join(e.results, "drive-logs"))).toContain("mr1ta-t0.watchdog.log");
      expect(read(join(e.results, "drive-logs/mr1ta-t0.watchdog.log"))).toMatch(/driver_exit=10/);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "retries a DISK_FLOOR refusal (exit 3) under the next run id (mutant: exit 3 final)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "disk3-once");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "stops on exit 3 RUN_DIR_EXISTS (exit 4) and on three disk refusals in a row (exit 3)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "exists3-once");
      expect(await start(e).exited).toBe(4);
      expect(progressLine(e)).toMatch(/state=STOPPED_OUTPUT_EXISTS/);
      rmSync(join(e.results, "supervise/supervise.pid"));
      const f = setup();
      touch(f, "disk3-always");
      expect(await start(f).exited).toBe(3);
      expect(calls(f)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate", "mr1ta-r2-t0 no-gate"]);
      expect(progressLine(f)).toMatch(/state=STOPPED_DISK done 0\/12 .*DISK_REFUSED=3/);
    },
  );

  it("a stamp refusal (exit 20-33, no RECORD line) is final and never rerun", SLOW, async () => {
    const e = setup();
    touch(e, "stamp30-once");
    expect(await start(e).exited).toBe(0);
    expect(calls(e).length).toBe(12);
    expect(records(e).length).toBe(11);
    expect(progressLine(e)).toMatch(/done 12\/12 .*STAMP_REFUSED_30=1/);
    expect(await start(e).exited).toBe(0);
    expect(calls(e).length).toBe(12);
  });

  it(
    "stops before launching when colima is down (6), disk is at the floor (3) or df fails (3)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "colima-down");
      expect(await start(e).exited).toBe(6);
      expect(read(join(e.stub, "colima-calls"))).toMatch(/status -p myco-r1/);
      rmSync(join(e.stub, "colima-down"));
      touch(e, "df-free", "10485760");
      expect(await start(e).exited).toBe(3);
      expect(progressLine(e)).toMatch(/state=STOPPED_DISK done 0\/12/);
      rmSync(join(e.stub, "df-free"));
      touch(e, "df-broken");
      expect(await start(e).exited).toBe(3);
      expect(calls(e)).toEqual([]);
    },
  );

  it("waits while the 1-minute load is 10 or more", SLOW, async () => {
    const e = setup();
    touch(e, "load", "10.00");
    const { exited } = start(e);
    await until(() => supLog(e).includes("LOAD_WAIT"));
    expect(calls(e)).toEqual([]);
    touch(e, "load", "9.99");
    expect(await exited).toBe(0);
    expect(calls(e).length).toBe(12);
  });

  it("allows one supervisor per results root (exit 11)", SLOW, async () => {
    const e = setup();
    touch(e, "sleep", "3");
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

  it(
    "refuses a takeover when RECORD.md holds a suffixed run id whose lower ids lack a watchdog log (N1)",
    SLOW,
    async () => {
      const e = setup();
      writeFileSync(
        join(e.results, "RECORD.md"),
        "- run mr1tb-r1-t0, task t0, arm gate-before-done: launch exit 0\n",
      );
      expect(await start(e).exited).toBe(2);
      expect(calls(e)).toEqual([]);

      const logsDir = join(e.results, "drive-logs");
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, "mr1tb-t0.watchdog.log"),
        "x WATCHDOG END driver_exit=10 reason=DRIVER_EXIT elapsed=0s\n",
      );
      writeFileSync(
        join(e.results, "RECORD.md"),
        "- run mr1tb-r2-t0, task t0, arm gate-before-done: launch exit 0\n",
      );
      expect(await start(e).exited).toBe(2);
      expect(calls(e)).toEqual([]);

      // When every lower id has a watchdog log, takeover succeeds without duplicating (t0, gate-before-done).
      writeFileSync(
        join(logsDir, "mr1tb-r1-t0.watchdog.log"),
        "x WATCHDOG END driver_exit=10 reason=DRIVER_EXIT elapsed=0s\n",
      );
      mkdirSync(join(e.results, "mr1tb-r2-t0/claude-code/mr1tb-r2-t0"), { recursive: true });
      writeFileSync(join(e.results, "mr1tb-r2-t0/claude-code/mr1tb-r2-t0/claude.stderr"), "");
      writeFileSync(
        join(e.results, "mr1tb-r2-t0/claude-code/mr1tb-r2-t0/episode.jsonl"),
        CLEAN_EPISODE,
      );
      mkdirSync(
        join(e.results, "mr1tb-r2-t0/pyautogui/screenshot/claude-code/libreoffice_calc/t0"),
        { recursive: true },
      );
      writeFileSync(
        join(
          e.results,
          "mr1tb-r2-t0/pyautogui/screenshot/claude-code/libreoffice_calc/t0/traj.jsonl",
        ),
        `${JSON.stringify({ step_num: 1, action: { action_type: "DONE" }, response: "Done.\nDONE", reward: 0, done: true })}\n`,
      );
      expect(await start(e).exited).toBe(0);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "stops again on restart if CLASSIFIER_FAILED persists, and avoids rerunning a valid trial once fixed (N2, N5, N6)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "stderr-dir-once");
      expect(await start(e).exited).toBe(8);
      expect(calls(e)).toEqual(["mr1ta-t0 no-gate"]);
      expect(progressLine(e)).toMatch(
        /state=STOPPED_CLASSIFIER_FAILED done 0\/12 .*CLASSIFIER_FAILED=1/,
      );

      // Restarting while the classifier failure persists must still stop (exit 8), not launch -r1-.
      expect(await start(e).exited).toBe(8);
      expect(calls(e)).toEqual(["mr1ta-t0 no-gate"]);

      // Fixing the unreadable claude.stderr lets restart reclassify mr1ta-t0 as RECORDED without rerunning it.
      const stderrPath = join(e.results, "mr1ta-t0/claude-code/mr1ta-t0/claude.stderr");
      rmSync(stderrPath, { recursive: true, force: true });
      writeFileSync(stderrPath, "");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).length).toBe(12);
      expect(records(e).length).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      const ledgerLines = lines(join(e.results, "supervise/ledger.tsv")).filter((l) =>
        l.startsWith("mr1ta-t0\t"),
      );
      expect(ledgerLines).toHaveLength(1);
      expect(ledgerLines[0]).toMatch(/^mr1ta-t0\tRECORDED\tt0\tno-gate\t/);
    },
  );

  it(
    "clears STOPPED_RERUN_CAP via --clear-rerun-cap without dropping ledger history (N3)",
    SLOW,
    async () => {
      const help = spawnSync("bash", [SUPERVISE, "--help"], { encoding: "utf8" });
      expect(help.status).toBe(2);
      expect(help.stderr).toMatch(/--clear-rerun-cap/);

      const e = setup();
      touch(e, "turnerr-always");
      expect(await start(e, { MYCO_R1_SUPERVISE_MAX_RERUNS: "2" }).exited).toBe(7);
      expect(calls(e)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate", "mr1ta-r2-t0 no-gate"]);
      expect(await start(e, { MYCO_R1_SUPERVISE_MAX_RERUNS: "2" }).exited).toBe(7);
      expect(calls(e).length).toBe(3);

      rmSync(join(e.stub, "turnerr-always"));
      // After clearing the cap, one more limit failure (turnerr-once) uses the fresh rerun budget
      // (rerun 1/2) and reruns as -r4-, rather than tripping the old cap immediately.
      touch(e, "turnerr-once");
      expect(
        await start(e, { MYCO_R1_SUPERVISE_MAX_RERUNS: "2" }, e.tasks, ["--clear-rerun-cap"])
          .exited,
      ).toBe(0);
      expect(calls(e).slice(3, 5)).toEqual(["mr1ta-r3-t0 no-gate", "mr1ta-r4-t0 no-gate"]);
      expect(calls(e).length).toBe(16);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
      const ledger = read(join(e.results, "supervise/ledger.tsv"));
      expect(ledger).toMatch(/^mr1ta-t0\tPOSSIBLE_USAGE_LIMIT\t/m);
      expect(ledger).toMatch(/^mr1ta-r1-t0\tPOSSIBLE_USAGE_LIMIT\t/m);
      expect(ledger).toMatch(/^mr1ta-r2-t0\tPOSSIBLE_USAGE_LIMIT\t/m);
      expect(ledger).toMatch(/^mr1ta-r3-t0\tPOSSIBLE_USAGE_LIMIT\t/m);
      expect(ledger).toMatch(/^mr1ta-r4-t0\tRECORDED\t/m);
    },
  );

  it(
    "does not count AUTH, BILLING or OUTPUT_EXISTS as done in progress.txt (N5)",
    SLOW,
    async () => {
      const eAuth = setup();
      touch(eAuth, "auth-once");
      expect(await start(eAuth).exited).toBe(8);
      expect(progressLine(eAuth)).toMatch(/state=STOPPED_AUTH done 0\/12 .*AUTH=1/);

      const eBilling = setup();
      touch(eBilling, "billing-once");
      expect(await start(eBilling).exited).toBe(8);
      expect(progressLine(eBilling)).toMatch(/state=STOPPED_BILLING done 0\/12 .*BILLING=1/);

      const eExists = setup();
      touch(eExists, "exists3-once");
      expect(await start(eExists).exited).toBe(4);
      expect(progressLine(eExists)).toMatch(
        /state=STOPPED_OUTPUT_EXISTS done 0\/12 .*OUTPUT_EXISTS=1/,
      );
    },
  );

  it("uses the reset epoch from stderr and traj.jsonl for the pause sleep (N6)", SLOW, async () => {
    for (const control of ["limit-epoch-once", "cleanlimit-short-epoch-once"]) {
      const e = setup();
      touch(e, control);
      expect(await start(e, { MYCO_R1_SUPERVISE_LIMIT_SLEEP_S: "1" }).exited).toBe(0);
      expect(supLog(e)).toMatch(/USAGE_LIMIT_PAUSE mr1ta-t0: USAGE_LIMIT; sleeping [4-6]s/);
      const t = callTimes(e);
      expect((t[1] ?? 0) - (t[0] ?? 0)).toBeGreaterThanOrEqual(4);
    }
  });

  it(
    "treats turn-end isError without CLAUDE_TURN_ERROR as POSSIBLE_USAGE_LIMIT and reruns (N6)",
    SLOW,
    async () => {
      const e = setup();
      touch(e, "turnerr-only-once");
      expect(await start(e).exited).toBe(0);
      expect(calls(e).slice(0, 2)).toEqual(["mr1ta-t0 no-gate", "mr1ta-r1-t0 no-gate"]);
      expect(read(join(e.results, "supervise/ledger.tsv"))).toMatch(
        /^mr1ta-t0\tPOSSIBLE_USAGE_LIMIT\t/m,
      );
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "waits instead of relaunching as LOST_NO_END when r1-evidence-drive.sh outlives its watchdog (N4/R13)",
    SLOW,
    async () => {
      const e = setup();
      const fakeDriver = join(e.myco, "scripts/r1-evidence-drive.sh");
      writeFileSync(
        fakeDriver,
        `#!/bin/bash
task=$5 arm=$6 prefix=$7 root=$8
run=$prefix-$task
echo $$ > "$STUB_DIR/dpid"
sleep 3
rd=$root/$run/claude-code/$run
mkdir -p "$rd"
: > "$rd/claude.stderr"
printf '%s\\n' '${CLEAN_EPISODE.trim()}' > "$rd/episode.jsonl"
td=$root/$run/pyautogui/screenshot/claude-code/libreoffice_calc/$task
mkdir -p "$td"
printf '%s\\n' '{"step_num": 1, "action": {"action_type": "DONE"}, "response": "Done.\\nDONE", "reward": 0, "done": true}' > "$td/traj.jsonl"
echo "- run $run, task $task, arm $arm: launch exit 0" >> "$root/RECORD.md"
`,
      );
      chmodSync(fakeDriver, 0o755);
      touch(e, "fake-driver");

      const first = start(e);
      await until(() => existsSync(join(e.stub, "dpid")));
      first.child.kill("SIGKILL");
      await first.exited;
      rmSync(join(e.stub, "fake-driver"));

      // Watchdog exited with no END line, while fake r1-evidence-drive.sh is still running:
      // restart must wait for it and classify mr1ta-t0 as RECORDED, never relaunching as LOST_NO_END.
      expect(await start(e).exited).toBe(0);
      expect(supLog(e)).not.toMatch(/LOST_NO_END/);
      expect(calls(e).length).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );

  it(
    "waits while the VM lock is held without minting new run ids or watchdog logs (N7)",
    SLOW,
    async () => {
      const e = setup();
      const lockFile = join(e.stub, "vm.lock");
      const holderScript = join(e.stub, "hold-lock.py");
      writeFileSync(
        holderScript,
        [
          "import fcntl, os, sys, time",
          "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)",
          "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
          "open(sys.argv[2], 'w').write('locked')",
          "time.sleep(2.5)",
          "os.close(fd)",
          "",
        ].join("\n"),
      );
      const lockedFlag = join(e.stub, "locked.flag");
      const holder = spawn("python3", ["-I", holderScript, lockFile, lockedFlag], {
        stdio: "ignore",
        detached: true,
      });
      if (holder.pid !== undefined) groups.add(holder.pid);
      await until(() => existsSync(lockedFlag));

      const s = start(e, { MYCO_R1_SUPERVISE_LOCK_RETRY_S: "1" });
      await new Promise((r) => setTimeout(r, 1500));
      expect(calls(e)).toEqual([]);
      expect(readdirSync(join(e.results, "drive-logs"))).toEqual([]);
      expect(read(join(e.results, "supervise/ledger.tsv"))).toBe("");

      expect(await s.exited).toBe(0);
      expect(calls(e)[0]).toBe("mr1ta-t0 no-gate");
      expect(calls(e).length).toBe(12);
      expect(readdirSync(join(e.results, "drive-logs")).length).toBe(12);
      expect(recordedPairs(e).sort()).toEqual(ALL_PAIRS);
    },
  );
});
