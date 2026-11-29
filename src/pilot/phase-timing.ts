/**
 * Speed plan lever L0 (#751): per-phase timing on the pilot arm row's `cost`. Measurement only:
 * no outcome path, classification, evidence rule or gate input reads any of these fields.
 *
 * The phases of one attempt, in the order they run, each measured on its own clock reads:
 *  - `resetMs`: the cold reset of the trial VM (`VmBackend.reset`);
 *  - `deployMs`: the in-guest agent deploy after the reset (`VmBackend.deploy`);
 *  - `openMs`: opening the guest channel (`VmBackend.open`);
 *  - `seedMs`: everything between the open channel and the agent's start: the seed write and its
 *    read-back check, opening the document in Calc (#734) and the pre-agent HCU check;
 *  - `agentMs`: the agent process, from its spawn until it exited (`claude-transport.ts`);
 *  - `captureMs`: the host's read-back of the persisted document after the stop;
 *  - `postStopGateMs`: from the end of the capture until the row's wall clock is read: the
 *    harness's own post-stop gate check and the arm-row mapping.
 * `modelMs` is the CLI's own `duration_api_ms` (the model's share of `agentMs`), so it is NOT
 * one of the summed phases.
 *
 * `unphasedMs` (#784, N5) is the explicit residual: the row's wall clock minus the summed phases,
 * read at the same instant as the wall clock. It is the time the attempt spent outside every
 * phase (for example the runner's own work between phases), so the #751 1 s sum rule can be
 * read straight off a real row: `|unphasedMs| <= 1000`. It is signed (a phase clock that runs
 * ahead of the wall clock shows as a negative residual, never as 0) and null when any summed
 * phase was not measured.
 *
 * Every field is optional on a row (rows written before #751 carry none) and null when the phase
 * was not measured (a driver with no VM step, or a fault before the phase ran). Readers must
 * accept a row without them.
 */

/** The phases a transport measures itself (the runner measures capture and post-stop). */
export interface TransportPhases {
  readonly resetMs: number | null;
  readonly deployMs: number | null;
  readonly openMs: number | null;
  readonly seedMs: number | null;
  readonly agentMs: number | null;
  readonly modelMs: number | null;
}

/** The per-phase fields #751 adds to the arm row's `cost`, plus the trial-start spacing. */
export interface PhaseTimingFields extends TransportPhases {
  readonly captureMs: number | null;
  readonly postStopGateMs: number | null;
  /**
   * How long this attempt waited for its start slot after its worker was free to start it:
   * the runner's `interTrialDelayS` spacing (across all workers) or a rate-limit back-off.
   * Greater than 0 means the spacing (or back-off) held this start back.
   */
  readonly startWaitMs: number | null;
  /** The gap from the previous attempt's start (any worker) to this one; null for the first. */
  readonly startSpacingMs: number | null;
  /**
   * #784 (N5): wall clock minus the summed phases, in ms; signed; null when any summed phase is
   * null. See the module doc.
   */
  readonly unphasedMs: number | null;
}

export const NO_TRANSPORT_PHASES: TransportPhases = {
  resetMs: null,
  deployMs: null,
  openMs: null,
  seedMs: null,
  agentMs: null,
  modelMs: null,
};

/** The phases that together make up one attempt's wall clock (`modelMs` is inside `agentMs`). */
export const SUMMED_PHASES = [
  "resetMs",
  "deployMs",
  "openMs",
  "seedMs",
  "agentMs",
  "captureMs",
  "postStopGateMs",
] as const;

/** The #751 tolerance: the summed phases must agree with `wallClockS` within this. */
export const PHASE_SUM_TOLERANCE_S = 1;

type CostLike = { readonly wallClockS: number | null } & Partial<
  Record<(typeof SUMMED_PHASES)[number], number | null>
>;

/** The summed phases in ms, or null when any is absent or null (not measured). */
export function phaseSumMs(cost: CostLike): number | null {
  let sum = 0;
  for (const k of SUMMED_PHASES) {
    const v = cost[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    sum += v;
  }
  return sum;
}

/**
 * #784 (N5): the time outside every phase, `wallMs` minus the summed phases; null when any summed
 * phase is absent or null. `wallMs` is the row's wall clock in ms, from the same clock reads as
 * the phases (not recomputed from the rounded `wallClockS`).
 */
export function unphasedMs(
  phases: Partial<Record<(typeof SUMMED_PHASES)[number], number | null>>,
  wallMs: number,
): number | null {
  const sum = phaseSumMs({ ...phases, wallClockS: null });
  return sum === null ? null : wallMs - sum;
}

/**
 * Whether the summed phases agree with `wallClockS` within `PHASE_SUM_TOLERANCE_S`; null when the
 * row carries no complete phase set or no wall clock (an old row, or a fault before a phase ran).
 */
export function phasesMatchWallClock(cost: CostLike): boolean | null {
  const sum = phaseSumMs(cost);
  if (sum === null || cost.wallClockS === null) return null;
  return Math.abs(sum / 1000 - cost.wallClockS) <= PHASE_SUM_TOLERANCE_S;
}
