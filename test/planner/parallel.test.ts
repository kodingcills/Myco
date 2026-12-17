/**
 * #1370: `myco plan run --parallel <n>` runs independent ready steps at once (scripted agent
 * first). Every run here uses the real gate (`createGate` + `fileEvidenceReader` over a temp
 * evidence root) and fakes only: no model call, no network, no VM.
 *
 * Concurrency is proved deterministically with barriers and latches, never by timing.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { fileEvidenceReader } from "../../src/gate/gate.ts";
import {
  PLAN_PREFLIGHT_EXIT,
  PLAN_PROPOSE_EXIT,
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  TRACE_SCHEMA,
} from "../../src/planner/cli.ts";
import { MAX_PLAN_STEPS, PLAN_SCHEMA, type Plan, parsePlan } from "../../src/planner/plan.ts";
import {
  approvePlan,
  DONE_CHECK_UNSEALED,
  type DoneCheckApprover,
  GATE_RESULT_WRONG_RUN,
  GATE_RESULT_WRONG_STEP,
  MAX_PARALLEL,
  PlanHarnessFault,
  planGate,
  type RoundTrace,
  runApprovedPlan,
  runPlan,
  type StepAgent,
  type StepGate,
} from "../../src/planner/run.ts";
import { crossAppSpecFor } from "../../src/tasks/cross-app.ts";
import { socketTempDir, tempDir } from "../helpers/tmp.ts";
import { treeSnapshot } from "../watch/helpers.ts";
import {
  FILE as OFFICE_FILE,
  INSTRUCTION as OFFICE_INSTRUCTION,
  PLAN as OFFICE_PLAN,
  RUN_ID as OFFICE_RUN_ID,
  put,
  putFixtures,
  SCRIPTED_SCENARIOS,
  seedEvidence,
} from "./office-plan.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const EXAMPLES = join(REPO, "examples", "planner");
const EXAMPLE_PLAN = join(EXAMPLES, "plan.json");
const EXAMPLE_AGENT = join(EXAMPLES, "agent.json");
const EXAMPLE_SLIPS = join(EXAMPLES, "agent-eggs-slips.json");
const EXAMPLE_APPROVALS = join(EXAMPLES, "approvals.json");
const EXAMPLE_RECORDED = join(EXAMPLES, "recorded-goal.json");
const FIX = join(import.meta.dirname, "fixtures", "plan-run");
const RUN_ID = "run-1";

const SEAL_STORE = tempDir("myco-plan-par-seals-");
const previousStore = process.env.MYCO_PLANNER_SEAL_STORE;
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;
afterAll(() => {
  if (previousStore === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
  else process.env.MYCO_PLANNER_SEAL_STORE = previousStore;
});

const sha256 = (bytes: Buffer | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const approveAll: DoneCheckApprover = { review: () => ({ approved: true }) };

/**
 * Deterministic N-party barrier. Resolves synchronously (via microtask) as soon as `parties`
 * callers have arrived, with zero timer dependency on the passing path. A generous deadlock
 * guard (10 s, unref'd, with the test timeout as backstop) rejects only if fewer than `parties`
 * arrive (e.g. sequential execution on main or a broken mutant), never tripping on a slow CI
 * gate read.
 */
function createBarrier(parties: number, label = "barrier", deadlockMs = 10_000) {
  let arrived = 0;
  let passed = false;
  const waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  return {
    get arrived() {
      return arrived;
    },
    get passed() {
      return passed;
    },
    arrive(): Promise<void> {
      arrived += 1;
      if (arrived >= parties) {
        passed = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        for (const w of waiters.splice(0)) w.resolve();
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        waiters.push({ resolve, reject });
        if (timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            const err = new Error(`${label} deadlocked (${arrived}/${parties} arrived)`);
            for (const w of waiters.splice(0)) w.reject(err);
          }, deadlockMs);
          timer.unref?.();
        }
      });
    },
  };
}

/** A single-use deferred latch with the same generous deadlock guard for non-passing code. */
function createLatch(label = "latch", deadlockMs = 10_000) {
  let released = false;
  const waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  return {
    get released() {
      return released;
    },
    release(): void {
      if (released) return;
      released = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const w of waiters.splice(0)) w.resolve();
    },
    wait(): Promise<void> {
      if (released) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        waiters.push({ resolve, reject });
        if (timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            const err = new Error(`${label} deadlocked (never released)`);
            for (const w of waiters.splice(0)) w.reject(err);
          }, deadlockMs);
          timer.unref?.();
        }
      });
    },
  };
}

function makePlan(steps: Array<{ id: string; dependsOn: string[] }>): Plan {
  const parsed = parsePlan(
    JSON.stringify({
      schema: PLAN_SCHEMA,
      steps: steps.map(({ id, dependsOn }) => ({
        id,
        instruction: `add item-${id} to the list`,
        dependsOn,
        doneCheck: {
          family: "todo-items",
          stateFile: `${id}.json`,
          spec: { items: [`item-${id}`] },
        },
      })),
    }),
  );
  if (!parsed.ok) throw new Error(`plan invalid: ${parsed.code}`);
  return parsed.plan;
}

function seedTodoRoot(stepIds: readonly string[], runId = RUN_ID): string {
  const root = tempDir("myco-plan-par-ev-");
  mkdirSync(join(root, runId), { recursive: true });
  for (const id of stepIds)
    writeFileSync(join(root, runId, `${id}.json`), JSON.stringify({ items: [] }));
  return root;
}

function writeTodoDone(root: string, stepId: string, items: readonly string[], runId = RUN_ID) {
  writeFileSync(join(root, runId, `${stepId}.json`), JSON.stringify({ items }));
}

async function runCli(argv: readonly string[], hooks: PlanRunHooks = {}, live?: PlanRunLive) {
  let out = "";
  let err = "";
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    live,
  );
  return { code, out, err };
}

function examplePlan(): Plan {
  const parsed = parsePlan(readFileSync(EXAMPLE_PLAN, "utf8"));
  if (!parsed.ok) throw new Error(`example plan invalid: ${parsed.code}`);
  return parsed.plan;
}

function cliArgs(over: Record<string, string | null> = {}): string[] {
  const root = tempDir("myco-plan-par-cli-ev-");
  const trace = join(tempDir("myco-plan-par-cli-out-"), "trace.json");
  const base: Record<string, string | null> = {
    "--plan": EXAMPLE_PLAN,
    "--evidence-root": root,
    "--run": "example",
    "--agent": `scripted:${EXAMPLE_AGENT}`,
    "--approve-all": "",
    "--trace": trace,
    ...over,
  };
  const out = ["run"];
  for (const [flag, value] of Object.entries(base)) {
    if (value === null) continue;
    out.push(flag);
    if (value !== "") out.push(value);
  }
  return out;
}

const flagValue = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1] as string;

// ---------------------------------------------------------------------------
// 1. Acceptance: examples/planner/plan.json with --parallel 2
// ---------------------------------------------------------------------------

