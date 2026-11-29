/**
 * `myco verify` core (spec #589 §3, build PR V1, mock-evidence subset; issue #666): re-verify a
 * recorded run from its captured data, with the gate's own code, read-only.
 *
 * This build covers the mock / development source only (`--mock-evidence`, a harness-filled
 * evidence root read through `fileEvidenceReader`). Its result is always `trust: "mock"` and
 * `simulated: true`: never R1 evidence, never a grader result. The sealed-vault source, the
 * recording source, transcripts and proof bundles are later PRs.
 *
 * What it does (§3.2):
 *  1. A fresh gate (`createGate`, unchanged) is bound to the operator's (task, run) over the
 *     evidence root, and decides `{ taskId, runId }` built from the operator's flags only.
 *     Nothing from the decision log reaches that request, the registry or the reader.
 *  2. With a decision log (the audit log of the one gate bound to this trial), every line is
 *     this run's call, attributed by that binding (§1.2), never by `request.runId`. The log
 *     must pass the binding check, or the result is `uncertain` VERIFY_LOG_BINDING and no call
 *     is compared. A line that is not a decision, or an unterminated last line, cannot be
 *     attributed either: the same code (the closed enum of §1.1 has no other for it).
 *  3. Each line is recomputed by its shape. A parse rejection (S1, exactly the §1.2 shape) is
 *     reported with its logged `uncertain` and codes and never compared. Every other line goes
 *     through the same bound gate with the logged request, whole, exactly as a live call
 *     would: the gate's parser refuses any field beyond `taskId`, `runId` and `claim`.
 *  4. Compare, never adopt (v5 comparison set): a line is compared only when its evidence refs
 *     equal the recompute's (the same bytes were read; an assignment rejection read none, and
 *     neither does its recompute). A compared disagreement in verdict, `accepted` or reason
 *     codes makes the result `uncertain` VERIFY_LOG_DISAGREES.
 *
 * Read-only: the gate's reader opens state files read-only, and the module has no write call.
 * Output ids are closed ids or `h-<60hex>` (the shared export guard's form), never a value
 * carrying an identity; no path, claim, reason text or evidence path is in the output.
 */
import { createHash } from "node:crypto";
import { type GateResult, type GateVerdict, isSafeId, type ReasonCode } from "../gate/api.ts";
import { createGate, fileEvidenceReader, type Gate, type TaskRegistry } from "../gate/gate.ts";
import type { IdentityGuard } from "../proof/identity.ts";
import {
  bindingHolds,
  type LoggedDecision,
  logLines,
  parseLoggedDecision,
} from "../watch/timeline.ts";

export const VERIFY_SCHEMA = "myco.verify/1";

/** The closed verify codes (§1.1), plus `integrity:<code>` once the vault source lands. */
export const VERIFY_CODES = [
  "VERIFY_LOG_DISAGREES",
  "VERIFY_LOG_BINDING",
  "VERIFY_CHECKPOINT_MISMATCH",
  "VERIFY_KEY_REFUSED",
  "VERIFY_RECORDING_MISMATCH",
  "VERIFY_R5_FAILED",
  "VERIFY_BUNDLE_REFUSED",
  "VERIFY_TRANSCRIPT_REFUSED",
  "VERIFY_EPISODE_REFUSED",
  "VERIFY_LEDGER_REFUSED",
] as const;
export type VerifyCode = (typeof VERIFY_CODES)[number];

/** The four parse-rejection codes an S1 line leads with (§1.2). */
const PARSE_CODES: readonly ReasonCode[] = [
  "INVALID_REQUEST",
  "UNKNOWN_FIELD",
  "ORACLE_INPUT_REJECTED",
  "UNSUPPORTED_API_VERSION",
];

export interface VerifyCall {
  readonly call: number;
  readonly source: "decision-log";
  readonly verdictForCall: GateVerdict;
  readonly reasonCodes: readonly ReasonCode[];
  /** true / false when compared; null when outside the comparison set (never compared). */
  readonly loggedVerdictAgrees: boolean | null;
}

export interface VerifyResult {
  readonly schema: typeof VERIFY_SCHEMA;
  readonly runId: string;
  readonly taskId: string;
  readonly verdict: GateVerdict;
  readonly reasonCodes: readonly ReasonCode[];
  readonly verifyCodes: readonly VerifyCode[];
  readonly trust: "mock";
  readonly simulated: true;
  readonly oracle: {
    readonly family: string;
    readonly version: string;
    readonly specSha256: string;
  } | null;
  readonly calls: readonly VerifyCall[];
  readonly agentReported: readonly never[];
  readonly bundle: null;
}

export interface VerifyInput {
  readonly runId: string;
  readonly taskId: string;
  readonly tasks: TaskRegistry;
  /** The harness-filled evidence root (`--mock-evidence`). */
  readonly evidenceRoot: string;
  /** The run's own decision log bytes, if given. */
  readonly decisionLog?: Uint8Array;
  readonly guard: IdentityGuard;
}

/** The output form of an operator string: as written when a closed id with no identity. */
export function outputId(value: string, guard: IdentityGuard): string {
  if (isSafeId(value) && guard.hit(value) === null) return value;
  const hex = createHash("sha256").update(`myco.verify/1/text\u0000${value}`).digest("hex");
  return `h-${hex.slice(0, 60)}`;
}

/** One logged call: its closed fields, and the logged request and refs the recompute uses. */
interface LoggedCall {
  readonly decision: LoggedDecision;
  readonly request: Readonly<Record<string, unknown>>;
  readonly evidenceRefs: readonly Readonly<Record<string, unknown>>[];
}

