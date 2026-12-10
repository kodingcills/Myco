/**
 * Prompt-to-DAG planner, slice 1 (capability track V, #1224): the plan schema, its strict
 * parser, DAG validation and gated scheduling. No model call, no measurement.
 *
 * A `Plan` is a list of `Step`s. Every step carries a `doneCheck`, and a done-check is
 * expressed ONLY in the gate's own vocabulary: an oracle family id, the persisted-state file
 * and the family's spec, i.e. a gate `TaskEntry` without its id (the step's id becomes the
 * task id). Whether a done-check is decidable is answered by the gate itself
 * (`buildRegistry`, which runs the family's `checkSpec` and `checkStateFile`), never by a
 * second validator here, so the planner cannot drift from what the gate can check.
 *
 * Trust: a plan is model output. Parsing it fails closed (unknown fields, duplicate keys, a
 * missing or undecidable done-check, any wrong type refuse with a typed reason code; nothing
 * is coerced or defaulted). A parsed plan's done-checks are proposals: turning them into the
 * operator's gate registry (`planTaskEntries` -> `buildRegistry`) is an operator step, and the
 * gate's split stays as it is (the agent being gated never sends or sees the spec). Who
 * reviews a model-proposed spec before it is registered is out of scope for this slice.
 *
 * Scheduling: a step is runnable only when every dependency has a `verified` gate verdict.
 * "Done" claims, `refuted` and `uncertain` verdicts unlock nothing (`verifiedSteps`).
 */
import type { GateResult } from "../gate/api.ts";
import { isSafeId } from "../gate/api.ts";
import { FAMILIES, type OracleFamily } from "../gate/families.ts";
import { buildRegistry, type TaskEntry } from "../gate/gate.ts";
import { missingSeedProblem } from "./seal.ts";

/** The schema id a plan must carry, exactly. */
export const PLAN_SCHEMA = "myco.planner.plan/1";

/** At most this many steps per plan (a bound on model output, not a tuning knob). */
export const MAX_PLAN_STEPS = 64;

/**
 * The done-check kinds (gate oracle families) a plan may use. Every entry must be a family the
 * gate registers (`FAMILIES`); `test/planner/plan.test.ts` enumerates both sets so a kind added
 * here without a gate family fails. Slice 1 allowed the store and single-document Calc
 * families (orch-v1's part family is `calc-record-edit`). Slice 4 adds the gate families that
 * decide office work from saved files alone, with no VM: `osworld-instruction` (the live
 * fail-closed decision, version 3, so a step it answers `uncertain` unlocks nothing) and
 * `cross-app-steps` (its step snapshots and sealed notice). `libreoffice-profile` stays out.
 * Widening this list is a deliberate change, never implicit when the gate gains a family.
 */
export const PLANNER_DONE_CHECK_KINDS = [
  "todo-items",
  "calc-record-edit",
  "calc-multi-step",
  "osworld-instruction",
  "cross-app-steps",
] as const;

export type DoneCheckKind = (typeof PLANNER_DONE_CHECK_KINDS)[number];

/**
 * A step's done condition: the gate's `TaskEntry` fields that say what "done" means and where
 * the persisted state is, with `family` narrowed to the planner's allowed kinds.
 */
export type DoneCheck = Pick<TaskEntry, "stateFile" | "spec"> & { readonly family: DoneCheckKind };

export interface Step {
  /** A gate-safe id (`isSafeId`): it becomes the step's gate task id. */
  readonly id: string;
  /** What the worker is asked to do. Never read by the gate. */
  readonly instruction: string;
  /** Ids of the steps that must be gate-verified before this one may run. */
  readonly dependsOn: readonly string[];
  readonly doneCheck: DoneCheck;
}

export interface Plan {
  readonly schema: typeof PLAN_SCHEMA;
  readonly steps: readonly Step[];
}

// ---------------------------------------------------------------------------
// parsePlan
// ---------------------------------------------------------------------------

