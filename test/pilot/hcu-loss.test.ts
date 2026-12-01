/**
 * #743: HCU lost MID-TRIAL (after the agent started) is a harness fault, never an agent outcome.
 *
 * Unit level, fakes only (no VM, no SSH, no `claude`):
 *  - the shared loss rule (`src/baseline/hcu-shell/hcu-loss.ts`): connect failure, screenshot
 *    failure, `HCU_STALL_RUN_LIMIT` (3) stalled deliveries in a row;
 *  - the actuator applies it: it latches (codes only, no step spent, HCU not touched again) and
 *    tells its hook the cause once;
 *  - the session record the CLI writes for the harness (`src/pilot/hcu-actuator-record.ts`).
 *
 * The end-to-end path through `runPilot` (the attempt is kept, re-runs in place, the partial run
 * is never captured or scored, the repeat rule applies) is in `test/pilot/live-launch.test.ts`,
 * "#743".
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { CuaOutcome, Screenshot } from "../../src/baseline/c1.ts";
import {
  createStallRun,
  HCU_LOSS_CAUSES,
  HCU_LOST_CODE,
  HCU_STALL_RUN_LIMIT,
  type HcuLossCause,
  HcuLostError,
} from "../../src/baseline/hcu-shell/hcu-loss.ts";
import type { HcuGui } from "../../src/baseline/hcu-shell/trial.ts";
import { ACTION_BUDGET, ACTUATOR_CODES, createActuator } from "../../src/pilot/hcu-actuator.ts";
import {
  HCU_ACTUATOR_RECORD,
  HCU_ACTUATOR_RECORD_SCHEMA,
  latchCrashAsLost,
  readActuatorRecord,
  startActuatorRecord,
} from "../../src/pilot/hcu-actuator-record.ts";

/**
 * The repository root, computed here rather than imported from the shared pilot test helper:
 * that helper imports the pilot's run loop, which this file does not test, so CI's draft
 * related-test set for that loop stays narrow (the ci-hygiene planner test).
 */
const ROOT = resolve(import.meta.dirname, "..", "..");

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const HCU_TEXT = "HCU internal: C:\\Users\\myco\\secret-path timed out";

/**
 * A scripted fake HCU: `outcomes[i]` is the i-th action's delivery outcome (then `delivered`);
 * `shots[i]` false makes the i-th screenshot throw HCU text (then ok).
 */
function scriptedGui(o: { outcomes?: CuaOutcome[]; shots?: boolean[] } = {}) {
  let actions = 0;
  let screenshots = 0;
  const gui: HcuGui = {
    async screenshot() {
      const ok = o.shots?.[screenshots] ?? true;
      screenshots += 1;
      if (!ok) throw new Error(HCU_TEXT);
      return SHOT;
    },
    async execute() {
      const outcome = o.outcomes?.[actions] ?? "delivered";
      actions += 1;
      return { outcome, deliveryMode: "foreground", escalated: false };
    },
  };
  return { gui, actions: () => actions, screenshots: () => screenshots };
}

let nextId = 0;
async function call(
  actuator: ReturnType<typeof createActuator>,
  name: string,
  args?: unknown,
): Promise<Record<string, unknown>> {
  const id = ++nextId;
  const line = await actuator.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    }),
  );
  return JSON.parse(line ?? "null");
}
const body = (r: Record<string, unknown>) =>
  (r.result as { structuredContent?: Record<string, unknown> }).structuredContent;
const click = { x: 1, y: 1 };

/** An actuator over `gui` whose loss hook records every cause it is told. */
function watched(connect: () => Promise<HcuGui>, lostAtStart = false) {
  const losses: HcuLossCause[] = [];
  let connects = 0;
  const a = createActuator(
    () => {
      connects += 1;
      return connect();
    },
    ACTION_BUDGET,
    { lostAtStart, onLoss: (c) => losses.push(c) },
  );
  return { a, losses, connects: () => connects };
}

