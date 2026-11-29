/**
 * #751 (speed plan lever L0): per-step `modelLatencyMs` and `actionLatencyMs` on the baseline
 * rows (C1 and hcu+shell). The real trial loops run against scripted planners and fake guests,
 * on an injected clock that only the fakes advance, so every latency is exact. Measurement
 * only: no verdict reads these fields. No VM, no model, no network.
 */
import { describe, expect, it, vi } from "vitest";
import type { Mcp } from "../../src/baseline/c1.ts";
import { type PreparedC1, runC1Trial, STEP_BUDGET } from "../../src/baseline/c1-trial.ts";
import type { HcuShellDecision } from "../../src/baseline/hcu-shell/decision.ts";
import { runHcuShellTrial } from "../../src/baseline/hcu-shell/trial.ts";
import { type BaselineRow, isBaselineRow, stepLatencyOk } from "../../src/baseline/index.ts";
import type { Planner } from "../../src/baseline/planner.ts";
import { DOC, fakeCalc, GROUND_TRUTH_FILE } from "./hcu-shell/fake-calc.ts";
import { edit, scripted } from "./hcu-shell/planners.ts";

/** A clock only the fakes move. */
function manualClock() {
  let t = 1_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const MODEL_MS = 1_200;
const ACTION_MS = 50;
const SHELL_MS = 300;
const SCREENSHOT_MS = 999;

describe("#751: C1 rows carry each turn's model and action latency", () => {
  const params = { fixtureSeed: "s", rowKey: "r", column: "B", newValue: "1" };

  function c1Run(clock: ReturnType<typeof manualClock>) {
    const mcp: Mcp = {
      request: vi.fn(async (method: string, p: { name?: string }) => {
        if (method === "initialize") return { protocolVersion: "2025-11-25" };
        if (p.name === "get_window_state") {
          // The screenshot is not the model's time: it must not count as model latency.
          clock.advance(SCREENSHOT_MS);
          return {
            content: [{ type: "image", mimeType: "image/png", data: "eA==" }],
            structuredContent: { element_token: "e" },
          };
        }
        clock.advance(ACTION_MS);
        return { structuredContent: { verified: true } };
      }),
      notify: vi.fn(async () => {}),
    };
    const prepared: PreparedC1 = {
      driver: {
        hostVersion: "0.56.4",
        guestVersion: "0.56.4",
        pipeReachable: true,
        sessionIdentityMatches: true,
      },
      resetMs: 1,
      acPower: true,
      caffeinate: true,
      loadAvg1: 0,
      window: { pid: 1, window_id: 2 },
      connect: async () => mcp,
      closeTransport: async () => {},
      judge: async () => ({ kind: "persisted", actual: "1", expected: "1" }),
      audit: async () => true,
      clock: clock.now,
    };
    let issued = 0;
    const planner = {
      paid: true,
      calls: [],
      async act() {
        clock.advance(MODEL_MS + issued);
        issued++;
        if (issued > 2) return { decision: "done" as const, calls: [] };
        return { decision: { tool: "click", arguments: { x: 10, y: 20 } }, calls: [] };
      },
    } as unknown as Planner;
    return runC1Trial(
      { index: 0, params, cellRef: "B2", expected: "1", previousValue: "0" },
      prepared,
      planner,
    );
  }

  it("two actions then a claim: one entry per turn, the claim turn has no action", async () => {
    const row = await c1Run(manualClock());
    expect(row.steps).toBe(2);
    expect(row.stepLatency).toEqual([
      { step: 1, modelLatencyMs: MODEL_MS, actionLatencyMs: ACTION_MS },
      { step: 2, modelLatencyMs: MODEL_MS + 1, actionLatencyMs: ACTION_MS },
      { step: null, modelLatencyMs: MODEL_MS + 2, actionLatencyMs: null },
    ]);
    expect(isBaselineRow(row)).toBe(true);
  });
});

describe("#751: hcu+shell rows carry each turn's model and action latency", () => {
  const params = { fixtureSeed: "seed-b", rowKey: "EMP-0023", column: "qty", newValue: "9733" };
  const target = { index: 0, params, cellRef: "C3", expected: "9733", previousValue: "120" };

  async function hcuRun(
    script: (HcuShellDecision | undefined)[],
    opts: { shellThrows?: boolean } = {},
  ) {
    const clock = manualClock();
    const fake = fakeCalc({ cellRef: "C3", previousValue: "120", expected: "9733" });
    const gui = await fake.prepared.connectGui();
    const prepared = {
      ...fake.prepared,
      clock: clock.now,
      connectGui: async () => ({
        ...gui,
        screenshot: async () => {
          clock.advance(SCREENSHOT_MS);
          return gui.screenshot();
        },
        execute: async (a: Parameters<typeof gui.execute>[0]) => {
          clock.advance(ACTION_MS);
          return gui.execute(a);
        },
      }),
      shell: {
        run: async (r: Parameters<typeof fake.prepared.shell.run>[0]) => {
          clock.advance(SHELL_MS);
          // The guest transport dropped after the call had already spent its time.
          if (opts.shellThrows === true) throw new Error("guest shell transport dropped");
          return fake.prepared.shell.run(r);
        },
      },
    };
    const inner = scripted(script);
    const planner = {
      ...inner,
      act: async (turn: Parameters<typeof inner.act>[0]) => {
        clock.advance(MODEL_MS);
        return inner.act(turn);
      },
    };
    return runHcuShellTrial(target, prepared, planner);
  }

  it("GUI action, shell call, denied shell call, claim: each turn timed as what it was", async () => {
    const [click] = edit("C3", "9733");
    const row = await hcuRun([
      click,
      { shell: "sha256", path: DOC },
      // Outside the policy: denied before anything ran, so no action latency.
      { shell: "cat", path: GROUND_TRUTH_FILE },
      "done",
    ]);
    expect(row.steps).toBe(3);
    expect(row.stepLatency).toEqual([
      { step: 1, modelLatencyMs: MODEL_MS, actionLatencyMs: ACTION_MS },
      { step: 2, modelLatencyMs: MODEL_MS, actionLatencyMs: SHELL_MS },
      { step: 3, modelLatencyMs: MODEL_MS, actionLatencyMs: null },
      { step: null, modelLatencyMs: MODEL_MS, actionLatencyMs: null },
    ]);
    expect(isBaselineRow(row)).toBe(true);
  });

  it("a shell call that throws is still timed: the time it spent before failing (V4)", async () => {
    const row = await hcuRun([{ shell: "sha256", path: DOC }, "done"], { shellThrows: true });
    // The failed call ends the trial fail-closed (unaudited); the claim turn never comes.
    expect(row.steps).toBe(1);
    expect(row.deviations).toContain("shell-audit-incomplete");
    expect(row.stepLatency).toEqual([
      { step: 1, modelLatencyMs: MODEL_MS, actionLatencyMs: SHELL_MS },
    ]);
    expect(isBaselineRow(row)).toBe(true);
  });

  it("an invalid pixel action is not a step: its turn has step null and no action", async () => {
    const row = await hcuRun([{ tool: "click", arguments: {} } as unknown as HcuShellDecision]);
    expect(row.steps).toBe(0);
    expect(row.deviations).toContain("planner-invalid-action");
    expect(row.stepLatency).toEqual([
      { step: null, modelLatencyMs: MODEL_MS, actionLatencyMs: null },
    ]);
  });
});

describe("#751: stepLatency is optional and, when present, well formed", () => {
  const base = { steps: 2, stepBudget: STEP_BUDGET };
  const turn = (step: number | null, model = 10, action: number | null = 5) => ({
    step,
    modelLatencyMs: model,
    actionLatencyMs: action,
  });

  it("a row without stepLatency (written before #751) is accepted", () => {
    expect(stepLatencyOk({ ...base })).toBe(true);
    expect(stepLatencyOk({ ...base, stepLatency: undefined })).toBe(true);
  });

  it("accepts the shapes the trials write", () => {
    expect(stepLatencyOk({ ...base, stepLatency: [] })).toBe(true);
    expect(stepLatencyOk({ ...base, stepLatency: [turn(1), turn(2), turn(null, 3, null)] })).toBe(
      true,
    );
    expect(stepLatencyOk({ ...base, stepLatency: [turn(null, 0, null)] })).toBe(true);
  });

  it("refuses malformed entries", () => {
    const bad: unknown[] = [
      "not an array",
      [turn(3)], // past `steps`
      [turn(0)], // steps are 1-based
      [turn(2), turn(1)], // not increasing
      [turn(1), turn(1)], // repeated
      [turn(1, -1)],
      [turn(1, 1.5)],
      [turn(1, 10, -2)],
      [turn(1, 10, 2.5)],
      [{ step: 1, actionLatencyMs: 1 }], // no model latency
      [null],
      Array.from({ length: STEP_BUDGET + 2 }, () => turn(null)),
    ];
    for (const stepLatency of bad) expect(stepLatencyOk({ ...base, stepLatency })).toBe(false);
  });

  it("isBaselineRow applies the same rule, and still accepts a row with the field removed", async () => {
    const fake = fakeCalc({ cellRef: "C3", previousValue: "120", expected: "9733" });
    const params = { fixtureSeed: "seed-b", rowKey: "EMP-0023", column: "qty", newValue: "9733" };
    const row: BaselineRow = await runHcuShellTrial(
      { index: 0, params, cellRef: "C3", expected: "9733", previousValue: "120" },
      fake.prepared,
      scripted([...edit("C3", "9733"), "done"]),
    );
    expect(isBaselineRow(row)).toBe(true);
    const { stepLatency: _dropped, ...old } = row;
    expect(isBaselineRow(old)).toBe(true);
    expect(isBaselineRow({ ...row, stepLatency: [turn(99)] })).toBe(false);
  });
});
