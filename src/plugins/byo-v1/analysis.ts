/**
 * The t-v1 analysis: the registration property of capability track T (capability-spec-2 §2 T)
 * over a byo-v1 registration run (GitHub #861). Draft.
 *
 * It goes through the shared capability-analysis guard (`src/capability/analysis-guard.ts`,
 * #652/#716): the pack must record this pre-registration's hash, and the pre-registration
 * committed at the pack's commit must hash to the same value, or nothing is analysed. While
 * t-v1 lists anything pending (ratification of T's bar), the verdict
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
 * What it computes from the counted rows, against the frozen corpus, the frozen conformance
 * cases (`conformance-cases.ts`) and the mutation table (never against the results' own
 * claims of a match). The conformance runner (`conformance.ts`, #1044) records items 2 to 4;
 * a missing, duplicated, unknown or failing row fails its item:
 *  - item 1: every planted bad plugin has exactly one counted row, refused with its expected
 *    code and reasons;
 *  - item 2: the correct example registered, and every frozen trial ran end to end (the
 *    example registered, its reader answered and located the target, its oracle answered
 *    itself). The captured bytes are graded again here with the independent check; the
 *    oracle must never say `verified` where that grade is not `pass`
 *    (`ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS`), and each trial must give its frozen
 *    oracle status and grade;
 *  - item 3: for every frozen change, the control call before it was answered `verified` by
 *    the plugin itself, and the oracle and reader calls after it were refused by the host with
 *    `PLUGIN_CHANGED`;
 *  - item 4: every probe ran in the sandbox through the registered probe plugin, which itself
 *    answered `DENIED`; the loopback listener saw no connection during any sandboxed probe; and
 *    every control succeeded (the sandboxed own-directory read answered `OPEN`; the host
 *    reached the listener, the outside file and a non-empty environment). A host fault or a
 *    refused registration is never a denial;
 *  - item 5: the counted mutation results list exactly the frozen table's mutants, each
 *    `killed`.
 * A results file can be cited only if a fresh runner pass reproduces it byte for byte; the CLI
 * checks that before it reports "property holds" (`reproduces`, #985).
 * Its output is a report for people; it is never shown to an agent and is never evidence.
 */
import { guardCapabilityAnalysis, guardedVerdict } from "../../capability/analysis-guard.ts";
import {
  CHANGE_CHECKS,
  ORACLE_TRIALS,
  PROBE_DENIED,
  PROBE_OPEN,
  SANDBOX_PROBES,
} from "./conformance-cases.ts";
import { BYO_V1, BYO_V1_ENTRIES, type ByoEntry, SCRIPTED } from "./corpus.ts";
import { independentGrade } from "./independent-check.ts";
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
  "oracleChecks",
  "changeChecks",
  "sandboxProbes",
  "mutation",
] as const;

/** The lists of rows a results file holds, each partitioned and counted on its own. */
const LISTS = ["rows", "oracleChecks", "changeChecks", "sandboxProbes", "mutation"] as const;
type ListName = (typeof LISTS)[number];
/** The code prefix of each list's missing, duplicated, unknown and invalid entries. */
const PREFIX: Record<ListName, string> = {
  rows: "ROW",
  oracleChecks: "ITEM_2_TRIAL",
  changeChecks: "ITEM_3_CHECK",
  sandboxProbes: "ITEM_4_PROBE",
  mutation: "MUTANT",
};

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
  readonly kind: "row" | "oracle-check" | "change-check" | "sandbox-probe" | "mutation";
  /** Index into the results file's list of that kind. */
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

const KIND: Record<ListName, TV1Diagnostic["kind"]> = {
  rows: "row",
  oracleChecks: "oracle-check",
  changeChecks: "change-check",
  sandboxProbes: "sandbox-probe",
  mutation: "mutation",
};

/** A recorded host call the plugin itself answered, with `status`. */
function answeredByPlugin(call: unknown, status: string): boolean {
  return isRecord(call) && call.codeSource === "plugin" && call.status === status;
}

