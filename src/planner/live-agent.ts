/**
 * The live backend for the real-agent adapter (capability track V, #1224, slice 5a).
 *
 * `myco plan run --agent real --live` drives the same turn loop as replay (`realAgent`,
 * `real-agent.ts`), behind the same `RealAgentBackend` seam, with a live model in place of the
 * recorded replies. Everything after the model's reply is unchanged: a reply is decoded the
 * way `createPlanner` decodes it, the turn budget is the C1 budget, a refused action ends the
 * step, and every file an action saved lands through `landWrites` under the approved
 * registry's write guard. The backend never seals and never decides; the gate decides.
 *
 * The model is the baseline `createPlanner`, with the planner route's prompt (`PLANNER_PROMPT`,
 * #1434: the C1 arm's prompt without "and close", written for LibreOffice Calc) and the turn's
 * closed codes after its `Task:` line, on its paid path only: it is built with an explicit key and
 * never with `ALLOW_FALLBACK`, so there is no local-model fallback. The key is read from the
 * operator's secrets file by `readSecretFromFile` at the point of use, when the backend opens,
 * and is never put in the environment or on a command line.
 *
 * Spend. Every model call is metered against the run's cap: before a call, the meter reserves
 * the planner's worst-case call (`MAX_CALL_MICROS`) and refuses the call, without making it,
 * if that reservation could cross the cap. After the call it books the call's reported cost;
 * a call whose cost is unknown (a failure that carries none, a usage without a cost) books the
 * full reservation. A refused call throws, so the step ends AGENT_FAILED before the gate.
 *
 * The desktop comes in through `LiveBackendOptions.desktop`. Slice 5b-1 adds the policed C1
 * desktop (`c1-desktop.ts`) over a guest connection; slice 5b-2 wires the real one from the
 * shell (`c1-guest.ts`; docs/planner/plan-run.md, "The live backend", "The C1 desktop" and
 * "The guest connection").
 */
import { createPlanner, MAX_CALL_MICROS, PlannerFailure } from "../baseline/planner.ts";
import { readSecretFromFile } from "../baseline/secret-file.ts";
import {
  type ComputerUseModel,
  PLANNER_PROMPT,
  type PlanDesktop,
  type RealAgentBackend,
  type RealAgentKind,
  RealAgentRefused,
} from "./real-agent.ts";
import type { AgentStep } from "./run.ts";

/** The one model `--live` drives: the model the baseline planner calls. */
export { SONNET as LIVE_MODEL } from "../baseline/planner.ts";

/** Builds the live model client from the key. The default is `liveModelClient`. */
export type LiveClientFactory = (key: string) => ComputerUseModel;

/** The desktop a live step acts on: a test desktop (5a) or the policed C1 desktop (5b-1). */
export type LiveDesktopFactory = (step: AgentStep) => PlanDesktop;

/**
 * The client `--live` builds: the baseline planner over `request`, with the key passed
 * explicitly (never read from the environment) and no fallback. An empty key is refused.
 */
export function liveModelClient(key: string, request: typeof fetch = fetch): ComputerUseModel {
  if (key === "") throw new RealAgentRefused("the live model needs a key");
  return createPlanner(request, { ANTHROPIC_API_KEY: key }, { prompt: PLANNER_PROMPT });
}

/** The secrets file could not be read, or holds no key. Quotes no path and no value. */
export class LiveKeyUnavailable extends Error {
  constructor() {
    super("the secrets file could not be read, or holds no ANTHROPIC_API_KEY");
    this.name = "LiveKeyUnavailable";
  }
}

/** Read the key from `secretsFile` and build the client. The key goes nowhere else. */
export function openLiveModel(
  secretsFile: string,
  client: LiveClientFactory = liveModelClient,
): ComputerUseModel {
  let key: string;
  try {
    key = readSecretFromFile(secretsFile, "ANTHROPIC_API_KEY");
  } catch {
    throw new LiveKeyUnavailable();
  }
  return client(key);
}

/** What the meter has booked, against the cap. Integer microdollars. */
export interface LiveSpend {
  readonly capMicros: number;
  readonly spentMicros: number;
}

/** A cost in dollars as integer microdollars, or undefined when it is not a usable cost. */
function costMicros(cost: unknown): number | undefined {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return undefined;
  return Math.round(cost * 1_000_000);
}

/**
 * Wrap `model` in a spend meter with cap `capMicros`. A call is made only when the booked
 * spend plus one full reservation stays within the cap.
 */
export function meteredModel(
  model: ComputerUseModel,
  capMicros: number,
): { readonly model: ComputerUseModel; spend(): LiveSpend } {
  if (!Number.isSafeInteger(capMicros) || capMicros <= 0)
    throw new RealAgentRefused("the spend cap must be a positive whole number of microdollars");
  let spentMicros = 0;
  return {
    spend: () => ({ capMicros, spentMicros }),
    model: {
      async act(instruction, screenshot, codes = []) {
        if (spentMicros + MAX_CALL_MICROS > capMicros)
          throw new RealAgentRefused("the next model call could cross the spend cap; not made");
        let result: Awaited<ReturnType<ComputerUseModel["act"]>>;
        try {
          result = await model.act(instruction, screenshot, codes);
        } catch (error) {
          const known = error instanceof PlannerFailure ? error.costMicros : undefined;
          spentMicros +=
            typeof known === "number" && Number.isSafeInteger(known) && known >= 0
              ? known
              : MAX_CALL_MICROS;
          throw error;
        }
        for (const call of result.calls)
          spentMicros += costMicros(call.usage.cost) ?? MAX_CALL_MICROS;
        return result;
      },
    },
  };
}

export interface LiveBackendOptions {
  readonly kind: RealAgentKind;
  readonly model: string;
  /** The live model client, already built from the key (`openLiveModel`). */
  readonly client: ComputerUseModel;
  /** The desktop each step acts on. */
  readonly desktop: LiveDesktopFactory;
  /** The run's spend cap, integer microdollars. */
  readonly spendCapMicros: number;
}

/** A live `RealAgentBackend`: one metered model for the whole run, a desktop per step. */
export function liveBackend(
  options: LiveBackendOptions,
): RealAgentBackend & { spend(): LiveSpend } {
  const meter = meteredModel(options.client, options.spendCapMicros);
  return {
    kind: options.kind,
    model: options.model,
    spend: meter.spend,
    open(step) {
      return { model: meter.model, desktop: options.desktop(step) };
    },
  };
}

/**
 * `--spend-cap-usd`: a positive dollar amount with at most six decimals and at most six
 * integer digits, written plainly (`1`, `0.5`, `12.345678`). Returns integer microdollars, or
 * undefined for anything else: empty, signed, exponent, hex, padded, array-wrapped, zero.
 */
export function parseSpendCapUsd(text: string): number | undefined {
  const match = /^(0|[1-9][0-9]{0,5})(?:\.([0-9]{1,6}))?$/.exec(text);
  if (match === null) return undefined;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(micros) && micros > 0 ? micros : undefined;
}
