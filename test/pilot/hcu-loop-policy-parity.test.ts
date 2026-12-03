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
  LOOP_END_CODES,
  type LoopEndCode,
  outcomeEndsTrial,
  screenshotAllowed,
} from "../../src/baseline/hcu-shell/loop-policy.ts";
import {
  type HcuGui,
  hcuShellLoopEnd,
  runHcuShellTrial,
} from "../../src/baseline/hcu-shell/trial.ts";
import { PLANNER_DIFFERENCES } from "../../src/baseline/hcu-shell-live/planner.ts";
import type { Action } from "../../src/baseline/index.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_CODES,
  type Actuator,
  createActuator,
  gateArmLoopEnd,
  type TranscriptToolCall,
} from "../../src/pilot/hcu-actuator.ts";
import { HarnessFault, rowClaim } from "../../src/pilot/runner.ts";
import { fakeCalc } from "../baseline/hcu-shell/fake-calc.ts";
import { scripted } from "../baseline/hcu-shell/planners.ts";
import { actuatorRecord, config, ROOT } from "./helpers.ts";

/** `rowClaim`'s driver argument (#790 S4): the live transport's, or a simulated one. */
const LIVE = { simulated: false } as const;
const SIMULATED = { simulated: true } as const;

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
  /**
   * #742 round 3 (round-2 verdict B2): the same decision, but the gate agent's Claude Code CLI
   * rejects it itself (a name it was not given), so it never reaches the actuator and the agent
   * goes ON (the worst case). `hcu+shell` sees an unknown tool, exactly as for `unknown`.
   */
  | { kind: "cliUnknown"; tool: string }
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
const cliUnknown = (tool: string): Move => ({ kind: "cliUnknown", tool });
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
  /** The actions that reached HCU before the policy ended the trial (if it did). */
  sent: Action[];
  /** Steps spent by the end (or in all). */
  steps: number;
  /** Screenshots taken by the end (or in all). */
  screenshots: number;
  /** The policy ended the trial before the budget (any end code but `step-budget`). */
  ended: boolean;
  /**
   * #742 round 3 (lead ruling 01:33Z; round-2 verdict B1 item 3): whether an answer of DONE at
   * the end of this behaviour counts: the `hcu+shell` row's claim; the gate arm's row claim via
   * the runner's `rowClaim`. Compared for EVERY trial, ended ones included.
   */
  claimCounted: boolean;
  /** #742 round 3: the loop end each arm records (`hcuShellLoopEnd`, `gateArmLoopEnd`). */
  endCode: LoopEndCode | null;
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
              : m.kind === "cliUnknown"
                ? ({ tool: m.tool, arguments: { x: 1, y: 2 } } as unknown as Action)
                : (m.action as Action),
    ),
  );
  const row = await runHcuShellTrial(target, prepared, planner);
  const endCode = hcuShellLoopEnd(row);
  const trace: Trace = {
    sent: hcu.sent,
    steps: row.steps,
    screenshots: hcu.shots(),
    ended: endCode !== null && endCode !== "step-budget",
    claimCounted: row.claimedDone,
    endCode,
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
  // The transcript's tool calls, in order, as the transport reads them (#742 round 3).
  const toolCalls: TranscriptToolCall[] = [];
  const actuatorCall = (name: string | undefined, args?: unknown) => {
    toolCalls.push("actuator");
    return callTool(a, name, args);
  };
  // What had happened when the CLI rejected the first call itself (the agent goes on after it).
  let atCliEnd: { sent: number; shots: number } | null = null;
  let lookedAtStep = -1;
  for (const move of moves) {
    if (a.spent() !== lookedAtStep) {
      lookedAtStep = a.spent();
      const look = await actuatorCall("screenshot");
      if (!look.image) break;
    }
    if (move.kind === "claim") break;
    if (move.kind === "cliUnknown") {
      toolCalls.push("other");
      atCliEnd ??= { sent: hcu.sent.length, shots: a.screenshots() };
      // The CLI answers with an error and the agent moves on; the step is not spent, so it
      // does not look again.
      continue;
    }
    const r =
      move.kind === "look"
        ? await actuatorCall("screenshot")
        : move.kind === "unknown"
          ? await actuatorCall(move.tool, move.arguments)
          : await actuatorCall(move.action.tool, move.action.arguments);
    if (stops(r.body)) break;
  }
  // The agent then answers DONE; the row records what the runner's rule lets count.
  const state = a.state();
  const row = rowClaim({ claim: "done", usage: null, actuator: state, toolCalls }, LIVE);
  const counted = row.agentClaim;
  const end = gateArmLoopEnd(state, toolCalls);
  // #790 S6: the gate-arm row carries its steps, the very count the policy computes.
  expect(row.steps).toBe(end?.steps ?? state.spent);
  // A CLI-rejected call that ended the trial first: what the agent did after it is not the
  // trial's (the claim is void); the trace is what had happened by then.
  const before =
    toolCalls.indexOf("other") < 0 ? -1 : toolCalls.slice(0, toolCalls.indexOf("other")).length;
  const cliFirst =
    atCliEnd !== null &&
    end?.code === "unknown-tool" &&
    !(state.endedAt !== null && state.endedAt <= before);
  if (!cliFirst) {
    // Every actuator-level end stops HCU: nothing reached it after the end.
    expect(hcu.sent.length).toBe(end?.steps ?? state.spent);
  }
  // Sync with #767: after every sent action the actuator takes one screenshot of its own on
  // the same session (the harness's, never the agent's). HCU sees exactly those on top of the
  // agent's; the trace compares the agent's screenshots (rule 3) only.
  expect(hcu.shots()).toBe(a.screenshots() + hcu.sent.length);
  expect(state.screenshots).toBe(a.screenshots());
  const trace: Trace = {
    sent: cliFirst ? hcu.sent.slice(0, atCliEnd?.sent) : hcu.sent,
    // #790 S6: the row's own steps, compared with the hcu+shell row's `steps`.
    steps: row.steps ?? Number.NaN,
    screenshots: cliFirst ? (atCliEnd?.shots ?? 0) : a.screenshots(),
    ended: end !== null && end.code !== "step-budget",
    claimCounted: counted === "done",
    endCode: end?.code ?? null,
  };
  if (cliFirst) expect(end?.steps).toBe(atCliEnd?.sent);
  return { trace, actuator: a, hcu, toolCalls };
}

