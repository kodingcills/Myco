/**
 * #751 (speed plan lever L0): per-phase timing on the pilot arm row's `cost`. Fakes only: a
 * virtual clock, the simulated driver, a fake VM backend and a fake `claude` spawn. No VM, no
 * container, no model, no network.
 *
 * The done-when of #751: on a simulated run the phase fields sum to `wallClockS` within 1 s.
 * Also pinned: each phase is measured where it happens (reset, deploy, open, seed in the VM
 * step; agent and model in the transport; capture and post-stop in the runner), a faulted
 * attempt keeps the phases it reached, the trial-start spacing shows whether
 * `interTrialDelayS` holds a start back, and a row without the fields stays valid.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { type JsonSchema, validateSchema } from "../../schemas/validate.ts";
import type { BenchmarkArmRow } from "../../src/benchmark/check.ts";
import { parseApiDurationMs, type SpawnFn } from "../../src/pilot/claude-cli.ts";
import { CHILD_ENV_ALLOWLIST, configSha256 } from "../../src/pilot/config.ts";
import { type FakePhaseMs, fakeDriver, virtualClock } from "../../src/pilot/dry-run.ts";
import { startActuatorRecord } from "../../src/pilot/hcu-actuator-record.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import {
  PHASE_SUM_TOLERANCE_S,
  phaseSumMs,
  phasesMatchWallClock,
  SUMMED_PHASES,
  unphasedMs,
} from "../../src/pilot/phase-timing.ts";
import { HarnessFault, runPilot } from "../../src/pilot/runner.ts";
import { type GuestChannel, liveVmDriver, type VmBackend } from "../../src/pilot/vm-capture.ts";
import {
  config,
  dryRun,
  fakeActuatorState,
  PUBLISHED,
  ROOT,
  SOURCES,
  tmp,
  verboseOutput,
} from "./helpers.ts";

type Cost = BenchmarkArmRow["cost"];

/** Every arm row in a run directory's ledger, decided and faulted, in ledger order. */
function rowsOf(dir: string): { outcome: string; row: BenchmarkArmRow }[] {
  const state = loadLedger(join(dir, PROGRESS_FILE));
  return state.ends.flatMap((e) =>
    e.armRow === null ? [] : [{ outcome: e.outcome, row: e.armRow }],
  );
}

const decidedCosts = (dir: string): Cost[] =>
  rowsOf(dir)
    .filter((r) => r.outcome === "decided")
    .map((r) => r.row.cost);

const PHASES: Required<FakePhaseMs> = {
  resetMs: 158_000,
  deployMs: 61_000,
  openMs: 9_000,
  seedMs: 22_000,
  agentMs: 5_300,
  modelMs: 5_220,
  captureMs: 1_100,
};

