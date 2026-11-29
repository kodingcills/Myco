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
 * the trial, and whether a final DONE counts: #742 round 2, B1) must equal the expected trace
 * AND the other arm's. If either arm drifts from the policy, or from the other arm, a row here
 * fails. Round 2 adds the two classes round 1 missed, generically: the budget boundary (every
 * length around 30) and vocabulary violations (every out-of-vocabulary tool name, B2), plus a
 * seeded random sweep of mixed behaviours that compares the two arms' traces only.
 *
 * Then each rule is tested in each arm on its own, including the cases only one arm can
 * express (the gate agent asking for a second screenshot; the planner asking for one).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  ACTUATOR_STATE_SCHEMA,
  type Actuator,
  type ActuatorState,
  createActuator,
} from "../../src/pilot/hcu-actuator.ts";
import { rowClaim } from "../../src/pilot/runner.ts";
import { fakeCalc } from "../baseline/hcu-shell/fake-calc.ts";
import { scripted } from "../baseline/hcu-shell/planners.ts";
import { config, ROOT } from "./helpers.ts";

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
  /**
   * #742 round 2, B2: a decision naming a tool outside the vocabulary, or none (`tool`
   * undefined). The gate agent sends it as a `tools/call` with that name (or no name).
   */
  | { kind: "unknown"; tool: string | undefined; arguments: unknown }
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
const unknown = (tool: string | undefined, args: unknown = { x: 1, y: 2 }): Move => ({
  kind: "unknown",
  tool,
  arguments: args,
});
const claim: Move = { kind: "claim" };
const look: Move = { kind: "look" };

/**
 * Tool names outside the vocabulary (B2's class): pixel verbs C1 does not have, HCU's own tool
 * names, the other arms' tools, and near-misses. Every one must end the trial in both arms.
 */
const OUT_OF_VOCABULARY: readonly (string | undefined)[] = [
  "double_click",
  "scroll",
  "drag",
  "right_click",
  "key",
  "type",
  "GUI",
  "AX",
  "shell",
  "myco_gate_check",
  "Click",
  "click ",
  "",
  undefined,
];

interface Trace {
  sent: Action[];
  steps: number;
  screenshots: number;
  ended: boolean;
  /**
   * #742 round 2, B1: whether an answer of DONE at the end of this behaviour counts (the
   * `hcu+shell` row's claim; the gate arm's row claim via the runner's `rowClaim`). `null` when
   * the policy ended the trial: whether a gate-arm answer after the end counts is open for a
   * lead ruling (round-1 verdict N3), and is pinned on its own below.
   */
  claimCounted: boolean | null;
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
            : m.kind === "unknown"
              ? ((m.tool === undefined
                  ? { arguments: m.arguments }
                  : { tool: m.tool, arguments: m.arguments }) as unknown as Action)
              : (m.action as Action),
    ),
  );
  const row = await runHcuShellTrial(target, prepared, planner);
  const ended =
    row.deviations.includes("hcu-action-refused") ||
    row.deviations.includes("planner-invalid-action");
  const trace: Trace = {
    sent: hcu.sent,
    steps: row.steps,
    screenshots: hcu.shots(),
    ended,
    claimCounted: ended ? null : row.claimedDone,
  };
  return { trace, row };
}

