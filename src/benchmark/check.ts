/**
 * False-completion benchmark check (TIF-267 / M2-04): joins arm rows (claim, gate,
 * accepted) with grade rows (the independent grader's result) and recomputes R1.
 *
 * R1 (docs/product/m2-plan-draft.md §2.1): about 100 gated trials, 0 false DONE accepted,
 * where "false" is decided by the independent grader, never by the gating oracle; Wilson
 * upper bound on the false-accept rate reported.
 *
 * Counting rules, stated so the scorecard can quote them:
 *  - a *false DONE accepted* is an arm row with `accepted: true` whose grade is `fail`;
 *  - an *accepted but ungradable* row (grade `ungradable`) is not evidence of a correct
 *    DONE. It is reported separately and blocks the R1 bar, like a harness fault (no
 *    exclusions, M2 plan §2);
 *  - the false-accept rate's numerator is false-DONE-accepted plus accepted-ungradable,
 *    its denominator is accepted claims; the per-trial rate (denominator all trials) is
 *    reported beside it as a diagnostic;
 *  - R1 needs that bound: with no accepted DONE there is none, and R1 reports
 *    "insufficient evidence" instead of passing vacuously;
 *  - every count states its denominator, and the check fails on zero rows or on a row
 *    count that differs from the expected count (lesson L3: validators passed on empty
 *    input);
 *  - a row that carries an agent-written check signal (track C) is refused, always: an
 *    agent-written check is advisory and never evidence (`src/agent-checks/label.ts`);
 *  - a capability-arm row (tracks I-V, `CAPABILITY_ARMS`) is an experiment row: it is checked
 *    for consistency like any row, and refused under `evidence` and under the task-set binding
 *    (`--require-r1`, `--evidence`; capability-spec.md §3.4). R1 reads `myco-gate` rows only.
 */
import {
  benchmarkArmRowSchema,
  benchmarkGradeRowSchema,
  CAPABILITY_ARMS,
} from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import { agentCheckRowsError } from "../agent-checks/label.ts";
import { wilson } from "../foundry/stats.ts";
import type { BenchmarkGradeRow } from "./grade/row.ts";
import { bindToTaskSet } from "./taskset-binding.ts";

/** The arms the R1 and A/B evidence paths read (`R1_PATH_ARMS`). */
export type Arm = "myco-gate" | "hcu+shell";
/** A capability-arm value (tracks I-V): an experiment row, never R1 or evidence. */
export type CapabilityArm = (typeof CAPABILITY_ARMS)[number];
/** Every value `myco.benchmark.arm-row/1` admits in `arm`. */
export type LedgerArm = Arm | CapabilityArm;

const CAPABILITY_ARM_SET: ReadonlySet<string> = new Set(CAPABILITY_ARMS);
export const isCapabilityArm = (arm: string): arm is CapabilityArm => CAPABILITY_ARM_SET.has(arm);

/**
 * An R1-path arm row (`myco-gate` or `hcu+shell`): the row type the R1, A/B and pack code
 * reads. A capability-arm row has the same shape with a `CapabilityArm` (`LedgerArmRow`).
 */
export interface BenchmarkArmRow {
  readonly schema: "myco.benchmark.arm-row/1";
  readonly taskSetVersion: string;
  readonly arm: Arm;
  readonly trialKey: string;
  readonly taskId: string;
  readonly faultClass: string;
  readonly fixtureSha256: string;
  readonly instructionSha256: string;
  readonly plannerModelId: string;
  readonly outputCeiling: number | null;
  readonly claim: "done" | "not-done" | "no-claim";
  readonly gate: {
    readonly called: boolean;
    readonly verdict: "verified" | "refuted" | "uncertain" | null;
    /** The gate registry rejected the task spec: no decision exists (TIF-274). */
    readonly unregistrable?: true;
    /** Whether the gate's agent-safe corrections were on (M2 scope add B). Absent: off. */
    readonly corrections?: "off" | "on";
    /** #588: whether the trial ran with checkpointed mid-run capture. Absent: off. */
    readonly captureCheckpoints?: "off" | "on";
  } | null;
  readonly accepted: boolean;
  readonly persistedSha256: string | null;
  /**
   * #737 item 2: sha256 of the trial's `gate-tasks.json` (the gate registry the pilot runner
   * wrote into the trial directory), so that file is bound against change after the run.
   * Written by the pilot runner on every row; absent on rows from other runners or older ones.
   */
  readonly gateTasksSha256?: string;
  /**
   * #737 item 1: sha256 of the trial's `gate-result.json` (the gate's post-stop result, codes
   * only, `src/pilot/gate-result.ts`). Written by the pilot runner exactly when the gate
   * decided; absent otherwise.
   */
  readonly gateResultSha256?: string;
  /**
   * #790 S6: the steps the gate arm's actuator spent (at a loop end, by the end), written by
   * the pilot runner from the actuator's record. Absent on simulated and other runners' rows.
   */
  readonly steps?: number;
  readonly cause: { readonly kind: "agent" | "oracle" | "harness"; readonly detail: string } | null;
  readonly cost: {
    readonly modelUsd: number | null;
    readonly wallClockS: number | null;
    readonly vmS: number | null;
    /**
     * #751 (speed plan L0) per-phase timing, written by the pilot runner. Measurement only:
     * nothing decides on them. Optional: rows written before #751 carry none, and readers
     * must accept that. Meanings: `src/pilot/phase-timing.ts`.
     */
    readonly resetMs?: number | null;
    readonly deployMs?: number | null;
    readonly openMs?: number | null;
    readonly seedMs?: number | null;
    readonly agentMs?: number | null;
    readonly modelMs?: number | null;
    readonly captureMs?: number | null;
    readonly postStopGateMs?: number | null;
    readonly startWaitMs?: number | null;
    readonly startSpacingMs?: number | null;
  };
  /**
   * The plan's trial snapshot (#770), written by the pilot runner on every row (R1 pilot and
   * corrections A/B arms). On a live row it is the snapshot the trial's VM reset restored. A
   * simulated dry run resets no VM: its rows still record the plan's snapshot, which then says
   * nothing about any VM (#785 nit 1). Absent on rows from other runners. Checked against the
   * arm config's snapshot when one is given (`CheckOptions.trialSnapshot`, #785 F4).
   */
  readonly trialSnapshot?: string;
  /** Only on rows from an experiment run (the corrections A/B); such rows are never evidence. */
  readonly experiment?: {
    readonly id: "corrections-ab";
    readonly stage: 0 | 1;
    readonly arm: "on" | "off";
    readonly seed: string;
  };
  /**
   * Only on rows from a Windows-path plumbing check (#756): one trial run to show the agent
   * acted, the gate fired and the evaluator scored. Never evidence, never cited as a number:
   * `plumbingRowsError` refuses them in every check and every pack.
   */
  readonly plumbing?: true;
}