describe("#743: the shared loss rule", () => {
  it("is fixed: 3 stalled deliveries in a row; the causes are codes", () => {
    expect(HCU_STALL_RUN_LIMIT).toBe(3);
    expect([...HCU_LOSS_CAUSES]).toEqual([
      "connect",
      "screenshot",
      "stall-run",
      "restart",
      "crash",
      "session-exit",
      "state-record",
    ]);
    expect(HCU_LOST_CODE).toBe("hcu-lost");
    const e = new HcuLostError("stall-run");
    expect(e.code).toBe("hcu-lost");
    expect(e.lossCause).toBe("stall-run");
  });

  it("only an unbroken run of stalls reaches the limit; any other outcome ends the run", () => {
    const run = createStallRun();
    const seq: CuaOutcome[] = [
      "delivered-stalled",
      "delivered-stalled",
      "delivered",
      "delivered-stalled",
      "delivered-stalled",
      "routing-refused",
      "delivered-stalled",
      "delivered-stalled",
    ];
    expect(seq.map((o) => run.delivery(o))).toEqual(Array(seq.length).fill(false));
    expect(run.delivery("delivered-stalled")).toBe(true);
  });

  it("the limit is not configurable from the environment (fixed harness constant)", () => {
    const src = readFileSync(join(ROOT, "src/baseline/hcu-shell/hcu-loss.ts"), "utf8");
    expect(src).not.toMatch(/process\.|argv|getenv/);
    expect(src).toMatch(/export const HCU_STALL_RUN_LIMIT = 3;/);
  });
});

