/**
 * scripts/r1-offline-ledger.ts on synthetic results roots in temp dirs: the real supervisor
 * classifier (scripts/r1-supervise-classify.ts through this checkout's tsx) on fake run
 * directories laid out as the route and runner write them, then the written ledger fed to
 * `gradeMeasuredR1Root`. No VM, lock, model call or real results root is touched: the VM lock is
 * always a temp file and the process list is injected.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  causeOf,
  type OfflineLedgerOptions,
  TSX_LOADER,
  writeOfflineLedger,
} from "../../scripts/r1-offline-ledger.ts";
import {
  gradeMeasuredR1Root,
  parseSuperviseLedger,
} from "../../src/benchmark/upstream/r1-attempts.ts";
import { OSWORLD_EVALUATE_GRADER, type R1RunGrade } from "../../src/benchmark/upstream/r1-grade.ts";
import { tempDir } from "../helpers/tmp.ts";

const REPO = resolve(import.meta.dirname, "../..");
const SLOW = { timeout: 120_000 };
const REG = `sha256:${"a".repeat(64)}`;
const NOW = () => new Date("2026-12-09T15:00:00.123Z");

const CLEAN_EPISODE =
  '{"event": "turn-end", "isError": false, "numTurns": 3, "subtype": "success", "turn": 1}\n';
const TURN_ERROR_EPISODE =
  '{"event": "turn-end", "isError": true, "numTurns": 1, "subtype": "success", "turn": 1}\n' +
  '{"code": "CLAUDE_TURN_ERROR", "event": "harness-fault"}\n';
const LIMIT_STDERR = "Claude AI usage limit reached\n";
const RATE_429_STDERR = "API Error (429 rate_limit_error) - Retrying in 1 seconds (attempt 1/10)\n";
const traj = (response: string) =>
  `{"step_num": 1, "action": {"action_type": "tool_use", "name": "computer"}, "response": "Opening the file.", "reward": 0, "done": false}\n${JSON.stringify(
    {
      step_num: 2,
      action: { action_type: "DONE", raw_response: response },
      response,
      reward: 0,
      done: true,
    },
  )}\n`;

type Kind =
  | "clean"
  | "clean-429"
  | "usage"
  | "possible"
  | "transient"
  | "auth"
  | "billing"
  | "unreadable"
  | "crash"
  | "missing";

/** A run directory as the route and runner leave it, shaped to make the classifier say `kind`. */
function runDir(root: string, runId: string, task: string, kind: Kind) {
  if (kind === "missing") return;
  const dir = join(root, runId);
  mkdirSync(dir, { recursive: true });
  if (kind === "crash") {
    // `claude-code` as a file: the classifier's readdirSync throws and it exits non-zero.
    writeFileSync(join(dir, "claude-code"), "not a directory\n");
    return;
  }
  const route = join(dir, "claude-code", runId);
  mkdirSync(route, { recursive: true });
  const stderr: Partial<Record<Kind, string>> = {
    "clean-429": RATE_429_STDERR,
    usage: LIMIT_STDERR,
    transient: RATE_429_STDERR,
    auth: "Please run /login\n",
    billing: "Credit balance is too low\n",
  };
  writeFileSync(join(route, "claude.stderr"), stderr[kind] ?? "");
  const faulted = kind === "possible" || kind === "transient";
  writeFileSync(join(route, "episode.jsonl"), faulted ? TURN_ERROR_EPISODE : CLEAN_EPISODE);
  if (kind === "unreadable") return; // no traj.jsonl
  const td = join(
    dir,
    "results",
    "pyautogui",
    "screenshot",
    "claude-code",
    "libreoffice_calc",
    task,
  );
  mkdirSync(td, { recursive: true });
  writeFileSync(join(td, "traj.jsonl"), traj("Saved the sheet.\nDONE"));
}

interface Trial {
  readonly runId: string;
  readonly task: string;
  readonly arm: string;
  readonly kind: Kind;
}
const recLine = (t: Trial) =>
  `- run ${t.runId}, task ${t.task}, arm ${t.arm}: turn-timeout 100 s (explicit), launch exit 0, stamp sha256 ${"b".repeat(64)}`;

