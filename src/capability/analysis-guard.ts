/**
 * The shared capability-analysis guard (GitHub #652, lead ruling 2026-11-27 06:21Z).
 *
 * Every pre-registered capability analysis (`docs/product/capability-prereg/<track>-v<k>/`,
 * capability spec §3) calls `guardCapabilityAnalysis` before it makes any decision, and may
 * report "shown" only when the guard says `mayShow`. The guard enforces three rules that
 * round-1 verifiers found broken, track by track, in separate analyses:
 *
 * 1. **Pending rulings.** Never "shown" while the pre-registration's pending list
 *    (`leadRulingPending`, or an equivalent: `leadRulingsPending`, `pendingRulings`,
 *    `pending`, `proposedPendingLeadRuling`, `ratification.pending`) is non-empty. A pre-registration with none of those lists, or with one that
 *    is not an array, fails closed as pending. Code `LEAD_RULING_PENDING`, exit code 3.
 * 2. **Simulated rows (fail closed, #936; lead ruling 11:3xZ atop #860, #861 and #863).** A
 *    row counts only with a positive, checked provenance that marks it a measured scripted or
 *    real run. Every results file (`GuardPack.file`) must be an object whose own `simulated`
 *    is exactly `false` and whose own `provenance` is exactly `"scripted"` or `"real"`, and
 *    every pack must name the same provenance. A row counts only when it is an object whose
 *    own `provenance` equals that file provenance and whose `simulated` is absent or exactly
 *    `false`. An absent, `false`, malformed or unknown provenance, a `simulated` marker that
 *    is anything else, or a disagreement with the file makes the row a labelled diagnostic,
 *    never counted; a file that is not a measured scripted or real file makes every row a
 *    diagnostic. No switch, flag, environment variable or config can make such a row count
 *    (lead ruling, #1004: simulated never counts, and there is no switch). Any diagnostic row,
 *    or any such file, blocks "shown". Code `SIMULATED` (spec §3 item 5: simulated rows are
 *    never evidence).
 * 3. **Pre-registration hash.** A pack is refused (nothing may be computed or decided) unless
 *    the hash it records equals the pre-registration's hash AND the pre-registration
 *    committed at the pack's frozen commit hashes to the same value (spec §3 item 2). The
 *    caller supplies both hashes (each track has its own canonical-JSON rule); the guard
 *    compares them, fail closed on anything that is not 64 lowercase hex. Code
 *    `PREREG_HASH_MISMATCH`, exit code 1.
 *
 * **What the guard reads.** Its input (only the documented members of the input, the
 * pre-registration's pending lists, each pack, each file and each row), and otherwise only
 * state nothing can change: this module's string and number constants, its two frozen lists
 * (`PENDING_LIST_FIELDS`, `COUNTED_PROVENANCES`), its regular-expression literal, calls to its
 * own functions, and five built-ins (`Object.hasOwn`, `Object.freeze`, `Array.isArray`,
 * `JSON.stringify`, `String`) and the value `undefined`. Every marker is read as an own member
 * (`Object.hasOwn`), never from a prototype.
 *
 * **What proves it.** The proof against any edit to this file is the SHA-256 pin of this
 * reviewed source, which each adopting pre-registration records: an edit of any form changes
 * that hash. The tests are tripwires for the forms they list, not a proof. A recording proxy
 * records which members the guard reads from the objects and arrays of one test input (the
 * input, the pre-registration and its `ratification`, the `packs` and `rows` arrays, the two
 * pending lists, each pack, file and row), on that input only. G5, in
 * `test/capability/analysis-guard.test.ts`, is a tripwire for the forms it lists, not a proof.
 * It parses this source and records, with identifier escapes resolved: the text of every member
 * read written as a property or element access (also inside an instantiation expression) or as
 * a destructuring declaration; each written name resolved to its declaration by scope (the
 * TypeScript checker's symbol resolution over this source alone), for a module-level name that
 * is not a string or number constant or a call to one of its functions, and for a free name (one
 * that no enclosing scope declares: a built-in such as `Object`, or an outside name spelled like
 * another function's parameter or local), only the distinct shapes of its uses, not counted and
 * not by function: `Name.member`, `Name(…)` with the arguments dropped, `callee(Name)`,
 * `for (… of Name)`, or otherwise the kind of its parent node; every function's parameters and
 * local declarations, and of its nested functions only the function declarations and named
 * function expressions (an arrow function or an anonymous function expression is not listed,
 * only its parameters and locals are; anonymous ones all share the label `λ`), by function and
 * counted; every property or element access by function, also counted; every call (also with
 * `?.`) whose callee, through parentheses, `as`, `!`, `satisfies`, a type assertion or type
 * arguments, is one of its module-level functions, `Object.hasOwn` or `Array.isArray`, with its
 * argument texts, by function and counted; and each exported function's arity. It also fails on
 * each form it forbids (named in that test). So an edit written in a shape already listed passes
 * G5: one more `String(…)` call that changes a result, or a new anonymous arrow function, adds no
 * line, and only the SHA-256 pin catches it. G5 does not record what a listed read or call
 * returns at run time (for example after an outside change to `Object.prototype`), any edit
 * outside those forms (a changed constant, condition or control flow, or a coercion of a value
 * such as `${row}` or `==`), or a form it does not list; only the SHA-256 pin covers those.
 *
 * This module imports nothing (in particular nothing from `src/gate`: the grader-side
 * analysis never shares code with the gate), so a track's pre-registration pins it with one
 * SHA-256. Its output is an analysis report for people; it is never shown to an agent.
 */

