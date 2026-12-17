/**
 * Prompt-to-DAG planner, slice 2 (capability track V, #1224): run a validated plan step by
 * step, with every step's done-check decided by the gate, and the operator-approval seam in
 * front of it. No model call, no measurement.
 *
 * The loop (`runPlan`) is deterministic. Each round it takes up to `parallel` ready steps from
 * `nextRunnable` (default 1, in the plan's topological order). A ready step is taken only when
 * its case-folded paths (its gate-read paths `stateFile`, `stateFiles` and any `sealedFixture`,
 * plus any `writeTargets`) overlap no EARLIER unverified step in that order, in the wave or not
 * (`selectWave`, #1402). So overlapping steps run in `parallel: 1` order, and each step's gate
 * read sees the same writes from other steps as at `parallel: 1`. It runs the wave concurrently
 * through the injected agent and gate adapter, and waits for the entire wave to settle before
 * deciding whether to start the next round. Only a
 * result that is `verified`, `accepted` and about that very step unlocks dependents
 * (`verifiedSteps` from slice 1). The agent's "done" claim is passed to the gate as the request's
 * `claim`, which the gate records and the oracle never reads: a claim never counts by itself.
 *
 * When `parallel > 1` and a step in the wave fails, faults or is not verified, siblings already
 * in flight in that wave finish and (unless their own agent threw) receive their real gate
 * decision; no next round starts. A `PlanHarnessFault` takes precedence over any agent or gate
 * outcome in the wave (CLAUDE.md section 6); otherwise the first non-unlocked step in wave
 * (topological) order sets the outcome. Every step that reached the gate is recorded in `trace`
 * with its wave's `round` number, in wave order; a step is recorded in `verified` only when its
 * own gate decision is `verified` and `accepted`.
 *
 * The run stops at the first round in which any step is not verified, with a typed outcome:
 *  - `ALL_VERIFIED`: every step has a verified, accepted gate result.
 *  - `STEP_REFUTED`: the gate refuted the step (its state does not meet the done-check).
 *  - `STEP_UNCERTAIN`: anything else (unreadable, missing or corrupt state, an inconsistent
 *    result, a result about another step, an adapter that threw). Never treated as verified.
 *  - `NO_PROGRESS`: steps remain but none is runnable. Unreachable for a validated plan under
 *    this stop-at-first-failure policy; kept as a fail-closed guard, never a silent loop.
 *  - `ROUND_LIMIT`: `maxRounds` rounds (waves) ran and steps remain.
 *  - `AGENT_FAILED`: the agent threw while performing a step (slice 3, #1249 note 2). The
 *    rounds before it (and any sibling decided in the same wave) stay in the trace; the failed
 *    step is never sent to the gate.
 *  - `HARNESS_HALT`: the harness under the agent failed while the agent performed a step (a
 *    `PlanHarnessFault`, e.g. the guest or desktop could not be set up). A harness fault is
 *    never an agent outcome (CLAUDE.md section 6): the run stops, with the fault's closed code,
 *    the rounds before it (and any sibling decided in the same wave), and no gate call for that
 *    step. Any other throw is `AGENT_FAILED`.
 * Every step that reached the gate, including those in the round that stops the run, is in the trace.
 *
 * Trust: the agent is given only the step's id and instruction, never its done-check (the
 * gate's split: the agent being gated never sends or sees the spec). The done-checks of a
 * model-proposed plan reach the gate's registry only through `approvePlan`, after an injected
 * operator approver has accepted every one of them.
 */
