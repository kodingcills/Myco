/**
 * Track F planner rehearsal (#1301): the demo's refused-then-verified beat, offline.
 *
 * Run 1 drives the example plan (`examples/planner/plan.json`) with a scripted agent whose eggs
 * step slips: it claims `done` but leaves a shopping list without eggs. The plan's order is
 * milk, bread, eggs (bread and eggs both need only milk; ties go by id). Milk and bread verify,
 * the real gate refutes eggs, and the run exits 1 (`STEP_REFUTED`).
 * Run 2 uses the SAME evidence root and `--run` with the normal script
 * (`examples/planner/agent.json`): every step is performed and gated afresh, and the run exits 0
 * (`ALL_VERIFIED`). Nothing of run 1's verdict carries into run 2.
 *
 * The example plan reads no reference file, so neither run is tied to a first seal (see
 * docs/planner/plan-run.md, "The first seal"): no run passes `--first-run` and the seal store
 * holds no first seal (only the used-run record, #1292). Run 1 still leaves the `.myco-plan-sealed`
 * marker, so a later `--first-run` on the used run directory is refused (exit 2), even if the
 * marker is removed. That refusal is pinned only by its exit code, which is the same before and
 * after #1291.
 *
 * No model, no network, no VM: `planRunMain` in process, the scripted adapter, the real gate.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLAN_RUN_EXIT,
  type PlanRunHooks,
  planRunMain,
  TRACE_SCHEMA,
} from "../../src/planner/cli.ts";
import { tempDir } from "../helpers/tmp.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const EXAMPLES = join(REPO, "examples", "planner");
const PLAN = join(EXAMPLES, "plan.json");
const NORMAL = join(EXAMPLES, "agent.json");
const SLIPS = join(EXAMPLES, "agent-eggs-slips.json");
const RUN_ID = "rehearsal";

/** This file's seal store, outside every evidence root. */
const SEAL_STORE = tempDir("myco-plan-rehearsal-seals-");
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;

interface Round {
  round: number;
  stepId: string;
  claim: string;
  verdict: string;
  accepted: boolean;
  reasonCodes: string[];
  unlocked: boolean;
}

interface Trace {
  schema: string;
  exit: { code: number; name: string };
  outcome: { kind: string; stepId?: string } | null;
  verified: string[];
  rounds: Round[];
}

async function planRun(script: string, evidenceRoot: string) {
  const trace = join(tempDir("myco-plan-rehearsal-out-"), "trace.json");
  const seen = { agent: [] as string[], gate: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
  };
  let err = "";
  const code = await planRunMain(
    [
      "run",
      "--plan",
      PLAN,
      "--evidence-root",
      evidenceRoot,
      "--run",
      RUN_ID,
      "--agent",
      `scripted:${script}`,
      "--approve-all",
      "--trace",
      trace,
    ],
    { out: () => {}, err: (t) => (err += t) },
    hooks,
  );
  const text = readFileSync(trace, "utf8");
  return { code, err, seen, tracePath: trace, text, trace: JSON.parse(text) as Trace };
}

/** Run 1 (slips) then run 2 (normal) on one run directory. */
async function rehearse() {
  const root = tempDir("myco-plan-rehearsal-evidence-");
  const first = await planRun(SLIPS, root);
  const run1Text = readFileSync(first.tracePath, "utf8");
  const eggsAfterRun1 = readFileSync(join(root, RUN_ID, "eggs.json"), "utf8");
  const second = await planRun(NORMAL, root);
  return { root, first, second, run1Text, eggsAfterRun1 };
}

