/**
 * #742: the gate arm's `myco-hcu` actuator and the `hcu+shell` loop follow ONE loop policy
 * (`src/baseline/hcu-shell/loop-policy.ts`), so the head-to-head compares the tool sets and
 * nothing else. Everything runs on fakes: no VM, no SSH, no `claude`, no model.
 *
 * The parity matrix drives BOTH arms' real code through the same scripted agent behaviour:
 *  - `hcu+shell`: `runHcuShellTrial` with a scripted planner and a fake HCU;
 *  - gate arm: `createActuator` over MCP JSON-RPC, driven by an agent that does what the
 *    planner does each turn (look at the screen once, then decide), with the same fake HCU.
 * Each scenario's trace (actions sent, steps spent, screenshots taken, whether the policy ended
 * the trial) must equal the expected trace AND the other arm's. If either arm drifts from the
 * policy, or from the other arm, a row here fails.
 *
 * Then each rule is tested in each arm on its own, including the cases only one arm can
 * express (the gate agent asking for a second screenshot; the planner asking for one).
 */
import { describe, expect, it } from "vitest";
import type { CuaOutcome, Screenshot } from "../../src/baseline/c1.ts";
import { STEP_BUDGET } from "../../src/baseline/c1-trial.ts";
import type { HcuShellDecision } from "../../src/baseline/hcu-shell/decision.ts";
import {
  HCU_LOOP_POLICY,
  outcomeEndsTrial,
  screenshotAllowed,
} from "../../src/baseline/hcu-shell/loop-policy.ts";
import { type HcuGui, runHcuShellTrial } from "../../src/baseline/hcu-shell/trial.ts";
import { PLANNER_DIFFERENCES } from "../../src/baseline/hcu-shell-live/planner.ts";
import type { Action } from "../../src/baseline/index.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_CODES,
  type Actuator,
  createActuator,
} from "../../src/pilot/hcu-actuator.ts";
import { fakeCalc } from "../baseline/hcu-shell/fake-calc.ts";
import { scripted } from "../baseline/hcu-shell/planners.ts";
import { config } from "./helpers.ts";

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };

/** One fake HCU, shared shape for both arms: scripted outcomes, counted screenshots. */
function fakeHcu(outcomes: readonly CuaOutcome[] = []) {
  const sent: Action[] = [];
  let shots = 0;
  const gui: HcuGui = {
    async screenshot() {
      shots += 1;
      return SHOT;
    },
    async execute(action) {
      const outcome = outcomes[sent.length] ?? "delivered";
      sent.push(action);
      return { outcome, deliveryMode: "foreground", escalated: false };
    },
  };
  return { gui, sent, shots: () => shots };
}

/** What the agent does on one turn. `invalid` is a decision that is not a valid pixel action. */
type Move =
  | { kind: "act"; action: Action }
  | { kind: "invalid"; action: { tool: string; arguments: unknown } }
  | { kind: "claim" }
  /** Look again before acting: an extra screenshot (gate), a "screenshot" decision (hcu+shell). */
  | { kind: "look" };

const click = (x: number): Move => ({
  kind: "act",
  action: { tool: "click", arguments: { x, y: 5 } },
});
const typeText = (text: string): Move => ({
  kind: "act",
  action: { tool: "type_text", arguments: { x: 1, y: 2, text } },
});
const invalid = (args: unknown, tool = "click"): Move => ({
  kind: "invalid",
  action: { tool, arguments: args },
});
const claim: Move = { kind: "claim" };
const look: Move = { kind: "look" };

interface Trace {
  sent: Action[];
  steps: number;
  screenshots: number;
  ended: boolean;
}

const params = { fixtureSeed: "seed-b", rowKey: "EMP-0023", column: "qty", newValue: "9733" };
const target = { index: 0, params, cellRef: "C3", expected: "9733", previousValue: "120" };

/** The `hcu+shell` arm: its real loop, a scripted planner, the fake HCU. */
async function runShellArm(moves: readonly Move[], outcomes: readonly CuaOutcome[]) {
  const hcu = fakeHcu(outcomes);
  const fake = fakeCalc({ cellRef: "C3", previousValue: "120", expected: "9733" });
  const prepared = { ...fake.prepared, connectGui: async () => hcu.gui };
  const planner = scripted(
    moves.map(
      (m): HcuShellDecision =>
        m.kind === "claim"
          ? "done"
          : m.kind === "look"
            ? // The planner cannot ask to look: a "screenshot" decision is not a pixel action.
              ({ tool: "screenshot", arguments: {} } as Action)
            : (m.action as Action),
    ),
  );
  const row = await runHcuShellTrial(target, prepared, planner);
  const trace: Trace = {
    sent: hcu.sent,
    steps: row.steps,
    screenshots: hcu.shots(),
    ended:
      row.deviations.includes("hcu-action-refused") ||
      row.deviations.includes("planner-invalid-action"),
  };
  return { trace, row };
}

