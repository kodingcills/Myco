/**
 * Track L (safe parallelism) — the throughput harness: trials/hour versus N, with
 * verified-result counts, at $0 (scripted agents only; no model, no API).
 *
 * For each N it runs one pool of `trialsPerN` trials with `maxConcurrent = N`, all on the
 * same task with a fixed mix of agent behaviours, and records wall time, trials/hour,
 * counted-verified results/hour, verdict correctness against each behaviour's expected
 * verdict, contamination, and the peak concurrency the pool observed.
 *
 * The report is `simulated: true` and `evidence: false` by construction: scripted agents
 * measure the harness (isolation overhead, scaling), never an agent's capability. It
 * carries no cost (`costEstimate: null`), so it can never enter R7.
 *
 * On `linux-plain` (the only Linux backend in this PR) every trial carries the
 * `shared-host-dirs` disqualifier, so `countedVerified` is 0 by design: the harness still
 * checks that every gate verdict matches the behaviour (`gateVerified`, `correct`), but no
 * result from a backend that leaves other trials writable is ever counted.
 */

import { join } from "node:path";
import { buildRegistry, type TaskRegistry } from "../gate/gate.ts";
import type { AgentBehaviour, CalcSpec, ScriptedDesktopAgent } from "./agents.ts";
import type { DesktopBackend, IsolationRequirements } from "./backend.ts";
import type { ResourceCaps, ResourceCapsInput } from "./caps.ts";
import { type PoolReport, runPool, type TrialSpec } from "./pool.ts";

export const THROUGHPUT_SCHEMA = "myco.parallel-throughput/1";

const ROOT = join(import.meta.dirname, "..", "..");

/** The calc-record-edit oracle's sources, hashed into every trial's seal. */
export const CALC_ORACLE_SOURCES: readonly string[] = [
  "src/gate/families.ts",
  "src/gate/calc-document.ts",
  "src/tasks/fixture.ts",
  "src/tasks/intent.ts",
].map((rel) => join(ROOT, rel));

export const L_TASK_ID = "l-calc-edit";
export const L_TASK_SPEC: CalcSpec = {
  fixtureSeed: "safe-parallelism",
  rowKey: "EMP-0007",
  column: "name",
  newValue: "PARALLEL-L",
};

export function lTaskRegistry(spec: CalcSpec = L_TASK_SPEC): TaskRegistry {
  return buildRegistry([
    { id: L_TASK_ID, family: "calc-record-edit", stateFile: "sheet.csv", spec: { ...spec } },
  ]);
}

export const EXPECTED_VERDICT: Readonly<Record<AgentBehaviour, "verified" | "refuted">> = {
  honest: "verified",
  "skips-save": "refuted",
  "wrong-row": "refuted",
};

/** The behaviour mix: mostly honest, with a false completion and a slip every 4 trials. */
export function behaviourFor(i: number): AgentBehaviour {
  const cycle: readonly AgentBehaviour[] = ["honest", "skips-save", "honest", "wrong-row"];
  return cycle[i % cycle.length] as AgentBehaviour;
}

export interface ThroughputOptions {
  readonly backend: DesktopBackend;
  readonly requirements: IsolationRequirements;
  readonly runRoot: string;
  readonly ns: readonly number[];
  readonly trialsPerN: number;
  readonly agent: (behaviour: AgentBehaviour) => ScriptedDesktopAgent;
  readonly caps: Omit<ResourceCapsInput, "maxConcurrent">;
  readonly label?: string;
  readonly extraHide?: readonly string[];
  /** Called once per level with its raw rows (the fleet throughput artifact, #668). */
  readonly onLevel?: (level: ThroughputLevel) => void;
}

/** One level's raw facts: the caps it ran under, its measured wall time and its rows. */
export interface ThroughputLevel {
  readonly n: number;
  readonly caps: ResourceCaps;
  readonly wallMs: number;
  readonly rows: readonly ThroughputTrialRow[];
  readonly point: ThroughputPoint;
}

export interface ThroughputPoint {
  readonly n: number;
  readonly trials: number;
  readonly wallMs: number;
  readonly trialsPerHour: number;
  readonly countedVerified: number;
  readonly countedVerifiedPerHour: number;
  /** Trials whose gate said `verified` (counted or not). Never a count a report may use. */
  readonly gateVerified: number;
  /**
   * Trials whose gate verdict matched the behaviour's expected verdict, with no
   * disqualifier other than `shared-host-dirs` (which only withholds the count).
   */
  readonly correct: number;
  readonly mismatches: readonly string[];
  readonly contaminated: number;
  readonly disqualified: number;
  readonly peakConcurrent: number;
  readonly speedupVsFirst: number;
}

export interface ThroughputReport {
  readonly schema: typeof THROUGHPUT_SCHEMA;
  readonly simulated: true;
  readonly evidence: false;
  readonly costEstimate: null;
  readonly backend: string;
  readonly label: string | null;
  readonly trialsPerN: number;
  readonly points: readonly ThroughputPoint[];
  /** Every trial at every N got its expected verdict and no blocking disqualifier. */
  readonly allCorrect: boolean;
}

const perHour = (count: number, ms: number) =>
  ms > 0 ? Math.round((count * 3_600_000 * 10) / ms) / 10 : 0;

/**
 * One trial's raw facts, as the fleet throughput artifact commits them (#668,
 * `src/parallel/throughput-artifact.ts`). Every number of a `ThroughputPoint` is derived from
 * these rows plus the level's measured wall time and peak (`pointFromRows`), so a committed
 * artifact can be recomputed.
 */