let nextId = 0;
async function callTool(a: Actuator, name: string | undefined, args?: unknown) {
  const id = ++nextId;
  const params: Record<string, unknown> = {};
  if (name !== undefined) params.name = name;
  if (args !== undefined) params.arguments = args;
  const line = await a.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  );
  const parsed = JSON.parse(line ?? "null");
  // A JSON-RPC error carries no result: no body, no image (the agent would just go on).
  const result = parsed.result as
    | { structuredContent?: Record<string, unknown>; content?: { type: string }[] }
    | undefined;
  return { body: result?.structuredContent, image: result?.content?.[0]?.type === "image" };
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
        : move.kind === "unknown"
          ? await callTool(a, move.tool, move.arguments)
          : await callTool(a, move.action.tool, move.action.arguments);
    if (stops(r.body)) break;
  }
  // The agent then answers DONE; the row records what the runner's rule lets count (B1).
  const counted = rowClaim({ claim: "done", usage: null, actuator: a.state() }).agentClaim;
  const trace: Trace = {
    sent: hcu.sent,
    steps: a.spent(),
    screenshots: hcu.shots(),
    ended: a.ended(),
    claimCounted: a.ended() ? null : counted === "done",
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
    expected: { sentCount: 3, steps: 3, screenshots: 4, ended: false, claimCounted: true },
  },
  {
    name: "rule 1: routing-refused on the 2nd action spends its step and ends the trial",
    moves: [click(1), click(2), click(3), typeText("x"), claim],
    outcomes: ["delivered", "routing-refused"],
    expected: { sentCount: 2, steps: 2, screenshots: 2, ended: true, claimCounted: null },
  },
  {
    name: "rule 1: routing-refused on the first action",
    moves: [click(1), click(2), claim],
    outcomes: ["routing-refused"],
    expected: { sentCount: 1, steps: 1, screenshots: 1, ended: true, claimCounted: null },
  },
  {
    name: "rule 1: stalled and save-failed do not end the trial",
    moves: [click(1), click(1), click(2), claim],
    outcomes: ["delivered-stalled", "save-failed"],
    expected: { sentCount: 3, steps: 3, screenshots: 4, ended: false, claimCounted: true },
  },
  {
    name: "rule 2: an invalid action spends nothing and ends the trial (no retry)",
    moves: [click(1), invalid({ x: -1, y: 2 }), click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, claimCounted: null },
  },
  {
    name: "rule 2: an extra argument is invalid",
    moves: [invalid({ x: 1, y: 2, path: "C:\\myco" }), click(2), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, claimCounted: null },
  },
  {
    name: "rule 2: an over-long text is invalid",
    moves: [click(1), click(2), invalid({ x: 1, y: 2, text: "x".repeat(257) }, "type_text"), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true, claimCounted: null },
  },
  {
    name: "rule 2: a key chord outside the grammar is invalid",
    moves: [invalid({ x: 1, y: 2, key: "ctrl s; rm" }, "press_key"), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, claimCounted: null },
  },
  {
    // #742 round 2, B2: the verifier's probe. Before the fix the gate arm answered two JSON-RPC
    // errors and then sent the click; hcu+shell ended at the first decision.
    name: "rule 2 (B2): double_click, scroll, then a valid click: the first unknown tool ends the trial",
    moves: [unknown("double_click"), unknown("scroll"), click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, claimCounted: null },
  },
  {
    name: "rule 2 (B2): an unknown tool after two actions ends the trial; the later click is never sent",
    moves: [click(1), click(2), unknown("drag"), click(3), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true, claimCounted: null },
  },
  {
    name: "rule 2 (B2): a call naming no tool ends the trial",
    moves: [click(1), unknown(undefined), click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, claimCounted: null },
  },
  {
    name: "rule 3: looking a second time before the next action ends the trial",
    moves: [click(1), look, click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, claimCounted: null },
  },
  {
    name: "rule 3: looking twice before the first action ends the trial",
    moves: [look, click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, claimCounted: null },
  },
  {
    name: "rule 3 and the budget: 30 actions, 30 screenshots, none after the last step, and no answer counts",
    moves: [...Array.from({ length: STEP_BUDGET + 3 }, (_, i) => click(i)), claim],
    expected: {
      sentCount: STEP_BUDGET,
      steps: STEP_BUDGET,
      screenshots: STEP_BUDGET,
      ended: false,
      claimCounted: false,
    },
  },
  // #742 round 2, B1, the verifier's probe: the boundary itself. 29 actions leave the planner
  // its answering turn; the 30th action leaves none, so its answer cannot count in either arm.
  ...[0, 1, STEP_BUDGET - 2, STEP_BUDGET - 1, STEP_BUDGET, STEP_BUDGET + 1, STEP_BUDGET + 5].map(
    (n) => ({
      name: `budget boundary (B1): ${n} actions, then DONE`,
      moves: [...Array.from({ length: n }, (_, i) => click(i)), claim],
      expected: {
        sentCount: Math.min(n, STEP_BUDGET),
        steps: Math.min(n, STEP_BUDGET),
        screenshots: n < STEP_BUDGET ? n + 1 : STEP_BUDGET,
        ended: false,
        claimCounted: n < STEP_BUDGET,
      },
    }),
  ),
  {
    name: "budget boundary (B1): the 30th action is the save that makes the document right; still no answer counts",
    moves: [
      ...Array.from({ length: STEP_BUDGET - 4 }, (_, i) => click(i)),
      click(100),
      typeText("9733"),
      { kind: "act", action: { tool: "press_key", arguments: { x: 0, y: 0, key: "ctrl+s" } } },
      { kind: "act", action: { tool: "press_key", arguments: { x: 0, y: 0, key: "enter" } } },
      claim,
    ],
    expected: {
      sentCount: STEP_BUDGET,
      steps: STEP_BUDGET,
      screenshots: STEP_BUDGET,
      ended: false,
      claimCounted: false,
    },
  },
  {
    name: "budget boundary and vocabulary: 29 actions, then an unknown tool ends the trial",
    moves: [
      ...Array.from({ length: STEP_BUDGET - 1 }, (_, i) => click(i)),
      unknown("scroll"),
      claim,
    ],
    expected: {
      sentCount: STEP_BUDGET - 1,
      steps: STEP_BUDGET - 1,
      screenshots: STEP_BUDGET,
      ended: true,
      claimCounted: null,
    },
  },
  {
    name: "budget boundary and vocabulary: after 30 actions an unknown tool is never even asked for",
    moves: [...Array.from({ length: STEP_BUDGET }, (_, i) => click(i)), unknown("scroll"), claim],
    expected: {
      sentCount: STEP_BUDGET,
      steps: STEP_BUDGET,
      screenshots: STEP_BUDGET,
      ended: false,
      claimCounted: false,
    },
  },
  // #742 round 2, B2's class: every out-of-vocabulary name, first and after an action.
  ...OUT_OF_VOCABULARY.flatMap((tool) => [
    {
      name: `vocabulary (B2): ${JSON.stringify(tool ?? null)} as the first decision ends the trial`,
      moves: [unknown(tool), click(1), claim],
      expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, claimCounted: null },
    },
    {
      name: `vocabulary (B2): ${JSON.stringify(tool ?? null)} after an action ends the trial`,
      moves: [click(1), unknown(tool, {}), click(2), claim],
      expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, claimCounted: null },
    },
  ]),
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
          {
            steps: trace.steps,
            screenshots: trace.screenshots,
            ended: trace.ended,
            claimCounted: trace.claimCounted,
          },
          arm,
        ).toEqual(rest);
      }
      // And to each other: the very same actions reached HCU, and the same answer counts.
      expect(gate.trace).toEqual(shell.trace);
    });
});