describe("acceptance (#1370): --parallel 2 runs bread and eggs concurrently after milk", () => {
  it("bin/myco plan run --plan examples/planner/plan.json --parallel 2 exits 0 (ALL_VERIFIED) with milk in round 1 and bread + eggs in round 2", () => {
    const evidenceRoot = tempDir("myco-par-acc-ev-");
    const traceDir = tempDir("myco-par-acc-tr-");
    const traceFile = join(traceDir, "trace.json");
    const childTmp = socketTempDir("t-");
    const r = spawnSync(
      join(REPO, "bin", "myco"),
      [
        "plan",
        "run",
        "--plan",
        EXAMPLE_PLAN,
        "--agent",
        `scripted:${EXAMPLE_AGENT}`,
        "--approve-all",
        "--parallel",
        "2",
        "--evidence-root",
        evidenceRoot,
        "--run",
        "example",
        "--trace",
        traceFile,
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, TMPDIR: childTmp, MYCO_PLANNER_SEAL_STORE: SEAL_STORE },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("myco plan run: ALL_VERIFIED (exit 0)");
    const trace = JSON.parse(readFileSync(traceFile, "utf8")) as {
      schema: string;
      exit: { code: number; name: string };
      outcome: { kind: string };
      verified: string[];
      rounds: RoundTrace[];
    };
    expect(trace.schema).toBe(TRACE_SCHEMA);
    expect(trace.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["milk", "bread", "eggs"]);
    expect(trace.rounds.map((entry) => [entry.round, entry.stepId])).toEqual([
      [1, "milk"],
      [2, "bread"],
      [2, "eggs"],
    ]);
    for (const entry of trace.rounds)
      expect(entry).toMatchObject({ verdict: "verified", accepted: true, unlocked: true });
  }, 150_000);

  it("planRunMain --parallel 2 starts both bread and eggs before either is decided, and decides milk before either starts", async () => {
    const argv = cliArgs({ "--parallel": "2" });
    const events: string[] = [];
    const r = await runCli(argv, {
      onAgentStep: (id) => events.push(`agent:${id}`),
      onGateCheck: (id) => events.push(`gate:${id}`),
    });
    expect(r.code, r.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(events).toEqual([
      "agent:milk",
      "gate:milk",
      "agent:bread",
      "agent:eggs",
      "gate:bread",
      "gate:eggs",
    ]);
    // Byte-identical across two runs.
    const argv2 = cliArgs({ "--parallel": "2" });
    const r2 = await runCli(argv2);
    expect(r2.code).toBe(0);
    expect(
      readFileSync(flagValue(argv, "--trace")).equals(readFileSync(flagValue(argv2, "--trace"))),
    ).toBe(true);
  });

  it("deterministic barrier: bread and eggs MUST overlap in performStep before either is decided, after milk is decided", async () => {
    const plan = examplePlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["milk", "bread", "eggs"], "example");
    const timeline: string[] = [];
    const barrier = createBarrier(2, "bread-eggs-overlap");

    const agent: StepAgent = {
      async performStep(step) {
        timeline.push(`agent-start:${step.id}`);
        if (step.id === "bread" || step.id === "eggs") {
          await barrier.arrive();
        }
        writeTodoDone(root, step.id, [step.id], "example");
        timeline.push(`agent-end:${step.id}`);
        return { claim: "done" };
      },
    };
    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: "example",
    });
    const gate: StepGate = {
      async check(stepId, claim) {
        timeline.push(`gate-start:${stepId}`);
        const res = await realGate.check(stepId, claim);
        timeline.push(`gate-end:${stepId}`);
        return res;
      },
    };

    const result = await runPlan(approval.plan, {
      agent,
      gate,
      maxRounds: 3,
      parallel: 2,
      runId: "example",
    });
    expect(barrier.passed).toBe(true);
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["milk", "bread", "eggs"]);
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "milk"],
      [2, "bread"],
      [2, "eggs"],
    ]);

    // milk was decided before either bread or eggs started.
    const milkDecided = timeline.indexOf("gate-end:milk");
    const breadStarted = timeline.indexOf("agent-start:bread");
    const eggsStarted = timeline.indexOf("agent-start:eggs");
    const breadDecided = timeline.indexOf("gate-start:bread");
    const eggsDecided = timeline.indexOf("gate-start:eggs");
    expect(milkDecided).toBeGreaterThanOrEqual(0);
    expect(breadStarted).toBeGreaterThan(milkDecided);
    expect(eggsStarted).toBeGreaterThan(milkDecided);
    // Both bread and eggs started before either reached the gate.
    expect(breadStarted).toBeLessThan(breadDecided);
    expect(breadStarted).toBeLessThan(eggsDecided);
    expect(eggsStarted).toBeLessThan(breadDecided);
    expect(eggsStarted).toBeLessThan(eggsDecided);
  });

  it("trace order is deterministic in topological order even when eggs finishes before bread", async () => {
    const plan = examplePlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["milk", "bread", "eggs"], "example");
    const eggsDone = createLatch("eggs-finishes-first");
    const barrier = createBarrier(2, "both-start");

    const agent: StepAgent = {
      async performStep(step) {
        if (step.id === "bread") {
          await barrier.arrive();
          await eggsDone.wait();
        } else if (step.id === "eggs") {
          await barrier.arrive();
        }
        writeTodoDone(root, step.id, [step.id], "example");
        return { claim: "done" };
      },
    };
    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: "example",
    });
    const gate: StepGate = {
      async check(stepId, claim) {
        const res = await realGate.check(stepId, claim);
        if (stepId === "eggs") eggsDone.release();
        return res;
      },
    };

    const result = await runPlan(approval.plan, {
      agent,
      gate,
      maxRounds: 3,
      parallel: 2,
      runId: "example",
    });
    expect(eggsDone.released).toBe(true);
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["milk", "bread", "eggs"]);
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "milk"],
      [2, "bread"],
      [2, "eggs"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 2. --parallel 1 and no flag: byte-identical to today on all scripted examples
// ---------------------------------------------------------------------------

describe("--parallel 1 matches no-flag byte for byte on every scripted example", () => {
  const recording = JSON.parse(readFileSync(EXAMPLE_RECORDED, "utf8")) as { goal: string };

  const cases: ReadonlyArray<{ name: string; extra: Record<string, string | null>; exit: number }> =
    [
      { name: "plan + agent + approve-all", extra: {}, exit: PLAN_RUN_EXIT.ALL_VERIFIED },
      {
        name: "plan + agent + approvals.json",
        extra: { "--approve-all": null, "--approvals": EXAMPLE_APPROVALS },
        exit: PLAN_RUN_EXIT.ALL_VERIFIED,
      },
      {
        name: "recorded-goal + agent + approve-all",
        extra: { "--plan": null, "--recorded": EXAMPLE_RECORDED, "--goal": recording.goal },
        exit: PLAN_RUN_EXIT.ALL_VERIFIED,
      },
      {
        name: "agent-eggs-slips (STEP_REFUTED)",
        extra: { "--agent": `scripted:${EXAMPLE_SLIPS}` },
        exit: PLAN_RUN_EXIT.STEP_REFUTED,
      },
    ];

  it.each(cases)(
    "$name: --parallel 1 has identical exit, stdout, stderr and trace bytes",
    async ({ extra, exit }) => {
      const argvDefault = cliArgs(extra);
      const argvPar1 = cliArgs({ ...extra, "--parallel": "1" });
      const a = await runCli(argvDefault);
      const b = await runCli(argvPar1);
      expect(a.code).toBe(exit);
      expect(b.code).toBe(exit);
      expect(b.out).toBe(a.out);
      expect(b.err).toBe(a.err);
      const bytesA = readFileSync(flagValue(argvDefault, "--trace"));
      const bytesB = readFileSync(flagValue(argvPar1, "--trace"));
      expect(bytesB.equals(bytesA)).toBe(true);
      // Sequential rounds: 1, 2, 3.
      const parsed = JSON.parse(a.out) as { rounds: RoundTrace[] };
      expect(parsed.rounds.map((r) => r.round)).toEqual([1, 2, 3]);
    },
  );

  it("pinned office scripted scenarios with --parallel 1 match origin/main sha256 hashes", async () => {
    const pinned: {
      scenarios: Record<string, { exit: number; bytes: number; sha256: string; stderr: string }>;
    } = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures", "scripted-run-trace.json"), "utf8"),
    );

    for (const [name, stepWrites] of Object.entries(SCRIPTED_SCENARIOS)) {
      const want = pinned.scenarios[name];
      const evidenceRoot = tempDir("myco-par1-pin-ev-");
      const work = tempDir("myco-par1-pin-w-");
      seedEvidence(evidenceRoot);
      putFixtures(work);
      put(work, "plan.json", JSON.stringify(OFFICE_PLAN));
      put(
        work,
        "agent.json",
        JSON.stringify({
          schema: "myco.planner.agent-script/1",
          steps: Object.fromEntries(
            Object.entries(stepWrites).map(([id, writes]) => [id, { claim: "done", writes }]),
          ),
        }),
      );
      const planFile = join(work, "plan.json");
      const scriptFile = join(work, "agent.json");
      const traceFile = join(work, "trace.json");
      const r = await runCli([
        "run",
        "--plan",
        planFile,
        "--evidence-root",
        evidenceRoot,
        "--run",
        OFFICE_RUN_ID,
        "--agent",
        `scripted:${scriptFile}`,
        "--approve-all",
        "--first-run",
        "--parallel",
        "1",
        "--trace",
        traceFile,
      ]);
      const traceBytes = readFileSync(traceFile);
      expect(r.code, name).toBe(want?.exit);
      expect(traceBytes.length, name).toBe(want?.bytes);
      expect(sha256(traceBytes), name).toBe(want?.sha256);
      expect(r.err, name).toBe(want?.stderr);
    }
  });

  it("--parallel 1 is still accepted with --events", async () => {
    const eventsFile = join(tempDir("myco-par1-events-"), "events.jsonl");
    const argv = cliArgs({ "--parallel": "1", "--events": eventsFile });
    const r = await runCli(argv);
    expect(r.code, r.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(existsSync(eventsFile)).toBe(true);
  });

  it("--parallel 1 is still accepted with --agent real --replay", async () => {
    const work = tempDir("myco-par1-replay-");
    const evidenceRoot = tempDir("myco-par1-replay-ev-");
    seedEvidence(evidenceRoot);
    putFixtures(work);
    put(work, "plan.json", JSON.stringify(OFFICE_PLAN));
    put(
      work,
      "agent-trace.json",
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: "computer-use", model: "claude-sonnet-5-5" },
        steps: {
          "title-note": {
            instruction: OFFICE_INSTRUCTION,
            turns: [
              {
                reply: JSON.stringify({
                  tool: "press_key",
                  arguments: { x: 100, y: 100, key: "ctrl+s" },
                }),
                outcome: "delivered",
                writes: [{ to: OFFICE_FILE, from: "fixtures/done.pptx" }],
              },
              { reply: JSON.stringify({ claim: "done" }) },
            ],
          },
          "log-done": {
            instruction: OFFICE_PLAN.steps[1]?.instruction,
            turns: [
              {
                reply: JSON.stringify({
                  tool: "press_key",
                  arguments: { x: 100, y: 100, key: "ctrl+s" },
                }),
                outcome: "delivered",
                writes: [{ to: "store.json", from: "fixtures/store.done.json" }],
              },
              { reply: JSON.stringify({ claim: "done" }) },
            ],
          },
        },
      }),
    );
    const traceNoFlag = join(work, "trace-default.json");
    const tracePar1 = join(work, "trace-par1.json");
    const base = [
      "run",
      "--plan",
      join(work, "plan.json"),
      "--evidence-root",
      evidenceRoot,
      "--run",
      OFFICE_RUN_ID,
      "--agent",
      "real",
      "--agent-kind",
      "computer-use",
      "--model",
      "claude-sonnet-5-5",
      "--replay",
      join(work, "agent-trace.json"),
      "--approve-all",
    ];
    const r1 = await runCli([...base, "--first-run", "--trace", traceNoFlag]);
    const r2 = await runCli([...base, "--parallel", "1", "--trace", tracePar1]);
    expect(r1.code, r1.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r2.code, r2.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readFileSync(tracePar1).equals(readFileSync(traceNoFlag))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Refuted step while a sibling is in flight
// ---------------------------------------------------------------------------

describe("refuted step while a sibling is in flight", () => {
  const diamondPlan = () =>
    makePlan([
      { id: "root", dependsOn: [] },
      { id: "m-right", dependsOn: ["root"] },
      { id: "z-left", dependsOn: ["root"] },
      { id: "sink", dependsOn: ["m-right", "z-left"] },
    ]);

  it("m-right is refuted while z-left is still in flight: z-left finishes and is decided, outcome STEP_REFUTED, sink never starts", async () => {
    const plan = diamondPlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["root", "m-right", "z-left", "sink"]);

    const bothStarted = createBarrier(2, "m-right-z-left-start");
    const mRightDecided = createLatch("m-right-refuted-while-z-left-in-flight");
    const agentCalls: string[] = [];
    const gateCalls: string[] = [];

    const agent: StepAgent = {
      async performStep(step) {
        agentCalls.push(step.id);
        if (step.id === "root") {
          writeTodoDone(root, "root", ["item-root"]);
          return { claim: "done" };
        }
        if (step.id === "m-right") {
          await bothStarted.arrive();
          // Leave m-right empty so the real gate refutes it.
          return { claim: "done" };
        }
        if (step.id === "z-left") {
          await bothStarted.arrive();
          // Stay genuinely in flight until m-right has already been refuted by the gate.
          await mRightDecided.wait();
          writeTodoDone(root, "z-left", ["item-z-left"]);
          return { claim: "done" };
        }
        throw new Error(`unexpected step ${step.id}`);
      },
    };

    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });
    const gate: StepGate = {
      async check(stepId, claim) {
        gateCalls.push(stepId);
        const res = await realGate.check(stepId, claim);
        if (stepId === "m-right") mRightDecided.release();
        return res;
      },
    };

    const result = await runPlan(approval.plan, {
      agent,
      gate,
      maxRounds: 4,
      parallel: 2,
      runId: RUN_ID,
    });

    expect(bothStarted.passed).toBe(true);
    expect(mRightDecided.released).toBe(true);
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "m-right" });
    // z-left finished and got its real verified decision; m-right did not.
    expect(result.verified).toEqual(["root", "z-left"]);
    expect(result.trace.map((r) => [r.round, r.stepId, r.verdict, r.unlocked])).toEqual([
      [1, "root", "verified", true],
      [2, "m-right", "refuted", false],
      [2, "z-left", "verified", true],
    ]);
    // sink never started and never reached the gate.
    expect(agentCalls).not.toContain("sink");
    expect(gateCalls).not.toContain("sink");
  });

  it("CLI with examples/planner/agent-eggs-slips.json and --parallel 2 exits 1 (STEP_REFUTED on eggs) with bread verified in round 2", async () => {
    const argv = cliArgs({ "--agent": `scripted:${EXAMPLE_SLIPS}`, "--parallel": "2" });
    const r = await runCli(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const trace = JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8")) as {
      outcome: { kind: string; stepId?: string };
      verified: string[];
      rounds: RoundTrace[];
    };
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "eggs" });
    expect(trace.verified).toEqual(["milk", "bread"]);
    expect(trace.rounds.map((entry) => [entry.round, entry.stepId, entry.verdict])).toEqual([
      [1, "milk", "verified"],
      [2, "bread", "verified"],
      [2, "eggs", "refuted"],
    ]);
  });

  it("a sibling whose gate result is not verified+accepted (or wrong step/run) is never recorded as verified", async () => {
    const plan = makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
    ]);
    const fakeResult = (
      taskId: string,
      verdict: GateResult["verdict"],
      accepted: boolean,
      runId = RUN_ID,
    ) =>
      ({ verdict, accepted, reasonCodes: [], request: { taskId, runId } }) as unknown as GateResult;

    const badSiblingCases: ReadonlyArray<{
      name: string;
      bResult: GateResult;
      expectedCode?: string;
    }> = [
      { name: "verified but accepted=false", bResult: fakeResult("b", "verified", false) },
      {
        name: "verified about another step",
        bResult: fakeResult("other", "verified", true),
        expectedCode: GATE_RESULT_WRONG_STEP,
      },
      {
        name: "verified about another run",
        bResult: fakeResult("b", "verified", true, "wrong-run"),
        expectedCode: GATE_RESULT_WRONG_RUN,
      },
    ];

    for (const tc of badSiblingCases) {
      const barrier = createBarrier(2, tc.name);
      const agent: StepAgent = {
        async performStep() {
          await barrier.arrive();
          return { claim: "done" };
        },
      };
      const gate: StepGate = {
        async check(stepId) {
          if (stepId === "a") return fakeResult("a", "refuted", false);
          return tc.bResult;
        },
      };
      const res = await runPlan(plan, { agent, gate, maxRounds: 2, parallel: 2, runId: RUN_ID });
      expect(barrier.passed, tc.name).toBe(true);
      expect(res.outcome, tc.name).toEqual({ kind: "STEP_REFUTED", stepId: "a" });
      expect(res.verified, tc.name).toEqual([]);
      expect(res.trace[1]?.unlocked, tc.name).toBe(false);
      if (tc.expectedCode !== undefined)
        expect(res.trace[1]?.reasonCodes, tc.name).toEqual([tc.expectedCode]);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Agent failure & harness halt while a sibling is in flight
// ---------------------------------------------------------------------------

describe("agent failure and harness halt while a sibling is in flight", () => {
  const diamondPlan = () =>
    makePlan([
      { id: "root", dependsOn: [] },
      { id: "m-right", dependsOn: ["root"] },
      { id: "z-left", dependsOn: ["root"] },
      { id: "sink", dependsOn: ["m-right", "z-left"] },
    ]);

  it("m-right throws while z-left is in flight: m-right skips gate, z-left finishes and is decided, outcome AGENT_FAILED, sink never starts", async () => {
    const plan = diamondPlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["root", "m-right", "z-left", "sink"]);

    const bothStarted = createBarrier(2, "agent-fail-overlap");
    const mRightFailed = createLatch("m-right-threw");
    const gateCalls: string[] = [];
    const agentCalls: string[] = [];

    const agent: StepAgent = {
      async performStep(step) {
        agentCalls.push(step.id);
        if (step.id === "root") {
          writeTodoDone(root, "root", ["item-root"]);
          return { claim: "done" };
        }
        if (step.id === "m-right") {
          await bothStarted.arrive();
          mRightFailed.release();
          throw new Error("worker crashed");
        }
        if (step.id === "z-left") {
          await bothStarted.arrive();
          await mRightFailed.wait();
          writeTodoDone(root, "z-left", ["item-z-left"]);
          return { claim: "done" };
        }
        throw new Error(`unexpected step ${step.id}`);
      },
    };
    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });
    const gate: StepGate = {
      async check(stepId, claim) {
        gateCalls.push(stepId);
        return realGate.check(stepId, claim);
      },
    };

    const result = await runPlan(approval.plan, {
      agent,
      gate,
      maxRounds: 4,
      parallel: 2,
      runId: RUN_ID,
    });

    expect(bothStarted.passed).toBe(true);
    expect(result.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "m-right" });
    // m-right never reached the gate and has no trace entry; z-left finished and verified.
    expect(gateCalls).toEqual(["root", "z-left"]);
    expect(result.trace.map((r) => [r.round, r.stepId, r.verdict])).toEqual([
      [1, "root", "verified"],
      [2, "z-left", "verified"],
    ]);
    expect(result.verified).toEqual(["root", "z-left"]);
    expect(agentCalls).not.toContain("sink");
  });

  it("CLI scripted agent missing one sibling in a parallel round exits 8 (AGENT_FAILED), sibling finishes and is decided", async () => {
    const dir = tempDir("myco-par-fail-script-");
    const script = JSON.parse(readFileSync(EXAMPLE_AGENT, "utf8")) as {
      schema: string;
      steps: Record<string, { claim: string; writes: Array<{ to: string; from: string }> }>;
    };
    delete script.steps.bread;
    mkdirSync(join(dir, "state"));
    for (const id of ["milk", "eggs"])
      writeFileSync(join(dir, "state", `${id}.json`), JSON.stringify({ items: [id] }));
    const scriptFile = join(dir, "agent.json");
    writeFileSync(scriptFile, JSON.stringify(script));

    const argv = cliArgs({ "--agent": `scripted:${scriptFile}`, "--parallel": "2" });
    const r = await runCli(argv);
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const trace = JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8")) as {
      outcome: { kind: string; stepId?: string };
      verified: string[];
      rounds: RoundTrace[];
    };
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "bread" });
    expect(trace.verified).toEqual(["milk", "eggs"]);
    expect(trace.rounds.map((entry) => [entry.round, entry.stepId])).toEqual([
      [1, "milk"],
      [2, "eggs"],
    ]);
  });

  it("HARNESS_HALT takes precedence over STEP_REFUTED and AGENT_FAILED in the same parallel round (CLAUDE.md §6)", async () => {
    const plan = makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
      { id: "c", dependsOn: ["a", "b"] },
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");

    // Case 1: `a` is refuted (earlier in topological order) while `b` throws PlanHarnessFault.
    const root1 = seedTodoRoot(["a", "b", "c"]);
    const b1 = createBarrier(2, "refuted-vs-harness");
    const res1 = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          await b1.arrive();
          if (step.id === "b") throw new PlanHarnessFault("host-landing-io");
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root1), runId: RUN_ID }),
      maxRounds: 3,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(b1.passed).toBe(true);
    expect(res1.outcome).toEqual({ kind: "HARNESS_HALT", stepId: "b", code: "host-landing-io" });
    expect(res1.verified).toEqual([]);
    expect(res1.trace.map((r) => [r.round, r.stepId, r.verdict])).toEqual([[1, "a", "refuted"]]);

    // Case 2: `a` throws a normal Error (AGENT_FAILED) while `b` throws PlanHarnessFault.
    const root2 = seedTodoRoot(["a", "b", "c"]);
    const b2 = createBarrier(2, "agent-failed-vs-harness");
    const res2 = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          await b2.arrive();
          if (step.id === "a") throw new Error("regular agent error");
          throw new PlanHarnessFault("host-landing-io");
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root2), runId: RUN_ID }),
      maxRounds: 3,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(b2.passed).toBe(true);
    expect(res2.outcome).toEqual({ kind: "HARNESS_HALT", stepId: "b", code: "host-landing-io" });
    expect(res2.trace).toEqual([]);
  });

  it("two halting siblings with different codes: first in wave order wins even when the second throws first (kills V2)", async () => {
    const plan = makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
      { id: "c", dependsOn: ["a", "b"] },
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["a", "b", "c"]);
    const bothStarted = createBarrier(2, "two-halts-overlap");
    const bThrew = createLatch("b-threw-first");
    const agentCalls: string[] = [];

    const res = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          agentCalls.push(step.id);
          await bothStarted.arrive();
          if (step.id === "b") {
            bThrew.release();
            throw new PlanHarnessFault("host-landing-io");
          }
          await bThrew.wait();
          throw new PlanHarnessFault("guest-setup-ping");
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
      maxRounds: 3,
      parallel: 2,
      runId: RUN_ID,
    });

    expect(bothStarted.passed).toBe(true);
    expect(bThrew.released).toBe(true);
    expect(res.outcome).toEqual({ kind: "HARNESS_HALT", stepId: "a", code: "guest-setup-ping" });
    expect(res.trace).toEqual([]);
    expect(res.verified).toEqual([]);
    expect(agentCalls).not.toContain("c");
  });

  it("refuted step ahead of an agent failure in wave order: refuted step sets the outcome, and two agent failures pick first in wave order (kills V4)", async () => {
    const plan = makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
      { id: "c", dependsOn: ["a", "b"] },
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");

    // Case 1: `a` is refuted by the real gate while `b` throws a regular Error (and throws first).
    const root1 = seedTodoRoot(["a", "b", "c"]);
    const b1 = createBarrier(2, "refuted-before-agent-failed");
    const bThrew1 = createLatch("b-agent-failed-first");
    const gateCalls1: string[] = [];
    const realGate1 = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root1),
      runId: RUN_ID,
    });
    const res1 = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          await b1.arrive();
          if (step.id === "b") {
            bThrew1.release();
            throw new Error("b crashed");
          }
          await bThrew1.wait();
          // Leave `a` empty so the real gate refutes it.
          return { claim: "done" };
        },
      },
      gate: {
        async check(stepId, claim) {
          gateCalls1.push(stepId);
          return realGate1.check(stepId, claim);
        },
      },
      maxRounds: 3,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(b1.passed).toBe(true);
    expect(bThrew1.released).toBe(true);
    expect(res1.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "a" });
    expect(gateCalls1).toEqual(["a"]);
    expect(res1.trace.map((r) => [r.round, r.stepId, r.verdict])).toEqual([[1, "a", "refuted"]]);
    expect(res1.verified).toEqual([]);

    // Case 2: both `a` and `b` throw regular Errors (`b` throws first); `a` still wins.
    const root2 = seedTodoRoot(["a", "b", "c"]);
    const b2 = createBarrier(2, "two-agent-failures");
    const bThrew2 = createLatch("b-crashed-first");
    const res2 = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          await b2.arrive();
          if (step.id === "b") {
            bThrew2.release();
            throw new Error("b crashed");
          }
          await bThrew2.wait();
          throw new Error("a crashed");
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root2), runId: RUN_ID }),
      maxRounds: 3,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(b2.passed).toBe(true);
    expect(bThrew2.released).toBe(true);
    expect(res2.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "a" });
    expect(res2.trace).toEqual([]);
    expect(res2.verified).toEqual([]);

    // Case 3 (CLI): bread is refuted while eggs is missing from the script (AGENT_FAILED);
    // bread is earlier in wave order, so exit 1 (STEP_REFUTED), not exit 8 (AGENT_FAILED).
    const dir = tempDir("myco-par-tiebreak-cli-");
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "milk.json"), JSON.stringify({ items: ["milk"] }));
    writeFileSync(join(dir, "state", "wrong.json"), JSON.stringify({ items: ["nope"] }));
    const scriptFile = join(dir, "agent.json");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          milk: { claim: "done", writes: [{ to: "milk.json", from: "state/milk.json" }] },
          bread: { claim: "done", writes: [{ to: "bread.json", from: "state/wrong.json" }] },
        },
      }),
    );
    const argv = cliArgs({ "--agent": `scripted:${scriptFile}`, "--parallel": "2" });
    const cli = await runCli(argv);
    expect(cli.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    const trace = JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8")) as {
      outcome: { kind: string; stepId?: string };
      verified: string[];
      rounds: RoundTrace[];
    };
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "bread" });
    expect(trace.verified).toEqual(["milk"]);
    expect(trace.rounds.map((r) => [r.round, r.stepId, r.verdict])).toEqual([
      [1, "milk", "verified"],
      [2, "bread", "refuted"],
    ]);
  });

  it("uncertain step while a sibling is in flight: sibling finishes and is decided, outcome STEP_UNCERTAIN", async () => {
    const plan = diamondPlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["root", "m-right", "z-left", "sink"]);
    const barrier = createBarrier(2, "uncertain-overlap");
    const calls: string[] = [];

    const result = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          calls.push(step.id);
          if (step.id === "root") {
            writeTodoDone(root, "root", ["item-root"]);
            return { claim: "done" };
          }
          await barrier.arrive();
          if (step.id === "m-right") {
            writeFileSync(join(root, RUN_ID, "m-right.json"), "{corrupt json");
          } else {
            writeTodoDone(root, "z-left", ["item-z-left"]);
          }
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
      maxRounds: 4,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(barrier.passed).toBe(true);
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "m-right" });
    expect(result.verified).toEqual(["root", "z-left"]);
    expect(calls).not.toContain("sink");
  });

  it("hand-built plan missing sealed seed fails closed (DONE_CHECK_UNSEALED) in a parallel wave", async () => {
    const plan: Plan = {
      schema: PLAN_SCHEMA,
      steps: [
        {
          id: "a",
          instruction: OFFICE_INSTRUCTION,
          dependsOn: [],
          doneCheck: {
            family: "osworld-instruction",
            stateFile: OFFICE_FILE,
            spec: {
              reader: "pptx",
              instructionSha256: createHash("sha256").update(OFFICE_INSTRUCTION).digest("hex"),
              checks: [{ check: "pptx.text", slides: 2, shape: "title", equals: "Note" }],
            },
          },
        },
        {
          id: "b",
          instruction: "add item-b",
          dependsOn: [],
          doneCheck: {
            family: "todo-items",
            stateFile: "b.json",
            spec: { items: ["item-b"] },
          },
        },
      ],
    };
    const barrier = createBarrier(2, "unsealed-parallel");
    const gate: StepGate = {
      check: async (stepId) =>
        ({
          verdict: "verified",
          accepted: true,
          reasonCodes: ["ORACLE_PASS"],
          request: { taskId: stepId, runId: RUN_ID },
        }) as unknown as GateResult,
    };
    const res = await runPlan(plan, {
      agent: {
        async performStep() {
          await barrier.arrive();
          return { claim: "done" };
        },
      },
      gate,
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(barrier.passed).toBe(true);
    expect(res.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "a" });
    expect(res.trace[0]?.reasonCodes).toEqual([DONE_CHECK_UNSEALED]);
    expect(res.verified).toEqual(["b"]);
  });
});