/** A trial the policy ended: no answer counts (#742 round 3), and this end code is recorded. */
const end = (code: LoopEndCode) => ({ claimCounted: false, endCode: code });

const SCENARIOS: {
  name: string;
  moves: Move[];
  outcomes?: CuaOutcome[];
  expected: Omit<Trace, "sent"> & { sentCount: number };
}[] = [
  {
    name: "three delivered actions, then an answer",
    moves: [click(1), typeText("9733"), click(2), claim],
    expected: {
      sentCount: 3,
      steps: 3,
      screenshots: 4,
      ended: false,
      claimCounted: true,
      endCode: null,
    },
  },
  {
    name: "rule 1: routing-refused on the 2nd action spends its step and ends the trial",
    moves: [click(1), click(2), click(3), typeText("x"), claim],
    outcomes: ["delivered", "routing-refused"],
    expected: { sentCount: 2, steps: 2, screenshots: 2, ended: true, ...end("routing-refused") },
  },
  {
    name: "rule 1: routing-refused on the first action",
    moves: [click(1), click(2), claim],
    outcomes: ["routing-refused"],
    expected: { sentCount: 1, steps: 1, screenshots: 1, ended: true, ...end("routing-refused") },
  },
  {
    name: "rule 1: stalled and save-failed do not end the trial",
    moves: [click(1), click(1), click(2), claim],
    outcomes: ["delivered-stalled", "save-failed"],
    expected: {
      sentCount: 3,
      steps: 3,
      screenshots: 4,
      ended: false,
      claimCounted: true,
      endCode: null,
    },
  },
  {
    name: "rule 2: an invalid action spends nothing and ends the trial (no retry)",
    moves: [click(1), invalid({ x: -1, y: 2 }), click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("invalid-action") },
  },
  {
    name: "rule 2: an extra argument is invalid",
    moves: [invalid({ x: 1, y: 2, path: "C:\\myco" }), click(2), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("invalid-action") },
  },
  {
    name: "rule 2: an over-long text is invalid",
    moves: [click(1), click(2), invalid({ x: 1, y: 2, text: "x".repeat(257) }, "type_text"), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true, ...end("invalid-action") },
  },
  {
    name: "rule 2: a key chord outside the grammar is invalid",
    moves: [invalid({ x: 1, y: 2, key: "ctrl s; rm" }, "press_key"), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("invalid-action") },
  },
  {
    // #742 round 2, B2: the verifier's probe. Before the fix the gate arm answered two JSON-RPC
    // errors and then sent the click; hcu+shell ended at the first decision.
    name: "rule 2 (B2): double_click, scroll, then a valid click: the first unknown tool ends the trial",
    moves: [unknown("double_click"), unknown("scroll"), click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("unknown-tool") },
  },
  {
    name: "rule 2 (B2): an unknown tool after two actions ends the trial; the later click is never sent",
    moves: [click(1), click(2), unknown("drag"), click(3), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true, ...end("unknown-tool") },
  },
  {
    name: "rule 2 (B2): a call naming no tool ends the trial",
    moves: [click(1), unknown(undefined), click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("unknown-tool") },
  },
  {
    name: "rule 3: looking a second time before the next action ends the trial",
    moves: [click(1), look, click(2), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("screenshot-limit") },
  },
  {
    name: "rule 3: looking twice before the first action ends the trial",
    moves: [look, click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("screenshot-limit") },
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
      endCode: "step-budget",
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
        endCode: n < STEP_BUDGET ? null : ("step-budget" as const),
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
      endCode: "step-budget",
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
      ...end("unknown-tool"),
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
      endCode: "step-budget",
    },
  },
  // #742 round 2, B2's class: every out-of-vocabulary name, first and after an action.
  ...OUT_OF_VOCABULARY.flatMap((tool) => [
    {
      name: `vocabulary (B2): ${JSON.stringify(tool ?? null)} as the first decision ends the trial`,
      moves: [unknown(tool), click(1), claim],
      expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("unknown-tool") },
    },
    {
      name: `vocabulary (B2): ${JSON.stringify(tool ?? null)} after an action ends the trial`,
      moves: [click(1), unknown(tool, {}), click(2), claim],
      expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("unknown-tool") },
    },
  ]),
  // #742 round 3 (round-2 verdict B2): a tool name the gate agent's CLI rejects itself. The
  // agent goes on after it (the worst case); the trial still ended there, in both arms.
  {
    name: "CLI-level (B2): a rejected tool as the first decision ends the trial",
    moves: [cliUnknown("mcp__myco-hcu__double_click"), click(1), click(2), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("unknown-tool") },
  },
  {
    name: "CLI-level (B2): a rejected tool after two actions ends the trial; the agent's later actions do not count",
    moves: [click(1), click(2), cliUnknown("Bash"), click(3), click(4), typeText("9733"), claim],
    expected: { sentCount: 2, steps: 2, screenshots: 3, ended: true, ...end("unknown-tool") },
  },
  {
    name: "CLI-level (B2) at the budget boundary: 29 actions, a rejected tool, then the 30th action: unknown-tool, 29 steps",
    moves: [
      ...Array.from({ length: STEP_BUDGET - 1 }, (_, i) => click(i)),
      cliUnknown("scroll"),
      click(99),
      claim,
    ],
    expected: {
      sentCount: STEP_BUDGET - 1,
      steps: STEP_BUDGET - 1,
      screenshots: STEP_BUDGET,
      ended: true,
      ...end("unknown-tool"),
    },
  },
  {
    name: "CLI-level (B2): a rejected tool, then an invalid call the actuator ends on: the CLI's end came first",
    moves: [click(1), cliUnknown("drag"), invalid({ x: -1, y: 0 }), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("unknown-tool") },
  },
  // #742 round 3: a look with arguments is still a look beyond this step's screenshot.
  {
    name: "rule 3: a second look with empty arguments ends the trial (screenshot-limit)",
    moves: [click(1), invalid({}, "screenshot"), claim],
    expected: { sentCount: 1, steps: 1, screenshots: 2, ended: true, ...end("screenshot-limit") },
  },
  {
    name: "rule 3: a second look with invalid arguments is screenshot-limit in both arms",
    moves: [invalid({ region: [0, 0, 1, 1] }, "screenshot"), click(1), claim],
    expected: { sentCount: 0, steps: 0, screenshots: 1, ended: true, ...end("screenshot-limit") },
  },
  {
    name: "rule 1 at the boundary: the 30th action refused is routing-refused, not step-budget",
    moves: [...Array.from({ length: STEP_BUDGET }, (_, i) => click(i)), claim],
    outcomes: [
      ...Array.from({ length: STEP_BUDGET - 1 }, () => "delivered" as const),
      "routing-refused",
    ],
    expected: {
      sentCount: STEP_BUDGET,
      steps: STEP_BUDGET,
      screenshots: STEP_BUDGET,
      ended: true,
      ...end("routing-refused"),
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
      afterEnd: "no-claim:any-loop-end-before-the-claim-turn",
      endCodes: [
        "routing-refused",
        "invalid-action",
        "unknown-tool",
        "screenshot-limit",
        "step-budget",
      ],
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
            endCode: trace.endCode,
          },
          arm,
        ).toEqual(rest);
      }
      // And to each other: the very same actions reached HCU, the same answer counts, and the
      // same end code is recorded.
      expect(gate.trace).toEqual(shell.trace);
    });

  it("#742 round 3: the matrix drives every loop end code through both arms", () => {
    const covered = new Set(SCENARIOS.map((sc) => sc.expected.endCode));
    for (const code of LOOP_END_CODES) expect(covered.has(code), code).toBe(true);
    // ...and the CLI-level unknown tool (B2) as its own path.
    expect(SCENARIOS.some((sc) => sc.moves.some((m) => m.kind === "cliUnknown"))).toBe(true);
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
    if (r < 0.07) return unknown(pick(OUT_OF_VOCABULARY));
    // #742 round 3: a name the gate agent's CLI rejects itself (B2).
    if (r < 0.09) return cliUnknown(pick(["Bash", "double_click", "mcp__myco-hcu__scroll"]));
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
    const seen: Record<string, number> = { counted: 0, cliLevel: 0 };
    for (const code of LOOP_END_CODES) seen[code] = 0;
    for (let i = 0; i < 600; i++) {
      const { moves, outcomes } = randomCase(rand);
      const shell = await runShellArm(moves, outcomes);
      const gate = await runGateArm(moves, outcomes);
      expect(gate.trace, `case ${i}: ${JSON.stringify(moves.map((m) => m.kind))}`).toEqual(
        shell.trace,
      );
      if (shell.trace.endCode !== null)
        seen[shell.trace.endCode] = (seen[shell.trace.endCode] ?? 0) + 1;
      if (shell.trace.claimCounted) seen.counted = (seen.counted ?? 0) + 1;
      if (shell.trace.endCode === "unknown-tool" && !gate.actuator.ended())
        seen.cliLevel = (seen.cliLevel ?? 0) + 1;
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
    const state = (spent: number) => actuatorRecord({ spent, screenshots: spent });
    for (const claimed of ["done", "not-done", "no-claim"] as const) {
      expect(
        rowClaim({ claim: claimed, usage: null, actuator: state(ACTION_BUDGET) }, SIMULATED),
      ).toEqual({
        agentClaim: "no-claim",
        loopEnd: "step-budget",
        steps: ACTION_BUDGET,
      });
      expect(
        rowClaim({ claim: claimed, usage: null, actuator: state(ACTION_BUDGET - 1) }, SIMULATED),
      ).toEqual({ agentClaim: claimed, steps: ACTION_BUDGET - 1 });
      // The same with the live transport's tool calls (#790 S4: a live report has both).
      const calls = (n: number): TranscriptToolCall[] =>
        Array.from({ length: n }, () => "actuator");
      expect(
        rowClaim(
          {
            claim: claimed,
            usage: null,
            actuator: state(ACTION_BUDGET),
            toolCalls: calls(ACTION_BUDGET),
          },
          LIVE,
        ),
      ).toEqual({ agentClaim: "no-claim", loopEnd: "step-budget", steps: ACTION_BUDGET });
      expect(
        rowClaim(
          {
            claim: claimed,
            usage: null,
            actuator: state(ACTION_BUDGET - 1),
            toolCalls: calls(ACTION_BUDGET - 1),
          },
          LIVE,
        ),
      ).toEqual({ agentClaim: claimed, steps: ACTION_BUDGET - 1 });
    }
    // A simulated transport reports no actuator state: the claim is the agent's.
    expect(rowClaim({ claim: "done", usage: null }, SIMULATED)).toEqual({ agentClaim: "done" });
  });

  it("#790 S4: a live report with no actuator state or no tool calls is a harness fault, never a trusted claim", () => {
    const state = actuatorRecord({ spent: 3, screenshots: 3 });
    const calls: TranscriptToolCall[] = ["actuator", "actuator", "actuator"];
    for (const claimed of ["done", "not-done", "no-claim"] as const)
      for (const rep of [
        { claim: claimed, usage: null },
        { claim: claimed, usage: null, actuator: state },
        { claim: claimed, usage: null, toolCalls: calls },
      ]) {
        let thrown: unknown;
        try {
          rowClaim(rep, LIVE);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, JSON.stringify(rep)).toBeInstanceOf(HarnessFault);
        expect((thrown as HarnessFault).harnessClass).toBe("transport-error");
      }
    // With both, the live report's claim stands (no end, 3 steps).
    expect(
      rowClaim({ claim: "done", usage: null, actuator: state, toolCalls: calls }, LIVE),
    ).toEqual({ agentClaim: "done", steps: 3 });
  });
});

