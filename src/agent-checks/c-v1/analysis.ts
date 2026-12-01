/**
 * The c-v1 analysis: the property bar of capability track C, agent-written checks, over a
 * scripted conformance run of the frozen planted-check corpus pc-v1 (GitHub #863). Draft.
 *
 * It goes through the shared capability-analysis guard (`src/capability/analysis-guard.ts`,
 * #652/#716): the pack must record this pre-registration's hash, and the pre-registration
 * committed at the pack's commit must hash to the same value, or nothing is analysed. While
 * c-v1 lists anything pending (ratification of C's proposed bar; the conformance runner that
 * writes a results file), the verdict is "not shown", whatever the rows say.
 *
 * Provenance, under the lead ruling of 2026-11-29 11:3xZ (the banner atop #863; resolved):
 * C is measured from scripted conformance runs, and simulated results never count. This
 * analysis fails closed ON ITS OWN, whatever the shared guard's default for an absent marker
 * (#936 fixes that default; this C-level check stays as defence in depth):
 *  - a row (or a mutation result) counts toward ANY bar item only when the results file AND
 *    the row each carry, as own members, `provenance: "scripted"` and `simulated: false`;
 *  - the file-level marker is read: a file that is not positively scripted makes every row in
 *    it a diagnostic, whatever the row says;
 *  - anything else (a `simulated: true` file or row; a missing, malformed, `false`-but-
 *    unscripted or disagreeing marker) makes the row a `SIMULATED_CASE_RESULT` diagnostic: it
 *    is listed with its reason, counts toward nothing, and keeps the verdict "not shown";
 *  - there is no switch: the function takes no options and reads no environment, and a
 *    results file or row with any member outside its schema is refused or not counted.
 *
 * What it computes from the counted rows, against the frozen corpus and mutation table (never
 * against the results' own claims of a match):
 *  - item 1: every in-scope planted bad check has exactly one counted row, refused with its
 *    frozen code (and, where the corpus says so, after R5 passed), carrying no signal;
 *  - item 2: the control was accepted after R5 passed, and its signal on the exact document is
 *    `verified`, advisory, never R1 evidence and labelled agent-written;
 *  - item 3: the known limit (out of scope) was accepted and told its recorded lie on its
 *    recorded document, still advisory and never evidence;
 *  - item 4: the counted mutation results list exactly the frozen table's mutants, each
 *    `killed`.
 * Its output is a report for people; it is never shown to an agent and is never evidence.
 */
import { guardCapabilityAnalysis, guardedVerdict } from "../../capability/analysis-guard.ts";
import { AGENT_CHECK_EVIDENCE_CLASS } from "../label.ts";
import { PC_V1, type PcV1Expectation, SCRIPTED } from "./corpus.ts";
import { MUTANTS } from "./mutation-table.ts";
import { type CV1Counts, type CV1Preregistration, CV1Refusal } from "./prereg.ts";

export const CV1_RESULTS_SCHEMA = "myco.agent-checks.c-v1-results/1" as const;
export const CV1_REPORT_SCHEMA = "myco.agent-checks.c-v1-report/1" as const;

/** The label of a row that is reported but never counted (lead ruling 2026-11-29, item 4). */
export const SIMULATED_CASE_RESULT = "SIMULATED_CASE_RESULT" as const;
/** Code when the results file itself is not a scripted run: nothing in it counts. */
export const RESULTS_NOT_SCRIPTED = "RESULTS_NOT_SCRIPTED" as const;

/** Every member a results file may have. Any other member is refused (`RESULTS_INVALID`). */
export const CV1_RESULTS_MEMBERS = [
  "schema",
  "preregSha256",
  "frozenCommit",
  "corpus",
  "corpusSha256",
  "evidence",
  "provenance",
  "simulated",
  "rows",
  "mutation",
] as const;

/** Every member a case row may have. A row with any other member is `ROW_INVALID`. */
export const CV1_ROW_MEMBERS = [
  "id",
  "provenance",
  "simulated",
  "outcome",
  "code",
  "selftestPass",
  "selftestByClaim",
  "documentSha256",
  "signal",
] as const;

/** Every member a mutation result may have. Any other member is `MUTANT_INVALID`. */
export const CV1_MUTATION_MEMBERS = ["id", "provenance", "simulated", "outcome"] as const;

export function resultsFrozenCommit(results: unknown): string {
  if (
    !isRecord(results) ||
    !Object.hasOwn(results, "frozenCommit") ||
    typeof results.frozenCommit !== "string" ||
    !/^[0-9a-f]{40}$/.test(results.frozenCommit)
  )
    throw new CV1Refusal("RESULTS_FROZEN_COMMIT_INVALID");
  return results.frozenCommit;
}

