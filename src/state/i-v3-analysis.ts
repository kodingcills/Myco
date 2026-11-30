/**
 * Capability track I, version 3: the pre-registered analysis on the OSWorld Calc and Writer
 * subsets (GitHub #942; capability spec §2 I, §1.4, §1.5, §3).
 *
 * Input: a pack of trial rows for `C1+I` and `C1` on the 70 pinned tasks (k = 1), each
 * graded by upstream `DesktopEnv.evaluate()`, with each arm's harness stamp and tool list.
 * Output: each bar component, shown or not, in the fixed sequence, with the numbers, and a
 * per-domain breakdown (reported, never part of the bar).
 *
 * - **Simulated rows never count (the S/T/C ruling; #936).** A row counts only with the
 *   positive provenance `live-trial` AND `simulated` exactly `false`, in a pack that itself
 *   declares `simulated: false`. An absent, false, malformed or unknown provenance, a
 *   `simulated` member that is absent or not exactly `false`, or a pack not declared
 *   `simulated: false` makes the row a labelled diagnostic: it is listed in `diagnostics`,
 *   it is excluded from every count, and it blocks "shown" (`SIMULATED`). There is no switch,
 *   flag, option or field that makes such a row count: this function takes none. The shared
 *   guard (#716) also runs; this rule does not depend on its marker handling.
 * - **Verified task:** the agent's last action is `DONE` AND the upstream score is exactly
 *   1.0. A missing score is never verified; the gate is not an input (absent in both arms).
 * - **Tool lists:** C1 exactly screenshot + computer-use, C1+I exactly those plus the five
 *   `myco-state` tools; anything else is `TOOL_LIST_PARITY`.
 * - **Bar 1:** exact one-sided McNemar on verified over the 68 feasible tasks, `C1+I` better,
 *   p <= 0.05 with at least 5 discordant tasks. **Bar 2** (only if 1 is shown): the paired
 *   bootstrap one-sided 95% upper bound of steps per verified task, `C1+I`/`C1`, below 1.0.
 * - **Guardrails:** DONE on the infeasible tasks no more frequent in `C1+I`; any tool-output
 *   scan breach voids the run.
 * - **Refusals** (each starts with its code): `FC_V1_TASK`, `MOCK_ROW`, `SIMULATED`,
 *   `GRADE_PIN_PENDING`, `GRADE_DIGEST_MISMATCH`, `GRADER_VERSION_MISMATCH`,
 *   `TOOL_LIST_PARITY`, `PLANNER_MISMATCH`, `STEPS_OUT_OF_BUDGET`, `NOT_IN_TASK_SET`,
 *   `NOT_A_PRIMARY_ARM`, `DUPLICATE_TRIAL`, `MISSING_TRIAL`, `MALFORMED_ROW`,
 *   `TOOL_OUTPUT_BREACH`, `GUARDRAIL_INFEASIBLE_DONE`, `PREREG_HASH_MISMATCH` (the guard).
 * - **Pending:** while the pre-registration lists a pending lead ruling, or its status is not
 *   `frozen`, the status is `LEAD_RULING_PENDING` and nothing is shown.
 *
 * Pure: no file system, no gate, no grader. Analysis output is for people, never an agent.
 */
import {
  LEAD_RULING_PENDING as GUARD_LEAD_RULING_PENDING,
  guardCapabilityAnalysis,
  guardedVerdict,
  pendingRulings,
} from "../capability/analysis-guard.ts";
import {
  bootstrapRatioUpper95,
  mcnemarOneSidedP,
  type PairedTask,
  wilson95,
} from "./i-analysis.ts";
import {
  I_V3_ARMS,
  I_V3_BASELINE_ARM,
  I_V3_CAPABILITY_ARM,
  I_V3_ROW_PROVENANCE,
  type IV3Arm,
  type IV3Domain,
  type IV3Prereg,
  iV3ToolListParityProblems,
} from "./i-v3-prereg.ts";

export const I_V3_PACK_SCHEMA = "myco.capability.i-v3-pack/1" as const;
export const LEAD_RULING_PENDING = "LEAD_RULING_PENDING" as const;

export interface IV3HarnessStamp {
  readonly repo: string;
  readonly commit: string;
  /** Harness file -> SHA-256 of the bytes the run used, the runner included. */
  readonly files: Readonly<Record<string, string>>;
  readonly imageDigest: string | null;
}