function makeRoot(trials: readonly Trial[]): string {
  const root = tempDir("myco-offline-ledger-");
  writeFileSync(join(root, "RECORD.md"), `${trials.map(recLine).join("\n")}\n`);
  for (const t of trials) runDir(root, t.runId, t.task, t.kind);
  mkdirSync(join(root, "drive-logs"));
  for (const t of trials) {
    writeFileSync(
      join(root, "drive-logs", `${t.runId}.watchdog.log`),
      "2026-12-09T07:21:06Z WATCHDOG DRIVER_START\n2026-12-09T07:24:03Z WATCHDOG END driver_exit=0 reason=DRIVER_EXIT elapsed=177s\n",
    );
  }
  mkdirSync(join(root, "plan"));
  return root;
}

/** Options that never read the real VM lock or the host's process list. */
function opts(root: string, extra: Partial<OfflineLedgerOptions> = {}): OfflineLedgerOptions {
  return {
    root,
    lockFile: join(root, "..", "no-such-vm.lock"),
    processes: () => [],
    now: NOW,
    ...extra,
  };
}
const FAST_CLEAN = [process.execPath, "-e", "console.log('CLEAN')"];
const ledgerText = (dir: string) => readFileSync(join(dir, "supervise", "ledger.tsv"), "utf8");

describe("causeOf: the supervisor shell's mapping of the classifier's answer", () => {
  it("CLEAN is RECORDED, the six causes pass through, anything else is CLASSIFIER_FAILED", () => {
    expect(causeOf(0, "CLEAN\n", false)).toBe("RECORDED");
    for (const c of [
      "USAGE_LIMIT",
      "POSSIBLE_USAGE_LIMIT",
      "TRANSIENT_RATE_LIMIT",
      "AUTH",
      "BILLING",
      "UNREADABLE",
    ]) {
      expect(causeOf(0, `${c}\n`, false)).toBe(c);
    }
    expect(causeOf(1, "CLEAN\n", false)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(0, "CLEAN\n", true)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(null, null, true)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(0, "", false)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(0, "clean\n", false)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(0, "CLEAN\nUSAGE_LIMIT\n", false)).toBe("CLASSIFIER_FAILED");
    expect(causeOf(0, "RECORDED\n", false)).toBe("CLASSIFIER_FAILED");
  });
});

