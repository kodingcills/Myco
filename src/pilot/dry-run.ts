/**
 * The pilot's SIMULATED dry run: the full runner path (config, launch plan and audit,
 * ledger, the real `runGatedTrial` on a sealed vault, `gatedArmRow`, export) with a fake
 * transport. No model, no `claude` process, no VM, $0. Never evidence: the planner is
 * `simulated:pilot-dry-run`, the run and its export carry a `SIMULATED` marker, and
 * `checkBenchmark(..., { evidence: true })` refuses the rows (`test/pilot/dry-run.test.ts`).
 *
 * The fake agent is the TIF-274 scripted credulous policy (`scriptedDocument`): it always
 * claims done and leaves behind the document its task's fault class implies.
 */
import { scriptedDocument } from "../benchmark/r1-dryrun.ts";
import type { TokenUsage } from "./cost.ts";
import { NO_TRANSPORT_PHASES, type TransportPhases } from "./phase-timing.ts";
import type { AttemptContext, PilotDriver, PilotTransport } from "./runner.ts";

export const PILOT_DRY_RUN_PLANNER = "simulated:pilot-dry-run";

/**
 * A virtual clock for the dry run: `sleep` advances `now` instead of waiting, so the pacing
 * logic runs exactly as it would live (and tests can read the waits) without a real delay.
 */
export function virtualClock(start = 0): {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly waits: number[];
  /** Spend `ms` of simulated work (not a pacing wait: not recorded in `waits`). */
  readonly advance: (ms: number) => void;
} {
  let t = start;
  const waits: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
    waits,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** #751: simulated phase durations the fake spends on the virtual clock (all default 0). */
export interface FakePhaseMs {
  readonly resetMs?: number;
  readonly deployMs?: number;
  readonly openMs?: number;
  readonly seedMs?: number;
  readonly agentMs?: number;
  /** Reported as the CLI's `duration_api_ms`; inside `agentMs`, so it spends no extra time. */
  readonly modelMs?: number;
  readonly captureMs?: number;
}

export interface FakeDriverOptions {
  /** Token usage the fake reports per attempt (null: unmeasured, so cost is null). */
  readonly usage?: (ctx: AttemptContext) => TokenUsage | null;
  /** Called before the fake "agent" runs; throw a `HarnessFault` here to simulate one. */
  readonly beforeAgent?: (ctx: AttemptContext) => void | Promise<void>;
  /** #751: how long each simulated phase takes; spent through `advance`. Default 0 each. */
  readonly phaseMs?: FakePhaseMs;
  /** Advance the run's (virtual) clock by `ms`; without it the phases spend no time. */
  readonly advance?: (ms: number) => void;
}

export function fakeDriver(
  opts: FakeDriverOptions = {},
): PilotDriver & { readonly launched: string[] } {
  const launched: string[] = [];
  return {
    simulated: true,
    launched,
    transport(ctx: AttemptContext): PilotTransport {
      const doc = new TextEncoder().encode(scriptedDocument(ctx.task));
      const ms = opts.phaseMs ?? {};
      const phases: { -readonly [K in keyof TransportPhases]: TransportPhases[K] } = {
        ...NO_TRANSPORT_PHASES,
      };
      /** Spend one simulated phase on the clock and record it. */
      const spend = (k: "resetMs" | "deployMs" | "openMs" | "seedMs" | "agentMs"): void => {
        const d = ms[k] ?? 0;
        opts.advance?.(d);
        phases[k] = d;
      };
      return {
        async runAgent() {
          launched.push(ctx.trialKey);
          spend("resetMs");
          spend("deployMs");
          spend("openMs");
          spend("seedMs");
          await opts.beforeAgent?.(ctx);
          spend("agentMs");
          phases.modelMs = ms.modelMs ?? 0;
        },
        async captureAfterStop() {
          opts.advance?.(ms.captureMs ?? 0);
          return { "persisted/doc.csv": doc };
        },
        report() {
          return { claim: "done", usage: opts.usage?.(ctx) ?? null };
        },
        phases() {
          return { ...phases };
        },
      };
    },
  };
}
