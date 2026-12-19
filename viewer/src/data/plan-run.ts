/**
 * Reads a `myco.planner.run-trace/1` document (the trace `myco plan run` writes, see
 * `docs/planner/plan-run.md`, "The trace") and matches its rounds to a plan's steps, so the
 * `#/plan` screen can show each step's recorded verdict.
 *
 * The reader fails closed. Anything it does not recognise, any round about a step the plan does
 * not have, a step decided twice, or a round that disagrees with itself (for example `unlocked`
 * on a refuted round, or a `verified` list that is not exactly the unlocked rounds) refuses the
 * whole trace, and the screen shows no verdict at all. So does an `ALL_VERIFIED` trace that never
 * ran one of the plan's steps: it was written for another plan. A step is shown as verified only when its
 * round says `verified`, `accepted` and `unlocked`, and the trace lists it as verified: the same
 * rule the runner applies (`verifiedSteps` in `src/planner/plan.ts`).
 */
import type { PlanGraph } from "./plan.ts";
import { planCodeLabel } from "./plan-codes.ts";

export const RUN_TRACE_SCHEMA = "myco.planner.run-trace/1";

/** The gate's verdicts, exactly as the trace spells them (`GateVerdict` in `src/gate/api.ts`). */
export const TRACE_VERDICTS = ["verified", "refuted", "uncertain"] as const;
export type TraceVerdict = (typeof TRACE_VERDICTS)[number];

/** One decided step, read from its round in the trace. */
export interface StepVerdict {
  readonly round: number;
  readonly verdict: TraceVerdict;
  readonly accepted: boolean;
  /** True only for a verified, accepted round about this step: the step was done. */
  readonly unlocked: boolean;
  readonly reasonCodes: readonly string[];
}

export interface PlanRun {
  readonly runId: string;
  /** The trace's exit name, for example `ALL_VERIFIED`. */
  readonly exitName: string;
  readonly exitCode: number;
  /** Each step the run decided. A plan step absent here was never reached. */
  readonly verdicts: ReadonlyMap<string, StepVerdict>;
}

export type PlanRunRead =
  | { readonly ok: true; readonly run: PlanRun }
  | { readonly ok: false; readonly problem: string };

const TRACE_FIELDS = new Set([
  "schema",
  "runId",
  "source",
  "approval",
  "agent",
  "exit",
  "outcome",
  "refusal",
  "verified",
  "rounds",
]);
const ROUND_FIELDS = new Set([
  "round",
  "stepId",
  "claim",
  "verdict",
  "accepted",
  "reasonCodes",
  "unlocked",
]);

class Refused extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, at: string) {
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length > 0) throw new Refused(`${at} has unknown field(s): ${extra.sort().join(", ")}`);
}

interface Round extends StepVerdict {
  readonly stepId: string;
}

function readRound(raw: unknown, index: number): Round {
  const at = `rounds[${index}]`;
  if (!isObject(raw)) throw new Refused(`${at} must be an object`);
  rejectUnknown(raw, ROUND_FIELDS, at);
  const { round, stepId, claim, verdict, accepted, reasonCodes, unlocked } = raw;
  if (round !== index + 1) throw new Refused(`${at}.round must be ${index + 1}`);
  if (typeof stepId !== "string" || stepId === "")
    throw new Refused(`${at}.stepId must be a step id`);
  if (typeof claim !== "string") throw new Refused(`${at}.claim must be a string`);
  if (typeof verdict !== "string" || !(TRACE_VERDICTS as readonly string[]).includes(verdict))
    throw new Refused(`${at}.verdict must be one of ${TRACE_VERDICTS.join(", ")}`);
  if (typeof accepted !== "boolean") throw new Refused(`${at}.accepted must be true or false`);
  if (typeof unlocked !== "boolean") throw new Refused(`${at}.unlocked must be true or false`);
  if (!isStringList(reasonCodes)) throw new Refused(`${at}.reasonCodes must be a list of codes`);
  if (unlocked !== (verdict === "verified" && accepted))
    throw new Refused(
      `${at}.unlocked must be true exactly when the verdict is verified and accepted`,
    );
  return {
    round,
    stepId,
    verdict: verdict as TraceVerdict,
    accepted,
    unlocked,
    reasonCodes: [...reasonCodes],
  };
}

/**
 * Reads run-trace text against the plan it is shown with. `undefined` means no trace file was
 * found. On any problem the result carries no verdicts.
 */