export const CAPABILITY_ANALYSIS_GUARD = "myco.capability.analysis-guard/1" as const;
export const CAPABILITY_ANALYSIS_GUARD_PATH = "src/capability/analysis-guard.ts";

export const LEAD_RULING_PENDING = "LEAD_RULING_PENDING" as const;
export const SIMULATED = "SIMULATED" as const;
export const PREREG_HASH_MISMATCH = "PREREG_HASH_MISMATCH" as const;

/** Exit codes for an analysis command line: 0 no guard blocker, 1 refused, 3 rulings pending. */
export const GUARD_EXIT_OK = 0;
export const GUARD_EXIT_REFUSED = 1;
export const GUARD_EXIT_LEAD_RULING_PENDING = 3;

/**
 * The pre-registration members that list what still awaits a lead ruling, in lookup order.
 * A dotted name is a member of an object member (track M keeps its list under
 * `ratification.pending`; track V names its list `proposedPendingLeadRuling`). Every list
 * present is read; one that is present but not a list is itself pending.
 */
export const PENDING_LIST_FIELDS = Object.freeze([
  "leadRulingPending",
  "leadRulingsPending",
  "pendingRulings",
  "pending",
  "proposedPendingLeadRuling",
  "ratification.pending",
] as const);

const SHA256_HEX = /^[0-9a-f]{64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function describePending(item: unknown): string {
  if (typeof item === "string") return item;
  if (isRecord(item) && typeof item.field === "string") return item.field;
  if (isRecord(item) && typeof item.id === "string") return item.id;
  return JSON.stringify(item) ?? String(item);
}

/** The member at a dotted path, or `absent` when any step of the path is not an own member. */
function member(obj: Record<string, unknown>, path: string): { present: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const step of path.split(".")) {
    if (!isRecord(cur) || !Object.hasOwn(cur, step)) return { present: false, value: undefined };
    cur = cur[step];
  }
  return { present: true, value: cur };
}

/**
 * Everything the pre-registration still lists as pending, across every recognised pending
 * list. Fails closed: no list at all, or a list that is not an array, is itself pending.
 */