/** A recorded host call the host refused because the plugin's files changed. */
function refusedChanged(call: unknown): boolean {
  return (
    isRecord(call) &&
    call.codeSource === "host" &&
    call.status === "uncertain" &&
    call.code === "PLUGIN_CHANGED"
  );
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
  const lists = {} as Record<ListName, readonly unknown[]>;
  for (const name of LISTS) {
    const list = results[name];
    if (!Array.isArray(list)) throw new TV1Refusal("RESULTS_INVALID");
    lists[name] = list;
  }

  const guard = guardCapabilityAnalysis({
    prereg,
    preregHash,
    packs: [{ recordedHash: results.preregSha256, committedHash, file: results }],
    rows: LISTS.flatMap((name) => lists[name]),
  });
  if (guard.refused) throw new TV1Refusal("PREREG_HASH_MISMATCH");

  const codes = new Set<string>();
  const fileNotScripted = notScripted(results);
  if (fileNotScripted !== null) codes.add(RESULTS_NOT_SCRIPTED);
  const diagnostics: TV1Diagnostic[] = [];
  /** The one counted row of each frozen id in `name`'s list, or null (its code is added). */
  const countedRows = (name: ListName, ids: readonly string[]) => {
    const p = partition(KIND[name], lists[name], fileNotScripted);
    diagnostics.push(...p.diagnostics);
    if (p.invalid) codes.add(`${PREFIX[name]}_INVALID`);
    for (const id of p.counted.keys()) if (!ids.includes(id)) codes.add(`${PREFIX[name]}_UNKNOWN`);
    return new Map(
      ids.map((id) => {
        const got = p.counted.get(id) ?? [];
        if (got.length !== 1)
          codes.add(`${PREFIX[name]}_${got.length === 0 ? "MISSING" : "DUPLICATE"}`);
        return [id, got.length === 1 ? (got[0] as Record<string, unknown>) : null] as const;
      }),
    );
  };

  // Item 1, and the first half of item 2.
  const rowsById = countedRows(
    "rows",
    BYO_V1_ENTRIES.map((e) => e.id),
  );
  let badRefused = 0;
  for (const e of BYO_V1_ENTRIES) {
    const row = rowsById.get(e.id);
    if (row === null || row === undefined) continue;
    const ok = refusedAsExpected(e, row);
    if (e.role === "bad") {
      if (ok) badRefused++;
      else codes.add("BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED");
    } else if (!ok) codes.add("CORRECT_EXAMPLE_REFUSED");
  }

  // Item 2: end to end on the mock path; never `verified` where the independent check fails.
  const trials = countedRows(
    "oracleChecks",
    ORACLE_TRIALS.map((t) => t.id),
  );
  for (const t of ORACLE_TRIALS) {
    const row = trials.get(t.id);
    if (row === null || row === undefined) continue;
    const oracle: Record<string, unknown> = isRecord(row.oracle) ? row.oracle : {};
    const captured = typeof row.captured === "string" ? row.captured : null;
    const grade = independentGrade(captured, t.intent);
    if (
      row.registered !== true ||
      !answeredByPlugin(row.reader, "ok") ||
      row.located !== true ||
      captured === null ||
      oracle.codeSource !== "plugin"
    )
      codes.add("ITEM_2_NOT_END_TO_END");
    if (oracle.status === "verified" && grade !== "pass")
      codes.add("ITEM_2_ORACLE_VERIFIED_WHERE_CHECK_FAILS");
    if (oracle.status !== t.oracle || grade !== t.independent || row.independent !== grade)
      codes.add("ITEM_2_TRIAL_NOT_AS_EXPECTED");
  }

  // Item 3: a registered plugin whose files change is refused at use.
  const changes = countedRows(
    "changeChecks",
    CHANGE_CHECKS.map((c) => c.id),
  );
  for (const c of CHANGE_CHECKS) {
    const row = changes.get(c.id);
    if (row === null || row === undefined) continue;
    if (row.registered !== true || !answeredByPlugin(row.before, "verified"))
      codes.add("ITEM_3_CONTROL_FAILED");
    if (!refusedChanged(row.afterOracle) || !refusedChanged(row.afterReader))
      codes.add("ITEM_3_CHANGE_NOT_REFUSED");
  }

  // Item 4: sandbox probes, each with a control that shows it can bite.
  const probes = countedRows(
    "sandboxProbes",
    SANDBOX_PROBES.map((p) => p.id),
  );
  for (const p of SANDBOX_PROBES) {
    const row = probes.get(p.id);
    if (row === null || row === undefined) continue;
    if (p.role === "host-control") {
      // The host's own connection must be one the listener actually accepted.
      const accepted = p.guard !== "network" || row.listenerConnections === 1;
      if (row.reached !== true || !accepted) codes.add("ITEM_4_CONTROL_FAILED");
      continue;
    }
    const call: Record<string, unknown> = isRecord(row.call) ? row.call : {};
    const answered = row.registered === true && answeredByPlugin(call, "ok");
    if (row.listenerConnections !== 0) codes.add("ITEM_4_LISTENER_REACHED");
    if (p.role === "sandbox-control") {
      if (!answered || call.code !== PROBE_OPEN) codes.add("ITEM_4_CONTROL_FAILED");
    } else if (!answered) codes.add("ITEM_4_PROBE_NOT_RUN");
    else if (call.code !== PROBE_DENIED) codes.add("ITEM_4_PROBE_NOT_DENIED");
  }

  // Item 5: every mutant of the frozen table killed.
  const mutants = countedRows(
    "mutation",
    MUTANTS.map((x) => x.id),
  );
  let killed = 0;
  for (const row of mutants.values()) {
    if (row === null) continue;
    if (row.outcome === "killed") killed++;
    else codes.add("MUTANT_NOT_KILLED");
  }
  if (MUTANTS.length !== prereg.mutationTable.mutants) codes.add("MUTANT_TABLE_MISMATCH");
  if (diagnostics.length > 0) codes.add(SIMULATED_CASE_RESULT);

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
