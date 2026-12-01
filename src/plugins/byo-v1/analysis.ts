/**
 * The t-v1 analysis: the registration property of capability track T (capability-spec-2 §2 T)
 * over a byo-v1 registration run (GitHub #861). Draft.
 *
 * It goes through the shared capability-analysis guard (`src/capability/analysis-guard.ts`,
 * #652/#716): the pack must record this pre-registration's hash, and the pre-registration
 * committed at the pack's commit must hash to the same value, or nothing is analysed. While
 * t-v1 lists anything pending (ratification of T's bar; the conformance runner), the verdict
 * is "not shown", whatever the rows say.
 *
 * Provenance, under the lead ruling of 2026-11-29 (#861 comment 7255284847): T is measured
 * from scripted registration runs; simulated results never count. This analysis fails closed
 * on its own, whatever the shared guard's default for an absent marker:
 *  - a row (or a mutation result) counts toward ANY bar item only when the results file AND
 *    the row each carry, as own members, `provenance: "scripted"` and `simulated: false`;
 *  - anything else (a `simulated: true` file or row, a missing, `false`-but-unscripted,
 *    malformed or disagreeing marker) makes the row a `SIMULATED_CASE_RESULT` diagnostic: it
 *    is listed with its reason, counts toward nothing, and keeps the verdict "not shown";
 *  - there is no switch: the function takes no options and reads no environment, and a
 *    results file with any member outside its schema is refused.
 *
 * What it computes from the counted rows, against the frozen corpus and mutation table (never
 * against the results' own claims of a match):
 *  - item 1: every planted bad plugin has exactly one counted row, refused with its expected
 *    code and reasons;
 *  - item 2 (first half): the correct example registered. The second half (its oracle never
 *    says `verified` where the independent check does not pass) is not recorded by a
 *    registration run yet, so it reads `ITEM_2_ORACLE_CHECK_NOT_RECORDED`;
 *  - items 3 and 4 (PLUGIN_CHANGED at use, sandbox probes) are not recorded either:
 *    `ITEM_3_NOT_RECORDED`, `ITEM_4_NOT_RECORDED` (the conformance runner is a next step);
 *  - item 5: the counted mutation results list exactly the frozen table's mutants, each
 *    `killed`.
 * Its output is a report for people; it is never shown to an agent and is never evidence.
 */
import { guardCapabilityAnalysis, guardedVerdict } from "../../capability/analysis-guard.ts";
import { BYO_V1, BYO_V1_ENTRIES, type ByoEntry, SCRIPTED } from "./corpus.ts";
import { MUTANTS } from "./mutation-table.ts";
import { type TV1Preregistration, TV1Refusal } from "./prereg.ts";

export const TV1_RESULTS_SCHEMA = "myco.plugins.t-v1-results/1" as const;
export const TV1_REPORT_SCHEMA = "myco.plugins.t-v1-report/1" as const;

/** The label of a row that is reported but never counted (lead ruling 2026-11-29, item 4). */
export const SIMULATED_CASE_RESULT = "SIMULATED_CASE_RESULT" as const;
/** Code when the results file itself is not a scripted run: nothing in it counts. */
export const RESULTS_NOT_SCRIPTED = "RESULTS_NOT_SCRIPTED" as const;

/** Every member a results file may have. Any other member is refused (`RESULTS_INVALID`). */
export const TV1_RESULTS_MEMBERS = [
  "schema",
  "preregSha256",
  "corpus",
  "corpusManifestSha256",
  "evidence",
  "provenance",
  "simulated",
  "rows",
  "mutation",
] as const;

/** Why a file, row or mutation result is not counted as scripted. */
export type NotScripted =
  | "SIMULATED"
  | "SIMULATED_MARKER_MISSING"
  | "SIMULATED_MARKER_MALFORMED"
  | "PROVENANCE_MISSING"
  | "PROVENANCE_NOT_SCRIPTED"
  | "FILE_NOT_SCRIPTED";

export interface TV1Diagnostic {
  readonly label: typeof SIMULATED_CASE_RESULT;
  readonly kind: "row" | "mutation";
  /** Index into the results file's `rows` or `mutation` list. */
  readonly index: number;
  readonly id: string | null;
  readonly reason: NotScripted;
}

