/**
 * Track P pre-registration p-v2 (draft, GitHub #858): the pin check and the pack analysis.
 *
 * The task set is the OSWorld `multi_apps` LibreOffice subset (`./p-v2-select.ts`). Both arms,
 * `B` (C1: one gate check on the end state, no checkpoints, no retry) and `B+P` (per-step gate
 * checkpoints plus one retry from the last verified checkpoint), are graded on the END STATE
 * by OSWorld's own evaluator (`DesktopEnv.evaluate()` at the pin). A trial row carries the
 * score upstream wrote (`upstreamScore`); a pass is exactly 1. Reading `result.txt` into that
 * field is the run harness's job, through `src/benchmark/upstream/r1-grade.ts` (on main since
 * #818: it reads the score upstream wrote and maps exactly 1.0 to a pass). This module does
 * not import it (p-v2 imports nothing under `upstream/`) and reads no `result.txt` itself.
 *
 * Order, before anything is counted:
 *  1. The shared capability-analysis guard (#716, `src/capability/analysis-guard.ts`) runs
 *     first on the pack's recorded hash and the hash of the pre-registration committed at its
 *     `preregCommit`. Refused: nothing is computed (`refused`, exit 1).
 *  2. Structural refusals: schema, task set, manifest digest, malformed rows (`refused`).
 *  3. Simulated rows: a row whose planner is not the pre-registered model id, or whose
 *     `simulated` member is present and not exactly `false`, is simulated (the guard's rule 2)
 *     and the pack is refused. Simulated rows are never evidence.
 *  4. Harness faults: a row with a `harnessFault` code is a harness fault, never an agent
 *     outcome. It is not counted as a fail, a pass or a step; the pack is not decided
 *     (`harness-fault-rerun`, exit 1) until that (task, arm) is re-run.
 *  5. Design: every pre-registered task exactly once per arm, ordinals in the pre-registered
 *     schedule (`incomplete`, exit 1).
 *  6. Pending rulings (the guard's rule 1): while the pre-registration lists any, the decision
 *     is `lead-ruling-pending` (exit 3) and no component is computed.
 *  7. Otherwise the bar of capability-spec-2 §P, as written: component 1 (exact one-sided
 *     McNemar on verified, p <= alpha with at least minDiscordant discordant tasks), component
 *     2 only if 1 is shown (steps per verified task, paired bootstrap one-sided 95% upper bound
 *     of B+P/B below 1), and the guardrail of zero gate false-verifieds over B+P trials. The
 *     verdict is `shown` only through the guard's `guardedVerdict`.
 *
 * The statistics are p-v1's (`./cross-app-prereg.ts`), imported unchanged; the
 * pre-registration pins that file, the shared guard, this file and the script by SHA-256. This
 * module imports nothing from the gate or the grader. Its output is a report for people; no
 * agent sees it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CAPABILITY_ANALYSIS_GUARD_PATH,
  guardCapabilityAnalysis,
  guardedVerdict,
} from "../capability/analysis-guard.ts";
import {
  assignmentSchedule,
  bootstrapRatioUpper95,
  mcnemarOneSided,
  type PPairedCell,
  preregHash,
  stepsRatio,
  zeroEventUpper95,
} from "./cross-app-prereg.ts";
import {
  buildManifest,
  jsonDigest,
  P_V2_MANIFEST_PATH,
  P_V2_SNAPSHOT_PATH,
  sha256Hex,
  type UpstreamSnapshot,
} from "./p-v2-select.ts";

export const P_V2_PREREG_PATH = "docs/product/capability-prereg/p-v2/prereg.json";
export const P_V2_PREREG_HASH_PATH = "docs/product/capability-prereg/p-v2/prereg.sha256";
export const P_V2_ANALYSIS_MODULE = "src/benchmark/p-v2-analysis.ts";
export const P_V2_SELECT_MODULE = "src/benchmark/p-v2-select.ts";
export const P_V2_SCRIPT = "scripts/p-v2.ts";
export const P_V1_STATS_MODULE = "src/benchmark/cross-app-prereg.ts";
export const P_V2_PACK_SCHEMA = "myco.cross-app.p-v2-pack/1" as const;

/** The pre-registration hash: SHA-256 over the canonical JSON (p-v1's rule). */
export const pV2PreregHash = (prereg: unknown): string => preregHash(prereg);

export type V2Arm = "B+P" | "B";
export type V2Verdict = "verified" | "refuted" | "uncertain";