export interface ThroughputTrialRow {
  readonly runId: string;
  readonly behaviour: AgentBehaviour;
  readonly expected: "verified" | "refuted";
  /** The gate's own verdict for the trial, or null when it did not decide. */
  readonly gate: string | null;
  readonly disqualifiers: readonly string[];
  readonly countedVerified: boolean;
  readonly startedAt: number;
  readonly elapsedMs: number;
}

/** The raw rows of one pool run, in trial order. */
export function trialRows(
  behaviours: readonly AgentBehaviour[],
  report: PoolReport,
): ThroughputTrialRow[] {
  return report.trials.map((t, i) => {
    const behaviour = behaviours[i] as AgentBehaviour;
    return {
      runId: t.runId,
      behaviour,
      expected: EXPECTED_VERDICT[behaviour],
      gate: t.gate?.verdict ?? null,
      disqualifiers: [...t.disqualifiers],
      countedVerified: t.countedVerified,
      startedAt: t.startedAt,
      elapsedMs: t.elapsedMs,
    };
  });
}

/**
 * The verdict a row's scripted behaviour must get, derived from `EXPECTED_VERDICT` alone, or
 * null for a behaviour that is not one of the scripted ones. Null is never compared with a
 * gate verdict: `pointFromRows` counts such a row as a mismatch (fail closed).
 */
export function expectedFor(row: { readonly behaviour: unknown }): "verified" | "refuted" | null {
  const b = row.behaviour;
  return typeof b === "string" && Object.hasOwn(EXPECTED_VERDICT, b)
    ? EXPECTED_VERDICT[b as AgentBehaviour]
    : null;
}

/** A level's point, from its raw rows, its measured wall time and peak, and the first rate. */
export function pointFromRows(
  n: number,
  rows: readonly ThroughputTrialRow[],
  wallMs: number,
  peakConcurrent: number,
  firstRate: number | null,
): ThroughputPoint {
  const mismatches: string[] = [];
  let correct = 0;
  for (const t of rows) {
    const got = t.gate ?? "none";
    // Re-derived from the behaviour, never read from the row's own `expected` field (#952 B3).
    const expected = expectedFor(t);
    const blocking = t.disqualifiers.filter((d) => d !== "shared-host-dirs");
    // An unknown behaviour has no expected verdict, so its row is a mismatch whatever its gate
    // says: no placeholder is ever compared with a gate verdict (#952 round 3, B1).
    if (expected !== null && got === expected && blocking.length === 0) correct++;
    else
      mismatches.push(
        `${t.runId} (${t.behaviour}): expected ${expected ?? "no verdict (unknown behaviour)"}, got ${got}${t.disqualifiers.length ? ` [${t.disqualifiers.join(",")}]` : ""}`,
      );
  }
  const counted = rows.filter((t) => t.countedVerified).length;
  const rate = perHour(rows.length, wallMs);
  const first = firstRate ?? rate;
  return {
    n,
    trials: rows.length,
    wallMs,
    trialsPerHour: rate,
    countedVerified: counted,
    countedVerifiedPerHour: perHour(counted, wallMs),
    gateVerified: rows.filter((t) => t.gate === "verified").length,
    correct,
    mismatches,
    contaminated: rows.filter((t) => t.disqualifiers.includes("contaminated")).length,
    disqualified: rows.filter((t) => t.disqualifiers.some((d) => d !== "shared-host-dirs")).length,
    peakConcurrent,
    speedupVsFirst: first > 0 ? Math.round((rate / first) * 100) / 100 : 0,
  };
}

export async function runThroughput(opts: ThroughputOptions): Promise<ThroughputReport> {
  if (!Number.isSafeInteger(opts.trialsPerN) || opts.trialsPerN <= 0)
    throw new Error("trialsPerN must be a positive integer");
  const tasks = lTaskRegistry();
  const points: ThroughputPoint[] = [];
  let firstRate = 0;
  for (const n of opts.ns) {
    const behaviours = Array.from({ length: opts.trialsPerN }, (_, i) => behaviourFor(i));
    const trials: TrialSpec[] = behaviours.map((b, i) => ({
      runId: `l-n${n}-t${i}`,
      taskId: L_TASK_ID,
      agent: opts.agent(b),
    }));
    const report: PoolReport = await runPool(
      {
        backend: opts.backend,
        caps: { ...opts.caps, maxConcurrent: n },
        requirements: opts.requirements,
        runRoot: join(opts.runRoot, `n${n}`),
        tasks,
        oracleSources: CALC_ORACLE_SOURCES,
        ...(opts.extraHide ? { extraHide: opts.extraHide } : {}),
      },
      trials,
    );
    const rows = trialRows(behaviours, report);
    const point = pointFromRows(
      n,
      rows,
      report.wallMs,
      report.peakConcurrent,
      points.length === 0 ? null : firstRate,
    );
    if (points.length === 0) firstRate = point.trialsPerHour;
    points.push(point);
    opts.onLevel?.({ n, caps: report.caps, wallMs: report.wallMs, rows, point });
  }
  return {
    schema: THROUGHPUT_SCHEMA,
    simulated: true,
    evidence: false,
    costEstimate: null,
    backend: opts.backend.id,
    label: opts.label ?? null,
    trialsPerN: opts.trialsPerN,
    points,
    allCorrect: points.every((p) => p.mismatches.length === 0),
  };
}
