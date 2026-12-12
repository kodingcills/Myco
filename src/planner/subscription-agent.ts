/**
 * The subscription model route for `myco plan run --live` (capability track V, #1224; lead
 * ruling outer-20261212T0535Z-trackv-A).
 *
 * `--live --model-route subscription` drives the same real-agent turn loop as the API route
 * (`realAgent`, `real-agent.ts`), behind the same `RealAgentBackend` seam, but its model is one
 * headless Claude Code call per turn on the operator's Claude SUBSCRIPTION, at $0 Anthropic API.
 * The route is chosen only by that explicit flag: never a default, never inferred from the
 * environment. `--live` without it is the API route (`live-agent.ts`), unchanged.
 *
 * The transport is the TIF-268 hcu+shell arm's, imported, not copied
 * (`src/baseline/hcu-shell-live/planner.ts`):
 *  - construction is `openSubscriptionTransport`'s preflight: an API-key or other-provider
 *    variable set in the parent environment refuses, by NAME only (`subscriptionPreflight`),
 *    with `PlannerHalt` `api-key-path-configured`; no value is read;
 *  - the child gets only the myco-gate arm's allowlisted variable names plus the output ceiling;
 *  - every call is read by `readPlannerCall`: `apiKeySource` must be `none` on the CLI's own
 *    `system/init` event (else `planner-api-key-path` / `planner-auth-source-unknown`), the
 *    served model must be the requested one (`planner-model-mismatch`), and the myco-gate arm's
 *    one classifier (`subscription-faults.ts`) classes every call that did not complete normally.
 *
 * Only the prompt and the decoder differ from the hcu+shell arm: the user message is the C1
 * arm's prompt (`PROMPT`, the one `createPlanner` sends) with the step's instruction as `Task:`,
 * and a reply is decoded the way `createPlanner` decodes one (`decisionFromReply`, with its
 * 4096-character limit). The fail-closed "clean result with no decision that names a quota /
 * billing / auth fault halts" rule is asked of that same decoder.
 *
 * Faults are harness faults, never agent outcomes (CLAUDE.md section 6). Every route fault
 * HALTS the run (`SubscriptionRouteHalt`; `myco plan run` exits `HARNESS_HALT`, 11): a halt from
 * the transport (auth, billing, usage quota, API-key path, unknown auth source, model mismatch,
 * unknown fault), a per-call failure (`planner-timeout`, `planner-spawn-failed`,
 * `planner-error-result`, `planner-transport-error`), and a transient 429 / 529 / overload once
 * its bounded retries are spent (`planner-rate-limit`). A halted model makes no further call.
 * The one in-task relaunch is that transient retry: the SAME turn (same screenshot, same
 * instruction) is sent again after a backoff, at most `MAX_TRANSIENT_RETRIES` times per run; it
 * spends no turn of the step budget and is counted in the run's record. Only a clean call is the
 * agent's turn: a reply that decodes to no decision ends the step `AGENT_FAILED`, as on the API
 * route.
 *
 * Every difference from the API route is listed in `SUBSCRIPTION_ROUTE_DIFFERENCES` and in
 * docs/planner/plan-run.md ("The subscription route"). A subscription-route run is labelled with
 * its route and served model in its run trace, and is never like-for-like with the C1 API arm
 * (`comparableWithC1ApiArm`).
 */
import { setTimeout as sleepMs } from "node:timers/promises";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  HCU_PLANNER_MODEL,
  openSubscriptionTransport,
  PlannerHalt,
  PlannerTransient,
  parseStream,
  readPlannerCall,
  SUBSCRIPTION_KEY_SOURCE,
  SubscriptionPlannerFailure,
  streamJsonUserMessage,
} from "../baseline/hcu-shell-live/planner.ts";
import type { Action, Claim } from "../baseline/index.ts";
import { PROMPT, SONNET } from "../baseline/planner.ts";
import { type SpawnFn, subscriptionPreflight } from "../pilot/claude-cli.ts";
import type { LiveDesktopFactory } from "./live-agent.ts";
import {
  type ComputerUseModel,
  decisionFromReply,
  type RealAgentBackend,
  type RealAgentKind,
} from "./real-agent.ts";

