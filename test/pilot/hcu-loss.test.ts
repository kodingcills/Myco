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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  HCU_ACTUATOR_LOCK_WAIT_MS,
  HCU_ACTUATOR_LOST_MARKER,
  HCU_ACTUATOR_RECORD,
  HCU_ACTUATOR_RECORD_LOCK,
  HCU_ACTUATOR_RECORD_SCHEMA,
  latchCrashAsLost,
  readActuatorRecord,
  startActuatorRecord,
} from "../../src/pilot/hcu-actuator-record.ts";

/** #799 round 2: a record line as one actuator instance writes it. */
const INSTANCE = expect.stringMatching(/^[1-9][0-9]*-[0-9a-f]{16}$/);
const recordLine = (state: string, extra: object = {}) => ({
  schema: HCU_ACTUATOR_RECORD_SCHEMA,
  state,
  ...extra,
  instance: INSTANCE,
});
/** A well-formed record of `state`, as a fixture writes it. */
const fixture = (state: string) =>
  JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state, instance: "1-0123456789abcdef" });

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
    expect(JSON.parse(raw(d))).toEqual(recordLine("idle"));
    expect(readActuatorRecord(d)).toEqual({ state: "idle" });
  });

  it("round 3: unconfirmed and held are written exactly; lost is sticky (nothing is written after it)", () => {
    const d = dir();
    const rec = startActuatorRecord(d);
    rec.markUnconfirmed();
    expect(JSON.parse(raw(d))).toEqual(recordLine("unconfirmed"));
    expect(readActuatorRecord(d)).toEqual({ state: "unconfirmed" });
    rec.markHeld();
    expect(JSON.parse(raw(d))).toEqual(recordLine("held"));
    expect(readActuatorRecord(d)).toEqual({ state: "held" });
    rec.markLost("session-exit");
    rec.markHeld();
    rec.markUnconfirmed();
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "session-exit" });
    // A restarted actuator's record is lost from the start: held can never be written. The
    // sticky marker keeps the FIRST loss's cause (#799 round 2).
    const again = startActuatorRecord(d);
    again.markHeld();
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "session-exit" });
    expect(JSON.parse(raw(d))).toEqual(recordLine("lost", { cause: "restart" }));
  });

  it("a loss overwrites it with `lost` and the cause; codes only", () => {
    const d = dir();
    startActuatorRecord(d).markLost("stall-run");
    expect(JSON.parse(raw(d))).toEqual(recordLine("lost", { cause: "stall-run" }));
    // #799 round 2: the sticky marker holds the same line.
    expect(JSON.parse(readFileSync(join(d, HCU_ACTUATOR_LOST_MARKER), "utf8"))).toEqual(
      JSON.parse(raw(d)),
    );
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "stall-run" });
  });

  it("a second start in the same trial directory is a restart: recorded lost (restart), never serving again", () => {
    const d = dir();
    startActuatorRecord(d).markLost("screenshot");
    const again = startActuatorRecord(d);
    expect(again.restarted).toBe(true);
    // The first loss's cause stays in the marker; the record says restart.
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "screenshot" });
    expect(JSON.parse(raw(d))).toEqual(recordLine("lost", { cause: "restart" }));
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
      // #799 round 2: a plain state needs exactly a well-formed instance.
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held", instance: "" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held", instance: 7 }),
      JSON.stringify({
        schema: HCU_ACTUATOR_RECORD_SCHEMA,
        state: "held",
        instance: "0-0123456789abcdef",
      }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "held", instance: "1-0123" }),
      JSON.stringify({
        schema: HCU_ACTUATOR_RECORD_SCHEMA,
        state: "held",
        instance: "1-0123456789abcdef",
        x: 1,
      }),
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

  it("a record that cannot be written still exits 1 (the harness's post-agent check is the backstop)", () => {
    const p = fakeProcess();
    latchCrashAsLost(p.proc, {
      restarted: false,
      instance: "1-0123456789abcdef",
      markLost: () => {
        throw new Error("EROFS");
      },
      markUnconfirmed: () => {},
      markHeld: () => {},
      markClosed: () => false,
    });
    p.emit("uncaughtException");
    expect(p.exits).toEqual([1]);
  });

  it("the actuator CLI installs the latch right after it creates the record", () => {
    const cli = readFileSync(join(ROOT, "scripts", "myco-hcu.ts"), "utf8");
    expect(cli).toMatch(
      /const record = startActuatorRecord\(process\.cwd\(\)\);\n(?:\/\/.*\n)*latchCrashAsLost\(process, record\);/,
    );
  });
});