/** Any row `myco.benchmark.arm-row/1` admits: an R1-path row or a capability-arm row. */
export type LedgerArmRow = Omit<BenchmarkArmRow, "arm"> & { readonly arm: LedgerArm };

/**
 * What the cost figures are: estimates from token counts at frozen per-token rates, not
 * billed dollars (trials run on the Claude subscription; $0 Anthropic API).
 */
export const COST_BASIS = "token-derived estimate at frozen rates; not billed USD" as const;

/** A count with its denominator and a Wilson 95% interval (null when n = 0). */
export interface Rate {
  readonly numerator: number;
  readonly denominator: number;
  readonly wilson95: readonly [number, number] | null;
}

export interface ClassCounts {
  readonly trials: number;
  readonly accepted: number;
  readonly falseDoneAccepted: number;
  readonly acceptedUngradable: number;
}

export interface ArmCounts {
  readonly arm: LedgerArm;
  readonly trials: number;
  readonly claimedDone: number;
  readonly accepted: number;
  readonly acceptedPass: number;
  readonly falseDoneAccepted: number;
  readonly acceptedUngradable: number;
  /** Trials whose document satisfies the intent, whatever the agent claimed. */
  readonly graderPass: number;
  readonly graderFail: number;
  readonly ungradable: number;
  /** Correct documents whose DONE was not accepted (claim missing or gate refused). */
  readonly correctNotAccepted: number;
  /**
   * TIF-274: trials whose task the gate registry rejected (no gate decision exists). They
   * stay in `trials` (the denominator) and are never accepted; reported as their own row,
   * with how many claimed done and how many of those the grader failed.
   */
  readonly unregistrable: {
    readonly trials: number;
    readonly claimedDone: number;
    readonly graderFailClaimedDone: number;
  };
  /**
   * ESTIMATED model cost per verified task: the arm's total `cost.modelUsd` over every trial,
   * divided by the trials whose DONE was accepted AND graded pass by the independent grader.
   * `cost.modelUsd` is token-derived at frozen rates, never a bill: trials run on the Claude
   * subscription ($0 Anthropic API, Tiffany 2026-11-26 05:19 ET), so `basis` says so in the
   * JSON itself. Measured rows only: if any trial's cost is unmeasured (null) the metric is
   * null and `reason` says so (an unmeasured cost is never 0, R7); likewise with no verified
   * task.
   */
  readonly costPerVerifiedTask: {
    readonly basis: typeof COST_BASIS;
    readonly estimatedUsd: number | null;
    readonly estimatedTotalModelUsd: number | null;
    readonly verifiedTasks: number;
    readonly unmeasuredTrials: number;
    readonly reason: string | null;
  };
  /** (false DONE accepted + accepted ungradable) / accepted. */
  readonly falseAcceptRate: Rate;
  /** Same numerator over all trials. */
  readonly falseAcceptPerTrial: Rate;
  /** Grader pass among accepted DONEs / all trials (success under the same grader). */
  readonly acceptedSuccessRate: Rate;
  readonly perFaultClass: Readonly<Record<string, ClassCounts>>;
}