/** The API route's label: `--live` without `--model-route` (`live-agent.ts`). */
export const API_ROUTE = "api-messages";
/** This route's label, as it appears in the run trace. */
export const SUBSCRIPTION_ROUTE = "subscription-headless-claude-code";
export const MODEL_ROUTES = [API_ROUTE, SUBSCRIPTION_ROUTE] as const;
export type ModelRoute = (typeof MODEL_ROUTES)[number];

/** The one `--model-route` value. Any other value is refused; the API route takes no flag. */
export const MODEL_ROUTE_FLAG_VALUE = "subscription";

/**
 * The model this route requests and checks on every call: the hcu+shell transport's model,
 * which is the API route's model too (a test pins `HCU_PLANNER_MODEL === SONNET`).
 */
export const SUBSCRIPTION_MODEL: typeof SONNET = SONNET;

/** Transient 429 / 529 / overload retries the whole run may spend before it halts. */
export const MAX_TRANSIENT_RETRIES = 3;
/** The backoff before each transient retry, in order. */
export const TRANSIENT_BACKOFF_MS: readonly number[] = [30_000, 60_000, 120_000];

/** createPlanner's reply limit: a longer reply is no decision. */
const MAX_REPLY_CHARS = 4096;

/**
 * Every difference between this route and the API route (`live-agent.ts`). Printed nowhere by
 * the CLI; mirrored, item for item, in docs/planner/plan-run.md (a test pins that).
 */
export const SUBSCRIPTION_ROUTE_DIFFERENCES: readonly string[] = [
  "transport: one headless Claude Code call per turn on the Claude subscription (claude -p --input-format stream-json --output-format stream-json --verbose, the hcu+shell arm's PLANNER_ARGV), where the API route makes POST /v1/messages calls with a key from --secrets-file",
  "prompt: the user message is the API route's, byte for byte (the C1 PROMPT, then the step instruction as Task:); but Claude Code adds its own default system prompt, which the API route does not send",
  "model id: both request claude-sonnet-5-5; this route also checks the model the CLI reports on its system/init event on every call (planner-model-mismatch halts), which the API route does not read back",
  "output ceiling: 1024 tokens on both, set here by CLAUDE_CODE_MAX_OUTPUT_TOKENS in the child's environment, on the API route by max_tokens; the API route refuses a reply cut off at max_tokens as a harness fault, this route does not read a stop reason, so a cut-off reply decodes to no decision and ends the step AGENT_FAILED",
  "input ceiling: the API route counts tokens first (count_tokens) and refuses a turn over 4000 input tokens before the call; this route makes no pre-count (Claude Code's own system prompt alone is larger) and records the prompt tokens the CLI reports, cache reads and writes included",
  "image handling: the same screenshot as the same base64 image block before the same text block, sent as one stream-json user message on stdin rather than as a Messages request body",
  "timeouts: 180 s per call (SIGTERM, then SIGKILL 10 s later), where the API route allows 60 s per HTTP request",
  "spend: no key, no per-call spend and no --spend-cap-usd (refused); the trace records calls and tokens, no cost. The API route meters every call against --spend-cap-usd",
  'tools and settings: --tools "", --max-turns 1, --setting-sources "", --strict-mcp-config and --permission-mode dontAsk, run in a fresh empty working directory; the API route sends no tools',
  "faults: auth, billing, usage quota, an API-key or unknown auth source, a model mismatch, a timeout, a spawn or transport failure, an error result and an unknown fault each halt the run with their own code (exit 11, HARNESS_HALT), never an agent outcome; on the API route a failed call ends the step AGENT_FAILED",
  "retries: a transient 429 / 529 / overload is retried on the same turn after 30, 60 and 120 s, at most 3 times per run, then halts planner-rate-limit; the API route never retries",
  "credentials: construction refuses when any API-key or other-provider variable is set in the environment (by name, subscriptionPreflight), the child gets only allowlisted variable names, and every call must report apiKeySource none; the API route reads its key from --secrets-file only",
];

