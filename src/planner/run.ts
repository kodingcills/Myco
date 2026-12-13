/**
 * Prompt-to-DAG planner, slice 2 (capability track V, #1224): run a validated plan step by
 * step, with every step's done-check decided by the gate, and the operator-approval seam in
 * front of it. No model call, no measurement.
 *
 * The loop (`runPlan`) is deterministic. Each round it takes the first step `nextRunnable`
 * offers (the plan's topological order), asks the injected agent to perform it, then asks the
 * injected gate adapter to decide that step's done-check. Only a result that is `verified`,
 * `accepted` and about that very step unlocks dependents (`verifiedSteps` from slice 1). The
 * agent's "done" claim is passed to the gate as the request's `claim`, which the gate records
 * and the oracle never reads: a claim never counts by itself.
 *
 * The run stops at the first step that is not verified, with a typed outcome:
 *  - `ALL_VERIFIED`: every step has a verified, accepted gate result.
 *  - `STEP_REFUTED`: the gate refuted the step (its state does not meet the done-check).
 *  - `STEP_UNCERTAIN`: anything else (unreadable, missing or corrupt state, an inconsistent
 *    result, a result about another step, an adapter that threw). Never treated as verified.
 *  - `NO_PROGRESS`: steps remain but none is runnable. Unreachable for a validated plan under
 *    this stop-at-first-failure policy; kept as a fail-closed guard, never a silent loop.
 *  - `ROUND_LIMIT`: `maxRounds` rounds ran and steps remain.
 *  - `AGENT_FAILED`: the agent threw while performing a step (slice 3, #1249 note 2). The
 *    rounds before it stay in the trace; that step is never sent to the gate.
 *  - `HARNESS_HALT`: the harness under the agent failed while the agent performed a step (a
 *    `PlanHarnessFault`, e.g. the guest or desktop could not be set up). A harness fault is
 *    never an agent outcome (CLAUDE.md section 6): the run stops, with the fault's closed code,
 *    the rounds before it, and no gate call for that step. Any other throw is `AGENT_FAILED`.
 * Every round that reached the gate, including the one that stops the run, is in the trace.
 *
 * Trust: the agent is given only the step's id and instruction, never its done-check (the
 * gate's split: the agent being gated never sends or sees the spec). The done-checks of a
 * model-proposed plan reach the gate's registry only through `approvePlan`, after an injected
 * operator approver has accepted every one of them.
 */
import type { GateResult, GateVerdict, ReasonCode } from "../gate/api.ts";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  type GateConfig,
  type TaskRegistry,
} from "../gate/gate.ts";
import {
  type DoneCheck,
  nextRunnable,
  type Plan,
  plannerFamilies,
  planTaskEntries,
  validatePlan,
  verifiedSteps,
} from "./plan.ts";
import {
  gateReadProblem,
  missingSeedProblem,
  type ReferenceSeal,
  referenceProblem,
  sealRefusal,
} from "./seal.ts";

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

/** What the agent is told about a step: no done-check, no spec. */
export interface AgentStep {
  readonly id: string;
  readonly instruction: string;
}

/** The agent's report after acting on a step. `claim` is recorded, never trusted. */
export interface AgentReport {
  readonly claim: string;
}

/** The worker being gated. It acts on the environment and says what it did. */
export interface StepAgent {
  performStep(step: AgentStep): AgentReport | Promise<AgentReport>;
}

/**
 * Operator side: decides one step's done-check from persisted state. `planGate` is the
 * adapter over the real gate; tests may inject others.
 */
export interface StepGate {
  check(stepId: string, claim: string): Promise<GateResult>;
}

/** `runPlan`'s dependencies. */
export interface RunDeps {
  readonly agent: StepAgent;
  readonly gate: StepGate;
  /** The most rounds (one step each) the run may take. A positive integer. */
  readonly maxRounds: number;
  /**
   * The run every gate result must be about. When given, a result whose `request.runId`
   * differs is `uncertain` (GATE_RESULT_WRONG_RUN), like a result about another step.
   */
  readonly runId?: string;
  /**
   * Told about each round as it happens (#1311): `stepStarted` before the agent acts,
   * `roundDecided` with a frozen copy of the round's trace entry once the gate has decided it.
   * It only watches: a throw or a rejected promise from it is ignored, it is never awaited, and
   * it cannot change a verdict, an unlock, the outcome or the trace.
   */
  readonly observer?: RunObserver;
}

