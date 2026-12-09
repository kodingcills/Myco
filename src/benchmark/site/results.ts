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

/** Where the committed evidence packs live (the M2 pack CLI's default root). */
export const PACKS_ROOT = "docs/research/experiments";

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
  /**
   * The pack's digest: the SHA-256 of its committed digest manifest's raw bytes, which pin
   * every file of the pack by SHA-256 (`digestManifestErrors`, `./packs.ts`).
   */
  readonly packSha256: string;
}

/**
 * Words that mark a number as not a result, matched case-insensitively ANYWHERE in an
 * identifier (a pack name, a path, a trial key, a model id, a row field), so a label glued to
 * other letters or digits is caught too: `m2-mock2`, `m2-smoketest`, `SIMULATED_RUN`,
 * `fx-synthetic`. `dry-run` also matches `dryrun`, `dry_run` and `dry run`.
 */
export const NON_RESULT_LABELS: readonly string[] = [
  "mock",
  "simulat",
  "smoke",
  "plumbing",
  "experiment",
  "dry-run",
  "fixture",
  "synth",
  "placeholder",
  "test",
  "fake",
  "stub",
  "demo",
];
/**
 * Short labels, matched only as a whole run of letters (digits and punctuation around them are
 * fine: `m2-r1-sim`, `sim2`, `dry-fc-v1-001`), since they are common inside ordinary words.
 */
export const NON_RESULT_TOKENS: readonly string[] = ["sim", "sims", "dry"];

const LABEL_RE = new RegExp(
  [
    ...NON_RESULT_LABELS.map((l) => l.replace(/-/g, "[-_\\s]?")),
    `(?<![a-z])(?:${NON_RESULT_TOKENS.join("|")})(?![a-z])`,
  ].join("|"),
  "i",
);
const isLetter = (c: string | undefined) => c !== undefined && /[a-z]/i.test(c);
const isLower = (c: string | undefined) => c !== undefined && /[a-z]/.test(c);
const isUpper = (c: string | undefined) => c !== undefined && /[A-Z]/.test(c);

/**
 * Ordinary words that hold the letters `test` and are no label (round 3, N5). The label `test`
 * still counts anywhere in an identifier, glued to anything, EXCEPT where the whole word it sits
 * in is one of these: `attestation.json`, `latest` and `LATEST` are read as words, while
 * `m2-r1-test`, `unittest`, `selfTest`, `testrun`, `latesttest` and `latestTest` stay labels. A
 * word here is a run of letters, split where a lower-case letter meets an upper-case one
 * (`latestRun` holds `latest`). Any other word that holds `test` is refused: an unlisted word
 * fails closed, so this list opens no label gap.
 */
export const ORDINARY_TEST_WORDS: ReadonlySet<string> = new Set([
  "latest",
  "attest",
  "attests",
  "attested",
  "attesting",
  "attestation",
  "attestations",
  "contest",
  "contests",
  "contested",
  "protest",
  "protests",
  "protested",
  "greatest",
  "fastest",
  "shortest",
  "smartest",
  "strictest",
]);

/** The word around `text[start, end)`: letters, split where a lower-case letter meets an upper-case one. */
function wordAround(text: string, start: number, end: number): string {
  let s = start;
  while (isLetter(text[s - 1]) && !(isLower(text[s - 1]) && isUpper(text[s]))) s--;
  let e = end;
  while (isLetter(text[e]) && !(isLower(text[e - 1]) && isUpper(text[e]))) e++;
  return text.slice(s, e).toLowerCase();
}

/**
 * The first non-result label in the identifier `text`, or null. It returns the whole word the
 * label sits in, lower-cased (`m2-smoketest` gives `smoketest`), so a finding shows what matched.
 * `test` inside an ordinary word (`ORDINARY_TEST_WORDS`) is skipped, and the search goes on from
 * the next character, so a label that overlaps it is still found.
 */
export function nonResultLabel(text: string): string | null {
  const re = new RegExp(LABEL_RE.source, "gi");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const at = m.index;
    if (
      m[0].toLowerCase() === "test" &&
      ORDINARY_TEST_WORDS.has(wordAround(text, at, at + m[0].length))
    ) {
      re.lastIndex = at + 1;
      continue;
    }
    let start = at;
    let end = at + m[0].length;
    while (isLetter(text[start - 1])) start--;
    while (isLetter(text[end])) end++;
    return text.slice(start, end).toLowerCase();
  }
  return null;
}

/**
 * The first non-result label WRITTEN AS A LABEL in prose (a pack README, a grade reason, a
 * cause detail): a word in upper case, the form REAL-NUMBERS rule 3 requires ("labelled
 * MOCK/SIMULATED everywhere"), such as `MOCK`, `SIMULATED_RUN`, `DRY RUN`, `SMOKETEST`. Lower-case
 * prose is not read as a label: the grader's own reasons say "differ from the fixture", and a
 * live pack's README describes its fixtures and the experiments directory it sits in.
 */
export function nonResultMarking(text: string): string | null {
  for (const word of text.split(/[^A-Za-z0-9_-]+/)) {
    if (/[a-z]/.test(word) || (word.match(/[A-Z]/g)?.length ?? 0) < 2) continue;
    if (nonResultLabel(word) !== null) return word;
  }
  return null;
}

/** The part of a row field the label check reads: a pack path is read below `PACKS_ROOT`. */
const labelText = (field: string, text: string) =>
  field === "pack" && text.startsWith(`${PACKS_ROOT}/`) ? text.slice(PACKS_ROOT.length + 1) : text;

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
    const label = typeof r[f] === "string" ? nonResultLabel(labelText(f, r[f] as string)) : null;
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
