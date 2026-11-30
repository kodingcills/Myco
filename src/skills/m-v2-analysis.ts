/**
 * Track M's m-v2 analysis (GitHub #857; pre-registration
 * `docs/product/capability-prereg/m-v2/prereg.json`).
 *
 * Order of decisions, all fail closed:
 * 1. The shared capability-analysis guard (#716, `src/capability/analysis-guard.ts`) runs
 *    first. A pack whose pre-registration hash does not match, or whose frozen commit does not
 *    hold this pre-registration, is refused (`PREREG_HASH_MISMATCH`) and nothing is computed.
 * 2. Refusals: a PENDING pin (`M_V2_PIN_PENDING`), an analysis file changed since the freeze,
 *    a malformed pack or row, and a row whose task id is not in `split.json`, such as an
 *    fc-v1 id (`M_V2_TASK_NOT_IN_SPLIT`).
 * 3. The guard's other rules: a non-empty pending list (`LEAD_RULING_PENDING`) and any
 *    simulated row (`SIMULATED`) block "shown". A row whose planner is not a Claude model id,
 *    or that carries a MOCK, smoke or plumbing label, counts as simulated.
 * 4. The bar (capability-spec §2 M): exact one-sided McNemar over the 46 Calc test units,
 *    skills-on better than cold, p ≤ 0.05 with at least 5 discordant units; every guardrail,
 *    the coverage of the schedule, the base-surface rule and the frozen status must hold.
 *
 * Verified: a done claim and an upstream DesktopEnv.evaluate() score of exactly 1.0, no
 * harness fault; learn rows also need the gate's verified-and-accepted verdict. The output is
 * a report for people; it is never shown to an agent. Nothing here is R1 evidence.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  GUARD_EXIT_LEAD_RULING_PENDING,
  GUARD_EXIT_OK,
  GUARD_EXIT_REFUSED,
  guardCapabilityAnalysis,
  guardedVerdict,
} from "../capability/analysis-guard.ts";
import { wilson } from "../foundry/stats.ts";
import { mcnemarOneSidedP } from "./m-v2-power.ts";
import {
  BASE_SURFACES_V2,
  type BaseSurfaceBasisV2,
  type LoadedMV2Prereg,
  M_V2_PACK_SCHEMA,
  M_V2_PREREG_PATH,
  M_V2_ROW_SCHEMA,
  mV2PreregProblems,
  mV2Schedule,
  pendingPins,
  preregHash,
  type RepoIo,
  readMV2Prereg,
  repoIo,
  resolveBaseSurfaceV2,
} from "./m-v2-prereg.ts";
import type { MV2Kind } from "./m-v2-split.ts";
import { isSimulatedPlanner } from "./record.ts";
import { GENESIS } from "./store.ts";

export const M_V2_REPORT_SCHEMA = "myco.skills.m-v2-report/1" as const;

export const M_V2_PIN_PENDING = "M_V2_PIN_PENDING" as const;
export const M_V2_TASK_NOT_IN_SPLIT = "M_V2_TASK_NOT_IN_SPLIT" as const;
export const M_V2_PACK_MALFORMED = "M_V2_PACK_MALFORMED" as const;
export const M_V2_PREREG_INVALID = "M_V2_PREREG_INVALID" as const;
export const M_V2_NOT_FROZEN = "M_V2_NOT_FROZEN" as const;

/** Labels that mark a stand-in run; a row carrying one counts as simulated. */
const PLUMBING_LABEL = /\b(mock|smoke|plumbing|simulat\w*|dry[- ]?run|fake|scripted)\b/i;

export interface MV2Gate {
  readonly verdict: "verified" | "refuted" | "uncertain";
  readonly accepted: boolean;
}

export interface MV2Row {
  readonly schema: typeof M_V2_ROW_SCHEMA;
  readonly phase: "learn" | "test";
  readonly arm: "learn" | "skills-on" | "cold";
  /** The test unit, or null in the learn phase. */
  readonly unitId: string | null;
  readonly taskId: string;
  readonly scheduleIndex: number;
  readonly runId: string;
  readonly preregHash: string;
  readonly plannerModelId: string;
  readonly storeHead: string;
  readonly claim: "done" | "not-done" | "none";
  /** Upstream DesktopEnv.evaluate()'s score, or null when the trial was not scored. */
  readonly score: number | null;
  /** Learn phase only; null in the test phase. */
  readonly gate: MV2Gate | null;
  readonly harnessFault: string | null;
  readonly label?: string;
  readonly simulated?: unknown;
}

