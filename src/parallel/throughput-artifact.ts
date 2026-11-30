/**
 * The Linux desktop fleet's committed throughput measurement (#668; docs/product/linux-fleet.md
 * §8). Track L's throughput harness (`runThroughput`) runs K desktops in parallel for each K;
 * this module turns one run into a recomputable artifact and checks a committed one.
 *
 * An artifact holds, per K, the caps the pool ran under, the measured wall time and peak, and
 * one raw row per trial (behaviour, expected verdict, gate verdict, disqualifiers, counted,
 * start and elapsed time). Its summary (`points`) is derived from those raw facts by the same
 * function the live run uses (`pointFromRows`), so `checkThroughputArtifact` recomputes it and
 * refuses any difference.
 *
 * Every artifact is MOCK/SIMULATED: scripted agents, `simulated: true`, `evidence: false`, no
 * cost. It proves plumbing and throughput only. It is never a result, never R1 evidence and
 * never a fleet success (lead rulings on #668 and #675); the check refuses one not labelled so.
 */

import { arch, availableParallelism, platform, totalmem } from "node:os";
import { type HostResources, type ResourceCaps, resolveCaps } from "./caps.ts";
import {
  behaviourFor,
  expectedFor,
  pointFromRows,
  type ThroughputLevel,
  type ThroughputPoint,
  type ThroughputReport,
  type ThroughputTrialRow,
} from "./throughput.ts";

export const ARTIFACT_SCHEMA = "myco.fleet.sim-throughput/1" as const;
export const ARTIFACT_LABEL = "MOCK/SIMULATED" as const;
export const ARTIFACT_NOTICE =
  "MOCK/SIMULATED: scripted agents, no model. Plumbing and throughput only; " +
  "never a result, never evidence, never a fleet success (#668, #675).";
/** The K values the first fleet PR measures (#668 scope item 2). */
export const FLEET_KS: readonly number[] = [1, 2, 4];

export interface ArtifactLevel {
  readonly n: number;
  readonly caps: ResourceCaps;
  readonly wallMs: number;
  readonly peakConcurrent: number;
  readonly rows: readonly ThroughputTrialRow[];
}

export interface ThroughputArtifact {
  readonly schema: typeof ARTIFACT_SCHEMA;
  readonly label: typeof ARTIFACT_LABEL;
  readonly simulated: true;
  readonly evidence: false;
  readonly costEstimate: null;
  readonly notice: typeof ARTIFACT_NOTICE;
  readonly backend: string;
  /** The scripted agent and display, e.g. `calc/xvfb`. */
  readonly agent: string | null;
  readonly trialsPerN: number;
  /** Platform facts only: no host name, user name or path. */
  readonly host: {
    readonly platform: string;
    readonly arch: string;
    readonly cpus: number;
    readonly memoryMb: number;
    readonly node: string;
  };
  readonly levels: readonly ArtifactLevel[];
  /** Derived from `levels` (`recomputePoints`). */
  readonly points: readonly ThroughputPoint[];
}

export function hostFacts(): ThroughputArtifact["host"] {
  return {
    platform: platform(),
    arch: arch(),
    cpus: availableParallelism(),
    memoryMb: Math.floor(totalmem() / (1024 * 1024)),
    node: process.version,
  };
}

/** The summary, recomputed from an artifact's raw levels. */
export function recomputePoints(levels: readonly ArtifactLevel[]): ThroughputPoint[] {
  const points: ThroughputPoint[] = [];
  for (const l of levels) {
    const first = points.length === 0 ? null : (points[0] as ThroughputPoint).trialsPerHour;
    points.push(pointFromRows(l.n, l.rows, l.wallMs, l.peakConcurrent, first));
  }
  return points;
}