export const PARSE_REASON_CODES = [
  /** The text is not JSON. */
  "PLAN_MALFORMED_JSON",
  /** Some object in the text repeats a key (JSON.parse would silently keep the last). */
  "PLAN_DUPLICATE_KEY",
  /** The top level is not an object, or `steps` is not an array of objects. */
  "PLAN_SHAPE_INVALID",
  /** `schema` is absent or is not `PLAN_SCHEMA`. */
  "PLAN_UNSUPPORTED_SCHEMA",
  /** More than `MAX_PLAN_STEPS` steps. */
  "PLAN_TOO_LARGE",
  /** A plan, step or done-check carries a field this schema does not define. */
  "PLAN_UNKNOWN_FIELD",
  /** A step has no `doneCheck`. */
  "STEP_MISSING_DONE_CHECK",
  /** A step's `id`, `instruction` or `dependsOn` is absent or has the wrong form. */
  "STEP_FIELD_INVALID",
  /** A done-check names a kind that is not a planner-allowed gate family. */
  "DONE_CHECK_UNKNOWN_KIND",
  /** A done-check the gate cannot decide: its `buildRegistry` refuses the entry. */
  "DONE_CHECK_UNDECIDABLE",
] as const;

export type ParseReasonCode = (typeof PARSE_REASON_CODES)[number];

export interface PlanRefusal<Code extends string> {
  readonly ok: false;
  readonly code: Code;
  /** Where in the plan (e.g. `steps[1].doneCheck`); empty for the whole text. */
  readonly at: string;
  readonly detail: string;
}

export type ParseResult = { readonly ok: true; readonly plan: Plan } | PlanRefusal<ParseReasonCode>;

const PLAN_FIELDS = new Set(["schema", "steps"]);
const STEP_FIELDS = new Set(["id", "instruction", "dependsOn", "doneCheck"]);
const DONE_CHECK_FIELDS = new Set(["family", "stateFile", "spec"]);

class Refused extends Error {
  constructor(
    readonly code: ParseReasonCode,
    readonly at: string,
    readonly detail: string,
  ) {
    super(detail);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, at: string): void {
  const extra = Object.keys(value)
    .filter((key) => !allowed.has(key))
    .sort();
  if (extra.length > 0)
    throw new Refused("PLAN_UNKNOWN_FIELD", at, `unknown field(s): ${extra.join(", ")}`);
}

/** One open container while scanning for duplicate keys. */
interface KeyFrame {
  /** The keys seen so far in an object; null for an array. */
  readonly keys: Set<string> | null;
  /** Where the container is, in `at` notation (`steps[1].doneCheck`); empty for the top level. */
  readonly path: string;
  /** Arrays: the index of the current element. */
  index: number;
  /** Objects: the last key read, whose value comes next. */
  key: string | undefined;
}

function joinPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}

/**
 * The first repeated key in `text` (which must already be valid JSON), with where it is in
 * `at` notation (`steps[0].dependsOn`), or undefined when no object repeats a key. Keys are
 * compared after JSON string decoding, so `"a"` and `"a"` collide. `JSON.parse` would
 * silently keep the last copy, which is a coercion; every strict reader here refuses instead.
 */
export function duplicateKeyIn(
  text: string,
): { readonly at: string; readonly key: string } | undefined {
  const stack: KeyFrame[] = [];
  let expectKey = false;
  const childPath = (): string => {
    const top = stack[stack.length - 1];
    if (top === undefined) return "";
    if (top.keys === null) return `${top.path}[${top.index}]`;
    return joinPath(top.path, top.key ?? "");
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top?.keys) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return { at: joinPath(top.path, key), key };
        top.keys.add(key);
        top.key = key;
      }
      expectKey = false;
      i = j + 1;
      continue;
    }
    if (ch === "{") {
      stack.push({ keys: new Set(), path: childPath(), index: 0, key: undefined });
      expectKey = true;
    } else if (ch === "[") {
      stack.push({ keys: null, path: childPath(), index: 0, key: undefined });
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.keys) expectKey = true;
      else if (top) top.index += 1;
    }
    i += 1;
  }
  return undefined;
}

