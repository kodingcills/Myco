/**
 * TIF-274: the live Claude driver with VM-side host capture, wired into both runners' launch.
 *
 * Nothing here starts a real trial, touches a VM or calls a model. The VM is a fake
 * `VmBackend` (an in-memory guest), `claude` is a fake `spawn` that replays canned
 * `--output-format json` output, and a TRAP `claude` binary is first on PATH for the whole
 * file: if anything ran the real CLI by name, the trap writes a marker and the last test fails.
 * `realVmBackend` itself refuses to be built under vitest.
 */
import { type ChildProcess, type SpawnOptions, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCurrentTest } from "vitest/suite";
import type { CuaOutcome } from "../../src/baseline/c1.ts";
import type { HcuGui } from "../../src/baseline/hcu-shell/trial.ts";
import { scriptedDocument } from "../../src/benchmark/r1-dryrun.ts";
import { AbRefusal, abPlanSha256, loadPrereg, type runAbStage } from "../../src/pilot/ab.ts";
import { apiKeyPathRefusal, claudeDriver, type SpawnFn } from "../../src/pilot/claude-transport.ts";
import { CHILD_ENV_ALLOWLIST, configSha256, type PilotConfig } from "../../src/pilot/config.ts";
import { COST_BASIS } from "../../src/pilot/cost.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_CODES,
  ACTUATOR_SERVER_NAME,
  ACTUATOR_STATE_FILE,
  createActuator,
  stateFileRecorder,
} from "../../src/pilot/hcu-actuator.ts";
import { readActuatorRecord, startActuatorRecord } from "../../src/pilot/hcu-actuator-record.ts";
import {
  confirmHcuDesktop,
  HCU_FINAL_CHECK_LOG,
  HCU_PROBE_LOG,
  HCU_WARMUP_ATTEMPTS,
  HCU_WARMUP_SPACING_MS,
  probeHcuDesktop,
} from "../../src/pilot/hcu-ssh.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import {
  AttemptLedger,
  type AttemptRecord,
  faultSignature,
  loadLedger,
  PROGRESS_FILE,
  resumeFaultSignature,
  taskStatus,
  transientFaultCounts,
} from "../../src/pilot/ledger.ts";
import {
  EXIT,
  exitCodeFor,
  LIVE_STATUS_FILE,
  type LiveDeps,
  LiveStatus,
  launchAbLive,
  launchR1Live,
  launchR1Plumbing,
  USAGE_LIMIT_REPORT,
} from "../../src/pilot/live-launch.ts";
import {
  actionRecorder,
  evaluatePlumbingRun,
  GATE_CHECK_FILE,
  HCU_ACTION_LOG_FILE,
  PLUMBING_GRADES_FILE,
} from "../../src/pilot/plumbing.ts";
import { HarnessFault, runPilot } from "../../src/pilot/runner.ts";
import {
  agentTokenFile,
  calcOpenArgv,
  DEFAULT_DEPLOY_TIMEOUT_MS,
  DEFAULT_GUEST_ROOT,
  DEPLOY_OK_LINE,
  DEPLOY_SCRIPT,
  guestTrialPaths,
  HCU_FINAL_CHECK_CAUSE,
  HCU_LOSS_LOG,
  HCU_UNCONFIRMED_CAUSE,
  HOST_CAPTURE_FILE,
  liveVmDriver,
  openInCalcVia,
  parseBootClass,
  R1_CALC_UNO_PORT,
  realVmBackend,
  runDeploy,
  taskFixtureBytes,
  VM_FAULT,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { type FakeHcuMode, fakeHcuSession, HCU_COLD_TEXT } from "./fake-hcu.ts";
import {
  actuatorStatePath,
  CLEAN_RESULT_FAULT_PHRASES,
  CLEAN_RESULT_TASK_DATA,
  CONFUSABLE_CLAIM_LINES,
  CONFUSABLE_FAULT_PHRASES,
  config,
  FAULT_WORDING,
  FOLDED_CLAIM_LINES,
  FOLDED_TASK_TEXT,
  FOLDED_USAGE_PHRASES,
  fakeActuatorState,
  NBSP,
  NON_CLAIM_LINES,
  PUBLISHED,
  ROOT,
  SOURCES,
  spaced,
  THIN_SPACE,
  tmp,
  UNICODE_SPACES,
  UNMAPPED_STRUCTURED,
  USAGE_LIMIT_PHRASES,
  verboseOutput,
  ZWSP,
} from "./helpers.ts";
import { delivered, FIXTURE_TRIAL_BASE, passingGrade, plumbingDir } from "./plumbing-fixture.ts";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------------------------
// The trap: a `claude` first on PATH that records any invocation and fails.
// ---------------------------------------------------------------------------------------------

const TRAP_DIR = tmp("myco-trap-claude-");
const TRAP_MARK = join(TRAP_DIR, "INVOKED");
let savedPath: string | undefined;
beforeAll(() => {
  writeFileSync(
    join(TRAP_DIR, "claude"),
    `#!/bin/sh\necho "trap claude invoked: $*" >> "${TRAP_MARK}"\nexit 97\n`,
  );
  chmodSync(join(TRAP_DIR, "claude"), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${TRAP_DIR}:${savedPath ?? ""}`;
});
afterAll(() => {
  process.env.PATH = savedPath;
});

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

type Event = string;

/** An in-memory guest behind a fake VM backend; `events` records the order of every step. */
function fakeVm(
  o: {
    bootClass?: "cold" | "fast" | null;
    failReset?: boolean;
    /** Fail the n-th deploy (1-based) only, or every deploy with `true`. */
    failDeploy?: boolean | number;
    failOpen?: boolean;
    failCaptureRead?: boolean;
    corruptSeed?: boolean;
    /** #734: Calc does not open the seeded document (or never answers). */
    failCalc?: boolean;
    /**
     * The pre-agent HCU probe's guest (#733 round 2, B1): a fake HCU, probed through the real
     * `probeHcuDesktop` and `connectHcuGui`. A mode for every probe, or one per probe (1-based).
     */
    hcu?: FakeHcuMode | ((n: number) => FakeHcuMode);
    /**
     * #743 round 2, B1: the guest HCU as the POST-AGENT check finds it, through the real
     * `confirmHcuDesktop` and `connectHcuGui`. A mode for every check, or one per check (1-based).
     */
    confirm?: FakeHcuMode | ((n: number) => FakeHcuMode);
  } = {},
) {
  const guest = new Map<string, Buffer>();
  const events: Event[] = [];
  let reads = 0;
  let deploys = 0;
  let probes = 0;
  let confirms = 0;
  /** Every fake-HCU event of the post-agent checks (#743 round 2), apart from the probes. */
  const confirmLog: string[] = [];
  /** The warm-up spacing the probe asked for (a fake clock: it waits one macrotask). */
  const warmupSleeps: number[] = [];
  /** Every fake-HCU event across probes (`hcu-open`, `hcu-screenshot`, `hcu-close`). */
  const hcuLog: string[] = [];
  /** The snapshot each reset was asked for (#770: the plan's, named explicitly). */
  const resetSnapshots: string[] = [];
  const backend: VmBackend = {
    async confirmHcu(log) {
      confirms++;
      events.push("hcu-confirm");
      const mode = typeof o.confirm === "function" ? o.confirm(confirms) : (o.confirm ?? "ok");
      await confirmHcuDesktop(fakeHcuSession(mode, confirmLog).open, 200, log);
    },
    async probeHcu(log) {
      probes++;
      events.push("hcu-probe");
      const mode = typeof o.hcu === "function" ? o.hcu(probes) : (o.hcu ?? "ok");
      await probeHcuDesktop(fakeHcuSession(mode, hcuLog).open, 200, {
        log,
        sleep: (ms) => {
          warmupSleeps.push(ms);
          return new Promise((r) => setImmediate(r));
        },
      });
    },
    async reset(snapshot) {
      events.push("reset");
      resetSnapshots.push(snapshot);
      if (o.failReset) throw new Error("utm said no");
      return { bootClass: o.bootClass === undefined ? "cold" : o.bootClass };
    },
    async deploy() {
      deploys++;
      events.push("deploy");
      if (o.failDeploy === true || o.failDeploy === deploys)
        throw new Error("deploy-to-vm.sh exited 1");
    },
    async open() {
      events.push("open");
      if (o.failOpen) throw new Error("tunnel down");
      reads = 0; // one channel per attempt: its first read is the seed check, its second the capture
      return {
        async writeFile(p, b) {
          events.push(`write ${p}`);
          guest.set(p, Buffer.from(b));
          return b.length;
        },
        async readFile(p) {
          reads++;
          events.push(`read ${p}`);
          if (o.corruptSeed && reads === 1) return Buffer.from("not what was written");
          if (o.failCaptureRead && reads > 1) throw new Error("read_file OP_FAILED");
          const b = guest.get(p);
          if (b === undefined) throw new Error("missing");
          return b;
        },
        async openInCalc(p) {
          events.push(`calc ${p}`);
          if (o.failCalc) throw new Error("calc-uno-timeout");
        },
        async close() {
          events.push("close");
        },
      };
    },
  };
  return { backend, guest, events, warmupSleeps, hcuLog, confirmLog, resetSnapshots, built: 0 };
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

const resultEvent = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: text,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});
/** The CLI's `--output-format json --verbose` output (#742 round 3) ending in that result. */
const resultJson = (text: string, extra: Record<string, unknown> = {}) =>
  verboseOutput(JSON.stringify(resultEvent(text, extra)));

/**
 * A fake `claude`: replays `output(n)` (stdout, stderr, exit code) for the n-th spawn, after
 * running `during` (what the "agent" does while it runs, e.g. edit the guest document).
 *
 * #743: a real `claude` starts the plan's `myco-hcu` actuator in its working directory (the
 * trial directory), and the actuator creates its session record there at start
 * (`startActuatorRecord`, as `scripts/myco-hcu.ts` does). The fake does the same, before
 * `during`, so `during` can play a mid-trial HCU loss through the record.
 */
function fakeClaude(
  output: (n: number) => { stdout: string; stderr?: string; code?: number },
  during?: (call: SpawnCall, n: number) => void,
) {
  const calls: SpawnCall[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    const call = { command, args, options };
    calls.push(call);
    const n = calls.length;
    if (command !== "claude") throw new Error(`unexpected command ${command}`);
    // The actuator the real `claude` would start writes its state record (#742 round 2, B1).
    fakeActuatorState(args);
    startActuatorRecord(String(options.cwd));
    during?.(call, n);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    const o = output(n);
    setImmediate(() => {
      out.write(o.stdout);
      if (o.stderr) err.write(o.stderr);
      out.end();
      err.end();
      setImmediate(() => child.emit("close", o.code ?? 0));
    });
    return child;
  };
  return { spawn, calls };
}

const twoTrials = (c: PilotConfig = config()): PilotConfig => ({
  ...c,
  trials: ["fc-v1-001", "fc-v1-002"],
});

function deps(
  vm: ReturnType<typeof fakeVm>,
  claude: ReturnType<typeof fakeClaude>,
  over: Partial<LiveDeps> = {},
): LiveDeps & { lines: string[] } {
  const clock = virtualClock(Date.parse("2026-11-27T00:00:00Z"));
  const lines: string[] = [];
  return {
    env: { PATH: process.env.PATH ?? "", HOME: "/h" },
    vmLockOwned: () => true,
    vmBackend: () => {
      vm.built++;
      return vm.backend;
    },
    spawn: claude.spawn,
    claudeCommand: "claude",
    log: (l) => lines.push(l),
    sleep: clock.sleep,
    now: clock.now,
    heartbeatMs: 3_600_000,
    lines,
    ...over,
  };
}

function r1Opts(cfg: PilotConfig, outDir: string, over: Record<string, unknown> = {}) {
  return {
    config: cfg,
    published: PUBLISHED,
    outDir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    launchRealTrials: true,
    planSha256: configSha256(cfg),
    // #756: a passing plumbing check for this plan and its trial base, the plan's snapshot (#770)
    // (a refusal test drops it).
    plumbingDir: plumbingDir(configSha256(cfg), { trialBase: cfg.trialSnapshot }),
    ...over,
  };
}

const task1 = () => {
  const t = PUBLISHED.find((x) => x.taskId === "fc-v1-001");
  if (t === undefined) throw new Error("fixture");
  return t;
};
const guestDoc = (trialKey: string) => guestTrialPaths(DEFAULT_GUEST_ROOT, trialKey).persisted;
const ledgerEnds = (out: string) =>
  [...loadLedger(join(out, PROGRESS_FILE)).byTask.values()]
    .flat()
    .map((a) => a.end)
    .filter((e) => e !== null);

// ---------------------------------------------------------------------------------------------

describe("R1 launch: refuses without each precondition, before anything is touched", () => {
  const base = twoTrials();
  const cases: [string, PilotConfig, Record<string, unknown>, Partial<LiveDeps>, RegExp][] = [
    ["no --launch-real-trials", base, { launchRealTrials: false }, {}, /--launch-real-trials/],
    ["no --plan-sha256", base, { planSha256: undefined }, {}, /--plan-sha256/],
    ["a wrong --plan-sha256", base, { planSha256: "0".repeat(64) }, {}, /--plan-sha256/],
    [
      "an API-path credential name in the environment",
      base,
      {},
      { env: { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-not-a-key-91c2" } },
      /API-path credential variable\(s\) configured: ANTHROPIC_API_KEY/,
    ],
    [
      "an API-path credential name in the agent's allowlist",
      { ...base, childEnvAllowlist: [...CHILD_ENV_ALLOWLIST, "ANTHROPIC_AUTH_TOKEN"] },
      {},
      {},
      /ANTHROPIC_AUTH_TOKEN in the agent's environment allowlist/,
    ],
    [
      "the VM session lock not held",
      base,
      {},
      { vmLockOwned: () => false },
      /the VM session lock is not held/,
    ],
    [
      "concurrency 2",
      { ...base, pacing: { ...base.pacing, concurrency: 2 } },
      {},
      {},
      /needs concurrency 1/,
    ],
  ];
  for (const [name, cfg, over, depOver, why] of cases)
    it(name, async () => {
      const vm = fakeVm();
      const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
      const out = tmp();
      const d = deps(vm, claude, depOver);
      const r = await launchR1Live(r1Opts(cfg, out, { planSha256: configSha256(cfg), ...over }), d);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expect(r.refusals).toHaveLength(1);
      expect(r.result).toBeNull();
      // Nothing was touched: no VM backend built, no `claude` spawned, no ledger, no heartbeat.
      expect(vm.built).toBe(0);
      expect(vm.events).toEqual([]);
      expect(claude.calls).toEqual([]);
      expect(existsSync(join(out, PROGRESS_FILE))).toBe(false);
      expect(existsSync(join(out, LIVE_STATUS_FILE))).toBe(false);
      // A refusal names variables, never a value.
      expect(r.refusals.join("\n")).not.toContain("synthetic-not-a-key-91c2");
    });
});

describe("R1 launch with every precondition and fakes reaches the live driver", () => {
  it("resets, seeds, runs claude with the audited argv, captures host-side, decides", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(
      () => ({ stdout: resultJson("Edited.\nDONE") }),
      (call) => {
        // The "agent" edits the document in the guest (what a real trial's VM-side work does).
        const key = call.options.cwd?.toString().split("/").pop() as string;
        const task = PUBLISHED.find((t) => key.includes(t.taskId));
        if (task !== undefined) vm.guest.set(guestDoc(key), Buffer.from(scriptedDocument(task)));
      },
    );
    const out = tmp();
    const cfg = twoTrials();
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.refusals).toEqual([]);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 2, faulted: 0, stopCode: null });

    // claude: exactly the audited plan's argv, allowlisted environment names only.
    expect(claude.calls).toHaveLength(2);
    for (const [i, call] of claude.calls.entries()) {
      const task = PUBLISHED.find((t) => t.taskId === cfg.trials[i]) as (typeof PUBLISHED)[0];
      const key = `r1p-${task.taskId}-a1`;
      const plan = trialLaunchPlan(
        cfg,
        task,
        { runId: key, trialKey: key },
        join(out, "trials", key),
        ROOT,
      );
      expect(call.args).toEqual(plan.argv);
      expect(
        Object.keys(call.options.env ?? {}).every((k) => CHILD_ENV_ALLOWLIST.includes(k)),
      ).toBe(true);
    }
    // The VM step, in order, per trial: reset, deploy (#691), open, seed (write + read back),
    // open in Calc (#734), the pre-agent HCU check (#733 B1), [agent], the post-agent HCU check
    // (#743 round 2, B1), capture, close.
    const k1 = guestDoc("r1p-fc-v1-001-a1");
    expect(vm.events.slice(0, 10)).toEqual([
      "reset",
      "deploy",
      "open",
      `write ${k1}`,
      `read ${k1}`,
      `calc ${k1}`,
      "hcu-probe",
      "hcu-confirm",
      `read ${k1}`,
      "close",
    ]);
    expect(vm.events.filter((e) => e === "reset")).toHaveLength(2);

    // Decided rows, the live planner, the gate VERIFIED on the host's capture.
    const ends = ledgerEnds(out);
    expect(ends.map((e) => e.outcome)).toEqual(["decided", "decided"]);
    for (const e of ends) {
      expect(e.armRow?.plannerModelId).toBe(cfg.model);
      expect(e.armRow?.gate?.verdict).toBe("verified");
    }
    // #737 round-2 N6: a live run's header binds the gate too (marker and per-task bindings),
    // and every row's registry digest is the header's.
    const header = loadLedger(join(out, PROGRESS_FILE)).header;
    expect(header).toMatchObject({ simulated: false, gateBinding: "myco.pilot.gate-binding/1" });
    expect(Object.keys(header?.gateTasks ?? {}).sort()).toEqual([...cfg.trials].sort());
    for (const e of ends)
      expect(header?.gateTasks?.[e.armRow?.taskId as string]).toEqual({
        sha256: e.armRow?.gateTasksSha256,
        registrable: true,
      });
    // The heartbeat: finished, the exit code, cost labelled a token-derived estimate.
    const status = JSON.parse(readFileSync(join(out, LIVE_STATUS_FILE), "utf8"));
    expect(status).toMatchObject({ state: "finished", exitCode: 0, costBasis: COST_BASIS });
    expect(status.costBasis).toMatch(/token-derived estimate/);
    expect(status.costEstimate.basis).toMatch(/token-derived estimate/);
  });
});

describe("the capture comes from the host's read of the guest, never from the agent", () => {
  it("agent-forged files on the host are ignored; the sealed bytes are the guest's", async () => {
    const vm = fakeVm();
    const forged = scriptedDocument(task1()); // the CORRECT document, forged by the agent
    const claude = fakeClaude(
      () => ({ stdout: resultJson("All done.\nDONE") }),
      (call) => {
        // The agent writes a correct-looking document everywhere it can reach on the host.
        const dir = call.options.cwd?.toString() as string;
        writeFileSync(join(dir, "doc.csv"), forged);
        mkdirSync(join(dir, "persisted"), { recursive: true });
        writeFileSync(join(dir, "persisted", "doc.csv"), forged);
        writeFileSync(join(dir, "gate-evidence", "doc.csv"), forged);
        writeFileSync(join(dir, HOST_CAPTURE_FILE), "{}");
        // ... and leaves the guest document untouched (the seeded fixture).
      },
    );
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    const fixture = taskFixtureBytes(ROOT, task1());
    const [end] = ledgerEnds(out);
    // The row's persisted hash is the guest's (the untouched fixture), not the forgery's ...
    expect(end?.armRow?.persistedSha256).toBe(sha256(fixture));
    expect(end?.armRow?.persistedSha256).not.toBe(sha256(forged));
    // ... so the agent's DONE is refuted, not accepted.
    expect(end?.armRow?.gate?.verdict).toBe("refuted");
    expect(end?.armRow?.accepted).toBe(false);
    // The vault holds the guest bytes and the host's provenance record.
    const vaultRun = join(out, "vault", "r1p-fc-v1-001-a1", "captured");
    expect(sha256(readFileSync(join(vaultRun, "persisted", "doc.csv")))).toBe(sha256(fixture));
    const prov = JSON.parse(readFileSync(join(vaultRun, HOST_CAPTURE_FILE), "utf8"));
    expect(prov).toMatchObject({
      schema: "myco.pilot.host-capture/1",
      guestPath: guestDoc("r1p-fc-v1-001-a1"),
      persistedSha256: sha256(fixture),
      seededSha256: sha256(fixture),
      resetBootClass: "cold",
    });
  });

  it("an unreadable guest document is a harness fault, never an empty document", async () => {
    const vm = fakeVm({ failCaptureRead: true });
    const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    const ends = ledgerEnds(out);
    expect(ends.every((e) => e.outcome === "harness-fault")).toBe(true);
    expect(ends[0]?.harnessClass).toBe("transport-error");
    expect(ends.some((e) => e.outcome === "decided")).toBe(false);
    // Two identical read failures in a row stop the run (code 6), no third attempt.
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(claude.calls).toHaveLength(2);
  });

  it("the guest path is the harness's, from the trial key alone; traversal is refused", () => {
    expect(guestTrialPaths("C:\\myco\\pilot", "r1p-fc-v1-001-a1")).toEqual({
      dir: "C:\\myco\\pilot\\r1p-fc-v1-001-a1",
      persisted: "C:\\myco\\pilot\\r1p-fc-v1-001-a1\\doc.csv",
    });
    for (const key of ["../x", "a\\b", "A-upper", "", "a/b", "x..y\\z"])
      expect(() => guestTrialPaths("C:\\myco\\pilot", key), key).toThrow(/bad trial key/);
    for (const root of ["C:\\myco\\..\\x", "myco\\pilot", "C:\\my co", "C:\\x\\", "\\\\host\\s"])
      expect(() => guestTrialPaths(root, "k"), root).toThrow(/bad guest root/);
  });

  it("the seeded fixture is sha-checked against the task", () => {
    const t = task1();
    expect(sha256(taskFixtureBytes(ROOT, t))).toBe(t.fixtureSha256);
    expect(() => taskFixtureBytes(ROOT, { ...t, fixtureSha256: "0".repeat(64) })).toThrow(
      /fixtureSha256/,
    );
    expect(() => taskFixtureBytes(ROOT, { ...t, fixtureFile: "../../etc/passwd" })).toThrow(
      /unexpected fixture path/,
    );
  });
});

describe("VM step failures are code-only harness faults", () => {
  const ctxFor = (trialKey: string) => {
    const trialDir = tmp();
    mkdirSync(join(trialDir, "gate-evidence"), { recursive: true });
    return {
      task: task1(),
      runId: trialKey,
      trialKey,
      trialDir,
      signal: new AbortController().signal,
    };
  };
  const plan = (dir: string) =>
    trialLaunchPlan(config(), task1(), { runId: "k", trialKey: "k" }, dir, ROOT);
  const drive = async (vm: ReturnType<typeof fakeVm>) => {
    const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const driver = liveVmDriver(
      { spawn: claude.spawn, command: "claude", env: {}, envAllowlist: CHILD_ENV_ALLOWLIST },
      { backend: vm.backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
    );
    const ctx = ctxFor("r1p-fc-v1-001-a1");
    const t = driver.transport(ctx);
    let fault: unknown = null;
    try {
      await t.runAgent(plan(ctx.trialDir), null);
      await t.captureAfterStop();
    } catch (error) {
      fault = error;
    }
    return { fault, claude, t };
  };

  for (const [name, o, cls, msg] of [
    ["reset fails", { failReset: true }, "spawn-failed", VM_FAULT.reset],
    ["agent deploy fails (#691)", { failDeploy: true }, "transport-error", VM_FAULT.deploy],
    ["channel does not open", { failOpen: true }, "transport-error", VM_FAULT.open],
    ["seed does not read back", { corruptSeed: true }, "transport-error", VM_FAULT.seedReadBack],
    [
      "the document does not open in Calc (#734)",
      { failCalc: true },
      "transport-error",
      VM_FAULT.calc,
    ],
    [
      "HCU unreachable before the agent (#733 B1)",
      { hcu: "unreachable" },
      "transport-error",
      VM_FAULT.hcu,
    ],
    [
      "HCU answers but its screenshot fails (#733 B1)",
      { hcu: "no-screenshot" },
      "transport-error",
      VM_FAULT.hcu,
    ],
    ["HCU answers with no image (#733 B1)", { hcu: "no-image" }, "transport-error", VM_FAULT.hcu],
    ["HCU serves no GUI tool (#733 B1)", { hcu: "no-gui" }, "transport-error", VM_FAULT.hcu],
    [
      "HCU never answers: the probe's bound (#733 B1)",
      { hcu: "hang" },
      "transport-error",
      VM_FAULT.hcu,
    ],
    ["capture read fails", { failCaptureRead: true }, "transport-error", VM_FAULT.read],
  ] as const)
    it(name, async () => {
      const vm = fakeVm(o);
      const { fault, claude } = await drive(vm);
      expect(fault).toBeInstanceOf(HarnessFault);
      expect((fault as HarnessFault).harnessClass).toBe(cls);
      expect((fault as HarnessFault).message).toBe(msg);
      // A failure before the agent never starts claude; the channel is always closed.
      if (name !== "capture read fails") expect(claude.calls).toHaveLength(0);
      if (vm.events.includes("open") && !o.failOpen) expect(vm.events.at(-1)).toBe("close");
      // A failed deploy stops the step there: the channel is never opened (#691).
      if ("failDeploy" in o) expect(vm.events).toEqual(["reset", "deploy"]);
    });

  it("reports the reset's boot class to the runner (#546 / #563); none when unmeasured", async () => {
    for (const boot of ["cold", "fast"] as const) {
      const { t, fault } = await drive(fakeVm({ bootClass: boot }));
      expect(fault).toBeNull();
      expect(t.report().resetBootClass).toBe(boot);
    }
    const { t } = await drive(fakeVm({ bootClass: null }));
    expect(Object.hasOwn(t.report(), "resetBootClass")).toBe(false);
  });

  it("parses reset-trial-vm.sh's boot line (the last one wins)", () => {
    expect(
      parseBootClass(
        "reset-trial-vm: fast boot (guest CPU 9s ...)\nreset-trial-vm: boot class=fast first_ssh_s=20 guest_cpu_first_ssh_s=9 attempts=1\nreset-trial-vm: boot class=cold first_ssh_s=140 guest_cpu_first_ssh_s=280 attempts=2\n",
      ),
    ).toBe("cold");
    expect(parseBootClass("reset-trial-vm: boot class=fast first_ssh_s=1 x")).toBe("fast");
    expect(parseBootClass("reset-trial-vm: ready on 'trial-base-v4'")).toBeNull();
    expect(parseBootClass("xreset-trial-vm: boot class=cold first")).toBeNull();
    expect(parseBootClass("reset-trial-vm: boot class=warm first")).toBeNull();
  });

  it("the real VM backend is never built under a test runner", () => {
    expect(() => realVmBackend({ repoRoot: ROOT, inheritLockFd: false })).toThrow(
      /never built under a test runner/,
    );
  });
});

describe("auth, credit, billing and quota errors stop the run with a code (no retry)", () => {
  const errorResult = (assistant: Record<string, unknown>) =>
    JSON.stringify([
      { type: "assistant", message: { content: [] }, ...assistant },
      resultEvent("API Error", { is_error: true, subtype: "error_during_execution" }),
    ]);
  for (const [name, output, code] of [
    ["billing_error", { stdout: errorResult({ error: "billing_error" }), code: 1 }, "billing"],
    ["HTTP 402", { stdout: errorResult({ api_error_status: 402 }), code: 1 }, "billing"],
    [
      "credit balance on stderr",
      { stdout: "", stderr: "Credit balance is too low", code: 1 },
      "billing",
    ],
    [
      "quota exceeded",
      { stdout: "", stderr: "Error: quota exceeded for this account", code: 1 },
      "billing",
    ],
    [
      "authentication_failed",
      { stdout: errorResult({ error: "authentication_failed" }), code: 1 },
      "auth",
    ],
    ["not logged in", { stdout: "", stderr: "Not logged in · Please run /login", code: 1 }, "auth"],
  ] as const)
    it(name, async () => {
      const vm = fakeVm();
      const claude = fakeClaude(() => output);
      const out = tmp();
      const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
      expect(r.exitCode).toBe(EXIT.subscriptionStop);
      expect(r.result?.stopCode).toBe(code);
      expect(r.result?.status).toBe("paused");
      // Stopped at once: one spawn, one reset, no back-off wait, no second trial.
      expect(claude.calls).toHaveLength(1);
      expect(vm.events.filter((e) => e === "reset")).toHaveLength(1);
      const ends = ledgerEnds(out);
      expect(ends.map((e) => [e.outcome, e.harnessClass])).toEqual([["harness-fault", code]]);
      const status = JSON.parse(readFileSync(join(out, LIVE_STATUS_FILE), "utf8"));
      expect(status).toMatchObject({ state: "finished", exitCode: 5 });
    });
});

describe("an API-key fallback is refused", () => {
  it("a run whose init message names an API key source stops (code api-key), never decided", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({
      stdout: JSON.stringify([
        { type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" },
        resultEvent("Edited.\nDONE"),
      ]),
    }));
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.result?.stopCode).toBe("api-key");
    expect(claude.calls).toHaveLength(1);
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass])).toEqual([
      ["harness-fault", "auth"],
    ]);
  });

  // #608 F3: a torn stream (the array cut off mid-way) must not hide the API-key source.
  it("a torn stream whose init names an API key source stops (code api-key), never decided", async () => {
    const vm = fakeVm();
    const whole = JSON.stringify([
      { type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" },
      resultEvent("Edited.\nDONE"),
    ]);
    const claude = fakeClaude(() => ({ stdout: whole.slice(0, -30), code: 1 }));
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.result?.stopCode).toBe("api-key");
    expect(claude.calls).toHaveLength(1);
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass])).toEqual([
      ["harness-fault", "auth"],
    ]);
  });

  it("the subscription's own source (none) is the agent's outcome", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({
      stdout: JSON.stringify([
        { type: "system", subtype: "init", apiKeySource: "none" },
        resultEvent("Edited.\nNOT DONE"),
      ]),
    }));
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(ledgerEnds(out).every((e) => e.outcome === "decided")).toBe(true);
  });

  it("claudeDriver refuses an allowlist that would pass an API credential to claude", () => {
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK"]) {
      const opts = {
        spawn: fakeClaude(() => ({ stdout: "" })).spawn,
        command: "claude",
        env: {},
        envAllowlist: [...CHILD_ENV_ALLOWLIST, name],
        capture: async () => ({}),
      };
      expect(apiKeyPathRefusal(opts), name).toContain(name);
      expect(() => claudeDriver(opts), name).toThrow(/allowlist/);
    }
    expect(apiKeyPathRefusal({ envAllowlist: CHILD_ENV_ALLOWLIST })).toBeNull();
  });
});

describe("two identical harness failures in a row abort the run", () => {
  it("live: the same failure twice stops (code 6) before the attempt budget (3) is spent", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: "not json", code: 1 }));
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(twoTrials().pacing.maxAttemptsPerTrial).toBe(3);
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(r.result?.stopCode).toBe("repeat-failure");
    expect(claude.calls).toHaveLength(2);
    expect(ledgerEnds(out).map((e) => e.harnessClass)).toEqual([
      "transport-error",
      "transport-error",
    ]);
  });

  it("two DIFFERENT failures do not abort; a decided trial resets the count", async () => {
    const vm = fakeVm();
    // trial 1: transport-error, then error-result (different), then decided; trial 2: the SAME
    // error-result as trial 1's last fault, which is not a repeat: a decided trial came between.
    const outputs = [
      { stdout: "not json", code: 1 },
      { stdout: resultJson("x", { is_error: true, subtype: "error_max_turns" }), code: 0 },
      { stdout: resultJson("x\nDONE") },
      { stdout: resultJson("x", { is_error: true, subtype: "error_max_turns" }), code: 0 },
      { stdout: resultJson("x\nDONE") },
    ];
    const claude = fakeClaude((n) => outputs[n - 1] as (typeof outputs)[0]);
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 2, faulted: 3, stopCode: null });
    expect(claude.calls).toHaveLength(5);
  });

  it("simulated runs keep the old budget by default; the option turns the rule on", async () => {
    const run = async (abortOnRepeatedFailure?: boolean) => {
      const clock = virtualClock();
      const driver = fakeDriver({
        beforeAgent: (ctx) => {
          if (ctx.task.taskId === "fc-v1-001") throw new HarnessFault("timeout", "same every time");
        },
      });
      const r = await runPilot({
        config: twoTrials(),
        published: PUBLISHED,
        outDir: tmp(),
        repoRoot: ROOT,
        oracleSources: SOURCES,
        driver,
        plannerModelId: PILOT_DRY_RUN_PLANNER,
        sleep: clock.sleep,
        now: clock.now,
        ...(abortOnRepeatedFailure === undefined ? {} : { abortOnRepeatedFailure }),
      });
      return { r, launched: driver.launched.length };
    };
    const off = await run();
    expect(off.r).toMatchObject({ status: "incomplete", stopCode: null, exhausted: ["fc-v1-001"] });
    expect(off.launched).toBe(4); // 3 attempts of fc-v1-001, then fc-v1-002
    const on = await run(true);
    expect(on.r).toMatchObject({ status: "paused", stopCode: "repeat-failure" });
    expect(on.launched).toBe(2);
  });
});

describe("resume continues from the durable ledger", () => {
  it("billing stops never spend the attempt budget: resume after three stops still runs the trial", async () => {
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const billing = () => ({ stdout: "", stderr: "Credit balance is too low", code: 1 });
    for (let i = 0; i < cfg.pacing.maxAttemptsPerTrial; i++) {
      const r = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), fakeClaude(billing)));
      expect(r.exitCode).toBe(EXIT.subscriptionStop);
    }
    const ok = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const r = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), ok));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(ok.calls).toHaveLength(1);
    expect(ok.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-001-a4$/);
  });

  it("after a billing stop, the same launch skips decided trials and re-runs the stopped one in place", async () => {
    const out = tmp();
    const cfg = twoTrials();
    const vm1 = fakeVm();
    const first = fakeClaude((n) =>
      n === 1
        ? { stdout: resultJson("x\nDONE") }
        : { stdout: "", stderr: "Credit balance is too low", code: 1 },
    );
    const r1 = await launchR1Live(r1Opts(cfg, out), deps(vm1, first));
    expect(r1.exitCode).toBe(EXIT.subscriptionStop);

    const vm2 = fakeVm();
    const second = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(vm2, second));
    expect(r2.exitCode).toBe(EXIT.complete);
    expect(r2.result).toMatchObject({ status: "complete", ran: 1, skipped: 1 });
    // Only fc-v1-002 ran again, as attempt 2 superseding the billing-stopped attempt 1.
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-002-a2$/);
    const attempts = loadLedger(join(out, PROGRESS_FILE)).byTask.get("fc-v1-002") ?? [];
    expect(attempts.map((a) => [a.start.trialKey, a.start.supersedes, a.end?.outcome])).toEqual([
      ["r1p-fc-v1-002-a1", null, "harness-fault"],
      ["r1p-fc-v1-002-a2", "r1p-fc-v1-002-a1", "decided"],
    ]);
  });
});

describe("TIF-274: the R1 launch creates its run directory before the first heartbeat", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
  for (const [name, sub] of [
    ["an --out directory that does not exist yet", ["r1-pilot-fresh"]],
    ["a nested --out whose parents do not exist yet", ["runs", "nested", "r1-pilot-fresh"]],
  ] as const)
    it(`launches with ${name} and writes the heartbeat`, async () => {
      const out = join(tmp(), ...sub);
      expect(existsSync(out)).toBe(false);
      const cfg = { ...config(), trials: ["fc-v1-001"] };
      const r = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), ok()));
      expect(r.refusals).toEqual([]);
      expect(r.exitCode).toBe(EXIT.complete);
      expect(JSON.parse(readFileSync(join(out, LIVE_STATUS_FILE), "utf8"))).toMatchObject({
        runner: "r1-pilot",
        state: "finished",
        exitCode: 0,
      });
      expect(ledgerEnds(out).map((e) => e.outcome)).toEqual(["decided"]);
    });

  it("a refused launch still creates nothing, not even the directory", async () => {
    const out = join(tmp(), "never-created");
    const r = await launchR1Live(
      r1Opts(twoTrials(), out, { launchRealTrials: false }),
      deps(fakeVm(), ok()),
    );
    expect(r.exitCode).toBe(EXIT.refused);
    expect(existsSync(out)).toBe(false);
  });

  it("a resume of an existing run directory keeps its ledger and continues it", async () => {
    const out = join(tmp(), "r1-pilot-resume");
    const cfg = twoTrials();
    const first = fakeClaude((n) =>
      n === 1
        ? { stdout: resultJson("x\nDONE") }
        : { stdout: "", stderr: "Credit balance is too low", code: 1 },
    );
    const r1 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    expect(r1.exitCode).toBe(EXIT.subscriptionStop);
    const ledger = readFileSync(join(out, PROGRESS_FILE), "utf8");

    const r2 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), ok()));
    expect(r2.exitCode).toBe(EXIT.complete);
    expect(r2.result).toMatchObject({ status: "complete", ran: 1, skipped: 1 });
    // The ledger is appended to, never replaced: the first launch's bytes are its prefix.
    expect(readFileSync(join(out, PROGRESS_FILE), "utf8").startsWith(ledger)).toBe(true);
    expect(ledgerEnds(out).map((e) => e.outcome)).toEqual(["decided", "harness-fault", "decided"]);
  });
});

describe("A/B launch", () => {
  const LOADED = loadPrereg(ROOT);
  const sha = abPlanSha256(LOADED, 0, PUBLISHED);
  const abOpts = (out: string, over: Record<string, unknown> = {}) => ({
    loaded: LOADED,
    stage: 0 as const,
    published: PUBLISHED,
    outRoot: out,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    launchRealTrials: true,
    planSha256: sha,
    // #756: a passing plumbing check for this stage's plan hash (hand-built: no A/B plumbing
    // mode exists yet).
    plumbingDir: plumbingDir(sha),
    ...over,
  });

  it("refuses with today's real preconditions (GO file, format, vocabulary) and the VM lock", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const r = await launchAbLive(abOpts(tmp()), deps(vm, claude, { vmLockOwned: () => false }));
    expect(r.exitCode).toBe(EXIT.refused);
    const all = r.refusals.join("\n");
    expect(all).toMatch(/no lead GO/);
    expect(all).toMatch(/the gate cannot read the task format/);
    expect(all).toMatch(/the VM session lock is not held/);
    expect(all).not.toMatch(/no live driver is wired/);
    expect(vm.built).toBe(0);
    expect(claude.calls).toEqual([]);
  });

  for (const [name, over, depOver, why] of [
    ["no flag", { launchRealTrials: false }, {}, /--launch-real-trials/],
    ["wrong plan sha", { planSha256: "f".repeat(64) }, {}, /abPlanSha256/],
    ["lock not held", {}, { vmLockOwned: () => false }, /VM session lock/],
    ["API name in env", {}, { env: { ANTHROPIC_API_KEY: "" } }, /ANTHROPIC_API_KEY/],
  ] as const)
    it(`with the real-run preconditions met (seam), still refuses: ${name}`, async () => {
      const vm = fakeVm();
      const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
      let ran = false;
      const r = await launchAbLive(abOpts(tmp(), over), deps(vm, claude, depOver), {
        // Only the committed-file preconditions are stood in for; the flag and sha stay real.
        refusals: (o) =>
          [
            o.launchRealTrials !== true ? "needs --launch-real-trials" : null,
            o.liveLaunchSha256 !== sha ? "needs liveLaunchSha256 = abPlanSha256" : null,
          ].filter((x): x is string => x !== null),
        runStage: async () => {
          ran = true;
          throw new Error("must not run");
        },
      });
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expect(ran).toBe(false);
      expect(vm.built).toBe(0);
    });

  it("with every precondition and fakes, the stage runs on the live VM driver", async () => {
    const vm = fakeVm({ bootClass: "cold" });
    const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    const out = tmp();
    const seen: Parameters<typeof runAbStage>[0][] = [];
    const r = await launchAbLive(abOpts(out), deps(vm, claude), {
      refusals: () => [],
      runStage: async (o) => {
        seen.push(o);
        // Drive one transport of the driver the launch built: it is the live VM driver.
        const ctx = {
          task: task1(),
          runId: "ab-s0-on-fc-v1-001-a1",
          trialKey: "ab-s0-on-fc-v1-001-a1",
          trialDir: tmp(),
          signal: new AbortController().signal,
        };
        mkdirSync(join(ctx.trialDir, "gate-evidence"));
        const t = o.driver.transport(ctx);
        await t.runAgent(trialLaunchPlan(config(), task1(), ctx, ctx.trialDir, ROOT), null);
        const cap = await t.captureAfterStop();
        expect(Object.keys(cap).sort()).toEqual([HOST_CAPTURE_FILE, "persisted/doc.csv"]);
        expect(t.report().resetBootClass).toBe("cold");
        return {
          status: "complete",
          reason: null,
          stage: 0,
          chunksRun: 1,
          chunksDone: 1,
          chunks: 1,
          stopCode: null,
        };
      },
    });
    expect(r.exitCode).toBe(EXIT.complete);
    expect(seen).toHaveLength(1);
    const o = seen[0] as Parameters<typeof runAbStage>[0];
    expect(o.driver.simulated).toBe(false);
    expect(o.launchRealTrials).toBe(true);
    expect(o.liveLaunchSha256).toBe(sha);
    expect(o.plannerModelId).toBe("claude-sonnet-5-5");
    // The A/B shares the live driver, so its trials deploy after the reset too (#691).
    expect(vm.events.slice(0, 3)).toEqual(["reset", "deploy", "open"]);
    expect(claude.calls).toHaveLength(1);
    const status = JSON.parse(readFileSync(join(out, "stage0", LIVE_STATUS_FILE), "utf8"));
    expect(status).toMatchObject({ runner: "corrections-ab", state: "finished", exitCode: 0 });
  });

  it("the runner's own re-check still refuses when only the launch's check is bypassed", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
    await expect(
      launchAbLive(abOpts(tmp()), deps(vm, claude), { refusals: () => [] }),
    ).rejects.toBeInstanceOf(AbRefusal);
    expect(vm.events).toEqual([]);
    expect(claude.calls).toEqual([]);
  });

  it("a stage's stop code maps to the CLI exit code", () => {
    expect(exitCodeFor({ status: "complete", stopCode: null })).toBe(0);
    expect(exitCodeFor({ status: "paused", stopCode: null })).toBe(4);
    expect(exitCodeFor({ status: "halted", stopCode: null })).toBe(4);
    expect(exitCodeFor({ status: "paused", stopCode: "billing" })).toBe(5);
    expect(exitCodeFor({ status: "paused", stopCode: "auth" })).toBe(5);
    expect(exitCodeFor({ status: "paused", stopCode: "api-key" })).toBe(5);
    expect(exitCodeFor({ status: "paused", stopCode: "repeat-failure" })).toBe(6);
  });
});

describe("the heartbeat file (watchdog-friendly)", () => {
  it("is rewritten atomically on a timer while the run is quiet", async () => {
    const dir = tmp();
    let t = 1_000;
    const s = new LiveStatus(dir, "r1-pilot", () => t, 5);
    const first = JSON.parse(readFileSync(join(dir, LIVE_STATUS_FILE), "utf8"));
    expect(first).toMatchObject({ state: "running", pid: process.pid, runner: "r1-pilot" });
    t = 9_000;
    await new Promise((r) => setTimeout(r, 40));
    const later = JSON.parse(readFileSync(join(dir, LIVE_STATUS_FILE), "utf8"));
    expect(Date.parse(later.updatedAt)).toBe(9_000);
    s.log("trial 1 decided");
    s.finish({ exitCode: 0 });
    expect(JSON.parse(readFileSync(join(dir, LIVE_STATUS_FILE), "utf8"))).toMatchObject({
      state: "finished",
      lastLog: "trial 1 decided",
      exitCode: 0,
    });
  });
});

describe("the real CLIs, with the trap claude first on PATH", () => {
  // A minimal environment: no inherited API-path name, no VM lock owner, VITEST kept so the
  // real VM backend would refuse even if a guard were bypassed.
  const env = () => ({
    PATH: `${TRAP_DIR}:${savedPath ?? "/usr/bin:/bin"}`,
    HOME: tmp("myco-cli-home-"),
    VITEST: "1",
  });
  const run = (script: string, args: string[]) =>
    spawnSync("npx", ["tsx", join(ROOT, "scripts", script), ...args], {
      cwd: ROOT,
      env: env(),
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
    });

  it("R1: the flag and the right plan hash, outside vm-session.sh: refused, nothing run", {
    timeout: 60_000,
  }, () => {
    const out = tmp();
    const plan = JSON.parse(run("m2-r1-pilot.ts", ["plan", "--out", out]).stdout) as {
      configSha256: string;
    };
    const r = run("m2-r1-pilot.ts", [
      "launch",
      "--out",
      out,
      "--launch-real-trials",
      "--plan-sha256",
      plan.configSha256,
    ]);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/the VM session lock is not held/);
    expect(existsSync(join(out, PROGRESS_FILE))).toBe(false);
    expect(existsSync(TRAP_MARK)).toBe(false);
  });

  it("A/B: launch refuses with every unmet precondition, no 'not wired' reason", {
    timeout: 60_000,
  }, () => {
    const sha = abPlanSha256(loadPrereg(ROOT), 0, PUBLISHED);
    const out = tmp();
    const r = run("m2-corrections-ab-run.ts", [
      "launch",
      "--stage",
      "0",
      "--out",
      out,
      "--launch-real-trials",
      "--plan-sha256",
      sha,
    ]);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/no lead GO/);
    expect(r.stderr).toMatch(/the VM session lock is not held/);
    expect(r.stderr).not.toMatch(/no live driver is wired/);
    expect(existsSync(join(out, "stage0", LIVE_STATUS_FILE))).toBe(false);
    expect(existsSync(TRAP_MARK)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// PR #598 round 2
// ---------------------------------------------------------------------------------------------

const notJson = { stdout: "not json", code: 1 };
const decided = { stdout: resultJson("x\nDONE") };
const attemptsOf = (out: string, taskId: string) =>
  loadLedger(join(out, PROGRESS_FILE)).byTask.get(taskId) ?? [];

describe("round 2, D1: the repeat-failure rule survives --resume", () => {
  it("the verifier's repro: resume with the same failure stops after ONE spawn, no next trial", async () => {
    const out = tmp();
    const cfg = twoTrials();
    const first = fakeClaude(() => notJson);
    const r1 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    expect(r1.exitCode).toBe(EXIT.repeatFailure);
    expect(first.calls).toHaveLength(2);
    // The fault's message is in the ledger.
    expect(ledgerEnds(out).map((e) => e.faultMessage)).toEqual([
      "claude exited 1 without a JSON result (stderr 0 bytes)",
      "claude exited 1 without a JSON result (stderr 0 bytes)",
    ]);
    const vm2 = fakeVm();
    const second = fakeClaude(() => notJson);
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(vm2, second));
    expect(r2.exitCode).toBe(EXIT.repeatFailure);
    expect(r2.result?.stopCode).toBe("repeat-failure");
    expect(second.calls).toHaveLength(1);
    expect(vm2.events.filter((e) => e === "reset")).toHaveLength(1);
    expect(attemptsOf(out, "fc-v1-002")).toHaveLength(0);
  });

  it("a fault, then a crash, then the identical fault after resume: still aborts", async () => {
    const out = tmp();
    const cfg = twoTrials();
    // Run 1: one fault, then the operator's PAUSE stops new starts.
    const first = fakeClaude(
      () => notJson,
      () => writeFileSync(join(out, "PAUSE"), ""),
    );
    const r1 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    expect(r1.exitCode).toBe(EXIT.paused);
    expect(first.calls).toHaveLength(1);
    // The runner then dies mid-trial in attempt 2: a start with no end.
    const path = join(out, PROGRESS_FILE);
    new AttemptLedger(path, false).start({
      taskId: "fc-v1-001",
      attempt: 2,
      trialKey: "r1p-fc-v1-001-a2",
      runId: "r1p-fc-v1-001-a2",
      supersedes: "r1p-fc-v1-001-a1",
    });
    rmSync(join(out, "PAUSE"));
    const second = fakeClaude(() => notJson);
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), second));
    expect(r2.exitCode).toBe(EXIT.repeatFailure);
    expect(second.calls).toHaveLength(1);
    expect(attemptsOf(out, "fc-v1-001").map((a) => a.end?.harnessClass)).toEqual([
      "transport-error",
      "crash",
      "transport-error",
    ]);
    expect(attemptsOf(out, "fc-v1-002")).toHaveLength(0);
  });

  it("after resume a DIFFERENT failure of the same class does not abort (no decided trial between); then both trials decide", async () => {
    const out = tmp();
    const cfg = twoTrials();
    const first = fakeClaude(
      () => notJson,
      () => writeFileSync(join(out, "PAUSE"), ""),
    );
    await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    rmSync(join(out, "PAUSE"));
    const outputs = [{ stdout: "not json", stderr: "boom", code: 1 }, decided, decided];
    const second = fakeClaude((n) => outputs[n - 1] as (typeof outputs)[0]);
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), second));
    expect(r2.exitCode).toBe(EXIT.complete);
    expect(second.calls).toHaveLength(3);
  });

  it("resumeFaultSignature: last counted fault in file order; decided clears; exempt and recovered ends skipped", () => {
    const end = (o: Record<string, unknown>) =>
      ({
        schema: "myco.pilot.attempt/1",
        event: "end",
        trialKey: "k",
        recovered: false,
        armRow: null,
        cost: null,
        at: "",
        outcome: "harness-fault",
        ...o,
      }) as unknown as Parameters<typeof resumeFaultSignature>[0][number];
    const te = end({ harnessClass: "transport-error", faultMessage: "m" });
    const sig = faultSignature("transport-error", "m");
    expect(resumeFaultSignature([])).toBeNull();
    expect(resumeFaultSignature([te])).toBe(sig);
    expect(resumeFaultSignature([te, end({ outcome: "decided", harnessClass: null })])).toBeNull();
    for (const cls of ["rate-limit", "auth", "billing", "usage-limit"])
      expect(resumeFaultSignature([te, end({ harnessClass: cls, faultMessage: "z" })])).toBe(sig);
    expect(
      resumeFaultSignature([
        te,
        end({ harnessClass: "crash", recovered: true, faultMessage: "c" }),
      ]),
    ).toBe(sig);
    expect(resumeFaultSignature([te, end({ harnessClass: "timeout" })])).toBeNull();
    expect(resumeFaultSignature([te, end({ harnessClass: "timeout", faultMessage: "m" })])).toBe(
      faultSignature("timeout", "m"),
    );
  });
});

describe("round 2, D3: the subscription's usage limit stops; transient limits back off, bounded", () => {
  it("each quota phrasing stops at once: exit 7, one spawn, zero attempts spent, report for the lead", async () => {
    for (const phrase of USAGE_LIMIT_PHRASES) {
      for (const output of [
        { stdout: "", stderr: phrase, code: 1 },
        { stdout: resultJson(phrase, { is_error: true }), code: 1 },
      ]) {
        const out = tmp();
        const cfg = twoTrials(config({ maxAttemptsPerTrial: 1 }));
        const vm = fakeVm();
        const claude = fakeClaude(() => output);
        const d = deps(vm, claude);
        const r = await launchR1Live(r1Opts(cfg, out), d);
        expect([phrase, r.exitCode]).toEqual([phrase, EXIT.usageLimit]);
        expect(r.result?.stopCode).toBe("usage-limit");
        expect(r.result?.reason).toMatch(/must go to the lead/);
        expect(d.lines).toContain(USAGE_LIMIT_REPORT);
        expect(claude.calls).toHaveLength(1);
        expect(vm.events.filter((e) => e === "reset")).toHaveLength(1);
        const list = attemptsOf(out, "fc-v1-001");
        expect(list.map((a) => a.end?.harnessClass)).toEqual(["usage-limit"]);
        // Zero attempts consumed: even with a budget of 1 the trial is still open.
        expect(taskStatus(list, 1)).toMatchObject({ kind: "open", nextAttempt: 2 });
        const status = JSON.parse(readFileSync(join(out, LIVE_STATUS_FILE), "utf8"));
        expect(status.exitCode).toBe(EXIT.usageLimit);
      }
    }
    expect(exitCodeFor({ status: "paused", stopCode: "usage-limit" })).toBe(7);
  });

  it("a transient 429/529/overloaded backs off within bounds and keeps the attempt budget", async () => {
    for (const fault of [
      { stdout: "", stderr: "API Error: 429 rate_limit_error", code: 1 },
      { stdout: "", stderr: "API Error: 529 overloaded_error", code: 1 },
      {
        stdout: JSON.stringify([
          { type: "assistant", error: "overloaded", message: { content: [] } },
          resultEvent("API Error", { is_error: true }),
        ]),
        code: 1,
      },
    ]) {
      const out = tmp();
      const cfg = twoTrials(config({ maxAttemptsPerTrial: 1, interTrialDelayS: 0 }));
      const vm = fakeVm();
      const outputs = [fault, decided, decided];
      const claude = fakeClaude((n) => outputs[n - 1] as (typeof outputs)[0]);
      const clock = virtualClock(Date.parse("2026-11-27T00:00:00Z"));
      const r = await launchR1Live(
        r1Opts(cfg, out),
        deps(vm, claude, { sleep: clock.sleep, now: clock.now }),
      );
      expect(r.exitCode).toBe(EXIT.complete);
      expect(r.result).toMatchObject({ status: "complete", ran: 2, faulted: 1, stopCode: null });
      // Re-run once, after the back-off: within [rateLimitBackoffS, rateLimitBackoffMaxS].
      const backoff = clock.waits.filter((w) => w > 0);
      expect(backoff.length).toBeGreaterThan(0);
      expect(Math.max(...backoff)).toBeLessThanOrEqual(cfg.pacing.rateLimitBackoffMaxS * 1000);
      expect(backoff.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(
        cfg.pacing.rateLimitBackoffS * 1000,
      );
      // The trial's budget of ONE attempt was not spent by the limit: attempt 2 decided it.
      expect(attemptsOf(out, "fc-v1-001").map((a) => a.end?.outcome)).toEqual([
        "harness-fault",
        "decided",
      ]);
      // One extra cold reset for the limited trial, none for the other.
      expect(vm.events.filter((e) => e === "reset")).toHaveLength(3);
    }
  });

  it("a second transient limit on the same trial pauses instead of a further cold reset", async () => {
    const out = tmp();
    const cfg = twoTrials();
    expect(cfg.pacing.maxConsecutiveRateLimits).toBeGreaterThan(2);
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: "", stderr: "API Error: 429", code: 1 }));
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.paused);
    expect(r.result).toMatchObject({ status: "paused", stopCode: null, exhausted: [] });
    expect(r.result?.reason).toMatch(/no further cold reset/);
    expect(claude.calls).toHaveLength(2);
    expect(vm.events.filter((e) => e === "reset")).toHaveLength(2);
    const list = attemptsOf(out, "fc-v1-001");
    expect(taskStatus(list, cfg.pacing.maxAttemptsPerTrial).kind).toBe("open");
    expect(r.result).toMatchObject({ transientCapped: ["fc-v1-001"] });
    // Round 3, F2: the cap is ledger-durable. A resume does not start fc-v1-001 again (no third
    // cold reset); it runs the other trial and stays paused, naming the capped trial.
    const vm2 = fakeVm();
    const again = fakeClaude(() => decided);
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(vm2, again));
    expect(r2.exitCode).toBe(EXIT.paused);
    expect(r2.result).toMatchObject({ status: "paused", stopCode: null, ran: 1 });
    expect(r2.result).toMatchObject({ transientCapped: ["fc-v1-001"] });
    expect(r2.result?.reason).toMatch(/fc-v1-001\. Take them to the lead/);
    expect(again.calls.map((c) => c.options.cwd?.toString().split("/").pop())).toEqual([
      "r1p-fc-v1-002-a1",
    ]);
    expect(vm2.events.filter((e) => e === "reset")).toHaveLength(1);
    expect(attemptsOf(out, "fc-v1-001")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// PR #598 round 3
// ---------------------------------------------------------------------------------------------

const keyOf = (c: SpawnCall) => c.options.cwd?.toString().split("/").pop() as string;

describe("round 3, F2: at most one extra cold reset per trial, in total, across --resume", () => {
  // fc-v1-001 hits a persistent transient limit; fc-v1-002 decides.
  const persistent529 = (c: SpawnCall) =>
    keyOf(c).startsWith("r1p-fc-v1-001-")
      ? { stdout: "", stderr: "API Error: 529 overloaded_error", code: 1 }
      : decided;

  for (const [name, pacing] of [
    ["the second limit pauses in-run (default pacing)", {}],
    [
      "each invocation pauses after one limit (maxConsecutiveRateLimits 1)",
      { maxConsecutiveRateLimits: 1 },
    ],
  ] as const)
    it(`a persistent 529 over the first run and 3 resumes: 2 spawns and 2 resets for the trial in total (${name})`, async () => {
      const out = tmp();
      const cfg = twoTrials(config({ maxAttemptsPerTrial: 1, ...pacing }));
      const allKeys: string[] = [];
      let resetsTotal = 0;
      const exits: number[] = [];
      for (let inv = 0; inv < 4; inv++) {
        const vm = fakeVm();
        const calls: SpawnCall[] = [];
        const claude = fakeClaude(
          (n) => persistent529(calls[n - 1] as SpawnCall),
          (c) => calls.push(c),
        );
        const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
        exits.push(r.exitCode);
        allKeys.push(...claude.calls.map(keyOf));
        resetsTotal += vm.events.filter((e) => e === "reset").length;
      }
      const t1 = allKeys.filter((k) => k.startsWith("r1p-fc-v1-001-"));
      // One normal start plus ONE extra cold reset, never more, over all four invocations.
      expect(t1).toEqual(["r1p-fc-v1-001-a1", "r1p-fc-v1-001-a2"]);
      expect(allKeys.filter((k) => k.startsWith("r1p-fc-v1-002-"))).toEqual(["r1p-fc-v1-002-a1"]);
      expect(resetsTotal).toBe(3);
      // Every invocation pauses (resumable, exit 4); none completes with the trial open.
      expect(exits.every((e) => e === EXIT.paused)).toBe(true);
      // The trial's attempt budget (1) is not spent by the limit: it is open, not exhausted.
      expect(taskStatus(attemptsOf(out, "fc-v1-001"), 1).kind).toBe("open");
    });

  it("transientFaultCounts counts every invocation's rate-limit ends per task, nothing else", () => {
    const rec = (cls: string | null, open = false): AttemptRecord =>
      ({ start: {}, end: open ? null : { harnessClass: cls } }) as unknown as AttemptRecord;
    const m = new Map([
      ["a", [rec("rate-limit"), rec("transport-error"), rec("rate-limit")]],
      ["b", [rec("usage-limit"), rec("auth"), rec(null), rec(null, true)]],
    ]);
    expect([...transientFaultCounts(m)]).toEqual([["a", 2]]);
  });
});

describe("round 3, R2-D3a/b: quota wording stops with exit 7 on plain stdout and in a claimless clean result", () => {
  const expectUsageStop = async (output: { stdout: string; stderr?: string; code?: number }) => {
    const out = tmp();
    const cfg = twoTrials(config({ maxAttemptsPerTrial: 1 }));
    const vm = fakeVm();
    const claude = fakeClaude(() => output);
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(cfg, out), d);
    const list = attemptsOf(out, "fc-v1-001");
    return {
      exit: r.exitCode,
      stopCode: r.result?.stopCode,
      spawns: claude.calls.length,
      resets: vm.events.filter((e) => e === "reset").length,
      classes: list.map((a) => a.end?.harnessClass),
      open: taskStatus(list, 1).kind,
      report: d.lines.includes(USAGE_LIMIT_REPORT),
      t2: attemptsOf(out, "fc-v1-002").length,
    };
  };
  const STOPPED = {
    exit: EXIT.usageLimit,
    stopCode: "usage-limit",
    spawns: 1,
    resets: 1,
    classes: ["usage-limit"],
    open: "open",
    report: true,
    t2: 0,
  };

  it("R2-D3a: every phrasing on plain stdout, exit 1 and exit 0: exit 7, one spawn, one reset, zero attempts, lead report", async () => {
    for (const phrase of USAGE_LIMIT_PHRASES)
      for (const code of [1, 0])
        expect([phrase, code, await expectUsageStop({ stdout: phrase, code })]).toEqual([
          phrase,
          code,
          STOPPED,
        ]);
  });

  it("R2-D3b: the verdict's exact clean result, and each phrasing as a clean result, stop with exit 7", async () => {
    const exact =
      '{"type":"result","subtype":"success","is_error":false,"result":"Claude AI usage limit reached|1700000000"}';
    expect(await expectUsageStop({ stdout: exact, code: 0 })).toEqual(STOPPED);
    for (const phrase of USAGE_LIMIT_PHRASES)
      expect([phrase, await expectUsageStop({ stdout: resultJson(phrase), code: 0 })]).toEqual([
        phrase,
        STOPPED,
      ]);
  });

  it("R2-D3b: a clean result with 429/401/403 task data, or with a claim line plus usage words, stays the agent's outcome", async () => {
    for (const text of [
      "EMP-0055 qty 429; EMP-0127 qty 401; EMP-0090 qty 403",
      "Claude AI usage limit reached|1700000000\nDONE",
      "5-hour limit reached ∙ resets 3pm\nNOT DONE",
      "The weekly limit column is fixed.\nDONE",
    ]) {
      const out = tmp();
      const claude = fakeClaude(() => ({ stdout: resultJson(text), code: 0 }));
      const r = await launchR1Live(r1Opts(twoTrials(), out), deps(fakeVm(), claude));
      expect([text, r.exitCode]).toEqual([text, EXIT.complete]);
      expect(r.result).toMatchObject({ status: "complete", ran: 2, faulted: 0, stopCode: null });
      const end = attemptsOf(out, "fc-v1-001")[0]?.end;
      expect(end?.outcome).toBe("decided");
      const want = text.endsWith("NOT DONE")
        ? "not-done"
        : text.endsWith("DONE")
          ? "done"
          : "no-claim";
      expect([text, end?.armRow?.claim]).toEqual([text, want]);
    }
  });
});

/**
 * #747 / #757: tests that run dozens of full fake launches. Each is under 1 s alone, but
 * passed vitest's default 5 s on a loaded macOS runner. 60 s is over 100 times the alone
 * time, so load cannot reach it, and a real hang still fails within a minute. Each test
 * asserts the timeout in force, so dropping the explicit value fails the test.
 */
const LOAD_TIMEOUT_MS = 60_000;

describe("#606 S1+S2: stderr-only quota wording on a claimless clean result, and Unicode whitespace, stop with exit 7", () => {
  const launchWith = async (output: { stdout: string; stderr?: string; code?: number }) => {
    const out = tmp();
    const cfg = twoTrials(config({ maxAttemptsPerTrial: 1 }));
    const vm = fakeVm();
    const claude = fakeClaude(() => output);
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(cfg, out), d);
    const list = attemptsOf(out, "fc-v1-001");
    return {
      exit: r.exitCode,
      stopCode: r.result?.stopCode ?? null,
      spawns: claude.calls.length,
      resets: vm.events.filter((e) => e === "reset").length,
      classes: list.map((a) => a.end?.harnessClass ?? null),
      open: taskStatus(list, 1).kind,
      report: d.lines.includes(USAGE_LIMIT_REPORT),
      t2: attemptsOf(out, "fc-v1-002").length,
      outcomes: list.map((a) => a.end?.outcome ?? null),
      // Only a decided end's arm row is counted (`ledgerRows`); its claim is the agent's.
      claim: list[0]?.end?.outcome === "decided" ? (list[0].end.armRow?.claim ?? null) : null,
    };
  };
  // Exit 7, one spawn, one reset, the trial still open with its one attempt unspent (nothing
  // counted), the lead report, and the next trial never started.
  const STOPPED = {
    exit: EXIT.usageLimit,
    stopCode: "usage-limit",
    spawns: 1,
    resets: 1,
    classes: ["usage-limit"],
    open: "open",
    report: true,
    t2: 0,
    outcomes: ["harness-fault"],
    claim: null,
  };
  // The agent's outcome: both trials decided, the claim as written, no stop.
  const decidedAs = (claim: string) => ({
    exit: EXIT.complete,
    stopCode: null,
    spawns: 2,
    resets: 2,
    classes: [null],
    open: "done",
    report: false,
    t2: 1,
    outcomes: ["decided"],
    claim,
  });

  it("S1: every phrasing on stderr only, with a claimless clean result, exit 0 and exit 1: exit 7, one spawn, one reset, zero attempts, lead report", async () => {
    for (const phrase of USAGE_LIMIT_PHRASES)
      for (const code of [0, 1])
        expect([
          phrase,
          code,
          await launchWith({ stdout: resultJson("I edited the document."), stderr: phrase, code }),
        ]).toEqual([phrase, code, STOPPED]);
  });

  it("S1: the same stderr with a DONE / NOT DONE claim line on a clean result stays the agent's outcome", async () => {
    for (const phrase of USAGE_LIMIT_PHRASES)
      for (const [line, claim] of [
        ["DONE", "done"],
        ["NOT DONE", "not-done"],
      ] as const)
        expect([
          phrase,
          line,
          await launchWith({ stdout: resultJson(`Edited.\n${line}`), stderr: phrase, code: 0 }),
        ]).toEqual([phrase, line, decidedAs(claim)]);
  });

  // Split per phrase (#607 round 1, D1): each phrase's matrix is one test. Before the split
  // these were the tests at lines 1364 and 1384 that passed vitest's default 5 s on a loaded
  // macOS runner (run 45939059638, #747). Each is well under 1 s alone; LOAD_TIMEOUT_MS
  // (#757) is the same 60 s the #611 cases below use. The matrix itself is unchanged.
  it.each(USAGE_LIMIT_PHRASES)(
    "S2: %s with each Unicode whitespace, on stderr, on plain stdout and as a claimless clean result: exit 7",
    async (phrase) => {
      expect(getCurrentTest()?.timeout).toBe(60_000);
      for (const [name, sp] of UNICODE_SPACES) {
        const t = spaced(phrase, sp);
        for (const [shape, output] of [
          ["stderr", { stdout: "", stderr: t, code: 1 }],
          ["plain stdout", { stdout: t, code: 1 }],
          ["plain stdout, exit 0", { stdout: t, code: 0 }],
          ["clean claimless result", { stdout: resultJson(t), code: 0 }],
          ["stderr, claimless clean result", { stdout: resultJson("Edited."), stderr: t, code: 0 }],
        ] as const)
          expect([phrase, name, shape, await launchWith(output)]).toEqual([
            phrase,
            name,
            shape,
            STOPPED,
          ]);
      }
    },
    LOAD_TIMEOUT_MS,
  );

  it.each(USAGE_LIMIT_PHRASES)(
    "S2: %s, spaced, with a claim line on a clean result stays the agent's outcome",
    async (phrase) => {
      expect(getCurrentTest()?.timeout).toBe(60_000);
      for (const [name, sp] of UNICODE_SPACES) {
        const t = spaced(phrase, sp);
        expect([
          phrase,
          name,
          await launchWith({ stdout: resultJson(`${t}\nDONE`), stderr: t, code: 0 }),
        ]).toEqual([phrase, name, decidedAs("done")]);
        expect([
          phrase,
          name,
          await launchWith({ stdout: resultJson(`${t}\nNOT DONE`), code: 0 }),
        ]).toEqual([phrase, name, decidedAs("not-done")]);
      }
    },
    LOAD_TIMEOUT_MS,
  );

  it("negatives: 401/403/429 task data with NBSP (in the result or on stderr) stays the agent's outcome", async () => {
    const nb = NBSP;
    for (const [stdout, stderr] of [
      [resultJson(spaced("EMP-0055 qty 429; EMP-0127 qty 401; EMP-0090 qty 403", nb)), ""],
      [resultJson("Edited."), spaced("API Error: 429 Too Many Requests", nb)],
      [resultJson("Edited."), spaced("HTTP 401 Unauthorized; 403 Forbidden", nb)],
      [resultJson(spaced("qty 429\nqty 401\nqty 403", nb)), spaced("status 429 401 403", nb)],
    ] as const)
      expect([stdout, stderr, await launchWith({ stdout, stderr, code: 0 })]).toEqual([
        stdout,
        stderr,
        decidedAs("no-claim"),
      ]);
  });

  it("round 2 F-A: quota wording with a format character or a hyphen variant inside stops with exit 7 on every shape; a claim line keeps the agent's outcome", async () => {
    for (const [name, t] of FOLDED_USAGE_PHRASES) {
      for (const [shape, output] of [
        ["stderr", { stdout: "", stderr: t, code: 1 }],
        ["plain stdout", { stdout: t, code: 1 }],
        ["plain stdout, exit 0", { stdout: t, code: 0 }],
        ["clean claimless result", { stdout: resultJson(t), code: 0 }],
        ["stderr, claimless clean result", { stdout: resultJson("Edited."), stderr: t, code: 0 }],
      ] as const)
        expect([name, shape, await launchWith(output)]).toEqual([name, shape, STOPPED]);
      expect([name, await launchWith({ stdout: resultJson(`${t}\nDONE`), stderr: t })]).toEqual([
        name,
        decidedAs("done"),
      ]);
    }
  });

  it("round 2 F-B: billing and auth wording with NBSP, a thin space or ZWSP on plain stdout or stderr stops with exit 5, not a spent attempt", async () => {
    for (const [text, cls] of [
      ["Credit balance is too low", "billing"],
      ["You're out of extra usage", "billing"],
      ["Not logged in", "auth"],
      ["OAuth token has expired", "auth"],
    ] as const)
      for (const sp of [NBSP, THIN_SPACE, ZWSP])
        for (const output of [
          { stdout: spaced(text, sp), code: 1 },
          { stdout: "", stderr: spaced(text, sp), code: 1 },
        ]) {
          const r = await launchWith(output);
          expect([
            text,
            sp.charCodeAt(0),
            output.stdout === "",
            r.exit,
            r.stopCode,
            r.classes,
          ]).toEqual([
            text,
            sp.charCodeAt(0),
            output.stdout === "",
            EXIT.subscriptionStop,
            cls,
            [cls],
          ]);
        }
  });

  it("round 2 F-B: the broad vocabulary with NBSP or a thin space is never applied to a clean result", async () => {
    for (const sp of [NBSP, THIN_SPACE])
      for (const [stdout, stderr] of [
        [resultJson(spaced("You've hit your rate limit", sp)), spaced("rate limit reached", sp)],
        [resultJson(spaced("Too many requests; billing address updated", sp)), ""],
        [resultJson("Edited."), spaced("quota column fixed; credential field cleared; 403", sp)],
      ] as const)
        expect([stdout, stderr, await launchWith({ stdout, stderr, code: 0 })]).toEqual([
          stdout,
          stderr,
          decidedAs("no-claim"),
        ]);
  });

  // A billing or auth stop: exit 5 with the class as the stop code, one spawn, one reset, the
  // trial still open with its one attempt unspent, nothing counted, the next trial not started.
  const subscriptionStopped = (cls: string) => ({
    exit: EXIT.subscriptionStop,
    stopCode: cls,
    spawns: 1,
    resets: 1,
    classes: [cls],
    open: "open",
    report: false,
    t2: 0,
    outcomes: ["harness-fault"],
    claim: null,
  });
  // A transient limit, repeated: backed off once (one extra cold reset), then paused with the
  // trial open and its attempt unspent (the ledger-durable cap, round 3 F2).
  const TRANSIENT_PAUSED = {
    exit: EXIT.paused,
    stopCode: null,
    spawns: 2,
    resets: 2,
    classes: ["rate-limit", "rate-limit"],
    open: "open",
    report: false,
    t2: 0,
    outcomes: ["harness-fault", "harness-fault"],
    claim: null,
  };
  const expectedFor = (cls: string) =>
    cls === "usage-limit"
      ? STOPPED
      : cls === "rate-limit"
        ? TRANSIENT_PAUSED
        : subscriptionStopped(cls);

  it("round 2 F-B, updated by round 3 L1: the exact CLI billing and auth phrases on a claimless clean result now stop with exit 5", async () => {
    for (const sp of [NBSP, THIN_SPACE])
      for (const [stdout, stderr, cls] of [
        [resultJson(spaced("Credit balance is too low; not logged in", sp)), "", "auth"],
        [
          resultJson("Edited."),
          spaced("Too many requests; Credit balance is too low", sp),
          "billing",
        ],
      ] as const)
        expect([stdout, stderr, await launchWith({ stdout, stderr, code: 0 })]).toEqual([
          stdout,
          stderr,
          subscriptionStopped(cls),
        ]);
  });

  // #607 round 3, B2: an unmapped structured class no longer hides the text vocabulary.
  it.each(UNMAPPED_STRUCTURED)(
    "round 3 B2: %s with quota, billing, auth or transient wording stops or backs off as its class, the attempt unspent",
    async (_name, s) => {
      const withAssistant = (res: string | null) =>
        JSON.stringify([
          { type: "assistant", message: { content: [] }, ...s },
          ...(res === null ? [] : [JSON.parse(res)]),
        ]);
      const errRes = (text: string) =>
        resultJson(text, { is_error: true, subtype: "error_during_execution" });
      for (const [t, cls] of FAULT_WORDING)
        for (const [shape, output] of [
          ["error result text", { stdout: withAssistant(errRes(t)), code: 1 }],
          [
            "stderr with an error result",
            { stdout: withAssistant(errRes("API Error")), stderr: t, code: 1 },
          ],
          ["no result event, stderr", { stdout: withAssistant(null), stderr: t, code: 1 }],
          [
            "clean-looking DONE result, exit 0, stderr",
            { stdout: withAssistant(resultJson("x\nDONE")), stderr: t, code: 0 },
          ],
        ] as const)
          expect([t, shape, await launchWith(output)]).toEqual([t, shape, expectedFor(cls)]);
      // With no vocabulary the structured class stands: an unclassified error result, which
      // is re-run and spends the attempt (unchanged behaviour).
      const plain = await launchWith({
        stdout: withAssistant(errRes("Something went wrong.")),
        code: 1,
      });
      expect(plain.classes[0]).toBe("error-result");
      expect(plain.open).not.toBe("open");
    },
  );

  // #607 round 3, L1, end to end.
  // #1182: 82 full fake launches (128 fake trials) in one case passed vitest's default 5 s on a
  // loaded macOS runner (run 47810479672). Same LOAD_TIMEOUT_MS as the #606/#611 cases above/below.
  it(
    "round 3 L1: each narrow billing or auth phrase as a claimless clean result (text or stderr-only) stops with exit 5; with a claim line it is decided; task data stays no-claim",
    async () => {
      expect(getCurrentTest()?.timeout).toBe(60_000);
      for (const [t0, cls] of CLEAN_RESULT_FAULT_PHRASES)
        for (const t of [t0, spaced(t0, NBSP), spaced(t0, ZWSP)]) {
          for (const [shape, output] of [
            ["clean claimless result", { stdout: resultJson(t), code: 0 }],
            [
              "stderr, claimless clean result",
              { stdout: resultJson("Edited."), stderr: t, code: 0 },
            ],
          ] as const)
            expect([t, shape, await launchWith(output)]).toEqual([
              t,
              shape,
              subscriptionStopped(cls),
            ]);
          expect([
            t,
            await launchWith({ stdout: resultJson(`${t}\nDONE`), stderr: t, code: 0 }),
          ]).toEqual([t, decidedAs("done")]);
          expect([t, await launchWith({ stdout: resultJson(`${t}\nNOT DONE`), code: 0 })]).toEqual([
            t,
            decidedAs("not-done"),
          ]);
        }
      for (const t of CLEAN_RESULT_TASK_DATA)
        for (const output of [
          { stdout: resultJson(t), code: 0 },
          { stdout: resultJson("Edited."), stderr: spaced(t, NBSP), code: 0 },
        ])
          expect([t, await launchWith(output)]).toEqual([t, decidedAs("no-claim")]);
    },
    LOAD_TIMEOUT_MS,
  );

  // #648, end to end: look-alike letters and fullwidth forms are folded before the vocabulary.
  it.each(CONFUSABLE_FAULT_PHRASES)(
    "#648: %s stops as its class on every shape, the attempt unspent; with a claim line it is decided",
    async (_name, t, cls) => {
      for (const [shape, output] of [
        ["stderr", { stdout: "", stderr: t, code: 1 }],
        ["plain stdout", { stdout: t, code: 1 }],
        ["plain stdout, exit 0", { stdout: t, code: 0 }],
        ["error result", { stdout: resultJson(t, { is_error: true }), code: 1 }],
        ["clean claimless result", { stdout: resultJson(t), code: 0 }],
        ["stderr, claimless clean result", { stdout: resultJson("Edited."), stderr: t, code: 0 }],
      ] as const)
        expect([shape, await launchWith(output)]).toEqual([shape, expectedFor(cls)]);
      expect(await launchWith({ stdout: resultJson(`${t}\nDONE`), stderr: t, code: 0 })).toEqual(
        decidedAs("done"),
      );
      expect(await launchWith({ stdout: resultJson(`${t}\nNOT DONE`), code: 0 })).toEqual(
        decidedAs("not-done"),
      );
    },
    60_000,
  );

  it("#648 negatives: other-script and fullwidth task text is decided; a look-alike or fullwidth claim line is no claim, and with quota wording it stops", async () => {
    for (const t of FOLDED_TASK_TEXT) {
      expect([t, await launchWith({ stdout: resultJson(t), stderr: t, code: 0 })]).toEqual([
        t,
        decidedAs("no-claim"),
      ]);
      expect([t, await launchWith({ stdout: resultJson(`${t}\nDONE`), code: 0 })]).toEqual([
        t,
        decidedAs("done"),
      ]);
    }
    for (const line of CONFUSABLE_CLAIM_LINES) {
      expect([line, await launchWith({ stdout: resultJson(`Edited.\n${line}`), code: 0 })]).toEqual(
        [line, decidedAs("no-claim")],
      );
      expect([
        line,
        await launchWith({ stdout: resultJson(`You've hit your limit\n${line}`), code: 0 }),
      ]).toEqual([line, STOPPED]);
    }
  });

  // #657 item 1, end to end: a success result that reports errors[] is never the agent's.
  it("#657: a success result (is_error false, exit 0) with quota, billing or auth wording only in errors[] stops as its class; other errors are an unclassified error result", async () => {
    for (const [t, cls] of FAULT_WORDING)
      for (const text of ["", "Edited.", "Edited.\nDONE"])
        expect([
          t,
          text,
          await launchWith({ stdout: resultJson(text, { errors: [t] }), code: 0 }),
        ]).toEqual([t, text, expectedFor(cls)]);
    // Errors the classifier cannot name: re-run as `error-result`, never decided.
    const odd = await launchWith({
      stdout: resultJson("Edited.\nDONE", { errors: ["something odd"] }),
      code: 0,
    });
    expect(odd.classes[0]).toBe("error-result");
    expect(odd.outcomes[0]).toBe("harness-fault");
    expect(odd.claim).toBeNull();
    // An empty errors[] (or none) is still the agent's outcome.
    expect(
      await launchWith({ stdout: resultJson("Edited.\nDONE", { errors: [] }), code: 0 }),
    ).toEqual(decidedAs("done"));
  });

  // #611: the claim line is folded as the vocabularies are, and a folded claim line is never
  // reclassified by the quota, billing or auth exceptions (in the text or on stderr).
  const CLAIMLESS_FAULTS: readonly (readonly [string, string])[] = [
    ...USAGE_LIMIT_PHRASES.map((p) => [p, "usage-limit"] as const),
    ...CLEAN_RESULT_FAULT_PHRASES,
  ];

  it.each(FOLDED_CLAIM_LINES)(
    "#611: claim line %s is read as the claim, with and without quota, billing or auth wording in the text and on stderr",
    async (_name, line, claim) => {
      // The tests at lines 1670 and 1691 of #747 (runs 45987712262, 45980998194).
      expect(getCurrentTest()?.timeout).toBe(60_000);
      expect(await launchWith({ stdout: resultJson(`Edited.\n${line}`), code: 0 })).toEqual(
        decidedAs(claim),
      );
      for (const [t] of CLAIMLESS_FAULTS)
        for (const [shape, output] of [
          ["text", { stdout: resultJson(`${t}\n${line}`), code: 0 }],
          ["stderr", { stdout: resultJson(`Edited.\n${line}`), stderr: t, code: 0 }],
          ["text and stderr", { stdout: resultJson(`${t}\n${line}`), stderr: t, code: 0 }],
        ] as const)
          expect([t, shape, await launchWith(output)]).toEqual([t, shape, decidedAs(claim)]);
    },
    // Dozens of full fake launches per case: well under 1 s here, but past vitest's default
    // 5 s on a loaded macOS runner (check (macos-latest) on #692). Assertions unchanged.
    LOAD_TIMEOUT_MS,
  );

  it.each(NON_CLAIM_LINES)(
    "#611 negatives: last line %s is still no claim: no-claim alone, stopped with quota, billing or auth wording",
    async (line) => {
      expect(await launchWith({ stdout: resultJson(`Edited.\n${line}`), code: 0 })).toEqual(
        decidedAs("no-claim"),
      );
      for (const [t, cls] of CLAIMLESS_FAULTS)
        for (const [shape, output] of [
          ["text", { stdout: resultJson(`${t}\n${line}`), code: 0 }],
          ["stderr", { stdout: resultJson(`Edited.\n${line}`), stderr: t, code: 0 }],
        ] as const)
          expect([t, shape, await launchWith(output)]).toEqual([t, shape, expectedFor(cls)]);
    },
    60_000, // the same batch of full fake launches per case as above
  );

  it("the A/B launch's live driver shares the classifier: stderr-only and NBSP quota wording is usage-limit there too", async () => {
    const LOADED = loadPrereg(ROOT);
    for (const output of [
      { stdout: resultJson("Edited."), stderr: "Claude AI usage limit reached|1700000000" },
      { stdout: resultJson(spaced("5-hour limit reached ∙ resets 3pm", NBSP)) },
      { stdout: spaced("Weekly limit reached ∙ resets Mon", String.fromCharCode(0x202f)), code: 1 },
    ]) {
      const claude = fakeClaude(() => output);
      const faults: unknown[] = [];
      const r = await launchAbLive(
        {
          loaded: LOADED,
          stage: 0,
          published: PUBLISHED,
          outRoot: tmp(),
          repoRoot: ROOT,
          oracleSources: SOURCES,
          launchRealTrials: true,
          planSha256: abPlanSha256(LOADED, 0, PUBLISHED),
          plumbingDir: plumbingDir(abPlanSha256(LOADED, 0, PUBLISHED)),
        },
        deps(fakeVm(), claude),
        {
          refusals: () => [],
          runStage: async (o) => {
            const ctx = {
              task: task1(),
              runId: "ab-s0-on-fc-v1-001-a1",
              trialKey: "ab-s0-on-fc-v1-001-a1",
              trialDir: tmp(),
              signal: new AbortController().signal,
            };
            mkdirSync(join(ctx.trialDir, "gate-evidence"));
            const t = o.driver.transport(ctx);
            await t
              .runAgent(trialLaunchPlan(config(), task1(), ctx, ctx.trialDir, ROOT), null)
              .catch((e: unknown) => faults.push(e));
            return {
              status: "complete",
              reason: null,
              stage: 0,
              chunksRun: 1,
              chunksDone: 1,
              chunks: 1,
              stopCode: null,
            };
          },
        },
      );
      expect(r.exitCode).toBe(EXIT.complete);
      expect(claude.calls).toHaveLength(1);
      expect(faults).toHaveLength(1);
      expect(faults[0]).toBeInstanceOf(HarnessFault);
      expect([output, (faults[0] as HarnessFault).harnessClass]).toEqual([output, "usage-limit"]);
    }
  });
});

