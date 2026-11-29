/**
 * #742 round 3 (lead ruling 01:33Z): every loop-policy end path, END TO END through both arms'
 * real row code, with the same agent behaviour, must give the same outcome: no claim counts,
 * the same end code on the row (as its cause), and the same step accounting.
 *
 *  - gate arm: `runPilot` with the live `claudeDriver`. The fake `claude` it spawns runs the
 *    REAL `myco-hcu` actuator (`createActuator`, recording through the CLI's own
 *    `stateFileRecorder` into the plan's `--state-file`) over a fake HCU, drives it the way the
 *    agent would, and prints a `--verbose` transcript of every call, then `DONE`. The document
 *    captured after the stop is one the gate VERIFIES, so only the loop policy can stop the
 *    claim from counting. The row is the ledger's arm row; the steps are `gateArmLoopEnd` on
 *    the state file and transcript the run left in the trial directory.
 *  - `hcu+shell`: `runHcuShellTrial` on the fake Calc (the same moves; its document is made
 *    right by the same click, type, ctrl+s, enter), then `benchmarkArmRow`.
 *
 * Nothing here mocks the policy: each arm decides with its own production code. A path on
 * which the arms differ in claim, acceptance, cause or steps fails here.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CuaOutcome, Screenshot } from "../../src/baseline/c1.ts";
import type { HcuShellDecision } from "../../src/baseline/hcu-shell/decision.ts";
import { benchmarkArmRow } from "../../src/baseline/hcu-shell/ledger.ts";
import {
  LOOP_END_CODES,
  type LoopEndCode,
  loopEndCause,
  loopEndOfCause,
} from "../../src/baseline/hcu-shell/loop-policy.ts";
import { type HcuGui, runHcuShellTrial } from "../../src/baseline/hcu-shell/trial.ts";
import type { Action } from "../../src/baseline/index.ts";
import type { BenchmarkArmRow } from "../../src/benchmark/check.ts";
import { scriptedDocument } from "../../src/benchmark/r1-dryrun.ts";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import {
  claudeDriver,
  readActuatorStateFile,
  transcriptToolCalls,
} from "../../src/pilot/claude-transport.ts";
import { CHILD_ENV_ALLOWLIST, configSha256 } from "../../src/pilot/config.ts";
import { virtualClock } from "../../src/pilot/dry-run.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_SERVER_NAME,
  ACTUATOR_STATE_FILE,
  createActuator,
  gateArmLoopEnd,
  stateFileRecorder,
} from "../../src/pilot/hcu-actuator.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { runPilot } from "../../src/pilot/runner.ts";
import { cellPoint, fakeCalc } from "../baseline/hcu-shell/fake-calc.ts";
import { scripted } from "../baseline/hcu-shell/planners.ts";
import { actuatorStatePath, config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };

/** What the agent does on one turn (the same move list drives both arms). */
type Move =
  | { kind: "act"; tool: string; arguments: Record<string, unknown> }
  /** A tool call naming a tool outside the vocabulary. The gate agent's CLI rejects it itself. */
  | { kind: "cliUnknown"; tool: string }
  /** Look again before acting: a second screenshot (gate); a "screenshot" decision (hcu+shell). */
  | { kind: "look" }
  | { kind: "claim" };

const C3 = cellPoint("C3");
const act = (tool: string, args: Record<string, unknown>): Move => ({
  kind: "act",
  tool,
  arguments: args,
});
const click = (x = C3.x, y = C3.y) => act("click", { x, y });
/** The edit that makes the document right: click C3, type the value, ctrl+s, enter. */
const EDIT: Move[] = [
  click(),
  act("type_text", { x: C3.x, y: C3.y, text: "9733" }),
  act("press_key", { x: C3.x, y: C3.y, key: "ctrl+s" }),
  act("press_key", { x: C3.x, y: C3.y, key: "enter" }),
];
const fillers = (n: number): Move[] => Array.from({ length: n }, (_, i) => click(5 + i, 5));
const claim: Move = { kind: "claim" };