export interface MV2Pack {
  readonly schema: typeof M_V2_PACK_SCHEMA;
  readonly preregHash: string;
  readonly preregCommit: string;
  readonly baseSurface: string;
  readonly baseSurfaceBasis: BaseSurfaceBasisV2;
  /** The frozen learn-phase store's head (what skills-on rows ran against). */
  readonly storeHead: string;
  readonly rows: readonly MV2Row[];
  readonly storedSkills: readonly { readonly skillId: string; readonly sourceRunId: string }[];
  readonly gateAudit: readonly {
    readonly runId: string;
    readonly taskId: string;
    readonly verdict: string;
    readonly accepted: boolean;
  }[];
  readonly simulated?: unknown;
}

export interface MV2Cell {
  readonly n: number;
  readonly skillsOnVerified: number;
  readonly coldVerified: number;
  readonly skillsOnOnly: number;
  readonly coldOnly: number;
  readonly p: number;
  readonly skillsOnWilson95: readonly [number, number] | null;
  readonly coldWilson95: readonly [number, number] | null;
}

export interface MV2Report {
  readonly schema: typeof M_V2_REPORT_SCHEMA;
  readonly result: "refused" | "simulated" | "not-shown" | "shown";
  readonly codes: readonly string[];
  readonly reasons: readonly string[];
  readonly guard: { readonly code: string; readonly pending: readonly string[] };
  readonly primary: MV2Cell | null;
  readonly secondary: {
    readonly repeat: MV2Cell;
    readonly similar: MV2Cell;
    readonly perDomain: Readonly<Record<string, MV2Cell>>;
  } | null;
  readonly exitCode: number;
  readonly r1Evidence: false;
}