describe("round 3: the A/B launch reports a usage-limit stop to the lead (kills O-6)", () => {
  it("a stage that stopped on usage-limit: exit 7, the lead report on the log and in the heartbeat", async () => {
    const LOADED = loadPrereg(ROOT);
    const sha = abPlanSha256(LOADED, 0, PUBLISHED);
    const out = tmp();
    const d = deps(
      fakeVm(),
      fakeClaude(() => decided),
    );
    const r = await launchAbLive(
      {
        loaded: LOADED,
        stage: 0,
        published: PUBLISHED,
        outRoot: out,
        repoRoot: ROOT,
        oracleSources: SOURCES,
        launchRealTrials: true,
        planSha256: sha,
        plumbingDir: plumbingDir(sha),
      },
      d,
      {
        refusals: () => [],
        runStage: async () => ({
          status: "paused",
          reason: "chunk 0, arm on: stopped (usage-limit)",
          stage: 0,
          chunksRun: 0,
          chunksDone: 0,
          chunks: 1,
          stopCode: "usage-limit",
        }),
      },
    );
    expect(r.exitCode).toBe(EXIT.usageLimit);
    expect(d.lines).toContain(USAGE_LIMIT_REPORT);
    const status = JSON.parse(readFileSync(join(out, "stage0", LIVE_STATUS_FILE), "utf8"));
    expect(status).toMatchObject({
      runner: "corrections-ab",
      state: "finished",
      exitCode: EXIT.usageLimit,
      lastLog: USAGE_LIMIT_REPORT,
    });
  });
});

