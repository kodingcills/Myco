/**
 * Track V planner slice 2 (#1224): the gated plan runner and the operator-approval seam.
 * Every done-check is decided by the real gate (`createGate` + `fileEvidenceReader`) against
 * a scripted mock agent. No model call and no measurement.
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import { fileEvidenceReader, type TaskRegistry } from "../../src/gate/gate.ts";
import { PLAN_SCHEMA, type Plan, parsePlan, type Step } from "../../src/planner/plan.ts";
import {
  type ApprovalDecision,
  approvePlan,
  type DoneCheckApprover,
  type DoneCheckProposal,
  GATE_ADAPTER_THREW,
  GATE_RESULT_WRONG_RUN,
  GATE_RESULT_WRONG_STEP,
  HARNESS_FAULT_UNKNOWN,
  PlanHarnessFault,
  planGate,
  type RoundTrace,
  runApprovedPlan,
  runPlan,
  type StepGate,
} from "../../src/planner/run.ts";
import { tempRoot, writeState } from "../gate/helpers.ts";
import { type MockAction, scriptedAgent } from "./mock-agent.ts";

const RUN_ID = "run-1";
const DIAMOND_ORDER = ["root", "m-right", "z-left", "sink"];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const stateFile = (id: string) => `${id}.json`;
const itemsFor = (id: string) => [`item-${id}`];

/** The diamond as a model would emit it: root -> {z-left, m-right} -> sink, todo-items checks. */
function diamondJson(): string {
  const step = (id: string, dependsOn: string[]) => ({
    id,
    instruction: `add ${itemsFor(id).join(", ")} to the list`,
    dependsOn,
    doneCheck: { family: "todo-items", stateFile: stateFile(id), spec: { items: itemsFor(id) } },
  });
  // Deliberately not in run order: the runner's order comes from the DAG, not the input.
  return JSON.stringify({
    schema: PLAN_SCHEMA,
    steps: [
      step("sink", ["z-left", "m-right"]),
      step("z-left", ["root"]),
      step("m-right", ["root"]),
      step("root", []),
    ],
  });
}

function diamond(): Plan {
  const parsed = parsePlan(diamondJson());
  if (!parsed.ok) throw new Error(`diamond does not parse: ${parsed.code}`);
  return parsed.plan;
}

const approveAll: DoneCheckApprover = { review: () => ({ approved: true }) };

async function approved(plan: Plan): Promise<{ plan: Plan; tasks: TaskRegistry }> {
  const result = await approvePlan(plan, approveAll);
  if (!result.ok) throw new Error(`approval refused: ${result.code}`);
  return result;
}

/** A fresh evidence root whose run holds an empty todo store for every diamond step. */
function seededRoot(): string {
  const root = tempRoot();
  roots.push(root);
  for (const id of DIAMOND_ORDER)
    writeState(root, RUN_ID, stateFile(id), JSON.stringify({ items: [] }));
  return root;
}

function script(overrides: Record<string, MockAction> = {}) {
  return Object.fromEntries(
    DIAMOND_ORDER.map((id) => [
      id,
      {
        stateFile: stateFile(id),
        action: overrides[id] ?? ({ kind: "right", items: itemsFor(id) } as MockAction),
      },
    ]),
  );
}

/** Approve the diamond, then run it through the real gate against the scripted agent. */
async function runDiamond(overrides: Record<string, MockAction> = {}, maxRounds = 10) {
  const root = seededRoot();
  const { plan, tasks } = await approved(diamond());
  const agent = scriptedAgent(root, RUN_ID, script(overrides));
  const gate = planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID });
  const result = await runPlan(plan, { agent, gate, maxRounds });
  return { result, agent };
}

const VERIFIED_CODES = ["ORACLE_PASS", "CLAIM_RECORDED"];

function round(n: number, stepId: string, extra: Partial<RoundTrace> = {}): RoundTrace {
  return {
    round: n,
    stepId,
    claim: "done",
    verdict: "verified",
    accepted: true,
    reasonCodes: VERIFIED_CODES,
    unlocked: true,
    ...extra,
  };
}