export function buildArtifact(
  report: ThroughputReport,
  levels: readonly ThroughputLevel[],
  host: ThroughputArtifact["host"] = hostFacts(),
): ThroughputArtifact {
  const raw: ArtifactLevel[] = levels.map((l) => ({
    n: l.n,
    caps: l.caps,
    wallMs: l.wallMs,
    peakConcurrent: l.point.peakConcurrent,
    rows: l.rows,
  }));
  return {
    schema: ARTIFACT_SCHEMA,
    label: ARTIFACT_LABEL,
    simulated: true,
    evidence: false,
    costEstimate: null,
    notice: ARTIFACT_NOTICE,
    backend: report.backend,
    agent: report.label,
    trialsPerN: report.trialsPerN,
    host,
    levels: raw,
    points: recomputePoints(raw),
  };
}

export const ARTIFACT_PROBLEM_CODES = [
  "SCHEMA",
  "NOT_LABELLED_SIMULATED",
  "LEVELS",
  "CAP_BREACH",
  "SUMMARY_MISMATCH",
  "WRONG_VERDICT",
  "COUNTED",
  "CONTAMINATED",
] as const;
export type ArtifactProblem = (typeof ARTIFACT_PROBLEM_CODES)[number];

/**
 * Checks an artifact. Returns problem codes; empty means it holds. Never throws.
 *  - `NOT_LABELLED_SIMULATED`: any of the MOCK/SIMULATED labels is missing or changed.
 *  - `LEVELS`: the levels are not exactly `expectedKs` in order, `trialsPerN` is not a
 *    positive integer, a level's rows are not `trialsPerN` trials, a level's peak is not
 *    exactly its K (it did not run K desktops in parallel), or the run ids are not distinct
 *    strings.
 *  - `CAP_BREACH`: a level's recorded caps do not pass `resolveCaps` on the recorded host (the
 *    hard desktop ceiling, the memory budget within host memory, no memory or CPU
 *    oversubscription), or it ran outside them (its K above `maxConcurrent`, or a peak that
 *    is missing, not a positive integer, or above K). With K at or below `maxConcurrent`, K
 *    desktops' memory is then within the budget.
 *  - `SUMMARY_MISMATCH`: `points` differs from the recomputation from the raw levels.
 *  - `WRONG_VERDICT`: a trial's gate verdict was not the one its behaviour must get (derived
 *    from `EXPECTED_VERDICT`, never from the row's own `expected` field), a row's behaviour is
 *    not the one the run scripted for its trial index (`behaviourFor`; so every unknown
 *    behaviour is refused, whatever its gate or `expected` field says), a row's `expected`
 *    field disagrees with the derivation, or a trial carried a blocking disqualifier.
 *  - `COUNTED`: a row counted as verified without a `verified` gate verdict, or with any
 *    disqualifier; or, on `linux-plain`, a row counted at all or missing `shared-host-dirs`.
 *  - `CONTAMINATED`: a trial was contaminated.
 * A measurement with any problem is not committed.
 */