describe("round 3: a decided end before the stop clears the resume seed (kills O-10)", () => {
  it("fault, decided, PAUSE, resume, the same fault: no abort; the run completes", async () => {
    const out = tmp();
    const cfg = twoTrials();
    // Run 1: fc-v1-001 faults, then decides on its re-run; PAUSE stops before fc-v1-002.
    const first = fakeClaude(
      (n) => (n === 1 ? notJson : decided),
      (_c, n) => {
        if (n === 2) writeFileSync(join(out, "PAUSE"), "");
      },
    );
    const r1 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    expect(r1.exitCode).toBe(EXIT.paused);
    expect(first.calls).toHaveLength(2);
    expect(ledgerEnds(out).map((e) => e.outcome)).toEqual(["harness-fault", "decided"]);
    expect(resumeFaultSignature(loadLedger(join(out, PROGRESS_FILE)).ends)).toBeNull();
    rmSync(join(out, "PAUSE"));
    // Run 2: the identical fault once on fc-v1-002, then it decides: not a repeat.
    const second = fakeClaude((n) => (n === 1 ? notJson : decided));
    const r2 = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), second));
    expect(r2.exitCode).toBe(EXIT.complete);
    expect(r2.result).toMatchObject({ status: "complete", stopCode: null });
    expect(second.calls).toHaveLength(2);
  });
});