describe("#751 done-when: on a simulated run the phase fields sum to wallClockS within 1 s", () => {
  it("every decided row of a simulated run carries all phases, and they sum to wallClockS", async () => {
    const dir = tmp();
    const clock = virtualClock();
    await dryRun(dir, {
      clock,
      pacing: { interTrialDelayS: 0 },
      driver: fakeDriver({ phaseMs: PHASES, advance: clock.advance }),
    });
    const costs = decidedCosts(dir);
    expect(costs).toHaveLength(30);
    for (const c of costs) {
      // Each phase is the one the run spent, measured where it happened.
      expect(c).toMatchObject({
        resetMs: PHASES.resetMs,
        deployMs: PHASES.deployMs,
        openMs: PHASES.openMs,
        seedMs: PHASES.seedMs,
        agentMs: PHASES.agentMs,
        modelMs: PHASES.modelMs,
        captureMs: PHASES.captureMs,
        postStopGateMs: 0,
        // #784 (N5): the explicit residual; no time is spent outside a phase here.
        unphasedMs: 0,
      });
      const wallMs = (c.wallClockS as number) * 1000;
      expect(wallMs).toBeGreaterThan(250_000);
      expect(phaseSumMs(c)).toBeCloseTo(wallMs, 6);
      expect(Math.abs((phaseSumMs(c) as number) / 1000 - (c.wallClockS as number))).toBeLessThan(
        PHASE_SUM_TOLERANCE_S,
      );
      expect(phasesMatchWallClock(c)).toBe(true);
    }
    // The rows stay valid under the closed arm-row schema with the new fields.
    for (const { row } of rowsOf(dir))
      expect(validateSchema(row, benchmarkArmRowSchema)).toEqual([]);
  });

  it("time spent outside every phase breaks the sum: the check is not vacuous", async () => {
    const dir = tmp();
    const clock = virtualClock();
    // A fake that spends 2 s of unmeasured time inside the agent call (not in any phase).
    const inner = fakeDriver({ phaseMs: PHASES, advance: clock.advance });
    const driver = {
      ...inner,
      transport: (ctx: Parameters<typeof inner.transport>[0]) => {
        const t = inner.transport(ctx);
        return {
          ...t,
          runAgent: async (...a: Parameters<typeof t.runAgent>) => {
            await t.runAgent(...a);
            clock.advance(2_000);
          },
        };
      },
    };
    await dryRun(dir, { clock, pacing: { interTrialDelayS: 0 }, driver });
    const c = decidedCosts(dir)[0] as Cost;
    expect((c.wallClockS as number) * 1000 - (phaseSumMs(c) as number)).toBeCloseTo(2_000, 6);
    expect(phasesMatchWallClock(c)).toBe(false);
    // #784 (N5): the row itself names the 2 s that no phase covers.
    expect(c.unphasedMs).toBe(2_000);
  });

  it("phasesMatchWallClock: the tolerance is 1 s, and an incomplete phase set is null", () => {
    const full = {
      wallClockS: 10,
      resetMs: 4_000,
      deployMs: 2_000,
      openMs: 1_000,
      seedMs: 1_000,
      agentMs: 1_000,
      captureMs: 500,
      postStopGateMs: 500,
    };
    expect(phaseSumMs(full)).toBe(10_000);
    expect(phasesMatchWallClock(full)).toBe(true);
    expect(phasesMatchWallClock({ ...full, wallClockS: 11 })).toBe(true);
    expect(phasesMatchWallClock({ ...full, wallClockS: 11.001 })).toBe(false);
    expect(phasesMatchWallClock({ ...full, wallClockS: 8.999 })).toBe(false);
    // modelMs is inside agentMs: it is not one of the summed phases.
    expect(SUMMED_PHASES).not.toContain("modelMs");
    expect(phasesMatchWallClock({ ...full, modelMs: 5_000 } as typeof full)).toBe(true);
    for (const k of SUMMED_PHASES) {
      expect(phaseSumMs({ ...full, [k]: null })).toBeNull();
      const { [k]: _gone, ...rest } = full;
      expect(phasesMatchWallClock(rest as typeof full)).toBeNull();
    }
    // An old row (no phases) and an unmeasured wall clock are null, never a pass or a fail.
    expect(phasesMatchWallClock({ wallClockS: 10 })).toBeNull();
    expect(phasesMatchWallClock({ ...full, wallClockS: null })).toBeNull();
  });
});

describe("#751: a faulted attempt keeps the phases it reached", () => {
  it("a harness fault before the agent: VM phases measured, agent/capture/post-stop null", async () => {
    const dir = tmp();
    const clock = virtualClock();
    let first = true;
    await dryRun(dir, {
      clock,
      pacing: { interTrialDelayS: 0 },
      driver: fakeDriver({
        phaseMs: PHASES,
        advance: clock.advance,
        beforeAgent: () => {
          if (!first) return;
          first = false;
          throw new HarnessFault("transport-error", "simulated");
        },
      }),
    });
    const faulted = rowsOf(dir).find((r) => r.outcome === "harness-fault");
    expect(faulted?.row.cause?.kind).toBe("harness");
    expect(faulted?.row.cost).toMatchObject({
      resetMs: PHASES.resetMs,
      deployMs: PHASES.deployMs,
      openMs: PHASES.openMs,
      seedMs: PHASES.seedMs,
      agentMs: null,
      modelMs: null,
      captureMs: null,
      postStopGateMs: null,
      // #784 (N5): a phase was not reached, so there is no residual to state.
      unphasedMs: null,
    });
    expect(phasesMatchWallClock(faulted?.row.cost as Cost)).toBeNull();
  });
});