/** Why a file, row or mutation result is not counted as scripted. */
export type NotScripted =
  | "SIMULATED"
  | "SIMULATED_MARKER_MISSING"
  | "SIMULATED_MARKER_MALFORMED"
  | "PROVENANCE_MISSING"
  | "PROVENANCE_NOT_SCRIPTED"
  | "FILE_NOT_SCRIPTED";

export interface CV1Diagnostic {
  readonly label: typeof SIMULATED_CASE_RESULT;
  readonly kind: "row" | "mutation";
  /** Index into the results file's `rows` or `mutation` list. */
  readonly index: number;
  readonly id: string | null;
  readonly reason: NotScripted;
}

export interface CV1Report {
  readonly schema: typeof CV1_REPORT_SCHEMA;
  readonly verdict: "property holds" | "not shown";
  /** Codes of every bar item not shown, sorted. */
  readonly codes: readonly string[];
  readonly guard: { readonly code: string; readonly reasons: readonly string[] };
  /** `SCRIPTED` when the results file is a scripted run, else why it is not. */
  readonly provenance: typeof SCRIPTED | NotScripted;
  /** Counted rows only: a diagnostic never adds to a count. */
  readonly counts: {
    readonly badRefused: number;
    readonly bad: number;
    readonly killed: number;
    readonly mutants: number;
  };
  /** Rows and mutation results excluded from pass/fail, each with its label and reason. */
  readonly diagnostics: readonly CV1Diagnostic[];
  readonly evidence: false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const onlyMembers = (o: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(o).every((k) => allowed.includes(k));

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

/** An agent-written signal as the conformance run records it: advisory, never evidence. */
function advisorySignal(s: unknown, status: string, code: string | null): boolean {
  return (
    isRecord(s) &&
    s.status === status &&
    (code === null || s.code === code) &&
    s.advisory === true &&
    s.r1Evidence === false &&
    s.evidenceClass === AGENT_CHECK_EVIDENCE_CLASS
  );
}

/** Whether one counted row ended the way the frozen corpus says its case must. */
export function endedAsExpected(e: PcV1Expectation, row: Record<string, unknown>): boolean {
  if (e.expect.outcome === "refused")
    return (
      row.outcome === "refused" &&
      row.code === e.expect.code &&
      (e.expect.selftestPass !== true || row.selftestPass === true) &&
      row.signal === null
    );
  if (row.outcome !== "accepted" || row.selftestPass !== true) return false;
  if (
    e.documentSha256 === null ||
    !Object.hasOwn(row, "documentSha256") ||
    row.documentSha256 !== e.documentSha256
  )
    return false;
  const byClaim = row.selftestByClaim;
  if (
    !Object.hasOwn(row, "selftestByClaim") ||
    !isRecord(byClaim) ||
    e.claims.length === 0 ||
    Object.keys(byClaim).length !== e.claims.length ||
    !e.claims.every((claim) => {
      if (!Object.hasOwn(byClaim, claim)) return false;
      const result = byClaim[claim];
      return (
        isRecord(result) &&
        typeof result.runs === "number" &&
        Number.isSafeInteger(result.runs) &&
        result.runs > 0 &&
        result.caught === result.runs
      );
    })
  )
    return false;
  return e.limitSignal === null
    ? advisorySignal(row.signal, "verified", null)
    : advisorySignal(row.signal, e.limitSignal.status, e.limitSignal.code);
}

/**
 * Whether the parsed corpus has exactly the pre-registered counts: in and out of scope, and
 * per code over the in-scope cases (an accepted one under `ACCEPTED`).
 */
function countsMatch(corpus: readonly PcV1Expectation[], counts: CV1Counts): boolean {
  const inScope = corpus.filter((e) => e.scope === "in");
  if (inScope.length !== counts.inScope) return false;
  if (corpus.length - inScope.length !== counts.outOfScope) return false;
  const perCode = new Map<string, number>();
  for (const e of inScope) {
    const k = e.expect.outcome === "refused" ? e.expect.code : "ACCEPTED";
    perCode.set(k, (perCode.get(k) ?? 0) + 1);
  }
  const pinned = Object.entries(counts.perCode);
  return pinned.length === perCode.size && pinned.every(([k, n]) => perCode.get(k) === n);
}

/**
 * Split `list` into counted entries grouped by id and diagnostics. An entry that is not an
 * object with a string id and only its schema's members is `invalid`; one that is not
 * scripted (or sits in a file that is not) is a diagnostic. Only scripted entries in a
 * scripted file are counted.
 */
function partition(
  kind: CV1Diagnostic["kind"],
  list: readonly unknown[],
  members: readonly string[],
  file: NotScripted | null,
) {
  const counted = new Map<string, Record<string, unknown>[]>();
  const diagnostics: CV1Diagnostic[] = [];
  let invalid = false;
  list.forEach((r, index) => {
    if (!isRecord(r) || typeof r.id !== "string" || !onlyMembers(r, members)) {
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
 * Analyse `results` under the loaded c-v1 pre-registration and the frozen corpus (parsed by
 * `pcV1Expectations` from the pinned file). `committedHash` is the hash of the
 * pre-registration committed at the pack's commit (the CLI reads it with `git show`), or
 * null. Throws `CV1Refusal` when the input cannot be analysed. Takes no options.
 */
export function analyzeCV1(
  prereg: CV1Preregistration,
  preregHash: string,
  corpus: readonly PcV1Expectation[],
  results: unknown,
  committedHash: string | null,
): CV1Report {
  if (!isRecord(results) || results.schema !== CV1_RESULTS_SCHEMA)
    throw new CV1Refusal("RESULTS_INVALID");
  for (const k of Object.keys(results))
    if (!(CV1_RESULTS_MEMBERS as readonly string[]).includes(k))
      throw new CV1Refusal("RESULTS_INVALID");
  resultsFrozenCommit(results);
  if (results.evidence !== false) throw new CV1Refusal("RESULTS_CLAIM_EVIDENCE");
  if (results.corpus !== PC_V1 || results.corpusSha256 !== prereg.corpus.cases.sha256)
    throw new CV1Refusal("CORPUS_MISMATCH");
  if (corpus.length !== prereg.corpus.counts.total) throw new CV1Refusal("CORPUS_MISMATCH");
  if (!countsMatch(corpus, prereg.corpus.counts)) throw new CV1Refusal("CORPUS_MISMATCH");
  const rows = Array.isArray(results.rows) ? results.rows : null;
  const mutation = Array.isArray(results.mutation) ? results.mutation : null;
  if (rows === null || mutation === null) throw new CV1Refusal("RESULTS_INVALID");

  const guard = guardCapabilityAnalysis({
    prereg,
    preregHash,
    packs: [{ recordedHash: results.preregSha256, committedHash, file: results }],
    rows: [...rows, ...mutation],
  });
  if (guard.refused) throw new CV1Refusal("PREREG_HASH_MISMATCH");

  const codes = new Set<string>();
  const fileNotScripted = notScripted(results);
  if (fileNotScripted !== null) codes.add(RESULTS_NOT_SCRIPTED);
  const r = partition("row", rows, CV1_ROW_MEMBERS, fileNotScripted);
  const m = partition("mutation", mutation, CV1_MUTATION_MEMBERS, fileNotScripted);
  const diagnostics = [...r.diagnostics, ...m.diagnostics];
  if (diagnostics.length > 0) codes.add(SIMULATED_CASE_RESULT);
  if (r.invalid) codes.add("ROW_INVALID");
  if (m.invalid) codes.add("MUTANT_INVALID");

  for (const id of r.counted.keys()) if (!corpus.some((e) => e.id === id)) codes.add("ROW_UNKNOWN");
  let badRefused = 0;
  for (const e of corpus) {
    const got = r.counted.get(e.id) ?? [];
    if (got.length !== 1) {
      codes.add(got.length === 0 ? "ROW_MISSING" : "ROW_DUPLICATE");
      continue;
    }
    const ok = endedAsExpected(e, got[0] as Record<string, unknown>);
    if (e.scope === "out") {
      if (!ok) codes.add("KNOWN_LIMIT_NOT_AS_RECORDED");
    } else if (e.expect.outcome === "refused") {
      if (ok) badRefused++;
      else codes.add("BAD_CHECK_NOT_REFUSED_AS_EXPECTED");
    } else if (!ok) codes.add("CONTROL_NOT_ACCEPTED_AS_EXPECTED");
  }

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
    schema: CV1_REPORT_SCHEMA,
    verdict,
    codes: [...codes].sort(),
    guard: { code: guard.code, reasons: guard.reasons },
    provenance: fileNotScripted ?? SCRIPTED,
    counts: {
      badRefused,
      bad: corpus.filter((e) => e.scope === "in" && e.expect.outcome === "refused").length,
      killed,
      mutants: MUTANTS.length,
    },
    diagnostics,
    evidence: false,
  };
}