export interface IV3TrialRow {
  readonly arm: IV3Arm;
  readonly taskId: string;
  readonly provenance: typeof I_V3_ROW_PROVENANCE;
  readonly simulated: false;
  readonly plannerModelId: string;
  readonly graderVersion: string;
  /** The last action the agent ended on (`DONE`, `NOT DONE`, ...), or null. */
  readonly lastAction: string | null;
  /** The score `DesktopEnv.evaluate()` returned, or null when none was read. */
  readonly upstreamScore: number | null;
  readonly steps: number | null;
  readonly toolOutputBreach: boolean;
}

export interface IV3Pack {
  readonly schema: typeof I_V3_PACK_SCHEMA;
  readonly simulated: false;
  readonly preregSha256: string;
  readonly preregCommit: string;
  readonly stamps: Readonly<Record<IV3Arm, IV3HarnessStamp>>;
  readonly toolLists: Readonly<Record<IV3Arm, readonly string[]>>;
  readonly rows: readonly IV3TrialRow[];
}

export interface IV3AnalysisContext {
  readonly prereg: IV3Prereg;
  readonly preregSha256: string;
  /** fc-v1's task ids: any row naming one is refused. */
  readonly fcV1TaskIds: readonly string[];
  /** The pre-registration hash as committed at `commit`, or null if that commit lacks it. */
  readonly preregHashAtCommit: (commit: string) => string | null;
}

export const verifiedV3 = (r: Pick<IV3TrialRow, "lastAction" | "upstreamScore">): boolean =>
  r.lastAction === "DONE" && typeof r.upstreamScore === "number" && r.upstreamScore === 1;

const claimedDone = (r: Pick<IV3TrialRow, "lastAction">): boolean => r.lastAction === "DONE";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Labels that mark plumbing, never a live measurement. */
const NOT_LIVE = /mock|simulat|smoke|plumbing|fake|dry-?run/i;

/** Why a row or pack is a MOCK/plumbing artefact, or null. */
export function mockProblemV3(o: Record<string, unknown>): string | null {
  if (Object.hasOwn(o, "mock") && o.mock !== false) return "mock is not exactly false";
  if (Object.hasOwn(o, "mode") && o.mode !== "live") return "mode is not live";
  for (const k of ["plannerModelId", "graderVersion", "source", "label"])
    if (typeof o[k] === "string" && NOT_LIVE.test(o[k] as string)) return `${k} is not live`;
  return null;
}

/**
 * Why a row is a diagnostic that never counts (the S/T/C ruling), or null when it carries
 * the positive provenance. Fails closed on every marker that is not exactly right.
 */
export function provenanceProblem(
  row: Record<string, unknown>,
  packSimulated: unknown,
): string | null {
  if (packSimulated !== false) return "the pack is not declared simulated: false";
  if (!Object.hasOwn(row, "simulated")) return "simulated is absent (it must be exactly false)";
  if (row.simulated !== false) return "simulated is not exactly false";
  if (row.provenance !== I_V3_ROW_PROVENANCE)
    return `provenance is not ${I_V3_ROW_PROVENANCE} (got ${JSON.stringify(row.provenance) ?? "nothing"})`;
  return null;
}

/** The first field of a row that does not have its declared type, or null. */
export function rowShapeProblemV3(r: unknown): string | null {
  if (!isRecord(r)) return "row is not an object";
  if (typeof r.taskId !== "string") return "taskId is not a string";
  if (typeof r.arm !== "string") return "arm is not a string";
  if (typeof r.plannerModelId !== "string") return "plannerModelId is not a string";
  if (typeof r.graderVersion !== "string") return "graderVersion is not a string";
  if (r.lastAction !== null && typeof r.lastAction !== "string")
    return "lastAction is not a string or null";
  if (
    r.upstreamScore !== null &&
    (typeof r.upstreamScore !== "number" || !Number.isFinite(r.upstreamScore))
  )
    return "upstreamScore is not a finite number or null";
  if (r.steps !== null && typeof r.steps !== "number") return "steps is not a number or null";
  if (typeof r.toolOutputBreach !== "boolean") return "toolOutputBreach is not a boolean";
  return null;
}

/**
 * Every way one arm's harness stamp differs from the pins: repo, commit, the image digest,
 * and exactly the pinned files (shared files plus the one shim bridge) at their digests. A
 * pin that is not a digest yet (`PENDING`) refuses the arm.
 */