export interface V2Trial {
  readonly taskId: string;
  readonly arm: V2Arm;
  readonly ordinal: number;
  readonly plannerModelId: string;
  readonly simulated?: unknown;
  readonly doneClaimed: boolean;
  /** The gate's end-state verdict; `not-called` only when no done claim was made. */
  readonly gateEnd: V2Verdict | "not-called" | null;
  /** B+P only: the final checkpoint's verdict (it covers every step and the end state). */
  readonly finalCheckpoint?: V2Verdict | "not-reached" | null;
  /** The score OSWorld's evaluator wrote for the end state, in [0, 1]; pass iff exactly 1. */
  readonly upstreamScore: number | null;
  /** A harness fault code (codes only), or null. A fault is never an agent outcome. */
  readonly harnessFault: string | null;
  readonly steps: number;
}

export type V2Decision =
  | "refused"
  | "harness-fault-rerun"
  | "incomplete"
  | "lead-ruling-pending"
  | "shown"
  | "not-shown";

export interface V2ArmSummary {
  readonly trials: number;
  readonly verified: number;
  readonly upstreamPass: number;
  readonly falseVerified: number;
  readonly falseDone: number;
  readonly correctNotAccepted: number;
  readonly totalSteps: number;
}

export interface V2Result {
  readonly decision: V2Decision;
  readonly verdict: "shown" | "not-shown";
  readonly exitCode: number;
  readonly reasons: readonly string[];
  readonly guard: { readonly code: string; readonly reasons: readonly string[] };
  readonly harnessFaults: readonly { taskId: string; arm: string; code: string }[];
  readonly evidence: "experiment-only (never R1 evidence)";
  readonly arms?: Readonly<Record<V2Arm, V2ArmSummary>>;
  readonly component1?: {
    readonly pOnly: number;
    readonly bOnly: number;
    readonly discordant: number;
    readonly p: number;
    readonly shown: boolean;
  };
  readonly component2?: {
    readonly computed: boolean;
    readonly ratio: number | null;
    readonly upper95: number | null;
    readonly shown: boolean;
  };
  readonly guardrail?: {
    readonly falseVerifiedBP: number;
    readonly falseVerifiedUpper95: number;
    readonly breached: boolean;
  };
}

const VERDICTS: ReadonlySet<unknown> = new Set(["verified", "refuted", "uncertain"]);
const CODE = /^[A-Z][A-Z0-9_]*$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNat = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** Upstream pass: the evaluator's score is exactly 1 (as #741's R1 grader reads it). */
export const upstreamPass = (t: V2Trial): boolean => t.upstreamScore === 1;

/** Verified: a done claim, the gate verified the end (and in B+P the final checkpoint), and
 * the upstream evaluator passed the end state. */
export function isVerified(t: V2Trial): boolean {
  return (
    t.doneClaimed === true &&
    t.gateEnd === "verified" &&
    (t.arm !== "B+P" || t.finalCheckpoint === "verified") &&
    upstreamPass(t)
  );
}

/** A gate false-verified: the gate said verified (end or final checkpoint) and upstream did not pass. */
export function isFalseVerified(t: V2Trial): boolean {
  const gateSaidVerified =
    t.gateEnd === "verified" || (t.arm === "B+P" && t.finalCheckpoint === "verified");
  return gateSaidVerified && !upstreamPass(t);
}

/** Problems with one row's shape; empty when well formed. */
function rowProblems(t: unknown, i: number, taskIds: ReadonlySet<string>): string[] {
  if (!isRecord(t)) return [`ROW_MALFORMED: trial ${i} is not an object`];
  const p: string[] = [];
  const bad = (what: string) => p.push(`ROW_MALFORMED: trial ${i} ${what}`);
  if (typeof t.taskId !== "string" || !taskIds.has(t.taskId)) bad("taskId is not a p-v2 task");
  if (t.arm !== "B+P" && t.arm !== "B") bad("arm");
  if (!isNat(t.ordinal)) bad("ordinal");
  if (typeof t.plannerModelId !== "string") bad("plannerModelId");
  if (typeof t.doneClaimed !== "boolean") bad("doneClaimed");
  if (!isNat(t.steps)) bad("steps");
  if (t.harnessFault !== null) {
    if (typeof t.harnessFault !== "string" || !CODE.test(t.harnessFault)) bad("harnessFault");
    return p;
  }
  const gateOk = VERDICTS.has(t.gateEnd) || (t.gateEnd === "not-called" && t.doneClaimed === false);
  if (!gateOk) bad("gateEnd");
  if (
    typeof t.upstreamScore !== "number" ||
    !Number.isFinite(t.upstreamScore) ||
    t.upstreamScore < 0 ||
    t.upstreamScore > 1
  )
    bad("upstreamScore");
  if (t.arm === "B+P" && !(VERDICTS.has(t.finalCheckpoint) || t.finalCheckpoint === "not-reached"))
    bad("finalCheckpoint");
  if (t.arm === "B" && t.finalCheckpoint !== undefined && t.finalCheckpoint !== null)
    bad("has a checkpoint in arm B");
  return p;
}

