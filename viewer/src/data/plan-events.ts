/**
 * Reads the events file a running `myco plan run --events <file>` writes (#1311 part A,
 * `src/planner/events.ts`, format `myco.planner.run-events/1`) against the plan it is shown
 * with, so `#/plan` can follow the run live (#1311 part B).
 *
 * The reader sees only what has been written so far. It reads whole lines only: a last line with
 * no newline yet is still being written and is held back, never guessed at. Everything else
 * fails closed, as the trace reader does (`plan-run.ts`): a line that is not JSON, a gap in
 * `seq` (a dropped event), a line about another run, a kind or field it does not know, a step
 * the plan does not have, a verdict that disagrees with itself, a step decided before it was
 * started, anything after `run-ended`, or a `run-ended` that disagrees with the rounds (its
 * `verified` list, ALL_VERIFIED, the step a STEP_REFUTED or STEP_UNCERTAIN names, an exit name
 * or code `myco plan run` never ends with, an outcome of another kind) refuses
 * the whole file, and the screen shows no step status at all.
 *
 * A step is shown as verified only when its `step-decided` line says `verified`, `accepted` and
 * `unlocked`: the runner's own rule (`verifiedSteps` in `src/planner/plan.ts`). Nothing is
 * shown for a step before its event is in the file.
 */
import type { PlanGraph } from "./plan.ts";
import { type StepVerdict, TRACE_VERDICTS, type TraceVerdict } from "./plan-run.ts";

export const RUN_EVENTS_SCHEMA = "myco.planner.run-events/1";

/** Where one step of the run stands, from the events written so far. */
export type LiveStep =
  | { readonly kind: "pending" }
  | { readonly kind: "running"; readonly round: number }
  | { readonly kind: "decided"; readonly verdict: StepVerdict };

export interface LiveEnd {
  /** The exit name, for example `ALL_VERIFIED` or `STEP_REFUTED`. */
  readonly exitName: string;
  readonly exitCode: number;
  /** The outcome's kind, when the run reached one (a refused run has none). */
  readonly outcomeKind: string | undefined;
  /** The step the outcome names, when it names one. */
  readonly outcomeStep: string | undefined;
}

export interface LiveRun {
  readonly runId: string;
  /** How many whole events were read. */
  readonly events: number;
  /** The approved plan's step ids in run order, once `plan-approved` is written. */
  readonly approved: readonly string[] | undefined;
  /** Every plan step's state; a step with no event yet is `pending`. */
  readonly steps: ReadonlyMap<string, LiveStep>;
  /** Set once `run-ended` is written; never before. */
  readonly ended: LiveEnd | undefined;
}

export type LiveRead =
  | {
      readonly ok: true;
      readonly run: LiveRun;
      /** True when the file's last line has no newline yet: it is held back, unread. */
      readonly partial: boolean;
    }
  | { readonly ok: false; readonly problem: string };

/**
 * The exits `myco plan run` ends with, and their codes (`PLAN_RUN_EXIT` in `src/planner/cli.ts`;
 * a test keeps the two equal). A `run-ended` with any other name, or another code, is refused.
 */
export const PLAN_RUN_EXITS: Readonly<Record<string, number>> = {
  ALL_VERIFIED: 0,
  STEP_REFUTED: 1,
  STEP_UNCERTAIN: 2,
  USAGE: 3,
  NO_PROGRESS: 4,
  ROUND_LIMIT: 5,
  APPROVAL_REJECTED: 6,
  PLAN_INVALID: 7,
  AGENT_FAILED: 8,
  FAILED: 9,
  PROPOSAL_REFUSED: 10,
  HARNESS_HALT: 11,
};

/** The exits that name the step whose decided round stopped the run. */
const STOPPING_EXITS: ReadonlySet<string> = new Set(["STEP_REFUTED", "STEP_UNCERTAIN"]);

const COMMON = ["seq", "runId", "kind"];
const FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "run-started": new Set([...COMMON, "schema", "source", "approval"]),
  "plan-approved": new Set([...COMMON, "steps"]),
  "step-started": new Set([...COMMON, "round", "stepId"]),
  "step-decided": new Set([
    ...COMMON,
    "round",
    "stepId",
    "verdict",
    "accepted",
    "reasonCodes",
    "unlocked",
  ]),
  "run-ended": new Set([...COMMON, "exit", "outcome", "refusal", "verified"]),
};