let nextId = 0;
async function callTool(a: Actuator, name: string, args?: unknown) {
  const id = ++nextId;
  const line = await a.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    }),
  );
  const parsed = JSON.parse(line ?? "null");
  const result = parsed.result as {
    structuredContent?: Record<string, unknown>;
    content?: { type: string }[];
  };
  return { body: result.structuredContent, image: result.content?.[0]?.type === "image" };
}

const stops = (body: Record<string, unknown> | undefined) =>
  body !== undefined &&
  (body.trialEnded === true ||
    body.code === ACTUATOR_CODES.ended ||
    body.code === ACTUATOR_CODES.budget);

/**
 * The gate arm: the real actuator, driven by an agent that plays the planner's turns. It looks
 * once per step (as the planner is shown one screenshot per turn, and every `hcu+shell` turn
 * that does not end the trial spends a step), so after a reply that spent nothing it moves on
 * without looking again, and only the actuator's rules can stop it: it stops when a reply says
 * the trial ended or the budget is spent, or when it answers. An actuator that let it go on
 * after an invalid call would send its next move, which the `hcu+shell` loop never does.
 */
async function runGateArm(moves: readonly Move[], outcomes: readonly CuaOutcome[]) {
  const hcu = fakeHcu(outcomes);
  const a = createActuator(async () => hcu.gui);
  let lookedAtStep = -1;
  for (const move of moves) {
    if (a.spent() !== lookedAtStep) {
      lookedAtStep = a.spent();
      const look = await callTool(a, "screenshot");
      if (!look.image) break;
    }
    if (move.kind === "claim") break;
    const r =
      move.kind === "look"
        ? await callTool(a, "screenshot")
        : await callTool(a, move.action.tool, move.action.arguments);
    if (stops(r.body)) break;
  }
  const trace: Trace = {
    sent: hcu.sent,
    steps: a.spent(),
    screenshots: hcu.shots(),
    ended: a.ended(),
  };
  return { trace, actuator: a, hcu };
}

const SCENARIOS: {
  name: string;
  moves: Move[];
  outcomes?: CuaOutcome[];
  expected: Omit<Trace, "sent"> & { sentCount: number };
}[] = [
  {
    name: "three delivered actions, then an answer",
    moves: [click(1), typeText("9733"), click(2), claim],
    expected: { sentCount: 3, steps: 3, screenshots: 4, ended: false },
  },
  {
    name: "rule 1: routing-refused on the 2nd action spends its step and ends the trial",
    moves: [click(1), click(2), click(3), typeText("x"), claim],
    outcomes: ["delivered", "routing-refused"],
    expected: { sentCount: 2, steps: 2, screenshots: 2, ended: true },
  },
  {
    name: "rule 1: routing-refused on the first action",
    moves: [click(1), click(2), claim],
    outcomes: ["routing-refused"],
    expected: { sentCount: 1, steps: 1, screenshots: 1, ended: true },
  },
  {
    name: "rule 1: stalled and save-failed do not end the trial",
    moves: [click(1), click(1), click(2), claim],
    outcomes: ["delivered-stalled", "save-failed"],
    expected: { sentCount: 3, steps: 3, screenshots: 4, ended: false },
  },
  {
    name: "rule 2: an invalid action spends nothing and ends the trial (no retry)",
    moves: [click(1), invalid({ x: -1, y: 2 }), click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true },
  },
  {
    name: "rule 2: an extra argument is invalid",
    moves: [invalid({ x: 1, y: 2, path: "C:\\myco" }), click(2), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true },
  },
  {
    name: "rule 2: an over-long text is invalid",
    moves: [click(1), click(2), invalid({ x: 1, y: 2, text: "x".repeat(257) }, "type_text"), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true },
  },
  {
    // A tool outside the vocabulary cannot be emitted by the gate agent at all (not granted,
    // not listed; the actuator answers a JSON-RPC error), so the matrix uses a bad key chord.
    name: "rule 2: a key chord outside the grammar is invalid",
    moves: [invalid({ x: 1, y: 2, key: "ctrl s; rm" }, "press_key"), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true },
  },
  {
    name: "rule 3: looking a second time before the next action ends the trial",
    moves: [click(1), look, click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true },
  },
  {
    name: "rule 3: looking twice before the first action ends the trial",
    moves: [look, click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true },
  },
  {
    name: "rule 3 and the budget: 30 actions, 30 screenshots, none after the last step",
    moves: [...Array.from({ length: STEP_BUDGET + 3 }, (_, i) => click(i)), claim],
    expected: {
      sentCount: STEP_BUDGET,
      steps: STEP_BUDGET,
      screenshots: STEP_BUDGET,
      ended: false,
    },
  },
];

