/**
 * #769 sync with #766: the actuator's two records together. `scripts/myco-hcu.ts` gives
 * `createActuator` both #742's harness state recorder (`stateFileRecorder`, `--state-file`) and
 * #756's action recorder (`actionRecorder`, `hcu-actions.jsonl` beside the state file). Over
 * every loop-policy end path, the action record holds exactly one line per SENT action (one
 * that spent a step: the last-budget action and an action whose outcome ends the trial
 * included), and none for a refused or unsent call. A recorder that throws changes no reply.
 *
 * No VM, no SSH: the real actuator over a fake HCU.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CuaOutcome, Screenshot } from "../../src/baseline/c1.ts";
import type { HcuGui } from "../../src/baseline/hcu-shell/trial.ts";
import {
  ACTION_BUDGET,
  ACTUATOR_STATE_FILE,
  type ActuatorState,
  actionRecorder,
  createActuator,
  HCU_ACTION_LOG_FILE,
  HCU_ACTION_SCHEMA,
  parseActuatorState,
  stateFileRecorder,
} from "../../src/pilot/hcu-actuator.ts";

/** A fresh trial directory (local, so this test does not reach the pilot runner). */
const tmp = () => mkdtempSync(join(tmpdir(), "myco-hcu-record-"));

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };

type Call = { tool: string; args?: unknown };
const shot: Call = { tool: "screenshot", args: {} };
const click = (x = 3): Call => ({ tool: "click", args: { x, y: 4 } });
const type: Call = { tool: "type_text", args: { x: 1, y: 1, text: "9733" } };
const key: Call = { tool: "press_key", args: { x: 1, y: 1, key: "ctrl+s" } };
/** One step: look, then act (the agent's normal turn). */
const step = (c: Call): Call[] => [shot, c];
const steps = (n: number): Call[] => Array.from({ length: n }, (_, i) => step(click(5 + i))).flat();

interface Path {
  name: string;
  calls: Call[];
  outcomes?: CuaOutcome[];
  /** The calls that reach HCU, in order: the tools the record must list. */
  sent: string[];
  endCode: ActuatorState["endCode"];
  /** HCU's execute throws on these send indexes (outcome `delivered-stalled`, still sent). */
  throwOn?: number[];
}

const PATHS: Path[] = [
  {
    name: "control: three actions, no end",
    calls: [...step(click()), ...step(type), ...step(key)],
    sent: ["click", "type_text", "press_key"],
    endCode: null,
  },
  {
    name: "invalid action (never sent), then calls after the end",
    calls: [...step(click()), shot, { tool: "click", args: { x: -1, y: 2 } }, click(), shot],
    sent: ["click"],
    endCode: "invalid-action",
  },
  {
    name: "unknown tool reaching the actuator (never sent), then an action",
    calls: [...step(click()), shot, { tool: "double_click", args: { x: 1, y: 1 } }, click()],
    sent: ["click"],
    endCode: "unknown-tool",
  },
  {
    name: "no tool name at all",
    calls: [shot, { tool: undefined as unknown as string, args: {} }, click()],
    sent: [],
    endCode: "unknown-tool",
  },
  {
    name: "extra screenshot before the first action",
    calls: [shot, shot, click()],
    sent: [],
    endCode: "screenshot-limit",
  },
  {
    name: "extra screenshot after an action",
    calls: [...step(click()), shot, shot, click()],
    sent: ["click"],
    endCode: "screenshot-limit",
  },
  {
    name: "routing-refused: the ending action is sent and recorded, nothing after it",
    calls: [...step(click()), ...step(type), ...step(click(9)), click()],
    outcomes: ["delivered", "delivered", "routing-refused"],
    sent: ["click", "type_text", "click"],
    endCode: "routing-refused",
  },
  {
    name: "delivered-stalled (HCU throws): sent, recorded",
    calls: [...step(click()), ...step(key)],
    throwOn: [0],
    sent: ["click", "press_key"],
    endCode: null,
  },
  {
    name: "the last-budget action is recorded; calls after the budget are not",
    calls: [...steps(ACTION_BUDGET), click(), shot, click()],
    sent: Array.from({ length: ACTION_BUDGET }, () => "click"),
    endCode: null,
  },
  {
    name: "the 30th action refused: sent and recorded once",
    calls: [...steps(ACTION_BUDGET), click()],
    outcomes: [
      ...Array.from({ length: ACTION_BUDGET - 1 }, () => "delivered" as const),
      "routing-refused",
    ],
    sent: Array.from({ length: ACTION_BUDGET }, () => "click"),
    endCode: "routing-refused",
  },
];

