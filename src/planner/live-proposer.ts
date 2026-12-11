/**
 * The live proposer (capability track V, #1224, slice 6): a `PlanProposer` that asks the live
 * model for a plan, behind `myco plan propose` only.
 *
 * It reads the key from the operator's secrets file with `readSecretFromFile` when it is built,
 * never from the environment, and hands it only to the injected client factory (the default
 * is the text-only Messages client in `src/baseline/plan-text-model.ts`; this module reaches no
 * network itself). The prompt is slice 1's `buildPlanPrompt`, unchanged.
 *
 * Spend. One call per `propose`. Before it, the meter reserves the client's worst-case call
 * (`PLAN_TEXT_MAX_CALL_MICROS`) and refuses the call, without making it, if the booked spend
 * plus that reservation could cross the cap (`PROPOSAL_SPEND_CAP`). After it, the reported cost
 * is booked; a failure that proves no cost books the full reservation. A failed call is
 * `PROPOSAL_MODEL_FAILED`: no retry and no fallback.
 *
 * The reply is untrusted text. `proposePlan` puts it through `parsePlan` and `validatePlan`;
 * nothing here registers, approves or runs anything.
 */
import {
  createPlanTextModel,
  PLAN_TEXT_MAX_CALL_MICROS,
  type PlanTextModel,
  PlanTextModelFailure,
} from "../baseline/plan-text-model.ts";
import { readSecretFromFile } from "../baseline/secret-file.ts";
import { LiveKeyUnavailable, type LiveSpend } from "./live-agent.ts";
import { buildPlanPrompt } from "./prompt.ts";
import { type PlanProposer, ProposalRefused } from "./propose.ts";

/** Builds the model client from the key. The default is `createPlanTextModel`. */
export type PlanTextModelFactory = (key: string) => PlanTextModel;

export interface LiveProposerOptions {
  /** The secrets file holding `ANTHROPIC_API_KEY=...`. Read once, when the proposer is built. */
  readonly secretsFile: string;
  /** The spend cap, integer microdollars. */
  readonly spendCapMicros: number;
  readonly client?: PlanTextModelFactory;
}

export class LiveProposer implements PlanProposer {
  readonly #model: PlanTextModel;
  readonly #capMicros: number;
  #spentMicros = 0;

  /** Throws `LiveKeyUnavailable` (quoting no path and no value) when the key cannot be read. */
  constructor(options: LiveProposerOptions) {
    if (!Number.isSafeInteger(options.spendCapMicros) || options.spendCapMicros <= 0)
      throw new RangeError("the spend cap must be a positive whole number of microdollars");
    let key: string;
    try {
      key = readSecretFromFile(options.secretsFile, "ANTHROPIC_API_KEY");
    } catch {
      throw new LiveKeyUnavailable();
    }
    this.#capMicros = options.spendCapMicros;
    this.#model = (options.client ?? createPlanTextModel)(key);
  }

  spend(): LiveSpend {
    return { capMicros: this.#capMicros, spentMicros: this.#spentMicros };
  }

  async propose(goal: string): Promise<string> {
    const prompt = buildPlanPrompt({ goal });
    if (this.#spentMicros + PLAN_TEXT_MAX_CALL_MICROS > this.#capMicros)
      throw new ProposalRefused(
        "PROPOSAL_SPEND_CAP",
        "the model call could cross the spend cap; it was not made",
      );
    try {
      const reply = await this.#model.complete(prompt);
      this.#spentMicros += booked(reply.costMicros);
      return reply.text;
    } catch (error) {
      if (!(error instanceof PlanTextModelFailure)) {
        this.#spentMicros += PLAN_TEXT_MAX_CALL_MICROS;
        throw error;
      }
      this.#spentMicros += booked(error.costMicros);
      throw new ProposalRefused("PROPOSAL_MODEL_FAILED", error.message);
    }
  }
}

/** A proven cost as booked: itself when it is a whole number of microdollars, else the reservation. */
function booked(costMicros: number | undefined): number {
  return typeof costMicros === "number" && Number.isSafeInteger(costMicros) && costMicros >= 0
    ? costMicros
    : PLAN_TEXT_MAX_CALL_MICROS;
}
