/**
 * Track M's m-v2 pre-registration (GitHub #857; capability-spec §2 M and §3): load and check
 * `docs/product/capability-prereg/m-v2/prereg.json` and its `split.json`, compute the
 * pre-registration hash (SHA-256 over canonical JSON, the same rule as m-v1), resolve the
 * base surface by the pre-registered rule, and derive the seeded run order.
 *
 * m-v2 repoints m-v1 from rep-v1 (fc-v1, Myco-authored) to the public `osworld-office-v1`
 * task set at OSWorld pin `0ad41bee`, Calc only (lead ruling B1 on #875), with the step cap and
 * timeout of B2. The bar, the arms and the skill-store rules are m-v1's.
 *
 * This module imports nothing from #875 (track I's i-v2, not on main) and nothing from
 * `src/gate` or `src/benchmark`: the analysis never shares code with the gate or the grader.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mcnemarPower } from "./m-v2-power.ts";
import {
  M_V2_SPLIT_SCHEMA,
  type MV2Split,
  mV2SplitProblems,
  mV2SplitSha256,
  taskIdsSha256,
} from "./m-v2-split.ts";
import { canonicalJson, sha256 } from "./record.ts";

export const M_V2_PREREG_PATH = "docs/product/capability-prereg/m-v2/prereg.json";
export const M_V2_PREREG_SHA256_PATH = "docs/product/capability-prereg/m-v2/prereg.sha256";
export const M_V2_SPLIT_PATH = "docs/product/capability-prereg/m-v2/split.json";
export const M_V1_PREREG_PATH = "docs/product/capability-prereg/m-v1/prereg.json";
export const M_V2_PREREG_SCHEMA = "myco.capability-prereg/1";
export const M_V2_VERSION = "m-v2";
export const M_V2_ROW_SCHEMA = "myco.skills.m-v2-row/1";
export const M_V2_PACK_SCHEMA = "myco.skills.m-v2-pack/1";
export const M_V2_ANALYSIS_SCRIPT = "scripts/m-v2-learning-analysis.ts";

/** Lead ruling 2 on #856, applied to track M by the #857 brief. */
export const M_V2_MODEL = "claude-opus-5-5";
export const LEAD_RULINGS_SOURCE =
  "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482";
export const APPLIED_RULING_IDS = [
  "harness",
  "model-and-budget",
  "sample-size",
  "myco-state-reach",
  "assets",
] as const;
/**
 * Lead rulings 2 and 3 on #856 in the lead's exact words (bold and bullet markers dropped).
 * B2 and B1 on #875 supersede their step-cap-and-timeout and Writer clauses; the file's
 * `applied` text says how. B2 also requires the file to carry no "#741 R1" text, so the one
 * clause naming that run is elided as "[…]", and `leadRulings.quoting` says so.
 */
export const LEAD_RULING_QUOTES: Readonly<Record<string, string>> = {
  "model-and-budget":
    "2. Model and budget. `claude-opus-5-5` for both arms, with the same step cap and timeout as […]. Runs are paced to leave builder and verifier headroom on the subscription. Every cost number is labelled a token-derived estimate.",
  "sample-size":
    "3. Sample size. Add Writer through `state_text` now. At n≈46, power is about 0.5, which is too weak. WAA stays phase 2. Recompute and state the power for the new n in the pre-registration.",
};

/** The pins m-v2 takes from #741 and OSWorld. */
export const TASK_SOURCE_COMMIT = "a0bb77a97770e67dfbc88a3fc90d5c90c1ebfe01";
export const TASKS_SHA256 = "ccb0ff275fdd92aa4d9da191a2b6c83a119f423282d731a45a80ba3792bdc3fc";
export const OSWORLD_COMMIT = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
/** The one infeasible Calc task at the pin (Calc only: lead ruling B1 on #875). */
export const INFEASIBLE_IDS = ["2bd59342-0664-4ccb-ba87-79379096cc08"] as const;
export const COUNTS = {
  tasks: 47,
  feasible: 46,
  learn: 24,
  repeat: 24,
  similar: 22,
  testUnits: 46,
} as const;
export const TASKS_PER_DOMAIN = {
  libreoffice_calc: 47,
} as const;
/** SHA-256 of the sorted Calc ids: the same value i-v2 pins for its Calc subset. */
export const CALC_IDS_SHA256 = "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79";

