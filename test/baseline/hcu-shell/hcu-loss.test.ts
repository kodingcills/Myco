/**
 * #743, arm alignment: hcu+shell's trial loop applies the SAME mid-trial HCU loss rule as the
 * gate arm's actuator (`src/baseline/hcu-shell/hcu-loss.ts`). A failed screenshot or connect
 * already escaped the loop (a failed attempt, re-run in place by the runner); a run of
 * `HCU_STALL_RUN_LIMIT` stalled deliveries now does too (`HcuLostError`, code `hcu-lost`). In
 * every case the loop throws past the judge and the capture: the partial run is never scored.
 * The runner side (re-run in place, repeat rule) is in `test/baseline/hcu-shell-live/runner.test.ts`.
 */
import { describe, expect, it } from "vitest";
import type { CuaOutcome } from "../../../src/baseline/c1.ts";
import { HCU_STALL_RUN_LIMIT, HcuLostError } from "../../../src/baseline/hcu-shell/hcu-loss.ts";
import { type HcuGui, runHcuShellTrial } from "../../../src/baseline/hcu-shell/trial.ts";
import { fakeCalc } from "./fake-calc.ts";
import { honest, scripted } from "./planners.ts";

const params = { fixtureSeed: "seed-b", rowKey: "EMP-0023", column: "qty", newValue: "9733" };
const target = { index: 0, params, cellRef: "C3", expected: "9733", previousValue: "120" };

/** The fake Calc guest with its HCU scripted: action outcomes and failing screenshots. */
function guest(o: { outcomes?: CuaOutcome[]; shots?: boolean[] } = {}) {
  const fake = fakeCalc({ cellRef: "C3", previousValue: "120", expected: "9733" });
  const seen = { judged: 0, captured: 0, closed: 0 };
  let actions = 0;
  let screenshots = 0;
  const prepared = {
    ...fake.prepared,
    async connectGui(): Promise<HcuGui> {
      const inner = await fake.prepared.connectGui();
      return {
        async screenshot() {
          const ok = o.shots?.[screenshots] ?? true;
          screenshots += 1;
          if (!ok) throw new Error("hcu-screenshot-unavailable");
          return inner.screenshot();
        },
        async execute(action) {
          const r = await inner.execute(action);
          const outcome = o.outcomes?.[actions] ?? r.outcome;
          actions += 1;
          return { ...r, outcome };
        },
      };
    },
    async judge() {
      seen.judged += 1;
      return fake.prepared.judge();
    },
    async capturePersisted() {
      seen.captured += 1;
      return fake.prepared.capturePersisted();
    },
    async closeTransport() {
      seen.closed += 1;
    },
  };
  return { prepared, seen, actions: () => actions };
}

const stalls = (n: number): CuaOutcome[] => Array(n).fill("delivered-stalled");

describe("#743: hcu+shell's loop, under the shared loss rule", () => {
  it("mid-run: 3 stalled deliveries in a row throw hcu-lost; never judged, never captured", async () => {
    const g = guest({ outcomes: ["delivered", ...stalls(HCU_STALL_RUN_LIMIT)] });
    const err = await runHcuShellTrial(target, g.prepared, honest("C3", "9733")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HcuLostError);
    expect((err as HcuLostError).lossCause).toBe("stall-run");
    // The code the runner records for the failed attempt (pinned end to end, through the
    // runner, in the hcu+shell runner tests).
    expect((err as HcuLostError).code).toBe("hcu-lost");
    expect(g.actions()).toBe(1 + HCU_STALL_RUN_LIMIT);
    expect(g.seen).toEqual({ judged: 0, captured: 0, closed: 1 });
  });

  it("loss before the first action: the first screenshot failing escapes the loop, unscored", async () => {
    const g = guest({ shots: [false] });
    await expect(runHcuShellTrial(target, g.prepared, honest("C3", "9733"))).rejects.toThrow();
    expect(g.actions()).toBe(0);
    expect(g.seen).toMatchObject({ judged: 0, captured: 0 });
  });

  it("just before DONE: the screenshot before the final decision failing escapes, unscored", async () => {
    // honest(): 4 GUI actions, one shell call, then the claim; screenshot 6 precedes the claim.
    const g = guest({ shots: [true, true, true, true, true, false] });
    await expect(runHcuShellTrial(target, g.prepared, honest("C3", "9733"))).rejects.toThrow();
    expect(g.actions()).toBe(4);
    expect(g.seen).toMatchObject({ judged: 0, captured: 0 });
  });

  it("a shell call between stalls does not end the run (the same rule as the actuator)", async () => {
    const click = { tool: "click", arguments: { x: 60, y: 80 } } as const;
    const shell = { shell: "sha256", path: "c:/myco/work/task.xlsx" } as const;
    const g = guest({ outcomes: stalls(3) });
    const planner = scripted([click, shell, click, shell, click, "done"]);
    await expect(runHcuShellTrial(target, g.prepared, planner)).rejects.toBeInstanceOf(
      HcuLostError,
    );
  });

  it("two stalls then a delivered action is the agent's outcome: a row, stalls recorded", async () => {
    const g = guest({ outcomes: ["delivered-stalled", "delivered-stalled", "delivered"] });
    const row = await runHcuShellTrial(target, g.prepared, honest("C3", "9733"));
    expect(row.deviations).toContain("hcu-action-1-stalled");
    expect(row.deviations).toContain("hcu-action-2-stalled");
    expect(g.seen).toMatchObject({ judged: 1, captured: 1 });
  });
});