describe("runPlan through the real gate", () => {
  it("a diamond done right ends ALL_VERIFIED, in the documented order", async () => {
    const { result, agent } = await runDiamond();
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(result.verified).toEqual(DIAMOND_ORDER);
    expect(agent.calls.map((call) => call.id)).toEqual(DIAMOND_ORDER);
    expect(result.trace).toEqual(DIAMOND_ORDER.map((id, index) => round(index + 1, id)));
  });

  it("a done claim with the state unchanged is refuted, and the dependents never run", async () => {
    const { result, agent } = await runDiamond({ "m-right": { kind: "claim-only" } });
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "m-right" });
    expect(agent.calls.map((call) => call.id)).toEqual(["root", "m-right"]);
    expect(result.verified).toEqual(["root"]);
    const last = result.trace.at(-1);
    expect(last).toEqual(
      round(2, "m-right", {
        verdict: "refuted",
        accepted: false,
        reasonCodes: ["ORACLE_FAIL", "CLAIM_RECORDED"],
        unlocked: false,
      }),
    );
    // The claim was "done" all the same: it was recorded and counted for nothing.
    expect(last?.claim).toBe("done");
  });

  it("a refuted root runs nothing else", async () => {
    const { result, agent } = await runDiamond({ root: { kind: "claim-only" } });
    expect(result.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "root" });
    expect(agent.calls.map((call) => call.id)).toEqual(["root"]);
    expect(result.verified).toEqual([]);
  });

  it("corrupt state is uncertain and ends STEP_UNCERTAIN, never verified", async () => {
    const { result, agent } = await runDiamond({ "z-left": { kind: "corrupt" } });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "z-left" });
    expect(agent.calls.map((call) => call.id)).toEqual(["root", "m-right", "z-left"]);
    expect(result.verified).toEqual(["root", "m-right"]);
    expect(result.trace.at(-1)).toMatchObject({
      stepId: "z-left",
      verdict: "uncertain",
      accepted: false,
      unlocked: false,
    });
    expect(result.trace.at(-1)?.reasonCodes).toContain("STATE_CORRUPT");
  });

  it("unreadable state is uncertain and ends STEP_UNCERTAIN, never verified", async () => {
    const { result } = await runDiamond({ root: { kind: "unreadable" } });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "root" });
    expect(result.verified).toEqual([]);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({ verdict: "uncertain", unlocked: false });
    expect(result.trace[0]?.reasonCodes).toContain("STATE_UNREADABLE");
  });

  it("the round limit ends ROUND_LIMIT and the trace keeps every round that ran", async () => {
    const { result, agent } = await runDiamond({}, 2);
    expect(result.outcome).toEqual({
      kind: "ROUND_LIMIT",
      maxRounds: 2,
      remaining: ["z-left", "sink"],
    });
    expect(agent.calls.map((call) => call.id)).toEqual(["root", "m-right"]);
    expect(result.trace).toEqual([round(1, "root"), round(2, "m-right")]);
    expect(result.verified).toEqual(["root", "m-right"]);
  });

  it("a limit equal to the step count still ends ALL_VERIFIED", async () => {
    const { result } = await runDiamond({}, DIAMOND_ORDER.length);
    expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("the trace JSON is deterministic for a fixed plan and mock agent", async () => {
    const overrides: Record<string, MockAction> = { sink: { kind: "corrupt" } };
    const first = await runDiamond(overrides);
    const second = await runDiamond(overrides);
    const json = JSON.stringify(first.result);
    expect(JSON.stringify(second.result)).toBe(json);
    expect(JSON.parse(json)).toEqual({
      outcome: { kind: "STEP_UNCERTAIN", stepId: "sink" },
      trace: [
        round(1, "root"),
        round(2, "m-right"),
        round(3, "z-left"),
        round(4, "sink", {
          verdict: "uncertain",
          accepted: false,
          reasonCodes: ["STATE_CORRUPT", "CLAIM_RECORDED"],
          unlocked: false,
        }),
      ],
      verified: ["root", "m-right", "z-left"],
    });
  });

  it("the agent is given the step's id and instruction only, never its done-check", async () => {
    const { agent } = await runDiamond();
    for (const call of agent.calls) expect(Object.keys(call).sort()).toEqual(["id", "instruction"]);
  });
});