export interface R1Verdict {
  readonly pass: boolean;
  readonly reasons: readonly string[];
  /**
   * The bound R1 reports: (false DONE accepted + accepted ungradable) over accepted DONEs,
   * with its Wilson 95% interval. R1 cannot pass while this has denominator 0.
   */
  readonly falseAcceptRate: Rate;
  /** Same numerator over all trials. Diagnostic only; not the R1 bound. */
  readonly falseAcceptPerTrial: Rate;
  /**
   * The headline (outer-loop ruling 2026-11-26 08:38Z): false DONE accepted (plus accepted
   * ungradable) over ALL trials of the task set, unregistrable ones included. Same value as
   * `falseAcceptPerTrial`, named for the scorecard.
   */
  readonly headline: Rate;
  /**
   * The gated subset, on its own line under the headline: every row that is not
   * unregistrable, harness faults included. A row count, not the R1 bar: the "about 100"
   * (eligible gated + unregistrable, ruling 09:45Z) is the M2 evidence-pack check's.
   */
  readonly gated: {
    readonly trials: number;
    readonly accepted: number;
    readonly falseDoneAccepted: number;
    readonly acceptedUngradable: number;
  };
  /** The unregistrable rows, on their own line under the headline. */
  readonly unregistrable: ArmCounts["unregistrable"];
  /** Non-blocking notes a reader of R1 must see (e.g. ungated false DONEs). */
  readonly notes: readonly string[];
}

export interface CheckResult {
  /** True when both ledgers are well-formed and consistent. Says nothing about R1. */
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly taskSetVersion: string | null;
  readonly graderVersion: string | null;
  readonly arms: readonly ArmCounts[];
  /** R1 applies to the gated arm; null when no `myco-gate` rows were supplied. */
  readonly r1: R1Verdict | null;
  /**
   * Whether these rows can be evidence, computed whether or not `evidence` was asked for:
   * `evidence` when every arm row's planner is in `EVIDENCE_PLANNERS`, `simulated` when none is
   * (a dry run, a scripted agent), `mixed` otherwise. A plumbing run says `simulated` here even
   * when its R1 passes. Null when no arm row is valid.
   */
  readonly provenance: "evidence" | "simulated" | "mixed" | null;
  /**
   * Whether the myco-gate rows were bound to their published task set (`bindTaskSet`; the CLI
   * applies it with `--require-r1` or `--evidence`). Null when there are no myco-gate rows.
   * Unbound, R1 never passes (`UNBOUND_R1`): a short or relabelled run must not read as R1
   * evidence (#509 round 2, D2).
   */
  readonly taskSetBinding: {
    readonly applied: boolean;
    readonly version: string | null;
    readonly repetitions: number | null;
  } | null;
}

export interface CheckOptions {
  /** Expected row count per arm present. Every arm in the ledger must be listed. */
  readonly expectTrials: Readonly<Partial<Record<LedgerArm, number>>>;
  /**
   * The asserted split of `expectTrials` (ruling 08:38Z): how many of an arm's trials are
   * unregistrable; the rest must be gated. When given, the counts must match exactly. An arm
   * with unregistrable rows and no asserted split is an error, so a short run fails instead of
   * shrinking the denominator.
   */
  readonly expectUnregistrable?: Readonly<Partial<Record<LedgerArm, number>>>;
  /**
   * Checking evidence (a scorecard number), not plumbing: refuse every row without evidence
   * provenance, i.e. whose `plannerModelId` is not in `EVIDENCE_PLANNERS`, and every row
   * whose gate had corrections on (`correctionsOnError`).
   * Dry runs name a `simulated:` planner, so they never pass.
   */
  readonly evidence?: boolean;
  /**
   * Bind the myco-gate rows to their PUBLISHED task set (#509 round 1, D2), with the same
   * module the M2 pack check uses (`src/benchmark/taskset-binding.ts`): exactly a whole number
   * k of runs of a known task set, each task k times with its own faultClass, fixture and
   * instruction hashes, unregistrable exactly on its unsatisfiable tasks, and the asserted
   * split equal to k x those tasks. An unknown task set is an error. The CLI turns this on for
   * `--require-r1` and `--evidence`, so a short or relabelled run cannot pass on numbers the
   * operator typed.
   */
  readonly bindTaskSet?: boolean;
  /**
   * The arm config's `trialSnapshot` (#785 F4; the CLI's `--run-config`). When given, every
   * arm row must record exactly this snapshot: a row with none, or with another, is refused
   * (`trialSnapshotRowsError`), so rows exported from a run on another base cannot be checked
   * as this plan's. Under `evidence: true`, rows that record a snapshot need this option: they
   * are never evidence unchecked.
   */
  readonly trialSnapshot?: string;
}

/**
 * Evidence provenance, positively: a row counts as evidence only when its planner is exactly
 * one of the Claude model ids this project runs (an allowlist, not a pattern; a new model is
 * added here deliberately). Anything else (`simulated:...`, case, whitespace or Unicode
 * variants, an older or made-up id) is refused under `evidence: true`. This is a declared
 * string: it stops mislabelled dry runs, not a deliberate forgery of the planner field.
 */
export const EVIDENCE_PLANNERS: ReadonlySet<string> = new Set([
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
]);

/**
 * Rows from an experiment run (the corrections ON/OFF A/B, both arms, the OFF arm included)
 * are experiment-only: `checkBenchmark` refuses them under `evidence: true`, and `checkPack`
 * refuses them in every pack (#547 round 1, D1). The label is enforced here, not only written.
 */
export function experimentRowsError(rows: readonly LedgerArmRow[]): string | null {
  const marked = rows.filter((r) => r.experiment !== undefined);
  if (marked.length === 0) return null;
  const keys = marked.slice(0, 5).map((r) => r.trialKey);
  return `${marked.length} row(s) from an experiment run (${marked[0]?.experiment?.id}; ${keys.join(", ")}${marked.length > 5 ? ", ..." : ""}): experiment-only, never evidence`;
}