describe("writeOfflineLedger with the real classifier", () => {
  const T = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"];
  const kinds: Kind[] = [
    "clean",
    "clean-429",
    "usage",
    "possible",
    "transient",
    "auth",
    "billing",
    "unreadable",
    "crash",
    "missing",
  ];
  const trials: Trial[] = kinds.map((kind, i) => ({
    runId: `mr1v7a-${T[i]}`,
    task: T[i] as string,
    arm: "no-gate",
    kind,
  }));

  it(
    "writes one ledger_add line per RECORD line, in append order, with the supervisor's causes",
    () => {
      expect(existsSync(TSX_LOADER)).toBe(true);
      const root = makeRoot(trials);
      const r = writeOfflineLedger(opts(root));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const want = [
        "RECORDED", // CLEAN
        "RECORDED", // a 429 retry on a trial that completed is not a fault
        "USAGE_LIMIT",
        "POSSIBLE_USAGE_LIMIT",
        "TRANSIENT_RATE_LIMIT",
        "AUTH",
        "BILLING",
        "UNREADABLE",
        "CLASSIFIER_FAILED", // the classifier crashed
        "UNREADABLE", // no run directory: the classifier's own fail-closed answer
      ];
      expect(r.lines.map((l) => l.cause)).toEqual(want);
      expect(ledgerText(root)).toBe(
        trials
          .map((t, i) => `${t.runId}\t${want[i]}\t${t.task}\tno-gate\t2026-12-09T15:00:00Z\n`)
          .join(""),
      );
      expect(r.counts).toEqual({
        RECORDED: 2,
        USAGE_LIMIT: 1,
        POSSIBLE_USAGE_LIMIT: 1,
        TRANSIENT_RATE_LIMIT: 1,
        AUTH: 1,
        BILLING: 1,
        UNREADABLE: 2,
        CLASSIFIER_FAILED: 1,
      });
      // The grader's parser accepts every line.
      const parsed = parseSuperviseLedger(ledgerText(root));
      expect(parsed.ok).toBe(true);
    },
    SLOW,
  );

  it(
    "round trip: the written ledger makes gradeMeasuredR1Root select the expected attempts",
    () => {
      const A = "no-gate";
      const B = "gate-before-done";
      const C = "self-check";
      const root = makeRoot([
        { runId: "mr1v7a-t0", task: "t0", arm: A, kind: "usage" },
        { runId: "mr1v7b-t0", task: "t0", arm: B, kind: "clean" },
        { runId: "mr1v7a-r1-t0", task: "t0", arm: A, kind: "clean-429" },
        { runId: "mr1v7c-t0", task: "t0", arm: C, kind: "crash" },
        { runId: "mr1v7a-t1", task: "t1", arm: A, kind: "possible" },
        { runId: "mr1v7b-t1", task: "t1", arm: B, kind: "transient" },
        { runId: "mr1v7b-r1-t1", task: "t1", arm: B, kind: "clean" },
      ]);
      const r = writeOfflineLedger(opts(root));
      expect(r.ok).toBe(true);
      const graded: string[] = [];
      const fakeGrade = (dir: string, e: { runId: string; taskId: string }): R1RunGrade => {
        graded.push(dir);
        const arm = e.runId.startsWith("mr1v7a") ? A : e.runId.startsWith("mr1v7b") ? B : C;
        return {
          graderVersion: OSWORLD_EVALUATE_GRADER,
          taskId: e.taskId,
          runId: e.runId,
          arm,
          imageDigest: REG,
          status: "pass",
          upstreamScore: 1,
          lastAction: "DONE",
          codes: [],
        };
      };
      const g = gradeMeasuredR1Root(
        root,
        {
          registeredImageDigest: REG,
          registered: { taskIds: ["t0", "t1"], arms: [A, B, C] },
        },
        fakeGrade,
      );
      expect(g.ok).toBe(true);
      if (!g.ok) return;
      expect(g.grades.map((x) => x.runId)).toEqual(["mr1v7b-t0", "mr1v7a-r1-t0", "mr1v7b-r1-t1"]);
      expect(graded).toEqual(
        ["mr1v7b-t0", "mr1v7a-r1-t0", "mr1v7b-r1-t1"].map((x) => join(root, x)),
      );
      expect(g.excluded.map((x) => x.runId)).toEqual(["mr1v7a-t0", "mr1v7a-t1", "mr1v7b-t1"]);
      expect(g.ungraded.map((u) => [u.taskId, u.arm, u.code])).toEqual([
        ["t0", C, "LAST_ATTEMPT_NOT_GRADABLE"],
        ["t1", A, "ALL_ATTEMPTS_LIMIT_HIT"],
        ["t1", C, "NO_RECORD_LINE"],
      ]);
    },
    SLOW,
  );

  it(
    "copy mode copies RECORD.md and the run dirs, writes the ledger in the copy, leaves the root as it was",
    () => {
      const root = makeRoot([
        { runId: "mr1v7a-t0", task: "t0", arm: "no-gate", kind: "clean" },
        { runId: "mr1v7b-t0", task: "t0", arm: "gate-before-done", kind: "usage" },
      ]);
      // The root is live (an unfinished trial, PAUSE, a live lock holder); copy mode reads it only.
      writeFileSync(join(root, "plan", "PAUSE"), "");
      writeFileSync(
        join(root, "drive-logs", "mr1v7c-t0.watchdog.log"),
        "x WATCHDOG DRIVER_START\n",
      );
      mkdirSync(join(root, "mr1v7c-t0"));
      // A line being appended (no newline yet) is left out of the copy.
      const record = readFileSync(join(root, "RECORD.md"), "utf8");
      writeFileSync(join(root, "RECORD.md"), `${record}- run mr1v7c-t0, task t0, arm self-ch`);
      const lock = join(tempDir("myco-offline-ledger-lock-"), "vm.lock");
      writeFileSync(lock, `${process.pid} r1-evidence-drive-mr1v7c-t0\n`);
      const dest = join(tempDir("myco-offline-ledger-copy-"), "copy");
      const r = writeOfflineLedger(opts(root, { copyTo: dest, lockFile: lock }));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.ledgerPath).toBe(join(dest, "supervise", "ledger.tsv"));
      expect(readFileSync(join(dest, "RECORD.md"), "utf8")).toBe(record);
      expect(existsSync(join(dest, "mr1v7a-t0", "claude-code", "mr1v7a-t0", "episode.jsonl"))).toBe(
        true,
      );
      expect(existsSync(join(dest, "mr1v7c-t0"))).toBe(false);
      expect(ledgerText(dest)).toBe(
        "mr1v7a-t0\tRECORDED\tt0\tno-gate\t2026-12-09T15:00:00Z\n" +
          "mr1v7b-t0\tUSAGE_LIMIT\tt0\tgate-before-done\t2026-12-09T15:00:00Z\n",
      );
      expect(existsSync(join(root, "supervise"))).toBe(false);
      // An existing target is refused.
      const again = writeOfflineLedger(opts(root, { copyTo: dest, lockFile: lock }));
      expect(again).toEqual({ ok: false, exit: 2, codes: ["COPY_TARGET_EXISTS"] });
      // A target inside the root is refused.
      const inside = writeOfflineLedger(opts(root, { copyTo: join(root, "copy") }));
      expect(inside).toEqual({ ok: false, exit: 2, codes: ["COPY_TARGET_INSIDE_ROOT"] });
    },
    SLOW,
  );
});