/** Throw PLAN_DUPLICATE_KEY, naming where, if any object in `text` repeats a key. */
function rejectDuplicateKeys(text: string): void {
  const duplicate = duplicateKeyIn(text);
  if (duplicate !== undefined)
    throw new Refused(
      "PLAN_DUPLICATE_KEY",
      duplicate.at,
      `key ${JSON.stringify(duplicate.key)} appears twice`,
    );
}

/**
 * The gate families the planner may use: the allowed kinds, looked up in the gate's map. The
 * one copy, shared by parsing (decidability) and approval (the operator's registry).
 */
export function plannerFamilies(): ReadonlyMap<string, OracleFamily> {
  const out = new Map<string, OracleFamily>();
  for (const kind of PLANNER_DONE_CHECK_KINDS) {
    const family = FAMILIES.get(kind);
    if (family) out.set(kind, family);
  }
  return out;
}

function isDoneCheckKind(value: unknown): value is DoneCheckKind {
  return (PLANNER_DONE_CHECK_KINDS as readonly unknown[]).includes(value);
}

function parseDoneCheck(raw: unknown, stepId: string, at: string): DoneCheck {
  if (!isPlainObject(raw))
    throw new Refused("DONE_CHECK_UNDECIDABLE", at, "doneCheck must be an object");
  rejectUnknown(raw, DONE_CHECK_FIELDS, at);
  const { family, stateFile, spec } = raw;
  if (!isDoneCheckKind(family) || !FAMILIES.has(family))
    throw new Refused(
      "DONE_CHECK_UNKNOWN_KIND",
      `${at}.family`,
      `family must be one of ${PLANNER_DONE_CHECK_KINDS.join(", ")}`,
    );
  if (typeof stateFile !== "string")
    throw new Refused("DONE_CHECK_UNDECIDABLE", `${at}.stateFile`, "stateFile must be a string");
  if (!("spec" in raw))
    throw new Refused("DONE_CHECK_UNDECIDABLE", `${at}.spec`, "spec is required");
  // The gate decides decidability: the same registry build the operator's gate runs.
  try {
    buildRegistry([{ id: stepId, family, stateFile, spec }], plannerFamilies());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Refused("DONE_CHECK_UNDECIDABLE", at, message);
  }
  // The one planner-side rule (outer-loop ruling, slice 4 round 2): see `seal.ts`.
  const unsealed = missingSeedProblem(family, spec);
  if (unsealed !== undefined) throw new Refused("DONE_CHECK_UNDECIDABLE", `${at}.spec`, unsealed);
  return { family, stateFile, spec: structuredClone(spec) };
}

function parseStep(raw: unknown, index: number): Step {
  const at = `steps[${index}]`;
  if (!isPlainObject(raw)) throw new Refused("PLAN_SHAPE_INVALID", at, "a step must be an object");
  rejectUnknown(raw, STEP_FIELDS, at);
  const { id, instruction, dependsOn } = raw;
  if (typeof id !== "string" || !isSafeId(id))
    throw new Refused(
      "STEP_FIELD_INVALID",
      `${at}.id`,
      "id must match [A-Za-z0-9._-] and start with a letter or digit",
    );
  if (typeof instruction !== "string" || instruction.trim() === "")
    throw new Refused(
      "STEP_FIELD_INVALID",
      `${at}.instruction`,
      "instruction must be a non-empty string",
    );
  if (!Array.isArray(dependsOn) || !dependsOn.every((dep) => typeof dep === "string"))
    throw new Refused(
      "STEP_FIELD_INVALID",
      `${at}.dependsOn`,
      "dependsOn must be an array of step ids",
    );
  if (new Set(dependsOn).size !== dependsOn.length)
    throw new Refused("STEP_FIELD_INVALID", `${at}.dependsOn`, "dependsOn repeats a step id");
  if (!("doneCheck" in raw) || raw.doneCheck === undefined || raw.doneCheck === null)
    throw new Refused("STEP_MISSING_DONE_CHECK", `${at}.doneCheck`, "every step needs a doneCheck");
  const doneCheck = parseDoneCheck(raw.doneCheck, id, `${at}.doneCheck`);
  return { id, instruction, dependsOn: [...(dependsOn as string[])], doneCheck };
}