describe("#784 (N5): an explicit residual for time outside every phase", () => {
  it("unphasedMs is wall minus the summed phases, signed, and null when a phase is missing", () => {
    const phases = {
      resetMs: 4_000,
      deployMs: 2_000,
      openMs: 1_000,
      seedMs: 1_000,
      agentMs: 1_000,
      captureMs: 500,
      postStopGateMs: 500,
    };
    expect(unphasedMs(phases, 10_000)).toBe(0);
    expect(unphasedMs(phases, 12_345)).toBe(2_345);
    // A phase clock ahead of the wall clock shows as a negative residual, never clamped.
    expect(unphasedMs(phases, 9_000)).toBe(-1_000);
    // modelMs is inside agentMs: it does not count.
    expect(unphasedMs({ ...phases, modelMs: 7_000 } as typeof phases, 10_000)).toBe(0);
    for (const k of SUMMED_PHASES) {
      expect(unphasedMs({ ...phases, [k]: null }, 10_000)).toBeNull();
      const { [k]: _gone, ...rest } = phases;
      expect(unphasedMs(rest, 10_000)).toBeNull();
    }
  });

  it("on every row the residual and the 1 s rule agree: |unphasedMs| <= 1000 iff the sum matches", async () => {
    for (const extraMs of [0, 999, 1_000, 1_001, 2_500]) {
      const dir = tmp();
      const clock = virtualClock();
      const inner = fakeDriver({ phaseMs: PHASES, advance: clock.advance });
      const driver = {
        ...inner,
        transport: (ctx: Parameters<typeof inner.transport>[0]) => {
          const t = inner.transport(ctx);
          return {
            ...t,
            runAgent: async (...a: Parameters<typeof t.runAgent>) => {
              await t.runAgent(...a);
              // Unmeasured time after the agent phase ended, before the capture.
              clock.advance(extraMs);
            },
          };
        },
      };
      await dryRun(dir, { clock, pacing: { interTrialDelayS: 0 }, driver });
      const c = decidedCosts(dir)[0] as Cost;
      expect(c.unphasedMs).toBe(extraMs);
      expect(phasesMatchWallClock(c)).toBe(Math.abs(c.unphasedMs as number) <= 1_000);
    }
  });
});

describe("#751: the effective trial-start spacing shows whether interTrialDelayS binds", () => {
  const run = async (phaseMs: FakePhaseMs) => {
    const dir = tmp();
    const clock = virtualClock();
    await dryRun(dir, {
      clock,
      pacing: { interTrialDelayS: 90, concurrency: 1 },
      driver: fakeDriver({ phaseMs, advance: clock.advance }),
    });
    return decidedCosts(dir);
  };

  it("trials shorter than the spacing: each later start waited, spaced exactly 90 s", async () => {
    // 10 s of work per trial: the 90 s spacing holds every later start back by 80 s.
    const costs = await run({ resetMs: 4_000, agentMs: 6_000 });
    expect(costs[0]).toMatchObject({ startWaitMs: 0, startSpacingMs: null });
    for (const c of costs.slice(1))
      expect(c).toMatchObject({ startWaitMs: 80_000, startSpacingMs: 90_000 });
  });

  it("trials longer than the spacing: no wait, the spacing is the trial's own length", async () => {
    const costs = await run({ resetMs: 100_000, agentMs: 20_000 });
    expect(costs[0]).toMatchObject({ startWaitMs: 0, startSpacingMs: null });
    for (const c of costs.slice(1))
      expect(c).toMatchObject({ startWaitMs: 0, startSpacingMs: 120_000 });
  });

  // #784 (V3): the retry of a faulted attempt waits from the fault, not from when the worker
  // first picked the task up. Every attempt spends 10 s; the first attempt of the first task
  // faults at its agent start (t = 10 s).
  const faultOnce = async (fault: HarnessFault) => {
    const dir = tmp();
    const clock = virtualClock();
    let first = true;
    await dryRun(dir, {
      clock,
      pacing: { interTrialDelayS: 90, concurrency: 1 },
      driver: fakeDriver({
        phaseMs: { resetMs: 10_000 },
        advance: clock.advance,
        beforeAgent: () => {
          if (!first) return;
          first = false;
          throw fault;
        },
      }),
    });
    const rows = rowsOf(dir);
    expect(rows[0]?.outcome).toBe("harness-fault");
    expect(rows[1]?.outcome).toBe("decided");
    expect(rows[1]?.row.taskId).toBe(rows[0]?.row.taskId);
    return { faulted: rows[0]?.row.cost as Cost, retry: rows[1]?.row.cost as Cost };
  };

  it("a retry after a fault: startWaitMs is the wait since the fault (V3)", async () => {
    const { faulted, retry } = await faultOnce(new HarnessFault("transport-error", "simulated"));
    expect(faulted).toMatchObject({ startWaitMs: 0, startSpacingMs: null });
    // Ready again at 10 s (the fault); the 90 s spacing from the start at 0 holds it to 90 s.
    // Measured from the first pick-up (t = 0), the wait would read 90 000.
    expect(retry).toMatchObject({ startWaitMs: 80_000, startSpacingMs: 90_000 });
  });

  it("a retry after a rate-limit back-off: startWaitMs is the back-off (V3)", async () => {
    const { retry } = await faultOnce(new HarnessFault("rate-limit", "simulated"));
    // The back-off (300 s, the default `rateLimitBackoffS`) starts at the fault (10 s), so the
    // retry starts at 310 s after waiting exactly the back-off from the fault.
    expect(retry).toMatchObject({ startWaitMs: 300_000, startSpacingMs: 310_000 });
  });

  it("across workers: with 3 workers and 10 s trials no two starts are under 90 s apart", async () => {
    const dir = tmp();
    const clock = virtualClock();
    await dryRun(dir, {
      clock,
      pacing: { interTrialDelayS: 90, concurrency: 3 },
      driver: fakeDriver({ phaseMs: { agentMs: 10_000 }, advance: clock.advance }),
    });
    const costs = decidedCosts(dir);
    const spacings = costs.map((c) => c.startSpacingMs).filter((s) => s !== null);
    expect(spacings.length).toBe(29);
    // The spacing applies across all workers: a fleet of 3 still starts at most one trial
    // per 90 s (the 40 trials/h cap), and the rows show it.
    for (const s of spacings) expect(s).toBeGreaterThanOrEqual(90_000);
    // Waiting starts: the spacing, not the worker count, sets the throughput.
    expect(costs.filter((c) => (c.startWaitMs as number) > 0).length).toBeGreaterThan(20);
  });
});

