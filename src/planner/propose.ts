/**
 * Prompt-to-DAG planner, slice 3 (capability track V, #1224): the model-proposed-plan seam,
 * without a live model call.
 *
 * A `PlanProposer` turns a goal into the raw JSON text a model would reply with. The two
 * implementations shipped in `src/` are `RecordedProposer`, which replays a recorded response
 * from a file, and slice 6's `LiveProposer` (`live-proposer.ts`), behind `myco plan propose`
 * only (`test/planner/propose.test.ts` pins both).
 *
 * Trust: a proposer's text is model output and is never trusted. `proposePlan` puts it
 * through slice 1's `parsePlan` and `validatePlan`, which fail closed with typed codes, and
 * returns a plan that is still only a proposal: nothing here registers a done-check or runs a
 * step. Registration happens only through `approvePlan` (slice 2), after the operator's
 * approver has accepted every done-check (`myco plan run`, `src/planner/cli.ts`).
 */
import { readFileSync } from "node:fs";
import {
  duplicateKeyIn,
  type ParseReasonCode,
  type Plan,
  parsePlan,
  type ValidateReasonCode,
  validatePlan,
} from "./plan.ts";

/** Goal in, raw model reply out. The reply is untrusted text. */
export interface PlanProposer {
  propose(goal: string): Promise<string>;
}

/** The schema id a recording file must carry, exactly. */
export const RECORDING_SCHEMA = "myco.planner.recording/1";

export const PROPOSAL_REFUSAL_CODES = [
  /** The recording file is not a strict `myco.planner.recording/1` object. */
  "RECORDING_INVALID",
  /** The recording was made for another goal; it is never replayed for this one. */
  "RECORDING_GOAL_MISMATCH",
  /** The live model call failed or gave no usable reply (slice 6, `LiveProposer`). */
  "PROPOSAL_MODEL_FAILED",
  /** The live model call could cross the spend cap, so it was not made (slice 6). */
  "PROPOSAL_SPEND_CAP",
] as const;

export type ProposalRefusalCode = (typeof PROPOSAL_REFUSAL_CODES)[number];

/** A proposer that cannot answer. Thrown by `propose`; `proposePlan` reports it typed. */
export class ProposalRefused extends Error {
  constructor(
    readonly code: ProposalRefusalCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "ProposalRefused";
  }
}

const RECORDING_FIELDS = new Set(["schema", "goal", "response"]);

/**
 * Replays one recorded model response. The recording file is a JSON object
 * `{ "schema": "myco.planner.recording/1", "goal": <string>, "response": <string> }` with no
 * other field and no repeated key; `response` is the model's raw reply, kept as text so a
 * malformed reply is replayed exactly as it was. It answers only the goal it was recorded
 * for. The recording is read and checked when the proposer is built, so a bad file is
 * refused before anything else happens.
 */
export class RecordedProposer implements PlanProposer {
  readonly goal: string;
  readonly #response: string;

  constructor(recordingText: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(recordingText);
    } catch {
      throw new ProposalRefused("RECORDING_INVALID", "the recording is not valid JSON");
    }
    const duplicate = duplicateKeyIn(recordingText);
    if (duplicate !== undefined)
      throw new ProposalRefused("RECORDING_INVALID", `key ${duplicate.at} appears twice`);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw new ProposalRefused("RECORDING_INVALID", "the recording must be a JSON object");
    const record = raw as Record<string, unknown>;
    const extra = Object.keys(record).filter((key) => !RECORDING_FIELDS.has(key));
    if (extra.length > 0)
      throw new ProposalRefused("RECORDING_INVALID", "the recording has an unknown field");
    if (record.schema !== RECORDING_SCHEMA)
      throw new ProposalRefused("RECORDING_INVALID", `schema must be "${RECORDING_SCHEMA}"`);
    if (typeof record.goal !== "string" || record.goal.trim() === "")
      throw new ProposalRefused("RECORDING_INVALID", "goal must be a non-empty string");
    if (typeof record.response !== "string")
      throw new ProposalRefused("RECORDING_INVALID", "response must be a string");
    this.goal = record.goal;
    this.#response = record.response;
  }

  /** Read a recording file. A file that cannot be read is RECORDING_INVALID. */
  static fromFile(path: string): RecordedProposer {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new ProposalRefused("RECORDING_INVALID", "the recording file could not be read");
    }
    return new RecordedProposer(text);
  }

  async propose(goal: string): Promise<string> {
    if (goal !== this.goal)
      throw new ProposalRefused(
        "RECORDING_GOAL_MISMATCH",
        "the recording was made for another goal",
      );
    return this.#response;
  }
}

export type ProposePlanResult =
  | {
      readonly ok: true;
      /** A parsed, DAG-valid plan. Still a proposal: approve it before anything registers. */
      readonly plan: Plan;
    }
  | {
      readonly ok: false;
      /** Which stage refused: the proposer, `parsePlan` or `validatePlan`. */
      readonly stage: "propose" | "parse" | "validate";
      readonly code: ProposalRefusalCode | ParseReasonCode | ValidateReasonCode;
      readonly at: string;
      readonly detail: string;
    };

/**
 * Ask `proposer` for a plan for `goal`, then parse and validate its reply. Every refusal is
 * typed; nothing is registered and nothing runs. A proposer that throws anything other than
 * `ProposalRefused` propagates (a caller bug, never a plan).
 */
export async function proposePlan(
  proposer: PlanProposer,
  goal: string,
): Promise<ProposePlanResult> {
  let text: string;
  try {
    text = await proposer.propose(goal);
  } catch (error) {
    if (error instanceof ProposalRefused)
      return { ok: false, stage: "propose", code: error.code, at: "", detail: error.detail };
    throw error;
  }
  const parsed = parsePlan(text);
  if (!parsed.ok)
    return { ok: false, stage: "parse", code: parsed.code, at: parsed.at, detail: parsed.detail };
  const valid = validatePlan(parsed.plan);
  if (!valid.ok)
    return { ok: false, stage: "validate", code: valid.code, at: valid.at, detail: valid.detail };
  return { ok: true, plan: parsed.plan };
}