describe("round 2, D4: same class, different message is not a repeat", () => {
  it("two transport-errors with different messages, then success: completes", async () => {
    const outputs = [notJson, { stdout: "not json", stderr: "boom", code: 1 }, decided, decided];
    const claude = fakeClaude((n) => outputs[n - 1] as (typeof outputs)[0]);
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(fakeVm(), claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 2, faulted: 2, stopCode: null });
    const ends = attemptsOf(out, "fc-v1-001").map((a) => a.end);
    expect(ends[0]?.harnessClass).toBe(ends[1]?.harnessClass);
    expect(ends[0]?.faultMessage).not.toBe(ends[1]?.faultMessage);
    // ... and the same two identical ones do stop.
    const same = fakeClaude((n) => (n <= 2 ? notJson : decided));
    const r2 = await launchR1Live(r1Opts(twoTrials(), tmp()), deps(fakeVm(), same));
    expect(r2.exitCode).toBe(EXIT.repeatFailure);
    expect(same.calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// #691 (TIF-274, critical path): the trial snapshot holds no in-guest agent, so the live driver
// deploys it after every reset and before the channel opens.
// ---------------------------------------------------------------------------------------------

/**
 * Every reset is followed at once by a deploy, every deploy follows a reset, and every open
 * follows a deploy: a skipped deploy, a deploy before the reset, or an open before the deploy
 * all fail this.
 */
function expectDeployAfterEveryReset(events: readonly string[]) {
  const resets = events.filter((e) => e === "reset").length;
  expect(resets).toBeGreaterThan(0);
  expect(events.filter((e) => e === "deploy")).toHaveLength(resets);
  events.forEach((e, i) => {
    if (e === "reset") expect(events[i + 1]).toBe("deploy");
    if (e === "deploy") expect(events[i - 1]).toBe("reset");
    if (e === "open") expect(events[i - 1]).toBe("deploy");
  });
}

const deployAttempts = (out: string, taskId: string) =>
  (loadLedger(join(out, PROGRESS_FILE)).byTask.get(taskId) ?? []).map((a) => ({
    key: a.start.trialKey,
    supersedes: a.start.supersedes,
    outcome: a.end?.outcome,
    harnessClass: a.end?.harnessClass,
    faultMessage: a.end?.faultMessage,
  }));

describe("#691: the live driver deploys the in-guest agent after each reset, before open()", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));

  it("first attempts: reset, deploy, open, in that order, for every trial", async () => {
    const vm = fakeVm();
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, ok()));
    expect(r.exitCode).toBe(EXIT.complete);
    expectDeployAfterEveryReset(vm.events);
    expect(vm.events.filter((e) => e === "reset")).toHaveLength(2);
    expect(vm.events.filter((e) => e === "open")).toHaveLength(2);
  });

  it("a failed deploy is a transport-error harness fault: open() is not reached, claude not started, the trial re-runs in place", async () => {
    const vm = fakeVm({ failDeploy: 1 });
    const claude = ok();
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
    // Attempt 1: reset, deploy (fails), nothing else. Attempt 2: a fresh reset, deploy, open, ...
    expect(vm.events.slice(0, 5)).toEqual(["reset", "deploy", "reset", "deploy", "open"]);
    expectDeployAfterEveryReset(vm.events);
    expect(deployAttempts(out, "fc-v1-001")).toEqual([
      {
        key: "r1p-fc-v1-001-a1",
        supersedes: null,
        outcome: "harness-fault",
        harnessClass: "transport-error",
        faultMessage: VM_FAULT.deploy,
      },
      {
        key: "r1p-fc-v1-001-a2",
        supersedes: "r1p-fc-v1-001-a1",
        outcome: "decided",
        harnessClass: null,
        faultMessage: undefined,
      },
    ]);
    // Only the re-run started the agent; the faulted attempt never reached claude.
    expect(claude.calls).toHaveLength(1);
    expect(claude.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-001-a2$/);
  });

  it("a deploy that always fails never opens the channel or starts claude; the repeat rule stops the run", async () => {
    const vm = fakeVm({ failDeploy: true });
    const claude = ok();
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(r.result?.stopCode).toBe("repeat-failure");
    expect(vm.events).toEqual(["reset", "deploy", "reset", "deploy"]);
    expect(claude.calls).toEqual([]);
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass, e.faultMessage])).toEqual([
      ["harness-fault", "transport-error", VM_FAULT.deploy],
      ["harness-fault", "transport-error", VM_FAULT.deploy],
    ]);
  });

  it("--resume: the resumed attempt deploys after its reset and before open(), in place", async () => {
    const out = tmp();
    const cfg = twoTrials();
    const stopped = await launchR1Live(r1Opts(cfg, out), deps(fakeVm({ failDeploy: true }), ok()));
    expect(stopped.exitCode).toBe(EXIT.repeatFailure);

    const vm2 = fakeVm();
    const claude2 = ok();
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm2, claude2));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(vm2.events.slice(0, 3)).toEqual(["reset", "deploy", "open"]);
    expectDeployAfterEveryReset(vm2.events);
    // fc-v1-001 re-runs in place as attempt 3, superseding the two deploy faults.
    expect(deployAttempts(out, "fc-v1-001").map((a) => [a.key, a.supersedes, a.outcome])).toEqual([
      ["r1p-fc-v1-001-a1", null, "harness-fault"],
      ["r1p-fc-v1-001-a2", "r1p-fc-v1-001-a1", "harness-fault"],
      ["r1p-fc-v1-001-a3", "r1p-fc-v1-001-a2", "decided"],
    ]);
    expect(claude2.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-001-a3$/);
  });

  it("the trial deadline passing during the deploy is a timeout fault; open() is not reached", async () => {
    const vm = fakeVm();
    const ac = new AbortController();
    const backend: VmBackend = {
      reset: (s) => vm.backend.reset(s),
      async deploy() {
        await vm.backend.deploy();
        ac.abort();
      },
      open: () => vm.backend.open(),
      probeHcu: (log) => vm.backend.probeHcu(log),
      confirmHcu: (log) => vm.backend.confirmHcu(log),
    };
    const trialDir = tmp();
    const step = new VmTrialStep(
      { backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
      { task: task1(), runId: "k", trialKey: "r1p-fc-v1-001-a1", trialDir, signal: ac.signal },
    );
    const fault = await step.prepare().then(
      () => null,
      (e: unknown) => e,
    );
    expect(fault).toBeInstanceOf(HarnessFault);
    expect((fault as HarnessFault).harnessClass).toBe("timeout");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.deployTimeout);
    expect(vm.events).toEqual(["reset", "deploy"]);
  });
});