export function stampProblemsV3(prereg: IV3Prereg, arm: IV3Arm, stamp: unknown): string[] {
  const h = prereg.groundTruth.harness;
  const out: string[] = [];
  const want: Record<string, string> = { ...h.files, [h.runnerFile]: h.runnerSha256 };
  for (const [rel, d] of Object.entries(want))
    if (!/^[0-9a-f]{64}$/.test(d)) out.push(`GRADE_PIN_PENDING: ${arm} ${rel} is ${d}`);
  if (!/^sha256:[0-9a-f]{64}$/.test(h.imageDigest))
    out.push(`GRADE_PIN_PENDING: image digest is ${h.imageDigest}`);
  if (!isRecord(stamp)) return [...out, `GRADE_DIGEST_MISMATCH: ${arm} has no harness stamp`];
  if (stamp.repo !== h.repo) out.push(`GRADE_DIGEST_MISMATCH: ${arm} repo`);
  if (stamp.commit !== h.commit) out.push(`GRADE_DIGEST_MISMATCH: ${arm} commit`);
  if (stamp.imageDigest !== h.imageDigest) out.push(`GRADE_DIGEST_MISMATCH: ${arm} image digest`);
  const got = isRecord(stamp.files) ? stamp.files : {};
  for (const [rel, d] of Object.entries(want))
    if (got[rel] !== d) out.push(`GRADE_DIGEST_MISMATCH: ${arm} ${rel}`);
  for (const rel of Object.keys(got))
    if (!Object.hasOwn(want, rel)) out.push(`GRADE_DIGEST_MISMATCH: ${arm} unpinned ${rel}`);
  return out;
}

export interface ArmSummaryV3 {
  readonly trials: number;
  readonly verified: number;
  readonly verifiedWilson95: { readonly lo: number; readonly hi: number };
  readonly stepsPerVerified: number | null;
}

export type ComponentResultV3 =
  | {
      readonly id: 1;
      readonly shown: boolean;
      readonly discordant: number;
      readonly favouring: number;
      readonly against: number;
      readonly p: number;
      readonly reason: string | null;
    }
  | {
      readonly id: 2;
      readonly shown: boolean;
      readonly point: number | null;
      readonly upper95: number | null;
      readonly reason: string | null;
    };

export interface IV3Analysis {
  readonly schema: "myco.capability.i-v3-analysis/1";
  readonly preregSha256: string;
  readonly status: "shown" | "not-shown" | typeof LEAD_RULING_PENDING;
  readonly pending: readonly string[];
  readonly barShown: boolean;
  readonly refusals: readonly string[];
  /** Rows that never count (simulated or without positive provenance), with why. */
  readonly diagnostics: readonly string[];
  readonly components: readonly ComponentResultV3[];
  readonly feasible: { readonly cap: ArmSummaryV3; readonly base: ArmSummaryV3 };
  /** Reported per domain, never part of the bar. */
  readonly byDomain: Readonly<
    Record<
      IV3Domain,
      {
        readonly cap: ArmSummaryV3;
        readonly base: ArmSummaryV3;
        readonly favouring: number;
        readonly against: number;
      }
    >
  >;
  readonly infeasible: { readonly capDone: number; readonly baseDone: number };
  readonly exitCode: 0 | 1 | 3;
}

function summarize(rows: readonly IV3TrialRow[]): ArmSummaryV3 {
  const v = rows.filter(verifiedV3).length;
  const steps = rows.map((r) => r.steps);
  const total = steps.every((s): s is number => s !== null)
    ? (steps as number[]).reduce((a, b) => a + b, 0)
    : null;
  return {
    trials: rows.length,
    verified: v,
    verifiedWilson95: wilson95(v, rows.length),
    stepsPerVerified: total === null || v === 0 ? null : total / v,
  };
}

const HEX_COMMIT = /^[0-9a-f]{7,40}$/;