export interface MV2AnalyzeContext {
  readonly loaded: LoadedMV2Prereg;
  /** The hash of the pre-registration committed at the pack's recorded commit, or null. */
  readonly committedHash: string | null;
  readonly io: RepoIo;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Verified under m-v2: a done claim, a score of exactly 1.0, no fault; learn rows gated. */
export function verifiedV2(row: MV2Row): boolean {
  if (row.claim !== "done" || row.score !== 1 || row.harnessFault !== null) return false;
  if (row.phase === "test") return row.gate === null;
  return row.gate?.verdict === "verified" && row.gate.accepted === true;
}

/** A row that counts as simulated for the guard: its own flag, its planner, or a label. */
function guardRow(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const planner = typeof row.plannerModelId === "string" ? row.plannerModelId : "";
  const label = typeof row.label === "string" ? row.label : "";
  if (isSimulatedPlanner(planner) || PLUMBING_LABEL.test(planner) || PLUMBING_LABEL.test(label))
    return { ...row, simulated: true };
  return row;
}

function rowProblems(r: unknown, i: number): string[] {
  if (!isRecord(r)) return [`row ${i} is not an object`];
  const out: string[] = [];
  if (r.schema !== M_V2_ROW_SCHEMA) out.push(`row ${i}: schema`);
  if (r.phase !== "learn" && r.phase !== "test") out.push(`row ${i}: phase`);
  if (r.phase === "learn" && (r.arm !== "learn" || r.unitId !== null))
    out.push(`row ${i}: learn arm`);
  if (r.phase === "test" && r.arm !== "skills-on" && r.arm !== "cold") out.push(`row ${i}: arm`);
  if (r.phase === "test" && typeof r.unitId !== "string") out.push(`row ${i}: unitId`);
  if (r.phase === "test" && r.gate !== null) out.push(`row ${i}: a test row calls no gate`);
  if (!Number.isInteger(r.scheduleIndex)) out.push(`row ${i}: scheduleIndex`);
  for (const k of ["taskId", "runId", "preregHash", "plannerModelId", "storeHead"])
    if (typeof r[k] !== "string") out.push(`row ${i}: ${k}`);
  if (r.claim !== "done" && r.claim !== "not-done" && r.claim !== "none")
    out.push(`row ${i}: claim`);
  if (r.score !== null && typeof r.score !== "number") out.push(`row ${i}: score`);
  if (r.harnessFault !== null && typeof r.harnessFault !== "string")
    out.push(`row ${i}: harnessFault`);
  return out;
}

function cell(
  units: readonly string[],
  on: Map<string, MV2Row>,
  cold: Map<string, MV2Row>,
): MV2Cell {
  let a = 0;
  let b = 0;
  let sOn = 0;
  let sCold = 0;
  for (const u of units) {
    const x = on.get(u) !== undefined && verifiedV2(on.get(u) as MV2Row);
    const y = cold.get(u) !== undefined && verifiedV2(cold.get(u) as MV2Row);
    if (x) sOn++;
    if (y) sCold++;
    if (x && !y) a++;
    if (y && !x) b++;
  }
  return {
    n: units.length,
    skillsOnVerified: sOn,
    coldVerified: sCold,
    skillsOnOnly: a,
    coldOnly: b,
    p: mcnemarOneSidedP(a, b),
    skillsOnWilson95: wilson(sOn, units.length),
    coldWilson95: wilson(sCold, units.length),
  };
}

const refused = (codes: string[], reasons: string[], guard: MV2Report["guard"]): MV2Report => ({
  schema: M_V2_REPORT_SCHEMA,
  result: "refused",
  codes,
  reasons,
  guard,
  primary: null,
  secondary: null,
  exitCode: GUARD_EXIT_REFUSED,
  r1Evidence: false,
});

/** Analyse one pack. Pure apart from what `ctx.io` reads; never throws on a bad pack. */
export function analyzeMV2Pack(pack: unknown, ctx: MV2AnalyzeContext): MV2Report {
  const { loaded } = ctx;
  const p = isRecord(pack) ? pack : {};
  const rows: unknown[] = Array.isArray(p.rows) ? p.rows : [];
  const guard = guardCapabilityAnalysis({
    prereg: loaded.prereg,
    preregHash: loaded.hash,
    packs: [{ recordedHash: p.preregHash, committedHash: ctx.committedHash }],
    rows: [
      { simulated: Object.hasOwn(p, "simulated") ? p.simulated : false },
      ...rows.map(guardRow),
    ],
  });
  const g = { code: guard.code, pending: guard.pending };
  if (guard.refused) return refused([guard.code], [...guard.reasons], g);

  // Refusals: compute nothing.
  const codes: string[] = [];
  const reasons: string[] = [];
  const pins = pendingPins(loaded.prereg);
  if (pins.length > 0) {
    codes.push(M_V2_PIN_PENDING);
    reasons.push(`${M_V2_PIN_PENDING}: ${pins.join(", ")}`);
  }
  const preregProblems = mV2PreregProblems(loaded, ctx.io);
  if (preregProblems.length > 0) {
    codes.push(M_V2_PREREG_INVALID);
    reasons.push(`${M_V2_PREREG_INVALID}: ${preregProblems.join("; ")}`);
  }
  const shape: string[] = [];
  if (p.schema !== M_V2_PACK_SCHEMA) shape.push("pack schema");
  if (!Array.isArray(p.rows) || rows.length === 0) shape.push("pack has no rows");
  if (!Array.isArray(p.storedSkills)) shape.push("storedSkills");
  if (!Array.isArray(p.gateAudit)) shape.push("gateAudit");
  if (typeof p.storeHead !== "string") shape.push("storeHead");
  rows.forEach((r, i) => {
    shape.push(...rowProblems(r, i));
    if (isRecord(r) && r.preregHash !== p.preregHash) shape.push(`row ${i}: another prereg hash`);
  });
  if (shape.length > 0) {
    codes.push(M_V2_PACK_MALFORMED);
    reasons.push(`${M_V2_PACK_MALFORMED}: ${shape.join("; ")}`);
  }
  const inSplit = new Set(loaded.split.tasks.map((t) => t.taskId));
  const outside = rows.filter((r) => isRecord(r) && !inSplit.has(r.taskId as string));
  if (outside.length > 0) {
    codes.push(M_V2_TASK_NOT_IN_SPLIT);
    reasons.push(`${M_V2_TASK_NOT_IN_SPLIT}: ${outside.length} row(s)`);
  }
  if (codes.length > 0) return refused(codes, reasons, g);

  const good = rows as MV2Row[];
  const pk = p as unknown as MV2Pack;

  // Coverage: every scheduled slot exactly once, nothing else.
  const sched = mV2Schedule(loaded.split, String(loaded.prereg.seeds?.assignment));
  const notShown: string[] = [];
  const learnRows = good.filter((r) => r.phase === "learn");
  const testRows = good.filter((r) => r.phase === "test");
  const learnSlots = new Set(sched.learn.map((t, i) => `${i}|${t}`));
  const testSlots = new Set(sched.test.map((t, i) => `${i}|${t.unitId}|${t.arm}`));
  const seenL = new Set<string>();
  const seenT = new Set<string>();
  const unitTask = new Map(loaded.split.test.map((u) => [u.unitId, u.taskId]));
  for (const r of learnRows) {
    const k = `${r.scheduleIndex}|${r.taskId}`;
    if (!learnSlots.has(k) || seenL.has(k))
      notShown.push(`learn slot ${k} unscheduled or repeated`);
    seenL.add(k);
  }
  for (const r of testRows) {
    const k = `${r.scheduleIndex}|${r.unitId}|${r.arm}`;
    if (!testSlots.has(k) || seenT.has(k)) notShown.push(`test slot ${k} unscheduled or repeated`);
    if (unitTask.get(r.unitId as string) !== r.taskId) notShown.push(`test slot ${k}: task id`);
    seenT.add(k);
  }
  if (seenL.size !== learnSlots.size || seenT.size !== testSlots.size)
    notShown.push("coverage: a scheduled slot is missing");

  // Store heads: learn and cold on GENESIS, skills-on on the frozen head.
  for (const r of good) {
    const want = r.arm === "skills-on" ? pk.storeHead : GENESIS;
    if (r.storeHead !== want) notShown.push(`run ${r.runId}: store head`);
  }
  if (pk.storeHead === GENESIS && pk.storedSkills.length > 0)
    notShown.push("stored skills with a GENESIS store head");

  // Guardrails: every stored skill comes from a verified learn trial, per the gate audit log.
  const learnByRun = new Map(learnRows.map((r) => [r.runId, r]));
  for (const s of pk.storedSkills) {
    const src = learnByRun.get(s?.sourceRunId);
    if (src === undefined || !verifiedV2(src)) {
      notShown.push(`guardrail: skill ${s?.skillId} has no verified learn source`);
      continue;
    }
    const decisions = pk.gateAudit.filter((d) => d?.runId === src.runId);
    const last = decisions.at(-1);
    if (
      last === undefined ||
      decisions.some((d) => d.taskId !== src.taskId) ||
      last.verdict !== "verified" ||
      last.accepted !== true
    )
      notShown.push(
        `guardrail: skill ${s.skillId} is not verified and accepted in the gate audit log`,
      );
  }

  // Base surface.
  const base = resolveBaseSurfaceV2(pk.baseSurfaceBasis);
  if (!base.ok) notShown.push(`base surface: ${base.code}`);
  else if (base.surface !== pk.baseSurface || !BASE_SURFACES_V2.includes(base.surface))
    notShown.push("base surface is not the rule's");

  // The bar.
  const on = new Map(
    testRows.filter((r) => r.arm === "skills-on").map((r) => [r.unitId as string, r]),
  );
  const cold = new Map(
    testRows.filter((r) => r.arm === "cold").map((r) => [r.unitId as string, r]),
  );
  const units = loaded.split.test.map((u) => u.unitId);
  const primary = cell(units, on, cold);
  const byKind = (k: MV2Kind) => loaded.split.test.filter((u) => u.kind === k).map((u) => u.unitId);
  const domains = [...new Set(loaded.split.test.map((u) => u.domain))].sort();
  const secondary = {
    repeat: cell(byKind("repeat"), on, cold),
    similar: cell(byKind("similar"), on, cold),
    perDomain: Object.fromEntries(
      domains.map((d) => [
        d,
        cell(
          loaded.split.test.filter((u) => u.domain === d).map((u) => u.unitId),
          on,
          cold,
        ),
      ]),
    ),
  };
  const discordant = primary.skillsOnOnly + primary.coldOnly;
  if (!(primary.skillsOnOnly > primary.coldOnly))
    notShown.push("not in the pre-registered direction");
  if (discordant < 5)
    notShown.push(`underpowered: ${discordant} discordant units at n ${primary.n}`);
  if (!(primary.p <= 0.05)) notShown.push(`p ${primary.p} > 0.05`);
  const frozen = loaded.prereg.status === "frozen";
  const outCodes: string[] = [];
  const outReasons: string[] = [...guard.reasons];
  if (!guard.mayShow) outCodes.push(guard.code);
  if (!frozen) {
    outCodes.push(M_V2_NOT_FROZEN);
    outReasons.push(`${M_V2_NOT_FROZEN}: status is ${String(loaded.prereg.status)}`);
  }
  outReasons.push(...notShown);
  const verdict = guardedVerdict(guard, notShown.length === 0 && frozen);
  const simulated = guard.simulatedRows.length > 0;
  return {
    schema: M_V2_REPORT_SCHEMA,
    result: simulated ? "simulated" : verdict,
    codes: outCodes,
    reasons: outReasons,
    guard: g,
    primary,
    secondary,
    exitCode: guard.pending.length > 0 ? GUARD_EXIT_LEAD_RULING_PENDING : GUARD_EXIT_OK,
    r1Evidence: false,
  };
}

/** The hash of the m-v2 pre-registration as committed at `commit`, or null. */
export function committedPreregHash(repoRoot: string, commit: string): string | null {
  if (!/^[0-9a-f]{40}$/.test(commit)) return null;
  try {
    const text = execFileSync("git", ["show", `${commit}:${M_V2_PREREG_PATH}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return preregHash(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Read a pack file and analyse it against the repository's committed pre-registration. */
export function analyzeMV2PackFile(repoRoot: string, packPath: string): MV2Report {
  let pack: unknown;
  try {
    pack = JSON.parse(readFileSync(packPath, "utf8"));
  } catch {
    pack = null;
  }
  const commit = isRecord(pack) && typeof pack.preregCommit === "string" ? pack.preregCommit : "";
  return analyzeMV2Pack(pack, {
    loaded: readMV2Prereg(repoRoot),
    committedHash: committedPreregHash(repoRoot, commit),
    io: repoIo(repoRoot),
  });
}