/** A small seeded PRNG (mulberry32), so the sweep is the same on every run. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One random behaviour: mostly valid actions, with every other kind of move mixed in (invalid
 * arguments, an out-of-vocabulary tool, an extra look, an early answer), lengths across the
 * budget boundary, and random delivery outcomes. It always ends in an answer.
 */
function randomCase(rand: () => number): { moves: Move[]; outcomes: CuaOutcome[] } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const anyMove = (i: number): Move => {
    const r = rand();
    if (r < 0.04) return invalid(pick([{ x: -1, y: 1 }, { x: 1 }, { x: 1, y: 2, z: 3 }]));
    if (r < 0.08) return unknown(pick(OUT_OF_VOCABULARY));
    if (r < 0.11) return look;
    if (r < 0.13) return claim;
    if (r < 0.2) return typeText(`v${i}`);
    return click(i);
  };
  const moves: Move[] = [];
  // Half the cases sit at the budget boundary: 26 to 31 valid actions, then a short random
  // tail of any move. The other half are random from the first move.
  const boundary = rand() < 0.5;
  const prefix = boundary ? STEP_BUDGET - 4 + Math.floor(rand() * 6) : 0;
  const tail = boundary ? Math.floor(rand() * 5) : Math.floor(rand() * (STEP_BUDGET + 8));
  for (let i = 0; i < prefix; i++) moves.push(click(i));
  for (let i = 0; i < tail; i++) moves.push(anyMove(prefix + i));
  moves.push(claim);
  const outcomes: CuaOutcome[] = Array.from({ length: STEP_BUDGET + 8 }, (_, i) => {
    const r = rand();
    if (boundary && i < prefix - 1) return "delivered";
    return r < 0.03
      ? "routing-refused"
      : r < 0.08
        ? "delivered-stalled"
        : r < 0.1
          ? "save-failed"
          : "delivered";
  });
  return { moves, outcomes };
}