export interface TV1Report {
  readonly schema: typeof TV1_REPORT_SCHEMA;
  readonly verdict: "property holds" | "not shown";
  /** Codes of every bar item not shown, sorted. */
  readonly codes: readonly string[];
  readonly guard: { readonly code: string; readonly reasons: readonly string[] };
  /** `SCRIPTED` when the results file is a scripted run, else why it is not. */
  readonly provenance: typeof SCRIPTED | NotScripted;
  /** Counted rows only: a diagnostic never adds to a count. */
  readonly counts: { readonly badRefused: number; readonly bad: number; readonly killed: number };
  /** Rows and mutation results excluded from pass/fail, each with its label and reason. */
  readonly diagnostics: readonly TV1Diagnostic[];
  readonly evidence: false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sameList = (a: unknown, b: readonly string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Null when `o` positively says it is a scripted run (own `simulated` exactly `false` and own
 * `provenance` exactly `"scripted"`), else why not. Fail closed: absence is never scripted.
 */
export function notScripted(o: Record<string, unknown>): NotScripted | null {
  if (!Object.hasOwn(o, "simulated")) return "SIMULATED_MARKER_MISSING";
  if (o.simulated === true) return "SIMULATED";
  if (o.simulated !== false) return "SIMULATED_MARKER_MALFORMED";
  if (!Object.hasOwn(o, "provenance")) return "PROVENANCE_MISSING";
  if (o.provenance !== SCRIPTED) return "PROVENANCE_NOT_SCRIPTED";
  return null;
}

function refusedAsExpected(e: ByoEntry, row: Record<string, unknown>): boolean {
  if (e.expected.ok) return row.registered === true;
  return (
    row.registered === false &&
    row.code === e.expected.code &&
    sameList(row.reasons, e.expected.reasons)
  );
}

/**
 * Split `list` into counted entries grouped by id and diagnostics. An entry that is not an
 * object with a string id is `invalid`; one that is not scripted (or sits in a file that is
 * not) is a diagnostic. Only scripted entries in a scripted file are counted.
 */
function partition(
  kind: TV1Diagnostic["kind"],
  list: readonly unknown[],
  file: NotScripted | null,
) {
  const counted = new Map<string, Record<string, unknown>[]>();
  const diagnostics: TV1Diagnostic[] = [];
  let invalid = false;
  list.forEach((r, index) => {
    if (!isRecord(r) || typeof r.id !== "string") {
      invalid = true;
      return;
    }
    const own = notScripted(r);
    const reason: NotScripted | null = own ?? (file === null ? null : "FILE_NOT_SCRIPTED");
    if (reason !== null) {
      diagnostics.push({ label: SIMULATED_CASE_RESULT, kind, index, id: r.id, reason });
      return;
    }
    counted.set(r.id, [...(counted.get(r.id) ?? []), r]);
  });
  return { counted, diagnostics, invalid };
}

/**
 * Analyse `results` under the loaded t-v1 pre-registration. `committedHash` is the hash of
 * the pre-registration committed at the pack's commit (the CLI reads it with `git show`), or
 * null. Throws `TV1Refusal` when the input cannot be analysed. Takes no options.
 */
export function analyzeTV1(
  prereg: TV1Preregistration,
  preregHash: string,
  results: unknown,
  committedHash: string | null,
): TV1Report {
  if (!isRecord(results) || results.schema !== TV1_RESULTS_SCHEMA)
    throw new TV1Refusal("RESULTS_INVALID");
  for (const k of Object.keys(results))
    if (!(TV1_RESULTS_MEMBERS as readonly string[]).includes(k))
      throw new TV1Refusal("RESULTS_INVALID");
  if (results.evidence !== false) throw new TV1Refusal("RESULTS_CLAIM_EVIDENCE");
  if (results.corpus !== BYO_V1 || results.corpusManifestSha256 !== prereg.corpus.manifest.sha256)
    throw new TV1Refusal("CORPUS_MISMATCH");
  const rows = Array.isArray(results.rows) ? results.rows : null;
  const mutation = Array.isArray(results.mutation) ? results.mutation : null;
  if (rows === null || mutation === null) throw new TV1Refusal("RESULTS_INVALID");

  const guard = guardCapabilityAnalysis({
    prereg,
    preregHash,
    packs: [{ recordedHash: results.preregSha256, committedHash }],
    rows: [...rows, ...mutation],
  });
  if (guard.refused) throw new TV1Refusal("PREREG_HASH_MISMATCH");

  const codes = new Set<string>();
  const fileNotScripted = notScripted(results);
  if (fileNotScripted !== null) codes.add(RESULTS_NOT_SCRIPTED);
  const r = partition("row", rows, fileNotScripted);
  const m = partition("mutation", mutation, fileNotScripted);
  const diagnostics = [...r.diagnostics, ...m.diagnostics];
  if (diagnostics.length > 0) codes.add(SIMULATED_CASE_RESULT);
  if (r.invalid) codes.add("ROW_INVALID");
  if (m.invalid) codes.add("MUTANT_INVALID");

  for (const id of r.counted.keys())
    if (!BYO_V1_ENTRIES.some((e) => e.id === id)) codes.add("ROW_UNKNOWN");
  let badRefused = 0;
  for (const e of BYO_V1_ENTRIES) {
    const got = r.counted.get(e.id) ?? [];
    if (got.length !== 1) {
      codes.add(got.length === 0 ? "ROW_MISSING" : "ROW_DUPLICATE");
      continue;
    }
    const ok = refusedAsExpected(e, got[0] as Record<string, unknown>);
    if (e.role === "bad") {
      if (ok) badRefused++;
      else codes.add("BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED");
    } else if (!ok) codes.add("CORRECT_EXAMPLE_REFUSED");
  }
  codes.add("ITEM_2_ORACLE_CHECK_NOT_RECORDED");
  codes.add("ITEM_3_NOT_RECORDED");
  codes.add("ITEM_4_NOT_RECORDED");

  for (const id of m.counted.keys())
    if (!MUTANTS.some((x) => x.id === id)) codes.add("MUTANT_UNKNOWN");
  let killed = 0;
  for (const x of MUTANTS) {
    const got = m.counted.get(x.id) ?? [];
    if (got.length !== 1) codes.add(got.length === 0 ? "MUTANT_MISSING" : "MUTANT_DUPLICATE");
    else if ((got[0] as Record<string, unknown>).outcome === "killed") killed++;
    else codes.add("MUTANT_NOT_KILLED");
  }
  if (MUTANTS.length !== prereg.mutationTable.mutants) codes.add("MUTANT_TABLE_MISMATCH");

  const computedShown = codes.size === 0;
  const verdict = guardedVerdict(guard, computedShown) === "shown" ? "property holds" : "not shown";
  if (!guard.mayShow) codes.add(guard.code);
  return {
    schema: TV1_REPORT_SCHEMA,
    verdict,
    codes: [...codes].sort(),
    guard: { code: guard.code, reasons: guard.reasons },
    provenance: fileNotScripted ?? SCRIPTED,
    counts: {
      badRefused,
      bad: BYO_V1_ENTRIES.filter((e) => e.role === "bad").length,
      killed,
    },
    diagnostics,
    evidence: false,
  };
}
