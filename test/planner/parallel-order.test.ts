/**
 * #1402 (R3-1 of #1371): steps whose run-directory paths overlap keep their `--parallel 1` order
 * across waves, not only within one. The contract this file pins: for every plan and agent
 * script, a step's gate read sees the same writes from other steps at `--parallel n` as at
 * `--parallel 1`, so every step decided in both runs gets the same result (verified, refuted or
 * uncertain, with the same reason codes), and a run ends ALL_VERIFIED at one n exactly when it
 * does at every n. Which step stops a run that does not end ALL_VERIFIED may still differ.
 *
 * Real gate (`planGate` / `myco plan run`) over temp evidence roots; fakes only: no model call,
 * no network, no VM. The property test uses a fixed seed, so it is deterministic.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { fileEvidenceReader } from "../../src/gate/gate.ts";
import { isSafeRelative, loadAgentScript, scriptedAgent } from "../../src/planner/agents.ts";
import { PLAN_RUN_EXIT, planRunMain } from "../../src/planner/cli.ts";
import { PLAN_SCHEMA, type Plan, parsePlan } from "../../src/planner/plan.ts";
import {
  approvePlan,
  type DoneCheckApprover,
  planGate,
  type RoundTrace,
  type RunOutcome,
  runApprovedPlan,
  runPlan,
} from "../../src/planner/run.ts";
import { agentWriteProblem } from "../../src/planner/seal.ts";
import { tempDir } from "../helpers/tmp.ts";

const RUN_ID = "r1";

const SEAL_STORE = tempDir("myco-plan-order-seals-");
const previousStore = process.env.MYCO_PLANNER_SEAL_STORE;
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;
afterAll(() => {
  if (previousStore === undefined) delete process.env.MYCO_PLANNER_SEAL_STORE;
  else process.env.MYCO_PLANNER_SEAL_STORE = previousStore;
});

const approveAll: DoneCheckApprover = { review: () => ({ approved: true }) };

interface Trace {
  readonly outcome: RunOutcome | null;
  readonly verified: readonly string[];
  readonly rounds: readonly RoundTrace[];
}

function parsedPlan(steps: readonly unknown[]): Plan {
  const parsed = parsePlan(JSON.stringify({ schema: PLAN_SCHEMA, steps }));
  if (!parsed.ok) throw new Error(`plan invalid: ${parsed.code}: ${parsed.detail}`);
  return parsed.plan;
}

const todoStep = (
  id: string,
  stateFile: string,
  items: readonly string[],
  dependsOn: string[],
) => ({
  id,
  instruction: `add ${id}`,
  dependsOn,
  doneCheck: { family: "todo-items", stateFile, spec: { items } },
});

interface ScriptStep {
  readonly claim: string;
  readonly writes: readonly { readonly to: string; readonly from: string }[];
}

/**
 * Write the plan, the agent script and its fixtures into a fresh work dir. `fixtures` maps a
 * fixture name (relative to the script) to its text.
 */