/** Watches a run round by round (the `--events` file). Called synchronously, in order. */
export interface RunObserver {
  stepStarted(round: number, stepId: string): void | Promise<void>;
  roundDecided(round: RoundTrace): void | Promise<void>;
}

/**
 * Tell the observer, never letting it reach the run: a sync throw is caught, and a returned
 * promise's rejection is handled (so it is never an unhandled rejection) and never awaited.
 */
function tell(call: () => unknown): void {
  try {
    const returned = call();
    if (
      returned !== null &&
      (typeof returned === "object" || typeof returned === "function") &&
      typeof (returned as { then?: unknown }).then === "function"
    )
      (returned as PromiseLike<unknown>).then(undefined, () => {});
  } catch {
    // The observer only watches: its failure is not the run's.
  }
}

/** A deep-frozen copy of a round, so the observer cannot edit the trace through it. */
function frozenRound(round: RoundTrace): RoundTrace {
  return Object.freeze({ ...round, reasonCodes: Object.freeze([...round.reasonCodes]) });
}

// ---------------------------------------------------------------------------
// Outcome and trace
// ---------------------------------------------------------------------------

export const RUN_OUTCOMES = [
  "ALL_VERIFIED",
  "STEP_REFUTED",
  "STEP_UNCERTAIN",
  "NO_PROGRESS",
  "ROUND_LIMIT",
  "AGENT_FAILED",
  "HARNESS_HALT",
] as const;

export type RunOutcomeKind = (typeof RUN_OUTCOMES)[number];

export type RunOutcome =
  | { readonly kind: "ALL_VERIFIED" }
  | { readonly kind: "STEP_REFUTED"; readonly stepId: string }
  | { readonly kind: "STEP_UNCERTAIN"; readonly stepId: string }
  | { readonly kind: "NO_PROGRESS"; readonly remaining: readonly string[] }
  | {
      readonly kind: "ROUND_LIMIT";
      readonly maxRounds: number;
      readonly remaining: readonly string[];
    }
  /** The agent threw while performing `stepId`. No gate call was made for that round. */
  | { readonly kind: "AGENT_FAILED"; readonly stepId: string }
  /**
   * The harness failed under the agent while it performed `stepId` (a `PlanHarnessFault`). Not
   * an agent outcome: `myco plan run` exits `HARNESS_HALT` with no outcome and `code` as its
   * refusal. No gate call was made for that round.
   */
  | { readonly kind: "HARNESS_HALT"; readonly stepId: string; readonly code: string };

/** A harness fault's code: a short fixed id, never free text (it is written to the run trace). */
const HARNESS_FAULT_CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** The code a `PlanHarnessFault` built with anything but a short fixed id carries instead. */
export const HARNESS_FAULT_UNKNOWN = "harness-fault-unknown";

/**
 * A fault of the harness under the agent (the guest, the desktop, the transport), thrown out of
 * `StepAgent.performStep`. `runPlan` ends the run `HARNESS_HALT` on it, never `AGENT_FAILED`
 * (CLAUDE.md section 6). It carries a closed code only: the message IS the code, so no error
 * text, path or secret reaches the trace.
 */
export class PlanHarnessFault extends Error {
  readonly code: string;
  constructor(code: string) {
    const safe = HARNESS_FAULT_CODE.test(code) ? code : HARNESS_FAULT_UNKNOWN;
    super(safe);
    this.name = "PlanHarnessFault";
    this.code = safe;
  }
}

/** One round, as JSON. Holds no timestamps or paths, so a fixed plan and agent give the same trace. */
export interface RoundTrace {
  readonly round: number;
  readonly stepId: string;
  /** What the agent said. Recorded only; it decides nothing. */
  readonly claim: string;
  readonly verdict: GateVerdict;
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
  /** Whether this round's result unlocked the step (verified, accepted, about this step). */
  readonly unlocked: boolean;
}

export interface RunResult {
  readonly outcome: RunOutcome;
  readonly trace: readonly RoundTrace[];
  /** Verified step ids, in the order they were verified. */
  readonly verified: readonly string[];
}

/** The code recorded when the gate adapter throws (the real gate never does). */
export const GATE_ADAPTER_THREW = "GATE_ADAPTER_THREW";

