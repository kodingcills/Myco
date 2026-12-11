/**
 * Reads a `myco.planner.plan/1` file for display, and the `myco.planner.recording/1` file that
 * names the goal it was recorded for.
 *
 * The repo's own parser (`src/planner/plan.ts`, `parsePlan` / `validatePlan`) cannot be bundled
 * into the browser: it decides each done-check by building the gate's registry, which pulls in
 * `node:fs`, `node:crypto` and `node:path`. So this reader checks only what the screen renders
 * (the step fields, unknown fields, unique ids, known dependencies, no cycle) and fails closed
 * on everything else it sees. It does not decide whether a done-check is decidable: that is the
 * gate's job, and `myco plan run` still runs the full parser before anything is approved.
 */

export const PLAN_SCHEMA = "myco.planner.plan/1";
export const RECORDING_SCHEMA = "myco.planner.recording/1";

export interface PlanDoneCheck {
  readonly family: string;
  readonly stateFile: string;
  readonly spec: unknown;
}

export interface PlanStep {
  readonly id: string;
  readonly instruction: string;
  readonly dependsOn: readonly string[];
  readonly doneCheck: PlanDoneCheck;
}

export interface PlanGraph {
  readonly steps: readonly PlanStep[];
  /** Column of each step: 0 for a step with no dependency, else one past its deepest dependency. */
  readonly layer: ReadonlyMap<string, number>;
  /** Every dependency as `[from, to]`, in step order then dependency order. */
  readonly edges: readonly (readonly [string, string])[];
}

export type PlanRead = { readonly ok: true; readonly plan: PlanGraph } | PlanProblem;
export interface PlanProblem {
  readonly ok: false;
  readonly problem: string;
}

const PLAN_FIELDS = new Set(["schema", "steps"]);
const STEP_FIELDS = new Set(["id", "instruction", "dependsOn", "doneCheck"]);
const DONE_CHECK_FIELDS = new Set(["family", "stateFile", "spec"]);

class Refused extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, at: string) {
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length > 0)
    throw new Refused(`${at || "The plan"} has unknown field(s): ${extra.sort().join(", ")}`);
}

function readStep(raw: unknown, index: number): PlanStep {
  const at = `steps[${index}]`;
  if (!isObject(raw)) throw new Refused(`${at} must be an object`);
  rejectUnknown(raw, STEP_FIELDS, at);
  const { id, instruction, dependsOn, doneCheck } = raw;
  if (typeof id !== "string" || id === "") throw new Refused(`${at}.id must be a step id`);
  if (typeof instruction !== "string" || instruction.trim() === "")
    throw new Refused(`${at}.instruction must be a non-empty string`);
  if (!Array.isArray(dependsOn) || !dependsOn.every((dep) => typeof dep === "string"))
    throw new Refused(`${at}.dependsOn must be a list of step ids`);
  if (new Set(dependsOn).size !== dependsOn.length)
    throw new Refused(`${at}.dependsOn repeats a step id`);
  if (doneCheck === undefined || doneCheck === null)
    throw new Refused(`${at}.doneCheck is missing: every step needs a done-check`);
  if (!isObject(doneCheck)) throw new Refused(`${at}.doneCheck must be an object`);
  rejectUnknown(doneCheck, DONE_CHECK_FIELDS, `${at}.doneCheck`);
  const { family, stateFile } = doneCheck;
  if (typeof family !== "string" || family === "")
    throw new Refused(`${at}.doneCheck.family must name a check`);
  if (typeof stateFile !== "string" || stateFile === "")
    throw new Refused(`${at}.doneCheck.stateFile must name a file`);
  if (!("spec" in doneCheck)) throw new Refused(`${at}.doneCheck.spec is missing`);
  return {
    id,
    instruction,
    dependsOn: [...(dependsOn as string[])],
    doneCheck: { family, stateFile, spec: doneCheck.spec },
  };
}

function layers(steps: readonly PlanStep[]): Map<string, number> {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const layer = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const known = layer.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) throw new Refused("The steps depend on each other in a cycle");
    visiting.add(id);
    const step = byId.get(id)!;
    const depth = step.dependsOn.reduce((max, dep) => Math.max(max, visit(dep) + 1), 0);
    visiting.delete(id);
    layer.set(id, depth);
    return depth;
  };
  for (const step of steps) visit(step.id);
  return layer;
}

/** Reads plan text for display. `undefined` means no plan file was found. */
export function readPlan(text: string | undefined): PlanRead {
  if (text === undefined) return { ok: false, problem: "No recorded plan was found" };
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Refused("The plan is not valid JSON");
    }
    if (!isObject(raw)) throw new Refused("The plan must be a JSON object");
    rejectUnknown(raw, PLAN_FIELDS, "");
    if (raw.schema !== PLAN_SCHEMA) throw new Refused(`The plan's schema must be ${PLAN_SCHEMA}`);
    if (!Array.isArray(raw.steps) || raw.steps.length === 0)
      throw new Refused("The plan must list at least one step");
    const steps = raw.steps.map((step, index) => readStep(step, index));
    const ids = new Set<string>();
    for (const [index, step] of steps.entries()) {
      if (ids.has(step.id)) throw new Refused(`steps[${index}].id repeats ${step.id}`);
      ids.add(step.id);
    }
    for (const [index, step] of steps.entries()) {
      for (const dep of step.dependsOn) {
        if (!ids.has(dep))
          throw new Refused(`steps[${index}].dependsOn names an unknown step: ${dep}`);
        if (dep === step.id) throw new Refused(`steps[${index}] depends on itself`);
      }
    }
    const edges = steps.flatMap((step) => step.dependsOn.map((dep) => [dep, step.id] as const));
    return { ok: true, plan: { steps, layer: layers(steps), edges } };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.message };
    throw error;
  }
}

/** The goal a `myco.planner.recording/1` file was recorded for, or why it cannot be read. */
export function readRecordedGoal(
  text: string | undefined,
): { readonly ok: true; readonly goal: string } | PlanProblem {
  if (text === undefined) return { ok: false, problem: "No recorded goal was found" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problem: "The recorded goal file is not valid JSON" };
  }
  if (!isObject(raw) || raw.schema !== RECORDING_SCHEMA)
    return { ok: false, problem: `The recorded goal file must be a ${RECORDING_SCHEMA} file` };
  if (typeof raw.goal !== "string" || raw.goal.trim() === "")
    return { ok: false, problem: "The recorded goal file has no goal" };
  return { ok: true, goal: raw.goal };
}

/** The done-check as one sentence, read straight from the plan file. */
export function doneCheckText(check: PlanDoneCheck): string {
  return `Done when ${check.family} checks ${check.stateFile} for ${JSON.stringify(check.spec)}`;
}