function summarize(trials: readonly V2Trial[]): V2ArmSummary {
  return {
    trials: trials.length,
    verified: trials.filter(isVerified).length,
    upstreamPass: trials.filter(upstreamPass).length,
    falseVerified: trials.filter(isFalseVerified).length,
    falseDone: trials.filter((t) => t.doneClaimed && !upstreamPass(t)).length,
    correctNotAccepted: trials.filter((t) => upstreamPass(t) && !isVerified(t)).length,
    totalSteps: trials.reduce((s, t) => s + t.steps, 0),
  };
}

interface PreregView {
  taskIds: string[];
  taskSetVersion: unknown;
  manifestSha256: unknown;
  plannerModelId: unknown;
  assignmentSeed: unknown;
  bootstrapSeed: unknown;
  alpha: number;
  minDiscordant: number;
  resamples: number;
}

function view(prereg: unknown): PreregView | null {
  if (!isRecord(prereg) || !isRecord(prereg.taskSet) || !isRecord(prereg.bar)) return null;
  const ts = prereg.taskSet;
  const bar = prereg.bar;
  const ids = ts.taskIds;
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) return null;
  if (typeof bar.alpha !== "number" || !isNat(bar.minDiscordant) || !isNat(bar.bootstrapResamples))
    return null;
  const model = isRecord(prereg.model) ? prereg.model : {};
  const seeds = isRecord(prereg.seeds) ? prereg.seeds : {};
  return {
    taskIds: ids as string[],
    taskSetVersion: ts.version,
    manifestSha256: ts.manifestSha256,
    plannerModelId: model.plannerModelId,
    assignmentSeed: seeds.assignment,
    bootstrapSeed: seeds.bootstrap,
    alpha: bar.alpha,
    minDiscordant: bar.minDiscordant,
    resamples: bar.bootstrapResamples,
  };
}

const EVIDENCE = "experiment-only (never R1 evidence)" as const;

/**
 * Analyse one pack against the pre-registration. `committedHash` is the pre-registration hash
 * of the file committed at the pack's `preregCommit` (null when it cannot be read). Pure.
 */