export function readPlanRun(text: string | undefined, plan: PlanGraph): PlanRunRead {
  if (text === undefined) return { ok: false, problem: "No recorded run was found" };
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Refused("The run trace is not valid JSON");
    }
    if (!isObject(raw)) throw new Refused("The run trace must be a JSON object");
    rejectUnknown(raw, TRACE_FIELDS, "The run trace");
    if (raw.schema !== RUN_TRACE_SCHEMA)
      throw new Refused(`The run trace's schema must be ${RUN_TRACE_SCHEMA}`);
    const { runId, exit, verified, rounds } = raw;
    if (typeof runId !== "string" || runId === "") throw new Refused("The run trace has no run id");
    if (!isObject(exit) || typeof exit.name !== "string" || !Number.isInteger(exit.code))
      throw new Refused("The run trace's exit must have a code and a name");
    if (!isStringList(verified)) throw new Refused("The run trace's verified list is malformed");
    if (!Array.isArray(rounds)) throw new Refused("The run trace's rounds must be a list");

    const steps = new Map(plan.steps.map((step) => [step.id, step]));
    const verdicts = new Map<string, StepVerdict>();
    const unlockedSoFar = new Set<string>();
    for (const [index, entry] of rounds.entries()) {
      const { stepId, ...verdict } = readRound(entry, index);
      const step = steps.get(stepId);
      if (step === undefined)
        throw new Refused(
          `The run trace does not match this plan: rounds[${index}] names step ${stepId}, which the plan does not have`,
        );
      if (verdicts.has(stepId))
        throw new Refused(`The run trace decides step ${stepId} more than once`);
      const waiting = step.dependsOn.filter((dep) => !unlockedSoFar.has(dep));
      if (waiting.length > 0)
        throw new Refused(
          `The run trace does not match this plan: step ${stepId} ran before ${waiting.join(", ")} was verified`,
        );
      verdicts.set(stepId, verdict);
      if (verdict.unlocked) unlockedSoFar.add(stepId);
    }
    const unlockedOrder = [...verdicts].filter(([, v]) => v.unlocked).map(([id]) => id);
    if (
      verified.length !== unlockedOrder.length ||
      verified.some((id, index) => id !== unlockedOrder[index])
    )
      throw new Refused("The run trace's verified list does not match its rounds");
    // A run ends ALL_VERIFIED only when every step of its own plan is verified (`run.ts`), so a
    // finished trace that leaves any of this plan's steps unverified was written for another plan.
    if (exit.name === "ALL_VERIFIED") {
      const missing = plan.steps.map((step) => step.id).filter((id) => !verified.includes(id));
      if (missing.length > 0)
        throw new Refused(
          `The run trace does not match this plan: it verified every step of its own plan but never ran ${missing.join(", ")}`,
        );
    }
    return {
      ok: true,
      run: { runId, exitName: exit.name, exitCode: exit.code as number, verdicts },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.message };
    throw error;
  }
}

/** One mapped gate reason code: plain label for visible text, raw code for `title`. */
export interface VerdictReason {
  readonly code: string;
  readonly label: string;
}

/** How a step's recorded verdict is shown: the badge word and the sentence under it. */
export interface VerdictDisplay {
  /** `Verified` only for an unlocked round; never for anything else. */
  readonly label: "Verified" | "Refuted" | "Uncertain" | "Not accepted" | "No verdict";
  readonly detail: string;
  readonly prefix: string;
  readonly reasons: readonly VerdictReason[];
}

export function verdictDisplay(verdict: StepVerdict | undefined): VerdictDisplay {
  if (verdict === undefined) {
    const detail = "The recorded run never reached this step";
    return { label: "No verdict", detail, prefix: detail, reasons: [] };
  }
  const reasons = verdict.reasonCodes.map((code) => ({ code, label: planCodeLabel(code) }));
  const suffix = reasons.length > 0 ? ` — ${reasons.map((r) => r.label).join(" · ")}` : "";
  const at = `Round ${verdict.round}, gate verdict ${verdict.verdict}`;
  if (verdict.unlocked) return { label: "Verified", detail: `${at}${suffix}`, prefix: at, reasons };
  if (verdict.verdict === "refuted")
    return { label: "Refuted", detail: `${at}${suffix}`, prefix: at, reasons };
  if (verdict.verdict === "uncertain")
    return { label: "Uncertain", detail: `${at}${suffix}`, prefix: at, reasons };
  const prefix = `${at}, not accepted`;
  return { label: "Not accepted", detail: `${prefix}${suffix}`, prefix, reasons };
}