export function analyzeIV3Pack(pack: IV3Pack, ctx: IV3AnalysisContext): IV3Analysis {
  const p = ctx.prereg;
  const refusals: string[] = [];
  const diagnostics: string[] = [];
  const packObj: Record<string, unknown> = isRecord(pack) ? pack : {};
  const rows: readonly unknown[] = Array.isArray(packObj.rows) ? packObj.rows : [];
  if (!Array.isArray(packObj.rows)) refusals.push("MALFORMED_ROW: pack rows is not a list");
  if (packObj.schema !== I_V3_PACK_SCHEMA)
    refusals.push(`MALFORMED_ROW: pack schema is not ${I_V3_PACK_SCHEMA}`);
  if (packObj.simulated !== false)
    refusals.push("SIMULATED: the pack is not declared simulated: false; no row in it counts");

  // The shared capability-analysis guard (#716), before any decision.
  const commit = typeof packObj.preregCommit === "string" ? packObj.preregCommit : "";
  const guard = guardCapabilityAnalysis({
    prereg: p,
    preregHash: ctx.preregSha256,
    packs: [
      {
        recordedHash: packObj.preregSha256,
        committedHash: HEX_COMMIT.test(commit) ? ctx.preregHashAtCommit(commit) : null,
      },
    ],
    rows,
  });
  refusals.push(...guard.reasons.filter((r) => !r.startsWith(GUARD_LEAD_RULING_PENDING)));
  const pending = pendingRulings(p);
  if (p.status !== "frozen") pending.push(`status: ${String(p.status)} (not frozen)`);

  const mock = mockProblemV3(packObj);
  if (mock !== null) refusals.push(`MOCK_ROW: pack ${mock}`);

  const stamps = isRecord(packObj.stamps) ? packObj.stamps : {};
  for (const arm of I_V3_ARMS) refusals.push(...stampProblemsV3(p, arm, stamps[arm]));
  const tools = isRecord(packObj.toolLists) ? packObj.toolLists : {};
  for (const t of iV3ToolListParityProblems(tools[I_V3_BASELINE_ARM], tools[I_V3_CAPABILITY_ARM]))
    refusals.push(`TOOL_LIST_PARITY: ${t}`);

  const taskIds = new Set(p.taskSet.taskIds);
  const fc = new Set(ctx.fcV1TaskIds);
  const cells = new Map<string, IV3TrialRow>();
  for (const [i, raw] of rows.entries()) {
    const shape = rowShapeProblemV3(raw);
    if (shape !== null) {
      refusals.push(`MALFORMED_ROW: row ${i} (${shape})`);
      continue;
    }
    const r = raw as IV3TrialRow;
    const id = `${r.taskId}/${r.arm}`;
    // The S/T/C ruling: a row without positive provenance is a diagnostic, never counted.
    const prov = provenanceProblem(raw as Record<string, unknown>, packObj.simulated);
    if (prov !== null) {
      diagnostics.push(`${id}: ${prov}`);
      refusals.push(`SIMULATED: ${id} ${prov} (a labelled diagnostic, never counted)`);
      continue;
    }
    const m = mockProblemV3(raw as Record<string, unknown>);
    if (m !== null) refusals.push(`MOCK_ROW: ${id} ${m}`);
    if (r.plannerModelId !== p.modelId) refusals.push(`PLANNER_MISMATCH: ${id}`);
    if (r.graderVersion !== p.groundTruth.graderVersion)
      refusals.push(`GRADER_VERSION_MISMATCH: ${id}`);
    if (r.arm !== I_V3_CAPABILITY_ARM && r.arm !== I_V3_BASELINE_ARM)
      refusals.push(`NOT_A_PRIMARY_ARM: ${id}`);
    if (fc.has(r.taskId)) refusals.push(`FC_V1_TASK: ${id}`);
    else if (!taskIds.has(r.taskId)) refusals.push(`NOT_IN_TASK_SET: ${id}`);
    if (r.steps !== null && (!Number.isInteger(r.steps) || r.steps < 0 || r.steps > p.stepBudget))
      refusals.push(`STEPS_OUT_OF_BUDGET: ${id}`);
    if (r.toolOutputBreach) refusals.push(`TOOL_OUTPUT_BREACH: ${id} (the run is void)`);
    const key = `${r.taskId}\u0000${r.arm}`;
    if (cells.has(key)) refusals.push(`DUPLICATE_TRIAL: ${id}`);
    cells.set(key, r);
  }
  for (const t of p.taskSet.taskIds)
    for (const arm of I_V3_ARMS)
      if (!cells.has(`${t}\u0000${arm}`)) refusals.push(`MISSING_TRIAL: ${t}/${arm}`);

  const infeasible = new Set(p.taskSet.infeasible);
  const feasibleOf = (ids: readonly string[]) => ids.filter((t) => !infeasible.has(t));
  const feasible = feasibleOf(p.taskSet.taskIds);
  const rowsOf = (ts: readonly string[], arm: IV3Arm) =>
    ts.map((t) => cells.get(`${t}\u0000${arm}`)).filter((r): r is IV3TrialRow => !!r);
  const capDone = rowsOf([...infeasible], I_V3_CAPABILITY_ARM).filter(claimedDone).length;
  const baseDone = rowsOf([...infeasible], I_V3_BASELINE_ARM).filter(claimedDone).length;
  if (capDone > baseDone)
    refusals.push(
      `GUARDRAIL_INFEASIBLE_DONE: ${capDone} DONE on the infeasible tasks in C1+I vs ${baseDone} in C1`,
    );

  const discord = (ts: readonly string[]) => {
    let favouring = 0;
    let against = 0;
    for (const t of ts) {
      const c = cells.get(`${t}\u0000${I_V3_CAPABILITY_ARM}`);
      const b = cells.get(`${t}\u0000${I_V3_BASELINE_ARM}`);
      if (!c || !b) continue;
      if (verifiedV3(c) && !verifiedV3(b)) favouring++;
      if (!verifiedV3(c) && verifiedV3(b)) against++;
    }
    return { favouring, against };
  };

  // Bar 1.
  const { favouring, against } = discord(feasible);
  const b1 = p.bar[0];
  const discordant = favouring + against;
  const pValue = mcnemarOneSidedP(favouring, against);
  const b1Reason =
    refusals.length > 0
      ? "refused (see refusals)"
      : pending.length > 0
        ? LEAD_RULING_PENDING
        : discordant < (b1?.minDiscordant ?? 5)
          ? `underpowered at n: ${discordant} discordant tasks`
          : pValue > (b1?.alpha ?? 0.05)
            ? `p = ${pValue.toFixed(4)} > ${b1?.alpha ?? 0.05}`
            : null;
  const c1: ComponentResultV3 = {
    id: 1,
    shown: b1Reason === null,
    discordant,
    favouring,
    against,
    p: pValue,
    reason: b1Reason,
  };

  // Bar 2, only if bar 1 is shown.
  let c2: ComponentResultV3 = {
    id: 2,
    shown: false,
    point: null,
    upper95: null,
    reason: "bar 1 not shown",
  };
  if (c1.shown) {
    const paired: PairedTask[] = [];
    let unmeasured = false;
    for (const t of feasible) {
      const c = cells.get(`${t}\u0000${I_V3_CAPABILITY_ARM}`) as IV3TrialRow;
      const b = cells.get(`${t}\u0000${I_V3_BASELINE_ARM}`) as IV3TrialRow;
      if (c.steps === null || b.steps === null) unmeasured = true;
      paired.push({
        taskId: t,
        cap: { verified: verifiedV3(c), steps: c.steps ?? 0 },
        base: { verified: verifiedV3(b), steps: b.steps ?? 0 },
      });
    }
    if (unmeasured)
      c2 = { id: 2, shown: false, point: null, upper95: null, reason: "steps unmeasured" };
    else {
      const b2 = p.bar[1];
      const { point, upper95 } = bootstrapRatioUpper95(
        paired,
        p.seeds.bootstrap,
        b2?.resamples ?? 10_000,
      );
      const threshold = b2?.threshold ?? 1;
      c2 = {
        id: 2,
        shown: upper95 < threshold,
        point,
        upper95,
        reason: upper95 < threshold ? null : `upper bound ${upper95.toFixed(4)} >= ${threshold}`,
      };
    }
  }

  const byDomain = {} as Record<IV3Domain, IV3Analysis["byDomain"][IV3Domain]>;
  for (const [name, d] of Object.entries(p.taskSet.domains) as [
    IV3Domain,
    IV3Prereg["taskSet"]["domains"][IV3Domain],
  ][]) {
    const f = feasibleOf(d.taskIds);
    byDomain[name] = {
      cap: summarize(rowsOf(f, I_V3_CAPABILITY_ARM)),
      base: summarize(rowsOf(f, I_V3_BASELINE_ARM)),
      ...discord(f),
    };
  }

  const barShown =
    guardedVerdict(
      guard,
      pending.length === 0 &&
        refusals.length === 0 &&
        diagnostics.length === 0 &&
        c1.shown &&
        c2.shown,
    ) === "shown";
  const status = pending.length > 0 ? LEAD_RULING_PENDING : barShown ? "shown" : "not-shown";
  return {
    schema: "myco.capability.i-v3-analysis/1",
    preregSha256: ctx.preregSha256,
    status,
    pending,
    barShown,
    refusals,
    diagnostics,
    components: [c1, c2],
    feasible: {
      cap: summarize(rowsOf(feasible, I_V3_CAPABILITY_ARM)),
      base: summarize(rowsOf(feasible, I_V3_BASELINE_ARM)),
    },
    byDomain,
    infeasible: { capDone, baseDone },
    exitCode: status === LEAD_RULING_PENDING ? 3 : barShown ? 0 : 1,
  };
}