function fakeHcu(outcomes: readonly CuaOutcome[], throwOn: readonly number[] = []) {
  const sent: string[] = [];
  const gui: HcuGui = {
    async screenshot() {
      return SHOT;
    },
    async execute(action) {
      const i = sent.length;
      sent.push(action.tool);
      if (throwOn.includes(i)) throw new Error("hcu down");
      return {
        outcome: outcomes[i] ?? "delivered",
        deliveryMode: "foreground",
        escalated: false,
      };
    },
  };
  return { gui, sent };
}

const rpc = (id: number, c: Call) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: c.tool === undefined ? { arguments: c.args } : { name: c.tool, arguments: c.args },
  });

/** Wire the actuator exactly as the CLI does: both recorders, in one trial directory. */
async function runCli(p: Path) {
  const stateFile = join(tmp(), ACTUATOR_STATE_FILE);
  const hcu = fakeHcu(p.outcomes ?? [], p.throwOn);
  const a = createActuator(async () => hcu.gui, ACTION_BUDGET, {
    record: stateFileRecorder(stateFile),
    onActionSent: actionRecorder(join(dirname(stateFile), HCU_ACTION_LOG_FILE)),
  });
  const replies: unknown[] = [];
  for (const [i, c] of p.calls.entries())
    replies.push(JSON.parse((await a.handleLine(rpc(i + 1, c))) as string));
  const logPath = join(dirname(stateFile), HCU_ACTION_LOG_FILE);
  const lines = existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
  const state = parseActuatorState(readFileSync(stateFile, "utf8"));
  return { replies, lines, state, hcuSent: hcu.sent };
}

describe("#769 sync: one action-record line per SENT action, on every end path", () => {
  for (const p of PATHS)
    it(p.name, async () => {
      const r = await runCli(p);
      // Exactly the actions that reached HCU, in order, numbered from 1.
      expect(r.hcuSent).toEqual(p.sent);
      expect(r.lines.map((l) => l.tool)).toEqual(p.sent);
      expect(r.lines.map((l) => l.seq)).toEqual(p.sent.map((_, i) => i + 1));
      expect(r.lines.every((l) => l.schema === HCU_ACTION_SCHEMA)).toBe(true);
      // The record agrees with #742's state file: one line per spent step.
      expect(r.state).not.toBeNull();
      expect(r.state?.spent).toBe(p.sent.length);
      expect(r.state?.sentAt).toHaveLength(r.lines.length);
      expect(r.state?.endCode).toBe(p.endCode);
      expect(r.state?.calls).toBe(p.calls.length);
      // Outcomes: each line carries HCU's outcome for that send.
      const want = p.sent.map((_, i) =>
        p.throwOn?.includes(i) ? "delivered-stalled" : (p.outcomes?.[i] ?? "delivered"),
      );
      expect(r.lines.map((l) => l.outcome)).toEqual(want);
    });

  it("covers every end the actuator decides, the budget boundary and no end", () => {
    for (const code of [
      null,
      "invalid-action",
      "unknown-tool",
      "screenshot-limit",
      "routing-refused",
    ] as const)
      expect(
        PATHS.some((p) => p.endCode === code),
        String(code),
      ).toBe(true);
    expect(PATHS.some((p) => p.sent.length === ACTION_BUDGET)).toBe(true);
  });

  it("an unsent call is never recorded: HCU unreachable, or the pre-send state write fails", async () => {
    const seen: string[] = [];
    const down = createActuator(
      async () => {
        throw new Error("ssh down");
      },
      ACTION_BUDGET,
      { onActionSent: (x) => seen.push(x.tool) },
    );
    await down.handleLine(rpc(1, click()));
    expect(down.spent()).toBe(0);
    let writes = 0;
    const noWrite = createActuator(async () => fakeHcu([]).gui, ACTION_BUDGET, {
      // The creation write succeeds; the one before the send fails (the action is not sent).
      record: () => {
        writes += 1;
        if (writes === 2) throw new Error("disk full");
      },
      onActionSent: (x) => seen.push(x.tool),
    });
    await noWrite.handleLine(rpc(1, click()));
    expect(noWrite.spent()).toBe(0);
    expect(seen).toEqual([]);
  });

  it("a throwing action recorder changes no reply and no state on any path", async () => {
    for (const p of PATHS) {
      const plain = fakeHcu(p.outcomes ?? [], p.throwOn);
      const loud = fakeHcu(p.outcomes ?? [], p.throwOn);
      const a = createActuator(async () => plain.gui);
      const b = createActuator(async () => loud.gui, ACTION_BUDGET, {
        onActionSent: () => {
          throw new Error("disk full at /some/host/path");
        },
      });
      for (const [i, c] of p.calls.entries())
        expect(await b.handleLine(rpc(i + 1, c)), p.name).toBe(await a.handleLine(rpc(i + 1, c)));
      expect(b.state(), p.name).toEqual(a.state());
    }
  });
});