describe("#743: the actuator judges HCU lost, latches, and reports the cause once", () => {
  it("before the first action: a failed connect is a loss (connect); nothing is spent", async () => {
    const w = watched(async () => {
      throw new Error(`ssh: ${HCU_TEXT}`);
    });
    const r = await call(w.a, "screenshot");
    expect(body(r)).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(w.losses).toEqual(["connect"]);
    expect(body(await call(w.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(w.losses).toEqual(["connect"]);
    expect(w.a.spent()).toBe(0);
    expect(w.connects()).toBe(1);
    expect(JSON.stringify(r)).not.toContain("secret-path");
  });

  it("before the first action: the agent's first screenshot failing is a loss (screenshot)", async () => {
    const g = scriptedGui({ shots: [false] });
    const w = watched(async () => g.gui);
    const r = await call(w.a, "screenshot");
    expect(body(r)).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(JSON.stringify(r)).not.toContain("secret-path");
    expect(w.losses).toEqual(["screenshot"]);
    // Latched: HCU is not asked again, and an action is refused without spending a step.
    expect(body(await call(w.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(g.actions()).toBe(0);
    expect(g.screenshots()).toBe(1);
    expect(w.a.spent()).toBe(0);
  });

  it("mid-run: the third stalled delivery in a row is a loss (stall-run); later calls are refused", async () => {
    const g = scriptedGui({
      outcomes: [
        "delivered",
        "delivered",
        "delivered-stalled",
        "delivered-stalled",
        "delivered-stalled",
      ],
    });
    const w = watched(async () => g.gui);
    const replies = [];
    for (let i = 0; i < 5; i++) replies.push(body(await call(w.a, "click", click)));
    expect(replies.map((r) => r?.outcome)).toEqual([
      "delivered",
      "delivered",
      "delivered-stalled",
      "delivered-stalled",
      "delivered-stalled",
    ]);
    expect(w.losses).toEqual(["stall-run"]);
    expect(body(await call(w.a, "type_text", { ...click, text: "x" }))).toEqual({
      code: ACTUATOR_CODES.unavailable,
    });
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(g.actions()).toBe(5);
    // #743 round 3: one own-session screenshot after each of the first 4 actions; none after
    // the 5th (HCU was already lost) and none after the loss.
    expect(g.screenshots()).toBe(4);
    expect(w.a.spent()).toBe(5);
  });

  it("a send that throws counts as a stalled delivery toward the run (a dead channel)", async () => {
    const w = watched(async () => ({
      screenshot: async () => SHOT,
      execute: async () => {
        throw new Error(HCU_TEXT);
      },
    }));
    for (let i = 0; i < HCU_STALL_RUN_LIMIT; i++) await call(w.a, "click", click);
    expect(w.losses).toEqual(["stall-run"]);
  });

  it("a successful screenshot between stalls does not end the run (same rule as hcu+shell)", async () => {
    const g = scriptedGui({
      outcomes: ["delivered-stalled", "delivered-stalled", "delivered-stalled"],
    });
    const w = watched(async () => g.gui);
    for (let i = 0; i < 3; i++) {
      await call(w.a, "click", click);
      if (i < 2) expect(body(await call(w.a, "screenshot"))).toBeUndefined(); // an image
    }
    expect(w.losses).toEqual(["stall-run"]);
  });

  it("two stalls then a delivered action is not a loss (the rule does not over-fire)", async () => {
    const g = scriptedGui({
      outcomes: ["delivered-stalled", "delivered-stalled", "delivered", "delivered-stalled"],
    });
    const w = watched(async () => g.gui);
    for (let i = 0; i < 6; i++) await call(w.a, "click", click);
    expect(w.losses).toEqual([]);
    expect(body(await call(w.a, "click", click))?.outcome).toBe("delivered");
  });

  it("just before DONE: the agent's last screenshot failing is a loss (screenshot)", async () => {
    // Screenshots: agent, own-session after the click, agent, own-session after the key, agent.
    const g = scriptedGui({ shots: [true, true, true, true, false] });
    const w = watched(async () => g.gui);
    await call(w.a, "screenshot");
    await call(w.a, "click", click);
    await call(w.a, "screenshot");
    await call(w.a, "press_key", { ...click, key: "ctrl+s" });
    expect(w.losses).toEqual([]);
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(w.losses).toEqual(["screenshot"]);
  });

  it("an actuator started already lost (a restart) refuses everything and never connects", async () => {
    const w = watched(async () => scriptedGui().gui, true);
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(body(await call(w.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(w.connects()).toBe(0);
    expect(w.losses).toEqual([]);
    expect(w.a.spent()).toBe(0);
  });

  it("a hook that throws still leaves the actuator latched", async () => {
    const g = scriptedGui({ shots: [false] });
    const a = createActuator(async () => g.gui, ACTION_BUDGET, {
      onLoss: () => {
        throw new Error("disk full");
      },
    });
    expect(body(await call(a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(body(await call(a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(g.actions()).toBe(0);
  });

  it("a malformed call after a loss is still refused as malformed (validation first, codes only)", async () => {
    const w = watched(async () => scriptedGui({ shots: [false] }).gui);
    await call(w.a, "screenshot");
    // Sync with #769: a malformed call also ends the trial (#742 rule 2), so the reply carries
    // `trialEnded`; the loss stays latched and reported once.
    expect(body(await call(w.a, "click", { x: -1, y: 0 }))).toEqual({
      code: ACTUATOR_CODES.invalid,
      trialEnded: true,
    });
    expect(w.losses).toEqual(["screenshot"]);
    expect(w.a.spent()).toBe(0);
  });
});

describe("#743 round 3: the actuator checks the agent's OWN session", () => {
  /** An actuator whose hooks and HCU calls are logged in one ordered list. */
  function traced(o: { shots?: boolean[]; onConnect?: (a: () => void) => void } = {}) {
    const events: string[] = [];
    let shots = 0;
    let ended: () => void = () => {};
    const gui: HcuGui = {
      async screenshot() {
        const ok = o.shots?.[shots] ?? true;
        shots += 1;
        events.push(ok ? "screenshot" : "screenshot-failed");
        if (!ok) throw new Error(HCU_TEXT);
        return SHOT;
      },
      async execute() {
        events.push("execute");
        return { outcome: "delivered", deliveryMode: "foreground", escalated: false };
      },
    };
    const a = createActuator(
      async () => {
        events.push("connect");
        o.onConnect?.(() => ended());
        return gui;
      },
      ACTION_BUDGET,
      {
        onLoss: (c) => events.push(`lost:${c}`),
        onUnconfirmed: () => events.push("unconfirmed"),
        onHeld: () => events.push("held"),
      },
    );
    ended = () => a.sessionEnded();
    return { a, events };
  }

  it("unconfirmed is told BEFORE the session opens and before each action is sent; held only AFTER a screenshot on it", async () => {
    const t = traced();
    await call(t.a, "screenshot");
    await call(t.a, "click", click);
    await call(t.a, "type_text", { ...click, text: "x" });
    expect(t.events).toEqual([
      "unconfirmed",
      "connect",
      "screenshot",
      "held",
      "unconfirmed",
      "execute",
      "screenshot",
      "held",
      "unconfirmed",
      "execute",
      "screenshot",
      "held",
    ]);
  });

  it("the own-session screenshot after an action failing is a loss (screenshot): never held, later calls refused", async () => {
    const t = traced({ shots: [true, false] });
    await call(t.a, "screenshot");
    const r = await call(t.a, "click", click);
    // The action's own outcome is still reported (codes only); HCU is lost from here.
    expect(body(r)).toEqual({ outcome: "delivered", stepsLeft: ACTION_BUDGET - 1 });
    expect(JSON.stringify(r)).not.toContain("secret-path");
    expect(body(await call(t.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(t.events.slice(4)).toEqual([
      "unconfirmed",
      "execute",
      "screenshot-failed",
      "lost:screenshot",
    ]);
    expect(t.a.spent()).toBe(1);
  });

  it("the session ending after it opened is a loss at once (session-exit), with no call in flight", async () => {
    const t = traced();
    await call(t.a, "screenshot");
    t.a.sessionEnded();
    t.a.sessionEnded();
    expect(t.events.filter((e) => e.startsWith("lost:"))).toEqual(["lost:session-exit"]);
    // Sync with #769: no action since the first screenshot, so a second one ends the trial
    // (#742 rule 3) before the loss is looked at; the call after that is TRIAL_ENDED. Neither
    // reaches HCU, and the loss stays latched (`lost:session-exit`, once).
    expect(body(await call(t.a, "screenshot"))).toEqual({
      code: ACTUATOR_CODES.screenshotLimit,
      trialEnded: true,
    });
    expect(body(await call(t.a, "click", click))).toEqual({ code: ACTUATOR_CODES.ended });
    expect(t.events.filter((e) => e === "execute")).toEqual([]);
    expect(t.events.filter((e) => e.startsWith("screenshot"))).toEqual(["screenshot"]);
    expect(t.events.filter((e) => e.startsWith("lost:"))).toEqual(["lost:session-exit"]);
    expect(t.a.spent()).toBe(0);
  });

  it("#833 D1: a loss on the last budget action's own-session screenshot, then any call: STEP_BUDGET_EXHAUSTED, HCU not contacted, the loss latched once", async () => {
    // Shot 0 is the agent's; shots 1..30 are the actuator's after each action. The 30th fails.
    const g = scriptedGui({ shots: [...Array(ACTION_BUDGET).fill(true), false] });
    const w = watched(async () => g.gui);
    await call(w.a, "screenshot");
    for (let i = 0; i < ACTION_BUDGET; i += 1) await call(w.a, "click", click);
    expect(w.losses).toEqual(["screenshot"]);
    const before = { actions: g.actions(), screenshots: g.screenshots() };
    expect(body(await call(w.a, "click", click))).toEqual({ code: ACTUATOR_CODES.budget });
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.budget });
    expect({ actions: g.actions(), screenshots: g.screenshots() }).toEqual(before);
    expect(w.losses).toEqual(["screenshot"]);
    expect(w.a.spent()).toBe(ACTION_BUDGET);
  });

  it("#833 D1: an unknown tool after a loss: UNKNOWN_TOOL and the trial ends; the loss stays latched", async () => {
    const g = scriptedGui({ shots: [false] });
    const w = watched(async () => g.gui);
    expect(body(await call(w.a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(body(await call(w.a, "drag", click))).toEqual({
      code: ACTUATOR_CODES.unknownTool,
      trialEnded: true,
    });
    expect(body(await call(w.a, "click", click))).toEqual({ code: ACTUATOR_CODES.ended });
    expect(w.a.ended()).toBe(true);
    expect(w.losses).toEqual(["screenshot"]);
    expect(g.actions()).toBe(0);
  });

  it("#833 D1: the runbook states the composed replies after a loss, not 'every call ACTUATOR_UNAVAILABLE'", () => {
    const runbook = readFileSync(join(ROOT, "docs/benchmark/pilot-runbook.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    expect(runbook).not.toContain("refuses every call with `ACTUATOR_UNAVAILABLE`");
    for (const code of [
      "`TRIAL_ENDED` once the trial ended",
      "`STEP_BUDGET_EXHAUSTED` once the budget is spent",
      "`SCREENSHOT_LIMIT`, `INVALID_ACTION` or `UNKNOWN_TOOL` (each also ends the trial)",
      "`ACTUATOR_UNAVAILABLE` for every other call",
      "a trial end never clears or hides a loss",
      "its cause stays `restart` (the first `lost` cause written is final, #833 D2)",
      "(the directory of its `--state-file`, never its working directory, #833;",
      "is still logged `hcu-loss: <cause>` beside it (`logRecordedLoss`)",
    ])
      expect(runbook).toContain(code);
  });

  it("(sync #769) the session ending after it opened, then a valid click: ACTUATOR_UNAVAILABLE, nothing sent", async () => {
    // The original #743 case with a call the policy lets through: the loss answers it.
    const t = traced();
    await call(t.a, "screenshot");
    t.a.sessionEnded();
    expect(body(await call(t.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(body(await call(t.a, "click", click))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(t.events.filter((e) => e === "execute")).toEqual([]);
    expect(t.a.spent()).toBe(0);
    expect(t.a.ended()).toBe(false);
  });

  it("the session ending before the handshake finished is a failed connect; the pending call is refused and spends nothing", async () => {
    const t = traced({ onConnect: (end) => end() });
    const r = await call(t.a, "click", click);
    expect(body(r)).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(t.events).toEqual(["unconfirmed", "connect", "lost:connect"]);
    expect(t.a.spent()).toBe(0);
  });

  it("the session ending while a screenshot is in flight: never held, the agent gets a code", async () => {
    let a: ReturnType<typeof createActuator> | null = null;
    const events: string[] = [];
    a = createActuator(
      async () => ({
        async screenshot() {
          a?.sessionEnded();
          return SHOT;
        },
        async execute() {
          return { outcome: "delivered", deliveryMode: "foreground", escalated: false };
        },
      }),
      ACTION_BUDGET,
      { onLoss: (c) => events.push(`lost:${c}`), onHeld: () => events.push("held") },
    );
    expect(body(await call(a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(events).toEqual(["lost:session-exit"]);
  });

  it("an actuator that never opened a session tells neither hook (the record stays idle)", async () => {
    const t = traced();
    await call(t.a, "click", { x: -1, y: 0 });
    expect(t.events).toEqual([]);
  });
});

describe("#743: the actuator's session record (the harness's only view of a loss)", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "hcu-record-"));
  const raw = (d: string) => readFileSync(join(d, HCU_ACTUATOR_RECORD), "utf8");

  it("start writes exactly `idle`; the harness reads it as idle", () => {
    const d = dir();
    const rec = startActuatorRecord(d);
    expect(rec.restarted).toBe(false);
    expect(JSON.parse(raw(d))).toEqual({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "idle" });
    expect(readActuatorRecord(d)).toEqual({ state: "idle" });
  });

  it("round 3: unconfirmed and held are written exactly; lost is sticky (nothing is written after it)", () => {
    const d = dir();
    const rec = startActuatorRecord(d);
    rec.markUnconfirmed();
    expect(JSON.parse(raw(d))).toEqual({
      schema: HCU_ACTUATOR_RECORD_SCHEMA,
      state: "unconfirmed",
    });
    expect(readActuatorRecord(d)).toEqual({ state: "unconfirmed" });
    rec.markHeld();
    expect(JSON.parse(raw(d))).toEqual({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held" });
    expect(readActuatorRecord(d)).toEqual({ state: "held" });
    rec.markLost("session-exit");
    rec.markHeld();
    rec.markUnconfirmed();
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "session-exit" });
    // A restarted actuator's record is lost from the start: held can never be written.
    const again = startActuatorRecord(d);
    again.markHeld();
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
  });

  it("a loss overwrites it with `lost` and the cause; codes only", () => {
    const d = dir();
    startActuatorRecord(d).markLost("stall-run");
    expect(JSON.parse(raw(d))).toEqual({
      schema: HCU_ACTUATOR_RECORD_SCHEMA,
      state: "lost",
      cause: "stall-run",
    });
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "stall-run" });
  });

  it("a second start in the same trial directory is a restart: recorded lost (restart), never serving again", () => {
    const d = dir();
    startActuatorRecord(d).markLost("screenshot");
    const again = startActuatorRecord(d);
    expect(again.restarted).toBe(true);
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
    const d2 = dir();
    startActuatorRecord(d2);
    expect(startActuatorRecord(d2).restarted).toBe(true);
    expect(readActuatorRecord(d2)).toEqual({ state: "lost", cause: "restart" });
  });

  it("missing, unreadable or not exactly one known state is never read as held or idle (fail closed)", () => {
    expect(readActuatorRecord(dir())).toEqual({ state: "missing" });
    for (const text of [
      "",
      "not json",
      "[]",
      "null",
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "HELD" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "serving" }),
      JSON.stringify({ schema: "other/1", state: "held" }),
      JSON.stringify({ schema: "other/1", state: "idle" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held", cause: "x" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "idle", extra: 1 }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "lost", cause: "made-up" }),
    ]) {
      const d = dir();
      writeFileSync(join(d, HCU_ACTUATOR_RECORD), text);
      expect(readActuatorRecord(d), text).toEqual({ state: "lost", cause: "unknown" });
    }
    // A directory where the record should be is unreadable as a record: lost, not missing.
    const d = dir();
    mkdirSync(join(d, HCU_ACTUATOR_RECORD));
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "unknown" });
  });
});

describe("#743 round 2, B2: an actuator that dies after its record exists records `lost` (crash) first", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "hcu-crash-"));
  /** A stand-in for `process`: the two crash events, and `exit` recorded instead of run. */
  function fakeProcess() {
    const events = new EventEmitter();
    const exits: number[] = [];
    return {
      exits,
      emit: (e: "uncaughtException" | "unhandledRejection") => events.emit(e, new Error(HCU_TEXT)),
      proc: {
        on: (e: "uncaughtException" | "unhandledRejection", l: () => void) => events.on(e, l),
        exit: (code: number) => {
          exits.push(code);
          return undefined;
        },
      },
    };
  }

  for (const event of ["uncaughtException", "unhandledRejection"] as const)
    it(`${event}: the record says lost (crash), then the process exits 1; no error text is written`, () => {
      const d = dir();
      const p = fakeProcess();
      const rec = startActuatorRecord(d);
      latchCrashAsLost(p.proc, rec);
      rec.markHeld();
      expect(readActuatorRecord(d)).toEqual({ state: "held" });
      p.emit(event);
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "crash" });
      expect(p.exits).toEqual([1]);
      expect(readFileSync(join(d, HCU_ACTUATOR_RECORD), "utf8")).not.toContain("secret-path");
    });

  it("#833 D2: a restarted actuator that then crashes keeps its first cause, `restart`", () => {
    const d = dir();
    startActuatorRecord(d);
    const p = fakeProcess();
    const again = startActuatorRecord(d);
    latchCrashAsLost(p.proc, again);
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
    // The restarted CLI's first state write fails (the first actuator's state file exists):
    // the crash latch fires and must not overwrite the cause.
    p.emit("uncaughtException");
    expect(p.exits).toEqual([1]);
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
  });

  it("#833 D2: the first lost cause written is final; one whose write failed is not", () => {
    const d = dir();
    const rec = startActuatorRecord(d);
    rec.markLost("session-exit");
    rec.markLost("crash");
    rec.markLost("screenshot");
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "session-exit" });
    // A cause that never reached the file: the next one is recorded (still never `held`).
    const d2 = dir();
    const rec2 = startActuatorRecord(d2);
    rmSync(join(d2, HCU_ACTUATOR_RECORD));
    mkdirSync(join(d2, HCU_ACTUATOR_RECORD));
    expect(() => rec2.markLost("stall-run")).toThrow();
    rmSync(join(d2, HCU_ACTUATOR_RECORD), { recursive: true });
    rec2.markHeld();
    expect(readActuatorRecord(d2)).toEqual({ state: "missing" });
    rec2.markLost("crash");
    expect(readActuatorRecord(d2)).toEqual({ state: "lost", cause: "crash" });
  });

  it("a record that cannot be written still exits 1 (the harness's post-agent check is the backstop)", () => {
    const p = fakeProcess();
    latchCrashAsLost(p.proc, {
      restarted: false,
      markLost: () => {
        throw new Error("EROFS");
      },
      markUnconfirmed: () => {},
      markHeld: () => {},
    });
    p.emit("uncaughtException");
    expect(p.exits).toEqual([1]);
  });

  it("the actuator CLI installs the latch right after it creates the record", () => {
    const cli = readFileSync(join(ROOT, "scripts", "myco-hcu.ts"), "utf8");
    expect(cli).toMatch(
      /const record = startActuatorRecord\(trialDir\);\n(?:\/\/.*\n)*latchCrashAsLost\(process, record\);/,
    );
  });
});