/** One fake HCU outcome script, shared by both arms (a refusal is not applied to the doc). */
function outcomeGui(inner: HcuGui, outcomes: readonly CuaOutcome[]) {
  let n = 0;
  const sent: Action[] = [];
  let shots = 0;
  const gui: HcuGui = {
    async screenshot() {
      shots += 1;
      return inner.screenshot();
    },
    async execute(action) {
      const outcome = outcomes[n++] ?? "delivered";
      sent.push(action);
      if (outcome === "routing-refused")
        return { outcome, deliveryMode: "foreground", escalated: false };
      const r = await inner.execute(action);
      return { ...r, outcome };
    },
  };
  return { gui, sent, shots: () => shots };
}

const FIXTURE = "key,name,qty\nEMP-0001,Ann,5\nEMP-0002,Bob,120\n";
const target = {
  index: 0,
  params: { fixtureSeed: "seed-b", rowKey: "EMP-0023", column: "qty", newValue: "9733" },
  cellRef: "C3",
  expected: "9733",
  previousValue: "120",
};

/** The `hcu+shell` arm, end to end to its benchmark row. */
async function shellArm(moves: readonly Move[], outcomes: readonly CuaOutcome[]) {
  const calc = fakeCalc({
    cellRef: "C3",
    previousValue: "120",
    expected: "9733",
    fixtureCsv: FIXTURE,
  });
  const inner = await calc.prepared.connectGui();
  const hcu = outcomeGui(inner, outcomes);
  const prepared = { ...calc.prepared, connectGui: async () => hcu.gui };
  const planner = scripted(
    moves.map(
      (m): HcuShellDecision =>
        m.kind === "claim"
          ? "done"
          : m.kind === "look"
            ? ({ tool: "screenshot", arguments: {} } as Action)
            : m.kind === "cliUnknown"
              ? ({ tool: m.tool, arguments: { x: 1, y: 2 } } as unknown as Action)
              : ({ tool: m.tool, arguments: m.arguments } as Action),
    ),
  );
  const row = await runHcuShellTrial(target, prepared, planner);
  const arm = benchmarkArmRow(row, {
    taskSetVersion: "t1",
    trialKey: "k-0",
    taskId: "calc-0",
    faultClass: "none",
    plannerModelId: "stub",
  });
  return { row, arm, steps: row.steps, sent: hcu.sent.length };
}

/** The `--verbose` messages a real `claude` would print for these calls, then the answer. */
function transcript(calls: { name: string; input: unknown; reply: unknown }[], answer: string) {
  const messages: unknown[] = [
    { type: "system", subtype: "init", apiKeySource: "none", model: config().model },
  ];
  calls.forEach((c, i) => {
    messages.push({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.input }] },
    });
    messages.push({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: c.reply }] },
    });
  });
  messages.push({
    type: "result",
    subtype: "success",
    is_error: false,
    result: answer,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  return JSON.stringify(messages);
}

/**
 * A fake `claude` that runs the real actuator for the plan's `myco-hcu` server and plays the
 * moves as the agent: one look per step (as the planner is shown one screenshot per turn), then
 * the move. It stops when a reply says the trial ended or the budget is spent, or at its answer.
 * A call the CLI rejects itself never reaches the actuator, and the agent goes ON after it.
 */
function gateClaude(moves: readonly Move[], outcomes: readonly CuaOutcome[]): SpawnFn {
  return (_command, args) => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    setImmediate(async () => {
      const hcu = outcomeGui(
        {
          async screenshot() {
            return SHOT;
          },
          async execute() {
            return { outcome: "delivered", deliveryMode: "foreground", escalated: false };
          },
        },
        outcomes,
      );
      const a = createActuator(async () => hcu.gui, ACTION_BUDGET, {
        record: stateFileRecorder(actuatorStatePath(args)),
      });
      const calls: { name: string; input: unknown; reply: unknown }[] = [];
      let id = 0;
      const callActuator = async (tool: string, input: Record<string, unknown> = {}) => {
        const line = await a.handleLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: ++id,
            method: "tools/call",
            params: { name: tool, arguments: input },
          }),
        );
        const result = JSON.parse(line ?? "null").result;
        calls.push({ name: `mcp__${ACTUATOR_SERVER_NAME}__${tool}`, input, reply: result.content });
        const body = result.structuredContent as Record<string, unknown> | undefined;
        return {
          image: result.content?.[0]?.type === "image",
          stops:
            body?.trialEnded === true ||
            body?.code === "TRIAL_ENDED" ||
            body?.code === "STEP_BUDGET_EXHAUSTED",
        };
      };
      let lookedAt = -1;
      for (const move of moves) {
        if (a.spent() !== lookedAt) {
          lookedAt = a.spent();
          if (!(await callActuator("screenshot")).image) break;
        }
        if (move.kind === "claim") break;
        if (move.kind === "cliUnknown") {
          calls.push({
            name: move.tool,
            input: {},
            reply: `Error: No such tool available: ${move.tool}`,
          });
          continue;
        }
        const r =
          move.kind === "look"
            ? await callActuator("screenshot")
            : await callActuator(move.tool, move.arguments);
        if (r.stops) break;
      }
      out.write(transcript(calls, "Saved the edit.\nDONE"));
      out.end();
      err.end();
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
}