// ---------------------------------------------------------------------------
// 5. Dependency gating: a step whose dependency is refuted never starts
// ---------------------------------------------------------------------------

describe("dependency gating under --parallel", () => {
  it("a step whose dependency is refuted never starts, even with spare parallel slots", async () => {
    // Two branches: a -> b, and independent c -> d. With parallel=4, round 1 runs {a, c}.
    // a is refuted while c verifies. Neither b (depends on refuted a) nor d starts.
    const plan = makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: [] },
      { id: "d", dependsOn: ["c"] },
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["a", "b", "c", "d"]);
    const barrier = createBarrier(2, "a-c-start");
    const started: string[] = [];

    const result = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          started.push(step.id);
          await barrier.arrive();
          if (step.id === "c") writeTodoDone(root, "c", ["item-c"]);
          // Leave `a` empty so the gate refutes it.
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
      maxRounds: 4,
      parallel: 4,
      runId: RUN_ID,
    });

    expect(barrier.passed).toBe(true);
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "a" });
    expect(started.sort()).toEqual(["a", "c"]);
    expect(started).not.toContain("b");
    expect(started).not.toContain("d");
    expect(result.verified).toEqual(["c"]);
  });

  it("a linear chain under parallel: 4 never runs a dependent before its dependency is verified", async () => {
    const plan = makePlan([
      { id: "s1", dependsOn: [] },
      { id: "s2", dependsOn: ["s1"] },
      { id: "s3", dependsOn: ["s2"] },
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["s1", "s2", "s3"]);
    const timeline: string[] = [];

    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });
    const result = await runPlan(approval.plan, {
      agent: {
        performStep(step) {
          timeline.push(`agent:${step.id}`);
          writeTodoDone(root, step.id, [`item-${step.id}`]);
          return { claim: "done" };
        },
      },
      gate: {
        async check(stepId, claim) {
          const res = await realGate.check(stepId, claim);
          timeline.push(`gate:${stepId}`);
          return res;
        },
      },
      maxRounds: 3,
      parallel: 4,
      runId: RUN_ID,
    });
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(timeline).toEqual(["agent:s1", "gate:s1", "agent:s2", "gate:s2", "agent:s3", "gate:s3"]);
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "s1"],
      [2, "s2"],
      [3, "s3"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. The concurrency cap and --max-rounds semantics
// ---------------------------------------------------------------------------

describe("concurrency cap and --max-rounds under --parallel", () => {
  const threeIndependent = () =>
    makePlan([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
      { id: "c", dependsOn: [] },
    ]);

  it("with three independent ready steps and parallel: 2, never more than two run at once (and two do overlap)", async () => {
    const plan = threeIndependent();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["a", "b", "c"]);

    const barrier = createBarrier(2, "cap-2-overlap");
    let inFlight = 0;
    let maxInFlight = 0;
    const timeline: string[] = [];

    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });

    const result = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          timeline.push(`start:${step.id}`);
          try {
            if (step.id === "a" || step.id === "b") {
              await barrier.arrive();
            }
            writeTodoDone(root, step.id, [`item-${step.id}`]);
            return { claim: "done" };
          } finally {
            inFlight -= 1;
          }
        },
      },
      gate: {
        async check(stepId, claim) {
          const res = await realGate.check(stepId, claim);
          timeline.push(`decided:${stepId}`);
          return res;
        },
      },
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });

    expect(barrier.passed).toBe(true);
    expect(maxInFlight).toBe(2);
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(["a", "b", "c"]);
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [1, "b"],
      [2, "c"],
    ]);
    // c only started after both a and b were decided.
    const cStart = timeline.indexOf("start:c");
    expect(cStart).toBeGreaterThan(timeline.indexOf("decided:a"));
    expect(cStart).toBeGreaterThan(timeline.indexOf("decided:b"));
  });

  it("with three independent ready steps and parallel: 3, all three run in round 1", async () => {
    const plan = threeIndependent();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = seedTodoRoot(["a", "b", "c"]);

    const barrier = createBarrier(3, "cap-3-overlap");
    let inFlight = 0;
    let maxInFlight = 0;

    const result = await runApprovedPlan(plan, {
      approver: approveAll,
      agent: {
        async performStep(step) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await barrier.arrive();
            writeTodoDone(root, step.id, [`item-${step.id}`]);
            return { claim: "done" };
          } finally {
            inFlight -= 1;
          }
        },
      },
      makeGate: (tasks) => planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
      maxRounds: 1,
      parallel: 3,
      runId: RUN_ID,
    });

    expect(barrier.passed).toBe(true);
    expect(maxInFlight).toBe(3);
    expect(result.approved).toBe(true);
    if (!result.approved) throw new Error("expected approved");
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [1, "b"],
      [1, "c"],
    ]);
  });

  it("--max-rounds counts rounds (waves): 2 rounds suffices for examples/planner/plan.json under --parallel 2, while 1 round hits ROUND_LIMIT", async () => {
    const okArgv = cliArgs({ "--parallel": "2", "--max-rounds": "2" });
    const ok = await runCli(okArgv);
    expect(ok.code, ok.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    const limArgv = cliArgs({ "--parallel": "2", "--max-rounds": "1" });
    const lim = await runCli(limArgv);
    expect(lim.code, lim.err).toBe(PLAN_RUN_EXIT.ROUND_LIMIT);
    const trace = JSON.parse(readFileSync(flagValue(limArgv, "--trace"), "utf8")) as {
      outcome: { kind: string; maxRounds: number; remaining: string[] };
      verified: string[];
    };
    expect(trace.outcome).toEqual({
      kind: "ROUND_LIMIT",
      maxRounds: 1,
      remaining: ["bread", "eggs"],
    });
    expect(trace.verified).toEqual(["milk"]);
  });

  it("MAX_PARALLEL equals MAX_PLAN_STEPS and --parallel 64 is accepted", async () => {
    expect(MAX_PARALLEL).toBe(MAX_PLAN_STEPS);
    const argv = cliArgs({ "--parallel": String(MAX_PARALLEL) });
    const r = await runCli(argv);
    expect(r.code, r.err).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it("write guard holds in a parallel wave: a sibling attempting to write another step's file fails AGENT_FAILED without corrupting the sibling", async () => {
    const dir = tempDir("myco-par-guard-");
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "milk.json"), JSON.stringify({ items: ["milk"] }));
    writeFileSync(join(dir, "state", "eggs.json"), JSON.stringify({ items: ["eggs"] }));
    writeFileSync(join(dir, "state", "poison.json"), JSON.stringify({ items: ["poison"] }));
    const scriptFile = join(dir, "agent.json");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          milk: { claim: "done", writes: [{ to: "milk.json", from: "state/milk.json" }] },
          bread: {
            claim: "done",
            // bread tries to overwrite eggs's registered state file: guard must refuse.
            writes: [{ to: "eggs.json", from: "state/poison.json" }],
          },
          eggs: { claim: "done", writes: [{ to: "eggs.json", from: "state/eggs.json" }] },
        },
      }),
    );
    const argv = cliArgs({ "--agent": `scripted:${scriptFile}`, "--parallel": "2" });
    const r = await runCli(argv);
    expect(r.code, r.err).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    const trace = JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8")) as {
      outcome: { kind: string; stepId?: string };
      verified: string[];
    };
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "bread" });
    // eggs ran honestly and verified; bread's refused write never landed.
    expect(trace.verified).toEqual(["milk", "eggs"]);
  });

  it("seal and --first-run rules hold under --parallel 2", async () => {
    // First run on an already-used run directory is refused before any step runs.
    const root = tempDir("myco-par-seal-ev-");
    const r1 = await runCli(cliArgs({ "--evidence-root": root, "--parallel": "2" }));
    expect(r1.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);

    const agentCalls: string[] = [];
    const argv2 = cliArgs({
      "--evidence-root": root,
      "--parallel": "2",
      "--first-run": "",
    });
    const r2 = await runCli(argv2, { onAgentStep: (id) => agentCalls.push(id) });
    expect(r2.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(agentCalls).toEqual([]);
    const trace = JSON.parse(readFileSync(flagValue(argv2, "--trace"), "utf8")) as {
      refusal: { stage: string };
      verified: string[];
    };
    expect(trace.refusal.stage).toBe("seal");
    expect(trace.verified).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. USAGE refusals (exit 3), with nothing written and nothing run
// ---------------------------------------------------------------------------

describe("USAGE refusals (exit 3) for --parallel, with nothing written and nothing run", () => {
  const badValues = [
    "0",
    "-1",
    "-2",
    "1.5",
    "2.0",
    "02",
    "+2",
    "2e1",
    "0x2",
    "NaN",
    "Infinity",
    "abc",
    "[2]",
    " 2",
    "2 ",
    String(MAX_PLAN_STEPS + 1),
    "1000",
    "999999",
    "99999999999999999999",
  ];

  it.each(badValues)(
    "refuses bad --parallel value %j with exit 3 and nothing written",
    async (val) => {
      const argv = cliArgs({ "--parallel": val });
      const root = flagValue(argv, "--evidence-root");
      const trace = flagValue(argv, "--trace");
      const before = treeSnapshot(root);
      const seen: string[] = [];
      const r = await runCli(argv, {
        onAgentStep: (id) => seen.push(`agent:${id}`),
        onGateCheck: (id) => seen.push(`gate:${id}`),
        onRegister: () => seen.push("register"),
      });
      expect(r.code, `${val}: ${r.err}`).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toContain("--parallel must be an integer");
      expect(r.out).toBe("");
      expect(existsSync(trace)).toBe(false);
      expect(seen).toEqual([]);
      expect(treeSnapshot(root)).toEqual(before);
    },
  );

  it("refuses missing value and duplicate --parallel with exit 3 and nothing written", async () => {
    for (const [extra, expectedErr] of [
      [["--parallel"], "--parallel needs a value"],
      [["--parallel", "2", "--parallel", "2"], "--parallel given twice"],
      [["--parallel", "1", "--parallel", "2"], "--parallel given twice"],
    ] as const) {
      const base = cliArgs();
      const argv = [...base, ...extra];
      const trace = flagValue(base, "--trace");
      const r = await runCli(argv);
      expect(r.code, extra.join(" ")).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err).toContain(expectedErr);
      expect(existsSync(trace)).toBe(false);
    }
  });

  it("refuses --parallel > 1 with --events (exit 3, neither trace nor events file written, nothing run)", async () => {
    const eventsFile = join(tempDir("myco-par-refuse-events-"), "events.jsonl");
    const argv = cliArgs({ "--parallel": "2", "--events": eventsFile });
    const root = flagValue(argv, "--evidence-root");
    const trace = flagValue(argv, "--trace");
    const before = treeSnapshot(root);
    const seen: string[] = [];
    const r = await runCli(argv, {
      onAgentStep: (id) => seen.push(id),
      onRegister: () => seen.push("register"),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err.split("\n")[0]).toBe(
      "myco plan run: --parallel above 1 cannot be used with --events yet",
    );
    expect(r.out).toBe("");
    expect(existsSync(trace)).toBe(false);
    expect(existsSync(eventsFile)).toBe(false);
    expect(seen).toEqual([]);
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("refuses --parallel > 1 with --agent real --replay (exit 3, nothing written, nothing run)", async () => {
    const replayFile = join(tempDir("myco-par-refuse-replay-"), "agent-trace.json");
    writeFileSync(
      replayFile,
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: "computer-use", model: "claude-sonnet-5-5" },
        steps: {},
      }),
    );
    const argv = cliArgs({
      "--agent": "real",
      "--agent-kind": "computer-use",
      "--model": "claude-sonnet-5-5",
      "--replay": replayFile,
      "--parallel": "2",
    });
    const root = flagValue(argv, "--evidence-root");
    const trace = flagValue(argv, "--trace");
    const before = treeSnapshot(root);
    const seen: string[] = [];
    const r = await runCli(argv, {
      onAgentStep: (id) => seen.push(id),
      onRegister: () => seen.push("register"),
    });
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.err.split("\n")[0]).toBe(
      "myco plan run: --parallel above 1 is not supported with --agent real --replay yet",
    );
    expect(r.out).toBe("");
    expect(existsSync(trace)).toBe(false);
    expect(seen).toEqual([]);
    expect(treeSnapshot(root)).toEqual(before);

    // Refuses before reading the replay file (a missing replay file still gets the replay
    // --parallel refusal rather than a trace-read error, killing V20).
    const missingReplayArgv = cliArgs({
      "--agent": "real",
      "--agent-kind": "computer-use",
      "--model": "claude-sonnet-5-5",
      "--replay": join(tempDir("myco-par-refuse-missing-replay-"), "does-not-exist.json"),
      "--parallel": "2",
    });
    const rMissing = await runCli(missingReplayArgv);
    expect(rMissing.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(rMissing.err.split("\n")[0]).toBe(
      "myco plan run: --parallel above 1 is not supported with --agent real --replay yet",
    );
    expect(existsSync(flagValue(missingReplayArgv, "--trace"))).toBe(false);
  });

  it("refuses --parallel > 1 with --live (API route, with or without seam: exit 3, nothing written, no desktop opened)", async () => {
    const policyFile = join(tempDir("myco-par-refuse-live-"), "policy.json");
    const secretsFile = join(tempDir("myco-par-refuse-sec-"), "secrets.env");
    const argv = cliArgs({
      "--agent": "real",
      "--agent-kind": "computer-use",
      "--model": "claude-sonnet-5-5",
      "--live": "",
      "--secrets-file": secretsFile,
      "--spend-cap-usd": "1",
      "--policy-config": policyFile,
      "--parallel": "2",
    });
    const trace = flagValue(argv, "--trace");
    const root = flagValue(argv, "--evidence-root");
    const before = treeSnapshot(root);
    let desktopOpened = false;
    const liveSeam: PlanRunLive = {
      desktop: () => {
        desktopOpened = true;
        throw new Error("should not open desktop");
      },
    };

    for (const seam of [undefined, liveSeam]) {
      const r = await runCli(argv, {}, seam);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err.split("\n")[0]).toBe(
        "myco plan run: --parallel above 1 is not supported with --live yet",
      );
      expect(r.out).toBe("");
      expect(existsSync(trace)).toBe(false);
      expect(desktopOpened).toBe(false);
      expect(treeSnapshot(root)).toEqual(before);
    }
  });

  it("refuses --parallel > 1 with --live --model-route subscription (with or without seam: exit 3, nothing written, nothing spawned)", async () => {
    const policyFile = join(tempDir("myco-par-refuse-sub-"), "policy.json");
    const argv = cliArgs({
      "--agent": "real",
      "--agent-kind": "computer-use",
      "--model": "claude-sonnet-5-5",
      "--live": "",
      "--model-route": "subscription",
      "--policy-config": policyFile,
      "--parallel": "2",
    });
    const trace = flagValue(argv, "--trace");
    const root = flagValue(argv, "--evidence-root");
    const before = treeSnapshot(root);
    let spawned = false;
    const subSeam: PlanRunLive = {
      desktop: () => {
        throw new Error("should not open desktop");
      },
      subscription: {
        spawn: () => {
          spawned = true;
          throw new Error("should not spawn");
        },
        command: "claude",
        envNames: [],
        childEnv: {},
        workdir: {
          make: () => {
            throw new Error("should not make workdir");
          },
          remove: () => {},
        },
      },
    };

    for (const seam of [undefined, subSeam]) {
      const r = await runCli(argv, {}, seam);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.err.split("\n")[0]).toBe(
        "myco plan run: --parallel above 1 is not supported with --live yet",
      );
      expect(r.out).toBe("");
      expect(existsSync(trace)).toBe(false);
      expect(spawned).toBe(false);
      expect(treeSnapshot(root)).toEqual(before);
    }
  });

  it("refuses --parallel on myco plan propose and myco plan preflight (exit 3)", async () => {
    const out = join(tempDir("myco-par-propose-"), "rec.json");
    const proposeRes = await runCli([
      "propose",
      "--goal",
      "shop",
      "--out",
      out,
      "--model",
      "claude-sonnet-5-5",
      "--secrets-file",
      join(FIX, "agent-right.json"),
      "--spend-cap-usd",
      "1",
      "--parallel",
      "2",
    ]);
    expect(proposeRes.code).toBe(PLAN_PROPOSE_EXIT.USAGE);
    expect(proposeRes.err).toContain("--parallel goes only with myco plan run");
    expect(existsSync(out)).toBe(false);

    const preflightRes = await runCli(
      [
        "preflight",
        "--guest-vm",
        "/tmp",
        "--evidence-root",
        tempDir("myco-par-pf-"),
        "--parallel",
        "2",
      ],
      {},
      {
        guest: () => {
          throw new Error("should not connect");
        },
        preflight: async () => {
          throw new Error("should not preflight");
        },
      },
    );
    expect(preflightRes.code).toBe(PLAN_PREFLIGHT_EXIT.USAGE);
    expect(preflightRes.err).toContain("--parallel does not go with myco plan preflight");
  });

  it("runPlan API rejects bad parallel values and observer with parallel > 1", async () => {
    const plan = examplePlan();
    const agent: StepAgent = { performStep: () => ({ claim: "done" }) };
    const gate: StepGate = {
      check: async (id) =>
        ({
          verdict: "verified",
          accepted: true,
          reasonCodes: [],
          request: { taskId: id },
        }) as unknown as GateResult,
    };
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PLAN_STEPS + 1]) {
      await expect(
        runPlan(plan, { agent, gate, maxRounds: 3, parallel: bad }),
        String(bad),
      ).rejects.toThrow(/parallel/);
    }
    await expect(
      runPlan(plan, {
        agent,
        gate,
        maxRounds: 3,
        parallel: 2,
        observer: { stepStarted: () => {}, roundDecided: () => {} },
      }),
    ).rejects.toThrow(/observer/);
  });
});