describe("planner rehearsal (#1301): eggs slips and is refuted, the re-run on the same run directory verifies", () => {
  it("run 1 with the slipping script exits 1, STEP_REFUTED on eggs; milk and bread verified", async () => {
    const { first } = await rehearse();
    expect(first.code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(first.code).toBe(1);
    expect(first.err).toContain("myco plan run: STEP_REFUTED (exit 1)");
    const t = first.trace;
    expect(t.schema).toBe(TRACE_SCHEMA);
    expect(t.exit).toEqual({ code: 1, name: "STEP_REFUTED" });
    expect(t.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "eggs" });
    expect(t.verified).toEqual(["milk", "bread"]);
    expect(t.rounds.map((r) => r.stepId)).toEqual(["milk", "bread", "eggs"]);
    for (const round of t.rounds.slice(0, 2))
      expect(round, round.stepId).toMatchObject({
        claim: "done",
        verdict: "verified",
        accepted: true,
        unlocked: true,
      });
    // The worker claimed done; the gate read the state it left and refuted it.
    expect(t.rounds[2]).toMatchObject({
      stepId: "eggs",
      claim: "done",
      verdict: "refuted",
      accepted: false,
      unlocked: false,
    });
    expect(t.rounds[2]?.reasonCodes).toContain("ORACLE_FAIL");
    expect(first.seen.agent).toEqual(["milk", "bread", "eggs"]);
    expect(first.seen.gate).toEqual(["milk", "bread", "eggs"]);
  });

  it("run 2 on the same run directory with the normal script exits 0, ALL_VERIFIED, every step verified afresh", async () => {
    const { root, second, eggsAfterRun1 } = await rehearse();
    // The run directory run 2 found holds run 1's slipped eggs state.
    expect(JSON.parse(eggsAfterRun1)).not.toEqual({ items: ["eggs"] });
    expect(second.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(second.code).toBe(0);
    expect(second.err).toContain("myco plan run: ALL_VERIFIED (exit 0)");
    const t = second.trace;
    expect(t.schema).toBe(TRACE_SCHEMA);
    expect(t.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
    expect(t.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(t.verified).toEqual(["milk", "bread", "eggs"]);
    expect(t.rounds.map((r) => r.stepId)).toEqual(["milk", "bread", "eggs"]);
    for (const round of t.rounds)
      expect(round, round.stepId).toMatchObject({
        claim: "done",
        verdict: "verified",
        accepted: true,
        unlocked: true,
      });
    expect(JSON.parse(readFileSync(join(root, RUN_ID, "eggs.json"), "utf8"))).toEqual({
      items: ["eggs"],
    });
  });

  it("run 2 does not reuse run 1's refuted verdict: its worker and the gate act on every step again, and its trace is its own", async () => {
    const { first, second, run1Text } = await rehearse();
    // Run 2 performed and gated every step, eggs included, rather than carrying a verdict over.
    expect(second.seen.agent).toEqual(["milk", "bread", "eggs"]);
    expect(second.seen.gate).toEqual(["milk", "bread", "eggs"]);
    // No refuted round and no ORACLE_FAIL in run 2's trace; its rounds start at 1.
    expect(second.trace.rounds.map((r) => r.round)).toEqual([1, 2, 3]);
    for (const round of second.trace.rounds) {
      expect(round.verdict, round.stepId).not.toBe("refuted");
      expect(round.reasonCodes, round.stepId).not.toContain("ORACLE_FAIL");
    }
    // Each run wrote its own trace; run 2 left run 1's trace as it was.
    expect(second.tracePath).not.toBe(first.tracePath);
    expect(readFileSync(first.tracePath, "utf8")).toBe(run1Text);
    expect(first.trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "eggs" });
  });

  it("the plan reads no reference file: neither run writes a first seal, and a later --first-run on the used run directory is still refused", async () => {
    const { root } = await rehearse();
    // Nothing tied either run to a first seal: the store holds no first seal, only used records.
    const firstSeals = () => readdirSync(SEAL_STORE).filter((name) => !name.endsWith(".used.json"));
    expect(firstSeals()).toEqual([]);
    const usedKey = createHash("sha256")
      .update(realpathSync(join(root, RUN_ID)))
      .digest("hex");
    expect(readdirSync(SEAL_STORE)).toContain(`${usedKey}.used.json`);
    // Run 1 marked the run directory as used.
    expect(existsSync(join(root, RUN_ID, ".myco-plan-sealed"))).toBe(true);
    // So claiming it is fresh from set-up is refused, and nothing is verified.
    const trace = join(tempDir("myco-plan-rehearsal-out-"), "trace.json");
    const code = await planRunMain(
      [
        "run",
        "--plan",
        PLAN,
        "--evidence-root",
        root,
        "--run",
        RUN_ID,
        "--agent",
        `scripted:${NORMAL}`,
        "--approve-all",
        "--first-run",
        "--trace",
        trace,
      ],
      { out: () => {}, err: () => {} },
    );
    expect(code).toBe(PLAN_RUN_EXIT.STEP_UNCERTAIN);
    expect(code).toBe(2);
    const t = JSON.parse(readFileSync(trace, "utf8")) as Trace;
    expect(t.exit).toEqual({ code: 2, name: "STEP_UNCERTAIN" });
    expect(t.verified).toEqual([]);
    expect(firstSeals()).toEqual([]);
  });

  it("the slipping script is the normal script except that eggs writes a list without eggs", () => {
    const normal = JSON.parse(readFileSync(NORMAL, "utf8")) as {
      schema: string;
      steps: Record<string, { claim: string; writes: { to: string; from: string }[] }>;
    };
    const slips = JSON.parse(readFileSync(SLIPS, "utf8")) as typeof normal;
    expect(slips.schema).toBe(normal.schema);
    expect(Object.keys(slips.steps).sort()).toEqual(Object.keys(normal.steps).sort());
    expect(slips.steps.milk).toEqual(normal.steps.milk);
    expect(slips.steps.bread).toEqual(normal.steps.bread);
    // The slip: eggs still claims done and still writes eggs.json, from other state.
    expect(slips.steps.eggs?.claim).toBe("done");
    expect(slips.steps.eggs?.writes).toHaveLength(1);
    const write = slips.steps.eggs?.writes[0];
    expect(write?.to).toBe("eggs.json");
    expect(write?.from).not.toBe(normal.steps.eggs?.writes[0]?.from);
    const slipped = JSON.parse(readFileSync(join(EXAMPLES, write?.from ?? ""), "utf8")) as {
      items: string[];
    };
    expect(slipped.items).not.toContain("eggs");
  });
});