/** The halt codes this route can end a run with. */
export type SubscriptionHaltCode = PlannerHalt["code"] | "planner-rate-limit" | string;

/**
 * A route fault: the run halts with `code` (`HARNESS_HALT`), never as an agent outcome. Its
 * message is fixed text from the transport; it quotes no value and no path.
 */
export class SubscriptionRouteHalt extends Error {
  constructor(
    readonly code: SubscriptionHaltCode,
    detail: string,
  ) {
    super(detail);
    this.name = "SubscriptionRouteHalt";
  }
}

/** A reply decoded exactly as `createPlanner` decodes one: at most 4096 characters, then JSON. */
export function subscriptionReplyDecision(text: string): Action | Claim | undefined {
  if (text.length > MAX_REPLY_CHARS) return undefined;
  return decisionFromReply(text);
}

/** What the route measured over the run. Closed values only: no reply text, no environment. */
export interface SubscriptionRouteRecord {
  readonly requestedModel: string;
  /** Each distinct model the CLI reported on a call that was read cleanly. */
  readonly servedModels: readonly string[];
  /** The only auth source a call is accepted on. */
  readonly apiKeySource: typeof SUBSCRIPTION_KEY_SOURCE;
  /** Headless calls started (retries included). */
  readonly calls: number;
  readonly transientRetries: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** The halt that ended the run, or null. */
  readonly halt: { readonly code: string; readonly detail: string } | null;
}

/**
 * The construction preflight, asked early: the refusal text when `env` names any API-key or
 * other-provider variable (`subscriptionPreflight`, by NAME; no value is read), else undefined.
 * The same text `openSubscriptionTransport` throws with.
 */
export function subscriptionEnvRefusal(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const pre = subscriptionPreflight(Object.keys(env));
  if (pre.ok) return undefined;
  return new PlannerHalt(
    "api-key-path-configured",
    `API-path variable(s) configured: ${pre.configured.join(", ")} (names checked, values never read)`,
  ).message;
}

export interface SubscriptionModelOptions {
  readonly spawn: SpawnFn;
  /** The `claude` executable. */
  readonly command: string;
  /** The parent environment: its NAMES are checked, and only allowlisted names are passed. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** Waits before a transient retry. Default: a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly callTimeoutMs?: number;
}

export interface SubscriptionModel {
  readonly model: ComputerUseModel;
  record(): SubscriptionRouteRecord;
  /** The halt that stopped the model, if any. */
  halted(): SubscriptionRouteHalt | undefined;
}

/**
 * Build the route's model. Throws `PlannerHalt` (`api-key-path-configured`) when the
 * environment names an API-path variable: no transport is built and nothing is spawned.
 */