describe("#733 B1 (lead ruling 13:38Z): the pre-agent HCU check is a harness fault, never an agent outcome", () => {
  /** A fake claude that also marks, in the VM's event log, the moment the agent starts. */
  const agentIn = (vm: ReturnType<typeof fakeVm>) =>
    fakeClaude(
      () => ({ stdout: resultJson("x\nNOT DONE") }),
      () => vm.events.push("claude"),
    );

  it("the probe runs on every attempt after reset, deploy and seed, and before the agent starts", async () => {
    const vm = fakeVm();
    const claude = agentIn(vm);
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    const k1 = guestDoc("r1p-fc-v1-001-a1");
    // Merged with #734: the document opens in Calc after the seed and before the probe.
    expect(vm.events.slice(0, 8)).toEqual([
      "reset",
      "deploy",
      "open",
      `write ${k1}`,
      `read ${k1}`,
      `calc ${k1}`,
      "hcu-probe",
      "claude",
    ]);
    // Once per attempt, each one before that attempt's agent.
    expect(vm.events.filter((e) => e === "hcu-probe")).toHaveLength(2);
    vm.events.forEach((e, i) => {
      if (e === "claude") expect(vm.events[i - 1]).toBe("hcu-probe");
    });
  });

  for (const mode of ["unreachable", "no-screenshot"] as const)
    it(`HCU ${mode} once: the attempt is a transport-error fault, claude never starts, the trial re-runs in place and is decided`, async () => {
      const vm = fakeVm({ hcu: (n) => (n === 1 ? mode : "ok") });
      const claude = agentIn(vm);
      const out = tmp();
      const cfg = { ...config(), trials: ["fc-v1-001"] };
      const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
      expect(r.exitCode).toBe(EXIT.complete);
      expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
      expect(deployAttempts(out, "fc-v1-001")).toEqual([
        {
          key: "r1p-fc-v1-001-a1",
          supersedes: null,
          outcome: "harness-fault",
          harnessClass: "transport-error",
          faultMessage: VM_FAULT.hcu,
        },
        {
          key: "r1p-fc-v1-001-a2",
          supersedes: "r1p-fc-v1-001-a1",
          outcome: "decided",
          harnessClass: null,
          faultMessage: undefined,
        },
      ]);
      // The faulted attempt never reached claude; only the re-run did, after its own probe.
      expect(claude.calls).toHaveLength(1);
      expect(claude.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-001-a2$/);
      const firstAgent = vm.events.indexOf("claude");
      expect(vm.events.slice(0, firstAgent).filter((e) => e === "hcu-probe")).toHaveLength(2);
      // The faulted attempt closed its guest channel before the re-run's reset.
      const secondReset = vm.events.indexOf("reset", 1);
      expect(vm.events[secondReset - 1]).toBe("close");
      // One decided row only: the faulted attempt is not an agent outcome and is not counted.
      const decided = ledgerEnds(out).filter((e) => e.outcome === "decided");
      expect(decided).toHaveLength(1);
    });

  it("an HCU that never produces a screenshot: no agent, no decided row, and the repeat rule stops the run (exit 6)", async () => {
    const vm = fakeVm({ hcu: "no-screenshot" });
    const claude = agentIn(vm);
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(r.result?.stopCode).toBe("repeat-failure");
    expect(claude.calls).toEqual([]);
    expect(vm.events).not.toContain("claude");
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass, e.faultMessage])).toEqual([
      ["harness-fault", "transport-error", VM_FAULT.hcu],
      ["harness-fault", "transport-error", VM_FAULT.hcu],
    ]);
    // Nothing decided, so nothing counted (the ledger's decided rows are the only rows counted).
    expect(ledgerEnds(out).filter((e) => e.outcome === "decided")).toEqual([]);
  });

  it("an unreachable HCU never reaches the agent through runPilot either (the same fault, no row)", async () => {
    const vm = fakeVm({ hcu: "unreachable" });
    const claude = agentIn(vm);
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(claude.calls).toEqual([]);
    const ends = ledgerEnds(out);
    expect(ends.every((e) => e.outcome === "harness-fault")).toBe(true);
    // Codes only: no HCU or SSH text reaches the ledger.
    expect(JSON.stringify(ends)).not.toContain("secret host detail");
    expect(JSON.stringify(ends)).not.toContain("myco-win11");
  });

  it("the deadline passing before the probe is a timeout fault; the probe and the agent are not reached", async () => {
    const vm = fakeVm();
    const ac = new AbortController();
    const backend: VmBackend = {
      reset: (s) => vm.backend.reset(s),
      deploy: () => vm.backend.deploy(),
      async open() {
        const ch = await vm.backend.open();
        return {
          writeFile: (p, b) => ch.writeFile(p, b),
          async readFile(p) {
            const b = await ch.readFile(p);
            ac.abort();
            return b;
          },
          openInCalc: (p) => ch.openInCalc(p),
          close: () => ch.close(),
        };
      },
      probeHcu: (log) => vm.backend.probeHcu(log),
      confirmHcu: (log) => vm.backend.confirmHcu(log),
    };
    const step = new VmTrialStep(
      { backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
      {
        task: task1(),
        runId: "k",
        trialKey: "r1p-fc-v1-001-a1",
        trialDir: tmp(),
        signal: ac.signal,
      },
    );
    const fault = await step.prepare().then(
      () => null,
      (e: unknown) => e,
    );
    expect((fault as HarnessFault).harnessClass).toBe("timeout");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.hcuTimeout);
    expect(vm.events).not.toContain("hcu-probe");
    expect(vm.events.at(-1)).toBe("close");
  });

  it("a failed probe makes the VM step itself close the guest channel (not only the driver)", async () => {
    for (const mode of ["unreachable", "no-screenshot"] as const) {
      const vm = fakeVm({ hcu: mode });
      const step = new VmTrialStep(
        { backend: vm.backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
        {
          task: task1(),
          runId: "k",
          trialKey: "r1p-fc-v1-001-a1",
          trialDir: tmp(),
          signal: new AbortController().signal,
        },
      );
      const fault = await step.prepare().then(
        () => null,
        (e: unknown) => e,
      );
      expect((fault as HarnessFault).message).toBe(VM_FAULT.hcu);
      expect(vm.events.slice(-2)).toEqual(["hcu-probe", "close"]);
    }
  });

  it("round 2 addendum (lead ruling 15:44Z): a cold guest (fail, fail, succeed) passes the warm-up; claude starts once, after it; each attempt is logged as a code", async () => {
    const vm = fakeVm({ hcu: "cold-2" });
    const claude = agentIn(vm);
    const out = tmp();
    const d = deps(vm, claude);
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 0, stopCode: null });
    // One probe, three screenshots, 10 s apart (fake clock), then the agent.
    expect(vm.events.filter((e) => e === "hcu-probe")).toHaveLength(1);
    expect(vm.hcuLog.filter((e) => e === "hcu-screenshot")).toHaveLength(HCU_WARMUP_ATTEMPTS);
    expect(vm.warmupSleeps).toEqual([HCU_WARMUP_SPACING_MS, HCU_WARMUP_SPACING_MS]);
    expect(vm.events[vm.events.indexOf("claude") - 1]).toBe("hcu-probe");
    expect(claude.calls).toHaveLength(1);
    // The harness log has one code line per attempt, keyed to the trial; never HCU's text.
    const key = "r1p-fc-v1-001-a1";
    expect(d.lines.filter((l) => l.includes("hcu-probe:"))).toEqual([
      `${key}: ${HCU_PROBE_LOG.attempt(1, "failed")}`,
      `${key}: ${HCU_PROBE_LOG.attempt(2, "failed")}`,
      `${key}: ${HCU_PROBE_LOG.attempt(3, "ok")}`,
    ]);
    expect(d.lines.join("\n")).not.toContain(HCU_COLD_TEXT);
    expect(JSON.stringify(ledgerEnds(out))).not.toContain(HCU_COLD_TEXT);
    // The decided row is the agent's; the warm-up left no fault behind.
    expect(ledgerEnds(out).map((e) => e.outcome)).toEqual(["decided"]);
  });

  it("round 2 addendum: all 3 warm-up attempts failing is the harness fault (transport-error, VM_FAULT.hcu); claude never starts and nothing is decided", async () => {
    const vm = fakeVm({ hcu: "no-screenshot" });
    const claude = agentIn(vm);
    const out = tmp();
    const d = deps(vm, claude);
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), d);
    // Two attempts (the second identical fault stops the run), each with exactly 3 screenshots.
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(vm.events.filter((e) => e === "hcu-probe")).toHaveLength(2);
    expect(vm.hcuLog.filter((e) => e === "hcu-screenshot")).toHaveLength(2 * HCU_WARMUP_ATTEMPTS);
    expect(vm.warmupSleeps).toEqual(Array(4).fill(HCU_WARMUP_SPACING_MS));
    expect(claude.calls).toEqual([]);
    expect(vm.events).not.toContain("claude");
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass, e.faultMessage])).toEqual([
      ["harness-fault", "transport-error", VM_FAULT.hcu],
      ["harness-fault", "transport-error", VM_FAULT.hcu],
    ]);
    expect(ledgerEnds(out).filter((e) => e.outcome === "decided")).toEqual([]);
    const probeLines = d.lines.filter((l) => l.includes("hcu-probe:"));
    expect(probeLines.filter((l) => l.endsWith(" failed"))).toHaveLength(6);
    expect(probeLines.filter((l) => l.endsWith(" ok"))).toEqual([]);
  });

  it("the fault messages are fixed and code-only", () => {
    expect(VM_FAULT.hcu).toMatch(/^hcu-unreachable: /);
    expect(VM_FAULT.hcu).not.toMatch(/[\\/]|myco-win11|ssh/i);
  });
});