// ---------------------------------------------------------------------------------------------
// The live driver's own measurements: the VM step and the claude transport, with fakes.
// ---------------------------------------------------------------------------------------------

/** A fake guest channel that keeps written files; every call spends `ms[call]` of clock. */
function fakeChannel(advance: (ms: number) => void, ms: Record<string, number>): GuestChannel {
  const files = new Map<string, Buffer>();
  return {
    async writeFile(p, b) {
      advance(ms.write ?? 0);
      files.set(p, Buffer.from(b));
      return b.length;
    },
    async readFile(p) {
      advance(ms.read ?? 0);
      const b = files.get(p);
      if (b === undefined) throw new Error("no such file");
      return b;
    },
    async openInCalc() {
      advance(ms.calc ?? 0);
    },
    async close() {},
  };
}

/**
 * A fake `claude` that spends `agentMs` of clock and prints a clean result. Like the real
 * one's actuator, it leaves the actuator's state record (#742 round 2): without it the
 * transport reports a harness fault, never a row.
 */
function fakeClaudeSpawn(advance: (ms: number) => void, agentMs: number, stdout: string): SpawnFn {
  return (_command, args, options) => {
    fakeActuatorState(args);
    // #743: a real `claude` starts the `myco-hcu` actuator in the trial directory, and the
    // actuator creates its session record there (as `scripts/myco-hcu.ts` does).
    startActuatorRecord(String(options.cwd));
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    setImmediate(() => {
      advance(agentMs);
      out.write(stdout);
      out.end();
      err.end();
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
}

const cleanResult = (durationApiMs: unknown) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Checked.\nNOT DONE",
    duration_ms: 5_300,
    duration_api_ms: durationApiMs,
    usage: { input_tokens: 10, output_tokens: 5 },
  });

describe("#751: the live driver measures reset, deploy, open, seed, agent and model itself", () => {
  const runLive = async (durationApiMs: unknown) => {
    const clock = virtualClock();
    const base = config({ interTrialDelayS: 0 });
    const cfg = { ...base, trials: base.trials.slice(0, 1) };
    const backend: VmBackend = {
      async reset() {
        clock.advance(158_000);
        return { bootClass: "cold" };
      },
      async deploy() {
        clock.advance(61_000);
      },
      async open() {
        clock.advance(9_000);
        return fakeChannel(clock.advance, { write: 1_000, read: 500, calc: 6_000 });
      },
      async probeHcu() {
        clock.advance(14_000);
      },
      async confirmHcu() {},
    };
    const driver = liveVmDriver(
      {
        spawn: fakeClaudeSpawn(clock.advance, 5_300, verboseOutput(cleanResult(durationApiMs))),
        command: "claude",
        env: { PATH: "/bin", HOME: "/h" },
        envAllowlist: CHILD_ENV_ALLOWLIST,
        killGraceMs: 5,
        now: clock.now,
      },
      { backend, repoRoot: ROOT, trialSnapshot: cfg.trialSnapshot, now: clock.now },
    );
    const dir = tmp();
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
    });
    expect(r).toMatchObject({ status: "complete", ran: 1 });
    return decidedCosts(dir)[0] as Cost;
  };

  it("each phase is measured where it happens, and they sum to wallClockS", async () => {
    const c = await runLive(5_220);
    expect(c).toMatchObject({
      resetMs: 158_000,
      deployMs: 61_000,
      openMs: 9_000,
      // seed write 1 s + read-back 0.5 s + Calc open 6 s + HCU check 14 s.
      seedMs: 21_500,
      agentMs: 5_300,
      modelMs: 5_220,
      // The capture is the host's read-back of the persisted document (0.5 s).
      captureMs: 500,
      postStopGateMs: 0,
      // #784 (N5): the live driver's phases cover the whole attempt.
      unphasedMs: 0,
    });
    expect(phaseSumMs(c)).toBe((c.wallClockS as number) * 1000);
    expect(phasesMatchWallClock(c)).toBe(true);
  });

  it("modelMs is null when the CLI result has no usable duration_api_ms", async () => {
    for (const bad of [undefined, -1, "5220", Number.NaN]) {
      const c = await runLive(bad);
      expect(c.modelMs).toBeNull();
      expect(c.agentMs).toBe(5_300);
    }
  });

  it("parseApiDurationMs reads the last result event only, and never classifies", () => {
    expect(parseApiDurationMs(cleanResult(4_990))).toBe(4_990);
    expect(parseApiDurationMs(cleanResult(0))).toBe(0);
    expect(parseApiDurationMs("not json")).toBeNull();
    expect(
      parseApiDurationMs(JSON.stringify({ type: "assistant", duration_api_ms: 7 })),
    ).toBeNull();
    expect(
      parseApiDurationMs(
        JSON.stringify([
          { type: "result", duration_api_ms: 1 },
          { type: "result", duration_api_ms: 2 },
        ]),
      ),
    ).toBe(2);
  });
});