export function analyzePV2Pack(
  prereg: unknown,
  pack: unknown,
  committedHash: string | null,
): V2Result {
  const pk = isRecord(pack) ? pack : {};
  const rawTrials = Array.isArray(pk.trials) ? (pk.trials as unknown[]) : [];
  const v = view(prereg);
  const model = v?.plannerModelId;
  // Rule 2 input: a row with another planner counts as simulated.
  const guardRows = rawTrials.map((t) =>
    isRecord(t) && typeof model === "string" && t.plannerModelId === model
      ? t
      : { simulated: true },
  );
  const guard = guardCapabilityAnalysis({
    prereg,
    preregHash: pV2PreregHash(prereg),
    packs: [{ recordedHash: pk.preregSha256, committedHash }],
    rows: guardRows,
  });
  const g = { code: guard.code, reasons: guard.reasons };
  const done = (
    decision: V2Decision,
    exitCode: number,
    reasons: string[],
    extra: Partial<V2Result> = {},
  ): V2Result => ({
    decision,
    verdict: "not-shown",
    exitCode,
    reasons,
    guard: g,
    harnessFaults: [],
    evidence: EVIDENCE,
    ...extra,
  });

  if (guard.refused) return done("refused", 1, [...guard.reasons]);
  if (v === null) return done("refused", 1, ["PREREG_MALFORMED: taskSet or bar unreadable"]);

  const structural: string[] = [];
  if (pk.schema !== P_V2_PACK_SCHEMA)
    structural.push("PACK_SCHEMA: not myco.cross-app.p-v2-pack/1");
  if (pk.taskSetVersion !== v.taskSetVersion) structural.push("TASK_SET_MISMATCH");
  if (pk.manifestSha256 !== v.manifestSha256) structural.push("MANIFEST_MISMATCH");
  if (!Array.isArray(pk.trials) || rawTrials.length === 0) structural.push("NO_TRIALS");
  const ids = new Set(v.taskIds);
  for (const [i, t] of rawTrials.entries()) structural.push(...rowProblems(t, i, ids));
  if (structural.length > 0) return done("refused", 1, structural);

  if (guard.simulatedRows.length > 0)
    return done("refused", 1, [
      `SIMULATED_ROW: ${guard.simulatedRows.length} row(s); simulated rows are never evidence`,
    ]);

  const trials = rawTrials as V2Trial[];
  const faults = trials
    .filter((t) => t.harnessFault !== null)
    .map((t) => ({ taskId: t.taskId, arm: t.arm, code: t.harnessFault as string }));
  if (faults.length > 0)
    return done(
      "harness-fault-rerun",
      1,
      [
        `HARNESS_FAULT: ${faults.length} trial(s) must be re-run; a harness fault is never an agent outcome`,
      ],
      { harnessFaults: faults },
    );

  const design: string[] = [];
  for (const arm of ["B+P", "B"] as const) {
    const seen = trials.filter((t) => t.arm === arm).map((t) => t.taskId);
    if (seen.length !== v.taskIds.length || new Set(seen).size !== seen.length)
      design.push(`DESIGN: arm ${arm} does not cover every task exactly once`);
    else if (v.taskIds.some((id) => !seen.includes(id)))
      design.push(`DESIGN: arm ${arm} misses a task`);
  }
  if (typeof v.assignmentSeed !== "string") design.push("DESIGN: no assignment seed");
  else if (design.length === 0) {
    const slots = assignmentSchedule(v.taskIds, v.assignmentSeed);
    for (const t of trials) {
      const slot = slots[t.ordinal];
      if (slot === undefined || slot.arm !== t.arm || slot.taskId !== t.taskId) {
        design.push(`DESIGN: trial (${t.taskId}, ${t.arm}) is not at ordinal ${t.ordinal}`);
        break;
      }
    }
  }
  if (design.length > 0) return done("incomplete", 1, design);

  if (guard.pending.length > 0) return done("lead-ruling-pending", 3, [...guard.reasons]);
  if (typeof v.bootstrapSeed !== "string")
    return done("incomplete", 1, ["DESIGN: no bootstrap seed"]);

  const bp = trials.filter((t) => t.arm === "B+P");
  const b = trials.filter((t) => t.arm === "B");
  const byTask = (xs: V2Trial[]) => new Map(xs.map((t) => [t.taskId, t]));
  const bpm = byTask(bp);
  const bm = byTask(b);
  const cells: PPairedCell[] = v.taskIds.map((id) => {
    const p = bpm.get(id) as V2Trial;
    const q = bm.get(id) as V2Trial;
    return { pSteps: p.steps, pVerified: isVerified(p), bSteps: q.steps, bVerified: isVerified(q) };
  });
  const pOnly = cells.filter((c) => c.pVerified && !c.bVerified).length;
  const bOnly = cells.filter((c) => !c.pVerified && c.bVerified).length;
  const p = mcnemarOneSided(pOnly, bOnly);
  const shown1 = p <= v.alpha && pOnly + bOnly >= v.minDiscordant;
  let component2: NonNullable<V2Result["component2"]> = {
    computed: false,
    ratio: null,
    upper95: null,
    shown: false,
  };
  if (shown1) {
    const upper = bootstrapRatioUpper95(cells, v.resamples, v.bootstrapSeed);
    component2 = { computed: true, ratio: stepsRatio(cells), upper95: upper, shown: upper < 1 };
  }
  const falseVerifiedBP = bp.filter(isFalseVerified).length;
  const breached = falseVerifiedBP > 0;
  const computedShown = shown1 && component2.shown && !breached;
  const verdict = guardedVerdict(guard, computedShown);
  const reasons: string[] = [];
  if (!shown1)
    reasons.push(
      pOnly + bOnly < v.minDiscordant
        ? `UNDERPOWERED: ${pOnly + bOnly} discordant task(s) at n = ${v.taskIds.length}`
        : "COMPONENT1_NOT_SHOWN",
    );
  else if (!component2.shown) reasons.push("COMPONENT2_NOT_SHOWN");
  if (breached) reasons.push(`GUARDRAIL: ${falseVerifiedBP} gate false-verified in B+P`);
  return {
    decision: verdict,
    verdict,
    exitCode: 0,
    reasons,
    guard: g,
    harnessFaults: [],
    evidence: EVIDENCE,
    arms: { "B+P": summarize(bp), B: summarize(b) },
    component1: { pOnly, bOnly, discordant: pOnly + bOnly, p, shown: shown1 },
    component2,
    guardrail: {
      falseVerifiedBP,
      falseVerifiedUpper95: zeroEventUpper95(bp.length),
      breached,
    },
  };
}