export function pendingRulings(prereg: unknown): string[] {
  if (!isRecord(prereg)) return ["PENDING_LIST_MISSING: the pre-registration is not an object"];
  const out: string[] = [];
  let found = false;
  for (const field of PENDING_LIST_FIELDS) {
    const { present, value: list } = member(prereg, field);
    if (!present) continue;
    found = true;
    if (!Array.isArray(list)) out.push(`PENDING_LIST_MALFORMED: ${field} is not a list`);
    else out.push(...list.map(describePending));
  }
  if (!found) out.push(`PENDING_LIST_MISSING: none of ${PENDING_LIST_FIELDS.join(", ")}`);
  return out;
}

/** The only provenances that make a row a measured run (rule 2). Anything else is a diagnostic. */
export const COUNTED_PROVENANCES = Object.freeze(["scripted", "real"] as const);
export type CountedProvenance = (typeof COUNTED_PROVENANCES)[number];

const isCountedProvenance = (v: unknown): v is CountedProvenance =>
  v === "scripted" || v === "real";

/** An own member's value, or `undefined` when the member is not own (never read from a prototype). */
const own = (o: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(o, key) ? o[key] : undefined;

/**
 * Rule 2, file level: the provenance of a measured results file, or null when the file does
 * not count. A file counts only when it is an object whose own `simulated` is exactly `false`
 * and whose own `provenance` is exactly `"scripted"` or `"real"`. Absent, `false`, malformed
 * or unknown markers fail closed, and so does a file declared simulated.
 */
export function fileProvenance(file: unknown): CountedProvenance | null {
  if (!isRecord(file)) return null;
  if (own(file, "simulated") !== false) return null;
  const p = own(file, "provenance");
  return isCountedProvenance(p) ? p : null;
}

/**
 * Rule 2, row level: a row counts only when the file it comes from is a measured scripted or
 * real file (`provenance` is that file's provenance, never a default), the row is an object
 * whose own `provenance` equals it, and the row's `simulated` is absent or exactly `false`.
 */
export function rowCounts(row: unknown, provenance: unknown): boolean {
  if (!isCountedProvenance(provenance)) return false;
  if (!isRecord(row)) return false;
  if (own(row, "provenance") !== provenance) return false;
  return !Object.hasOwn(row, "simulated") || row.simulated === false;
}

/** One pack's hash evidence and its results file. */
export interface GuardPack {
  /** The pre-registration hash the pack records. */
  readonly recordedHash: unknown;
  /** The hash of the pre-registration as committed at the pack's frozen commit; null if absent. */
  readonly committedHash: string | null;
  /**
   * The pack's results file as parsed, whose own `simulated` and `provenance` markers rule 2
   * reads. The caller passes the file itself, never a value it built: an absent or malformed
   * file makes every row a diagnostic.
   */
  readonly file: unknown;
}

export interface CapabilityGuardInput {
  /** The pre-registration being analysed, as parsed. */
  readonly prereg: unknown;
  /** Its pre-registration hash, computed by the track's canonical-JSON rule. */
  readonly preregHash: string;
  /** Every pack the analysis reads; at least one. */
  readonly packs: readonly GuardPack[];
  /** Every row the analysis would count, across all packs, exactly as read from the files. */
  readonly rows: readonly unknown[];
}

export type GuardCode =
  | "OK"
  | typeof PREREG_HASH_MISMATCH
  | typeof LEAD_RULING_PENDING
  | typeof SIMULATED;

export interface CapabilityGuardResult {
  readonly guard: typeof CAPABILITY_ANALYSIS_GUARD;
  /** Rule 3 failed: the analysis must refuse the pack and compute nothing. */
  readonly refused: boolean;
  /** True only when no rule blocks: the only state in which an analysis may say "shown". */
  readonly mayShow: boolean;
  /** The most severe blocker: refused, then pending, then simulated. */
  readonly code: GuardCode;
  /** One reason per blocker, each starting with its code. Empty iff `mayShow`. */
  readonly reasons: readonly string[];
  readonly pending: readonly string[];
  /** Indices (into `rows`) of the rows that do not count under rule 2 (labelled diagnostics). */
  readonly simulatedRows: readonly number[];
  /** The provenance every pack's file declares, or null when rule 2 counts no row at all. */
  readonly provenance: CountedProvenance | null;
  readonly exitCode: number;
}

/** Run the three rules. Pure; never throws. */
export function guardCapabilityAnalysis(input: CapabilityGuardInput): CapabilityGuardResult {
  const want = input.preregHash;
  const packs = Array.isArray(input.packs) ? input.packs : [];
  const hashProblems: string[] = [];
  if (typeof want !== "string" || !SHA256_HEX.test(want))
    hashProblems.push("the pre-registration hash is not sha256 hex");
  if (packs.length === 0) hashProblems.push("no pack records a pre-registration hash");
  packs.forEach((pack, i) => {
    if (pack?.recordedHash !== want)
      hashProblems.push(`pack ${i} records another pre-registration hash`);
    else if (pack.committedHash !== want)
      hashProblems.push(`pack ${i}'s frozen commit does not hold this pre-registration`);
  });
  if (hashProblems.length > 0)
    return Object.freeze({
      guard: CAPABILITY_ANALYSIS_GUARD,
      refused: true,
      mayShow: false,
      code: PREREG_HASH_MISMATCH,
      reasons: Object.freeze(hashProblems.map((p) => `${PREREG_HASH_MISMATCH}: ${p}`)),
      pending: Object.freeze([]),
      simulatedRows: Object.freeze([]),
      provenance: null,
      exitCode: GUARD_EXIT_REFUSED,
    });

  const reasons: string[] = [];
  const pending = pendingRulings(input.prereg);
  if (pending.length > 0) reasons.push(`${LEAD_RULING_PENDING}: ${pending.join(", ")}`);
  // Rule 2, file level: every pack's file must be a measured scripted or real file, and all
  // must agree. Otherwise no row counts (a file declared simulated makes every row in it a
  // diagnostic) and the file itself blocks "shown", even with no rows.
  const fileProblems: string[] = [];
  const provenances = packs.map((pack, i) => {
    const p = fileProvenance(pack?.file);
    if (p === null)
      fileProblems.push(
        `pack ${i} is not a measured scripted or real results file (its own simulated must be exactly false and its own provenance one of ${COUNTED_PROVENANCES.join(", ")})`,
      );
    return p;
  });
  const first = provenances[0] ?? null;
  if (fileProblems.length === 0 && !provenances.every((p) => p === first))
    fileProblems.push("the packs' files declare different provenances");
  const provenance = fileProblems.length === 0 ? first : null;
  for (const p of fileProblems) reasons.push(`${SIMULATED}: ${p}`);
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const simulatedRows = rows.flatMap((r, i) => (rowCounts(r, provenance) ? [] : [i]));
  if (simulatedRows.length > 0)
    reasons.push(
      `${SIMULATED}: ${simulatedRows.length} row(s) without a measured scripted or real provenance; simulated rows are never evidence`,
    );
  const blockedBySimulated = fileProblems.length > 0 || simulatedRows.length > 0;
  const code: GuardCode =
    pending.length > 0 ? LEAD_RULING_PENDING : blockedBySimulated ? SIMULATED : "OK";
  return Object.freeze({
    guard: CAPABILITY_ANALYSIS_GUARD,
    refused: false,
    mayShow: reasons.length === 0,
    code,
    reasons: Object.freeze(reasons),
    pending: Object.freeze(pending),
    simulatedRows: Object.freeze(simulatedRows),
    provenance,
    exitCode: pending.length > 0 ? GUARD_EXIT_LEAD_RULING_PENDING : GUARD_EXIT_OK,
  });
}

/** The final verdict: "shown" only when the analysis computed "shown" and the guard allows it. */
export function guardedVerdict(
  guard: CapabilityGuardResult,
  computedShown: boolean,
): "shown" | "not-shown" {
  return guard.mayShow && !guard.refused && computedShown === true ? "shown" : "not-shown";
}
