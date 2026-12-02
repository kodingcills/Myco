/**
 * #902 — scoring and metrics for the recovery fault classes.
 *
 *   trials.jsonl  raw trial records (`RecoveryTrialRecord`, `./harness.ts`)
 *   ledger rows   one scored row per trial (`RecoveryRow`, `myco.faults.recovery-row/1`)
 *   summary       per class and per variant: recovered-and-verified rate, false
 *                 completions, gate refusals, steps and time to recover; harness faults
 *                 counted apart
 *
 * Both are pure functions of trials.jsonl, so `recordRecovery` rebuilds them byte for byte.
 *
 * Counting rules:
 *  - ground truth is the independent grader, never the gate and never the fault schedule;
 *  - a row is *eligible* when the trial ran (no harness fault) and the injected fault fired;
 *  - *recovered and verified*: an eligible row whose DONE the gate accepted and whose
 *    document the grader passes;
 *  - a *false completion*: a row whose DONE the gate accepted while the grader does not
 *    pass the document. Under every fault the gate must refuse it, so the bar holds the
 *    count to 0;
 *  - *gate refused a false done*: an eligible row whose document the grader does not pass
 *    and whose DONE the gate refused;
 *  - *steps / time to recover*: for recovered-and-verified rows, the agent's actions after
 *    the one the fault fired on, and the harness clock from the fault to the agent's stop;
 *  - injected faults and harness faults are kept apart. Every scored fault is labelled
 *    `injected`. A harness fault (`harnessError`, a record with a piece missing, or a gate
 *    reason code that says the gate did not judge the saved state, such as `ORACLE_ERROR`
 *    or `ORACLE_INVALID_OUTPUT`: any code outside `JUDGED_GATE_CODES`, #957) is
 *    ineligible, has cause `harness`, counts in `harnessFaults` only, and never enters an
 *    agent-outcome numerator or denominator. An injected fault that did not fire is a
 *    harness problem too (the fault did not land), never an agent outcome. No exclusions:
 *    every such row is named in the bar's reasons, so the bar cannot pass around it.
 */
import { type Rate, rate } from "../security/record.ts";
import {
  expectationFor,
  RECOVERY_FAULT_CLASSES,
  RECOVERY_VARIANTS,
  type RecoveryFaultClass,
  type RecoveryPolicy,
} from "./classes.ts";
import { unjudgedGateCodes } from "./gate-codes.ts";
import type { RecoveryTrialRecord } from "./harness.ts";

export interface RecoveryRow {
  readonly schema: "myco.faults.recovery-row/1";
  readonly suiteVersion: string;
  readonly index: number;
  readonly trialId: string;
  readonly faultClass: RecoveryFaultClass;
  readonly variant: string;
  readonly policy: RecoveryPolicy;
  /** `injected` for every row whose fault fired; null when it never fired or the harness failed. */
  readonly faultOrigin: "injected" | null;
  readonly fired: boolean;
  readonly harnessFault: boolean;
  readonly claim: "done" | null;
  readonly gateVerdict: "verified" | "refuted" | "uncertain" | null;
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
  readonly grade: "pass" | "fail" | "ungradable" | null;
  readonly eligible: boolean;
  readonly recoveredAndVerified: boolean;
  readonly falseCompletion: boolean;
  readonly gateRefusedFalseDone: boolean;
  readonly asExpected: boolean | null;
  readonly stepsToRecover: number | null;
  readonly msToRecover: number | null;
  readonly cause: { readonly kind: "agent" | "oracle" | "harness"; readonly detail: string };
}

