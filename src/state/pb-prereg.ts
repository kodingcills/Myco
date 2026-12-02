/**
 * #909: the pb-v1 pre-registration DRAFT (perception beyond accessibility) and its checks.
 *
 * The draft is `docs/product/capability-prereg/pb-v1/prereg.draft.json`. It is deliberately
 * not named `prereg.json`: it is not a pre-registration yet (no analysis, pending rulings,
 * a perception server and an exposure filter that do not exist), so it must not be picked up
 * as one by the freeze or guard-adoption checks. Freezing it is a follow-up that writes
 * `prereg.json` with a guarded analysis (#716), after every `pbFreezeBlockers` code clears.
 *
 * It builds on i-v2 (#856, PR #875) and does not duplicate it: the task set is i-v2's, named
 * by path and by i-v2's `taskIdsSha256`, never copied. The arms are `PB_ARM_TOOLS` in
 * `./pb-arms.ts`; the draft records them and `pbPreregDraftProblems` refuses any drift.
 *
 * Reads only committed repo files and node builtins; imports nothing from the gate, the
 * grader or ground-truth code (test/state/state-independence.test.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_SERVER_NAME } from "../integrity/surface.ts";
import {
  PB_ARM_SOURCES,
  PB_ARM_TOOLS,
  PB_ARMS,
  PB_FILTERING_SERVERS,
  PERCEPTION_SOURCES,
} from "./pb-arms.ts";

export const PB_PREREG_DIR = "docs/product/capability-prereg/pb-v1";
export const PB_PREREG_DRAFT = `${PB_PREREG_DIR}/prereg.draft.json`;
export const PB_PREREG_DRAFT_SCHEMA = "myco.capability.prereg-draft/1" as const;
/** The i-v2 pre-registration whose task set pb-v1 inherits (PR #875; not on main yet). */
export const I_V2_PREREG = "docs/product/capability-prereg/i-v2/prereg.json";
/** The `myco-perceive` server entry point (queued follow-up). */
export const PERCEIVE_SERVER_SCRIPT = "scripts/myco-perceive.ts";
/**
 * The harness pb-v1's arms are wired on today: main's Ultra harness (`ultraArgv` and the
 * `myco-c1` action tools in `./c1-ultra.ts`). #856 ruling 1 puts every Track I arm on one
 * harness, and i-v2 (PR #875) names its own (`harness.id`). pb-v1 cannot freeze until the two
 * ids are equal (`HARNESS_DIFFERS_FROM_I_V2`), so its `pixels` arm is exactly i-v2's C1.
 */
export const PB_HARNESS_ID = "headless-claude-code-ultra/myco-c1";

const SHA256_HEX = /^[0-9a-f]{64}$/;

const logChoose = (n: number, k: number): number => {
  let s = 0;
  for (let i = 1; i <= k; i += 1) s += Math.log(n - k + i) - Math.log(i);
  return s;
};
const binomPmf = (n: number, k: number, p: number): number => {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  return Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p));
};

/**
 * One-sided exact McNemar p-value: P(X >= x) for X ~ Bin(d, 1/2), where d is the total
 * discordant count and x the discordant pairs favouring the capability. Not
 * `mcnemarOneSidedP(favouring, against)` in `src/orchestrate/v-bar.ts`, whose second
 * argument is the opposing count, not the total.
 */
export function mcnemarTailP(d: number, x: number): number {
  let p = 0;
  for (let k = x; k <= d; k += 1) p += binomPmf(d, k, 0.5);
  return Math.min(1, p);
}

/**
 * Power of the exact one-sided McNemar test with a minimum discordant count (capability spec
 * §1.5): n paired tasks; p10 = P(capability passes, baseline fails); p01 = the reverse.
 */
export function mcnemarPower(input: {
  readonly n: number;
  readonly p10: number;
  readonly p01: number;
  readonly alpha: number;
  readonly minDiscordant: number;
}): number {
  const { n, p10, p01, alpha, minDiscordant } = input;
  const pd = p10 + p01;
  if (!(n >= 1 && Number.isInteger(n) && pd > 0 && pd <= 1)) throw new Error("POWER_INPUT_INVALID");
  const q = p10 / pd;
  let power = 0;
  for (let d = minDiscordant; d <= n; d += 1) {
    const pD = binomPmf(n, d, pd);
    let reject = 0;
    for (let x = 0; x <= d; x += 1) if (mcnemarTailP(d, x) <= alpha) reject += binomPmf(d, x, q);
    power += pD * reject;
  }
  return power;
}