export function openSubscriptionModel(opts: SubscriptionModelOptions): SubscriptionModel {
  if (HCU_PLANNER_MODEL !== SUBSCRIPTION_MODEL)
    throw new Error("the subscription transport's model is not the API route's model");
  const transport = openSubscriptionTransport({
    spawn: opts.spawn,
    command: opts.command,
    env: opts.env,
    cwd: opts.cwd,
    callTimeoutMs: opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
  });
  const sleep = opts.sleep ?? ((ms: number) => sleepMs(ms).then(() => undefined));
  const decides = (text: string) => subscriptionReplyDecision(text) !== undefined;
  const servedModels = new Set<string>();
  let calls = 0;
  let transientRetries = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let halt: SubscriptionRouteHalt | undefined;

  const stop = (code: string, detail: string): never => {
    halt = new SubscriptionRouteHalt(code, detail);
    throw halt;
  };

  return {
    halted: () => halt,
    record: () => ({
      requestedModel: SUBSCRIPTION_MODEL,
      servedModels: [...servedModels].sort(),
      apiKeySource: SUBSCRIPTION_KEY_SOURCE,
      calls,
      transientRetries,
      promptTokens,
      completionTokens,
      halt: halt === undefined ? null : { code: halt.code, detail: halt.message },
    }),
    model: {
      async act(instruction, screenshot) {
        // A halted model makes no further call.
        if (halt !== undefined) throw halt;
        const input = streamJsonUserMessage(screenshot, `${PROMPT}\nTask: ${instruction}`);
        for (;;) {
          let read: ReturnType<typeof readPlannerCall>;
          let stdout: string;
          try {
            calls += 1;
            const ran = await transport.call(input);
            stdout = ran.stdout;
            read = readPlannerCall(ran.stdout, ran.stderr, ran.code, () => null, decides);
          } catch (error) {
            if (error instanceof PlannerTransient) {
              if (transientRetries >= MAX_TRANSIENT_RETRIES)
                return stop(
                  "planner-rate-limit",
                  "transient rate limits or overloads outlasted the run's retries",
                );
              await sleep(TRANSIENT_BACKOFF_MS[transientRetries] ?? 120_000);
              transientRetries += 1;
              continue;
            }
            if (error instanceof PlannerHalt) return stop(error.code, error.message);
            if (error instanceof SubscriptionPlannerFailure) return stop(error.code, error.message);
            return stop("planner-fault-unknown", "the headless call failed unexpectedly");
          }
          // `readPlannerCall` accepted the call, so its init event names the requested model.
          for (const event of parseStream(stdout) ?? [])
            if (
              event.type === "system" &&
              event.subtype === "init" &&
              typeof event.model === "string"
            )
              servedModels.add(event.model);
          promptTokens += read.usage.prompt ?? 0;
          completionTokens += read.usage.completion ?? 0;
          const call = { model: SUBSCRIPTION_MODEL, usage: read.usage };
          const decision = subscriptionReplyDecision(read.text);
          return decision === undefined ? { calls: [call] } : { calls: [call], decision };
        }
      },
    },
  };
}

export interface SubscriptionBackendOptions {
  readonly kind: RealAgentKind;
  readonly model: string;
  readonly client: SubscriptionModel;
  readonly desktop: LiveDesktopFactory;
}

/** A live `RealAgentBackend` on the subscription route: one model for the run, a desktop per step. */
export function subscriptionBackend(
  options: SubscriptionBackendOptions,
): RealAgentBackend & Pick<SubscriptionModel, "record" | "halted"> {
  return {
    kind: options.kind,
    model: options.model,
    record: options.client.record,
    halted: options.client.halted,
    open(step) {
      return { model: options.client.model, desktop: options.desktop(step) };
    },
  };
}

// ---------------------------------------------------------------------------
// Comparing a plan run with the C1 API arm
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The model route of a parsed `myco.planner.run-trace/1`, or undefined when it has none or it
 * cannot be told. A live trace without a `route` field is the API route (its bytes are as they
 * were before this route existed); a live trace with any route other than the two is unknown.
 */
export function traceModelRoute(trace: unknown): ModelRoute | undefined {
  if (!isPlainObject(trace) || !isPlainObject(trace.agent)) return undefined;
  const agent = trace.agent;
  if (agent.mode !== "live") return undefined;
  if (!("route" in agent)) return API_ROUTE;
  return agent.route === SUBSCRIPTION_ROUTE ? SUBSCRIPTION_ROUTE : undefined;
}

/**
 * Whether a plan run may be compared like-for-like with the C1 API arm: only an API-route live
 * run. A subscription-route run, a replayed or scripted run, and anything malformed are refused,
 * with the reason. Anything that sets a plan run beside the C1 API arm must ask this first.
 */
export function comparableWithC1ApiArm(
  trace: unknown,
): { readonly comparable: true } | { readonly comparable: false; readonly reason: string } {
  const route = traceModelRoute(trace);
  if (route === API_ROUTE) return { comparable: true };
  if (route === SUBSCRIPTION_ROUTE)
    return {
      comparable: false,
      reason: `model route ${SUBSCRIPTION_ROUTE}: not like-for-like with the C1 API arm (see SUBSCRIPTION_ROUTE_DIFFERENCES)`,
    };
  return { comparable: false, reason: "not a live run with a known model route" };
}