/**
 * Lead rulings on #875 (track I's i-v2), comment 7259678317, applied to track M by the #865
 * brief: B1, i-v2 is Calc-only; B2, the step cap and timeout are the fc-v1 R1 pilot values on
 * main. #741's public R1 budget stays PENDING and separate; m-v2 does not cite it.
 */
export const TRACK_I_RULINGS_SOURCE =
  "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317";
export const TRACK_I_RULING_IDS = ["calc-only", "step-cap-and-timeout"] as const;
export const M_V2_STEP_BUDGET = 30;
export const M_V2_WALL_CLOCK_S = 1800;
/** Where on main the fc-v1 R1 pilot's step cap and trial timeout live. */
export const BUDGET_SOURCE_PATH = "benchmark/pilot/r1/config.json";
/** The main commit B2 cites for that file (an ancestor of main). */
export const BUDGET_SOURCE_COMMIT = "2109cb379a02dd11ce181ae22ba5638b6009dc15";
/** Text the pre-registration may not carry anywhere: B2 removes the "#741 R1" provenance. */
export const FORBIDDEN_BUDGET_PROVENANCE = /#741 R1|#741's branch at a0bb77a9/;

export const SKILL_STORE_FILES = [
  "src/skills/record.ts",
  "src/skills/store.ts",
  "src/skills/admission.ts",
  "src/skills/retrieve.ts",
  "src/skills/rep-row.ts",
] as const;

/** A pin whose value starts with this is not yet available; every pack is refused. */
export const PENDING_PIN = "PENDING";

export type MV2Status = "draft" | "frozen";
export type MV2Arm = "skills-on" | "cold";
export const BASE_SURFACES_V2 = ["C1", "C1+I", "hcu+shell+J"] as const;
export type BaseSurfaceV2 = (typeof BASE_SURFACES_V2)[number];

/** The parsed pre-registration. Members are read defensively by the checker. */
export type MV2Prereg = Record<string, unknown> & {
  readonly status?: unknown;
  readonly seeds?: { readonly split?: unknown; readonly assignment?: unknown };
  readonly pins?: Record<string, unknown>;
};

export interface LoadedMV2Prereg {
  readonly prereg: MV2Prereg;
  readonly hash: string;
  readonly split: MV2Split;
}

/** The pre-registration hash: SHA-256 over canonical JSON (capability-spec §3.1; m-v1's rule). */
export function preregHash(prereg: unknown): string {
  return sha256(canonicalJson(prereg));
}

export function readMV2Prereg(repoRoot: string, path = M_V2_PREREG_PATH): LoadedMV2Prereg {
  const prereg = JSON.parse(readFileSync(join(repoRoot, path), "utf8")) as MV2Prereg;
  const split = JSON.parse(readFileSync(join(repoRoot, M_V2_SPLIT_PATH), "utf8")) as MV2Split;
  return { prereg, hash: preregHash(prereg), split };
}

/** Read access to repo files, injected so tests can tamper. */
export interface RepoIo {
  readonly fileSha256: (path: string) => string | null;
  readonly readText: (path: string) => string | null;
}

export function repoIo(repoRoot: string): RepoIo {
  const read = (path: string): Buffer | null => {
    try {
      return readFileSync(join(repoRoot, path));
    } catch {
      return null;
    }
  };
  return {
    fileSha256: (path) => {
      const b = read(path);
      return b === null ? null : sha256(b);
    },
    readText: (path) => read(path)?.toString("utf8") ?? null,
  };
}

/** The spec section text from its `### ` heading up to the next `## ` heading. */
export function specSection(text: string, heading: string): string | null {
  const start = text.indexOf(`\n### ${heading}\n`);
  if (start < 0) return null;
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start + 1, end < 0 ? undefined : end);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const SEED = /^[A-Za-z0-9._:-]{8,64}$/;
const SHA = /^[0-9a-f]{64}$/;

/** Ids of the pending list, in order. */
export function pendingIds(prereg: unknown): string[] {
  return arr(rec(prereg).leadRulingPending).map((p) => str(rec(p).id));
}