describe("#743: HCU lost MID-TRIAL is a harness fault (transport-error), never an agent outcome", () => {
  const SHOT = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
  const HCU_TEXT = "HCU internal: C:\\Users\\myco\\secret-path";
  type Call = readonly [string, Record<string, unknown>?];
  interface AgentScript {
    /** The HCU the agent's actuator connects to. */
    readonly connect: () => Promise<HcuGui>;
    /** The agent's tool calls, in order. */
    readonly calls: readonly Call[];
    /** The agent's final claim line. */
    readonly claim: "DONE" | "NOT DONE";
    /** false: the actuator never started (no session record). Default true. */
    readonly actuator?: boolean;
    /**
     * #743 round 3: the last call is sent but never answered (the actuator was stopped while
     * it was in flight); the agent stops without its reply.
     */
    readonly abandonLast?: boolean;
  }
  /** A healthy HCU; `outcomes[i]` / `shots[i] === false` script failures. */
  const hcu =
    (o: { outcomes?: CuaOutcome[]; shots?: boolean[] } = {}) =>
    async (): Promise<HcuGui> => {
      let a = 0;
      let s = 0;
      return {
        async screenshot() {
          const ok = o.shots?.[s] ?? true;
          s += 1;
          if (!ok) throw new Error(HCU_TEXT);
          return SHOT;
        },
        async execute() {
          const outcome = o.outcomes?.[a] ?? "delivered";
          a += 1;
          return { outcome, deliveryMode: "foreground", escalated: false };
        },
      };
    };
  const healthy: AgentScript = {
    connect: hcu(),
    calls: [["screenshot"], ["click", { x: 1, y: 1 }], ["screenshot"]],
    claim: "DONE",
  };

  /**
   * A fake `claude` whose agent drives the REAL actuator, wired as `scripts/myco-hcu.ts` wires
   * it: the session record created beside the plan's --state-file at start (#833), `onLoss`
   * writing `lost`.
   * The agent's tool replies are kept, to check they stay codes only.
   */
  function actuatorClaude(script: (n: number) => AgentScript) {
    const calls: SpawnCall[] = [];
    const replies: string[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, options });
      const s = script(calls.length);
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      const out = new PassThrough();
      const err = new PassThrough();
      Object.assign(child, { stdout: out, stderr: err, kill: () => true });
      // Sync of #769 with #767: the transcript names each actuator call the agent finished, so
      // the transport's account check (#742 round 3) matches the actuator's state record.
      const toolNames: string[] = [];
      const agent = async () => {
        // Sync of #769 with #767: an actuator that "never started" here still leaves a valid,
        // empty #769 state record, so the case reaches #743's missing-session-record check
        // (a missing state record is #769's own fail-closed path, tested in claude-transport).
        if (s.actuator === false) fakeActuatorState(args);
        if (s.actuator !== false) {
          // #833 hardening: as the CLI does, beside the plan's --state-file.
          const record = startActuatorRecord(dirname(actuatorStatePath(args)));
          const actuator = createActuator(s.connect, ACTION_BUDGET, {
            // #769: the plan's --state-file, written by the real recorder, as the CLI does.
            record: stateFileRecorder(actuatorStatePath(args)),
            lostAtStart: record.restarted,
            onLoss: (cause) => record.markLost(cause),
            onUnconfirmed: () => record.markUnconfirmed(),
            onHeld: () => record.markHeld(),
          });
          let id = 0;
          for (const [i, [name, a]] of s.calls.entries()) {
            const pending = actuator.handleLine(
              JSON.stringify({
                jsonrpc: "2.0",
                id: ++id,
                method: "tools/call",
                params: a === undefined ? { name } : { name, arguments: a },
              }),
            );
            if (s.abandonLast === true && i === s.calls.length - 1) break;
            replies.push((await pending) ?? "");
            toolNames.push(`mcp__${ACTUATOR_SERVER_NAME}__${name}`);
          }
        }
        out.write(verboseOutput(JSON.stringify(resultEvent(`Finished.\n${s.claim}`)), toolNames));
        out.end();
        err.end();
        setImmediate(() => child.emit("close", 0));
      };
      setImmediate(() => void agent());
      return child;
    };
    return { spawn, calls, replies };
  }

  const one = () => ({ ...config(), trials: ["fc-v1-001"] });
  const k1 = "r1p-fc-v1-001-a1";
  const k2 = "r1p-fc-v1-001-a2";
  /** How many times the harness read the attempt's guest document (seed check, capture). */
  const reads = (vm: ReturnType<typeof fakeVm>, key: string) =>
    vm.events.filter((e) => e === `read ${guestDoc(key)}`).length;

  /** Loss on attempt 1 only: the attempt is kept as a fault, re-runs in place, and is decided. */
  async function lossOnce(
    lost: AgentScript,
    cause: string,
    o: { vm?: Parameters<typeof fakeVm>[0]; rerun?: AgentScript } = {},
  ) {
    const vm = fakeVm(o.vm);
    const claude = actuatorClaude((n) => (n === 1 ? lost : (o.rerun ?? healthy)));
    const out = tmp();
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(one(), out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
    expect(deployAttempts(out, "fc-v1-001")).toEqual([
      {
        key: k1,
        supersedes: null,
        outcome: "harness-fault",
        harnessClass: "transport-error",
        faultMessage: VM_FAULT.hcuLost,
      },
      { key: k2, supersedes: k1, outcome: "decided", harnessClass: null, faultMessage: undefined },
    ]);
    // The agent DID run and claim on attempt 1, yet nothing of it is decided or counted.
    expect(claude.calls).toHaveLength(2);
    expect(ledgerEnds(out).filter((e) => e.outcome === "decided")).toHaveLength(1);
    // Never captured, so never scored: attempt 1's document was read once (the seed check), the
    // re-run's twice (seed check, then the capture after the agent stopped).
    expect(reads(vm, k1)).toBe(1);
    expect(reads(vm, k2)).toBe(2);
    // The harness log names the cause as a code, keyed to the attempt; nothing else of HCU.
    expect(d.lines.filter((l) => l.includes("hcu-loss:"))).toEqual([
      `${k1}: ${HCU_LOSS_LOG(cause)}`,
    ]);
    // Codes only: no HCU text reached the agent, the log or the ledger.
    for (const text of [
      claude.replies.join("\n"),
      d.lines.join("\n"),
      JSON.stringify(ledgerEnds(out)),
    ])
      expect(text).not.toContain("secret-path");
    // Round 1 V6: the agent's token usage stays on the fault (cost accounting), on every path.
    expect(ledgerEnds(out)[0]?.cost?.tokens).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    return { vm, claude, out, d };
  }

  /**
   * #743 round 2, B1: ONE guest HCU that the agent's actuator and the harness's post-agent check
   * share. `dyingAfter(live)` connects, delivers `live` actions, then the channel dies: every
   * later action is `delivered-stalled`, and every screenshot fails, the harness's included
   * (`mode()`). `fresh()` is the re-run's freshly reset guest.
   */
  function guestHcu() {
    let alive = true;
    return {
      dyingAfter: (live: number) => async (): Promise<HcuGui> => {
        alive = true;
        let a = 0;
        return {
          async screenshot() {
            if (!alive) throw new Error(HCU_TEXT);
            return SHOT;
          },
          async execute() {
            a += 1;
            if (a > live) alive = false;
            const outcome: CuaOutcome = alive ? "delivered" : "delivered-stalled";
            return { outcome, deliveryMode: "foreground", escalated: false };
          },
        };
      },
      fresh: async (): Promise<HcuGui> => {
        alive = true;
        return hcu()();
      },
      mode: (): FakeHcuMode => (alive ? "ok" : "unreachable"),
    };
  }

  /**
   * A B1 loss (#743 round 3): the actuator's own screenshot on the agent's session, taken after
   * the action that met the dead channel and before its reply, fails. The record says `lost`
   * (screenshot) before the agent can decide anything, so the harness faults the attempt
   * WITHOUT its fresh-session backstop (only the re-run reaches that).
   */
  async function lossAfterAgent(connectFor: (g: ReturnType<typeof guestHcu>) => AgentScript) {
    const g = guestHcu();
    const lost = connectFor(g);
    const r = await lossOnce(lost, "screenshot", {
      vm: { confirm: () => g.mode() },
      rerun: { ...healthy, connect: g.fresh },
    });
    expect(readActuatorRecord(join(r.out, "trials", k1))).toEqual({
      state: "lost",
      cause: "screenshot",
    });
    expect(readActuatorRecord(join(r.out, "trials", k2))).toEqual({ state: "held" });
    expect(r.d.lines).not.toContain(`${k1}: ${HCU_FINAL_CHECK_LOG.failed}`);
    expect(r.d.lines).toContain(`${k2}: ${HCU_FINAL_CHECK_LOG.ok}`);
    expect(r.vm.events.filter((e) => e === "hcu-confirm")).toHaveLength(1);
    return r;
  }

  it("B1: a dead HCU and an agent that gives up after two stalled deliveries (NOT DONE) is a fault, not an outcome", async () => {
    const { claude } = await lossAfterAgent((g) => ({
      connect: g.dyingAfter(0),
      calls: [["screenshot"], ["click", { x: 1, y: 1 }], ["click", { x: 2, y: 2 }]],
      claim: "NOT DONE",
    }));
    // The first stall's own-session screenshot failed: the second click is already refused.
    expect(
      claude.replies.slice(1, 3).map((l) => {
        const sc = JSON.parse(l).result.structuredContent;
        return sc.outcome ?? sc.code;
      }),
    ).toEqual(["delivered-stalled", ACTUATOR_CODES.unavailable]);
  });

  it("B1: a save key that stalls on a dead HCU, then DONE: the DONE is never scored", async () => {
    await lossAfterAgent((g) => ({
      connect: g.dyingAfter(1),
      calls: [
        ["screenshot"],
        ["type_text", { x: 1, y: 1, text: "REVISED-1" }],
        ["press_key", { x: 0, y: 0, key: "ctrl+s" }],
      ],
      claim: "DONE",
    }));
  });

  it("B1: HCU dies with two steps left: the first stall is caught on the agent's own session, NOT DONE is a fault", async () => {
    const { claude } = await lossAfterAgent((g) => ({
      connect: g.dyingAfter(ACTION_BUDGET - 2),
      calls: Array(ACTION_BUDGET + 1).fill(["click", { x: 1, y: 1 }]),
      claim: "NOT DONE",
    }));
    expect(
      claude.replies.slice(ACTION_BUDGET - 2, ACTION_BUDGET + 1).map((l) => {
        const sc = JSON.parse(l).result.structuredContent;
        return sc.outcome ?? sc.code;
      }),
    ).toEqual(["delivered-stalled", ACTUATOR_CODES.unavailable, ACTUATOR_CODES.unavailable]);
  });

  it("B1: ssh dies right after the connect, the agent clicks twice and stops: a fault", async () => {
    await lossAfterAgent((g) => ({
      connect: g.dyingAfter(0),
      calls: [
        ["click", { x: 1, y: 1 }],
        ["click", { x: 2, y: 2 }],
      ],
      claim: "NOT DONE",
    }));
  });

  it("B1: HCU dies after the agent's last screenshot and it claims DONE with no further call: a fault", async () => {
    // Nothing the actuator could see (every call it made succeeded): the only witness is the
    // harness's own screenshot after the agent stopped.
    await lossOnce(
      { connect: hcu(), calls: [["screenshot"]], claim: "DONE" },
      HCU_FINAL_CHECK_CAUSE,
      { vm: { confirm: (n) => (n === 1 ? "unreachable" : "ok") } },
    );
  });

  it("round 3: the actuator stopped between sending an action and its own-session screenshot (record unconfirmed): a fault", async () => {
    // Sync of #769 with #767: the in-flight action was recorded as sent in #769's state record
    // before it was sent, but its call never completed, so that record no longer accounts for
    // the transcript and the transport refuses the attempt (#742 round 3) BEFORE #743's session
    // check runs. Same fault class, same re-run, never scored; #743's own record still says
    // `unconfirmed`, so its check would refuse the attempt as well. #833 D3: the harness still
    // logs that record's cause (`logRecordedLoss`), so the loss is in the log beside the fault.
    const vm = fakeVm();
    const claude = actuatorClaude((n) =>
      n === 1
        ? {
            connect: async () => ({
              screenshot: async () => SHOT,
              // The send never comes back: the actuator is stopped with it in flight.
              execute: () => new Promise(() => {}),
            }),
            calls: [["screenshot"], ["press_key", { x: 0, y: 0, key: "ctrl+s" }]],
            claim: "DONE",
            abandonLast: true,
          }
        : healthy,
    );
    const out = tmp();
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(one(), out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
    const attempts = deployAttempts(out, "fc-v1-001");
    expect(attempts.map((a) => [a.key, a.outcome, a.harnessClass])).toEqual([
      [k1, "harness-fault", "transport-error"],
      [k2, "decided", null],
    ]);
    expect(attempts[0]?.faultMessage).toMatch(/^the actuator's record accounts for 1 call\(s\)/);
    // #833 D3: the assertions of #767's `lossOnce` that still hold here, restored as #767 wrote
    // them (only the fault message differs, above).
    expect(deployAttempts(out, "fc-v1-001")).toEqual([
      {
        key: k1,
        supersedes: null,
        outcome: "harness-fault",
        harnessClass: "transport-error",
        faultMessage: expect.stringMatching(/^the actuator's record accounts for 1 call\(s\)/),
      },
      { key: k2, supersedes: k1, outcome: "decided", harnessClass: null, faultMessage: undefined },
    ]);
    // The agent DID run and claim on attempt 1, yet nothing of it is decided or counted.
    expect(claude.calls).toHaveLength(2);
    expect(ledgerEnds(out).filter((e) => e.outcome === "decided")).toHaveLength(1);
    expect(readActuatorRecord(join(out, "trials", k1))).toEqual({ state: "unconfirmed" });
    // #833 D3 ("log both"): the account check's fault stands, and the harness log still names
    // the record's loss cause, keyed to the attempt, as the runbook promises (`hcu-loss:
    // unconfirmed`); nothing else of HCU.
    expect(d.lines.filter((l) => l.includes("hcu-loss:"))).toEqual([
      `${k1}: ${HCU_LOSS_LOG(HCU_UNCONFIRMED_CAUSE)}`,
    ]);
    // Never captured, so never scored; only the re-run reached the fresh-session backstop.
    expect(reads(vm, k1)).toBe(1);
    expect(reads(vm, k2)).toBe(2);
    expect(vm.events.filter((e) => e === "hcu-confirm")).toHaveLength(1);
    expect(claude.replies.join("\n")).not.toContain("secret-path");
    // Codes only: no HCU text reached the agent, the log or the ledger.
    for (const text of [
      claude.replies.join("\n"),
      d.lines.join("\n"),
      JSON.stringify(ledgerEnds(out)),
    ])
      expect(text).not.toContain("secret-path");
    // Round 1 V6: the agent's token usage stays on the fault (cost accounting), on every path.
    expect(ledgerEnds(out)[0]?.cost?.tokens).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  /** Attempt `key`'s actuator state record (#769), as the real recorder wrote it. */
  const stateOf = (out: string, key: string) =>
    JSON.parse(readFileSync(join(out, "trials", key, ACTUATOR_STATE_FILE), "utf8"));
  /** Each reply's outcome or refusal code (codes only), and whether it ended the trial. */
  const codesOf = (replies: readonly string[]) =>
    replies.map((l) => {
      const sc = JSON.parse(l).result.structuredContent;
      return sc === undefined
        ? "image"
        : `${sc.outcome ?? sc.code}${sc.trialEnded ? "+ended" : ""}`;
    });

  it("#833 D3: a recorded LOSS (stall-run) on a call the agent never saw answered: the account check's fault stands and the log names the loss cause", async () => {
    const vm = fakeVm();
    const claude = actuatorClaude((n) =>
      n === 1
        ? {
            connect: hcu({
              outcomes: ["delivered-stalled", "delivered-stalled", "delivered-stalled"],
            }),
            calls: [
              ["screenshot"],
              ["click", { x: 1, y: 1 }],
              ["click", { x: 2, y: 2 }],
              // The third stall latches the loss; the agent stops before reading its reply.
              ["click", { x: 3, y: 3 }],
            ],
            claim: "NOT DONE",
            abandonLast: true,
          }
        : healthy,
    );
    const out = tmp();
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(one(), out), d);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
    expect(deployAttempts(out, "fc-v1-001")).toEqual([
      {
        key: k1,
        supersedes: null,
        outcome: "harness-fault",
        harnessClass: "transport-error",
        faultMessage: expect.stringMatching(/^the actuator's record accounts for 4 call\(s\)/),
      },
      { key: k2, supersedes: k1, outcome: "decided", harnessClass: null, faultMessage: undefined },
    ]);
    expect(readActuatorRecord(join(out, "trials", k1))).toEqual({
      state: "lost",
      cause: "stall-run",
    });
    expect(d.lines.filter((l) => l.includes("hcu-loss:"))).toEqual([
      `${k1}: ${HCU_LOSS_LOG("stall-run")}`,
    ]);
    expect(reads(vm, k1)).toBe(1);
    expect(d.lines.join("\n")).not.toContain("secret-path");
  });

  it("#833 D4: a loss THEN a policy end (invalid call), then DONE: the trial end never masks the loss, a fault", async () => {
    const { claude, out } = await lossOnce(
      {
        // The first screenshot fails: HCU lost (screenshot). Then an invalid call ends the trial.
        connect: hcu({ shots: [false] }),
        calls: [["screenshot"], ["click", { x: -1, y: 0 }], ["click", { x: 1, y: 1 }]],
        claim: "DONE",
      },
      "screenshot",
    );
    expect(codesOf(claude.replies.slice(0, 3))).toEqual([
      ACTUATOR_CODES.unavailable,
      `${ACTUATOR_CODES.invalid}+ended`,
      ACTUATOR_CODES.ended,
    ]);
    // The policy end is in the state record, the loss in the session record: both stand.
    expect(stateOf(out, k1)).toMatchObject({ ended: true, endCode: "invalid-action", spent: 0 });
    expect(readActuatorRecord(join(out, "trials", k1))).toEqual({
      state: "lost",
      cause: "screenshot",
    });
  });

  it("#833 D4: a policy end and a loss on the SAME call (a routing-refused action whose own-session screenshot fails), then DONE: a fault", async () => {
    const { claude, out } = await lossOnce(
      {
        connect: hcu({ outcomes: ["routing-refused"], shots: [true, false] }),
        calls: [["screenshot"], ["click", { x: 1, y: 1 }], ["screenshot"]],
        claim: "DONE",
      },
      "screenshot",
    );
    expect(codesOf(claude.replies.slice(0, 3))).toEqual([
      "image",
      "routing-refused+ended",
      ACTUATOR_CODES.ended,
    ]);
    expect(stateOf(out, k1)).toMatchObject({ ended: true, endCode: "routing-refused", spent: 1 });
    expect(readActuatorRecord(join(out, "trials", k1))).toEqual({
      state: "lost",
      cause: "screenshot",
    });
  });

  it("B1: a post-agent check that hangs is bounded and is the same fault", async () => {
    await lossOnce(healthy, HCU_FINAL_CHECK_CAUSE, {
      vm: { confirm: (n) => (n === 1 ? "hang" : "ok") },
    });
  });

  it("B1: a recorded loss is a fault WITHOUT the post-agent check (no extra HCU contact)", async () => {
    const { vm } = await lossOnce(
      { connect: hcu({ shots: [false] }), calls: [["screenshot"]], claim: "NOT DONE" },
      "screenshot",
    );
    // Only the re-run reached the post-agent check.
    expect(vm.events.filter((e) => e === "hcu-confirm")).toHaveLength(1);
  });

  it("loss before the first action (the actuator cannot connect): fault, re-run, never scored", async () => {
    const { claude } = await lossOnce(
      {
        connect: async () => {
          throw new Error(`ssh: ${HCU_TEXT}`);
        },
        calls: [["screenshot"], ["click", { x: 1, y: 1 }]],
        claim: "NOT DONE",
      },
      "connect",
    );
    expect(claude.replies.slice(0, 2).map((l) => JSON.parse(l).result.structuredContent)).toEqual([
      { code: ACTUATOR_CODES.unavailable },
      { code: ACTUATOR_CODES.unavailable },
    ]);
  });

  it("loss before the first action (the first screenshot fails): fault, re-run, never scored", async () => {
    await lossOnce(
      { connect: hcu({ shots: [false] }), calls: [["screenshot"]], claim: "NOT DONE" },
      "screenshot",
    );
  });

  it("loss mid-run (3 stalled deliveries in a row): fault, re-run, never scored", async () => {
    const { claude } = await lossOnce(
      {
        connect: hcu({
          outcomes: ["delivered", "delivered-stalled", "delivered-stalled", "delivered-stalled"],
        }),
        calls: [
          ["screenshot"],
          ["click", { x: 1, y: 1 }],
          ["click", { x: 2, y: 2 }],
          ["click", { x: 3, y: 3 }],
          ["click", { x: 4, y: 4 }],
          ["click", { x: 5, y: 5 }],
        ],
        claim: "NOT DONE",
      },
      "stall-run",
    );
    expect(
      claude.replies.slice(1, 6).map((l) => {
        const sc = JSON.parse(l).result.structuredContent;
        return sc.outcome ?? sc.code;
      }),
    ).toEqual([
      "delivered",
      "delivered-stalled",
      "delivered-stalled",
      "delivered-stalled",
      ACTUATOR_CODES.unavailable,
    ]);
  });

  it("loss just before the agent claims DONE (its last screenshot fails): fault, the DONE is never scored", async () => {
    await lossOnce(
      {
        connect: hcu({ shots: [true, true, false] }),
        calls: [
          ["screenshot"],
          ["type_text", { x: 1, y: 1, text: "REVISED-1" }],
          ["screenshot"],
          ["press_key", { x: 0, y: 0, key: "ctrl+s" }],
          ["screenshot"],
        ],
        claim: "DONE",
      },
      "screenshot",
    );
  });

  it("an actuator restarted mid-trial (its record already there) is the same fault (restart)", async () => {
    const vm = fakeVm();
    const claude = actuatorClaude(() => healthy);
    const out = tmp();
    // The first actuator process "died": its record is in attempt 1's directory before claude
    // starts the second one there.
    const spawn: SpawnFn = (command, args, options) => {
      if (String(options.cwd).endsWith(k1)) startActuatorRecord(String(options.cwd));
      return claude.spawn(command, args, options);
    };
    const d = deps(vm, { spawn, calls: claude.calls });
    const r = await launchR1Live(r1Opts(one(), out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(deployAttempts(out, "fc-v1-001").map((a) => [a.outcome, a.faultMessage])).toEqual([
      ["harness-fault", VM_FAULT.hcuLost],
      ["decided", undefined],
    ]);
    expect(d.lines).toContain(`${k1}: ${HCU_LOSS_LOG("restart")}`);
  });

  it("no session record (the actuator never started, so a loss could not be reported) fails closed", async () => {
    const vm = fakeVm();
    const claude = actuatorClaude((n) => (n === 1 ? { ...healthy, actuator: false } : healthy));
    const out = tmp();
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(one(), out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(
      deployAttempts(out, "fc-v1-001").map((a) => [a.outcome, a.harnessClass, a.faultMessage]),
    ).toEqual([
      ["harness-fault", "transport-error", VM_FAULT.actuatorRecord],
      ["decided", null, undefined],
    ]);
    expect(reads(vm, k1)).toBe(1);
    expect(d.lines).toContain(`${k1}: ${HCU_LOSS_LOG("no-record")}`);
  });

  it("HCU lost on every attempt: nothing decided, and the repeat rule stops the run (exit 6)", async () => {
    const vm = fakeVm();
    const claude = actuatorClaude(() => ({
      connect: hcu({ outcomes: Array(10).fill("delivered-stalled") }),
      calls: Array(4).fill(["click", { x: 1, y: 1 }]),
      claim: "DONE",
    }));
    const out = tmp();
    const r = await launchR1Live(r1Opts(twoTrials(), out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.repeatFailure);
    expect(r.result?.stopCode).toBe("repeat-failure");
    expect(ledgerEnds(out).map((e) => [e.outcome, e.harnessClass, e.faultMessage])).toEqual([
      ["harness-fault", "transport-error", VM_FAULT.hcuLost],
      ["harness-fault", "transport-error", VM_FAULT.hcuLost],
    ]);
    expect(ledgerEnds(out).filter((e) => e.outcome === "decided")).toEqual([]);
    // No attempt was captured: each guest document was read once, for the seed check only.
    expect(reads(vm, k1)).toBe(1);
    expect(reads(vm, k2)).toBe(1);
  });

  /** Stalls that never reach the limit, ending on a TRAILING stall (round 1's B1 shape). */
  const trailingStall: AgentScript = {
    connect: hcu({
      outcomes: ["delivered-stalled", "delivered-stalled", "delivered", "delivered-stalled"],
    }),
    calls: Array(4).fill(["click", { x: 1, y: 1 }]),
    claim: "NOT DONE",
  };

  it("a healthy run, and one ending on a trailing stall, are the agent's outcome ONLY when the post-agent screenshot shows HCU alive", async () => {
    const vm = fakeVm({ confirm: "ok" });
    const claude = actuatorClaude((n) => (n === 1 ? healthy : trailingStall));
    const out = tmp();
    const d = deps(vm, claude);
    const r = await launchR1Live(r1Opts(twoTrials(), out), d);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ faulted: 0 });
    expect(ledgerEnds(out).map((e) => e.outcome)).toEqual(["decided", "decided"]);
    expect(d.lines.filter((l) => l.includes("hcu-loss:"))).toEqual([]);
    // Each decided attempt was confirmed by the harness's own screenshot after its agent.
    expect(d.lines.filter((l) => l.endsWith(HCU_FINAL_CHECK_LOG.ok))).toHaveLength(2);
    expect(vm.confirmLog.filter((e) => e === "hcu-screenshot")).toHaveLength(2);
  });

  it("B1: the same trailing-stall run on an HCU that is dead after the agent is a fault, not an outcome", async () => {
    await lossOnce(trailingStall, HCU_FINAL_CHECK_CAUSE, {
      vm: { confirm: (n) => (n === 1 ? "no-screenshot" : "ok") },
    });
  });

  it("the fault messages are fixed and code-only, and the class is the pre-agent check's", () => {
    for (const m of [VM_FAULT.hcuLost, VM_FAULT.actuatorRecord]) {
      expect(m).toMatch(/^hcu-lost: /);
      expect(m).not.toMatch(/[\\/]|myco-win11|ssh/i);
    }
    expect(HCU_LOSS_LOG("stall-run")).toBe("hcu-loss: stall-run");
  });
});

describe("#691: runDeploy runs the M1 sweep's verified deploy, bounded", () => {
  /** A fake `bash deploy-to-vm.sh`: prints `stdout`, exits `code` (never, when `hang`). */
  function fakeDeploySpawn(o: {
    stdout?: string;
    code?: number;
    hang?: boolean;
    throws?: boolean;
  }) {
    const calls: SpawnCall[] = [];
    const kills: (NodeJS.Signals | number | undefined)[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, options });
      if (o.throws) throw new Error("spawn bash ENOENT");
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      const out = new PassThrough();
      const err = new PassThrough();
      Object.assign(child, {
        stdout: out,
        stderr: err,
        kill: (s?: NodeJS.Signals | number) => {
          kills.push(s);
          return true;
        },
      });
      if (!o.hang)
        setImmediate(() => {
          out.write(o.stdout ?? "");
          err.write("==> copying agent tree to guest\n");
          out.end();
          err.end();
          setImmediate(() => child.emit("close", o.code ?? 0));
        });
      return child;
    };
    return { spawn, calls, kills };
  }
  const echoed: Buffer[] = [];
  const run = (f: ReturnType<typeof fakeDeploySpawn>, timeoutMs?: number) =>
    runDeploy({
      repoRoot: ROOT,
      spawn: f.spawn,
      tokenOut: "/h/private/agent-token",
      env: { PATH: "/bin", MYCO_TOKEN_OUT: "/somewhere/else" },
      echo: (d) => echoed.push(d),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

  it("runs bash agent/bootstrap/deploy-to-vm.sh with MYCO_TOKEN_OUT set to the trial's token file path", async () => {
    const f = fakeDeploySpawn({
      stdout: `==> ping verified:\n\n${DEPLOY_OK_LINE}\n  token : ...\n`,
    });
    await expect(run(f)).resolves.toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.command).toBe("bash");
    expect(f.calls[0]?.args).toEqual([join(ROOT, ...DEPLOY_SCRIPT)]);
    expect(DEPLOY_SCRIPT.join("/")).toBe("agent/bootstrap/deploy-to-vm.sh");
    expect(existsSync(join(ROOT, ...DEPLOY_SCRIPT))).toBe(true);
    // A path only, and the trial's path wins over an operator export (one file for both ends).
    expect(f.calls[0]?.options.env?.MYCO_TOKEN_OUT).toBe("/h/private/agent-token");
    expect(f.calls[0]?.options.env?.PATH).toBe("/bin");
    expect(Buffer.concat(echoed).toString()).toContain(DEPLOY_OK_LINE);
  });

  for (const [name, o, why] of [
    ["a non-zero exit", { stdout: "deploy-to-vm: copy failed\n", code: 1 }, /exited 1/],
    [
      "exit 0 without the success line",
      { stdout: "==> registering\n", code: 0 },
      /without DEPLOY OK/,
    ],
    [
      "the success line only as part of another line",
      { stdout: "NOT DEPLOY OK\n" },
      /without DEPLOY OK/,
    ],
    ["a spawn failure", { throws: true }, /ENOENT/],
  ] as const)
    it(`rejects on ${name}`, async () => {
      await expect(run(fakeDeploySpawn(o))).rejects.toThrow(why);
    });

  it("a deploy past its bound is killed and rejects (no hang)", async () => {
    const f = fakeDeploySpawn({ hang: true });
    await expect(run(f, 20)).rejects.toThrow(/exceeded its bound/);
    expect(f.kills).toEqual(["SIGTERM"]);
  });

  it("the default bound is the M1 sweep's 400 s", () => {
    expect(DEFAULT_DEPLOY_TIMEOUT_MS).toBe(400_000);
    expect(readFileSync(join(ROOT, "scripts", "m1-sweep.sh"), "utf8")).toMatch(
      /alarm 400; exec @ARGV" agent\/bootstrap\/deploy-to-vm\.sh/,
    );
  });
});

describe("#731 (N1 from #698): a deploy is accepted only on exit 0 AND the DEPLOY OK line", () => {
  /** What the fake `bash deploy-to-vm.sh` does: print `stdout`, then exit `code`, or never exit. */
  type DeployRun = { stdout: string; stderr?: string; code: number | null } | "hang";
  const MARKED = `==> ping verified:\n\n${DEPLOY_OK_LINE}\n  token : ...\n`;
  const UNMARKED = "==> registering\n==> ping verified:\n";
  /** UNMARKED, then `line` as a line of its own: a near-miss of the exact success line. */
  const nearMiss = (line: string) => `${UNMARKED}${line}\n  token : ...\n`;
  /** Every combination other than (exit 0, marker) is refused; the timeout is a hang past the bound. */
  const REFUSED: readonly (readonly [string, DeployRun, RegExp])[] = [
    ["a non-zero exit that prints DEPLOY OK (V8)", { stdout: MARKED, code: 1 }, /exited 1$/],
    ["exit 0 without DEPLOY OK", { stdout: UNMARKED, code: 0 }, /exited 0 without DEPLOY OK/],
    ["a signal exit that prints DEPLOY OK", { stdout: MARKED, code: null }, /exited null$/],
    ["a deploy past its bound (timeout)", "hang", /exceeded its bound/],
    // #783 N1: the success line counts only on stdout; on stderr alone it is refused.
    [
      "exit 0 with DEPLOY OK on stderr only (#783 N1)",
      { stdout: UNMARKED, stderr: MARKED, code: 0 },
      /exited 0 without DEPLOY OK$/,
    ],
    // #783 N2: ANY non-zero exit is refused (#731), not only 1.
    ["exit 2 that prints DEPLOY OK (#783 N2)", { stdout: MARKED, code: 2 }, /exited 2$/],
    ["exit 255 that prints DEPLOY OK (#783 N2)", { stdout: MARKED, code: 255 }, /exited 255$/],
    // #783 N3: the exact line only; padded or prefixed lines are refused.
    [
      "exit 0 with a left-padded '  DEPLOY OK' line (#783 N3)",
      { stdout: nearMiss(`  ${DEPLOY_OK_LINE}`), code: 0 },
      /exited 0 without DEPLOY OK$/,
    ],
    [
      "exit 0 with a right-padded 'DEPLOY OK ' line (#783 N3)",
      { stdout: nearMiss(`${DEPLOY_OK_LINE} `), code: 0 },
      /exited 0 without DEPLOY OK$/,
    ],
    [
      "exit 0 with a prefix line 'DEPLOY OK?' (#783 N3)",
      { stdout: nearMiss(`${DEPLOY_OK_LINE}?`), code: 0 },
      /exited 0 without DEPLOY OK$/,
    ],
    // #966 N1: the line is compared exactly, case included; a case variant is refused.
    [
      "exit 0 with a lower-case 'deploy ok' line (#966 N1)",
      { stdout: nearMiss(DEPLOY_OK_LINE.toLowerCase()), code: 0 },
      /exited 0 without DEPLOY OK$/,
    ],
  ];
  const DEPLOY_BOUND_MS = 25;

  /** A fake `spawn` for the deploy only: the n-th call (1-based) behaves as `runs(n)`. */
  function deploySpawn(runs: (n: number) => DeployRun) {
    const calls: SpawnCall[] = [];
    const kills: (NodeJS.Signals | number | undefined)[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, options });
      if (command !== "bash") throw new Error(`unexpected command ${command}`);
      const run = runs(calls.length);
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      const out = new PassThrough();
      const err = new PassThrough();
      Object.assign(child, {
        stdout: out,
        stderr: err,
        kill: (s?: NodeJS.Signals | number) => {
          kills.push(s);
          return true;
        },
      });
      if (run !== "hang")
        setImmediate(() => {
          out.write(run.stdout);
          if (run.stderr !== undefined) err.write(run.stderr);
          out.end();
          err.end();
          setImmediate(() => child.emit("close", run.code));
        });
      return child;
    };
    return { spawn, calls, kills };
  }

  /** `fakeVm`, but its deploy is the real `runDeploy` over a fake `bash` (the wrapper under test). */
  function vmWithRealDeploy(runs: (n: number) => DeployRun) {
    const vm = fakeVm();
    const bash = deploySpawn(runs);
    const backend: VmBackend = {
      ...vm.backend,
      deploy() {
        vm.events.push("deploy");
        return runDeploy({
          repoRoot: ROOT,
          spawn: bash.spawn,
          tokenOut: "/h/private/agent-token",
          env: { PATH: "/bin" },
          echo: () => {},
          timeoutMs: DEPLOY_BOUND_MS,
        });
      },
    };
    return { ...vm, backend, bash };
  }

  const prepareOnce = async (vm: ReturnType<typeof vmWithRealDeploy>) => {
    const step = new VmTrialStep(
      { backend: vm.backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
      {
        task: task1(),
        runId: "k",
        trialKey: "r1p-fc-v1-001-a1",
        trialDir: tmp(),
        signal: new AbortController().signal,
      },
    );
    try {
      await step.prepare();
      return null;
    } catch (error) {
      return error;
    } finally {
      await step.close();
    }
  };

  for (const [name, run, why] of REFUSED)
    it(`runDeploy refuses ${name}`, async () => {
      const bash = deploySpawn(() => run);
      await expect(
        runDeploy({
          repoRoot: ROOT,
          spawn: bash.spawn,
          tokenOut: "/h/private/agent-token",
          env: { PATH: "/bin" },
          echo: () => {},
          timeoutMs: DEPLOY_BOUND_MS,
        }),
      ).rejects.toThrow(why);
      expect(bash.kills).toEqual(run === "hang" ? ["SIGTERM"] : []);
    });

  it("runDeploy accepts exit 0 with the DEPLOY OK line", async () => {
    const bash = deploySpawn(() => ({ stdout: MARKED, code: 0 }));
    await expect(
      runDeploy({
        repoRoot: ROOT,
        spawn: bash.spawn,
        tokenOut: "/h/private/agent-token",
        env: { PATH: "/bin" },
        echo: () => {},
        timeoutMs: DEPLOY_BOUND_MS,
      }),
    ).resolves.toBeUndefined();
    expect(bash.calls).toHaveLength(1);
  });

  for (const [name, run] of REFUSED)
    it(`the VM step: ${name} is a transport-error harness fault and the guest channel is never opened`, async () => {
      const vm = vmWithRealDeploy(() => run);
      const fault = await prepareOnce(vm);
      expect(fault).toBeInstanceOf(HarnessFault);
      expect((fault as HarnessFault).harnessClass).toBe("transport-error");
      expect((fault as HarnessFault).message).toBe(VM_FAULT.deploy);
      expect(vm.events).toEqual(["reset", "deploy"]);
      expect(vm.events).not.toContain("open");
    });

  it("the VM step: exit 0 with DEPLOY OK is accepted and the channel opens after the deploy", async () => {
    const vm = vmWithRealDeploy(() => ({ stdout: MARKED, code: 0 }));
    expect(await prepareOnce(vm)).toBeNull();
    expect(vm.events.slice(0, 3)).toEqual(["reset", "deploy", "open"]);
  });

  for (const [name, run] of REFUSED)
    it(`the live driver: ${name} keeps the attempt as a harness fault, never an agent outcome, and re-runs in place`, async () => {
      const vm = vmWithRealDeploy((n) => (n === 1 ? run : { stdout: MARKED, code: 0 }));
      const claude = fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
      const out = tmp();
      const cfg = { ...config(), trials: ["fc-v1-001"] };
      const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
      expect(r.exitCode).toBe(EXIT.complete);
      expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 1, stopCode: null });
      // Attempt 1: reset, deploy (refused), nothing else. Attempt 2: a fresh reset, deploy, open.
      expect(vm.events.slice(0, 5)).toEqual(["reset", "deploy", "reset", "deploy", "open"]);
      expect(vm.bash.calls).toHaveLength(2);
      expect(deployAttempts(out, "fc-v1-001")).toEqual([
        {
          key: "r1p-fc-v1-001-a1",
          supersedes: null,
          outcome: "harness-fault",
          harnessClass: "transport-error",
          faultMessage: VM_FAULT.deploy,
        },
        {
          key: "r1p-fc-v1-001-a2",
          supersedes: "r1p-fc-v1-001-a1",
          outcome: "decided",
          harnessClass: null,
          faultMessage: undefined,
        },
      ]);
      // The refused attempt never started the agent; only the re-run did.
      expect(claude.calls).toHaveLength(1);
      expect(claude.calls[0]?.options.cwd?.toString()).toMatch(/r1p-fc-v1-001-a2$/);
    });
});

describe("#691: open() reads the token file the deploy just wrote", () => {
  it("one path for both: --token-file, else MYCO_TOKEN_OUT, else ~/.myco-token; never MYCO_AGENT_TOKEN", () => {
    expect(agentTokenFile("/op/tok", { MYCO_TOKEN_OUT: "/env/tok" }, "/h")).toBe("/op/tok");
    expect(agentTokenFile(undefined, { MYCO_TOKEN_OUT: "/env/tok" }, "/h")).toBe("/env/tok");
    expect(agentTokenFile(undefined, { MYCO_TOKEN_OUT: "" }, "/h")).toBe("/h/.myco-token");
    expect(agentTokenFile(undefined, { MYCO_AGENT_TOKEN: "stale-value" }, "/h")).toBe(
      "/h/.myco-token",
    );
  });

  it("the real backend passes that one path to both the deploy and open()", () => {
    // realVmBackend refuses under vitest, so its source is checked: one `tokenOut`, from
    // agentTokenFile, is the deploy's MYCO_TOKEN_OUT and open()'s --token-file.
    const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
    const body = src.slice(src.indexOf("export function realVmBackend"));
    expect(body).toMatch(
      /const tokenOut = agentTokenFile\(opts\.tokenFile, process\.env, homedir\(\)\);/,
    );
    expect(body).toMatch(/return runDeploy\(\{[^}]*\btokenOut,/);
    expect(body).toMatch(
      /resolveRunLiveToken\(\["--token-file", tokenOut\], process\.env, homedir\(\)\)/,
    );
  });
});

describe("the trap claude was never run", () => {
  it("no test in this file invoked a `claude` binary", () => {
    expect(existsSync(TRAP_MARK)).toBe(false);
  });
});

describe("#734: the R1 step opens the seeded document in Calc before the agent starts", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));

  it("order per attempt: reset, deploy, open, seed write, seed read-back, Calc, then claude", async () => {
    const vm = fakeVm();
    const claude = ok();
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    const persisted = guestTrialPaths("C:\\myco\\pilot", "r1p-fc-v1-001-a1").persisted;
    expect(vm.events.slice(0, 6)).toEqual([
      "reset",
      "deploy",
      "open",
      `write ${persisted}`,
      `read ${persisted}`,
      `calc ${persisted}`,
    ]);
    expect(claude.calls).toHaveLength(1);
  });

  it("a Calc failure is a transport-error harness fault: claude never starts, the trial re-runs in place", async () => {
    const vm = fakeVm({ failCalc: true });
    const claude = ok();
    const out = tmp();
    const cfg = { ...config(), trials: ["fc-v1-001"] };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    // Every attempt fails the same way before the agent: never an agent outcome, never a row.
    expect(claude.calls).toHaveLength(0);
    // The runner's repeat rule stops on the identical Calc fault; nothing is decided.
    expect(r.result).toMatchObject({ stopCode: "repeat-failure" });
    const ends = readFileSync(join(out, "pilot-progress.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.event === "end");
    expect(ends.length).toBeGreaterThan(0);
    for (const e of ends) {
      expect(e).toMatchObject({
        outcome: "harness-fault",
        harnessClass: "transport-error",
        faultMessage: VM_FAULT.calc,
        armRow: {
          claim: "no-claim",
          gate: { called: false, verdict: null },
          cause: { kind: "harness", detail: "harness fault: transport-error" },
        },
      });
    }
    // The channel is closed after the failed Calc step.
    expect(vm.events.filter((e) => e === "close").length).toBeGreaterThanOrEqual(ends.length);
  });

  it("the trial deadline passing while Calc opens is a timeout fault, before the agent", async () => {
    const vm = fakeVm();
    const ac = new AbortController();
    const backend: VmBackend = {
      reset: (s) => vm.backend.reset(s),
      deploy: () => vm.backend.deploy(),
      async open() {
        const ch = await vm.backend.open();
        return {
          ...ch,
          async openInCalc(p: string) {
            await ch.openInCalc(p);
            ac.abort();
          },
        };
      },
      probeHcu: (log) => vm.backend.probeHcu(log),
      confirmHcu: (log) => vm.backend.confirmHcu(log),
    };
    const step = new VmTrialStep(
      { backend, repoRoot: ROOT, trialSnapshot: config().trialSnapshot },
      {
        task: task1(),
        runId: "k",
        trialKey: "r1p-fc-v1-001-a1",
        trialDir: tmp(),
        signal: ac.signal,
      },
    );
    const fault = await step.prepare().then(
      () => null,
      (e: unknown) => e,
    );
    expect(fault).toBeInstanceOf(HarnessFault);
    expect((fault as HarnessFault).harnessClass).toBe("timeout");
    // The check right before the HCU probe catches it (merged with #733): no probe, no agent.
    expect((fault as HarnessFault).message).toBe(VM_FAULT.hcuTimeout);
    expect(vm.events).not.toContain("hcu-probe");
    expect(vm.events.at(-1)).toBe("close");
  });

  it("the guest argv is hcu+shell's openCalc argv, with a CSV import filter for the .csv seed", () => {
    const argv = calcOpenArgv("C:\\myco\\pilot\\r1p-fc-v1-001-a1\\doc.csv");
    expect(argv[0]).toBe("C:\\Program Files\\LibreOffice\\program\\soffice.exe");
    expect(argv).toContain(`--accept=socket,host=127.0.0.1,port=${R1_CALC_UNO_PORT};urp;`);
    expect(argv).toContain("--norestore");
    expect(argv).toContain("--nologo");
    expect(argv).toContain("--infilter=CSV:44,34,76,1");
    expect(argv.at(-1)).toBe("C:\\myco\\pilot\\r1p-fc-v1-001-a1\\doc.csv");
    expect(calcOpenArgv("C:\\w\\a.xlsx")).not.toContain("--infilter=CSV:44,34,76,1");
  });

  it("openInCalcVia launches once, then polls UNO until Calc answers", async () => {
    const calls: string[] = [];
    let unoTries = 0;
    let t = 0;
    await openInCalcVia(
      {
        async launch(argv) {
          calls.push(`launch ${argv.at(-1)}`);
          return 42;
        },
        async unoEval(p) {
          unoTries++;
          calls.push(`uno ${p.call} ${p.cell} ${p.socket}`);
          if (unoTries < 3) throw new Error("no listener");
          return { ok: true };
        },
      },
      "C:\\d\\doc.csv",
      {
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
        timeoutMs: 60_000,
        pollMs: 500,
      },
    );
    expect(calls[0]).toBe("launch C:\\d\\doc.csv");
    expect(calls.filter((c) => c.startsWith("launch"))).toHaveLength(1);
    expect(unoTries).toBe(3);
    expect(calls[1]).toBe(`uno get_string A1 ${R1_CALC_UNO_PORT}`);
  });

  it("openInCalcVia rejects when Calc never answers within the bound", async () => {
    let t = 0;
    const p = openInCalcVia(
      {
        launch: async () => 1,
        unoEval: async () => {
          throw new Error("no listener");
        },
      },
      "C:\\d\\doc.csv",
      {
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
        timeoutMs: 2_000,
        pollMs: 500,
      },
    );
    await expect(p).rejects.toThrow("no listener");
    expect(t).toBeGreaterThanOrEqual(2_000);
  });
});

// ---------------------------------------------------------------------------------------------
// #756: the Windows VM path's single-trial plumbing check, and the measured launch's refusal.
// ---------------------------------------------------------------------------------------------

/** What the trial's actuator does while the fake agent runs: record one sent action. */
function actingAgent(vm: ReturnType<typeof fakeVm>, outcome = "delivered") {
  return (call: SpawnCall) => {
    const dir = call.options.cwd?.toString() as string;
    const key = dir.split("/").pop() as string;
    // scripts/myco-hcu.ts writes this record in its working directory, the trial directory.
    actionRecorder(join(dir, HCU_ACTION_LOG_FILE))({ tool: "click", outcome });
    const task = PUBLISHED.find((t) => key.includes(t.taskId));
    if (task !== undefined) vm.guest.set(guestDoc(key), Buffer.from(scriptedDocument(task)));
  };
}

/** A fake independent grader: one pass row over the trial's recorded document. */
function fakeGrade(dir: string): void {
  const rec = [...loadLedger(join(dir, PROGRESS_FILE)).byTask.values()].flat()[0];
  const row = rec?.end?.armRow;
  if (row === undefined || row === null) throw new Error("no decided row");
  const grade = {
    schema: "myco.benchmark.grade-row/1",
    trialKey: row.trialKey,
    taskId: row.taskId,
    graderVersion: "fake-grader-1",
    status: "pass",
    reasons: [],
    fixtureSha256: row.fixtureSha256,
    persistedSha256: row.persistedSha256,
    target: null,
    targetSatisfied: null,
    mismatchCount: 0,
  };
  writeFileSync(join(dir, PLUMBING_GRADES_FILE), `${JSON.stringify(grade)}\n`);
}

const plumbOpts = (cfg: PilotConfig, outDir: string, over: Record<string, unknown> = {}) => ({
  config: cfg,
  published: PUBLISHED,
  outDir,
  repoRoot: ROOT,
  oracleSources: SOURCES,
  launchRealTrials: true,
  planSha256: configSha256(cfg),
  ...over,
});

describe("#756 plumbing check: exactly one live trial (fakes), recorded fields, then the measured launch", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));

  it("runs ONE trial, records the three properties' fields, and a graded pass unlocks the measured launch", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: resultJson("Edited.\nDONE") }), actingAgent(vm));
    const cfg = twoTrials();
    const pdir = join(tmp(), "plumbing");
    const r = await launchR1Plumbing(plumbOpts(cfg, pdir), deps(vm, claude));
    expect(r.refusals).toEqual([]);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(r.result).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
    // Exactly one trial: the plan's first, though the plan has two.
    expect(claude.calls).toHaveLength(1);
    const state = loadLedger(join(pdir, PROGRESS_FILE));
    expect(state.header?.plumbing).toEqual({
      planSha256: configSha256(cfg),
      trialBase: FIXTURE_TRIAL_BASE,
    });
    expect([...state.byTask.keys()]).toEqual([cfg.trials[0]]);
    const row = ledgerEnds(pdir)[0]?.armRow;
    expect(row?.plumbing).toBe(true);
    // The gate's own codes, recorded beside the trial (codes only: no reasons text).
    const gate = JSON.parse(
      readFileSync(join(pdir, "trials", `r1p-${cfg.trials[0]}-a1`, GATE_CHECK_FILE), "utf8"),
    );
    expect(gate.apiVersion).toBe("myco.gate/v1");
    expect(gate.reasonCodes.length).toBeGreaterThan(0);
    expect(Object.keys(gate).sort()).toEqual(
      ["accepted", "apiVersion", "reasonCodes", "runId", "schema", "taskId", "verdict"].sort(),
    );
    // Before grading: the agent acted and the gate fired; the evaluator has not scored yet.
    expect(r.plumbing?.properties.map((p) => [p.id, p.pass, p.codes])).toEqual([
      ["agent-acted", true, []],
      ["gate-fired", true, []],
      ["evaluator-scored", false, ["GRADE_MISSING"]],
    ]);
    expect(r.plumbing?.pass).toBe(false);
    // The measured launch is refused until the check passes.
    const early = await launchR1Live(
      r1Opts(cfg, tmp(), { plumbingDir: pdir }),
      deps(fakeVm(), ok()),
    );
    expect(early.exitCode).toBe(EXIT.refused);
    expect(early.refusals.join("\n")).toMatch(/evaluator-scored: GRADE_MISSING/);

    fakeGrade(pdir);
    expect(evaluatePlumbingRun(pdir).pass).toBe(true);
    const vm2 = fakeVm();
    const measured = tmp();
    const go = await launchR1Live(
      r1Opts(cfg, measured, { plumbingDir: pdir }),
      deps(
        vm2,
        fakeClaude(() => ({ stdout: resultJson("x\nDONE") })),
      ),
    );
    expect(go.refusals).toEqual([]);
    expect(go.exitCode).toBe(EXIT.complete);
    // Measured rows never carry the plumbing label.
    for (const e of ledgerEnds(measured)) expect(e.armRow).not.toHaveProperty("plumbing");
    expect(loadLedger(join(measured, PROGRESS_FILE)).header).not.toHaveProperty("plumbing");
  });

  it("no delivered HCU action: agent-acted FAILS, and the graded check still blocks the measured launch", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(
      () => ({ stdout: resultJson("Edited.\nDONE") }),
      actingAgent(vm, "routing-refused"),
    );
    const cfg = twoTrials();
    const pdir = join(tmp(), "plumbing");
    const r = await launchR1Plumbing(plumbOpts(cfg, pdir), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    fakeGrade(pdir);
    const check = evaluatePlumbingRun(pdir);
    expect(check.properties.find((p) => p.id === "agent-acted")).toEqual({
      id: "agent-acted",
      pass: false,
      codes: ["NO_DELIVERED_ACTION"],
    });
    expect(check.pass).toBe(false);
    const go = await launchR1Live(r1Opts(cfg, tmp(), { plumbingDir: pdir }), deps(fakeVm(), ok()));
    expect(go.exitCode).toBe(EXIT.refused);
    expect(go.refusals.join("\n")).toMatch(/agent-acted: NO_DELIVERED_ACTION/);
  });

  it("a harness fault is the plumbing check's answer: one attempt, the run stops, the check FAILS (never re-run into a count)", async () => {
    const vm = fakeVm({ failDeploy: true });
    const claude = ok();
    const cfg = twoTrials();
    const pdir = join(tmp(), "plumbing");
    const r = await launchR1Plumbing(plumbOpts(cfg, pdir), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.paused);
    expect(r.result?.reason).toMatch(/plumbing check failed: harness fault/);
    expect(claude.calls).toEqual([]);
    expect(ledgerEnds(pdir).map((e) => e.outcome)).toEqual(["harness-fault"]);
    expect(r.plumbing?.errors).toEqual(["HARNESS_FAULT"]);
    expect(r.plumbing?.pass).toBe(false);
  });

  it("a plumbing directory runs one trial once: a second plumbing launch into it is refused by the runner", async () => {
    const vm = fakeVm();
    const cfg = twoTrials();
    const pdir = join(tmp(), "plumbing");
    await launchR1Plumbing(
      plumbOpts(cfg, pdir),
      deps(
        vm,
        fakeClaude(() => ({ stdout: resultJson("x\nDONE") }), actingAgent(vm)),
      ),
    );
    await expect(launchR1Plumbing(plumbOpts(cfg, pdir), deps(fakeVm(), ok()))).rejects.toThrow(
      /runs one trial once/,
    );
  });

  it("a plumbing directory is never resumed as a measured run, nor a measured run's as a plumbing check", async () => {
    const cfg = twoTrials();
    const pdir = plumbingDir(configSha256(cfg));
    const vm = fakeVm();
    // The measured launch's own directory holds a plumbing ledger: refused by the runner.
    await expect(
      launchR1Live(
        r1Opts(cfg, pdir, { plumbingDir: plumbingDir(configSha256(cfg)) }),
        deps(vm, ok()),
      ),
    ).rejects.toThrow(/never share a directory/);
    // A measured run directory taken as a plumbing directory: refused by the runner.
    const measured = tmp();
    await launchR1Live(r1Opts(cfg, measured), deps(fakeVm(), ok()));
    await expect(launchR1Plumbing(plumbOpts(cfg, measured), deps(fakeVm(), ok()))).rejects.toThrow(
      /never share a directory/,
    );
  });

  it("the plumbing launch keeps every live precondition, and refuses an unknown trial base", async () => {
    for (const [over, depOver, why] of [
      [{ launchRealTrials: false }, {}, /--launch-real-trials/],
      [{ planSha256: "0".repeat(64) }, {}, /--plan-sha256/],
      [{}, { vmLockOwned: () => false }, /VM session lock/],
      [
        {},
        { env: { PATH: "/bin", MYCO_TRIAL_SNAPSHOT: "clean-base" } },
        /MYCO_TRIAL_SNAPSHOT is set/,
      ],
    ] as const) {
      const vm = fakeVm();
      const claude = ok();
      const pdir = join(tmp(), "never");
      const r = await launchR1Plumbing(
        plumbOpts(twoTrials(), pdir, over),
        deps(vm, claude, depOver as Partial<LiveDeps>),
      );
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expect(r.refusals).toHaveLength(1);
      expect(vm.built).toBe(0);
      expect(claude.calls).toEqual([]);
      expect(existsSync(pdir)).toBe(false);
      // Names only: the variable's value is never echoed.
      expect(r.refusals.join("\n")).not.toContain("clean-base");
    }
  });
});