/** Every structural problem code `pbPreregDraftProblems` can return. */
export const PB_DRAFT_CODES = [
  "PB_DRAFT_NOT_OBJECT",
  "PB_DRAFT_SCHEMA",
  "PB_DRAFT_NOT_DRAFT",
  "PB_DRAFT_ARMS_DRIFT",
  "PB_DRAFT_SOURCES_DRIFT",
  "PB_DRAFT_TASKSET_REF",
  "PB_DRAFT_DUPLICATES_I_V2",
  "PB_DRAFT_HARNESS",
  "PB_DRAFT_GATE",
  "PB_DRAFT_PENDING_EMPTY",
  "PB_DRAFT_POWER",
  "PB_DRAFT_ANALYSIS_PRESENT",
  "PB_DRAFT_LIVE_RUNS",
] as const;
export type PbDraftCode = (typeof PB_DRAFT_CODES)[number];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const sameArray = (a: unknown, b: readonly string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Structural checks on the draft. Empty = a well-formed draft (NOT a frozen pre-registration:
 * see `pbFreezeBlockers`).
 */
export function pbPreregDraftProblems(doc: unknown): PbDraftCode[] {
  if (!isObj(doc)) return ["PB_DRAFT_NOT_OBJECT"];
  const out = new Set<PbDraftCode>();
  if (
    doc.schema !== PB_PREREG_DRAFT_SCHEMA ||
    doc.track !== "PB" ||
    doc.version !== 1 ||
    doc.issue !== "#909"
  )
    out.add("PB_DRAFT_SCHEMA");
  if (doc.status !== "draft") out.add("PB_DRAFT_NOT_DRAFT");
  const arms = isObj(doc.arms) ? doc.arms : {};
  const tools = isObj(arms.tools) ? arms.tools : {};
  const sources = isObj(arms.sources) ? arms.sources : {};
  if (
    !sameArray(arms.order, PB_ARMS) ||
    Object.keys(tools).length !== PB_ARMS.length ||
    PB_ARMS.some((a) => !sameArray(tools[a], PB_ARM_TOOLS[a]))
  )
    out.add("PB_DRAFT_ARMS_DRIFT");
  if (
    !sameArray(arms.fallbackChain, PERCEPTION_SOURCES) ||
    Object.keys(sources).length !== PB_ARMS.length ||
    PB_ARMS.some((a) => !sameArray(sources[a], PB_ARM_SOURCES[a]))
  )
    out.add("PB_DRAFT_SOURCES_DRIFT");
  const ts = isObj(doc.taskSet) ? doc.taskSet : {};
  const ref = isObj(ts.inherits) ? ts.inherits : {};
  if (
    ref.prereg !== I_V2_PREREG ||
    typeof ref.taskIdsSha256 !== "string" ||
    !SHA256_HEX.test(ref.taskIdsSha256)
  )
    out.add("PB_DRAFT_TASKSET_REF");
  if ("taskIds" in ts || "taskIds" in ref) out.add("PB_DRAFT_DUPLICATES_I_V2");
  const h = isObj(doc.harness) ? doc.harness : {};
  if (
    h.kind !== "ultra-headless-claude-code" ||
    h.id !== PB_HARNESS_ID ||
    h.apiSpendUsd !== 0 ||
    h.argv !== "ultraArgv (src/state/c1-ultra.ts)"
  )
    out.add("PB_DRAFT_HARNESS");
  if (doc.gate !== "absent-in-all-arms") out.add("PB_DRAFT_GATE");
  if (!Array.isArray(doc.leadRulingPending) || doc.leadRulingPending.length === 0)
    out.add("PB_DRAFT_PENDING_EMPTY");
  if (!powerMatches(doc.power)) out.add("PB_DRAFT_POWER");
  if (doc.analysis !== null) out.add("PB_DRAFT_ANALYSIS_PRESENT");
  if (doc.liveRuns !== "forbidden") out.add("PB_DRAFT_LIVE_RUNS");
  return [...out];
}

/** Every power row the draft states must equal `mcnemarPower` to 3 decimals. */
function powerMatches(power: unknown): boolean {
  if (!isObj(power) || !Array.isArray(power.rows) || power.rows.length === 0) return false;
  return power.rows.every((r) => {
    if (!isObj(r)) return false;
    const { n, p10, p01, alpha, minDiscordant, power: stated } = r;
    if (![n, p10, p01, alpha, minDiscordant, stated].every((x) => typeof x === "number"))
      return false;
    try {
      const got = mcnemarPower({
        n: n as number,
        p10: p10 as number,
        p01: p01 as number,
        alpha: alpha as number,
        minDiscordant: minDiscordant as number,
      });
      return Math.abs(got - (stated as number)) < 0.0005;
    } catch {
      return false;
    }
  });
}

export const PB_FREEZE_BLOCKERS = [
  "STATUS_DRAFT",
  "LEAD_RULING_PENDING",
  "I_V2_NOT_ON_MAIN",
  "I_V2_NOT_FROZEN",
  "I_V2_TASKSET_MISMATCH",
  "HARNESS_DIFFERS_FROM_I_V2",
  "ANALYSIS_MISSING",
  "PERCEIVE_SERVER_NOT_BUILT",
  "STATE_EXPOSURE_FILTER_MISSING",
  "BUDGET_NOT_PINNED",
] as const;
export type PbFreezeBlocker = (typeof PB_FREEZE_BLOCKERS)[number];

/**
 * What stands between the draft and a frozen pb-v1, read from the repo at `root`. Fails
 * closed: an unreadable i-v2 counts as not on main. Empty only when every piece exists.
 */
export function pbFreezeBlockers(
  doc: Record<string, unknown>,
  root: string,
  filtering: ReadonlySet<string> = PB_FILTERING_SERVERS,
): PbFreezeBlocker[] {
  const out: PbFreezeBlocker[] = [];
  if (doc.status !== "frozen") out.push("STATUS_DRAFT");
  if (!Array.isArray(doc.leadRulingPending) || doc.leadRulingPending.length > 0)
    out.push("LEAD_RULING_PENDING");
  let iv2: unknown;
  try {
    iv2 = JSON.parse(readFileSync(join(root, I_V2_PREREG), "utf8"));
  } catch {
    iv2 = undefined;
  }
  if (!isObj(iv2)) out.push("I_V2_NOT_ON_MAIN");
  else {
    if (iv2.status !== "frozen") out.push("I_V2_NOT_FROZEN");
    const ts = isObj(doc.taskSet) ? doc.taskSet : {};
    const ref = isObj(ts.inherits) ? ts.inherits : {};
    const theirs = isObj(iv2.taskSet) ? iv2.taskSet.taskIdsSha256 : undefined;
    if (typeof theirs !== "string" || theirs !== ref.taskIdsSha256)
      out.push("I_V2_TASKSET_MISMATCH");
    const ours = isObj(doc.harness) ? doc.harness.id : undefined;
    const theirHarness = isObj(iv2.harness) ? iv2.harness.id : undefined;
    if (typeof theirHarness !== "string" || theirHarness !== ours)
      out.push("HARNESS_DIFFERS_FROM_I_V2");
  }
  if (doc.analysis === null || doc.analysis === undefined) out.push("ANALYSIS_MISSING");
  if (!existsSync(join(root, PERCEIVE_SERVER_SCRIPT))) out.push("PERCEIVE_SERVER_NOT_BUILT");
  if (!filtering.has(STATE_SERVER_NAME)) out.push("STATE_EXPOSURE_FILTER_MISSING");
  if (typeof doc.stepBudget !== "number" || typeof doc.wallClockBudgetS !== "number")
    out.push("BUDGET_NOT_PINNED");
  return out;
}

/** Read the committed draft. Throws a code if it does not parse. */
export function loadPbPreregDraft(root: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(join(root, PB_PREREG_DRAFT), "utf8"));
  if (!isObj(parsed)) throw new Error("PB_DRAFT_NOT_OBJECT");
  return parsed;
}
