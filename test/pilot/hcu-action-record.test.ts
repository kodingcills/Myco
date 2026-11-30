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
  ACTUATOR_CODES,
  ACTUATOR_STATE_FILE,
  type ActuatorState,
  actionRecorder,
  createActuator,
  gateArmLoopEnd,
  HCU_ACTION_LOG_FILE,
  HCU_ACTION_SCHEMA,
  parseActuatorState,
  stateFileRecorder,
} from "../../src/pilot/hcu-actuator.ts";
import {
  HCU_ACTUATOR_RECORD,
  readActuatorRecord,
  startActuatorRecord,
} from "../../src/pilot/hcu-actuator-record.ts";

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

/**
 * #769 sync with #767 (HCU actuator round 3: one session, latched loss, a harness screenshot
 * after every sent action, `hcu-actuator.json`). The CLI wires all three records into one trial
 * directory; `trial()` wires them the same way over a scripted HCU that logs every call.
 */
describe("#769 x #767: the loop policy, the action record and the HCU-loss latch together", () => {
  interface Script {
    outcomes?: CuaOutcome[];
    /** HCU screenshot calls (0-based, agent's and harness's alike) that fail. */
    failShots?: number[];
    /** A throwing action recorder (#766): it must change no reply. */
    loudRecorder?: boolean;
  }

  function trial(s: Script = {}) {
    const dir = tmp();
    const hcuLog: string[] = [];
    let shotCalls = 0;
    const gui: HcuGui = {
      async screenshot() {
        const i = shotCalls++;
        hcuLog.push("screenshot");
        if (s.failShots?.includes(i)) throw new Error("hcu text at /secret-path");
        return SHOT;
      },
      async execute(action) {
        const i = hcuLog.filter((e) => e.startsWith("execute")).length;
        hcuLog.push(`execute:${action.tool}`);
        return {
          outcome: s.outcomes?.[i] ?? "delivered",
          deliveryMode: "foreground",
          escalated: false,
        };
      },
    };
    const record = startActuatorRecord(dir);
    const sent: string[] = [];
    const onActionSent = actionRecorder(join(dir, HCU_ACTION_LOG_FILE));
    const a = createActuator(async () => gui, ACTION_BUDGET, {
      record: stateFileRecorder(join(dir, ACTUATOR_STATE_FILE)),
      onActionSent: (x) => {
        sent.push(x.tool);
        if (s.loudRecorder === true) throw new Error("disk full at /secret-path");
        onActionSent(x);
      },
      lostAtStart: record.restarted,
      onLoss: (cause) => record.markLost(cause),
      onUnconfirmed: () => record.markUnconfirmed(),
      onHeld: () => record.markHeld(),
    });
    let id = 0;
    let calls = 0;
    const call = async (c: Call) => {
      calls += 1;
      const reply = JSON.parse((await a.handleLine(rpc(++id, c))) as string) as {
        result: { structuredContent?: Record<string, unknown>; content?: { type: string }[] };
      };
      expect(JSON.stringify(reply)).not.toContain("secret-path");
      return reply.result.structuredContent ?? { image: reply.result.content?.[0]?.type };
    };
    const executes = () => hcuLog.filter((e) => e.startsWith("execute")).length;
    const hcuShots = () => hcuLog.filter((e) => e === "screenshot").length;
    const logLines = () => {
      const p = join(dir, HCU_ACTION_LOG_FILE);
      return existsSync(p)
        ? readFileSync(p, "utf8")
            .split("\n")
            .filter((l) => l !== "")
        : [];
    };
    const state = () => parseActuatorState(readFileSync(join(dir, ACTUATOR_STATE_FILE), "utf8"));
    return {
      a,
      dir,
      call,
      calls: () => calls,
      executes,
      hcuShots,
      hcuLog,
      sent,
      logLines,
      state,
      session: () => readActuatorRecord(dir),
    };
  }

  const UNAVAILABLE = { code: ACTUATOR_CODES.unavailable };
  const ENDED = { code: ACTUATOR_CODES.ended };
  const IMAGE = { image: "image" };

  // Item 2: the harness screenshot is the harness's, never the agent's.
  it("item 2: the harness screenshot after each sent action is not an agent screenshot, a step or a recorded action", async () => {
    const t = trial();
    expect(await t.call(shot)).toEqual(IMAGE);
    expect(await t.call(click(1))).toEqual({ outcome: "delivered", stepsLeft: ACTION_BUDGET - 1 });
    // HCU saw: the agent's look, the action, then the harness's look on the same session.
    expect(t.hcuLog).toEqual(["screenshot", "execute:click", "screenshot"]);
    // The harness look did not use up the agent's one look for this step (rule 3)...
    expect(await t.call(shot)).toEqual(IMAGE);
    // ...and a second agent look still ends the trial (it was the agent's, not the harness's).
    expect(await t.call(shot)).toEqual({ code: ACTUATOR_CODES.screenshotLimit, trialEnded: true });
    expect(t.a.screenshots()).toBe(2);
    expect(t.hcuShots()).toBe(3);
    expect(t.state()).toMatchObject({ spent: 1, screenshots: 2, calls: 4, sentAt: [2] });
    // Transcript accounting: the record counts the agent's 4 tool calls, nothing for the harness.
    expect(t.state()?.calls).toBe(t.calls());
    expect(t.logLines()).toHaveLength(1);
    expect(t.sent).toEqual(["click"]);
    expect(t.session()).toEqual({ state: "held" });
  });

  it("item 2: across the whole budget, 30 harness screenshots never shorten the agent's 30 looks or the 30 actions", async () => {
    const t = trial();
    for (let i = 0; i < ACTION_BUDGET; i++) {
      expect(await t.call(shot)).toEqual(IMAGE);
      expect(await t.call(click(i))).toMatchObject({ outcome: "delivered" });
    }
    expect(await t.call(shot)).toEqual({ code: ACTUATOR_CODES.budget });
    expect(await t.call(click(1))).toEqual({ code: ACTUATOR_CODES.budget });
    expect(t.a.screenshots()).toBe(ACTION_BUDGET);
    expect(t.hcuShots()).toBe(2 * ACTION_BUDGET);
    expect(t.executes()).toBe(ACTION_BUDGET);
    // Item 4: the last-budget action is recorded once, like every other sent action.
    expect(t.logLines()).toHaveLength(ACTION_BUDGET);
    expect(t.state()).toMatchObject({ spent: ACTION_BUDGET, screenshots: ACTION_BUDGET });
    expect(t.state()?.calls).toBe(t.calls());
    expect(gateArmLoopEnd(t.state() as ActuatorState)).toEqual({
      code: "step-budget",
      steps: ACTION_BUDGET,
    });
    expect(t.session()).toEqual({ state: "held" });
  });

  it("item 2/4: an action that ends the trial is confirmed on its own session, recorded once, and the end stands", async () => {
    const t = trial({ outcomes: ["delivered", "routing-refused"] });
    for (const c of step(click(1))) await t.call(c);
    await t.call(shot);
    expect(await t.call(click(2))).toEqual({
      outcome: "routing-refused",
      stepsLeft: ACTION_BUDGET - 2,
      trialEnded: true,
    });
    expect(t.hcuLog.slice(-2)).toEqual(["execute:click", "screenshot"]);
    expect(t.sent).toEqual(["click", "click"]);
    expect(t.logLines()).toHaveLength(2);
    expect(t.state()).toMatchObject({ ended: true, endCode: "routing-refused", spent: 2 });
    expect(t.session()).toEqual({ state: "held" });
  });

  // Item 3: loss versus trial end, both orders, and the reply precedence.
  it("item 3, loss THEN trial end: the loss stays recorded `lost`; HCU is never contacted again", async () => {
    const t = trial();
    for (const c of step(click(1))) await t.call(c);
    t.a.sessionEnded();
    expect(t.session()).toEqual({ state: "lost", cause: "session-exit" });
    const contacts = t.hcuLog.length;
    // Loss, trial running: a valid call is ACTUATOR_UNAVAILABLE (nothing sent, nothing spent).
    expect(await t.call(click(2))).toEqual(UNAVAILABLE);
    // The policy can still end the trial on a call that never reaches HCU (rule 2)...
    expect(await t.call({ tool: "click", args: { x: -1, y: 0 } })).toEqual({
      code: ACTUATOR_CODES.invalid,
      trialEnded: true,
    });
    // ...and from then on BOTH apply: the reply is TRIAL_ENDED, for every tool.
    for (const c of [click(3), shot, type, key]) expect(await t.call(c)).toEqual(ENDED);
    expect(t.hcuLog.length).toBe(contacts);
    expect(t.a.spent()).toBe(1);
    expect(t.state()).toMatchObject({ ended: true, endCode: "invalid-action", spent: 1 });
    expect(t.state()?.calls).toBe(t.calls());
    // The trial end did not mask the loss: still `lost`, so the harness faults the attempt.
    expect(t.session()).toEqual({ state: "lost", cause: "session-exit" });
    // Item 4: only the one action sent before the loss is in the action record.
    expect(t.logLines()).toHaveLength(1);
    expect(t.sent).toEqual(["click"]);
  });

  it("item 3, loss THEN trial end by an extra look: SCREENSHOT_LIMIT, then TRIAL_ENDED; still `lost`", async () => {
    const t = trial();
    await t.call(shot);
    t.a.sessionEnded();
    const contacts = t.hcuLog.length;
    expect(await t.call(shot)).toEqual({ code: ACTUATOR_CODES.screenshotLimit, trialEnded: true });
    expect(await t.call(click(1))).toEqual(ENDED);
    expect(t.hcuLog.length).toBe(contacts);
    expect(t.session()).toEqual({ state: "lost", cause: "session-exit" });
  });

  it("item 3, trial end THEN loss: the later loss is still recorded `lost`; replies stay TRIAL_ENDED", async () => {
    const t = trial({ outcomes: ["routing-refused"] });
    await t.call(shot);
    expect(await t.call(click(1))).toMatchObject({ trialEnded: true });
    expect(t.session()).toEqual({ state: "held" });
    t.a.sessionEnded();
    expect(t.session()).toEqual({ state: "lost", cause: "session-exit" });
    const contacts = t.hcuLog.length;
    // Both apply: TRIAL_ENDED wins, for every tool, valid or not; nothing reaches HCU.
    for (const c of [click(2), shot, type, key, { tool: "click", args: { x: -1, y: 0 } }])
      expect(await t.call(c)).toEqual(ENDED);
    expect(t.hcuLog.length).toBe(contacts);
    expect(t.state()).toMatchObject({ ended: true, endCode: "routing-refused", spent: 1 });
    expect(t.session()).toEqual({ state: "lost", cause: "session-exit" });
    expect(t.logLines()).toHaveLength(1);
  });

  it("item 3, both on ONE call: the ending action's harness screenshot fails; ended AND lost", async () => {
    // HCU screenshots: 0 = the agent's look, 1 = the harness's look after the refused action.
    const t = trial({ outcomes: ["routing-refused"], failShots: [1] });
    await t.call(shot);
    expect(await t.call(click(1))).toEqual({
      outcome: "routing-refused",
      stepsLeft: ACTION_BUDGET - 1,
      trialEnded: true,
    });
    expect(t.session()).toEqual({ state: "lost", cause: "screenshot" });
    expect(t.state()).toMatchObject({ ended: true, endCode: "routing-refused", screenshots: 1 });
    expect(await t.call(click(2))).toEqual(ENDED);
    expect(t.executes()).toBe(1);
    expect(t.logLines()).toHaveLength(1);
  });

  it("item 3: a failed harness screenshot is a loss (`screenshot`), not an agent screenshot; later calls are refused", async () => {
    const t = trial({ failShots: [1] });
    await t.call(shot);
    // The action's own outcome is still the reply (codes only); HCU is lost from here.
    expect(await t.call(click(1))).toEqual({ outcome: "delivered", stepsLeft: ACTION_BUDGET - 1 });
    expect(t.session()).toEqual({ state: "lost", cause: "screenshot" });
    expect(t.a.screenshots()).toBe(1);
    expect(await t.call(click(2))).toEqual(UNAVAILABLE);
    expect(t.executes()).toBe(1);
    expect(t.a.ended()).toBe(false);
    expect(t.logLines()).toHaveLength(1);
  });

  // Item 4: onActionSent, once per SENT action, never for refused / unsent / after-loss calls.
  it("item 4: onActionSent never fires after a loss, and a throwing recorder changes no reply or record", async () => {
    const script = [shot, click(1), "lose", click(2), shot, type] as const;
    const run = async (loud: boolean) => {
      const t = trial({ loudRecorder: loud });
      const replies: unknown[] = [];
      for (const c of script) {
        if (c === "lose") t.a.sessionEnded();
        else replies.push(await t.call(c));
      }
      return { t, replies };
    };
    const quiet = await run(false);
    const loud = await run(true);
    expect(loud.replies).toEqual(quiet.replies);
    expect(loud.t.state()).toEqual(quiet.t.state());
    expect(loud.t.session()).toEqual(quiet.t.session());
    expect(quiet.t.sent).toEqual(["click"]);
    expect(loud.t.sent).toEqual(["click"]);
    expect(quiet.t.logLines()).toHaveLength(1);
    expect(loud.t.logLines()).toHaveLength(0);
  });

  it("item 4: the CLI wiring leaves all three records in the one trial directory", async () => {
    const t = trial();
    for (const c of step(click(1))) await t.call(c);
    for (const name of [ACTUATOR_STATE_FILE, HCU_ACTION_LOG_FILE, HCU_ACTUATOR_RECORD])
      expect(existsSync(join(t.dir, name)), name).toBe(true);
    const cli = readFileSync(join(import.meta.dirname, "..", "..", "scripts/myco-hcu.ts"), "utf8");
    // #833 hardening: all three from `--state-file`, which the plan pins to
    // `{TRIAL_DIR}/actuator-state.json`: the session record and the action record in its
    // directory, never the working directory (the real-CLI proof is in hcu-ssh-env.test.ts).
    expect(cli).toContain("const trialDir = dirname(stateFile);");
    expect(cli).toContain("startActuatorRecord(trialDir)");
    expect(cli).toContain("stateFileRecorder(stateFile)");
    expect(cli).toContain("actionRecorder(join(trialDir, HCU_ACTION_LOG_FILE))");
    expect(cli).not.toContain("process.cwd()");
  });
});