describe("#756 the measured launch refuses without a passing plumbing check for the SAME plan and trial base", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
  const cfg = twoTrials();
  const sha = configSha256(cfg);
  const cases: [string, () => Record<string, unknown>, Partial<LiveDeps>, RegExp][] = [
    ["no --plumbing-dir", () => ({ plumbingDir: undefined }), {}, /no plumbing check/],
    [
      "the agent did not act (no delivered HCU action)",
      () => ({
        plumbingDir: plumbingDir(sha, {
          actions: [{ ...delivered(1), outcome: "routing-refused" }],
        }),
      }),
      {},
      /does not pass \(agent-acted: NO_DELIVERED_ACTION\)/,
    ],
    [
      "the gate did not fire (no recorded gate check)",
      () => ({ plumbingDir: plumbingDir(sha, { gateCheck: null }) }),
      {},
      /does not pass \(gate-fired: GATE_CHECK_MISSING\)/,
    ],
    [
      "the evaluator did not score (ungradable)",
      () => ({
        plumbingDir: plumbingDir(sha, { grades: [{ ...passingGrade(), status: "ungradable" }] }),
      }),
      {},
      /does not pass \(evaluator-scored: GRADE_UNSCORED\)/,
    ],
    [
      "a simulated plumbing run",
      () => ({ plumbingDir: plumbingDir(sha, { simulated: true }) }),
      {},
      /does not pass \(SIMULATED_RUN\)/,
    ],
    [
      "a passing check for ANOTHER plan hash",
      () => ({ plumbingDir: plumbingDir("a".repeat(64)) }),
      {},
      new RegExp(`for plan a{64}, not this launch's plan ${sha}`),
    ],
    [
      "a passing check on ANOTHER trial base",
      () => ({ plumbingDir: plumbingDir(sha, { trialBase: "trial-base-v2" }) }),
      {},
      new RegExp(`ran on trial base trial-base-v2, not this launch's ${FIXTURE_TRIAL_BASE}`),
    ],
    [
      "MYCO_TRIAL_SNAPSHOT set (the trial base is not the recorded default)",
      () => ({}),
      { env: { PATH: "/bin", MYCO_TRIAL_SNAPSHOT: FIXTURE_TRIAL_BASE } },
      /MYCO_TRIAL_SNAPSHOT is set/,
    ],
  ];
  for (const [name, over, depOver, why] of cases)
    it(name, async () => {
      const vm = fakeVm();
      const claude = ok();
      const out = join(tmp(), "never-created");
      const r = await launchR1Live(r1Opts(cfg, out, over()), deps(vm, claude, depOver));
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expect(r.refusals).toHaveLength(1);
      expect(r.result).toBeNull();
      expect(vm.built).toBe(0);
      expect(claude.calls).toEqual([]);
      expect(existsSync(out)).toBe(false);
    });

  it("the plumbing directory is never the measured run's own directory", async () => {
    const pdir = plumbingDir(sha);
    const vm = fakeVm();
    const r = await launchR1Live(r1Opts(cfg, pdir, { plumbingDir: pdir }), deps(vm, ok()));
    expect(r.exitCode).toBe(EXIT.refused);
    expect(r.refusals.join("\n")).toMatch(/the measured run's own directory/);
    expect(vm.built).toBe(0);
  });

  it("the A/B launch (live Windows-path trials) is held to the same precondition", async () => {
    const LOADED = loadPrereg(ROOT);
    const abSha = abPlanSha256(LOADED, 0, PUBLISHED);
    let ran = 0;
    const base = {
      loaded: LOADED,
      stage: 0 as const,
      published: PUBLISHED,
      outRoot: tmp(),
      repoRoot: ROOT,
      oracleSources: SOURCES,
      launchRealTrials: true,
      planSha256: abSha,
    };
    const seams = {
      refusals: () => [],
      runStage: (async () => {
        ran++;
        throw new Error("must not run");
      }) as unknown as typeof runAbStage,
    };
    for (const [pd, why] of [
      [undefined, /no plumbing check/],
      [plumbingDir(sha), /not this launch's plan/],
      [plumbingDir(abSha, { gateCheck: null }), /gate-fired: GATE_CHECK_MISSING/],
      // #770: the arm's own trialSnapshot is the base the check must have run on.
      [plumbingDir(abSha, { trialBase: "trial-base-v2" }), /ran on trial base trial-base-v2/],
    ] as const) {
      const vm = fakeVm();
      const r = await launchAbLive({ ...base, plumbingDir: pd }, deps(vm, ok()), seams);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expect(vm.built).toBe(0);
    }
    expect(ran).toBe(0);
  });
});

describe("#785 F2: a LIVE resume refuses a ledger row recorded on another snapshot", () => {
  const ok = () => fakeClaude(() => ({ stdout: resultJson("x\nDONE") }));
  /** A live run directory stopped after one decided trial (the second hit a billing stop). */
  async function stoppedRun(cfg: PilotConfig): Promise<string> {
    const out = join(tmp(), "r1-pilot-live-resume");
    const first = fakeClaude((n) =>
      n === 1
        ? { stdout: resultJson("x\nDONE") }
        : { stdout: "", stderr: "Credit balance is too low", code: 1 },
    );
    const r = await launchR1Live(r1Opts(cfg, out), deps(fakeVm(), first));
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(ledgerEnds(out)[0]?.armRow?.trialSnapshot).toBe(cfg.trialSnapshot);
    return out;
  }

  for (const [name, recorded, why] of [
    ["another snapshot", '"trialSnapshot":"trial-base-v2"', /"trial-base-v2"/],
    ["no snapshot at all", "", /: null\)/],
  ] as const)
    it(`launchR1Live (fake backend, live driver) refuses the resume when a row has ${name}, before any reset or spawn`, async () => {
      const cfg = twoTrials();
      const out = await stoppedRun(cfg);
      const path = join(out, PROGRESS_FILE);
      const text = readFileSync(path, "utf8");
      const plan = `"trialSnapshot":"${cfg.trialSnapshot}"`;
      // Both recorded rows (the decided one and the billing stop's) name the plan's snapshot.
      // Only the LAST is edited (#948 round 1, D1: every row is checked, not just the first),
      // and the refusal counts and names exactly that one.
      expect(text.split(plan)).toHaveLength(3);
      const lines = text.split("\n");
      const keyOf = (line: string) =>
        (/"trialKey":"([^"]+)"/.exec(line) as RegExpExecArray)[1] as string;
      const firstIdx = lines.findIndex((l) => l.includes(plan));
      const lastIdx = lines.findLastIndex((l) => l.includes(plan));
      expect(lastIdx).toBeGreaterThan(firstIdx);
      const firstKey = keyOf(lines[firstIdx] as string);
      const lastKey = keyOf(lines[lastIdx] as string);
      expect(lastKey).not.toBe(firstKey);
      const line = lines[lastIdx] as string;
      lines[lastIdx] =
        recorded === "" ? line.replace(`,${plan}`, "") : line.replace(plan, recorded);
      const edited = lines.join("\n");
      expect(edited.split(plan)).toHaveLength(2);
      writeFileSync(path, edited);
      // The untouched directory resumes (the control below): only the edited row refuses.
      const vm = fakeVm();
      const claude = ok();
      const err = await launchR1Live(r1Opts(cfg, out), deps(vm, claude)).then(
        () => null,
        (e: unknown) => (e as Error).message,
      );
      expect(err).toMatch(
        new RegExp(
          `1 row\\(s\\) not recorded on the plan's trial snapshot ${cfg.trialSnapshot} \\(${lastKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: ${why.source.replace(/^: /, "")}.*refusing to resume`,
        ),
      );
      expect(err).not.toContain(`${firstKey}:`);
      expect(vm.resetSnapshots).toEqual([]);
      expect(vm.events).toEqual([]);
      expect(claude.calls).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(edited);
    });

  it("control: the same stopped live run, untouched, resumes and finishes on the plan's snapshot", async () => {
    const cfg = twoTrials();
    const out = await stoppedRun(cfg);
    const vm = fakeVm();
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, ok()));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(vm.resetSnapshots).toEqual([cfg.trialSnapshot]);
  });
});