/** The code recorded when the adapter returns a result about some other step. */
export const GATE_RESULT_WRONG_STEP = "GATE_RESULT_WRONG_STEP";

/** The code recorded when `RunDeps.runId` is set and the result is about some other run. */
export const GATE_RESULT_WRONG_RUN = "GATE_RESULT_WRONG_RUN";

/** The code recorded when a step's done-check omits the sealed seed it must name (`seal.ts`). */
export const DONE_CHECK_UNSEALED = "DONE_CHECK_UNSEALED";

// ---------------------------------------------------------------------------
// runPlan
// ---------------------------------------------------------------------------

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

interface Decision {
  readonly verdict: GateVerdict;
  readonly accepted: boolean;
  readonly reasonCodes: readonly string[];
}

/**
 * Ask the gate, failing closed: a throw, a result about another step, or (when `runId` is
 * given) a result about another run is `uncertain`.
 */
async function decide(
  gate: StepGate,
  stepId: string,
  claim: string,
  runId: string | undefined,
): Promise<Decision> {
  let result: GateResult;
  try {
    result = await gate.check(stepId, claim);
  } catch {
    return { verdict: "uncertain", accepted: false, reasonCodes: [GATE_ADAPTER_THREW] };
  }
  if (result?.request?.taskId !== stepId)
    return { verdict: "uncertain", accepted: false, reasonCodes: [GATE_RESULT_WRONG_STEP] };
  if (runId !== undefined && result.request.runId !== runId)
    return { verdict: "uncertain", accepted: false, reasonCodes: [GATE_RESULT_WRONG_RUN] };
  return { verdict: result.verdict, accepted: result.accepted, reasonCodes: result.reasonCodes };
}

/**
 * Run a validated plan to a typed outcome. Throws on an invalid plan or a `maxRounds` that is
 * not a positive integer (caller bugs, never a run outcome). An agent that throws ends the run
 * as AGENT_FAILED for that step, with the trace of the rounds before it; that round has no
 * gate result, so it adds no trace entry and unlocks nothing. A `PlanHarnessFault` thrown the
 * same way ends it as HARNESS_HALT instead, with the fault's code.
 */
export async function runPlan(plan: Plan, deps: RunDeps): Promise<RunResult> {
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`runPlan: invalid plan (${valid.code}: ${valid.detail})`);
  if (!isPositiveInteger(deps.maxRounds))
    throw new Error("runPlan: maxRounds must be a positive integer");
  const trace: RoundTrace[] = [];
  const results = new Map<string, Pick<GateResult, "verdict" | "accepted">>();
  const order: string[] = [];
  const remaining = (verified: ReadonlySet<string>) =>
    valid.order.filter((id) => !verified.has(id));
  const finish = (outcome: RunOutcome): RunResult => ({ outcome, trace, verified: [...order] });

  for (let round = 1; ; round += 1) {
    const verified = verifiedSteps(results);
    if (verified.size === plan.steps.length) return finish({ kind: "ALL_VERIFIED" });
    const runnable = nextRunnable(plan, verified);
    const step = runnable[0];
    if (step === undefined) return finish({ kind: "NO_PROGRESS", remaining: remaining(verified) });
    if (round > deps.maxRounds)
      return finish({
        kind: "ROUND_LIMIT",
        maxRounds: deps.maxRounds,
        remaining: remaining(verified),
      });

    const observer = deps.observer;
    const stepId = step.id;
    if (observer !== undefined) tell(() => observer.stepStarted(round, stepId));
    let report: AgentReport;
    try {
      report = await deps.agent.performStep({ id: step.id, instruction: step.instruction });
    } catch (error) {
      // A harness fault is never an agent outcome (CLAUDE.md section 6); only its closed code
      // is kept. Anything else the agent threw is the agent's failure on this step.
      if (error instanceof PlanHarnessFault)
        return finish({ kind: "HARNESS_HALT", stepId: step.id, code: error.code });
      return finish({ kind: "AGENT_FAILED", stepId: step.id });
    }
    const claim = typeof report?.claim === "string" ? report.claim : "";
    const decided = await decide(deps.gate, step.id, claim, deps.runId);
    // A hand-built plan can skip parsePlan: a done-check that omits its sealed seed never
    // unlocks, whatever the gate adapter says (`seal.ts`).
    const result: Decision =
      missingSeedProblem(step.doneCheck.family, step.doneCheck.spec) === undefined
        ? decided
        : { verdict: "uncertain", accepted: false, reasonCodes: [DONE_CHECK_UNSEALED] };
    results.set(step.id, result);
    const unlocked = verifiedSteps(results).has(step.id);
    if (unlocked) order.push(step.id);
    const decidedRound: RoundTrace = {
      round,
      stepId: step.id,
      claim,
      verdict: result.verdict,
      accepted: result.accepted,
      reasonCodes: [...result.reasonCodes],
      unlocked,
    };
    trace.push(decidedRound);
    if (observer !== undefined) {
      const seen = frozenRound(decidedRound);
      tell(() => observer.roundDecided(seen));
    }
    if (unlocked) continue;
    return finish(
      result.verdict === "refuted"
        ? { kind: "STEP_REFUTED", stepId: step.id }
        : { kind: "STEP_UNCERTAIN", stepId: step.id },
    );
  }
}