describe("#796: the clean-shutdown marker `closed` (the harness accepts only that)", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "hcu-closed-"));
  const raw = (d: string) => readFileSync(join(d, HCU_ACTUATOR_RECORD), "utf8");
  const listTools = (a: ReturnType<typeof createActuator>) =>
    a.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method: "tools/list" }));

  it("closed is written from idle and from held, exactly, and reads back as closed", () => {
    for (const before of ["idle", "held"] as const) {
      const d = dir();
      const rec = startActuatorRecord(d);
      if (before === "held") rec.markHeld();
      expect(rec.markClosed()).toBe(true);
      expect(JSON.parse(raw(d))).toEqual(recordLine("closed"));
      expect(readActuatorRecord(d)).toEqual({ state: "closed" });
    }
  });

  it("closed is never written after unconfirmed or lost (any cause, including a restart)", () => {
    const d1 = dir();
    const r1 = startActuatorRecord(d1);
    r1.markUnconfirmed();
    expect(r1.markClosed()).toBe(false);
    expect(readActuatorRecord(d1)).toEqual({ state: "unconfirmed" });
    for (const cause of HCU_LOSS_CAUSES) {
      const d = dir();
      const rec = startActuatorRecord(d);
      rec.markHeld();
      rec.markLost(cause);
      expect(rec.markClosed()).toBe(false);
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause });
    }
    const d2 = dir();
    startActuatorRecord(d2).markHeld();
    const again = startActuatorRecord(d2);
    expect(again.markClosed()).toBe(false);
    expect(readActuatorRecord(d2)).toEqual({ state: "lost", cause: "restart" });
  });

  it("closed is final: nothing written after it changes the record", () => {
    const d = dir();
    const rec = startActuatorRecord(d);
    rec.markHeld();
    rec.markClosed();
    rec.markUnconfirmed();
    rec.markHeld();
    rec.markLost("session-exit");
    expect(rec.markClosed()).toBe(false);
    expect(readActuatorRecord(d)).toEqual({ state: "closed" });
  });

  /**
   * #799 round 2, B1 (round-1 verdict): two actuator processes on ONE trial directory. A served
   * calls (`held`); B started (a restart) and recorded `lost`. A's later writes must never
   * replace B's loss: not `held` (A answering a call in flight), not `closed` (A's clean end).
   */
  it("B1: an older handle's held and closed never replace a newer handle's lost, on disk", () => {
    for (const aLast of ["idle", "held"] as const) {
      const d = dir();
      const a = startActuatorRecord(d);
      if (aLast === "held") a.markHeld();
      const b = startActuatorRecord(d);
      expect(b.restarted).toBe(true);
      expect(b.instance).not.toBe(a.instance);
      expect(JSON.parse(raw(d))).toEqual(recordLine("lost", { cause: "restart" }));
      // A answers a call that was in flight, then its input ends cleanly.
      a.markUnconfirmed();
      a.markHeld();
      expect(a.markClosed()).toBe(false);
      expect(JSON.parse(raw(d)).state).toBe("lost");
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
      expect(existsSync(join(d, HCU_ACTUATOR_RECORD_LOCK))).toBe(false);
    }
  });

  it("B1: closed is refused when the record on disk is not this handle's last line (any doubt)", () => {
    const doubts: [string, (d: string) => void][] = [
      // Another instance's well-formed held (never written by a real restart, but not ours).
      [
        "another instance",
        (d) => writeFileSync(join(d, HCU_ACTUATOR_RECORD), `${fixture("held")}\n`),
      ],
      ["record removed", (d) => rmSync(join(d, HCU_ACTUATOR_RECORD))],
      ["record garbled", (d) => writeFileSync(join(d, HCU_ACTUATOR_RECORD), "x")],
      [
        "a loss marker only",
        (d) => writeFileSync(join(d, HCU_ACTUATOR_LOST_MARKER), `${fixture("lost")}\n`),
      ],
    ];
    for (const [name, doubt] of doubts) {
      const d = dir();
      const a = startActuatorRecord(d);
      a.markHeld();
      doubt(d);
      expect(a.markClosed(), name).toBe(false);
      expect(readActuatorRecord(d).state, name).toBe("lost");
      expect(JSON.parse(raw(d)).state, name).toBe("lost");
    }
  });

  it("B1: a write that cannot take the record lock is refused and recorded lost (fail closed)", () => {
    const d = dir();
    const a = startActuatorRecord(d);
    a.markHeld();
    // A lock left behind by a process killed inside its critical section is never broken.
    writeFileSync(join(d, HCU_ACTUATOR_RECORD_LOCK), "");
    const started = Date.now();
    expect(a.markClosed()).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(HCU_ACTUATOR_LOCK_WAIT_MS - 50);
    expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "restart" });
    // The record itself could not be rewritten; the sticky marker decides.
    expect(JSON.parse(raw(d))).toEqual(recordLine("held"));
  });

  it("B1: the harness reads the loss marker first, whatever the record says", () => {
    for (const record of ["idle", "held", "closed"]) {
      const d = dir();
      writeFileSync(join(d, HCU_ACTUATOR_RECORD), fixture(record));
      expect(readActuatorRecord(d)).toEqual({ state: record });
      writeFileSync(
        join(d, HCU_ACTUATOR_LOST_MARKER),
        JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "lost", cause: "crash" }),
      );
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "crash" });
      writeFileSync(join(d, HCU_ACTUATOR_LOST_MARKER), "garbled");
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "unknown" });
      rmSync(join(d, HCU_ACTUATOR_LOST_MARKER));
      mkdirSync(join(d, HCU_ACTUATOR_LOST_MARKER));
      expect(readActuatorRecord(d)).toEqual({ state: "lost", cause: "unknown" });
    }
  });

  it("a malformed closed record is not closed", () => {
    for (const text of [
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "closed", after: "held" }),
      JSON.stringify({ schema: "other/1", state: "closed" }),
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "Closed" }),
    ]) {
      const d = dir();
      writeFileSync(join(d, HCU_ACTUATOR_RECORD), text);
      expect(readActuatorRecord(d), text).toEqual({ state: "lost", cause: "unknown" });
    }
  });

  it("shutdown: tools listed and no session ever opened is clean, with no screenshot and no connect", async () => {
    const g = scriptedGui();
    const w = watched(async () => g.gui);
    await listTools(w.a);
    expect(await w.a.shutdown()).toBe(true);
    expect(w.connects()).toBe(0);
    expect(g.screenshots()).toBe(0);
  });

  it("shutdown: tools never listed is not clean (Claude Code never took the tools)", async () => {
    const g = scriptedGui();
    const w = watched(async () => g.gui);
    expect(await w.a.shutdown()).toBe(false);
    // A tools/list sent as a notification (no id) is not an answered listing either.
    await w.a.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }));
    expect(await w.a.shutdown()).toBe(false);
    expect(w.losses).toEqual([]);
  });

  it("shutdown probe: an opened session takes ONE more screenshot on that same session; ok is clean and held", async () => {
    const g = scriptedGui();
    const held: string[] = [];
    let connects = 0;
    const a = createActuator(
      async () => {
        connects += 1;
        return g.gui;
      },
      ACTION_BUDGET,
      { onHeld: () => held.push("held") },
    );
    await listTools(a);
    await call(a, "screenshot");
    await call(a, "click", click);
    expect(g.screenshots()).toBe(2);
    expect(await a.shutdown()).toBe(true);
    expect(g.screenshots()).toBe(3);
    expect(connects).toBe(1);
    expect(held).toHaveLength(3);
    expect(a.spent()).toBe(1);
  });

  it("shutdown probe: its screenshot failing is a loss (screenshot), not clean", async () => {
    const g = scriptedGui({ shots: [true, true, false] });
    const w = watched(async () => g.gui);
    await listTools(w.a);
    await call(w.a, "screenshot");
    await call(w.a, "click", click);
    expect(await w.a.shutdown()).toBe(false);
    expect(w.losses).toEqual(["screenshot"]);
  });

  it("shutdown: after a loss (or a restart) it is never clean and HCU is not touched again", async () => {
    const g = scriptedGui({ shots: [false] });
    const w = watched(async () => g.gui);
    await listTools(w.a);
    await call(w.a, "screenshot");
    expect(w.losses).toEqual(["screenshot"]);
    expect(await w.a.shutdown()).toBe(false);
    expect(g.screenshots()).toBe(1);
    const r = watched(async () => g.gui, true);
    await listTools(r.a);
    expect(await r.a.shutdown()).toBe(false);
    expect(r.connects()).toBe(0);
  });

  it("the CLI writes closed ONLY on the normal end of its stdio loop, before closing its session; no signal or exit handler", () => {
    const cli = readFileSync(join(ROOT, "scripts", "myco-hcu.ts"), "utf8");
    expect(cli).toMatch(
      /await serveActuatorStdio\(actuator, process\.stdin, process\.stdout\);\n(?:\/\/.*\n)*if \(await actuator\.shutdown\(\)\) record\.markClosed\(\);\n\(session as HcuSession \| null\)\?\.close\(\);\n$/,
    );
    expect(cli.match(/markClosed/g)).toHaveLength(1);
    expect(cli).not.toMatch(/process\.(on|once|prependListener)\(\s*["'](SIG|exit|beforeExit)/);
  });
});