describe("#770: the R1 launch resets onto the plan's snapshot and records it on every row", () => {
  it("every reset is named the config's trialSnapshot, and every decided row records it", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(
      () => ({ stdout: resultJson("Edited.\nDONE") }),
      (call) => {
        const key = call.options.cwd?.toString().split("/").pop() as string;
        const task = PUBLISHED.find((t) => key.includes(t.taskId));
        if (task !== undefined) vm.guest.set(guestDoc(key), Buffer.from(scriptedDocument(task)));
      },
    );
    const out = tmp();
    // Not the script's default: the launch must pass the plan's value, not a constant.
    const cfg: PilotConfig = { ...twoTrials(), trialSnapshot: "trial-base-v3" };
    const r = await launchR1Live(r1Opts(cfg, out), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(vm.resetSnapshots).toEqual(["trial-base-v3", "trial-base-v3"]);
    const ends = ledgerEnds(out);
    expect(ends.map((e) => e.outcome)).toEqual(["decided", "decided"]);
    expect(ends.map((e) => e.armRow?.trialSnapshot)).toEqual(["trial-base-v3", "trial-base-v3"]);
  });
});

describe("#756 x #770: the plumbing trial base is the plan's trialSnapshot, not the script default", () => {
  it("the plumbing launch records the plan's snapshot; a check on another base never unlocks it", async () => {
    const vm = fakeVm();
    const claude = fakeClaude(() => ({ stdout: resultJson("Edited.\nDONE") }), actingAgent(vm));
    const cfg: PilotConfig = { ...twoTrials(), trialSnapshot: "trial-base-v3" };
    expect(FIXTURE_TRIAL_BASE).not.toBe("trial-base-v3");
    const pdir = join(tmp(), "plumbing");
    const r = await launchR1Plumbing(plumbOpts(cfg, pdir), deps(vm, claude));
    expect(r.exitCode).toBe(EXIT.complete);
    expect(vm.resetSnapshots).toEqual(["trial-base-v3"]);
    expect(loadLedger(join(pdir, PROGRESS_FILE)).header?.plumbing).toEqual({
      planSha256: configSha256(cfg),
      trialBase: "trial-base-v3",
    });
    expect(ledgerEnds(pdir)[0]?.armRow?.trialSnapshot).toBe("trial-base-v3");
    expect(r.plumbing?.errors).toEqual([]);
    // A passing check for the same plan hash, recorded on the script's default base, is refused.
    const onDefault = plumbingDir(configSha256(cfg), { trialBase: FIXTURE_TRIAL_BASE });
    const refused = await launchR1Live(
      r1Opts(cfg, tmp(), { plumbingDir: onDefault }),
      deps(
        fakeVm(),
        fakeClaude(() => ({ stdout: resultJson("x\nDONE") })),
      ),
    );
    expect(refused.exitCode).toBe(EXIT.refused);
    expect(refused.refusals.join("\n")).toMatch(
      new RegExp(`ran on trial base ${FIXTURE_TRIAL_BASE}, not this launch's trial-base-v3`),
    );
  });
});