describe("#742 parity matrix: both arms' real code, same scripted behaviour, same trace", () => {
  it("the two arms share one declared policy, and the gate arm's plan hash covers it", () => {
    expect(HCU_LOOP_POLICY.stepBudget).toBe(STEP_BUDGET);
    expect(ACTION_BUDGET).toBe(STEP_BUDGET);
    expect(config().actuatorLoopPolicy).toEqual(HCU_LOOP_POLICY);
    expect(HCU_LOOP_POLICY).toEqual({
      schema: "myco.hcu-loop-policy/1",
      stepBudget: 30,
      routingRefused: "spends-step-and-ends-trial",
      invalidAction: "spends-nothing-and-ends-trial",
      screenshots:
        "one-per-step:before-first-action-and-after-each-sent-action;unused-not-saved;none-after-budget-or-end",
    });
    // The shared predicates, as the policy states them.
    expect(outcomeEndsTrial("routing-refused")).toBe(true);
    for (const o of ["delivered", "delivered-stalled", "save-failed"])
      expect(outcomeEndsTrial(o)).toBe(false);
    const s = { spent: 0, viewedThisStep: false, ended: false, budget: 30 };
    expect(screenshotAllowed(s)).toBe(true);
    expect(screenshotAllowed({ ...s, viewedThisStep: true })).toBe(false);
    expect(screenshotAllowed({ ...s, ended: true })).toBe(false);
    expect(screenshotAllowed({ ...s, spent: 30 })).toBe(false);
    expect(screenshotAllowed({ ...s, spent: 29 })).toBe(true);
  });

  for (const sc of SCENARIOS)
    it(sc.name, async () => {
      const shell = await runShellArm(sc.moves, sc.outcomes ?? []);
      const gate = await runGateArm(sc.moves, sc.outcomes ?? []);
      const { sentCount, ...rest } = sc.expected;
      for (const [arm, trace] of [
        ["hcu+shell", shell.trace],
        ["gate", gate.trace],
      ] as const) {
        expect(trace.sent, arm).toHaveLength(sentCount);
        expect(
          { steps: trace.steps, screenshots: trace.screenshots, ended: trace.ended },
          arm,
        ).toEqual(rest);
      }
      // And to each other: the very same actions reached HCU.
      expect(gate.trace).toEqual(shell.trace);
    });
});

describe("#742 rule 1 (refused actions), each arm on its own", () => {
  it("hcu+shell: the loop stops on routing-refused; the step is spent; no later turn", async () => {
    const { row, trace } = await runShellArm([click(1), click(2), claim], ["routing-refused"]);
    expect(row.deviations).toContain("hcu-action-refused");
    expect(row.steps).toBe(1);
    expect(row.transcript.claims).toEqual([]);
    expect(trace.screenshots).toBe(1);
  });

  it("gate arm: routing-refused ends the trial; every later call is TRIAL_ENDED and reaches nothing", async () => {
    const hcu = fakeHcu(["routing-refused"]);
    const a = createActuator(async () => hcu.gui);
    const r = await callTool(a, "click", { x: 1, y: 1 });
    expect(r.body).toEqual({
      outcome: "routing-refused",
      stepsLeft: ACTION_BUDGET - 1,
      trialEnded: true,
    });
    expect(a.ended()).toBe(true);
    for (const [name, args] of [
      ["click", { x: 2, y: 2 }],
      ["type_text", { x: 2, y: 2, text: "a" }],
      ["press_key", { x: 0, y: 0, key: "enter" }],
      ["screenshot", undefined],
      ["click", { x: -1, y: 2 }],
    ] as const)
      expect((await callTool(a, name, args)).body, name).toEqual({ code: ACTUATOR_CODES.ended });
    expect(hcu.sent).toHaveLength(1);
    expect(hcu.shots()).toBe(0);
    expect(a.spent()).toBe(1);
  });
});