describe("#751: the fields are additive and optional; old rows stay valid", () => {
  const costSchema: JsonSchema = {
    type: "object",
    properties: { cost: benchmarkArmRowSchema.properties?.cost ?? {} },
  };

  it("a cost without any phase field (a row written before #751) is valid", () => {
    expect(
      validateSchema({ cost: { modelUsd: 0.1, wallClockS: 12, vmS: null } }, costSchema),
    ).toEqual([]);
  });

  it("the phase fields accept a number or null, never a negative or a string", () => {
    for (const k of [...SUMMED_PHASES, "modelMs", "startWaitMs", "startSpacingMs"]) {
      const base = { modelUsd: null, wallClockS: 1, vmS: null };
      expect(validateSchema({ cost: { ...base, [k]: 12 } }, costSchema)).toEqual([]);
      expect(validateSchema({ cost: { ...base, [k]: null } }, costSchema)).toEqual([]);
      expect(validateSchema({ cost: { ...base, [k]: -1 } }, costSchema)).not.toEqual([]);
      expect(validateSchema({ cost: { ...base, [k]: "12" } }, costSchema)).not.toEqual([]);
    }
    // #784 (N5): the residual is signed (a negative one must show, not be refused).
    for (const v of [0, 12, -1, null]) {
      const base = { modelUsd: null, wallClockS: 1, vmS: null };
      expect(validateSchema({ cost: { ...base, unphasedMs: v } }, costSchema)).toEqual([]);
    }
    expect(
      validateSchema(
        { cost: { modelUsd: null, wallClockS: 1, vmS: null, unphasedMs: "0" } },
        costSchema,
      ),
    ).not.toEqual([]);
    // Still closed: an unknown cost field is refused.
    expect(
      validateSchema({ cost: { modelUsd: null, wallClockS: 1, vmS: null, fooMs: 1 } }, costSchema),
    ).not.toEqual([]);
  });
});
