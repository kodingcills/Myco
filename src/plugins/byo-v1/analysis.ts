/**
 * The t-v1 analysis: the registration property of capability track T (capability-spec-2 §2 T)
 * over a byo-v1 registration run (GitHub #861). Draft.
 *
 * It goes through the shared capability-analysis guard (`src/capability/analysis-guard.ts`,
 * #652/#716): the pack must record this pre-registration's hash, and the pre-registration
 * committed at the pack's commit must hash to the same value, or nothing is analysed. While
 * t-v1 lists any pending lead ruling (it lists the property-vs-simulated ruling shared with
 * tracks S and C), and while any row is simulated (registration rows are scripted), the
 * verdict is "not shown", whatever the rows say.
 *
 * What it computes from a results file, against the frozen corpus and mutation table (never
 * against the results' own claims of a match):
 *  - item 1: every planted bad plugin has exactly one row, refused with its expected code and
 *    reasons;
 *  - item 2 (first half): the correct example registered. The second half (its oracle never
 *    says `verified` where the independent check does not pass) is not recorded by a
 *    registration run yet, so it reads `ITEM_2_ORACLE_CHECK_NOT_RECORDED`;
 *  - items 3 and 4 (PLUGIN_CHANGED at use, sandbox probes) are not recorded either:
 *    `ITEM_3_NOT_RECORDED`, `ITEM_4_NOT_RECORDED` (the conformance runner is a next step);
 *  - item 5: the mutation results list exactly the frozen table's mutants, each `killed`.
 * Its output is a report for people; it is never shown to an agent and is never evidence.
 */
import { guardCapabilityAnalysis, guardedVerdict } from "../../capability/analysis-guard.ts";
import { BYO_V1, BYO_V1_ENTRIES, type ByoEntry } from "./corpus.ts";
import { MUTANTS } from "./mutation-table.ts";
import { type TV1Preregistration, TV1Refusal } from "./prereg.ts";

export const TV1_RESULTS_SCHEMA = "myco.plugins.t-v1-results/1" as const;
export const TV1_REPORT_SCHEMA = "myco.plugins.t-v1-report/1" as const;

export interface TV1Report {
  readonly schema: typeof TV1_REPORT_SCHEMA;
  readonly verdict: "property holds" | "not shown";
  /** Codes of every bar item not shown, sorted. */
  readonly codes: readonly string[];
  readonly guard: { readonly code: string; readonly reasons: readonly string[] };
  readonly counts: { readonly badRefused: number; readonly bad: number; readonly killed: number };
  readonly evidence: false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sameList = (a: unknown, b: readonly string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

function refusedAsExpected(e: ByoEntry, row: Record<string, unknown>): boolean {
  if (e.expected.ok) return row.registered === true;
  return (
    row.registered === false &&
    row.code === e.expected.code &&
    sameList(row.reasons, e.expected.reasons)
  );
}

/**
 * Analyse `results` under the loaded t-v1 pre-registration. `committedHash` is the hash of
 * the pre-registration committed at the pack's commit (the CLI reads it with `git show`), or
 * null. Throws `TV1Refusal` when the input cannot be analysed.
 */
export function analyzeTV1(
  prereg: TV1Preregistration,
  preregHash: string,
  results: unknown,
  committedHash: string | null,
): TV1Report {
  if (!isRecord(results) || results.schema !== TV1_RESULTS_SCHEMA)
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
    rows,
  });
  if (guard.refused) throw new TV1Refusal("PREREG_HASH_MISMATCH");

  const codes = new Set<string>();
  const byId = new Map<string, Record<string, unknown>[]>();
  for (const r of rows) {
    if (!isRecord(r) || typeof r.id !== "string") {
      codes.add("ROW_INVALID");
      continue;
    }
    byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  }
  for (const id of byId.keys())
    if (!BYO_V1_ENTRIES.some((e) => e.id === id)) codes.add("ROW_UNKNOWN");
  let badRefused = 0;
  for (const e of BYO_V1_ENTRIES) {
    const got = byId.get(e.id) ?? [];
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

  const outcomes = new Map<string, unknown[]>();
  for (const m of mutation) {
    if (!isRecord(m) || typeof m.id !== "string") {
      codes.add("MUTANT_INVALID");
      continue;
    }
    outcomes.set(m.id, [...(outcomes.get(m.id) ?? []), m.outcome]);
  }
  for (const id of outcomes.keys())
    if (!MUTANTS.some((m) => m.id === id)) codes.add("MUTANT_UNKNOWN");
  let killed = 0;
  for (const m of MUTANTS) {
    const got = outcomes.get(m.id) ?? [];
    if (got.length !== 1) codes.add(got.length === 0 ? "MUTANT_MISSING" : "MUTANT_DUPLICATE");
    else if (got[0] === "killed") killed++;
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
    counts: {
      badRefused,
      bad: BYO_V1_ENTRIES.filter((e) => e.role === "bad").length,
      killed,
    },
    evidence: false,
  };
}