export function checkThroughputArtifact(
  value: unknown,
  expectedKs: readonly number[] = FLEET_KS,
): ArtifactProblem[] {
  if (value === null || typeof value !== "object") return ["SCHEMA"];
  const a = value as Partial<ThroughputArtifact>;
  if (
    a.schema !== ARTIFACT_SCHEMA ||
    !Array.isArray(a.levels) ||
    !Array.isArray(a.points) ||
    a.levels.some((l) => l === null || typeof l !== "object" || !Array.isArray(l.rows))
  ) {
    return ["SCHEMA"];
  }
  const problems: ArtifactProblem[] = [];
  if (
    a.label !== ARTIFACT_LABEL ||
    a.simulated !== true ||
    a.evidence !== false ||
    a.costEstimate !== null ||
    a.notice !== ARTIFACT_NOTICE
  ) {
    problems.push("NOT_LABELLED_SIMULATED");
  }
  const levels = a.levels;
  const rows = levels.flatMap((l) => l.rows);
  const runIds = rows.map((r) => (r !== null && typeof r === "object" ? r.runId : null));
  if (
    JSON.stringify(levels.map((l) => l.n)) !== JSON.stringify(expectedKs) ||
    !positiveInt(a.trialsPerN) ||
    levels.some((l) => l.rows.length !== a.trialsPerN || l.peakConcurrent !== l.n) ||
    runIds.some((id) => typeof id !== "string") ||
    new Set(runIds).size !== runIds.length
  ) {
    problems.push("LEVELS");
  }
  const host = recordedHost(a.host);
  if (
    host === null ||
    levels.some(
      (l) =>
        l.caps === null ||
        typeof l.caps !== "object" ||
        !capsHold(l.caps, host) ||
        !positiveInt(l.n) ||
        l.n > l.caps.maxConcurrent ||
        !positiveInt(l.peakConcurrent) ||
        l.peakConcurrent > l.n,
    )
  ) {
    problems.push("CAP_BREACH");
  }
  let recomputed: ThroughputPoint[] | null;
  try {
    recomputed = recomputePoints(levels);
  } catch {
    recomputed = null;
  }
  if (recomputed === null || JSON.stringify(recomputed) !== JSON.stringify(a.points)) {
    problems.push("SUMMARY_MISMATCH");
  }
  if (
    recomputed === null ||
    recomputed.some((p) => p.mismatches.length > 0) ||
    rows.some((r) => r === null || typeof r !== "object" || r.expected !== expectedFor(r)) ||
    // Each row's behaviour must be the one the run scripted for that trial index. This refuses
    // every unknown behaviour (behaviourFor only returns scripted ones, so a row whose
    // expectedFor is null never passes) and a scripted behaviour relabelled as another
    // (#952 round 3, B1 and N1).
    levels.some((l) =>
      l.rows.some(
        (r: ThroughputTrialRow | null, i: number) =>
          r === null || typeof r !== "object" || r.behaviour !== behaviourFor(i),
      ),
    )
  ) {
    problems.push("WRONG_VERDICT");
  }
  if (
    rows.some(
      (r) =>
        r === null ||
        typeof r !== "object" ||
        typeof r.countedVerified !== "boolean" ||
        // linux-plain hides no host dir, so the pool marks every trial `shared-host-dirs` and
        // never counts it (src/parallel/pool.ts; #952 round 2, N2).
        (a.backend === "linux-plain" &&
          (r.countedVerified ||
            !Array.isArray(r.disqualifiers) ||
            !r.disqualifiers.includes("shared-host-dirs"))) ||
        (r.countedVerified &&
          (r.gate !== "verified" || !Array.isArray(r.disqualifiers) || r.disqualifiers.length > 0)),
    )
  ) {
    problems.push("COUNTED");
  }
  if (
    rows.some(
      (r) =>
        r === null ||
        typeof r !== "object" ||
        !Array.isArray(r.disqualifiers) ||
        r.disqualifiers.includes("contaminated"),
    )
  )
    problems.push("CONTAMINATED");
  return problems;
}

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The artifact's recorded host memory and CPUs, or null when they are not positive integers. */
function recordedHost(value: unknown): HostResources | null {
  if (value === null || typeof value !== "object") return null;
  const { memoryMb, cpus } = value as { memoryMb?: unknown; cpus?: unknown };
  return positiveInt(memoryMb) && positiveInt(cpus) ? { memoryMb, cpus } : null;
}

/**
 * The level's recorded caps pass the same `resolveCaps` the pool runs before any desktop
 * starts, on the recorded host, unchanged: every cap a positive integer, `maxConcurrent` at or
 * below `HARD_MAX_CONCURRENT`, the memory budget within host memory, and neither the memory nor
 * the CPU budget oversubscribed.
 */
function capsHold(caps: ResourceCaps, host: HostResources): boolean {
  const resolved = resolveCaps(caps, host);
  if (!resolved.ok) return false;
  const keys = Object.keys(resolved.caps) as (keyof ResourceCaps)[];
  return (
    Object.keys(caps).length === keys.length && keys.every((k) => resolved.caps[k] === caps[k])
  );
}