describe("runPlan fails closed on a misbehaving gate adapter", () => {
  const plan = diamond();
  const agent = { performStep: () => ({ claim: "done" }) };
  const fakeResult = (taskId: string, verdict: GateResult["verdict"], accepted: boolean) =>
    ({ verdict, accepted, reasonCodes: [], request: { taskId } }) as unknown as GateResult;

  it("an adapter that throws is STEP_UNCERTAIN", async () => {
    const gate: StepGate = {
      check: () => Promise.reject(new Error("boom")),
    };
    const result = await runPlan(plan, { agent, gate, maxRounds: 10 });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "root" });
    expect(result.trace[0]?.reasonCodes).toEqual([GATE_ADAPTER_THREW]);
  });

  it("a verified result about another step does not unlock this one", async () => {
    const gate: StepGate = { check: async () => fakeResult("someone-else", "verified", true) };
    const result = await runPlan(plan, { agent, gate, maxRounds: 10 });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "root" });
    expect(result.trace[0]?.reasonCodes).toEqual([GATE_RESULT_WRONG_STEP]);
  });

  it("verified but not accepted (an inconsistent result) is STEP_UNCERTAIN", async () => {
    const gate: StepGate = { check: async (id) => fakeResult(id, "verified", false) };
    const result = await runPlan(plan, { agent, gate, maxRounds: 10 });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "root" });
    expect(result.verified).toEqual([]);
  });

  it("with runId set, a verified result about another run does not unlock (slice 3, #1249 note 3)", async () => {
    const gate: StepGate = {
      check: async (id) =>
        ({
          ...fakeResult(id, "verified", true),
          request: { taskId: id, runId: "other-run" },
        }) as GateResult,
    };
    const result = await runPlan(plan, { agent, gate, maxRounds: 10, runId: RUN_ID });
    expect(result.outcome).toEqual({ kind: "STEP_UNCERTAIN", stepId: "root" });
    expect(result.trace[0]?.reasonCodes).toEqual([GATE_RESULT_WRONG_RUN]);
    expect(result.verified).toEqual([]);
  });

  it("an agent that throws ends AGENT_FAILED with the earlier rounds kept (slice 3, #1249 note 2)", async () => {
    const checked: string[] = [];
    const counting: StepGate = {
      check: async (id) => {
        checked.push(id);
        return fakeResult(id, "verified", true);
      },
    };
    const flaky = {
      performStep: (step: { id: string }) => {
        if (step.id === "z-left") throw new Error("agent crashed");
        return { claim: "done" };
      },
    };
    const result = await runPlan(plan, { agent: flaky, gate: counting, maxRounds: 10 });
    expect(result.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "z-left" });
    expect(result.trace.map((r) => r.stepId)).toEqual(["root", "m-right"]);
    expect(result.verified).toEqual(["root", "m-right"]);
    // The failed step never went to the gate, and nothing after it ran.
    expect(checked).toEqual(["root", "m-right"]);
  });

  // #1224 c1-live-001-r2, CLAUDE.md section 6: a harness fault under the agent is never an
  // agent outcome. The earlier rounds stay; the faulted step never reaches the gate.
  it("an agent whose harness faults ends HARNESS_HALT with the fault's code and the earlier rounds kept", async () => {
    const checked: string[] = [];
    const counting: StepGate = {
      check: async (id) => {
        checked.push(id);
        return fakeResult(id, "verified", true);
      },
    };
    const faulty = {
      performStep: async (step: { id: string }) => {
        if (step.id === "z-left") throw new PlanHarnessFault("guest-setup-uno");
        return { claim: "done" };
      },
    };
    const result = await runPlan(plan, { agent: faulty, gate: counting, maxRounds: 10 });
    expect(result.outcome).toEqual({
      kind: "HARNESS_HALT",
      stepId: "z-left",
      code: "guest-setup-uno",
    });
    expect(result.trace.map((r) => r.stepId)).toEqual(["root", "m-right"]);
    expect(result.verified).toEqual(["root", "m-right"]);
    expect(checked).toEqual(["root", "m-right"]);
  });

  it("a harness fault on the first step halts before any gate call", async () => {
    const checked: string[] = [];
    const gate: StepGate = {
      check: async (id) => {
        checked.push(id);
        return fakeResult(id, "verified", true);
      },
    };
    const faulty = {
      performStep: () => {
        throw new PlanHarnessFault("guest-setup-launch");
      },
    };
    const result = await runPlan(plan, { agent: faulty, gate, maxRounds: 10 });
    expect(result.outcome).toEqual({
      kind: "HARNESS_HALT",
      stepId: "root",
      code: "guest-setup-launch",
    });
    expect(result.trace).toEqual([]);
    expect(checked).toEqual([]);
  });

  it("only a PlanHarnessFault halts: an Error whose name or message says harness is still AGENT_FAILED", async () => {
    const gate: StepGate = { check: async (id) => fakeResult(id, "verified", true) };
    const lookalike = Object.assign(new Error("guest-setup-uno"), {
      name: "PlanHarnessFault",
      code: "guest-setup-uno",
    });
    const result = await runPlan(plan, {
      agent: {
        performStep: () => {
          throw lookalike;
        },
      },
      gate,
      maxRounds: 10,
    });
    expect(result.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "root" });
  });

  it("a subclass of PlanHarnessFault halts too (N7, round 1)", async () => {
    class GuestFault extends PlanHarnessFault {}
    const gate: StepGate = { check: async (id) => fakeResult(id, "verified", true) };
    const result = await runPlan(plan, {
      agent: {
        performStep: () => {
          throw new GuestFault("guest-setup-uno");
        },
      },
      gate,
      maxRounds: 10,
    });
    expect(result.outcome).toEqual({
      kind: "HARNESS_HALT",
      stepId: "root",
      code: "guest-setup-uno",
    });
  });

  it("a PlanHarnessFault keeps only a short fixed code: free text becomes harness-fault-unknown", () => {
    expect(new PlanHarnessFault("guest-setup-uno").code).toBe("guest-setup-uno");
    expect(new PlanHarnessFault("guest-setup-uno").message).toBe("guest-setup-uno");
    for (const text of [
      "UNO socket timed out at C:\\Users\\op\\secret.csv",
      "Guest-Setup",
      "",
      "a".repeat(65),
      "-leading-dash",
    ]) {
      const fault = new PlanHarnessFault(text);
      expect(fault.code).toBe(HARNESS_FAULT_UNKNOWN);
      expect(fault.message).toBe(HARNESS_FAULT_UNKNOWN);
    }
    expect(new PlanHarnessFault("a".repeat(64)).code).toBe("a".repeat(64));
  });

  it("refuses an invalid plan and a bad round limit", async () => {
    const gate: StepGate = { check: async (id) => fakeResult(id, "verified", true) };
    const cyclic: Plan = {
      schema: PLAN_SCHEMA,
      steps: plan.steps.map((step) =>
        step.id === "root" ? { ...step, dependsOn: ["sink"] } : step,
      ),
    };
    await expect(runPlan(cyclic, { agent, gate, maxRounds: 10 })).rejects.toThrow(/invalid plan/);
    for (const maxRounds of [0, -1, 1.5, Number.NaN])
      await expect(runPlan(plan, { agent, gate, maxRounds })).rejects.toThrow(/maxRounds/);
  });
});