function writeCase(
  plan: Plan,
  steps: Readonly<Record<string, ScriptStep>>,
  fixtures: Readonly<Record<string, string>>,
): { planFile: string; scriptFile: string } {
  const work = tempDir("myco-plan-order-case-");
  const planFile = join(work, "plan.json");
  writeFileSync(planFile, JSON.stringify(plan));
  for (const [name, text] of Object.entries(fixtures)) {
    mkdirSync(join(work, name, ".."), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  const scriptFile = join(work, "agent.json");
  writeFileSync(scriptFile, JSON.stringify({ schema: "myco.planner.agent-script/1", steps }));
  return { planFile, scriptFile };
}

/**
 * Run `myco plan run` in-process with a fresh evidence root. `seed` files are put in the run
 * directory first. Returns the exit code, the trace, and the steps the agent was asked to do.
 */
async function runCliCase(
  files: { planFile: string; scriptFile: string },
  parallel: number,
  seed: Readonly<Record<string, string>> = {},
) {
  const root = tempDir("myco-plan-order-ev-");
  mkdirSync(join(root, RUN_ID), { recursive: true });
  for (const [name, text] of Object.entries(seed)) writeFileSync(join(root, RUN_ID, name), text);
  const traceFile = join(tempDir("myco-plan-order-out-"), "trace.json");
  const argv = [
    "run",
    "--plan",
    files.planFile,
    "--evidence-root",
    root,
    "--run",
    RUN_ID,
    "--agent",
    `scripted:${files.scriptFile}`,
    "--approve-all",
    "--trace",
    traceFile,
    "--parallel",
    String(parallel),
  ];
  const calls: string[] = [];
  let err = "";
  const code = await planRunMain(
    argv,
    { out: () => {}, err: (t) => (err += t) },
    { onAgentStep: (id) => calls.push(id) },
  );
  const trace = JSON.parse(readFileSync(traceFile, "utf8")) as Trace;
  return { code, err, trace, calls };
}

const rows = (trace: Pick<Trace, "rounds">) =>
  trace.rounds.map((r) => [r.round, r.stepId, r.verdict, r.reasonCodes[0]]);

// ---------------------------------------------------------------------------
// R3-1 repro 1: plain todo-items, no deferral involved
// ---------------------------------------------------------------------------

/** a; b depends on a and is on s.json; c has no dependencies and is on s.json. */
const repro1Plan = () =>
  parsedPlan([
    todoStep("a", "a.json", ["a"], []),
    todoStep("b", "s.json", ["b"], ["a"]),
    todoStep("c", "s.json", ["c"], []),
  ]);

describe("R3-1 repro 1: a step on a shared file is never verified by a later step's write in an earlier wave", () => {
  it("runPlan: b writes nothing, c writes s.json; parallel 2 and 3 stop STEP_UNCERTAIN on b, as parallel 1 does", async () => {
    const approval = await approvePlan(repro1Plan(), approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const results = [];
    for (const parallel of [1, 2, 3]) {
      const root = tempDir(`myco-plan-order-r1-api-${parallel}-`);
      mkdirSync(join(root, RUN_ID), { recursive: true });
      const calls: string[] = [];
      const res = await runPlan(approval.plan, {
        agent: {
          performStep(step) {
            calls.push(step.id);
            if (step.id === "a")
              writeFileSync(join(root, RUN_ID, "a.json"), JSON.stringify({ items: ["a"] }));
            if (step.id === "c")
              writeFileSync(join(root, RUN_ID, "s.json"), JSON.stringify({ items: ["b", "c"] }));
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 3,
        parallel,
        runId: RUN_ID,
      });
      results.push({ parallel, res, calls });
    }
    for (const { parallel, res, calls } of results) {
      const at = `parallel=${parallel}`;
      expect(res.outcome, at).toEqual({ kind: "STEP_UNCERTAIN", stepId: "b" });
      expect(res.verified, at).toEqual(["a"]);
      // c is never started before b is decided: b reads s.json as parallel 1 leaves it.
      expect(calls, at).toEqual(["a", "b"]);
      expect(rows({ rounds: res.trace }), at).toEqual([
        [1, "a", "verified", "ORACLE_PASS"],
        [2, "b", "uncertain", "STATE_MISSING"],
      ]);
    }
  });

  it("CLI: --parallel 2 and 3 exit 2 (STEP_UNCERTAIN on b, verified [a]) with the same trace as --parallel 1", async () => {
    const files = writeCase(
      repro1Plan(),
      {
        a: { claim: "done", writes: [{ to: "a.json", from: "state/a.json" }] },
        b: { claim: "done", writes: [] },
        c: { claim: "done", writes: [{ to: "s.json", from: "state/s.json" }] },
      },
      {
        "state/a.json": JSON.stringify({ items: ["a"] }),
        "state/s.json": JSON.stringify({ items: ["b", "c"] }),
      },
    );
    const one = await runCliCase(files, 1);
    expect(one.code, one.err).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(one.trace.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "b" });
    expect(one.trace.verified).toEqual(["a"]);
    expect(rows(one.trace)).toEqual([
      [1, "a", "verified", "ORACLE_PASS"],
      [2, "b", "uncertain", "STATE_MISSING"],
    ]);
    for (const parallel of [2, 3]) {
      const many = await runCliCase(files, parallel);
      const at = `--parallel ${parallel}`;
      expect(many.code, `${at}: ${many.err}`).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(many.calls, at).toEqual(["a", "b"]);
      expect(many.trace, at).toEqual(one.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// R3-1 repro 2: through deferral, three calc-record-edit steps
// ---------------------------------------------------------------------------

const CALC_SEED = "probe-seed";
const EDIT = { rowKey: "EMP-0003", column: "qty", newValue: "4242" } as const;
const PRISTINE = documentCsv(CALC_SEED, []);
const EDITED = documentCsv(CALC_SEED, [EDIT]);

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * p on p.csv with fixture fx.csv; x on s.csv with fixture fx.csv; y on s.csv with fixture
 * fy.csv. x is deferred behind p (shared fixture); y overlaps only x.
 */
function repro2Plan(): Plan {
  const fixtureSha256 = sha256Hex(PRISTINE);
  const calcStep = (id: string, stateFile: string, fixtureFile: string) => ({
    id,
    instruction: `edit ${id}`,
    dependsOn: [],
    doneCheck: {
      family: "calc-record-edit",
      stateFile,
      spec: { fixtureSeed: CALC_SEED, ...EDIT, fixtureFile, fixtureSha256 },
    },
  });
  return parsedPlan([
    calcStep("p", "p.csv", "fx.csv"),
    calcStep("x", "s.csv", "fx.csv"),
    calcStep("y", "s.csv", "fy.csv"),
  ]);
}

describe("R3-1 repro 2: deferral never lets a step that overlaps only the deferred one run ahead of it", () => {
  it("runPlan: x writes nothing; parallel 2 and 3 stop STEP_UNCERTAIN on x, as parallel 1 does", async () => {
    const approval = await approvePlan(repro2Plan(), approveAll);
    if (!approval.ok) throw new Error("approval failed");
    for (const parallel of [1, 2, 3]) {
      const root = tempDir(`myco-plan-order-r2-api-${parallel}-`);
      const dir = join(root, RUN_ID);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fx.csv"), PRISTINE);
      writeFileSync(join(dir, "fy.csv"), PRISTINE);
      const calls: string[] = [];
      const res = await runPlan(approval.plan, {
        agent: {
          performStep(step) {
            calls.push(step.id);
            if (step.id === "p") writeFileSync(join(dir, "p.csv"), EDITED);
            if (step.id === "y") writeFileSync(join(dir, "s.csv"), EDITED);
            return { claim: "done" };
          },
        },
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 3,
        parallel,
        runId: RUN_ID,
      });
      const at = `parallel=${parallel}`;
      expect(res.outcome, at).toEqual({ kind: "STEP_UNCERTAIN", stepId: "x" });
      expect(res.verified, at).toEqual(["p"]);
      expect(calls, at).toEqual(["p", "x"]);
      expect(rows({ rounds: res.trace }), at).toEqual([
        [1, "p", "verified", "ORACLE_PASS"],
        [2, "x", "uncertain", "STATE_MISSING"],
      ]);
    }
  });

  it("CLI: --parallel 2 and 3 exit 2 (STEP_UNCERTAIN on x) with the same trace as --parallel 1", async () => {
    const files = writeCase(
      repro2Plan(),
      {
        p: { claim: "done", writes: [{ to: "p.csv", from: "state/edited.csv" }] },
        x: { claim: "done", writes: [] },
        y: { claim: "done", writes: [{ to: "s.csv", from: "state/edited.csv" }] },
      },
      { "state/edited.csv": EDITED },
    );
    const seed = { "fx.csv": PRISTINE, "fy.csv": PRISTINE };
    const one = await runCliCase(files, 1, seed);
    expect(one.code, one.err).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(one.trace.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "x" });
    expect(rows(one.trace)).toEqual([
      [1, "p", "verified", "ORACLE_PASS"],
      [2, "x", "uncertain", "STATE_MISSING"],
    ]);
    for (const parallel of [2, 3]) {
      const many = await runCliCase(files, parallel, seed);
      const at = `--parallel ${parallel}`;
      expect(many.code, `${at}: ${many.err}`).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
      expect(many.calls, at).toEqual(["p", "x"]);
      expect(many.trace, at).toEqual(one.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// A worker write nested under another step's file (a path no step registers)
// ---------------------------------------------------------------------------

describe("a scripted write to an unregistered path nested under another step's file is ordered too", () => {
  // w (no dependencies) writes its own w.json and the unregistered s.json/n.json, which makes
  // s.json a directory. r depends on q and is on s.json, earlier than w in plan order. At
  // parallel 1, r writes s.json first (verified) and w's nested write then fails (AGENT_FAILED).
  // If w ran in round 1 at parallel 2, r's own write would fail instead and w would be verified.
  const plan = () =>
    parsedPlan([
      todoStep("q", "q.json", ["q"], []),
      todoStep("r", "s.json", ["r"], ["q"]),
      todoStep("w", "w.json", ["w"], []),
    ]);
  const script = {
    q: { claim: "done", writes: [{ to: "q.json", from: "state/q.json" }] },
    r: { claim: "done", writes: [{ to: "s.json", from: "state/r.json" }] },
    w: {
      claim: "done",
      writes: [
        { to: "w.json", from: "state/w.json" },
        { to: "s.json/n.json", from: "state/w.json" },
      ],
    },
  };
  const fixtures = {
    "state/q.json": JSON.stringify({ items: ["q"] }),
    "state/r.json": JSON.stringify({ items: ["r"] }),
    "state/w.json": JSON.stringify({ items: ["w"] }),
  };

  it("CLI: --parallel 2 and 3 end AGENT_FAILED on w with q and r verified, as --parallel 1 does", async () => {
    const files = writeCase(plan(), script, fixtures);
    const one = await runCliCase(files, 1);
    expect(one.code, one.err).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(one.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "w" });
    expect(one.trace.verified).toEqual(["q", "r"]);
    for (const parallel of [2, 3]) {
      const many = await runCliCase(files, parallel);
      const at = `--parallel ${parallel}`;
      expect(many.code, `${at}: ${many.err}`).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(many.trace.outcome, at).toEqual({ kind: "AGENT_FAILED", stepId: "w" });
      expect(many.trace.verified, at).toEqual(["q", "r"]);
      expect(many.calls.indexOf("w"), at).toBeGreaterThan(many.calls.indexOf("r"));
    }
  });

  it("runPlan: writeTargets from the scripted agent order w after r; without them only registered paths are ordered", async () => {
    const files = writeCase(plan(), script, fixtures);
    const approval = await approvePlan(plan(), approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const loaded = loadAgentScript(files.scriptFile);
    const guard = (stepId: string, to: string) => agentWriteProblem(approval.tasks, stepId, to);
    const run = async (parallel: number, declare: boolean) => {
      const root = tempDir("myco-plan-order-nested-api-");
      mkdirSync(join(root, RUN_ID), { recursive: true });
      const agent = scriptedAgent(loaded, root, RUN_ID, { guard });
      return {
        agent,
        res: await runPlan(approval.plan, {
          agent,
          gate: planGate({
            tasks: approval.tasks,
            reader: fileEvidenceReader(root),
            runId: RUN_ID,
          }),
          maxRounds: 3,
          parallel,
          runId: RUN_ID,
          ...(declare
            ? {
                writeTargets: (stepId: string) =>
                  (loaded.get(stepId)?.writes ?? []).map((w) => w.to),
              }
            : {}),
        }),
      };
    };
    const one = await run(1, true);
    expect(one.res.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "w" });
    expect(one.res.verified).toEqual(["q", "r"]);
    const declared = await run(2, true);
    expect(declared.res.outcome).toEqual(one.res.outcome);
    expect(declared.res.verified).toEqual(one.res.verified);
    expect(declared.res.trace).toEqual(one.res.trace);
    // Without the declaration the scheduler knows only registered paths: w and r are disjoint,
    // w runs in round 1 and r's own write then fails. This is why the CLI passes writeTargets.
    const undeclared = await run(2, false);
    expect(undeclared.res.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "r" });
  });
});

describe("writeTargets fails closed", () => {
  const passGate = {
    check: async (stepId: string) =>
      ({
        verdict: "verified",
        accepted: true,
        reasonCodes: ["ORACLE_PASS"],
        request: { taskId: stepId, runId: RUN_ID },
      }) as unknown as Awaited<ReturnType<ReturnType<typeof planGate>["check"]>>,
  };
  const plan = () =>
    parsedPlan([
      todoStep("a", "a.json", ["a"], []),
      todoStep("b", "b.json", ["b"], []),
      todoStep("c", "c.json", ["c"], []),
    ]);
  const roundsWith = async (writeTargets: (stepId: string) => readonly string[]) => {
    const res = await runPlan(plan(), {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: passGate,
      maxRounds: 3,
      parallel: 3,
      runId: RUN_ID,
      writeTargets,
    });
    expect(res.outcome).toEqual({ kind: "ALL_VERIFIED" });
    return res.trace.map((r) => [r.round, r.stepId]);
  };

  it("a declaration that throws or is not a list of strings makes that step overlap every step", async () => {
    // Control: disjoint declarations keep all three in round 1.
    expect(await roundsWith((id) => [`${id}-out.json`])).toEqual([
      [1, "a"],
      [1, "b"],
      [1, "c"],
    ]);
    // A declared write onto another step's file orders the two like a shared state file.
    expect(await roundsWith((id) => (id === "c" ? ["A.json"] : []))).toEqual([
      [1, "a"],
      [1, "b"],
      [2, "c"],
    ]);
    const bad: Array<(id: string) => readonly string[]> = [
      (id) => {
        if (id === "b") throw new Error("no declaration");
        return [];
      },
      (id) => (id === "b" ? ("b.json" as unknown as readonly string[]) : []),
      (id) => (id === "b" ? ([7] as unknown as readonly string[]) : []),
    ];
    for (const writeTargets of bad)
      expect(await roundsWith(writeTargets)).toEqual([
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ]);
  });

  // Round-1 note N1 (#1405): a string that is not a safe relative path could name a's file
  // without matching it as written, so it fails closed like a throw. Each spelling below names
  // a.json (or the run directory); without the check it ordered nothing: [1,a] [1,b] [1,c].
  it("a declared target that is not a safe relative path makes that step overlap every step", async () => {
    for (const target of ["./a.json", "sub/../a.json", "a.json/", "/a.json", "", ".", "a.json//"])
      expect(
        await roundsWith((id) => (id === "b" ? [target] : [])),
        JSON.stringify(target),
      ).toEqual([
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ]);
    // Control: a safe target that names a.json in another case still orders b after a only.
    expect(await roundsWith((id) => (id === "b" ? ["A.JSON"] : []))).toEqual([
      [1, "a"],
      [1, "c"],
      [2, "b"],
    ]);
  });

  // Round-1 R1-1 (#1405): with writeTargets given, an undeterminable step still overlaps every
  // step. Every R2-2 undeterminable test in parallel.test.ts runs without writeTargets, so the
  // `read === null ||` half of stepPaths was unpinned (kills O16 and O16b).
  it("R1-1: the R2-2 invalid-spec step stays undeterminable when writeTargets is given", async () => {
    const handStep = (id: string, family: string, stateFile: string, spec: unknown) =>
      ({
        id,
        instruction: `do ${id}`,
        dependsOn: [] as string[],
        doneCheck: { family, stateFile, spec },
      }) as unknown as Plan["steps"][number];
    // Invalid calc-record-edit spec that still names a fixture: trusted, its paths would be
    // {b.csv, f.csv} (plus nothing declared), disjoint from a.json and c.json.
    const invalidSpecPlan: Plan = {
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
    const res = await runPlan(invalidSpecPlan, {
      agent: { performStep: () => ({ claim: "done" }) },
      gate: passGate,
      maxRounds: 3,
      parallel: 3,
      runId: RUN_ID,
      writeTargets: () => [],
    });
    expect(res.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(res.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ]);
  });

  // Round-1 R1-2 (#1405): runApprovedPlan forwards writeTargets to runPlan (kills O13). b
  // declares a write nested under a's file, so b must wait for a; dropped, both share round 1.
  it("R1-2: runApprovedPlan passes writeTargets through, so a declared nested write orders b after a", async () => {
    const result = await runApprovedPlan(
      parsedPlan([todoStep("a", "a.json", ["a"], []), todoStep("b", "b.json", ["b"], [])]),
      {
        approver: approveAll,
        agent: { performStep: () => ({ claim: "done" }) },
        makeGate: () => passGate,
        maxRounds: 3,
        parallel: 2,
        runId: RUN_ID,
        writeTargets: (id) => (id === "b" ? ["a.json/n.json"] : []),
      },
    );
    if (!result.approved) throw new Error("approval failed");
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
  });

  // Round-2 note N-b (#1405): `isSafeTarget` in run.ts restates `isSafeRelative` in agents.ts
  // (an import would be a cycle). Tie the two together: over the same strings, a target is taken
  // as a plain path exactly when `isSafeRelative` accepts it, and fails closed otherwise. None of
  // the safe ones overlaps a.json or c.json, so taken as given they keep all three in round 1.
  it("a declared target fails closed exactly when isSafeRelative refuses it", async () => {
    const targets = [
      "x.json",
      "d/x.json",
      "X-1_y.z",
      "x".repeat(128),
      "x".repeat(129),
      "-x.json",
      "_x.json",
      ".x",
      "x..y.json",
      "..",
      "d//x.json",
      "x/",
      "/x",
      "",
      "x y",
      "x\\y",
      "é.json",
    ];
    const parallelRounds = [
      [1, "a"],
      [1, "b"],
      [1, "c"],
    ];
    const failClosedRounds = [
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ];
    const seen = new Set<boolean>();
    for (const target of targets) {
      const safe = isSafeRelative(target);
      seen.add(safe);
      expect(
        await roundsWith((id) => (id === "b" ? [target] : [])),
        JSON.stringify(target),
      ).toEqual(safe ? parallelRounds : failClosedRounds);
    }
    expect([...seen].sort()).toEqual([false, true]);
  });

  // Round-2 note N-a (#1405): `writeTargets` is unused with `parallel === 1`. A declaration that
  // would throw is never called, and the run is the same as with no declaration at all.
  it("parallel 1 never calls writeTargets", async () => {
    const calls: string[] = [];
    const run = (writeTargets?: (stepId: string) => readonly string[]) =>
      runPlan(plan(), {
        agent: { performStep: () => ({ claim: "done" }) },
        gate: passGate,
        maxRounds: 3,
        parallel: 1,
        runId: RUN_ID,
        ...(writeTargets === undefined ? {} : { writeTargets }),
      });
    const declared = await run((id) => {
      calls.push(id);
      throw new Error("writeTargets called at parallel 1");
    });
    expect(calls).toEqual([]);
    const plain = await run();
    expect(declared.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(declared.trace).toEqual(plain.trace);
    expect(declared.trace.map((r) => [r.round, r.stepId])).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// R2-1 (#1405): a deferred step's declared write targets hold later steps
// ---------------------------------------------------------------------------

describe("R2-1: a ready step passed over for an earlier overlapping step still holds its declared write targets", () => {
  // a and b share s.json, so b is deferred behind a. b also writes c.json/n.json, nested under
  // c's file. c is later in plan order and overlaps only b's declared target. At parallel 1, a
  // and b are verified and c's write to c.json then fails (c.json is a directory): AGENT_FAILED
  // on c. If the deferred b held only its registered s.json (P36) or only its first path (P29),
  // c would join round 1, be verified, and b's nested write would fail instead.
  const plan = () =>
    parsedPlan([
      todoStep("a", "s.json", ["a"], []),
      todoStep("b", "s.json", ["a"], []),
      todoStep("c", "c.json", ["a"], []),
    ]);
  const script = {
    a: { claim: "done", writes: [{ to: "s.json", from: "state/s.json" }] },
    b: {
      claim: "done",
      writes: [
        { to: "s.json", from: "state/s.json" },
        { to: "c.json/n.json", from: "state/s.json" },
      ],
    },
    c: { claim: "done", writes: [{ to: "c.json", from: "state/s.json" }] },
  };
  const fixtures = { "state/s.json": JSON.stringify({ items: ["a"] }) };
  const pairs = (trace: readonly RoundTrace[]) => trace.map((r) => [r.round, r.stepId]);

  it("CLI: --parallel 2 and 3 end AGENT_FAILED on c with [a, b] verified, as --parallel 1 does", async () => {
    const files = writeCase(plan(), script, fixtures);
    const one = await runCliCase(files, 1);
    expect(one.code, one.err).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(one.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "c" });
    expect(one.trace.verified).toEqual(["a", "b"]);
    expect(pairs(one.trace.rounds)).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    for (const parallel of [2, 3]) {
      const many = await runCliCase(files, parallel);
      const at = `--parallel ${parallel}`;
      expect(many.code, `${at}: ${many.err}`).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(many.trace, at).toEqual(one.trace);
      expect(many.calls, at).toEqual(["a", "b", "c"]);
    }
  });

  it("runPlan with writeTargets: parallel 2 and 3 match parallel 1 (c waits for the deferred b)", async () => {
    const files = writeCase(plan(), script, fixtures);
    const approval = await approvePlan(plan(), approveAll);
    if (!approval.ok) throw new Error("approval failed");
    const loaded = loadAgentScript(files.scriptFile);
    const guard = (stepId: string, to: string) => agentWriteProblem(approval.tasks, stepId, to);
    const run = async (parallel: number) => {
      const root = tempDir(`myco-plan-order-deferred-api-${parallel}-`);
      mkdirSync(join(root, RUN_ID), { recursive: true });
      return runPlan(approval.plan, {
        agent: scriptedAgent(loaded, root, RUN_ID, { guard }),
        gate: planGate({ tasks: approval.tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
        maxRounds: 3,
        parallel,
        runId: RUN_ID,
        writeTargets: (stepId: string) => (loaded.get(stepId)?.writes ?? []).map((w) => w.to),
      });
    };
    const one = await run(1);
    expect(one.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "c" });
    expect(one.verified).toEqual(["a", "b"]);
    expect(pairs(one.trace)).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    for (const parallel of [2, 3]) {
      const many = await run(parallel);
      const at = `parallel=${parallel}`;
      expect(many.outcome, at).toEqual(one.outcome);
      expect(many.verified, at).toEqual(one.verified);
      expect(many.trace, at).toEqual(one.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// Property: generated small plans, --parallel 1 against --parallel 2 and 3
// ---------------------------------------------------------------------------

/** mulberry32: a small fixed-seed PRNG, so the generated plans are the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Registered state files: shared names, and a file and a directory of the same name. */
const STATE_FILES = ["s.json", "t.json", "u.json", "d", "d/x.json"] as const;
/** Extra write targets no step registers: plain, and nested under a registered name. */
const LOOSE_TARGETS = ["junk.json", "s.json/n.json", "d/y.json", "t.json/n.json"] as const;
/** What a write puts down: a todo store with these items, or bytes that do not parse. */
const CONTENTS = {
  "state/none.json": JSON.stringify({ items: [] }),
  "state/a.json": JSON.stringify({ items: ["a"] }),
  "state/b.json": JSON.stringify({ items: ["b"] }),
  "state/ab.json": JSON.stringify({ items: ["a", "b"] }),
  "state/bad.json": "not json",
} as const;
const ITEM_SETS = [["a"], ["b"], ["a", "b"]] as const;

interface GeneratedCase {
  readonly plan: Plan;
  readonly script: Record<string, ScriptStep>;
}

function generateCase(next: () => number): GeneratedCase {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const count = 2 + Math.floor(next() * 5); // 2..6 steps
  const ids = Array.from({ length: count }, (_, i) => `s${i}`);
  const steps = ids.map((id, i) => ({
    ...todoStep(
      id,
      pick(STATE_FILES),
      pick(ITEM_SETS),
      ids.slice(0, i).filter(() => next() < 0.35),
    ),
  }));
  // List the steps in a shuffled order: the scheduler must follow validatePlan's order, not
  // the listing.
  for (let i = steps.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [steps[i], steps[j]] = [steps[j] as (typeof steps)[number], steps[i] as (typeof steps)[number]];
  }
  // Most steps are honest (they write their own file with both items, which meets any spec), so
  // runs get past their first steps; some are silent (they write nothing and rely on what is
  // on disk), and some write other steps' files, loose paths or other contents.
  const script: Record<string, ScriptStep> = {};
  for (const step of steps) {
    const kind = next();
    if (kind < 0.03) continue; // no script entry: the agent fails on this step
    if (kind < 0.3) {
      script[step.id] = { claim: "done", writes: [] }; // silent
      continue;
    }
    const writes: { to: string; from: string }[] = [];
    if (next() < 0.75) writes.push({ to: step.doneCheck.stateFile, from: "state/ab.json" });
    if (next() < 0.5) {
      const to = next() < 0.6 ? pick(STATE_FILES) : pick(LOOSE_TARGETS);
      if (!writes.some((x) => x.to === to)) writes.push({ to, from: pick(Object.keys(CONTENTS)) });
    }
    script[step.id] = { claim: "done", writes };
  }
  return { plan: parsedPlan(steps), script };
}

/** Each step's observable result in one run: its trace entry, or that its agent failed. */
function perStep(trace: Trace): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of trace.rounds)
    out.set(
      r.stepId,
      JSON.stringify([r.verdict, r.accepted, r.unlocked, r.claim, [...r.reasonCodes]]),
    );
  if (trace.outcome?.kind === "AGENT_FAILED") out.set(trace.outcome.stepId, "agent-failed");
  return out;
}

const PLANS = 400;
const SEED = 1402;

describe("property: --parallel 2 and 3 agree with --parallel 1 on every step both decide", () => {
  it(`${PLANS} generated plans (seed ${SEED}, 2..6 steps, shared and nested state files, random writes)`, async () => {
    const next = prng(SEED);
    const problems: string[] = [];
    let flipped = 0;
    for (let n = 0; n < PLANS; n += 1) {
      const generated = generateCase(next);
      const files = writeCase(generated.plan, generated.script, CONTENTS);
      const one = await runCliCase(files, 1);
      const base = perStep(one.trace);
      for (const parallel of [2, 3]) {
        const many = await runCliCase(files, parallel);
        const other = perStep(many.trace);
        const where = `plan #${n} --parallel ${parallel}: ${JSON.stringify(generated)}`;
        for (const [stepId, result] of base) {
          const seen = other.get(stepId);
          if (seen !== undefined && seen !== result)
            problems.push(
              `${where}\n  ${stepId}: parallel 1 ${result}, parallel ${parallel} ${seen}`,
            );
        }
        const allOne = one.trace.outcome?.kind === "ALL_VERIFIED";
        const allMany = many.trace.outcome?.kind === "ALL_VERIFIED";
        if (allOne !== allMany) problems.push(`${where}\n  outcome: ${one.code} vs ${many.code}`);
        if (
          allOne &&
          allMany &&
          [...one.trace.verified].sort().join() !== [...many.trace.verified].sort().join()
        )
          problems.push(`${where}\n  verified sets differ`);
        if (one.code !== many.code) flipped += 1;
      }
    }
    expect(problems.slice(0, 3)).toEqual([]);
    // The generator reaches the interesting cases: some runs stop on a different step (the
    // documented difference), so the plans are not all trivially sequential.
    expect(flipped).toBeGreaterThan(0);
  }, 120_000);
});