describe("#833 D4: the agent's session dies while an action is in flight", () => {
  /**
   * The CLI's wiring (state, action and session records in one trial directory), over an HCU
   * whose session ends DURING the send: `execute` latches the end (`sessionEnded`, as the CLI's
   * `HcuSession.onEnd` would) and then reports `outcome`, or throws when `outcome` is null.
   */
  async function dyingMidAction(outcome: CuaOutcome | null) {
    const dir = tmp();
    const record = startActuatorRecord(dir);
    let screenshots = 0;
    let a: ReturnType<typeof createActuator> | null = null;
    const gui: HcuGui = {
      async screenshot() {
        screenshots += 1;
        return SHOT;
      },
      async execute() {
        a?.sessionEnded();
        if (outcome === null) throw new Error("C:\\Users\\myco\\secret-path: pipe closed");
        return { outcome, deliveryMode: "foreground", escalated: false };
      },
    };
    a = createActuator(async () => gui, ACTION_BUDGET, {
      record: stateFileRecorder(join(dir, ACTUATOR_STATE_FILE)),
      onActionSent: actionRecorder(join(dir, HCU_ACTION_LOG_FILE)),
      lostAtStart: record.restarted,
      onLoss: (cause) => record.markLost(cause),
      onUnconfirmed: () => record.markUnconfirmed(),
      onHeld: () => record.markHeld(),
    });
    const replies: Record<string, unknown>[] = [];
    for (const [i, c] of [shot, click(1), click(2)].entries())
      replies.push(
        JSON.parse(
          (await a.handleLine(
            JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: c.tool, arguments: c.args },
            }),
          )) as string,
        ),
      );
    const lines = readFileSync(join(dir, HCU_ACTION_LOG_FILE), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const sc = (r: Record<string, unknown>) =>
      (r.result as { structuredContent?: unknown }).structuredContent;
    return { a, dir, lines, replies: replies.map(sc), screenshots: () => screenshots };
  }

  for (const [label, outcome, recorded] of [
    ["the send still reports delivered", "delivered", "delivered"],
    ["the send throws", null, "delivered-stalled"],
  ] as const)
    it(`${label}: the sent action is recorded exactly once, no harness screenshot is taken, the record says lost (session-exit)`, async () => {
      const t = await dyingMidAction(outcome);
      expect(t.lines.map((l) => [l.seq, l.tool, l.outcome])).toEqual([[1, "click", recorded]]);
      // Only the agent's first screenshot: nothing reached HCU after the session ended.
      expect(t.screenshots()).toBe(1);
      expect(readActuatorRecord(t.dir)).toEqual({ state: "lost", cause: "session-exit" });
      expect(t.replies[1]).toEqual({
        outcome: recorded,
        stepsLeft: ACTION_BUDGET - 1,
      });
      // The next action is refused after the loss and never recorded.
      expect(t.replies[2]).toEqual({ code: ACTUATOR_CODES.unavailable });
      expect(t.a.spent()).toBe(1);
      expect(JSON.stringify(t.replies)).not.toContain("secret-path");
      expect(readFileSync(join(t.dir, HCU_ACTION_LOG_FILE), "utf8")).not.toContain("secret-path");
    });
});