/**
 * The log's calls in line order, or null when a line is not a decision or the log ends in an
 * unterminated line (a cut-off write): such a log cannot be attributed to the bound trial.
 */
function loggedCalls(log: Uint8Array): LoggedCall[] | null {
  const lines = logLines(log);
  const tail = Buffer.from(log.subarray(lines.at(-1)?.end ?? 0)).toString("utf8");
  if (tail.trim().length > 0) return null;
  const calls: LoggedCall[] = [];
  for (const line of lines) {
    const decision = parseLoggedDecision(line.bytes);
    if (decision === null) return null;
    // parseLoggedDecision accepted it: a JSON object with a `request` object and an
    // `evidenceRefs` array of objects.
    const raw = JSON.parse(Buffer.from(line.bytes).toString("utf8")) as {
      request: Record<string, unknown>;
      evidenceRefs: Record<string, unknown>[];
    };
    calls.push({ decision, request: raw.request, evidenceRefs: raw.evidenceRefs });
  }
  return calls;
}

/** Shape S1 of §1.2, exactly: what the bound gate logs when its parser refused the request. */
function isParseRejection(d: LoggedDecision): boolean {
  const [first, ...rest] = d.reasonCodes;
  return (
    d.verdict === "uncertain" &&
    !d.accepted &&
    d.evidenceRunIds.length === 0 &&
    !d.hasOracle &&
    !d.hasCheckpoints &&
    !d.hasCorrections &&
    first !== undefined &&
    PARSE_CODES.includes(first) &&
    (rest.length === 0 || (rest.length === 1 && rest[0] === "CLAIM_RECORDED"))
  );
}

/** The same bytes were read: the same refs, each with the same kind, path, sha256 and bytes. */
const sameRefs = (
  logged: readonly Readonly<Record<string, unknown>>[],
  recomputed: GateResult["evidenceRefs"],
): boolean =>
  logged.length === recomputed.length &&
  logged.every((r, i) => {
    const o = recomputed[i];
    return (
      o !== undefined &&
      r.kind === o.kind &&
      r.path === o.path &&
      r.sha256 === o.sha256 &&
      r.bytes === o.bytes
    );
  });

const sameDecision = (logged: LoggedDecision, recomputed: GateResult): boolean =>
  logged.verdict === recomputed.verdict &&
  logged.accepted === recomputed.accepted &&
  logged.reasonCodes.length === recomputed.reasonCodes.length &&
  logged.reasonCodes.every((c, i) => c === recomputed.reasonCodes[i]);

/** Recompute one logged call of the bound trial (§3.2 steps 3 and 4). */
async function recomputeCall(gate: Gate, logged: LoggedCall, call: number): Promise<VerifyCall> {
  if (isParseRejection(logged.decision)) {
    // Never re-parsed: the gate logged `partialOf(raw)`, which no longer fails the parser.
    return {
      call,
      source: "decision-log",
      verdictForCall: logged.decision.verdict,
      reasonCodes: [...logged.decision.reasonCodes],
      loggedVerdictAgrees: null,
    };
  }
  const recomputed = await gate.check(logged.request);
  const agrees = sameRefs(logged.evidenceRefs, recomputed.evidenceRefs)
    ? sameDecision(logged.decision, recomputed)
    : null;
  return {
    call,
    source: "decision-log",
    verdictForCall: recomputed.verdict,
    reasonCodes: [...recomputed.reasonCodes],
    loggedVerdictAgrees: agrees,
  };
}

/**
 * Recompute a run's verdict and its recorded calls. It throws only where `createGate` does: an
 * assignment the gate refuses to be built for (an unsafe id, a task not in the registry). The
 * CLI refuses those as usage errors before it gets here.
 */
export async function verifyRun(input: VerifyInput): Promise<VerifyResult> {
  const binding = { taskId: input.taskId, runId: input.runId };
  const gate = createGate({
    tasks: input.tasks,
    reader: fileEvidenceReader(input.evidenceRoot),
    assignment: binding,
  });
  // The request comes from the operator's flags only: nothing from the log reaches it.
  const decided = await gate.check({ taskId: input.taskId, runId: input.runId });
  const verifyCodes = new Set<VerifyCode>();
  const calls: VerifyCall[] = [];

  if (input.decisionLog !== undefined) {
    const logged = loggedCalls(input.decisionLog);
    if (logged === null || !logged.every((l) => bindingHolds(l.decision, binding))) {
      verifyCodes.add("VERIFY_LOG_BINDING");
    } else {
      for (const [i, line] of logged.entries()) {
        const call = await recomputeCall(gate, line, i + 1);
        if (call.loggedVerdictAgrees === false) verifyCodes.add("VERIFY_LOG_DISAGREES");
        calls.push(call);
      }
    }
  }

  const codes = [...verifyCodes];
  return {
    schema: VERIFY_SCHEMA,
    runId: outputId(input.runId, input.guard),
    taskId: outputId(input.taskId, input.guard),
    verdict: codes.length > 0 ? "uncertain" : decided.verdict,
    reasonCodes: [...decided.reasonCodes],
    verifyCodes: codes,
    trust: "mock",
    simulated: true,
    oracle:
      decided.oracle === undefined
        ? null
        : {
            family: outputId(decided.oracle.family, input.guard),
            version: outputId(decided.oracle.version, input.guard),
            specSha256: decided.oracle.specSha256,
          },
    calls,
    agentReported: [],
    bundle: null,
  };
}

/** Exit codes, as `myco-gate check`: 0 verified, 1 refuted, 2 uncertain, 3 usage. */
export function exitCodeFor(result: VerifyResult): 0 | 1 | 2 {
  return result.verdict === "verified" ? 0 : result.verdict === "refuted" ? 1 : 2;
}