/** The pins that are still PENDING, by name. */
export function pendingPins(prereg: unknown): string[] {
  return Object.entries(rec(rec(prereg).pins))
    .filter(([k, v]) => k !== "note" && (typeof v !== "string" || v.startsWith(PENDING_PIN)))
    .map(([k]) => k);
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Every way the loaded pre-registration breaks #857, capability-spec §2 M or §3, or the lead
 * rulings it applies. Empty when it holds.
 */
export function mV2PreregProblems(loaded: LoadedMV2Prereg, io: RepoIo): string[] {
  const p = rec(loaded.prereg);
  const out: string[] = [];
  if (p.schema !== M_V2_PREREG_SCHEMA) out.push("schema");
  if (p.track !== "M" || p.version !== M_V2_VERSION) out.push("track/version");

  // Status. A frozen file has no pending ruling, no PENDING pin and a step budget.
  const status = p.status;
  if (status !== "draft" && status !== "frozen") out.push("status is not draft or frozen");
  if (rec(p.ratification).status !== status) out.push("ratification.status differs from status");
  if (!Array.isArray(rec(p.ratification).pending)) out.push("ratification.pending is not a list");
  if (!Array.isArray(p.leadRulingPending)) out.push("leadRulingPending is not a list");
  const pending = pendingIds(p);
  if (new Set(pending).size !== pending.length || pending.some((id) => id === ""))
    out.push("leadRulingPending ids are not unique and non-empty");
  for (const item of arr(p.leadRulingPending))
    if (str(rec(item).question) === "" || str(rec(item).draft) === "")
      out.push(`pending ${str(rec(item).id)} has no question or draft`);
  if (status === "frozen") {
    if (pending.length > 0) out.push("a frozen pre-registration has pending rulings");
    if (pendingPins(p).length > 0) out.push("a frozen pre-registration has PENDING pins");
  }

  // m-v1 is kept unchanged.
  const v1 = io.readText(M_V1_PREREG_PATH);
  const pred = rec(p.predecessor);
  if (pred.path !== M_V1_PREREG_PATH) out.push("predecessor.path");
  if (v1 === null || preregHash(JSON.parse(v1)) !== pred.preregHash)
    out.push("m-v1 changed: its hash is not predecessor.preregHash");

  // The spec section the bar comes from.
  const spec = rec(p.spec);
  const specText = io.readText(str(spec.path));
  const section = specText === null ? null : specSection(specText, str(spec.section));
  if (section === null || sha256(section) !== spec.sectionSha256)
    out.push("spec section M changed or is missing");

  // Lead rulings (#856), applied.
  const lr = rec(p.leadRulings);
  if (lr.source !== LEAD_RULINGS_SOURCE) out.push("leadRulings.source is not the #856 ruling");
  const applied = arr(lr.applied).map((a) => rec(a));
  if (applied.map((a) => a.id).join(",") !== APPLIED_RULING_IDS.join(","))
    out.push("leadRulings.applied is not the five #856 rulings in order");
  for (const a of applied)
    if (str(a.ruling) === "" || str(a.applied) === "")
      out.push(`ruling ${str(a.id)} has no ruling or applied text`);
  for (const [id, quote] of Object.entries(LEAD_RULING_QUOTES))
    if (str(applied.find((a) => a.id === id)?.ruling) !== quote)
      out.push(`ruling ${id} is not the lead's exact words`);

  // Harness (ruling 1) and cost label (ruling 2).
  const h = rec(p.harness);
  if (h.apiBilled !== false) out.push("harness.apiBilled is not false");
  if (
    !/headless Claude Code/.test(str(h.runtime)) ||
    /api key|with a key|messages api/i.test(str(h.runtime))
  )
    out.push("harness.runtime is not headless Claude Code on the subscription");
  if (!/capped cost estimate/.test(str(h.apiRule)) || !/Tiffany/.test(str(h.apiRule)))
    out.push("harness.apiRule does not hold the capped-estimate rule");
  if (!/token-derived estimate/.test(str(p.costBasis)))
    out.push("costBasis is not the estimate label");
  if (p.modelId !== M_V2_MODEL) out.push(`modelId is not ${M_V2_MODEL} (lead ruling 2)`);
  if (p.retryBudget !== 0) out.push("retryBudget is not 0");

  // Lead rulings on #875 (B1 Calc-only, B2 step cap and timeout), applied.
  const ti = rec(p.trackIRulings);
  if (ti.source !== TRACK_I_RULINGS_SOURCE) out.push("trackIRulings.source is not the #875 ruling");
  const tiApplied = arr(ti.applied).map((a) => rec(a));
  if (tiApplied.map((a) => a.id).join(",") !== TRACK_I_RULING_IDS.join(","))
    out.push("trackIRulings.applied is not B1 (calc-only) and B2 (step-cap-and-timeout) in order");
  for (const a of tiApplied)
    if (str(a.ruling) === "" || str(a.applied) === "")
      out.push(`#875 ruling ${str(a.id)} has no ruling or applied text`);
  for (const id of TRACK_I_RULING_IDS)
    if (pending.includes(id)) out.push(`${id} is ruled on #875 but still pending`);

  // Step cap and timeout (B2): the fc-v1 R1 pilot values on main, read from the cited file.
  if (p.stepBudget !== M_V2_STEP_BUDGET) out.push(`stepBudget is not ${M_V2_STEP_BUDGET} (B2)`);
  if (p.wallClockBudgetS !== M_V2_WALL_CLOCK_S)
    out.push(`wallClockBudgetS is not ${M_V2_WALL_CLOCK_S} (B2)`);
  const bsrc = rec(p.budgetSource);
  if (bsrc.path !== BUDGET_SOURCE_PATH) out.push(`budgetSource.path is not ${BUDGET_SOURCE_PATH}`);
  if (bsrc.mainCommit !== BUDGET_SOURCE_COMMIT)
    out.push(`budgetSource.mainCommit is not ${BUDGET_SOURCE_COMMIT}`);
  if (/#741/.test(canonicalJson(bsrc))) out.push("budgetSource cites #741");
  const cfgText = io.readText(BUDGET_SOURCE_PATH);
  let cfg: Record<string, unknown> = {};
  try {
    cfg = rec(cfgText === null ? null : JSON.parse(cfgText));
  } catch {
    cfg = {};
  }
  if (rec(cfg.actuatorLoopPolicy).stepBudget !== p.stepBudget)
    out.push(`stepBudget is not ${BUDGET_SOURCE_PATH} actuatorLoopPolicy.stepBudget`);
  if (rec(cfg.pacing).trialTimeoutS !== p.wallClockBudgetS)
    out.push(`wallClockBudgetS is not ${BUDGET_SOURCE_PATH} pacing.trialTimeoutS`);
  if (FORBIDDEN_BUDGET_PROVENANCE.test(canonicalJson(p)))
    out.push("the pre-registration still cites #741 R1 for the budget (B2)");

  // Assets (ruling 5).
  const assets = rec(p.assets);
  if (!Array.isArray(assets.vendored) || assets.vendored.length !== 0)
    out.push("assets.vendored is not empty");

  // Task set and split.
  const ts = rec(p.taskSet);
  const src = rec(ts.source);
  if (ts.version !== "osworld-office-v1") out.push("taskSet.version");
  if (src.commit !== TASK_SOURCE_COMMIT) out.push("taskSet.source.commit");
  if (src.tasksSha256 !== TASKS_SHA256) out.push("taskSet.source.tasksSha256");
  if (rec(ts.upstream).commit !== OSWORLD_COMMIT) out.push("taskSet.upstream.commit");
  for (const [k, v] of Object.entries(COUNTS))
    if (ts[k] !== v) out.push(`taskSet.${k} is not ${v}`);
  if (canonicalJson(ts.infeasible) !== canonicalJson(INFEASIBLE_IDS))
    out.push("taskSet.infeasible is not the pinned infeasible Calc id");
  if (ts.taskIdsSha256 !== CALC_IDS_SHA256)
    out.push("taskSet.taskIdsSha256 is not the Calc id hash i-v2 pins");
  if (ts.split !== M_V2_SPLIT_PATH) out.push("taskSet.split");
  const split = loaded.split;
  if (split?.schema !== M_V2_SPLIT_SCHEMA) out.push("split schema");
  if (ts.splitSha256 !== mV2SplitSha256(split))
    out.push("taskSet.splitSha256 does not match split.json");
  out.push(...mV2SplitProblems(split).map((m) => `split: ${m}`));
  if (split?.splitSeed !== rec(p.seeds).split)
    out.push("split.json was not built with seeds.split");
  const ids = arr(split?.tasks).map((t) => str(rec(t).taskId));
  if (ts.taskIdsSha256 !== taskIdsSha256(ids)) out.push("taskSet.taskIdsSha256");
  const c = rec(split?.counts);
  for (const [k, v] of Object.entries(COUNTS))
    if (c[k] !== v) out.push(`split.counts.${k} is not ${v}`);
  for (const [d, n] of Object.entries(TASKS_PER_DOMAIN))
    if (arr(split?.tasks).filter((t) => rec(t).domain === d).length !== n)
      out.push(`split has not ${n} ${d} tasks`);
  const excluded = arr(split?.excluded).map((e) => str(rec(e).taskId));
  if (canonicalJson(excluded) !== canonicalJson(INFEASIBLE_IDS))
    out.push("split.excluded is not the infeasible Calc id");

  // Seeds.
  const s = rec(p.seeds);
  for (const k of ["split", "assignment", "bootstrap"])
    if (!SEED.test(str(s[k]))) out.push(`seeds.${k}`);
  if (new Set([s.split, s.assignment, s.bootstrap]).size !== 3) out.push("seeds must be distinct");

  // Trials.
  const tr = rec(p.trials);
  if (
    tr.learn !== COUNTS.learn ||
    tr.test !== 2 * COUNTS.testUnits ||
    tr.total !== COUNTS.learn + 2 * COUNTS.testUnits
  )
    out.push("trials are not learn + 2 x test units");

  // Arms, bar, base surface: m-v1's, unchanged.
  const arms = rec(p.arms);
  if (arms.treatment !== "skills-on" || arms.control !== "cold") out.push("arms");
  if (!/empty store/.test(str(arms.adviceDelivery))) out.push("arms.adviceDelivery");
  const b = rec(p.bar);
  if (
    !/mcnemar/i.test(str(b.test)) ||
    b.sided !== "one-sided" ||
    b.alpha !== 0.05 ||
    b.minDiscordant !== 5 ||
    b.direction !== "skills-on better than cold"
  )
    out.push("bar is not the spec's exact one-sided McNemar at 0.05 with 5 discordant");
  const bs = rec(p.baseSurface);
  const cand = arr(bs.candidates).map((x) => rec(x));
  if (
    bs.fallback !== "C1" ||
    cand.length !== 2 ||
    cand[0]?.capability !== "I" ||
    cand[0]?.surface !== "C1+I" ||
    cand[1]?.capability !== "J" ||
    cand[1]?.surface !== "hcu+shell+J"
  )
    out.push("baseSurface candidates are not I (C1+I), J (hcu+shell+J), fallback C1");
  if (arr(bs.measurementOrder).join(">") !== "I>J>M") out.push("baseSurface.measurementOrder");

  // Power: every stated row recomputes, and the n-46 15- and 10-point rows are stated (B1).
  const pw = rec(p.power);
  const rows = arr(pw.rows).map((r) => rec(r));
  for (const p10 of [0.2, 0.15])
    if (!rows.some((r) => r.n === COUNTS.testUnits && r.p10 === p10 && r.p01 === 0.05))
      out.push(`power does not state the n ${COUNTS.testUnits}, p10 ${p10} row`);
  for (const r of rows) {
    const { n, p10, p01 } = r;
    let got: number | null = null;
    if (typeof n === "number" && typeof p10 === "number" && typeof p01 === "number") {
      try {
        got = round2(mcnemarPower({ n, p10, p01, alpha: 0.05, minDiscordant: 5 }));
      } catch {
        got = null;
      }
    }
    if (got === null)
      out.push(`power row n ${String(n)}, ${String(p10)}/${String(p01)} is invalid`);
    else if (got !== r.power) out.push(`power at n ${n}, ${p10}/${p01} is ${got}, not ${r.power}`);
  }
  for (const r of rows.filter((x) => x.n === COUNTS.testUnits && x.p01 === 0.05))
    if (!str(pw.statement).includes(`${r.power}`))
      out.push(`power.statement does not give the n ${COUNTS.testUnits} power ${r.power}`);

  // Skill store: unchanged from m-v1, byte for byte.
  const store = arr(rec(p.skillStore).files).map((f) => rec(f));
  if (store.map((f) => f.path).join(",") !== SKILL_STORE_FILES.join(","))
    out.push("skillStore.files are not the store, record, admission, retrieve and row files");
  const v1Pins = new Map(
    v1 === null
      ? []
      : arr(rec(rec(JSON.parse(v1)).analysis).files).map((f) => [rec(f).path, rec(f).sha256]),
  );
  for (const f of store) {
    const actual = io.fileSha256(str(f.path));
    if (actual === null || actual !== f.sha256) out.push(`skill-store file ${str(f.path)} changed`);
    if (v1Pins.has(f.path) && v1Pins.get(f.path) !== f.sha256)
      out.push(`skill-store file ${str(f.path)} differs from m-v1's pin`);
  }

  // Schemas, pins and analysis files.
  if (p.rowSchema !== M_V2_ROW_SCHEMA) out.push("rowSchema");
  if (p.packSchema !== M_V2_PACK_SCHEMA) out.push("packSchema");
  if (!isRecord(p.pins)) out.push("pins");
  const an = rec(p.analysis);
  if (!str(an.command).startsWith(`npx tsx ${M_V2_ANALYSIS_SCRIPT} `)) out.push("analysis.command");
  const files = arr(an.files).map((f) => rec(f));
  if (files.length === 0) out.push("analysis.files is empty");
  for (const f of files) {
    if (!SHA.test(str(f.sha256))) out.push(`analysis file ${str(f.path)} has no sha256`);
    const actual = io.fileSha256(str(f.path));
    if (actual === null) out.push(`analysis file ${str(f.path)} is missing`);
    else if (actual !== f.sha256) out.push(`analysis file ${str(f.path)} changed since the freeze`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Base surface (capability-spec §2 M; the m-v1 rule, src/skills/m-prereg.ts resolveBaseSurface)
// ---------------------------------------------------------------------------------------------

export interface CapabilityOutcomeV2 {
  readonly status: "shown" | "not-shown" | "not-run";
  readonly verifiedRate: number | null;
  readonly preregHash: string | null;
}

export interface BaseSurfaceBasisV2 {
  readonly I: CapabilityOutcomeV2;
  readonly J: CapabilityOutcomeV2;
}

/**
 * The m-v1 rule, unchanged: M runs after I is decided (and J, if J ran); of the capabilities
 * shown, the higher grader-verified rate wins, a tie goes to I; none shown gives C1. A copy,
 * so the m-v2 analysis does not import fc-v1's task-set code; a test pins it to m-v1's.
 */
export function resolveBaseSurfaceV2(
  basis: BaseSurfaceBasisV2,
): { ok: true; surface: BaseSurfaceV2 } | { ok: false; code: string } {
  if (basis?.I?.status === "not-run") return { ok: false, code: "I_NOT_DECIDED" };
  for (const [name, o] of [
    ["I", basis?.I],
    ["J", basis?.J],
  ] as const) {
    if (o === undefined || o === null) return { ok: false, code: `${name}_MISSING` };
    if (o.status === "not-run") continue;
    if (o.preregHash === null || !SHA.test(o.preregHash))
      return { ok: false, code: `${name}_PREREG_MISSING` };
    if (o.status === "shown" && (o.verifiedRate === null || !(o.verifiedRate >= 0)))
      return { ok: false, code: `${name}_RATE_MISSING` };
  }
  const iShown = basis.I.status === "shown";
  const jShown = basis.J.status === "shown";
  if (iShown && jShown)
    return {
      ok: true,
      surface:
        (basis.J.verifiedRate as number) > (basis.I.verifiedRate as number)
          ? "hcu+shell+J"
          : "C1+I",
    };
  if (iShown) return { ok: true, surface: "C1+I" };
  if (jShown) return { ok: true, surface: "hcu+shell+J" };
  return { ok: true, surface: "C1" };
}

// ---------------------------------------------------------------------------------------------
// Schedule (capability-spec §1.3: seeded, interleaved, ABBA per unit; m-v1's method)
// ---------------------------------------------------------------------------------------------

export interface MV2Schedule {
  readonly learn: readonly string[];
  readonly test: readonly { readonly unitId: string; readonly arm: MV2Arm }[];
}

const rank = (seed: string, item: string) => sha256(`${seed}\u0000${item}`);

/** The pre-registered run order, from the assignment seed only. */
export function mV2Schedule(split: MV2Split, assignmentSeed: string): MV2Schedule {
  const sortBy = (prefix: string) => (a: string, b: string) => {
    const x = rank(assignmentSeed, `${prefix}:${a}`);
    const y = rank(assignmentSeed, `${prefix}:${b}`);
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const learn = split.learn.map((t) => t.taskId).sort(sortBy("learn"));
  const units = split.test.map((u) => u.unitId).sort(sortBy("test"));
  const first: MV2Arm =
    Number.parseInt(rank(assignmentSeed, "first-arm").slice(0, 1), 16) % 2 === 0
      ? "cold"
      : "skills-on";
  const second: MV2Arm = first === "cold" ? "skills-on" : "cold";
  const test = units.flatMap((unitId, i) =>
    i % 2 === 0
      ? [
          { unitId, arm: first },
          { unitId, arm: second },
        ]
      : [
          { unitId, arm: second },
          { unitId, arm: first },
        ],
  );
  return { learn, test };
}
