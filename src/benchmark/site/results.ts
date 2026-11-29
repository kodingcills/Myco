/**
 * The benchmark site's result rule (#667, track G). A result line on the site is a
 * `SiteResultRow`, and `rowRefusals` decides whether one may appear. The site generator
 * (`./build.ts`) refuses the whole build when any row is refused, so a refused row is never
 * left out quietly and never shown.
 *
 * What a row must state (REAL-NUMBERS rule 6, #667): task set, n, model, baseline, grader, and
 * live or mock. What a row may never be (rule 3): a MOCK, simulated, smoke, plumbing,
 * experiment, dry-run or test-fixture number. Those prove plumbing only; they are labelled and
 * never reported as results. The refusal reads the row's declared mode, its model id against
 * the shared evidence allowlist (`EVIDENCE_PLANNERS`), and every text field for a non-result
 * label, so a mock row cannot pass by declaring `mode: "live"` alone.
 *
 * Which task sets may carry results is an ALLOWLIST (`ADMITTED_TASK_SETS`), EMPTY today, so
 * every row is refused until a reviewed Tier 2 change admits a set. The site-specific ruling on
 * #667 (2026-11-27 ~09:5xZ): results come from the public OSWorld / WindowsAgentArena subsets
 * graded by their own evaluators (#675, not imported yet); a Myco-authored set appears only
 * where the value audit (#671) keeps it, and that audit
 * (`docs/benchmark/task-set-audit-2026-11-27.md`) is binding before results: fc-v1's 35 "fix"
 * tasks are fixed before any confirmatory number. To admit a set, add it here with the reason,
 * in a reviewed Tier 2 PR.
 */
import { EVIDENCE_PLANNERS } from "../check.ts";

/** The scorecard rows the site can show (`src/m2/evidence.ts`). */
export const SITE_ROWS = ["R1", "R2", "R3", "R7"] as const;
export type SiteRow = (typeof SITE_ROWS)[number];

/** A task set admitted for public results, and why. */
export interface AdmittedTaskSet {
  /** `public` (an outside benchmark with its own evaluator) or `myco-authored`. */
  readonly source: "public" | "myco-authored";
  /** The reviewed decision that admitted it (an issue, an audit section). */
  readonly reason: string;
}

/** EMPTY: no task set is admitted for public results yet (see the module comment). */
export const ADMITTED_TASK_SETS: Readonly<Record<string, AdmittedTaskSet>> = Object.freeze({});

/** One result line, exactly as the site renders it. */
export interface SiteResultRow {
  readonly row: SiteRow;
  /** What is counted, in words. */
  readonly metric: string;
  /** The number, with its numerator and denominator where it has them. */
  readonly value: string;
  /** Its interval or test statistic, or null when the row has none. */
  readonly interval: string | null;
  readonly taskSet: string;
  /** How many trials (or pairs) the number is computed over. */
  readonly n: number;
  /** The planner model id every trial ran. */
  readonly model: string;
  /** The comparison arm, or the explicit statement that the number is single-arm. */
  readonly baseline: string;
  /** The grader that graded every trial (version and code digest). */
  readonly grader: string;
  /** `live` only when every trial ran a real model; anything else is `mock`. */
  readonly mode: "live" | "mock";
  /** Whether the row's pre-registered bar (`src/m2/evidence.ts`) is met. */
  readonly bar: "met" | "not met";
  /** The pack the number is recomputed from (repo path). */
  readonly pack: string;
  /** SHA-256 over the pack's committed files (`packDigest`). */
  readonly packSha256: string;
}

/**
 * Words that mark a number as not a result. Matched case-insensitively on word boundaries
 * (`-` and `_` count as boundaries, so `m2-smoke-r1` and `SIMULATED_RUN` are caught).
 */
export const NON_RESULT_LABELS: readonly string[] = [
  "mock",
  "mocked",
  "simulated",
  "simulation",
  "smoke",
  "plumbing",
  "experiment",
  "experimental",
  "dry-run",
  "dryrun",
  "dry run",
  "fixture",
  "synthetic",
  "placeholder",
];

const LABEL_RE = new RegExp(
  `(?:^|[^a-z0-9])(${NON_RESULT_LABELS.map((l) => l.replace(/[-\s]/g, "[-_\\s]?")).join("|")})(?![a-z0-9])`,
  "i",
);

/** The first non-result label in `text`, or null. */
export function nonResultLabel(text: string): string | null {
  const m = LABEL_RE.exec(text);
  return m === null ? null : (m[1] as string).toLowerCase();
}

const TEXT_FIELDS = [
  "metric",
  "value",
  "taskSet",
  "model",
  "baseline",
  "grader",
  "pack",
] as const satisfies readonly (keyof SiteResultRow)[];
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Why `candidate` may not appear on the site; empty when it may. Every reason is listed, not
 * just the first. `admitted` is the task-set allowlist (default: the committed one).
 */
export function rowRefusals(
  candidate: unknown,
  admitted: Readonly<Record<string, AdmittedTaskSet>> = ADMITTED_TASK_SETS,
): string[] {
  if (candidate === null || typeof candidate !== "object") return ["not a result row"];
  const r = candidate as Partial<Record<keyof SiteResultRow, unknown>>;
  const where = `${typeof r.pack === "string" ? r.pack : "<no pack>"} ${typeof r.row === "string" ? r.row : "<no row>"}`;
  const out: string[] = [];
  const say = (why: string) => out.push(`${where}: ${why}`);

  if (typeof r.row !== "string" || !(SITE_ROWS as readonly string[]).includes(r.row))
    say("not a scorecard row (R1, R2, R3 or R7)");
  // The six statements every result line carries (rule 6), and the number itself.
  for (const f of TEXT_FIELDS)
    if (typeof r[f] !== "string" || (r[f] as string).trim() === "")
      say(`states no ${f === "taskSet" ? "task set" : f}`);
  if (typeof r.n !== "number" || !Number.isInteger(r.n) || r.n < 1)
    say("states no n (a positive whole number of trials)");
  if (r.interval !== null && (typeof r.interval !== "string" || r.interval.trim() === ""))
    say("interval is neither null nor text");
  if (r.bar !== "met" && r.bar !== "not met") say("states no bar outcome");
  if (typeof r.packSha256 !== "string" || !HEX64.test(r.packSha256))
    say("is not backed by a pack digest");

  // Live only (rule 3): a mock, simulated, smoke or plumbing number is never a result.
  if (r.mode !== "live")
    say(
      `is ${typeof r.mode === "string" ? JSON.stringify(r.mode) : "not labelled"}, not live: mock and simulated runs prove plumbing only and are never results`,
    );
  if (typeof r.model === "string" && !EVIDENCE_PLANNERS.has(r.model))
    say(
      `model ${JSON.stringify(r.model)} is not a Claude model id (EVIDENCE_PLANNERS): only live runs are results`,
    );
  for (const f of TEXT_FIELDS) {
    const label = typeof r[f] === "string" ? nonResultLabel(r[f] as string) : null;
    if (label !== null)
      say(`${f} carries the non-result label "${label}": such numbers are never results`);
  }
  if (
    typeof r.taskSet === "string" &&
    r.taskSet.trim() !== "" &&
    !Object.hasOwn(admitted, r.taskSet)
  )
    say(
      `task set ${JSON.stringify(r.taskSet)} is not admitted for public results (ADMITTED_TASK_SETS, src/benchmark/site/results.ts)`,
    );
  return out;
}