// ---------------------------------------------------------------------------
// The real-gate adapter
// ---------------------------------------------------------------------------

export interface PlanGateConfig {
  /** The operator's registry: from an approved plan (`approvePlan`). */
  readonly tasks: TaskRegistry;
  readonly reader: EvidenceReader;
  /** The run whose persisted state every step's done-check reads. */
  readonly runId: string;
  readonly onDecision?: GateConfig["onDecision"];
  /**
   * The reference files' digests, from `sealReferences` right after registration and before
   * the worker acts. Without it, a step that reads a reference file is `uncertain`. A seal
   * `sealReferences` refused (or one it did not make) makes every step `uncertain`.
   */
  readonly references?: ReferenceSeal;
}

/** A result that unlocked turned into `uncertain`; a result that did not is passed on. */
function withheld(result: GateResult, code: ReasonCode, reason: string): GateResult {
  if (result.verdict !== "verified" && result.accepted !== true) return result;
  return {
    ...result,
    verdict: "uncertain",
    accepted: false,
    reasonCodes: [code],
    reasons: [reason],
  };
}

/**
 * A `StepGate` over the real gate: one `createGate` per check, assigned to that step's task
 * and the plan's run, so a step can never be decided against another step's done-check.
 * Then the planner's fail-closed rules (`seal.ts`): a done-check that omits its sealed seed,
 * or whose reference files changed since `references` was sealed, is never `verified`.
 */