import { type GateResult, type GateVerdict, isSafeId, type ReasonCode } from "../gate/api.ts";
import { FAMILIES } from "../gate/families.ts";
import {
  buildRegistry,
  createGate,
  type EvidenceReader,
  type GateConfig,
  type TaskRegistry,
} from "../gate/gate.ts";
import {
  type DoneCheck,
  MAX_PLAN_STEPS,
  nextRunnable,
  type Plan,
  plannerFamilies,
  planTaskEntries,
  type Step,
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

/** Maximum concurrent steps per round (`runPlan` and `--parallel`): matches `MAX_PLAN_STEPS`. */
export const MAX_PARALLEL = MAX_PLAN_STEPS;

/** `runPlan`'s dependencies. */
export interface RunDeps {
  readonly agent: StepAgent;
  readonly gate: StepGate;
  /** The most rounds (waves of up to `parallel` ready steps) the run may take. A positive integer. */
  readonly maxRounds: number;
  /**
   * Maximum ready steps to run concurrently in each round. A positive integer up to
   * `MAX_PARALLEL` (default 1: one step per round, sequential).
   */
  readonly parallel?: number;
  /**
   * Every run-directory path (relative, as the agent writes it) the agent may write while
   * performing `stepId`, beyond the step's registered done-check files. With `parallel > 1` the
   * scheduler orders steps whose paths overlap, these included, as `parallel 1` would. Omitted:
   * the agent is taken to write only its step's registered files. `myco plan run` passes the
   * scripted agent's `writes[].to`. A throw, anything but a list of strings, or a string that is
   * not a safe relative path (every `/` segment must pass `isSafeId`: 1 to 128 characters from
   * `[A-Za-z0-9._-]`, led by a letter or digit, with no `..` anywhere; so no empty segment and no
   * leading or trailing `/`) makes the step overlap every other step (fail closed).
   * Unused with `parallel === 1`.
   */
  readonly writeTargets?: (stepId: string) => readonly string[];
  /**
   * The run every gate result must be about. When given, a result whose `request.runId`
   * differs is `uncertain` (GATE_RESULT_WRONG_RUN), like a result about another step.
   */
  readonly runId?: string;
  /**
   * Told about each round as it happens (#1311): `stepStarted` before the agent acts,
   * `roundDecided` with a frozen copy of the round's trace entry once the gate has decided it.
   * It only watches: a throw or a rejected promise from it is ignored, it is never awaited, and
   * it cannot change a verdict, an unlock, the outcome or the trace. Supported only with
   * `parallel === 1` (concurrent events come in a follow-up).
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

/**
 * Case-fold a relative evidence path the way a case-insensitive, normalising filesystem does
 * (matching `foldedName` in `cli.ts`), so `List.json` and `list.json` collide on every OS.
 */
function foldPath(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/** True when two case-folded relative paths are equal or one lies inside the other. */
function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Every relative evidence path the gate reads for `step`, case-folded: `stateFile`, every entry
 * of `family.stateFiles(spec, stateFile)` (including sealed seeds and multi-file snapshots), and
 * `family.sealedFixture(spec)?.file` when present. Returns `null` when a step's gate-read paths
 * cannot be determined (unknown family, missing `stateFile`, or an invalid spec on a family that
 * reads extra files), failing closed: such a step is treated as overlapping every other step.
 */
function stepGatePaths(step: Step): ReadonlySet<string> | null {
  const { doneCheck } = step;
  if (typeof doneCheck?.stateFile !== "string" || doneCheck.stateFile === "") return null;
  const family = FAMILIES.get(doneCheck.family);
  if (family === undefined) return null;
  const paths = new Set<string>([foldPath(doneCheck.stateFile)]);
  if (family.stateFiles !== undefined || family.sealedFixture !== undefined) {
    if (family.checkSpec(doneCheck.spec) !== undefined) return null;
    if (family.stateFiles !== undefined) {
      for (const file of family.stateFiles(doneCheck.spec, doneCheck.stateFile))
        paths.add(foldPath(file));
    }
    const fixture = family.sealedFixture?.(doneCheck.spec);
    if (fixture !== undefined) paths.add(foldPath(fixture.file));
  }
  return paths;
}

/** A `writeTargets` entry the scheduler can compare: a string of safe `/`-separated segments. */
function isSafeTarget(target: unknown): target is string {
  return typeof target === "string" && target.split("/").every((segment) => isSafeId(segment));
}

/**
 * Every run-directory path `step` touches, case-folded: its gate-read paths (`stepGatePaths`)
 * and every path `writeTargets` says its agent may write. `null` when the gate-read paths cannot
 * be determined.
 */
function stepPaths(step: Step, writeTargets: RunDeps["writeTargets"]): ReadonlySet<string> | null {
  const read = stepGatePaths(step);
  if (read === null || writeTargets === undefined) return read;
  let targets: unknown;
  try {
    targets = writeTargets(step.id);
  } catch {
    return null;
  }
  // A declaration that is not a list of safe relative paths fails closed, as an undeterminable
  // step. Safe is `isSafeRelative` in `agents.ts` (which imports this module, so it is restated
  // here): every `/` segment passes `isSafeId`, so no `./`, `..`, empty segment or trailing `/`.
  // Such a string could name a registered file without matching it as written (N1, #1405).
  if (!Array.isArray(targets) || !targets.every(isSafeTarget)) return null;
  const paths = new Set(read);
  for (const target of targets as string[]) paths.add(foldPath(target));
  return paths;
}

/**
 * Pick the next wave: up to `parallel` ready steps, walking every unverified step in the plan's
 * topological order (`validatePlan(plan).order`, the order `--parallel 1` runs them in). A ready
 * step joins the wave only when its paths (`stepPaths`) overlap no EARLIER unverified step's
 * paths, whether that earlier step is in this wave, deferred, or not ready yet. A step whose
 * paths cannot be determined overlaps every step. So two overlapping steps never share a wave,
 * and the later one in plan order never starts until the earlier one is verified: each step sees
 * the writes of overlapping steps exactly as at `--parallel 1` (all earlier ones, no later one).
 *
 * The first unverified step in plan order is always ready (its dependencies come before it) and
 * has nothing earlier to overlap, so a wave is never empty while `runnable` is not.
 */
function selectWave(
  unverified: readonly Step[],
  runnable: readonly Step[],
  parallel: number,
  writeTargets: RunDeps["writeTargets"],
): Step[] {
  if (parallel === 1 || runnable.length <= 1) return runnable.slice(0, 1);
  const ready = new Set(runnable.map((step) => step.id));
  const batch: Step[] = [];
  // The paths of every earlier unverified step; `heldAll` once one of them is undeterminable.
  const held: string[] = [];
  let heldAll = false;
  for (const step of unverified) {
    const paths = stepPaths(step, writeTargets);
    const blocked =
      heldAll ||
      (paths === null
        ? held.length > 0
        : [...paths].some((path) => held.some((seen) => pathsOverlap(path, seen))));
    if (!blocked && ready.has(step.id)) {
      batch.push(step);
      if (batch.length >= parallel) break;
    }
    if (paths === null) heldAll = true;
    else held.push(...paths);
  }
  return batch;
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

type StepOutcome =
  | {
      readonly kind: "decided";
      readonly stepId: string;
      readonly claim: string;
      readonly result: Decision;
    }
  | { readonly kind: "agent-failed"; readonly stepId: string }
  | { readonly kind: "harness-halt"; readonly stepId: string; readonly code: string };

/** Run one step (agent, then gate if the agent returned a report) without rejecting. */
async function runStep(step: Step, deps: RunDeps): Promise<StepOutcome> {
  let report: AgentReport;
  try {
    report = await deps.agent.performStep({ id: step.id, instruction: step.instruction });
  } catch (error) {
    // A harness fault is never an agent outcome (CLAUDE.md section 6); only its closed code
    // is kept. Anything else the agent threw is the agent's failure on this step.
    if (error instanceof PlanHarnessFault)
      return { kind: "harness-halt", stepId: step.id, code: error.code };
    return { kind: "agent-failed", stepId: step.id };
  }
  const claim = typeof report?.claim === "string" ? report.claim : "";
  const decided = await decide(deps.gate, step.id, claim, deps.runId);
  // A hand-built plan can skip parsePlan: a done-check that omits its sealed seed never
  // unlocks, whatever the gate adapter says (`seal.ts`).
  const result: Decision =
    missingSeedProblem(step.doneCheck.family, step.doneCheck.spec) === undefined
      ? decided
      : { verdict: "uncertain", accepted: false, reasonCodes: [DONE_CHECK_UNSEALED] };
  return { kind: "decided", stepId: step.id, claim, result };
}

/**
 * Run a validated plan to a typed outcome. Throws on an invalid plan, a `maxRounds` that is
 * not a positive integer, a `parallel` outside `1..MAX_PARALLEL`, or `observer` with
 * `parallel > 1` (caller bugs, never a run outcome). Each round runs up to `parallel` ready
 * steps chosen by `selectWave` (none overlapping an earlier unverified step in plan order),
 * concurrently, and waits for all steps in the wave to settle; any sibling
 * whose agent returned a report receives its real gate decision. A `PlanHarnessFault` takes
 * precedence over agent/gate failures in the same wave; otherwise the first non-unlocked step in
 * wave order sets the outcome. An agent that throws never goes to the gate, adds no trace entry,
 * and unlocks nothing.
 */
export async function runPlan(plan: Plan, deps: RunDeps): Promise<RunResult> {
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`runPlan: invalid plan (${valid.code}: ${valid.detail})`);
  if (!isPositiveInteger(deps.maxRounds))
    throw new Error("runPlan: maxRounds must be a positive integer");
  const parallel = deps.parallel ?? 1;
  if (!isPositiveInteger(parallel) || parallel > MAX_PARALLEL)
    throw new Error(`runPlan: parallel must be an integer between 1 and ${MAX_PARALLEL}`);
  if (parallel > 1 && deps.observer !== undefined)
    throw new Error("runPlan: observer is not supported with parallel > 1");
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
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
    if (runnable.length === 0)
      return finish({ kind: "NO_PROGRESS", remaining: remaining(verified) });
    if (round > deps.maxRounds)
      return finish({
        kind: "ROUND_LIMIT",
        maxRounds: deps.maxRounds,
        remaining: remaining(verified),
      });

    const unverified = valid.order
      .filter((id) => !verified.has(id))
      .map((id) => byId.get(id) as Step);
    const batch = selectWave(unverified, runnable, parallel, deps.writeTargets);
    const observer = deps.observer;
    if (observer !== undefined) {
      // Only reachable with parallel === 1 (`batch.length === 1`).
      const stepId = (batch[0] as Step).id;
      tell(() => observer.stepStarted(round, stepId));
    }

    const settled = await Promise.all(batch.map((step) => runStep(step, deps)));

    let harnessHalt: Extract<RunOutcome, { kind: "HARNESS_HALT" }> | undefined;
    let firstFailure:
      | Extract<RunOutcome, { kind: "AGENT_FAILED" | "STEP_REFUTED" | "STEP_UNCERTAIN" }>
      | undefined;

    for (const stepResult of settled) {
      if (stepResult.kind === "harness-halt") {
        if (harnessHalt === undefined)
          harnessHalt = {
            kind: "HARNESS_HALT",
            stepId: stepResult.stepId,
            code: stepResult.code,
          };
        continue;
      }
      if (stepResult.kind === "agent-failed") {
        if (firstFailure === undefined)
          firstFailure = { kind: "AGENT_FAILED", stepId: stepResult.stepId };
        continue;
      }
      results.set(stepResult.stepId, stepResult.result);
      const unlocked = verifiedSteps(results).has(stepResult.stepId);
      if (unlocked) order.push(stepResult.stepId);
      const decidedRound: RoundTrace = {
        round,
        stepId: stepResult.stepId,
        claim: stepResult.claim,
        verdict: stepResult.result.verdict,
        accepted: stepResult.result.accepted,
        reasonCodes: [...stepResult.result.reasonCodes],
        unlocked,
      };
      trace.push(decidedRound);
      if (observer !== undefined) {
        const seen = frozenRound(decidedRound);
        tell(() => observer.roundDecided(seen));
      }
      if (!unlocked && firstFailure === undefined)
        firstFailure =
          stepResult.result.verdict === "refuted"
            ? { kind: "STEP_REFUTED", stepId: stepResult.stepId }
            : { kind: "STEP_UNCERTAIN", stepId: stepResult.stepId };
    }

    if (harnessHalt !== undefined) return finish(harnessHalt);
    if (firstFailure !== undefined) return finish(firstFailure);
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
  /** Maximum ready steps to run concurrently per round (default 1). */
  readonly parallel?: number;
  /** As `RunDeps.writeTargets`. */
  readonly writeTargets?: RunDeps["writeTargets"];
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
    ...(deps.parallel === undefined ? {} : { parallel: deps.parallel }),
    ...(deps.writeTargets === undefined ? {} : { writeTargets: deps.writeTargets }),
    ...(deps.runId === undefined ? {} : { runId: deps.runId }),
  });
  return { approved: true, ...run };
}