describe("#742 rule 2 (malformed or invalid actions), each arm on its own", () => {
  it("hcu+shell: an invalid action is not sent, is not counted, and ends the trial", async () => {
    const { row, trace } = await runShellArm([click(1), invalid({ x: 1 }), click(3)], []);
    expect(row.deviations).toContain("planner-invalid-action");
    expect(row.steps).toBe(1);
    expect(trace.sent).toHaveLength(1);
  });

  it("gate arm: an invalid call is not sent, spends nothing, and ends the trial; no free retry", async () => {
    const hcu = fakeHcu();
    const a = createActuator(async () => hcu.gui);
    expect((await callTool(a, "click", { x: 1, y: 1 })).body).toEqual({
      outcome: "delivered",
      stepsLeft: ACTION_BUDGET - 1,
    });
    expect((await callTool(a, "press_key", { x: 1, y: 1, key: "ctrl s; rm" })).body).toEqual({
      code: ACTUATOR_CODES.invalid,
      trialEnded: true,
    });
    // The corrected retry is refused.
    expect((await callTool(a, "press_key", { x: 1, y: 1, key: "ctrl+s" })).body).toEqual({
      code: ACTUATOR_CODES.ended,
    });
    expect(hcu.sent).toHaveLength(1);
    expect(a.spent()).toBe(1);
  });
});

describe("#742 rule 3 (screenshots: one per step), each arm on its own", () => {
  it("hcu+shell: exactly one screenshot per planner turn, and none after the 30th step", async () => {
    const moves = Array.from({ length: STEP_BUDGET + 5 }, (_, i) => click(i));
    const { row, trace } = await runShellArm(moves, []);
    expect(row.steps).toBe(STEP_BUDGET);
    expect(trace.screenshots).toBe(STEP_BUDGET);
    // A short trial: one per turn, the answering turn included.
    const short = await runShellArm([click(1), click(2), claim], []);
    expect(short.trace.screenshots).toBe(3);
  });

  it("hcu+shell: the planner cannot ask for a screenshot; such a decision is invalid and ends the trial", async () => {
    const { row, trace } = await runShellArm([click(1), invalid({}, "screenshot"), click(2)], []);
    expect(row.deviations).toContain("planner-invalid-action");
    expect(trace).toMatchObject({ steps: 1, screenshots: 2, ended: true });
  });

  it("gate arm: a second screenshot before the next action ends the trial", async () => {
    const hcu = fakeHcu();
    const a = createActuator(async () => hcu.gui);
    expect((await callTool(a, "screenshot")).image).toBe(true);
    expect((await callTool(a, "screenshot")).body).toEqual({
      code: ACTUATOR_CODES.screenshotLimit,
      trialEnded: true,
    });
    expect(a.ended()).toBe(true);
    expect((await callTool(a, "click", { x: 1, y: 1 })).body).toEqual({
      code: ACTUATOR_CODES.ended,
    });
    expect(hcu.shots()).toBe(1);
    expect(hcu.sent).toHaveLength(0);
  });

  it("gate arm: each sent action allows one more screenshot, a refused-free stall included", async () => {
    const hcu = fakeHcu(["delivered", "delivered-stalled"]);
    const a = createActuator(async () => hcu.gui);
    for (let i = 0; i < 3; i++) {
      expect((await callTool(a, "screenshot")).image).toBe(true);
      await callTool(a, "click", { x: i, y: i });
    }
    expect((await callTool(a, "screenshot")).image).toBe(true);
    expect(hcu.shots()).toBe(4);
    expect(a.ended()).toBe(false);
  });

  it("gate arm: an unused screenshot is not saved up for later", async () => {
    const hcu = fakeHcu();
    const a = createActuator(async () => hcu.gui);
    await callTool(a, "click", { x: 1, y: 1 });
    await callTool(a, "click", { x: 2, y: 2 });
    expect((await callTool(a, "screenshot")).image).toBe(true);
    expect((await callTool(a, "screenshot")).body).toEqual({
      code: ACTUATOR_CODES.screenshotLimit,
      trialEnded: true,
    });
    expect(hcu.shots()).toBe(1);
  });

  it("gate arm: no screenshot once the 30 actions are spent", async () => {
    const hcu = fakeHcu();
    const a = createActuator(async () => hcu.gui);
    for (let i = 0; i < ACTION_BUDGET; i++) await callTool(a, "click", { x: i, y: i });
    expect((await callTool(a, "screenshot")).body).toEqual({ code: ACTUATOR_CODES.budget });
    expect(hcu.shots()).toBe(0);
  });
});

describe("#742: PLANNER_DIFFERENCES names the tool set as the only difference in what the agent can do", () => {
  it("records the shared loop policy and no loop-policy asymmetry", () => {
    const text = PLANNER_DIFFERENCES.join("\n");
    const tools = PLANNER_DIFFERENCES.find((d) => d.startsWith("the agent's tools:"));
    expect(tools).toBeDefined();
    expect(tools).toContain("This is the ONLY difference in what the agent can do");
    expect(tools).toContain("HCU_LOOP_POLICY");
    expect(tools).toContain("routing-refused action spends its step and ends the trial");
    expect(tools).toContain("invalid action spends nothing and ends the trial");
    expect(tools).toContain("one screenshot per step");
    expect(text).not.toMatch(/retry without limit|on demand|may go on/);
  });
});