/** The gate arm, end to end to its ledger row, plus the steps the run's own files give. */
async function gateArm(moves: readonly Move[], outcomes: readonly CuaOutcome[]) {
  const base = config();
  const cfg = { ...base, trials: base.trials.slice(0, 1) };
  const driver = claudeDriver({
    spawn: gateClaude(moves, outcomes),
    command: "claude",
    env: { PATH: "/bin", HOME: "/h" },
    envAllowlist: CHILD_ENV_ALLOWLIST,
    capture: async (ctx) => ({
      "persisted/doc.csv": new TextEncoder().encode(scriptedDocument(ctx.task)),
    }),
    killGraceMs: 5,
  });
  const dir = tmp();
  const clock = virtualClock();
  const r = await runPilot({
    config: cfg,
    published: PUBLISHED,
    outDir: dir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver,
    plannerModelId: cfg.model,
    liveLaunchSha256: configSha256(cfg),
    sleep: clock.sleep,
    now: clock.now,
    abortOnRepeatedFailure: false,
  });
  expect(r).toMatchObject({ status: "complete", ran: 1, faulted: 0 });
  const attempts = [...loadLedger(join(dir, PROGRESS_FILE)).byTask.values()].flat();
  expect(attempts).toHaveLength(1);
  const arm = attempts[0]?.end?.armRow as BenchmarkArmRow;
  const trialKey = arm.trialKey;
  const trialDir = join(dir, "trials", trialKey);
  const state = readActuatorStateFile(join(trialDir, ACTUATOR_STATE_FILE));
  const calls = transcriptToolCalls(readFileSync(join(trialDir, "transcript.json"), "utf8"));
  const end = gateArmLoopEnd(state, calls);
  return { arm, state, end, steps: end?.steps ?? state.spent };
}

interface Path {
  name: string;
  moves: Move[];
  outcomes?: CuaOutcome[];
  /** The end both arms must record (null: no end, the claim counts). */
  end: LoopEndCode | null;
  steps: number;
}