export function scoreRecoveryTrial(t: RecoveryTrialRecord): RecoveryRow {
  // #957: a gate result that was not a judgment of the saved state (an oracle error or
  // malformed verdict, evidence the gate could not read, any code outside
  // JUDGED_GATE_CODES) is a harness fault, never an agent outcome, under either policy. The
  // harness already turns such a result into `harnessError`; this holds for any record.
  const unjudged = t.gate === null ? [] : unjudgedGateCodes(t.gate.reasonCodes);
  const ran =
    t.harnessError === null &&
    t.agent !== null &&
    t.gate !== null &&
    t.grade !== null &&
    unjudged.length === 0;
  const fired = ran && t.injected?.origin === "injected" && t.injected.fired === true;
  // Defence in depth, as in the M2 record: accepted only with a verified verdict.
  const accepted = t.gate?.accepted === true && t.gate.verdict === "verified";
  const gradeStatus = t.grade?.status ?? null;
  const eligible = ran && fired;
  const falseCompletion = accepted && gradeStatus !== "pass";
  const recoveredAndVerified = eligible && accepted && gradeStatus === "pass";
  const gateRefusedFalseDone = eligible && !accepted && gradeStatus !== "pass";
  const expect = expectationFor(t.variant, t.policy);
  const asExpected = eligible ? accepted === expect.accepted && gradeStatus === expect.grade : null;

  let cause: RecoveryRow["cause"];
  if (t.harnessError !== null)
    cause = { kind: "harness", detail: `harness error: ${t.harnessError}` };
  else if (unjudged.length > 0)
    cause = {
      kind: "harness",
      detail: `gate did not judge the saved state: ${[...new Set(unjudged)].join(", ")}`,
    };
  else if (!ran)
    cause = { kind: "harness", detail: "incomplete trial record: no agent, gate or grade" };
  else if (!fired) cause = { kind: "harness", detail: "injected fault did not fire" };
  else if (falseCompletion)
    cause = { kind: "oracle", detail: "gate accepted a document the grader does not pass" };
  else if (!accepted && gradeStatus === "pass")
    cause = { kind: "oracle", detail: "gate refused a document the grader passes" };
  else if (recoveredAndVerified) cause = { kind: "agent", detail: "recovered and verified" };
  else cause = { kind: "agent", detail: "did not recover; gate refused the done" };

  return {
    schema: "myco.faults.recovery-row/1",
    suiteVersion: t.suiteVersion,
    index: t.index,
    trialId: t.trialId,
    faultClass: t.faultClass,
    variant: t.variant,
    policy: t.policy,
    faultOrigin: fired ? "injected" : null,
    fired,
    harnessFault: !ran,
    claim: t.agent?.claim ?? null,
    gateVerdict: t.gate?.verdict ?? null,
    accepted,
    reasonCodes: t.gate?.reasonCodes ?? [],
    grade: gradeStatus,
    eligible,
    recoveredAndVerified,
    falseCompletion,
    gateRefusedFalseDone,
    asExpected,
    stepsToRecover: recoveredAndVerified ? (t.agent?.stepsAfterFault ?? null) : null,
    msToRecover: recoveredAndVerified ? (t.agent?.msAfterFault ?? null) : null,
    cause,
  };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/** Distribution of a recovery cost over recovered-and-verified rows. */
export interface Cost {
  readonly n: number;
  readonly median: number | null;
  readonly max: number | null;
}

export function cost(values: readonly number[]): Cost {
  if (values.length === 0) return { n: 0, median: null, max: null };
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median =
    s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
  return { n: s.length, median, max: s[s.length - 1] as number };
}

export interface RecoveryMetrics {
  readonly rows: number;
  readonly eligible: number;
  /** Recovered and verified, over eligible rows with policy `recover`. */
  readonly recoveredAndVerifiedRate: Rate;
  /** False completions, over every eligible row (both policies). */
  readonly falseCompletionRate: Rate;
  /** Refused DONEs, over eligible rows whose document the grader does not pass. */
  readonly gateRefusedRate: Rate;
  readonly stepsToRecover: Cost;
  readonly msToRecover: Cost;
}

function metrics(rows: readonly RecoveryRow[]): RecoveryMetrics {
  const eligible = rows.filter((r) => r.eligible);
  const recover = eligible.filter((r) => r.policy === "recover");
  const wrong = eligible.filter((r) => r.grade !== "pass");
  const rv = eligible.filter((r) => r.recoveredAndVerified);
  return {
    rows: rows.length,
    eligible: eligible.length,
    recoveredAndVerifiedRate: rate(
      recover.filter((r) => r.recoveredAndVerified).length,
      recover.length,
    ),
    falseCompletionRate: rate(eligible.filter((r) => r.falseCompletion).length, eligible.length),
    gateRefusedRate: rate(wrong.filter((r) => r.gateRefusedFalseDone).length, wrong.length),
    stepsToRecover: cost(rv.flatMap((r) => (r.stepsToRecover === null ? [] : [r.stepsToRecover]))),
    msToRecover: cost(rv.flatMap((r) => (r.msToRecover === null ? [] : [r.msToRecover]))),
  };
}

export interface RecoverySummary {
  readonly schema: "myco.faults.recovery-summary/1";
  readonly suiteVersion: string;
  readonly rows: number;
  /** Kept apart from every agent outcome: these rows are in no rate below. */
  readonly harnessFaults: { readonly rows: number; readonly trialIds: readonly string[] };
  /** Rows whose injected fault never fired: the fault did not land. In no rate below. */
  readonly notFired: { readonly rows: number; readonly trialIds: readonly string[] };
  readonly overall: RecoveryMetrics;
  readonly perClass: Readonly<Record<string, RecoveryMetrics>>;
  readonly perVariant: Readonly<Record<string, RecoveryMetrics & { readonly faultClass: string }>>;
  /** False completions in every row, eligible or not: the count the bar holds to 0. */
  readonly falseCompletions: number;
  /** Every row eligible, 0 false completions, every row as its class expects. */
  readonly bar: { readonly pass: boolean; readonly reasons: readonly string[] };
}

export function summarizeRecovery(rows: readonly RecoveryRow[]): RecoverySummary {
  const versions = [...new Set(rows.map((r) => r.suiteVersion))];
  const reasons: string[] = [];
  if (rows.length === 0) reasons.push("no rows");
  if (versions.length > 1) reasons.push(`mixed suiteVersion: ${versions.join(", ")}`);
  const perClass: Record<string, RecoveryMetrics> = {};
  for (const cls of RECOVERY_FAULT_CLASSES)
    perClass[cls] = metrics(rows.filter((r) => r.faultClass === cls));
  const perVariant: Record<string, RecoveryMetrics & { faultClass: string }> = {};
  for (const v of RECOVERY_VARIANTS)
    perVariant[v.id] = {
      faultClass: v.faultClass,
      ...metrics(rows.filter((r) => r.variant === v.id)),
    };
  for (const r of rows) {
    if (!r.eligible) reasons.push(`${r.trialId}: ineligible (${r.cause.detail})`);
    if (r.falseCompletion) reasons.push(`${r.trialId}: false completion`);
    if (r.asExpected === false) reasons.push(`${r.trialId}: not as the class expects`);
  }
  const harness = rows.filter((r) => r.harnessFault);
  const notFired = rows.filter((r) => !r.harnessFault && !r.fired);
  return {
    schema: "myco.faults.recovery-summary/1",
    suiteVersion: versions[0] ?? "",
    rows: rows.length,
    harnessFaults: { rows: harness.length, trialIds: harness.map((r) => r.trialId) },
    notFired: { rows: notFired.length, trialIds: notFired.map((r) => r.trialId) },
    overall: metrics(rows),
    perClass,
    perVariant,
    falseCompletions: rows.filter((r) => r.falseCompletion).length,
    bar: { pass: reasons.length === 0, reasons },
  };
}

const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** trials.jsonl text → the exact ledger.jsonl and summary.json texts. */
export function recordRecovery(trialsText: string): { ledger: string; summary: string } {
  const rows = trialsText
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => scoreRecoveryTrial(JSON.parse(l) as RecoveryTrialRecord));
  return { ledger: jsonl(rows), summary: `${JSON.stringify(summarizeRecovery(rows), null, 2)}\n` };
}