class Refused extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The whole lines of `text`, and whether a last, unfinished line was held back. */
function wholeLines(text: string): { lines: string[]; partial: boolean } {
  const cut = text.lastIndexOf("\n");
  if (cut === -1) return { lines: [], partial: text !== "" };
  return { lines: text.slice(0, cut).split("\n"), partial: cut !== text.length - 1 };
}

/**
 * Reads the events written so far against the plan they are shown with. On any problem the
 * result carries no step status at all.
 */
export function readRunEvents(text: string, plan: PlanGraph): LiveRead {
  try {
    const { lines, partial } = wholeLines(text);
    const planSteps = new Map(plan.steps.map((step) => [step.id, step]));
    const steps = new Map<string, LiveStep>(
      plan.steps.map((step) => [step.id, { kind: "pending" }]),
    );
    let runId: string | undefined;
    let approved: string[] | undefined;
    let running: { round: number; stepId: string } | undefined;
    let lastRound = 0;
    /** The run stops at the first step that is not unlocked; only run-ended may follow it. */
    let stoppedAt: string | undefined;
    const unlocked: string[] = [];
    let ended: LiveEnd | undefined;

    for (const [index, line] of lines.entries()) {
      const at = `Event ${index + 1}`;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new Refused(`${at} is not valid JSON`);
      }
      if (!isObject(raw)) throw new Refused(`${at} must be a JSON object`);
      if (raw.seq !== index)
        throw new Refused(
          Number.isInteger(raw.seq) && (raw.seq as number) > index
            ? `Event seq ${index} is missing: the file skips from seq ${index - 1} to ${raw.seq}`
            : `${at} must have seq ${index}`,
        );
      if (typeof raw.runId !== "string" || raw.runId === "")
        throw new Refused(`${at} has no run id`);
      if (runId === undefined) runId = raw.runId;
      else if (raw.runId !== runId)
        throw new Refused(
          `${at} is about run ${raw.runId}, not run ${runId}: an events file holds one run`,
        );
      const kind = raw.kind;
      const allowed = typeof kind === "string" ? FIELDS[kind] : undefined;
      if (allowed === undefined) throw new Refused(`${at} has an unknown kind`);
      const extra = Object.keys(raw).filter((key) => !allowed.has(key));
      if (extra.length > 0)
        throw new Refused(`${at} has unknown field(s): ${extra.sort().join(", ")}`);
      if (ended !== undefined) throw new Refused(`${at} comes after the run ended`);
      if (index === 0) {
        if (kind !== "run-started") throw new Refused("The first event must be run-started");
        if (raw.schema !== RUN_EVENTS_SCHEMA)
          throw new Refused(`The events file's schema must be ${RUN_EVENTS_SCHEMA}`);
        continue;
      }
      switch (kind) {
        case "run-started":
          throw new Refused(`${at} starts the run a second time`);
        case "plan-approved": {
          if (approved !== undefined) throw new Refused(`${at} approves the plan a second time`);
          if (!isStringList(raw.steps)) throw new Refused(`${at}.steps must be a list of step ids`);
          const ids = raw.steps;
          if (
            new Set(ids).size !== ids.length ||
            ids.length !== plan.steps.length ||
            ids.some((id) => !planSteps.has(id))
          )
            throw new Refused(
              "The events file does not match this plan: it approved other steps than the plan has",
            );
          approved = [...ids];
          break;
        }
        case "step-started": {
          const { round, stepId } = raw;
          if (approved === undefined)
            throw new Refused(`${at} starts a step before the plan was approved`);
          if (running !== undefined)
            throw new Refused(`${at} starts a step while step ${running.stepId} is undecided`);
          if (stoppedAt !== undefined)
            throw new Refused(`${at} starts a step after step ${stoppedAt} stopped the run`);
          if (round !== lastRound + 1) throw new Refused(`${at}.round must be ${lastRound + 1}`);
          if (typeof stepId !== "string" || !planSteps.has(stepId))
            throw new Refused(
              `The events file does not match this plan: ${at} names a step the plan does not have`,
            );
          if (steps.get(stepId)?.kind !== "pending")
            throw new Refused(`${at} starts step ${stepId} a second time`);
          const waiting = planSteps.get(stepId)!.dependsOn.filter((dep) => !unlocked.includes(dep));
          if (waiting.length > 0)
            throw new Refused(
              `The events file does not match this plan: step ${stepId} started before ${waiting.join(", ")} was verified`,
            );
          running = { round, stepId };
          lastRound = round;
          steps.set(stepId, { kind: "running", round });
          break;
        }
        case "step-decided": {
          const { round, stepId, verdict, accepted, reasonCodes, unlocked: isUnlocked } = raw;
          if (running === undefined || running.round !== round || running.stepId !== stepId)
            throw new Refused(`${at} decides a step that was not started in that round`);
          if (
            typeof verdict !== "string" ||
            !(TRACE_VERDICTS as readonly string[]).includes(verdict)
          )
            throw new Refused(`${at}.verdict must be one of ${TRACE_VERDICTS.join(", ")}`);
          if (typeof accepted !== "boolean")
            throw new Refused(`${at}.accepted must be true or false`);
          if (typeof isUnlocked !== "boolean")
            throw new Refused(`${at}.unlocked must be true or false`);
          if (!isStringList(reasonCodes))
            throw new Refused(`${at}.reasonCodes must be a list of codes`);
          if (isUnlocked !== (verdict === "verified" && accepted))
            throw new Refused(
              `${at}.unlocked must be true exactly when the verdict is verified and accepted`,
            );
          steps.set(stepId, {
            kind: "decided",
            verdict: {
              round,
              verdict: verdict as TraceVerdict,
              accepted,
              unlocked: isUnlocked,
              reasonCodes: [...reasonCodes],
            },
          });
          running = undefined;
          if (isUnlocked) unlocked.push(stepId);
          else stoppedAt = stepId;
          break;
        }
        case "run-ended": {
          const { exit, outcome, verified } = raw;
          if (!isObject(exit) || typeof exit.name !== "string" || !Number.isInteger(exit.code))
            throw new Refused(`${at}.exit must have a code and a name`);
          if (!isStringList(verified)) throw new Refused(`${at}.verified is malformed`);
          if (outcome !== null && !(isObject(outcome) && typeof outcome.kind === "string"))
            throw new Refused(`${at}.outcome must be null or name its kind`);
          if (verified.length !== unlocked.length || verified.some((id, i) => id !== unlocked[i]))
            throw new Refused(`${at}.verified does not match the steps the run verified`);
          // An unknown name looks up no code (or a non-number from Object's prototype): refused too.
          if (PLAN_RUN_EXITS[exit.name] !== exit.code)
            throw new Refused(`${at}.exit is not an exit myco plan run ends with`);
          if (isObject(outcome) && outcome.kind !== exit.name)
            throw new Refused(`${at}.outcome is ${outcome.kind}, but the run exits ${exit.name}`);
          if (exit.name === "ALL_VERIFIED" && unlocked.length !== plan.steps.length)
            throw new Refused(
              `${at} says ALL_VERIFIED, but not every step of this plan was verified`,
            );
          const stepOf = isObject(outcome) ? outcome.stepId : undefined;
          if (STOPPING_EXITS.has(exit.name) && (stoppedAt === undefined || stepOf !== stoppedAt))
            throw new Refused(
              `${at} says ${exit.name}${typeof stepOf === "string" ? ` at step ${stepOf}` : ""}, but the rounds stopped at ${stoppedAt ?? "no step"}`,
            );
          ended = {
            exitName: exit.name,
            exitCode: exit.code as number,
            outcomeKind: isObject(outcome) ? (outcome.kind as string) : undefined,
            outcomeStep: typeof stepOf === "string" ? stepOf : undefined,
          };
          break;
        }
      }
    }
    if (runId === undefined) return { ok: false, problem: "The events file has no event yet" };
    return {
      ok: true,
      partial,
      run: { runId, events: lines.length, approved, steps, ended },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.message };
    throw error;
  }
}