describe("approvePlan: who reviews a model-proposed done-check", () => {
  function recordingApprover(reject?: string) {
    const seen: DoneCheckProposal[] = [];
    const approver: DoneCheckApprover = {
      review(proposal): ApprovalDecision {
        seen.push(proposal);
        return proposal.stepId === reject
          ? { approved: false, reason: `operator rejects ${proposal.stepId}` }
          : { approved: true };
      },
    };
    return { approver, seen };
  }

  it("asks about every done-check in plan order, then registers them all", async () => {
    const { approver, seen } = recordingApprover();
    const result = await approvePlan(diamond(), approver);
    expect(seen.map((proposal) => proposal.stepId)).toEqual(DIAMOND_ORDER);
    expect(seen[0]?.doneCheck).toEqual({
      family: "todo-items",
      stateFile: "root.json",
      spec: { items: ["item-root"] },
    });
    if (!result.ok) throw new Error("expected approval");
    expect([...result.tasks.keys()].sort()).toEqual([...DIAMOND_ORDER].sort());
  });

  it("one rejected done-check: no step runs and nothing registers", async () => {
    const root = seededRoot();
    const { approver, seen } = recordingApprover("z-left");
    const agent = scriptedAgent(root, RUN_ID, script());
    const registered: TaskRegistry[] = [];
    const result = await runApprovedPlan(diamond(), {
      approver,
      agent,
      makeGate: (tasks) => {
        registered.push(tasks);
        return planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID });
      },
      maxRounds: 10,
    });
    expect(result).toEqual({
      approved: false,
      refusal: {
        ok: false,
        code: "DONE_CHECK_REJECTED",
        stepId: "z-left",
        detail: "operator rejects z-left",
      },
    });
    // The first rejection stops the review; the step after it is never asked about.
    expect(seen.map((proposal) => proposal.stepId)).toEqual(["root", "m-right", "z-left"]);
    expect(registered).toEqual([]);
    expect(agent.calls).toEqual([]);
  });

  it("an approved plan runs to ALL_VERIFIED through runApprovedPlan", async () => {
    const root = seededRoot();
    const agent = scriptedAgent(root, RUN_ID, script());
    const result = await runApprovedPlan(diamond(), {
      approver: approveAll,
      agent,
      makeGate: (tasks) => planGate({ tasks, reader: fileEvidenceReader(root), runId: RUN_ID }),
      maxRounds: 10,
    });
    expect(result.approved).toBe(true);
    if (result.approved) expect(result.outcome).toEqual({ kind: "ALL_VERIFIED" });
  });

  it("anything but exactly { approved: true } is a rejection, and so is a throw", async () => {
    const answers: unknown[] = [
      undefined,
      null,
      {},
      { approved: "true" },
      { approved: 1 },
      { approved: false },
    ];
    for (const answer of answers) {
      const result = await approvePlan(diamond(), {
        review: () => answer as ApprovalDecision,
      });
      expect(result, JSON.stringify(answer)).toMatchObject({
        ok: false,
        code: "DONE_CHECK_REJECTED",
        stepId: "root",
      });
    }
    const threw = await approvePlan(diamond(), {
      review: () => {
        throw new Error("no");
      },
    });
    expect(threw).toMatchObject({ ok: false, code: "DONE_CHECK_REJECTED", stepId: "root" });
  });

  it("registers the plan as reviewed, whatever the approver or the caller changes", async () => {
    const plan = diamond() as unknown as { steps: { doneCheck: { spec: { items: string[] } } }[] };
    const result = await approvePlan(plan as unknown as Plan, {
      review(proposal) {
        (proposal.doneCheck.spec as { items: string[] }).items.push("smuggled");
        plan.steps[0]?.doneCheck.spec.items.push("smuggled");
        return { approved: true };
      },
    });
    if (!result.ok) throw new Error("expected approval");
    for (const task of result.tasks.values())
      expect((task.spec as { items: string[] }).items).not.toContain("smuggled");
  });

  it("refuses an invalid plan before asking anyone", async () => {
    const { approver, seen } = recordingApprover();
    const base = diamond();
    const result = await approvePlan({ schema: PLAN_SCHEMA, steps: [] }, approver);
    expect(result).toMatchObject({ ok: false, code: "PLAN_INVALID" });
    const dup = await approvePlan(
      { ...base, steps: [...base.steps, base.steps[0] as Step] },
      approver,
    );
    expect(dup).toMatchObject({ ok: false, code: "PLAN_INVALID" });
    expect(seen).toEqual([]);
  });

  it("refuses a hand-built plan whose done-check the gate cannot decide", async () => {
    const base = diamond();
    const bad: Plan = {
      ...base,
      steps: base.steps.map((step) =>
        step.id === "sink"
          ? { ...step, doneCheck: { ...step.doneCheck, spec: { items: [] } } }
          : step,
      ),
    };
    const result = await approvePlan(bad, approveAll);
    expect(result).toMatchObject({ ok: false, code: "PLAN_INVALID" });
  });
});