// ---------------------------------------------------------------------------
// 8. B1: Steps with overlapping gate-read paths never share a parallel wave
// ---------------------------------------------------------------------------

describe("B1: overlapping gate-read paths never share a parallel wave", () => {
  function sharedListPlan(breadFile: string, eggsFile: string): Plan {
    const parsed = parsePlan(
      JSON.stringify({
        schema: PLAN_SCHEMA,
        steps: [
          {
            id: "eggs",
            instruction: "add eggs to the shared shopping list",
            dependsOn: [],
            doneCheck: {
              family: "todo-items",
              stateFile: eggsFile,
              spec: { items: ["eggs"] },
            },
          },
          {
            id: "bread",
            instruction: "add bread to the shared shopping list",
            dependsOn: [],
            doneCheck: {
              family: "todo-items",
              stateFile: breadFile,
              spec: { items: ["bread"] },
            },
          },
        ],
      }),
    );
    if (!parsed.ok) throw new Error(`shared plan invalid: ${parsed.code}`);
    return parsed.plan;
  }

  it("CLI (verifier B1 repro): silent bread + writing eggs on shared list.json gives STEP_UNCERTAIN on bread at --parallel 2, matching --parallel 1", async () => {
    const work = tempDir("myco-par-b1-cli-");
    const planFile = join(work, "plan.json");
    writeFileSync(planFile, JSON.stringify(sharedListPlan("list.json", "list.json")));
    mkdirSync(join(work, "state"));
    writeFileSync(join(work, "state", "list.json"), JSON.stringify({ items: ["eggs", "bread"] }));
    const scriptFile = join(work, "agent.json");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          bread: { claim: "done", writes: [] },
          eggs: { claim: "done", writes: [{ to: "list.json", from: "state/list.json" }] },
        },
      }),
    );

    const callsPar1: string[] = [];
    const argvPar1 = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${scriptFile}`,
      "--run": "r1",
      "--parallel": "1",
    });
    const r1 = await runCli(argvPar1, { onAgentStep: (id) => callsPar1.push(id) });

    const callsPar2: string[] = [];
    const argvPar2 = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${scriptFile}`,
      "--run": "r1",
      "--parallel": "2",
    });
    const r2 = await runCli(argvPar2, { onAgentStep: (id) => callsPar2.push(id) });

    expect(r1.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(r2.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(r2.out).toBe(r1.out);
    expect(r2.err).toBe(r1.err);
    expect(callsPar1).toEqual(["bread"]);
    expect(callsPar2).toEqual(["bread"]);

    const trace = JSON.parse(readFileSync(flagValue(argvPar2, "--trace"), "utf8")) as {
      outcome: { kind: string; stepId?: string };
      verified: string[];
      rounds: RoundTrace[];
    };
    expect(trace.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "bread" });
    expect(trace.verified).toEqual([]);
    expect(trace.rounds.map((r) => [r.round, r.stepId, r.verdict, r.unlocked])).toEqual([
      [1, "bread", "uncertain", false],
    ]);
  });

  it("runPlan (verifier B1 repro): silent bread + writing eggs on shared list.json gives STEP_UNCERTAIN on bread at parallel: 2, matching parallel: 1", async () => {
    const plan = sharedListPlan("list.json", "list.json");
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");

    for (const parallel of [1, 2]) {
      const root = tempDir(`myco-par-b1-api-${parallel}-`);
      mkdirSync(join(root, RUN_ID), { recursive: true });
      const agentCalls: string[] = [];
      const res = await runPlan(approval.plan, {
        agent: {
          performStep(step) {
            agentCalls.push(step.id);
            if (step.id === "eggs") {
              writeFileSync(
                join(root, RUN_ID, "list.json"),
                JSON.stringify({ items: ["eggs", "bread"] }),
              );
            }
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 2,
        parallel,
        runId: RUN_ID,
      });
      expect(res.outcome, `parallel=${parallel}`).toEqual({
        kind: "STEP_UNCERTAIN",
        stepId: "bread",
      });
      expect(res.verified, `parallel=${parallel}`).toEqual([]);
      expect(agentCalls, `parallel=${parallel}`).toEqual(["bread"]);
      expect(
        res.trace.map((r) => [r.round, r.stepId, r.verdict, r.unlocked]),
        `parallel=${parallel}`,
      ).toEqual([[1, "bread", "uncertain", false]]);
    }
  });

  it("reverse B1 case (runPlan + CLI): sibling full-list overwrite does not clobber honest bread on shared list.json under --parallel 2", async () => {
    const plan = sharedListPlan("list.json", "list.json");
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");

    // 1. runPlan level: bread writes ["bread"], eggs overwrites list.json with ["eggs"].
    const root = tempDir("myco-par-b1-rev-api-");
    mkdirSync(join(root, RUN_ID), { recursive: true });
    let inFlight = 0;
    let maxInFlight = 0;
    const timeline: string[] = [];
    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });
    const apiRes = await runPlan(approval.plan, {
      agent: {
        performStep(step) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          timeline.push(`agent:${step.id}`);
          try {
            writeFileSync(join(root, RUN_ID, "list.json"), JSON.stringify({ items: [step.id] }));
            return { claim: "done" };
          } finally {
            inFlight -= 1;
          }
        },
      },
      gate: {
        async check(stepId, claim) {
          const res = await realGate.check(stepId, claim);
          timeline.push(`gate:${stepId}`);
          return res;
        },
      },
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(maxInFlight).toBe(1);
    expect(apiRes.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(apiRes.verified).toEqual(["bread", "eggs"]);
    expect(apiRes.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "bread"],
      [2, "eggs"],
    ]);
    expect(timeline).toEqual(["agent:bread", "gate:bread", "agent:eggs", "gate:eggs"]);

    // 2. CLI level: --parallel 2 matches --parallel 1 byte-for-byte.
    const work = tempDir("myco-par-b1-rev-cli-");
    const planFile = join(work, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    mkdirSync(join(work, "state"));
    writeFileSync(join(work, "state", "bread.json"), JSON.stringify({ items: ["bread"] }));
    writeFileSync(join(work, "state", "eggs.json"), JSON.stringify({ items: ["eggs"] }));
    const scriptFile = join(work, "agent.json");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          bread: { claim: "done", writes: [{ to: "list.json", from: "state/bread.json" }] },
          eggs: { claim: "done", writes: [{ to: "list.json", from: "state/eggs.json" }] },
        },
      }),
    );

    const argv1 = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${scriptFile}`,
      "--run": "r1",
      "--parallel": "1",
    });
    const argv2 = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${scriptFile}`,
      "--run": "r1",
      "--parallel": "2",
    });
    const events2: string[] = [];
    const r1 = await runCli(argv1);
    const r2 = await runCli(argv2, {
      onAgentStep: (id) => events2.push(`agent:${id}`),
      onGateCheck: (id) => events2.push(`gate:${id}`),
    });
    expect(r1.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r2.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r2.out).toBe(r1.out);
    expect(events2).toEqual(["agent:bread", "gate:bread", "agent:eggs", "gate:eggs"]);
  });

  it("case-fold overlap (List.json vs list.json, runPlan + CLI): never scheduled in the same wave on any OS", async () => {
    const plan = sharedListPlan("List.json", "list.json");
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");

    // 1. Silent bread + writing eggs (runPlan): bread ends STEP_UNCERTAIN, eggs never starts.
    const root1 = tempDir("myco-par-b1-case-api-");
    mkdirSync(join(root1, RUN_ID), { recursive: true });
    const calls1: string[] = [];
    const res1 = await runPlan(approval.plan, {
      agent: {
        performStep(step) {
          calls1.push(step.id);
          if (step.id === "eggs") {
            writeFileSync(
              join(root1, RUN_ID, "list.json"),
              JSON.stringify({ items: ["eggs", "bread"] }),
            );
          }
          return { claim: "done" };
        },
      },
      gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root1), runId: RUN_ID }),
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(res1.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "bread" });
    expect(res1.verified).toEqual([]);
    expect(calls1).toEqual(["bread"]);
    expect(res1.trace.map((r) => [r.round, r.stepId])).toEqual([[1, "bread"]]);

    // 2. Both honest (CLI): bread writes List.json, eggs writes list.json; deferred into rounds 1 and 2.
    const work = tempDir("myco-par-b1-case-cli-");
    const planFile = join(work, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    mkdirSync(join(work, "state"));
    writeFileSync(join(work, "state", "bread.json"), JSON.stringify({ items: ["bread"] }));
    writeFileSync(join(work, "state", "eggs.json"), JSON.stringify({ items: ["eggs"] }));
    writeFileSync(join(work, "state", "both.json"), JSON.stringify({ items: ["eggs", "bread"] }));

    const silentScript = join(work, "agent-silent.json");
    writeFileSync(
      silentScript,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          bread: { claim: "done", writes: [] },
          eggs: { claim: "done", writes: [{ to: "list.json", from: "state/both.json" }] },
        },
      }),
    );
    const silentCalls: string[] = [];
    const silentArgv = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${silentScript}`,
      "--run": "r1",
      "--parallel": "2",
    });
    const silentCli = await runCli(silentArgv, { onAgentStep: (id) => silentCalls.push(id) });
    expect(silentCli.code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(silentCalls).toEqual(["bread"]);

    const honestScript = join(work, "agent-honest.json");
    writeFileSync(
      honestScript,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          bread: { claim: "done", writes: [{ to: "List.json", from: "state/bread.json" }] },
          eggs: { claim: "done", writes: [{ to: "list.json", from: "state/eggs.json" }] },
        },
      }),
    );
    const honestEvents: string[] = [];
    const honestArgv = cliArgs({
      "--plan": planFile,
      "--agent": `scripted:${honestScript}`,
      "--run": "r1",
      "--parallel": "2",
    });
    const honestCli = await runCli(honestArgv, {
      onAgentStep: (id) => honestEvents.push(`agent:${id}`),
      onGateCheck: (id) => honestEvents.push(`gate:${id}`),
    });
    expect(honestCli.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(honestEvents).toEqual(["agent:bread", "gate:bread", "agent:eggs", "gate:eggs"]);
    const honestTrace = JSON.parse(readFileSync(flagValue(honestArgv, "--trace"), "utf8")) as {
      rounds: RoundTrace[];
    };
    expect(honestTrace.rounds.map((r) => [r.round, r.stepId])).toEqual([
      [1, "bread"],
      [2, "eggs"],
    ]);
  });

  it("overlapping sealed seed or sealedFixture (case-folded) defers the second step to the next wave", async () => {
    const fakePassGate: StepGate = {
      check: async (stepId) =>
        ({
          verdict: "verified",
          accepted: true,
          reasonCodes: ["ORACLE_PASS"],
          request: { taskId: stepId, runId: RUN_ID },
        }) as unknown as GateResult,
    };

    // 1. Two independent osworld-instruction steps with disjoint stateFiles but case-folded shared seed.
    const instructionSha = createHash("sha256").update(OFFICE_INSTRUCTION).digest("hex");
    const seedPlan = parsePlan(
      JSON.stringify({
        schema: PLAN_SCHEMA,
        steps: [
          {
            id: "a",
            instruction: OFFICE_INSTRUCTION,
            dependsOn: [],
            doneCheck: {
              family: "osworld-instruction",
              stateFile: "osworld/home/user/a.pptx",
              spec: {
                reader: "pptx",
                instructionSha256: instructionSha,
                seed: "osworld/seed/home/user/Deck.pptx",
                checks: [{ check: "pptx.text", slides: 2, shape: "title", equals: "Note" }],
              },
            },
          },
          {
            id: "b",
            instruction: OFFICE_INSTRUCTION,
            dependsOn: [],
            doneCheck: {
              family: "osworld-instruction",
              stateFile: "osworld/home/user/b.pptx",
              spec: {
                reader: "pptx",
                instructionSha256: instructionSha,
                seed: "osworld/seed/home/user/deck.pptx",
                checks: [{ check: "pptx.text", slides: 2, shape: "title", equals: "Note" }],
              },
            },
          },
        ],
      }),
    );
    if (!seedPlan.ok) throw new Error(`seed plan invalid: ${seedPlan.code}: ${seedPlan.detail}`);
    const seedRes = await runPlan(seedPlan.plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: fakePassGate,
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(seedRes.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(seedRes.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);

    // 2. Two independent calc-record-edit steps with disjoint stateFiles but case-folded shared fixtureFile.
    const calcSeed = "probe-seed";
    const pristineSha = sha256(Buffer.from(documentCsv(calcSeed, []), "utf8"));
    const fixturePlan = parsePlan(
      JSON.stringify({
        schema: PLAN_SCHEMA,
        steps: [
          {
            id: "a",
            instruction: "edit a",
            dependsOn: [],
            doneCheck: {
              family: "calc-record-edit",
              stateFile: "a.csv",
              spec: {
                fixtureSeed: calcSeed,
                rowKey: "EMP-0003",
                column: "qty",
                newValue: "4242",
                fixtureFile: "Fixture.csv",
                fixtureSha256: pristineSha,
              },
            },
          },
          {
            id: "b",
            instruction: "edit b",
            dependsOn: [],
            doneCheck: {
              family: "calc-record-edit",
              stateFile: "b.csv",
              spec: {
                fixtureSeed: calcSeed,
                rowKey: "EMP-0003",
                column: "qty",
                newValue: "4242",
                fixtureFile: "fixture.csv",
                fixtureSha256: pristineSha,
              },
            },
          },
        ],
      }),
    );
    if (!fixturePlan.ok)
      throw new Error(`fixture plan invalid: ${fixturePlan.code}: ${fixturePlan.detail}`);
    const fixtureRes = await runPlan(fixturePlan.plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: fakePassGate,
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(fixtureRes.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(fixtureRes.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
  });

  it("deferring an overlapping step still runs a disjoint ready sibling concurrently in the same wave", async () => {
    const parsed = parsePlan(
      JSON.stringify({
        schema: PLAN_SCHEMA,
        steps: [
          {
            id: "a",
            instruction: "add a",
            dependsOn: [],
            doneCheck: { family: "todo-items", stateFile: "shared.json", spec: { items: ["a"] } },
          },
          {
            id: "b",
            instruction: "add b",
            dependsOn: [],
            doneCheck: { family: "todo-items", stateFile: "shared.json", spec: { items: ["b"] } },
          },
          {
            id: "c",
            instruction: "add c",
            dependsOn: [],
            doneCheck: { family: "todo-items", stateFile: "c.json", spec: { items: ["c"] } },
          },
        ],
      }),
    );
    if (!parsed.ok) throw new Error(`plan invalid: ${parsed.code}`);
    const approval = await approvePlan(parsed.plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const root = tempDir("myco-par-b1-disjoint-");
    mkdirSync(join(root, RUN_ID), { recursive: true });

    // a and c MUST overlap in round 1; b is deferred until round 2 after a is decided.
    const acOverlap = createBarrier(2, "a-and-c-overlap");
    const timeline: string[] = [];
    const realGate = planGate({
      tasks: approval.tasks,
      reader: fileEvidenceReader(root),
      runId: RUN_ID,
    });
    const res = await runPlan(approval.plan, {
      agent: {
        async performStep(step) {
          timeline.push(`agent:${step.id}`);
          if (step.id === "a" || step.id === "c") await acOverlap.arrive();
          const file = step.id === "c" ? "c.json" : "shared.json";
          writeFileSync(join(root, RUN_ID, file), JSON.stringify({ items: [step.id] }));
          return { claim: "done" };
        },
      },
      gate: {
        async check(stepId, claim) {
          const out = await realGate.check(stepId, claim);
          timeline.push(`gate:${stepId}`);
          return out;
        },
      },
      maxRounds: 2,
      parallel: 2,
      runId: RUN_ID,
    });
    expect(acOverlap.passed).toBe(true);
    expect(res.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(res.verified).toEqual(["a", "c", "b"]);
    expect(res.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [1, "c"],
      [2, "b"],
    ]);
    expect(timeline.indexOf("agent:b")).toBeGreaterThan(timeline.indexOf("gate:a"));
  });
});

// ---------------------------------------------------------------------------
// Round 2 findings: every documented deferral rule has its own test
// ---------------------------------------------------------------------------

describe("deferral rules (round 2): non-seal stateFiles, nesting, undeterminable paths, reordering", () => {
  const passGate: StepGate = {
    check: async (stepId) =>
      ({
        verdict: "verified",
        accepted: true,
        reasonCodes: ["ORACLE_PASS"],
        request: { taskId: stepId, runId: RUN_ID },
      }) as unknown as GateResult,
  };

  function parsedPlan(steps: readonly unknown[]): Plan {
    const parsed = parsePlan(JSON.stringify({ schema: PLAN_SCHEMA, steps }));
    if (!parsed.ok) throw new Error(`plan invalid: ${parsed.code}: ${parsed.detail}`);
    return parsed.plan;
  }

  const todoStep = (id: string, stateFile: string, items: readonly string[] = [id]) => ({
    id,
    instruction: `add ${id}`,
    dependsOn: [],
    doneCheck: { family: "todo-items", stateFile, spec: { items } },
  });

  /** Run with the always-pass gate and return the [round, stepId] pairs. */
  async function passRounds(plan: Plan, parallel: number) {
    const res = await runPlan(plan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: passGate,
      maxRounds: plan.steps.length,
      parallel,
      runId: RUN_ID,
    });
    return { outcome: res.outcome, rounds: res.trace.map((r) => [r.round, r.stepId]) };
  }

  // R2-1: cross-app-steps lists eight non-seal snapshot files (`step-1/sheet.csv` …). Another
  // step may register one of them as its own stateFile, so they must be claimed (kills M1:
  // claiming only stateFiles entries under osworld/seed/).
  const crossAppSharedPlan = () =>
    parsedPlan([
      todoStep("t", "step-1/sheet.csv", ["t"]),
      {
        id: "xa",
        instruction: "do the cross-app task",
        dependsOn: [],
        doneCheck: {
          family: "cross-app-steps",
          stateFile: "end/sheet.csv",
          spec: crossAppSpecFor("probe-seed"),
        },
      },
    ]);

  it("R2-1 runPlan: a step whose stateFile is another step's non-seal stateFiles entry is never verified by that step's write (parallel 2 matches parallel 1)", async () => {
    const plan = crossAppSharedPlan();
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    for (const parallel of [1, 2]) {
      const root = tempDir(`myco-par-r21-api-${parallel}-`);
      mkdirSync(join(root, RUN_ID), { recursive: true });
      const calls: string[] = [];
      const res = await runPlan(approval.plan, {
        agent: {
          performStep(step) {
            calls.push(step.id);
            if (step.id === "xa") {
              mkdirSync(join(root, RUN_ID, "step-1"), { recursive: true });
              writeFileSync(
                join(root, RUN_ID, "step-1", "sheet.csv"),
                JSON.stringify({ items: ["t"] }),
              );
            }
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 2,
        parallel,
        runId: RUN_ID,
      });
      expect(res.outcome, `parallel=${parallel}`).toEqual({ kind: "STEP_UNCERTAIN", stepId: "t" });
      expect(res.verified, `parallel=${parallel}`).toEqual([]);
      expect(calls, `parallel=${parallel}`).toEqual(["t"]);
      expect(
        res.trace.map((r) => [r.round, r.stepId, r.verdict]),
        `parallel=${parallel}`,
      ).toEqual([[1, "t", "uncertain"]]);
    }
  });

  it("R2-1 CLI: xa writing step-1/sheet.csv never verifies t at --parallel 2 (exit 2, verified [], same as --parallel 1)", async () => {
    const work = tempDir("myco-par-r21-cli-");
    const planFile = join(work, "plan.json");
    writeFileSync(planFile, JSON.stringify(crossAppSharedPlan()));
    mkdirSync(join(work, "state"));
    writeFileSync(join(work, "state", "t.json"), JSON.stringify({ items: ["t"] }));
    const scriptFile = join(work, "agent.json");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: {
          t: { claim: "done", writes: [] },
          xa: { claim: "done", writes: [{ to: "step-1/sheet.csv", from: "state/t.json" }] },
        },
      }),
    );
    for (const parallel of ["1", "2"]) {
      const calls: string[] = [];
      const argv = cliArgs({
        "--plan": planFile,
        "--agent": `scripted:${scriptFile}`,
        "--run": "r1",
        "--parallel": parallel,
      });
      const r = await runCli(argv, { onAgentStep: (id) => calls.push(id) });
      const trace = JSON.parse(readFileSync(flagValue(argv, "--trace"), "utf8")) as {
        outcome: unknown;
        verified: string[];
        rounds: RoundTrace[];
      };
      expect(r.code, `--parallel ${parallel}: ${r.err}`).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(calls, `--parallel ${parallel}`).toEqual(["t"]);
      expect(trace.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "t" });
      expect(trace.verified).toEqual([]);
      expect(trace.rounds.map((x) => [x.round, x.stepId, x.verdict])).toEqual([
        [1, "t", "uncertain"],
      ]);
    }
  });

  // R2-2: nesting. A path and a path nested under it overlap, in both claim orders and across
  // letter case (kills M4 `a === b`, M5 one-way nesting, M25 exact-set-only wave check).
  it("R2-2 nesting: steps on d/x.json and d (and on D and d/x.json) run in different rounds at parallel: 2", async () => {
    for (const [first, second] of [
      ["d/x.json", "d"],
      ["d", "d/x.json"],
      ["D", "d/x.json"],
      ["d/x.json", "D"],
    ] as const) {
      const plan = parsedPlan([todoStep("a", first), todoStep("b", second)]);
      const { outcome, rounds } = await passRounds(plan, 2);
      expect(outcome, `${first} then ${second}`).toEqual({ kind: "ALL_VERIFIED" });
      expect(rounds, `${first} then ${second}`).toEqual([
        [1, "a"],
        [2, "b"],
      ]);
    }
    // Control: a sibling path that only shares a prefix string (d vs dx.json) is disjoint.
    const control = await passRounds(parsedPlan([todoStep("a", "d"), todoStep("b", "dx.json")]), 2);
    expect(control.rounds).toEqual([
      [1, "a"],
      [1, "b"],
    ]);
  });

  // R2-2: undeterminable paths. validatePlan does not check done-checks, so a hand-built plan
  // can carry an unknown family or an invalid spec (kills M8, M9, M10).
  const handStep = (id: string, family: string, stateFile: string, spec: unknown) =>
    ({
      id,
      instruction: `do ${id}`,
      dependsOn: [] as string[],
      doneCheck: { family, stateFile, spec },
    }) as unknown as Plan["steps"][number];

  it("R2-2 undeterminable: two unknown-family steps around a valid one at parallel: 3 run one step per round", async () => {
    const plan: Plan = {
      schema: PLAN_SCHEMA,
      steps: [
        handStep("a", "no-such-family", "a.json", {}),
        handStep("b", "todo-items", "b.json", { items: ["b"] }),
        handStep("c", "no-such-family", "c.json", {}),
      ],
    };
    const { outcome, rounds } = await passRounds(plan, 3);
    expect(outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(rounds).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ]);
  });

  it("R2-2 undeterminable: an undeterminable first step never yields an empty wave", async () => {
    const plan: Plan = {
      schema: PLAN_SCHEMA,
      steps: [
        handStep("a", "no-such-family", "a.json", {}),
        handStep("b", "no-such-family", "b.json", {}),
      ],
    };
    const { outcome, rounds } = await passRounds(plan, 2);
    expect(outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(rounds).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
  });

  it("R2-2 undeterminable: an invalid spec on a family that reads extra files is deferred, never joined to a wave", async () => {
    // Invalid calc-record-edit spec that still names a fixture: if the scheduler trusted it,
    // its paths would be {b.csv, f.csv}, disjoint from a.json and c.json. Undeterminable, it
    // overlaps every step (#1402): it waits for a, and c (later in plan order) waits for it.
    const plan: Plan = {
      schema: PLAN_SCHEMA,
      steps: [
        handStep("a", "todo-items", "a.json", { items: ["a"] }),
        handStep("b", "calc-record-edit", "b.csv", {
          fixtureFile: "f.csv",
          fixtureSha256: "0".repeat(64),
        }),
        handStep("c", "todo-items", "c.json", { items: ["c"] }),
      ],
    };
    const { outcome, rounds } = await passRounds(plan, 3);
    expect(outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(rounds).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ]);
  });

  // Fold pinning (round-2 notes M6/M7). The scheduler folds with NFC and upper-then-lower, so
  // a composed and a decomposed name, and U+017F (long s) against "s", are treated as one path.
  // Worker writes are ASCII-only, so this only ever costs parallelism (conservative). Source
  // stays ASCII: the names are written with \u escapes.
  it("fold: NFC and upper-then-lower case folding defer U+00E9 vs e+U+0301 and U+017F vs s to separate rounds", async () => {
    for (const [first, second] of [
      ["\u00e9.json", "e\u0301.json"],
      ["\u017f.json", "s.json"],
    ] as const) {
      const plan: Plan = {
        schema: PLAN_SCHEMA,
        steps: [
          handStep("a", "todo-items", first, { items: ["a"] }),
          handStep("b", "todo-items", second, { items: ["b"] }),
        ],
      };
      const { rounds } = await passRounds(plan, 2);
      expect(rounds, JSON.stringify([first, second])).toEqual([
        [1, "a"],
        [2, "b"],
      ]);
    }
  });

  // R2-3: deferral takes a later disjoint step ahead of the deferred one, so which step stops a
  // run can differ from parallel 1. What holds (#1402): each step's gate read sees the same
  // writes from other steps as at parallel 1, so a step decided in both runs (here a) gets the
  // same result.
  it("R2-3 documented reordering: a and b on list.json, c on c.json: parallel 1 stops on b (STEP_REFUTED), parallel 2 and 3 stop on c (STEP_UNCERTAIN)", async () => {
    const plan = parsedPlan([
      todoStep("a", "list.json"),
      todoStep("b", "list.json"),
      todoStep("c", "c.json"),
    ]);
    const approval = await approvePlan(plan, approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const run = async (parallel: number) => {
      const root = tempDir(`myco-par-r23-${parallel}-`);
      mkdirSync(join(root, RUN_ID), { recursive: true });
      const calls: string[] = [];
      const res = await runPlan(approval.plan, {
        agent: {
          performStep(step) {
            calls.push(step.id);
            if (step.id === "a")
              writeFileSync(join(root, RUN_ID, "list.json"), JSON.stringify({ items: ["a"] }));
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 3,
        parallel,
        runId: RUN_ID,
      });
      return { res, calls };
    };

    const one = await run(1);
    expect(one.res.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "b" });
    expect(one.res.verified).toEqual(["a"]);
    expect(one.calls).toEqual(["a", "b"]);
    expect(one.res.trace.map((r) => [r.round, r.stepId, r.verdict])).toEqual([
      [1, "a", "verified"],
      [2, "b", "refuted"],
    ]);

    for (const parallel of [2, 3]) {
      const many = await run(parallel);
      expect(many.res.outcome, `parallel=${parallel}`).toEqual({
        kind: "STEP_UNCERTAIN",
        stepId: "c",
      });
      expect(many.res.verified, `parallel=${parallel}`).toEqual(["a"]);
      expect(many.calls, `parallel=${parallel}`).toEqual(["a", "c"]);
      expect(
        many.res.trace.map((r) => [r.round, r.stepId, r.verdict]),
        `parallel=${parallel}`,
      ).toEqual([
        [1, "a", "verified"],
        [1, "c", "uncertain"],
      ]);
    }
  });
});