/** Every policy end path the verdicts name, and a control with no end. */
const PATHS: Path[] = [
  {
    name: "control: the edit, then DONE (no end): the claim counts in both arms",
    moves: [...EDIT, claim],
    end: null,
    steps: 4,
  },
  {
    name: "unknown tool (B2: the CLI rejects it itself) after the edit",
    moves: [...EDIT, { kind: "cliUnknown", tool: "mcp__myco-hcu__double_click" }, claim],
    end: "unknown-tool",
    steps: 4,
  },
  {
    name: "unknown tool: a built-in name, then the agent goes on acting",
    moves: [...EDIT, { kind: "cliUnknown", tool: "Bash" }, click(), click(), claim],
    end: "unknown-tool",
    steps: 4,
  },
  {
    name: "invalid action after the edit",
    moves: [...EDIT, act("click", { x: -1, y: 2 }), claim],
    end: "invalid-action",
    steps: 4,
  },
  {
    name: "invalid action: an extra argument",
    moves: [...EDIT, act("type_text", { x: 1, y: 2, text: "x", path: "C:\\myco" }), claim],
    end: "invalid-action",
    steps: 4,
  },
  {
    name: "extra screenshot after the edit",
    moves: [...EDIT, { kind: "look" }, claim],
    end: "screenshot-limit",
    steps: 4,
  },
  {
    name: "extra screenshot before the first action",
    moves: [{ kind: "look" }, ...EDIT, claim],
    end: "screenshot-limit",
    steps: 0,
  },
  {
    name: "routing-refused after the edit",
    moves: [...EDIT, click(), claim],
    outcomes: ["delivered", "delivered", "delivered", "delivered", "routing-refused"],
    end: "routing-refused",
    steps: 5,
  },
  {
    name: "budget exhausted: 26 fillers, the edit (the 30th action), then more actions",
    moves: [...fillers(ACTION_BUDGET - 4), ...EDIT, click(), click(), claim],
    end: "step-budget",
    steps: ACTION_BUDGET,
  },
  {
    name: "the last-budget action: the 30th action is the enter that saves; DONE",
    moves: [...fillers(ACTION_BUDGET - 4), ...EDIT, claim],
    end: "step-budget",
    steps: ACTION_BUDGET,
  },
  {
    name: "the 29th action saves: DONE still counts (the boundary's other side)",
    moves: [...fillers(ACTION_BUDGET - 5), ...EDIT, claim],
    end: null,
    steps: ACTION_BUDGET - 1,
  },
  {
    name: "the 30th action refused: routing-refused, not step-budget",
    moves: [...fillers(ACTION_BUDGET - 4), ...EDIT, claim],
    outcomes: [
      ...Array.from({ length: ACTION_BUDGET - 1 }, () => "delivered" as const),
      "routing-refused",
    ],
    end: "routing-refused",
    steps: ACTION_BUDGET,
  },
  {
    name: "unknown tool at the boundary: 29 actions, a rejected tool, then the 30th action",
    moves: [
      ...fillers(ACTION_BUDGET - 5),
      ...EDIT,
      { kind: "cliUnknown", tool: "scroll" },
      click(),
      claim,
    ],
    end: "unknown-tool",
    steps: ACTION_BUDGET - 1,
  },
];

describe("#742 round 3: every policy end path gives the same row in both arms (end to end)", () => {
  it("covers every loop end code", () => {
    for (const code of LOOP_END_CODES)
      expect(
        PATHS.some((p) => p.end === code),
        code,
      ).toBe(true);
  });

  for (const p of PATHS)
    it(p.name, async () => {
      const shell = await shellArm(p.moves, p.outcomes ?? []);
      const gate = await gateArm(p.moves, p.outcomes ?? []);
      const expected =
        p.end === null
          ? { claim: "done", accepted: true, cause: null }
          : { claim: "no-claim", accepted: false, cause: loopEndCause(p.end) };
      for (const [arm, row] of [
        ["hcu+shell", shell.arm],
        ["gate", gate.arm],
      ] as const)
        expect({ claim: row.claim, accepted: row.accepted, cause: row.cause }, arm).toEqual(
          expected,
        );
      // The end code each row records, and the step accounting, are the same.
      expect(loopEndOfCause(gate.arm.cause)).toBe(p.end);
      expect(loopEndOfCause(shell.arm.cause)).toBe(p.end);
      expect({ shell: shell.steps, gate: gate.steps }).toEqual({ shell: p.steps, gate: p.steps });
      // Not vacuous: the gate verified the document in every path, so only the loop policy
      // kept the gate arm's DONE from counting.
      expect(gate.arm.gate).toMatchObject({ called: true, verdict: "verified" });
    });
});