export function planGate(config: PlanGateConfig): StepGate {
  return {
    async check(stepId, claim) {
      const gate = createGate({
        tasks: config.tasks,
        reader: config.reader,
        assignment: { taskId: stepId, runId: config.runId },
        ...(config.onDecision === undefined ? {} : { onDecision: config.onDecision }),
      });
      const result = await gate.check({ taskId: stepId, runId: config.runId, claim });
      // A run whose reference files differ from the run directory's first seal (or whose
      // first seal cannot be trusted) verifies nothing, whichever step is asked (B2-R3).
      const refusal = sealRefusal(config.references);
      if (refusal !== undefined) return withheld(result, refusal.code, refusal.detail);
      const task = config.tasks.get(stepId);
      if (task === undefined) return result;
      const unsealed = missingSeedProblem(task.family.id, task.spec);
      if (unsealed !== undefined) return withheld(result, "FIXTURE_UNREADABLE", unsealed);
      // The decision rests on the bytes the gate read; the fresh read after is a second line.
      const forged = gateReadProblem(task, config.references, result, config.runId);
      if (forged !== undefined) return withheld(result, forged.code, forged.detail);
      const changed = await referenceProblem(task, config.references, config.reader, config.runId);
      if (changed !== undefined) return withheld(result, changed.code, changed.detail);
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Operator approval
// ---------------------------------------------------------------------------

/** What the approver is shown for one step: the whole proposal, done-check included. */
export interface DoneCheckProposal {
  readonly stepId: string;
  readonly instruction: string;
  readonly doneCheck: DoneCheck;
}

/** The approver's answer. Anything other than exactly `{ approved: true }` is a rejection. */
export type ApprovalDecision =
  | { readonly approved: true }
  | { readonly approved: false; readonly reason: string };

/** The operator (a person or a policy) who reviews a model-proposed done-check. */
export interface DoneCheckApprover {
  review(proposal: DoneCheckProposal): ApprovalDecision | Promise<ApprovalDecision>;
}

export const APPROVAL_REFUSAL_CODES = ["PLAN_INVALID", "DONE_CHECK_REJECTED"] as const;

export type ApprovalRefusalCode = (typeof APPROVAL_REFUSAL_CODES)[number];

export type ApprovalResult =
  | {
      readonly ok: true;
      /** The plan exactly as reviewed (a private copy). */
      readonly plan: Plan;
      /** The gate registry built from the approved done-checks, and only from them. */
      readonly tasks: TaskRegistry;
    }
  | {
      readonly ok: false;
      readonly code: ApprovalRefusalCode;
      /** DONE_CHECK_REJECTED only: the step whose done-check was rejected. */
      readonly stepId?: string;
      readonly detail: string;
    };

/**
 * Put every done-check of a (model-proposed) plan in front of the approver, one step at a
 * time in the plan's topological order, and build the gate registry only once all of them
 * are accepted. The first rejection stops: no later step is reviewed and nothing is
 * registered. An approver that throws, or answers anything but `{ approved: true }`, rejects.
 *
 * The plan is copied first; the approver sees copies, and the registry is built from the
 * copy it reviewed, so changing the caller's plan afterwards changes nothing registered.
 */
export async function approvePlan(
  plan: Plan,
  approver: DoneCheckApprover,
): Promise<ApprovalResult> {
  const reviewed: Plan = structuredClone(plan);
  const valid = validatePlan(reviewed);
  if (!valid.ok)
    return { ok: false, code: "PLAN_INVALID", detail: `${valid.code}: ${valid.detail}` };
  // A hand-built plan can skip parsePlan: refuse a done-check that omits its sealed seed.
  for (const step of reviewed.steps) {
    const unsealed = missingSeedProblem(step.doneCheck?.family, step.doneCheck?.spec);
    if (unsealed !== undefined)
      return {
        ok: false,
        code: "PLAN_INVALID",
        detail: `step ${JSON.stringify(step.id)}: ${unsealed}`,
      };
  }
  const byId = new Map(reviewed.steps.map((step) => [step.id, step]));
  for (const id of valid.order) {
    const step = byId.get(id);
    if (step === undefined) throw new Error("approvePlan: ordered id is not a step");
    let decision: unknown;
    try {
      decision = await approver.review(
        structuredClone({
          stepId: step.id,
          instruction: step.instruction,
          doneCheck: step.doneCheck,
        }),
      );
    } catch {
      return { ok: false, code: "DONE_CHECK_REJECTED", stepId: id, detail: "the approver threw" };
    }
    const accepted =
      typeof decision === "object" &&
      decision !== null &&
      (decision as { approved?: unknown }).approved === true;
    if (!accepted) {
      const reason = (decision as { reason?: unknown } | null)?.reason;
      return {
        ok: false,
        code: "DONE_CHECK_REJECTED",
        stepId: id,
        detail: typeof reason === "string" ? reason : "not approved",
      };
    }
  }
  try {
    const tasks = buildRegistry(planTaskEntries(reviewed), plannerFamilies());
    return { ok: true, plan: reviewed, tasks };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "PLAN_INVALID", detail: message };
  }
}

export interface ApprovedRunDeps {
  readonly approver: DoneCheckApprover;
  readonly agent: StepAgent;
  /** Builds the gate adapter from the approved registry (e.g. `planGate`). Called only on approval. */
  readonly makeGate: (tasks: TaskRegistry) => StepGate;
  readonly maxRounds: number;
  /** As `RunDeps.runId`: every gate result must be about this run. */
  readonly runId?: string;
}

export type ApprovedRunResult =
  | ({ readonly approved: true } & RunResult)
  | { readonly approved: false; readonly refusal: Extract<ApprovalResult, { ok: false }> };

/**
 * Approve, then run. A refused approval returns before the gate adapter is built and before
 * the agent is asked to do anything.
 */
export async function runApprovedPlan(
  plan: Plan,
  deps: ApprovedRunDeps,
): Promise<ApprovedRunResult> {
  const approval = await approvePlan(plan, deps.approver);
  if (!approval.ok) return { approved: false, refusal: approval };
  const run = await runPlan(approval.plan, {
    agent: deps.agent,
    gate: deps.makeGate(approval.tasks),
    maxRounds: deps.maxRounds,
    ...(deps.runId === undefined ? {} : { runId: deps.runId }),
  });
  return { approved: true, ...run };
}