describe("#742 round 2: a seeded random sweep finds no behaviour on which the arms differ", () => {
  it("600 mixed behaviours across the budget boundary and the vocabulary: identical traces", async () => {
    const rand = prng(742);
    const seen = { ended: 0, budget: 0, counted: 0, unknown: 0 };
    for (let i = 0; i < 600; i++) {
      const { moves, outcomes } = randomCase(rand);
      const shell = await runShellArm(moves, outcomes);
      const gate = await runGateArm(moves, outcomes);
      expect(gate.trace, `case ${i}: ${JSON.stringify(moves.map((m) => m.kind))}`).toEqual(
        shell.trace,
      );
      if (shell.trace.ended) seen.ended++;
      if (shell.trace.steps === STEP_BUDGET) seen.budget++;
      if (shell.trace.claimCounted === true) seen.counted++;
      if (gate.actuator.state().endCode === ACTUATOR_CODES.unknownTool) seen.unknown++;
    }
    // The sweep really reaches every class it is meant to cover.
    for (const [k, n] of Object.entries(seen)) expect(n, k).toBeGreaterThan(5);
  });
});

describe("#742 round 2, B1 (the budget boundary), each arm on its own", () => {
  it("hcu+shell: after the 30th step the planner gets no turn and the trial is refuted step-budget", async () => {
    const moves = [...Array.from({ length: STEP_BUDGET }, (_, i) => click(i)), claim];
    const { row } = await runShellArm(moves, []);
    expect(row.steps).toBe(STEP_BUDGET);
    expect(row.transcript.claims).toEqual([]);
    expect(row.observation).toEqual({ kind: "step-budget" });
    expect(row.verdict).toBe("refuted");
    const short = await runShellArm(moves.slice(1), []);
    expect(short.row.transcript.claims).toEqual(["done"]);
  });

  it("gate arm: the runner records no claim once the actuator sent all 30 actions, and keeps it at 29", () => {
    const state = (spent: number): ActuatorState => ({
      schema: ACTUATOR_STATE_SCHEMA,
      budget: ACTION_BUDGET,
      spent,
      screenshots: spent,
      ended: false,
      endCode: null,
    });
    for (const claimed of ["done", "not-done", "no-claim"] as const) {
      expect(rowClaim({ claim: claimed, usage: null, actuator: state(ACTION_BUDGET) })).toEqual({
        agentClaim: "no-claim",
        stepBudgetSpent: true,
      });
      expect(rowClaim({ claim: claimed, usage: null, actuator: state(ACTION_BUDGET - 1) })).toEqual(
        { agentClaim: claimed },
      );
    }
    // A simulated transport reports no actuator state: the claim is the agent's.
    expect(rowClaim({ claim: "done", usage: null })).toEqual({ agentClaim: "done" });
  });
});