describe("writeOfflineLedger refusals", () => {
  const one = [{ runId: "mr1v7a-t0", task: "t0", arm: "no-gate", kind: "clean" as const }];

  it("refuses to overwrite an existing ledger, byte for byte untouched", () => {
    const root = makeRoot(one);
    mkdirSync(join(root, "supervise"));
    writeFileSync(join(root, "supervise", "ledger.tsv"), "prior\n");
    expect(writeOfflineLedger(opts(root, { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 4,
      codes: ["LEDGER_EXISTS"],
    });
    expect(ledgerText(root)).toBe("prior\n");
  });

  it("refuses a root that looks live: plan/PAUSE, an unfinished trial, a live process", () => {
    const paused = makeRoot(one);
    writeFileSync(join(paused, "plan", "PAUSE"), "");
    expect(writeOfflineLedger(opts(paused, { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 3,
      codes: ["LIVE_PLAN_PAUSE"],
    });

    const running = makeRoot(one);
    writeFileSync(
      join(running, "drive-logs", "mr1v7b-t0.watchdog.log"),
      "x WATCHDOG DRIVER_START\n",
    );
    // A lock-refused log kept aside by orch.sh is not a trial.
    writeFileSync(join(running, "drive-logs", "mr1v7c-t0.watchdog.refused-1.log"), "x\n");
    expect(writeOfflineLedger(opts(running, { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 3,
      codes: ["LIVE_UNFINISHED_TRIAL:mr1v7b-t0"],
    });

    const driven = makeRoot(one);
    const r = writeOfflineLedger(
      opts(driven, {
        classifier: FAST_CLEAN,
        processes: () => [
          "bash /elsewhere/plan/orch.sh /checkout /elsewhere",
          `bash ${driven}/plan/orch.sh /checkout ${driven}`,
        ],
      }),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.exit).toBe(3);
    expect(r.codes).toEqual([`LIVE_PROCESS:bash ${driven}/plan/orch.sh /checkout ${driven}`]);
    for (const d of [paused, running, driven]) expect(existsSync(join(d, "supervise"))).toBe(false);
  });

  it("refuses when the VM lock names a run in the root and its holder lives; a dead holder or another root's run does not", () => {
    const root = makeRoot(one);
    const lock = join(tempDir("myco-offline-ledger-lock-"), "vm.lock");
    writeFileSync(lock, `${process.pid} r1-evidence-drive-mr1v7a-t0\n`);
    expect(writeOfflineLedger(opts(root, { classifier: FAST_CLEAN, lockFile: lock }))).toEqual({
      ok: false,
      exit: 3,
      codes: ["LIVE_VM_LOCK:mr1v7a-t0"],
    });
    writeFileSync(lock, `garbage r1-evidence-drive-mr1v7a-t0\n`);
    expect(writeOfflineLedger(opts(root, { classifier: FAST_CLEAN, lockFile: lock })).ok).toBe(
      false,
    );
    expect(existsSync(join(root, "supervise"))).toBe(false);

    writeFileSync(lock, `${process.pid} r1-evidence-drive-mr1v7a-other\n`);
    expect(writeOfflineLedger(opts(root, { classifier: FAST_CLEAN, lockFile: lock })).ok).toBe(
      true,
    );

    // vm-lock.sh leaves the last holder's text in place: a dead holder is a finished run.
    const done = makeRoot(one);
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
      encoding: "utf8",
    });
    writeFileSync(lock, `${dead.stdout.trim()} r1-evidence-drive-mr1v7a-t0\n`);
    expect(writeOfflineLedger(opts(done, { classifier: FAST_CLEAN, lockFile: lock })).ok).toBe(
      true,
    );
  });

  it("refuses a missing or malformed RECORD.md and a missing root", () => {
    const root = makeRoot(one);
    writeFileSync(
      join(root, "RECORD.md"),
      "- run mr1v7a-t0, task t0, arm no-gate: x\nnot a run line\n",
    );
    expect(writeOfflineLedger(opts(root, { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 2,
      codes: ["RECORD_LINE_MALFORMED:2"],
    });
    const empty = tempDir("myco-offline-ledger-");
    expect(writeOfflineLedger(opts(empty, { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 2,
      codes: ["RECORD_MISSING"],
    });
    expect(writeOfflineLedger(opts(join(empty, "nope"), { classifier: FAST_CLEAN }))).toEqual({
      ok: false,
      exit: 2,
      codes: ["RESULTS_ROOT_MISSING"],
    });
  });

  it("unexpected classifier output is CLASSIFIER_FAILED, never a guess", () => {
    const root = makeRoot(one);
    const r = writeOfflineLedger(
      opts(root, { classifier: [process.execPath, "-e", "console.log('MAYBE_CLEAN')"] }),
    );
    expect(r.ok && r.lines.map((l) => l.cause)).toEqual(["CLASSIFIER_FAILED"]);
  });
});

describe("the CLI", () => {
  const cli = (args: string[], lock: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(TSX_LOADER).href,
        join(REPO, "scripts/r1-offline-ledger.ts"),
        ...args,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, MYCO_VM_LOCK_PATH: lock, TSX_DISABLE_CACHE: "1" },
      },
    );

  it(
    "prints counts per cause and exits 1 when a line is CLASSIFIER_FAILED, 4 on a second run, 3 on a live root, 2 on bad usage",
    () => {
      const lock = join(tempDir("myco-offline-ledger-lock-"), "vm.lock");
      const root = makeRoot([
        { runId: "mr1v7a-t0", task: "t0", arm: "no-gate", kind: "clean" },
        { runId: "mr1v7b-t0", task: "t0", arm: "gate-before-done", kind: "crash" },
      ]);
      const first = cli([root], lock);
      expect(first.status).toBe(1);
      expect(first.stdout).toBe(
        `CLASSIFIER_FAILED\t1\nRECORDED\t1\nTOTAL\t2\nLEDGER\t${join(root, "supervise", "ledger.tsv")}\n`,
      );
      const second = cli([root], lock);
      expect(second.status).toBe(4);
      expect(second.stderr).toContain("LEDGER_EXISTS");

      const clean = makeRoot([{ runId: "mr1v7a-t0", task: "t0", arm: "no-gate", kind: "clean" }]);
      writeFileSync(join(clean, "plan", "PAUSE"), "");
      expect(cli([clean], lock).status).toBe(3);
      const dest = join(tempDir("myco-offline-ledger-copy-"), "copy");
      const copied = cli([clean, "--copy-to", dest], lock);
      expect(copied.status).toBe(0);
      expect(copied.stdout).toContain("RECORDED\t1\n");
      expect(cli([], lock).status).toBe(2);
      expect(cli([clean, "--copy-to"], lock).status).toBe(2);
    },
    SLOW,
  );
});