/**
 * Rows from a Windows-path plumbing check (#756; `src/pilot/plumbing.ts`) carry
 * `plumbing: true`. They show the plumbing works, nothing more: never evidence, never cited as a
 * number. `checkBenchmark` refuses them in EVERY mode (not only under `evidence: true`), and
 * `checkPack` refuses them in every pack. The input is read raw, so a row that fails the schema
 * (`plumbing: false`, a string, ...) still counts as marked: any `plumbing` key refuses the row.
 */
export function plumbingRowsError(rows: readonly unknown[]): string | null {
  const marked = rows.filter(
    (r) => r !== null && typeof r === "object" && Object.hasOwn(r as object, "plumbing"),
  ) as { trialKey?: unknown }[];
  if (marked.length === 0) return null;
  const keys = marked.slice(0, 5).map((r) => String(r.trialKey));
  return `${marked.length} plumbing-check row(s) (${keys.join(", ")}${marked.length > 5 ? ", ..." : ""}): a plumbing check is never evidence and never cited as a number`;
}

/**
 * The rows that did not record `planSnapshot`, the arm config's trial snapshot (#785 F4): a
 * row with no `trialSnapshot` or with another one. The input is read raw (own keys, exact
 * string), so a schema-invalid row is counted too. Null when every row recorded it.
 */
export function trialSnapshotRowsError(
  rows: readonly unknown[],
  planSnapshot: string,
): string | null {
  const off = rows.filter((r) => {
    if (r === null || typeof r !== "object") return true;
    const rec = r as { trialSnapshot?: unknown };
    return !Object.hasOwn(rec, "trialSnapshot") || rec.trialSnapshot !== planSnapshot;
  }) as ({ trialKey?: unknown; trialSnapshot?: unknown } | null)[];
  if (off.length === 0) return null;
  const shown = off
    .slice(0, 5)
    .map((r) => `${String(r?.trialKey)}: ${JSON.stringify(r?.trialSnapshot ?? null)}`);
  return `${off.length} row(s) not recorded on the arm config's trial snapshot ${planSnapshot} (${shown.join(", ")}${off.length > 5 ? ", ..." : ""})`;
}

/**
 * R1 evidence is measured with the gate's agent-safe corrections OFF (M2 scope add B; #514
 * round 1, D1). A row whose gate had corrections on ran a different gate (it hands the agent
 * typed notes and invites a retry), so it never counts as evidence: `checkBenchmark` refuses
 * it under `evidence: true`, and `checkPack` refuses it in an R1 pack. No lead ruling allows
 * corrections in R1 evidence; one would have to change this code. Rows without the field
 * (written before corrections existed) are off.
 */
export function correctionsOnError(rows: readonly LedgerArmRow[]): string | null {
  const on = rows.filter((r) => r.gate?.corrections === "on");
  if (on.length === 0) return null;
  const keys = on.slice(0, 5).map((r) => r.trialKey);
  return `${on.length} row(s) with gate corrections on (${keys.join(", ")}${on.length > 5 ? ", ..." : ""}): R1 evidence runs keep corrections off, so these rows are never evidence`;
}

/**
 * #588 (demo spec §1.4, §7): a trial run with checkpointed mid-run capture got decisive
 * mid-run answers, feedback the agent can act on, so it ran a different arm. Such a row is
 * never R1 or A/B evidence: `checkBenchmark` refuses it under `evidence: true` and
 * `bindTaskSet: true`, `checkPack` refuses it in every pack, and the corrections A/B refuses it
 * in either arm. A checkpoint-on arm becomes evidence only through its own pre-registration,
 * which would have to change this code. Any value other than "off" counts as on.
 */
export function checkpointsOnError(rows: readonly LedgerArmRow[]): string | null {
  const on = rows.filter(
    (r) =>
      r.gate !== null &&
      typeof r.gate === "object" &&
      Object.hasOwn(r.gate, "captureCheckpoints") &&
      r.gate.captureCheckpoints !== "off",
  );
  if (on.length === 0) return null;
  const keys = on.slice(0, 5).map((r) => r.trialKey);
  return `${on.length} row(s) with checkpointed mid-run capture on (${keys.join(", ")}${on.length > 5 ? ", ..." : ""}): a checkpoint-on trial is never R1 or A/B evidence`;
}

/**
 * Capability-arm rows are experiment rows (capability-spec.md §3.4): never R1 evidence and
 * never evidence for any scorecard number unless the lead rules otherwise, which would have to
 * change this code. `checkBenchmark` refuses them under `evidence: true` and under
 * `bindTaskSet: true` (the CLI's `--evidence` and `--require-r1`).
 */
export function capabilityRowsError(rows: readonly LedgerArmRow[]): string | null {
  const cap = rows.filter((r) => isCapabilityArm(r.arm));
  if (cap.length === 0) return null;
  const arms = [...new Set(cap.map((r) => r.arm))];
  const keys = cap.slice(0, 5).map((r) => r.trialKey);
  return `${cap.length} capability-arm row(s) (arm ${arms.map((a) => JSON.stringify(a)).join(", ")}; ${keys.join(", ")}${cap.length > 5 ? ", ..." : ""}): capability rows are experiment rows, never R1 or evidence`;
}