// ---------------------------------------------------------------- pin check

const fileSha = (root: string, path: string): string => sha256Hex(readFileSync(join(root, path)));

const readJson = (root: string, path: string): unknown =>
  JSON.parse(readFileSync(join(root, path), "utf8"));

/** The files the pre-registration pins by SHA-256 of their bytes. */
export const P_V2_PINNED_FILES = [
  P_V2_ANALYSIS_MODULE,
  P_V2_SCRIPT,
  CAPABILITY_ANALYSIS_GUARD_PATH,
  P_V1_STATS_MODULE,
  P_V2_SELECT_MODULE,
] as const;

/** The values the pre-registration should pin, computed from the tree as it is. */
export function pV2Digests(root: string): Record<string, string> {
  const out: Record<string, string> = {
    "taskSet.snapshotSha256": jsonDigest(readJson(root, P_V2_SNAPSHOT_PATH)),
    "taskSet.manifestSha256": jsonDigest(readJson(root, P_V2_MANIFEST_PATH)),
  };
  for (const path of P_V2_PINNED_FILES) out[path] = fileSha(root, path);
  out.preregSha256 = pV2PreregHash(readJson(root, P_V2_PREREG_PATH));
  return out;
}

/** Every way the committed p-v2 files disagree with each other; empty when consistent. */
export function checkPV2(root: string): string[] {
  try {
    return pinProblems(root);
  } catch {
    return ["PV2_FILES_UNREADABLE: a p-v2 file is missing or does not parse"];
  }
}

function pinProblems(root: string): string[] {
  const problems: string[] = [];
  const prereg = readJson(root, P_V2_PREREG_PATH);
  if (!isRecord(prereg)) return ["PREREG_MALFORMED: not an object"];
  const recorded = readFileSync(join(root, P_V2_PREREG_HASH_PATH), "utf8").trim();
  if (recorded !== pV2PreregHash(prereg)) problems.push("PREREG_HASH: prereg.sha256 differs");

  const snapshot = readJson(root, P_V2_SNAPSHOT_PATH) as UpstreamSnapshot;
  const manifest = readJson(root, P_V2_MANIFEST_PATH) as { tasks: { taskId: string }[] };
  if (jsonDigest(manifest) !== jsonDigest(buildManifest(snapshot)))
    problems.push("MANIFEST_DRIFT: tasks.json is not buildManifest(snapshot)");
  const ts = isRecord(prereg.taskSet) ? prereg.taskSet : {};
  if (ts.manifestSha256 !== jsonDigest(manifest)) problems.push("PIN: taskSet.manifestSha256");
  if (ts.snapshotSha256 !== jsonDigest(snapshot)) problems.push("PIN: taskSet.snapshotSha256");
  const ids = manifest.tasks.map((t) => t.taskId);
  if (JSON.stringify(ts.taskIds) !== JSON.stringify(ids)) problems.push("PIN: taskSet.taskIds");
  if (ts.n !== ids.length) problems.push("PIN: taskSet.n");

  const an = isRecord(prereg.analysis) ? prereg.analysis : {};
  const want: [string, unknown][] = [
    [P_V2_ANALYSIS_MODULE, an.moduleSha256],
    [P_V2_SCRIPT, an.scriptSha256],
  ];
  const mods = Array.isArray(an.modules) ? an.modules.filter(isRecord) : [];
  for (const path of [CAPABILITY_ANALYSIS_GUARD_PATH, P_V1_STATS_MODULE, P_V2_SELECT_MODULE]) {
    const m = mods.find((x) => x.path === path);
    if (m === undefined) problems.push(`PIN: analysis.modules lacks ${path}`);
    else want.push([path, m.sha256]);
  }
  for (const [path, sha] of want)
    if (sha !== fileSha(root, path)) problems.push(`PIN: ${path} sha256`);
  return problems;
}