/**
 * Parse a plan from the JSON text a model emits. Fails closed with a typed reason code; never
 * coerces, defaults or drops anything. A parsed plan is not yet validated as a DAG
 * (`validatePlan`).
 */
export function parsePlan(json: string): ParseResult {
  try {
    if (typeof json !== "string")
      throw new Refused("PLAN_MALFORMED_JSON", "", "the plan must be JSON text");
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      throw new Refused("PLAN_MALFORMED_JSON", "", "the plan is not valid JSON");
    }
    rejectDuplicateKeys(json);
    if (!isPlainObject(raw))
      throw new Refused("PLAN_SHAPE_INVALID", "", "the plan must be a JSON object");
    rejectUnknown(raw, PLAN_FIELDS, "");
    if (raw.schema !== PLAN_SCHEMA)
      throw new Refused("PLAN_UNSUPPORTED_SCHEMA", "schema", `schema must be "${PLAN_SCHEMA}"`);
    if (!Array.isArray(raw.steps))
      throw new Refused("PLAN_SHAPE_INVALID", "steps", "steps must be an array");
    if (raw.steps.length > MAX_PLAN_STEPS)
      throw new Refused("PLAN_TOO_LARGE", "steps", `at most ${MAX_PLAN_STEPS} steps`);
    const steps = raw.steps.map((step, index) => parseStep(step, index));
    return { ok: true, plan: { schema: PLAN_SCHEMA, steps } };
  } catch (error) {
    if (error instanceof Refused)
      return { ok: false, code: error.code, at: error.at, detail: error.detail };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// validatePlan
// ---------------------------------------------------------------------------

export const VALIDATE_REASON_CODES = [
  "PLAN_EMPTY",
  "DUPLICATE_STEP_ID",
  "UNKNOWN_DEPENDENCY",
  "DEPENDENCY_CYCLE",
] as const;

export type ValidateReasonCode = (typeof VALIDATE_REASON_CODES)[number];

export type ValidateResult =
  | { readonly ok: true; readonly order: readonly string[] }
  | (PlanRefusal<ValidateReasonCode> & {
      /** DEPENDENCY_CYCLE only: the cycle's members in dependency order, smallest id first. */
      readonly cycle?: readonly string[];
    });

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Find one cycle among `remaining` (steps Kahn's algorithm could not order, so every one has
 * an unordered dependency). Deterministic: start at the smallest id, always follow the
 * smallest remaining dependency; the first repeat closes the cycle. Returned rotated so the
 * smallest member comes first, in dependency order (each member depends on the next; the
 * last depends on the first).
 */
function findCycle(remaining: ReadonlySet<string>, deps: ReadonlyMap<string, readonly string[]>) {
  const start = [...remaining].sort(compareIds)[0] as string;
  const path: string[] = [];
  const seenAt = new Map<string, number>();
  let node = start;
  while (!seenAt.has(node)) {
    seenAt.set(node, path.length);
    path.push(node);
    const next = (deps.get(node) ?? []).filter((dep) => remaining.has(dep)).sort(compareIds)[0];
    // Unreachable: every remaining node has a remaining dependency.
    if (next === undefined)
      throw new Error("findCycle: a remaining step has no remaining dependency");
    node = next;
  }
  const cycle = path.slice(seenAt.get(node));
  const smallest = cycle.indexOf([...cycle].sort(compareIds)[0] as string);
  return [...cycle.slice(smallest), ...cycle.slice(0, smallest)];
}

/**
 * Validate a plan as a DAG and return its deterministic topological order.
 *
 * Refuses, in this order: an empty plan (PLAN_EMPTY), a repeated step id (DUPLICATE_STEP_ID),
 * a dependency on an id no step has (UNKNOWN_DEPENDENCY), a cycle (DEPENDENCY_CYCLE, with the
 * cycle's members named; a step depending on itself is a cycle of one).
 *
 * Order: Kahn's algorithm, where among the steps whose dependencies are all ordered the one
 * with the smallest id (JavaScript string order, i.e. UTF-16 code units) goes next. The
 * order depends only on the ids and edges, never on the order steps appear in the plan.
 */
export function validatePlan(plan: Plan): ValidateResult {
  const steps = plan.steps;
  if (steps.length === 0)
    return { ok: false, code: "PLAN_EMPTY", at: "steps", detail: "the plan has no steps" };
  const deps = new Map<string, readonly string[]>();
  for (const [index, step] of steps.entries()) {
    if (deps.has(step.id))
      return {
        ok: false,
        code: "DUPLICATE_STEP_ID",
        at: `steps[${index}].id`,
        detail: `step id ${JSON.stringify(step.id)} appears more than once`,
      };
    deps.set(step.id, step.dependsOn);
  }
  for (const [index, step] of steps.entries()) {
    const unknown = step.dependsOn.find((dep) => !deps.has(dep));
    if (unknown !== undefined)
      return {
        ok: false,
        code: "UNKNOWN_DEPENDENCY",
        at: `steps[${index}].dependsOn`,
        detail: `step ${JSON.stringify(step.id)} depends on unknown step ${JSON.stringify(unknown)}`,
      };
  }
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id, stepDeps] of deps) {
    pending.set(id, stepDeps.length);
    for (const dep of stepDeps) dependents.set(dep, [...(dependents.get(dep) ?? []), id]);
  }
  const ready = [...deps.keys()].filter((id) => pending.get(id) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort(compareIds);
    const id = ready.shift() as string;
    order.push(id);
    for (const child of dependents.get(id) ?? []) {
      const left = (pending.get(child) as number) - 1;
      pending.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  if (order.length !== deps.size) {
    const ordered = new Set(order);
    const remaining = new Set([...deps.keys()].filter((id) => !ordered.has(id)));
    const cycle = findCycle(remaining, deps);
    return {
      ok: false,
      code: "DEPENDENCY_CYCLE",
      at: "steps",
      detail: `dependency cycle: ${[...cycle, cycle[0]].join(" -> ")}`,
      cycle,
    };
  }
  return { ok: true, order };
}

// ---------------------------------------------------------------------------
// Gated scheduling
// ---------------------------------------------------------------------------

/**
 * The step ids whose latest gate result is `verified` (and so `accepted`). A step that only
 * claims done, or whose verdict is `refuted` or `uncertain`, is not in the set.
 */
export function verifiedSteps(
  results: ReadonlyMap<string, Pick<GateResult, "verdict" | "accepted">>,
): Set<string> {
  const out = new Set<string>();
  for (const [id, result] of results)
    if (result.verdict === "verified" && result.accepted === true) out.add(id);
  return out;
}

/**
 * The steps that may run now: not yet verified, and every dependency in `verified` (steps
 * with a `verified` gate verdict; build it with `verifiedSteps`). A step whose dependency is
 * not verified is never runnable, whatever was claimed. Returned in the plan's topological
 * order. Throws on an invalid plan or a `verified` id the plan does not have (fail closed:
 * a verdict for an unknown step is a caller bug, never silently ignored).
 */
export function nextRunnable(plan: Plan, verified: ReadonlySet<string>): Step[] {
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`nextRunnable: invalid plan (${valid.code}: ${valid.detail})`);
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
  for (const id of verified)
    if (!byId.has(id))
      throw new Error(`nextRunnable: verified id ${JSON.stringify(id)} is not a step`);
  return valid.order
    .map((id) => byId.get(id) as Step)
    .filter((step) => !verified.has(step.id) && step.dependsOn.every((dep) => verified.has(dep)));
}

/** The plan's done-checks as gate task entries (step id = task id), for the operator's registry. */
export function planTaskEntries(plan: Plan): TaskEntry[] {
  return plan.steps.map((step) => ({
    id: step.id,
    family: step.doneCheck.family,
    stateFile: step.doneCheck.stateFile,
    spec: structuredClone(step.doneCheck.spec),
  }));
}