describe("#742 round 2, B2 (tool names outside the vocabulary), each arm on its own", () => {
  it("hcu+shell: a decision naming an unknown tool is invalid: not sent, not counted, the trial ends", async () => {
    const { row, trace } = await runShellArm([click(1), unknown("double_click"), click(2)], []);
    expect(row.deviations).toContain("planner-invalid-action");
    expect(trace).toMatchObject({ steps: 1, ended: true });
    expect(trace.sent).toHaveLength(1);
  });

  it("round-2 verdict N2 (V14): after 30 actions an unknown tool, a look or an action is refused for the budget, and nothing ends or is sent", async () => {
    // The matrix's agent stops at the refused look, so it never sends these; here they are sent.
    for (const [name, args] of [
      ["scroll", { x: 1, y: 2 }],
      [undefined, { x: 1, y: 2 }],
      ["screenshot", undefined],
      ["screenshot", { region: 1 }],
      ["click", { x: 1, y: 1 }],
      ["click", { x: -1, y: 1 }],
    ] as const) {
      const hcu = fakeHcu();
      const a = createActuator(async () => hcu.gui);
      for (let i = 0; i < ACTION_BUDGET; i++) await callTool(a, "click", { x: i, y: i });
      expect((await callTool(a, name, args)).body, String(name)).toEqual({
        code: ACTUATOR_CODES.budget,
      });
      expect(a.state(), String(name)).toMatchObject({ ended: false, endCode: null, spent: 30 });
      expect(hcu.sent).toHaveLength(ACTION_BUDGET);
      // No agent screenshot; HCU saw only #767's harness screenshot after each sent action.
      expect(a.screenshots()).toBe(0);
      expect(hcu.shots()).toBe(ACTION_BUDGET);
      // The row's end is the budget: no claim counts, as in hcu+shell.
      expect(gateArmLoopEnd(a.state())).toEqual({ code: "step-budget", steps: ACTION_BUDGET });
    }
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

describe("#742 round 3: an answer after the policy ended the trial counts in neither arm (lead ruling 01:33Z)", () => {
  it("every actuator end voids the gate arm's DONE, with the end code, as hcu+shell records no claim", async () => {
    for (const [moves, outcomes, code] of [
      [[click(1), unknown("scroll"), claim], [], "unknown-tool"],
      [[click(1), invalid({ x: -1, y: 0 }), claim], [], "invalid-action"],
      [[click(1), look, claim], [], "screenshot-limit"],
      [[click(1), click(2), claim], ["routing-refused"], "routing-refused"],
    ] as const) {
      const shell = await runShellArm(moves, outcomes);
      expect(shell.row.transcript.claims, code).toEqual([]);
      const gate = await runGateArm(moves, outcomes);
      expect(gate.actuator.state()).toMatchObject({ ended: true, endCode: code });
      for (const claimed of ["done", "not-done", "no-claim"] as const)
        expect(
          rowClaim(
            {
              claim: claimed,
              usage: null,
              actuator: gate.actuator.state(),
              toolCalls: gate.toolCalls,
            },
            LIVE,
          ),
          `${code} ${claimed}`,
        ).toEqual({ agentClaim: "no-claim", loopEnd: code, steps: shell.row.steps });
    }
  });

  it("gateArmLoopEnd orders the actuator's end, the budget and a CLI-rejected call", () => {
    const calls = (n: number): TranscriptToolCall[] => Array.from({ length: n }, () => "actuator");
    const full = actuatorRecord({ spent: ACTION_BUDGET });
    // The budget alone.
    expect(gateArmLoopEnd(full, calls(ACTION_BUDGET))).toEqual({ code: "step-budget", steps: 30 });
    // A CLI-rejected call after the 30th action: the budget came first.
    expect(gateArmLoopEnd(full, [...calls(ACTION_BUDGET), "other"])).toEqual({
      code: "step-budget",
      steps: 30,
    });
    // A CLI-rejected call before the 30th action: it came first; 29 steps by then.
    expect(gateArmLoopEnd(full, [...calls(ACTION_BUDGET - 1), "other", "actuator"])).toEqual({
      code: "unknown-tool",
      steps: 29,
    });
    // The 30th action refused: the end, not the budget.
    const refused = actuatorRecord({
      spent: ACTION_BUDGET,
      ended: true,
      endCode: "routing-refused",
      endedAt: ACTION_BUDGET,
    });
    expect(gateArmLoopEnd(refused, calls(ACTION_BUDGET))).toEqual({
      code: "routing-refused",
      steps: 30,
    });
    // An actuator end on call 3, a CLI-rejected call after it: the actuator's end.
    const ended = actuatorRecord({
      spent: 2,
      ended: true,
      endCode: "invalid-action",
      endedAt: 3,
      calls: 4,
    });
    expect(gateArmLoopEnd(ended, [...calls(3), "other", "actuator"])).toEqual({
      code: "invalid-action",
      steps: 2,
    });
    // ...and before it: the CLI's.
    expect(gateArmLoopEnd(ended, [...calls(2), "other", ...calls(2)])).toEqual({
      code: "unknown-tool",
      steps: 2,
    });
    // Gate calls change nothing; no end at all is null.
    expect(gateArmLoopEnd(actuatorRecord({ spent: 3 }), ["gate", ...calls(3), "gate"])).toBeNull();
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
    // No agent screenshot; the one HCU saw is #767's harness screenshot after the refused action.
    expect(a.screenshots()).toBe(0);
    expect(hcu.shots()).toBe(1);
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
    // 4 for the agent, plus #767's harness screenshot after each of the 3 sent actions.
    expect(a.screenshots()).toBe(4);
    expect(hcu.shots()).toBe(4 + 3);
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
    // 1 for the agent, plus #767's harness screenshot after each of the 2 sent actions.
    expect(a.screenshots()).toBe(1);
    expect(hcu.shots()).toBe(1 + 2);
  });

  it("gate arm: no screenshot once the 30 actions are spent", async () => {
    const hcu = fakeHcu();
    const a = createActuator(async () => hcu.gui);
    for (let i = 0; i < ACTION_BUDGET; i++) await callTool(a, "click", { x: i, y: i });
    expect((await callTool(a, "screenshot")).body).toEqual({ code: ACTUATOR_CODES.budget });
    // No agent screenshot; HCU saw only #767's harness screenshot after each sent action.
    expect(a.screenshots()).toBe(0);
    expect(hcu.shots()).toBe(ACTION_BUDGET);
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
    // #742 round 3: any end before the claim turn, in both arms, with the same end code.
    expect(tools).toContain("Any end before the claim turn means no claim counts, in both arms");
    expect(tools).toContain("the same end code");
    expect(tools).toContain("a tool name the gate arm's Claude Code CLI rejects itself included");
    expect(text).not.toMatch(/retry without limit|on demand|may go on|agent can continue/);
  });

  it("#742 round 3: the CLI-level case is no longer a difference; one difference remains outside the actuator (N5)", () => {
    expect(
      PLANNER_DIFFERENCES.some(
        (d) => d.includes("rejects itself") && !d.startsWith("the agent's tools:"),
      ),
    ).toBe(false);
    const told = PLANNER_DIFFERENCES.find((d) =>
      d.startsWith("what the agent is told after an action"),
    );
    expect(told).toContain("stepsLeft");
    expect(told).toContain("last three shell results");
  });

  it("#742 round 3: the pilot runbook states the no-claim-after-an-end rule and the CLI-level end", () => {
    const runbook = readFileSync(join(ROOT, "docs/benchmark/pilot-runbook.md"), "utf8").replace(
      /\n\s+/g,
      " ",
    );
    for (const text of [
      "**No answer after an end counts** (#742 round 3, lead ruling 01:33Z)",
      "row cause `loop-end:step-budget: ...`",
      "**A tool the CLI rejects itself (#742 round 3, round-2 verdict B2).**",
      "Output that is not the `--verbose` message list is a harness fault (`transport-error`).",
      "The actuator refuses to start over an existing record.",
      "`test/pilot/hcu-policy-end-parity.test.ts`",
    ])
      expect(runbook, text).toContain(text);
    expect(runbook).not.toContain("open for a lead ruling, round-1 verdict N3");
    expect(runbook).not.toContain("the agent can continue, where such a decision ends");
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
      // #742 round 3.
      "Any end before the claim turn\n  means no claim counts, in both arms",
      "`loop-end:<code>: ...`",
      "A tool name the gate arm's Claude Code CLI rejects itself\n  ends that trial too",
      "`test/pilot/hcu-policy-end-parity.test.ts`",
    ])
      expect(item.replace(/\n\s+/g, " "), text).toContain(text.replace(/\n\s+/g, " "));
    expect(item).not.toContain("only difference in what the agent can do");
  });
});