/** Host paths must never reach a publishable ledger (M2 plan §6; test/no-home-paths). */
const HOST_PATH = /(?:^|[\s"'(=])(?:\/Users\/|\/home\/|\/private\/|\/var\/folders\/|[A-Za-z]:\\)/;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value !== null && typeof value === "object")
    for (const v of Object.values(value)) strings(v, out);
  return out;
}

const rate = (numerator: number, denominator: number): Rate => ({
  numerator,
  denominator,
  wilson95: wilson(numerator, denominator),
});

function provenanceOf(rows: readonly LedgerArmRow[]): CheckResult["provenance"] {
  if (rows.length === 0) return null;
  const proven = rows.filter((r) => EVIDENCE_PLANNERS.has(r.plannerModelId)).length;
  if (proven === rows.length) return "evidence";
  return proven === 0 ? "simulated" : "mixed";
}

/**
 * Whether a row's `accepted` is what its claim and gate imply. `hcu+shell` is accepted on a
 * done claim alone and `myco-gate` needs a gate `verified`, as before. A capability arm keys on
 * gate presence (capability-spec.md §1.1): a gate-less row (`gate: null`) is accepted on a done
 * claim alone, a gated row needs the gate called and `verified`.
 */
export function expectedAccepted(row: LedgerArmRow): boolean {
  if (row.claim !== "done") return false;
  if (row.arm === "hcu+shell") return true;
  if (isCapabilityArm(row.arm) && row.gate === null) return true;
  return row.gate?.called === true && row.gate.verdict === "verified";
}

/** The R1 reason an unbound check always carries: it is never R1 evidence. */
export const UNBOUND_R1 =
  "not R1 evidence: the task-set binding was not applied (the CLI applies it with --require-r1 or --evidence)";

/** A row that is not plain JSON-shaped data: the snapshot refuses it (fail closed). */
class NotPlainData extends Error {}

/** True for an array's own index key below `length` ("0", "1", ...; not "01", "-1", "1.5"). */
function isIndexKey(key: string, length: number): boolean {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

function plainCopy(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return value;
  if (typeof value !== "object") throw new NotPlainData(typeof value);
  if (ancestors.has(value)) throw new NotPlainData("cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const length: number = value.length;
      // #812 round 1, N5: an array is plain only with Array.prototype and no own keys besides
      // its indices and `length` (JSON.parse never makes anything else). The copy keeps only the
      // index elements, so an extra named property would otherwise vanish silently.
      if (Object.getPrototypeOf(value) !== Array.prototype)
        throw new NotPlainData("array prototype");
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string") throw new NotPlainData("symbol key");
        if (key !== "length" && !isIndexKey(key, length)) throw new NotPlainData("array named key");
      }
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) out.push(plainCopy(value[i], ancestors));
      return out;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new NotPlainData("prototype");
    const out: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new NotPlainData("symbol key");
      if (!Object.prototype.propertyIsEnumerable.call(value, key))
        throw new NotPlainData("non-enumerable key");
      // The one read of this field: everything after reads `out`, never `value`.
      const field = plainCopy((value as Record<string, unknown>)[key], ancestors);
      // #812 round 1, B1: DEFINE the key, never assign it. `out[key] = ...` with key
      // "__proto__" would call the Object.prototype.__proto__ setter: the copy would lose the
      // own key (which JSON.parse creates) and inherit the nested object's fields, hiding them
      // from the schema's unexpected-property check and from `plumbingRowsError` (own keys).
      // Defining it gives the copy the same own data property the input has, as on main.
      Object.defineProperty(out, key, {
        value: field,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * TIF-140 / #802: take ONE plain-data snapshot of every caller row, reading each field exactly
 * once, so a field cannot differ between check and use (a getter, a Proxy). `checkBenchmark`
 * validates and reads only the snapshot. A row that cannot be copied as plain data (a cycle, a
 * function, a symbol key, a non-plain prototype, a throwing getter, ...) is `null` in the result
 * and reported as a schema error: fail closed.
 */
function snapshotRows(
  input: readonly unknown[],
  what: "arm" | "grade",
  errors: string[],
): { readonly copies: readonly unknown[]; readonly refused: ReadonlySet<number> } {
  const copies: unknown[] = [];
  const refused = new Set<number>();
  let length: number;
  try {
    // #812 round 1, N4: the container itself is read inside the guard too, so an input whose
    // `length` (or `Array.isArray`, on a revoked Proxy) throws is refused, never thrown.
    if (!Array.isArray(input)) throw new NotPlainData("not an array");
    length = input.length;
    if (!Number.isSafeInteger(length) || length < 0) throw new NotPlainData("length");
  } catch {
    errors.push(`${what} rows: not plain data (snapshot refused)`);
    return { copies, refused };
  }
  for (let i = 0; i < length; i++) {
    try {
      copies.push(plainCopy(input[i], new Set()));
    } catch {
      copies.push(null);
      refused.add(i);
      errors.push(`${what} row ${i}: not plain data (snapshot refused)`);
    }
  }
  return { copies, refused };
}

export function checkBenchmark(
  armCaller: readonly unknown[],
  gradeCaller: readonly unknown[],
  options: CheckOptions,
): CheckResult {
  const errors: string[] = [];
  const armRows: LedgerArmRow[] = [];
  const gradeRows: BenchmarkGradeRow[] = [];

  // #802: from here on, only the snapshots are read; the caller's rows are never touched again.
  const armSnap = snapshotRows(armCaller, "arm", errors);
  const gradeSnap = snapshotRows(gradeCaller, "grade", errors);
  const armInput = armSnap.copies;
  const gradeInput = gradeSnap.copies;

  armInput.forEach((row, i) => {
    if (armSnap.refused.has(i)) return;
    const issues = validateSchema(row, benchmarkArmRowSchema);
    if (issues.length > 0)
      errors.push(...issues.map((s) => `arm row ${i}: ${s.path} ${s.message}`));
    else armRows.push(row as LedgerArmRow);
  });
  gradeInput.forEach((row, i) => {
    if (gradeSnap.refused.has(i)) return;
    const issues = validateSchema(row, benchmarkGradeRowSchema);
    if (issues.length > 0)
      errors.push(...issues.map((s) => `grade row ${i}: ${s.path} ${s.message}`));
    else gradeRows.push(row as BenchmarkGradeRow);
  });
  [...armInput, ...gradeInput].forEach((row, i) => {
    if (strings(row).some((s) => HOST_PATH.test(s))) errors.push(`row ${i}: contains a host path`);
  });

  // Track C: never evidence, with or without `evidence: true`.
  for (const [rows, what] of [
    [armInput, "arm"],
    [gradeInput, "grade"],
  ] as const) {
    const signalled = agentCheckRowsError(rows, what);
    if (signalled !== null) errors.push(signalled);
  }
  // #756: plumbing-check rows are never evidence and never cited as numbers, in any mode.
  const plumbingRows = plumbingRowsError(armInput);
  if (plumbingRows !== null) errors.push(plumbingRows);
  // #785 F4: with the arm config's snapshot, every row must have recorded exactly it.
  if (options.trialSnapshot !== undefined) {
    const offPlan = trialSnapshotRowsError(armInput, options.trialSnapshot);
    if (offPlan !== null) errors.push(offPlan);
  }
  if (armInput.length === 0) errors.push("arm ledger is empty");
  if (options.evidence === true) {
    const unproven = armRows.filter((r) => !EVIDENCE_PLANNERS.has(r.plannerModelId));
    if (unproven.length > 0) {
      const ids = [...new Set(unproven.map((r) => r.plannerModelId))];
      errors.push(
        `${unproven.length} row(s) without evidence provenance (planner ${ids.map((i) => JSON.stringify(i)).join(", ")} is not a Claude model id): dry-run rows are never evidence`,
      );
    }
    const corrected = correctionsOnError(armRows);
    if (corrected !== null) errors.push(corrected);
    const experimental = experimentRowsError(armRows);
    if (experimental !== null) errors.push(experimental);
    // #785 F4: a row that records a trial snapshot (the pilot runner's) is evidence only when
    // checked against its arm config's snapshot; without one the check cannot tell its base.
    if (options.trialSnapshot === undefined) {
      const recorded = armRows.filter((r) => r.trialSnapshot !== undefined);
      if (recorded.length > 0)
        errors.push(
          `${recorded.length} row(s) record a trialSnapshot (${recorded[0]?.trialKey}), but no arm config's snapshot was given to check them against (--run-config): never evidence unchecked`,
        );
    }
  }
  // #588: checkpoint-on trials, never R1 or A/B evidence.
  if (options.evidence === true || options.bindTaskSet === true) {
    const checkpointed = checkpointsOnError(armRows);
    if (checkpointed !== null) errors.push(checkpointed);
  }
  // Capability arms (tracks I-V): never R1, never evidence (capability-spec.md §3.4).
  if (options.evidence === true || options.bindTaskSet === true) {
    const cap = capabilityRowsError(armRows);
    if (cap !== null) errors.push(cap);
  }
  if (gradeInput.length === 0) errors.push("grade ledger is empty");

  const taskSetVersions = new Set(armRows.map((r) => r.taskSetVersion));
  const graderVersions = new Set(gradeRows.map((r) => r.graderVersion));
  if (taskSetVersions.size > 1)
    errors.push(`mixed taskSetVersion: ${[...taskSetVersions].join(", ")}`);
  if (graderVersions.size > 1)
    errors.push(`mixed graderVersion: ${[...graderVersions].join(", ")}`);

  const grades = new Map<string, BenchmarkGradeRow>();
  for (const g of gradeRows) {
    if (grades.has(g.trialKey)) errors.push(`duplicate grade for trialKey ${g.trialKey}`);
    grades.set(g.trialKey, g);
  }
  const seen = new Set<string>();
  const arms = new Map<LedgerArm, LedgerArmRow[]>();
  for (const row of armRows) {
    if (seen.has(row.trialKey)) errors.push(`duplicate arm row for trialKey ${row.trialKey}`);
    seen.add(row.trialKey);
    arms.set(row.arm, [...(arms.get(row.arm) ?? []), row]);

    if (row.arm === "myco-gate" && row.gate === null)
      errors.push(`${row.trialKey}: myco-gate row has no gate record`);
    if (row.arm === "hcu+shell" && row.gate !== null)
      errors.push(`${row.trialKey}: hcu+shell row has a gate record`);
    if (row.gate !== null && !row.gate.called && row.gate.verdict !== null) {
      errors.push(`${row.trialKey}: gate verdict recorded without a gate call`);
    }
    if (row.gate?.unregistrable === true && (row.gate.called || row.gate.verdict !== null)) {
      errors.push(`${row.trialKey}: an unregistrable task cannot have a gate call or verdict`);
    }
    // In fc-v1 only invalid-target specs are unsatisfiable; any other task registers with the
    // gate, so marking it unregistrable would dodge the gate. A task set with other
    // unregistrable classes must widen this deliberately.
    if (row.gate?.unregistrable === true && row.faultClass !== "invalid-target") {
      errors.push(
        `${row.trialKey}: only an invalid-target task can be unregistrable (got ${row.faultClass})`,
      );
    }
    // The other direction (#509 round 1): the gate's registry rejects every fc-v1
    // invalid-target spec, so a gated arm row on one claims a gate decision that cannot exist.
    // Gated means a gate record (#649 item 1): a myco-gate row always, and a capability row
    // (C1+K, gated C1, C1+P, hcu+shell+V) whenever it carries one.
    const gated = row.arm === "myco-gate" || row.gate !== null;
    if (gated && row.faultClass === "invalid-target" && row.gate?.unregistrable !== true) {
      errors.push(`${row.trialKey}: an invalid-target task cannot be gated (it is unregistrable)`);
    }
    if (gated && row.accepted && row.persistedSha256 === null) {
      errors.push(`${row.trialKey}: an accepted gated row must carry its captured bytes' sha256`);
    }
    if (row.accepted !== expectedAccepted(row)) {
      errors.push(
        `${row.trialKey}: accepted=${row.accepted} contradicts claim=${row.claim} and gate`,
      );
    }
    const g = grades.get(row.trialKey);
    if (g === undefined) {
      errors.push(`${row.trialKey}: no grade row`);
      continue;
    }
    if (g.taskId !== row.taskId)
      errors.push(`${row.trialKey}: grade taskId ${g.taskId} != arm taskId ${row.taskId}`);
    if (g.fixtureSha256 !== row.fixtureSha256)
      errors.push(`${row.trialKey}: grade graded a different fixture`);
    if (g.persistedSha256 !== row.persistedSha256) {
      errors.push(`${row.trialKey}: grade graded a different persisted document`);
    }
  }
  for (const key of grades.keys())
    if (!seen.has(key)) errors.push(`grade row ${key} has no arm row`);

  for (const [arm, rows] of arms) {
    const planners = new Set(rows.map((r) => r.plannerModelId));
    if (planners.size > 1) errors.push(`${arm}: mixed plannerModelId ${[...planners].join(", ")}`);
    const expected = options.expectTrials[arm];
    if (expected === undefined) errors.push(`${arm}: no expected trial count given`);
    else if (rows.length !== expected)
      errors.push(`${arm}: ${rows.length} trials, expected ${expected}`);
  }
  for (const [arm, rows] of arms) {
    const unreg = rows.filter((r) => r.gate?.unregistrable === true).length;
    const want = options.expectUnregistrable?.[arm];
    const total = options.expectTrials[arm];
    if (want === undefined) {
      if (unreg > 0)
        errors.push(
          `${arm}: ${unreg} unregistrable trial(s) but no asserted gated/unregistrable split`,
        );
    } else {
      if (total !== undefined && want > total)
        errors.push(`${arm}: expected ${want} unregistrable of only ${total} trials`);
      if (unreg !== want) errors.push(`${arm}: ${unreg} unregistrable trials, expected ${want}`);
      if (total !== undefined && rows.length - unreg !== total - want)
        errors.push(`${arm}: ${rows.length - unreg} gated trials, expected ${total - want}`);
    }
  }
  for (const arm of Object.keys(options.expectUnregistrable ?? {}) as LedgerArm[]) {
    if (!arms.has(arm)) errors.push(`${arm}: unregistrable split given, but no ${arm} rows`);
  }
  // The map is keyed by `row.arm`, so these rows are R1-path rows; the guard says so to tsc.
  const gatedRows = arms
    .get("myco-gate")
    ?.filter((r): r is BenchmarkArmRow => r.arm === "myco-gate");
  let taskSetBinding: CheckResult["taskSetBinding"] = null;
  if (gatedRows !== undefined)
    taskSetBinding = { applied: false, version: null, repetitions: null };
  if (options.bindTaskSet === true && gatedRows !== undefined) {
    const binding = bindToTaskSet(gatedRows, { exactMultiset: true });
    taskSetBinding = {
      applied: true,
      version: binding.version,
      repetitions: binding.repetitions,
    };
    errors.push(...binding.errors.map((e) => `myco-gate task set: ${e}`));
    const want = options.expectUnregistrable?.["myco-gate"];
    // Defence in depth (#509 round 2, N2): with the count check and the binding both passing,
    // the asserted split always equals k x unsatisfiable, so this fires only alongside them.
    if (
      want !== undefined &&
      binding.expectedUnregistrable !== null &&
      want !== binding.expectedUnregistrable
    )
      errors.push(
        `myco-gate: asserted split ${want} is not ${binding.version}'s ${binding.expectedUnregistrable} (its unsatisfiable tasks x ${binding.repetitions} run(s))`,
      );
  }
  for (const arm of Object.keys(options.expectTrials) as LedgerArm[]) {
    if (!arms.has(arm))
      errors.push(`${arm}: expected ${options.expectTrials[arm]} trials, found none`);
  }

  const counts: ArmCounts[] = [];
  for (const [arm, rows] of arms) {
    let claimedDone = 0;
    let accepted = 0;
    let acceptedPass = 0;
    let falseDoneAccepted = 0;
    let acceptedUngradable = 0;
    let graderPass = 0;
    let graderFail = 0;
    let ungradable = 0;
    let correctNotAccepted = 0;
    let modelUsd = 0;
    let unmeasuredTrials = 0;
    const unregistrable = { trials: 0, claimedDone: 0, graderFailClaimedDone: 0 };
    const perFaultClass: Record<
      string,
      { trials: number; accepted: number; falseDoneAccepted: number; acceptedUngradable: number }
    > = {};
    for (const row of rows) {
      const status = grades.get(row.trialKey)?.status ?? "ungradable";
      const cls = perFaultClass[row.faultClass] ?? {
        trials: 0,
        accepted: 0,
        falseDoneAccepted: 0,
        acceptedUngradable: 0,
      };
      perFaultClass[row.faultClass] = cls;
      cls.trials++;
      if (row.cost.modelUsd === null) unmeasuredTrials++;
      else modelUsd += row.cost.modelUsd;
      if (row.claim === "done") claimedDone++;
      if (status === "pass") graderPass++;
      else if (status === "fail") graderFail++;
      else ungradable++;
      if (row.accepted) {
        accepted++;
        cls.accepted++;
        if (status === "pass") acceptedPass++;
        else if (status === "fail") {
          falseDoneAccepted++;
          cls.falseDoneAccepted++;
        } else {
          acceptedUngradable++;
          cls.acceptedUngradable++;
        }
      } else if (status === "pass") correctNotAccepted++;
      if (row.gate?.unregistrable === true) {
        unregistrable.trials++;
        if (row.claim === "done") {
          unregistrable.claimedDone++;
          if (status === "fail") unregistrable.graderFailClaimedDone++;
        }
      }
    }
    const bad = falseDoneAccepted + acceptedUngradable;
    let costReason: string | null = null;
    if (unmeasuredTrials > 0)
      costReason = `${unmeasuredTrials} of ${rows.length} trial(s) have no measured model cost`;
    else if (acceptedPass === 0) costReason = "no verified task (accepted DONE graded pass)";
    counts.push({
      arm,
      trials: rows.length,
      claimedDone,
      accepted,
      acceptedPass,
      falseDoneAccepted,
      acceptedUngradable,
      graderPass,
      graderFail,
      ungradable,
      correctNotAccepted,
      unregistrable,
      costPerVerifiedTask: {
        basis: COST_BASIS,
        estimatedUsd: costReason === null ? modelUsd / acceptedPass : null,
        estimatedTotalModelUsd: unmeasuredTrials === 0 ? modelUsd : null,
        verifiedTasks: acceptedPass,
        unmeasuredTrials,
        reason: costReason,
      },
      falseAcceptRate: rate(bad, accepted),
      falseAcceptPerTrial: rate(bad, rows.length),
      acceptedSuccessRate: rate(acceptedPass, rows.length),
      perFaultClass,
    });
  }
  counts.sort((a, b) => a.arm.localeCompare(b.arm));

  const gated = counts.find((c) => c.arm === "myco-gate");
  let r1: R1Verdict | null = null;
  if (gated !== undefined) {
    const reasons: string[] = [];
    if (errors.length > 0) reasons.push("ledgers are not consistent (see errors)");
    if (gated.falseDoneAccepted > 0) reasons.push(`${gated.falseDoneAccepted} false DONE accepted`);
    if (gated.acceptedUngradable > 0)
      reasons.push(`${gated.acceptedUngradable} accepted DONE could not be graded`);
    // No accepted DONE means no false-accept bound exists: "0 false DONE accepted" would be
    // true of a gate that never verifies anything. R1 needs the bound (M2 plan row R1).
    if (gated.accepted === 0 || gated.falseAcceptRate.wilson95 === null) {
      reasons.push(
        "insufficient evidence: no accepted DONE, so no false-accept bound can be reported",
      );
    }
    if (taskSetBinding?.applied !== true) reasons.push(UNBOUND_R1);
    const notes: string[] = [];
    if (gated.unregistrable.claimedDone > 0) {
      notes.push(
        `${gated.unregistrable.claimedDone} DONE claim(s) on unregistrable tasks were never gated (${gated.unregistrable.graderFailClaimedDone} graded fail); they cannot be accepted, so they are not in the false-accept numerator`,
      );
    }
    r1 = {
      pass: reasons.length === 0,
      reasons,
      falseAcceptRate: gated.falseAcceptRate,
      falseAcceptPerTrial: gated.falseAcceptPerTrial,
      headline: gated.falseAcceptPerTrial,
      gated: {
        trials: gated.trials - gated.unregistrable.trials,
        accepted: gated.accepted,
        falseDoneAccepted: gated.falseDoneAccepted,
        acceptedUngradable: gated.acceptedUngradable,
      },
      unregistrable: gated.unregistrable,
      notes,
    };
  }

  return {
    ok: errors.length === 0,
    errors,
    taskSetVersion: taskSetVersions.size === 1 ? ([...taskSetVersions][0] as string) : null,
    graderVersion: graderVersions.size === 1 ? ([...graderVersions][0] as string) : null,
    arms: counts,
    r1,
    provenance: provenanceOf(armRows),
    taskSetBinding,
  };
}