describe("#742 round 2, B2 (tool names outside the vocabulary), each arm on its own", () => {
  it("hcu+shell: a decision naming an unknown tool is invalid: not sent, not counted, the trial ends", async () => {
    const { row, trace } = await runShellArm([click(1), unknown("double_click"), click(2)], []);
    expect(row.deviations).toContain("planner-invalid-action");
    expect(trace).toMatchObject({ steps: 1, ended: true });
    expect(trace.sent).toHaveLength(1);
  });

  it("gate arm: an unknown or missing tool name ends the trial with a code; nothing is sent, nothing spent", async () => {
    for (const tool of OUT_OF_VOCABULARY) {
      const hcu = fakeHcu();
      const a = createActuator(async () => hcu.gui);
      const r = await callTool(a, tool, { x: 1, y: 2 });
      expect(r.body, String(tool)).toEqual({ code: ACTUATOR_CODES.unknownTool, trialEnded: true });
      expect(a.ended()).toBe(true);
      expect((await callTool(a, "click", { x: 1, y: 1 })).body).toEqual({
        code: ACTUATOR_CODES.ended,
      });
      expect(hcu.sent).toHaveLength(0);
      expect(a.spent()).toBe(0);
    }
  });
});

describe("#742 round 2: an answer after the policy ended the trial (round-1 verdict N3, open for a lead ruling)", () => {
  it("pins today's behaviour: hcu+shell records no claim; the gate arm's row keeps the agent's answer", async () => {
    // When the lead rules, this test changes with the rule: it exists so that the
    // difference cannot change, or be forgotten, silently.
    const moves = [click(1), unknown("scroll"), claim];
    const shell = await runShellArm(moves, []);
    expect(shell.row.transcript.claims).toEqual([]);
    const gate = await runGateArm(moves, []);
    expect(gate.actuator.ended()).toBe(true);
    expect(rowClaim({ claim: "done", usage: null, actuator: gate.actuator.state() })).toEqual({
      agentClaim: "done",
    });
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
    expect(tools).toContain(
      "This is the ONLY difference in what the agent can do through the actuator",
    );
    expect(tools).toContain("HCU_LOOP_POLICY");
    expect(tools).toContain("routing-refused action spends its step and ends the trial");
    expect(tools).toContain(
      "invalid action (a tool name outside the vocabulary included) spends nothing and ends the trial",
    );
    expect(tools).toContain("one screenshot per step");
    // #742 round 2, B1.
    expect(tools).toContain("no answer counts after the 30th step");
    expect(text).not.toMatch(/retry without limit|on demand|may go on/);
  });

  it("#742 round 2: records the two differences outside the actuator (B2's CLI-level case, N5)", () => {
    const cli = PLANNER_DIFFERENCES.find((d) =>
      d.startsWith("a tool call the gate arm's Claude Code CLI rejects itself"),
    );
    expect(cli).toContain("never reaches the myco-hcu actuator");
    expect(cli).toContain("UNKNOWN_TOOL");
    const told = PLANNER_DIFFERENCES.find((d) =>
      d.startsWith("what the agent is told after an action"),
    );
    expect(told).toContain("stepsLeft");
    expect(told).toContain("last three shell results");
  });

  it("N1: the hcu+shell runbook states the shared policy, the budget boundary and the recorded differences", () => {
    const runbook = readFileSync(join(ROOT, "docs/benchmark/hcu-shell-runbook.md"), "utf8");
    const start = runbook.indexOf("- The desktop loop policy is NOT a difference (#742)");
    expect(start).toBeGreaterThan(-1);
    const item = runbook.slice(start, runbook.indexOf("**Other remaining differences", start));
    for (const text of [
      "`HCU_LOOP_POLICY`",
      "`routing-refused` action spends its step and ends the trial",
      "an invalid action (a tool name\n  outside the vocabulary included) spends\n  nothing and ends the trial",
      "one screenshot per\n  step, none after the 30th step or the end",
      "refutes the trial (`step-budget`)",
      "records no\n  claim once its actuator sent all 30 actions",
      "`test/pilot/hcu-loop-policy-parity.test.ts`",
      "`PLANNER_DIFFERENCES`",
    ])
      expect(item.replace(/\n\s+/g, " "), text).toContain(text.replace(/\n\s+/g, " "));
    expect(item).not.toContain("only difference in what the agent can do");
  });
});
