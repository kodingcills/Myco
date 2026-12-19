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
 * Only the prompt and the decoder differ from the hcu+shell arm: the user message is the planner
 * route's prompt (`PLANNER_PROMPT`, the one `liveModelClient` has `createPlanner` send) with the
 * step's instruction as `Task:` and the turn's closed codes after it (`turnText`, #1434), and a
 * reply is decoded the way `createPlanner` decodes one (`decisionFromReply`, with its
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
 * spends no turn of the step budget and is counted in the run's record. A refusal
 * (`stop_reason: "refusal"`) halts `planner-refusal`. A reply the CLI flags as cut off
 * (`stop_reason: "max_tokens"` on its result or any assistant event, or output tokens above
 * `OUTPUT_CEILING`) halts `planner-output-truncated` whatever its text decodes to, as the API
 * route's planner throws on it. Only a clean, complete call is the agent's turn: a decided reply
 * at exactly the ceiling, with no readable usage (a listed difference: the API route refuses
 * it), or with any other stop reason is the agent's decision; a
 * reply that decodes to no decision ends the step `AGENT_FAILED`, as on the API route, unless it
 * may be cut off: output tokens at the ceiling halt `planner-output-truncated`; an unreadable
 * output-token count halts `planner-output-unmeasured`; any stop reason other than `end_turn` or
 * `stop_sequence` halts `planner-stop-reason-unknown`. A model input that cannot be built from
 * the screenshot (`streamJsonUserMessage` throws, before any call) halts
 * `planner-input-unbuildable`: the harness built it, not the agent.
 *
 * Only the parent environment's NAMES and the allowlisted names' values cross into this module
 * (`SubscriptionEnv`); each call runs in its own fresh working directory, removed after it.
 *
 * Every difference from the API route is listed in `SUBSCRIPTION_ROUTE_DIFFERENCES` and in
 * docs/planner/plan-run.md ("The subscription route"). A subscription-route run is labelled with
 * its route and served model in its run trace, and is never like-for-like with the C1 API arm
 * (`comparableWithC1ApiArm`).
 */
import { setTimeout as sleepMs } from "node:timers/promises";
import { OUTPUT_CEILING } from "../baseline/hcu-shell/decision.ts";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  HCU_PLANNER_MODEL,
  openSubscriptionTransport,
  PlannerHalt,
  PlannerTransient,
  PROBE_SCREENSHOT,
  parseStream,
  readPlannerCall,
  SUBSCRIPTION_KEY_SOURCE,
  SubscriptionPlannerFailure,
  streamJsonUserMessage,
} from "../baseline/hcu-shell-live/planner.ts";
import type { Action, Claim } from "../baseline/index.ts";
import { SONNET, turnText } from "../baseline/planner.ts";
import { CHILD_ENV_ALLOWLIST, type SpawnFn, subscriptionPreflight } from "../pilot/claude-cli.ts";
import type { LiveDesktopFactory } from "./live-agent.ts";
import {
  type ComputerUseModel,
  decisionFromReply,
  PLANNER_PROMPT,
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
  "prompt: the user message is the API route's, byte for byte (the planner route's PLANNER_PROMPT, then the step instruction as Task:, then SAVE_TAKEN on its own line on the turn after a taken Save); but Claude Code adds its own default system prompt, which the API route does not send",
  "model id: both request claude-sonnet-5-5; this route also checks the model the CLI reports on its system/init event on every call (planner-model-mismatch halts), which the API route does not read back",
  "output ceiling: 1024 tokens on both, set here by CLAUDE_CODE_MAX_OUTPUT_TOKENS in the child's environment, on the API route by max_tokens. A reply flagged as cut off is a harness fault on both, whatever its text decodes to, but they end differently in plan run: the API route's planner throws on stop_reason max_tokens and on output tokens above the ceiling, and plan run ends that step AGENT_FAILED (exit 8), its bucket for every failed call; this route halts planner-output-truncated (exit 11, no outcome) when a reply carries stop_reason max_tokens on its result or any assistant event, or reports output tokens above the ceiling, before any decision is executed. A decided reply at exactly the ceiling without max_tokens is the agent's decision on both; a reply with no decision at exactly the ceiling also halts here (the API route's planner returns it as no decision). What the real CLI emits at the ceiling is unverified until the first real run records a fixture",
  "stop reasons on a decided reply: a reply that decodes to a decision and ends with any stop reason other than refusal or max_tokens (pause_turn, or one this route does not know) is the agent's decision, as on the API route, whose planner has no rule for them; only a reply with no decision halts planner-stop-reason-unknown",
  "model refusal: on stop_reason refusal the API route's planner throws, and plan run ends that step AGENT_FAILED (exit 8); this route halts planner-refusal (exit 11, no outcome), whatever the reply decodes to, because the repo's planner treats a refusal as a failed call, not an agent decision (CLAUDE.md section 6)",
  "unreadable end of a reply: a reply that decodes to no decision and whose output-token count cannot be read halts planner-output-unmeasured, and one whose stop reason is anything but end_turn or stop_sequence halts planner-stop-reason-unknown (exit 11), since a cut-off cannot be ruled out; the API route has no such case (its planner refuses a response without verified usage)",
  "usage on a decided reply: a decided reply with no readable usage is the agent's here; the API route refuses it, because its spend cannot be verified. The output-token count is read on its own, from the last result event's usage, so a count above the ceiling halts planner-output-truncated even when another usage field (input_tokens, a cache field) cannot be read; any number above the ceiling counts, including a fraction, one past the safe integers (2^53, 1e21) and Infinity, on which the API route throws too; a decided reply whose output-token count is non-numeric, negative or absent is not flagged as cut off unless it carries stop_reason max_tokens (a NaN never reaches this read: it is not JSON, so the stream does not parse and the call halts)",
  "input ceiling: the API route counts tokens first (count_tokens) and refuses a turn over 4000 input tokens before the call; this route makes no pre-count (Claude Code's own system prompt alone is larger) and records the prompt tokens the CLI reports, cache reads and writes included",
  "image handling: the same screenshot as the same base64 image block before the same text block, sent as one stream-json user message on stdin rather than as a Messages request body",
  "timeouts: 180 s per call (SIGTERM, then SIGKILL 10 s later), where the API route allows 60 s per HTTP request",
  "spend: no key, no per-call spend and no --spend-cap-usd (refused); the trace records calls and tokens, no cost. The API route meters every call against --spend-cap-usd",
  'tools and settings: --tools "", --max-turns 1, --setting-sources "", --strict-mcp-config and --permission-mode dontAsk, each call run in its own fresh empty working directory, removed after the call; the API route sends no tools',
  "faults: auth, billing, usage quota, an API-key or unknown auth source, a model mismatch, a timeout, a spawn or transport failure, an error result, a cut-off, a refusal, an unreadable end of an undecided reply, a model input that cannot be built from the screenshot and an unknown fault each halt the run with their own code (exit 11, HARNESS_HALT), never an agent outcome; on the API route a failed call ends the step AGENT_FAILED",
  "retries: a transient 429 / 529 / overload is retried on the same turn after 30, 60 and 120 s, at most 3 times per run, then halts planner-rate-limit; the API route never retries",
  "credentials: construction refuses when any API-key or other-provider variable is set in the environment (by name, subscriptionPreflight), only the environment's names and the allowlisted variables' values cross into src/planner, the child gets only those allowlisted variables, and every call must report apiKeySource none; the API route reads its key from --secrets-file only",
];

/** The stop reasons that end a complete reply. Any other one on an undecided reply halts. */
const COMPLETE_STOP_REASONS: readonly unknown[] = ["end_turn", "stop_sequence"];

/** What the trace may record as a served model id: a short id, never free text. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@[\]-]{0,127}$/;

/** The closed set of halt codes this route can end a run or probe with (#1321 item 7). */
export type SubscriptionHaltCode =
  | PlannerHalt["code"]
  | SubscriptionPlannerFailure["code"]
  | "planner-rate-limit"
  | "planner-refusal"
  | "planner-output-truncated"
  | "planner-output-unmeasured"
  | "planner-stop-reason-unknown"
  | "planner-input-unbuildable";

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
  /**
   * Each distinct model the CLI's `system/init` event reported on a call that passed the
   * subscription auth check: a clean call, or the call that halted `planner-model-mismatch`.
   */
  readonly servedModels: readonly string[];
  /** The only auth source a call is accepted on. */
  readonly apiKeySource: typeof SUBSCRIPTION_KEY_SOURCE;
  /** Headless calls started (retries included). */
  readonly calls: number;
  readonly transientRetries: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** The halt that ended the run, or null. */
  readonly halt: { readonly code: SubscriptionHaltCode; readonly detail: string } | null;
}

/**
 * What crosses from the shell into `src/planner` about the parent environment: its NAMES, and
 * the VALUES of the child allowlist's names only (`CHILD_ENV_ALLOWLIST`). No other value.
 */
export interface SubscriptionEnv {
  /** Every name set in the parent environment; checked by the preflight, by name only. */
  readonly envNames: readonly string[];
  /** The allowlisted names' values; any other name here is refused. */
  readonly childEnv: Readonly<Record<string, string>>;
}

/** The preflight's refusal text (the one `openSubscriptionTransport` throws with). */
function preflightRefusal(envNames: readonly string[]): PlannerHalt | undefined {
  const pre = subscriptionPreflight(envNames);
  if (pre.ok) return undefined;
  return new PlannerHalt(
    "api-key-path-configured",
    `API-path variable(s) configured: ${pre.configured.join(", ")} (names checked, values never read)`,
  );
}

/**
 * The seam's malformed-input refusal, or undefined when `env` has the closed shape: `envNames`
 * an array of strings, `childEnv` a plain object whose every name is allowlisted, also in
 * `envNames`, and holds a string. Fixed text: it quotes no name and no value.
 */
function seamShapeProblem(env: SubscriptionEnv): string | undefined {
  const bad =
    "the subscription seam passed an environment that is not names plus allowlisted values; nothing ran";
  if (!Array.isArray(env.envNames) || !env.envNames.every((n) => typeof n === "string")) return bad;
  const child: unknown = env.childEnv;
  if (typeof child !== "object" || child === null || Array.isArray(child)) return bad;
  const names = new Set(env.envNames);
  for (const [name, value] of Object.entries(child))
    if (!CHILD_ENV_ALLOWLIST.includes(name) || !names.has(name) || typeof value !== "string")
      return bad;
  return undefined;
}

/**
 * The seam's shape check on its own: refusal text when `env` is not names plus allowlisted
 * values, else undefined. Fixed text: quotes no name and no value.
 */
export function subscriptionSeamProblem(env: SubscriptionEnv): string | undefined {
  return seamShapeProblem(env);
}

/**
 * The construction checks, asked early: the refusal text when the seam's environment is
 * malformed, or names any API-key or other-provider variable (`subscriptionPreflight`, by NAME;
 * no value is read), else undefined.
 */
export function subscriptionEnvRefusal(env: SubscriptionEnv): string | undefined {
  return seamShapeProblem(env) ?? preflightRefusal(env.envNames)?.message;
}

/**
 * The environment the transport is built with: every name, with a value only for the
 * allowlisted ones. The transport checks the names again and passes only allowlisted values.
 */
function transportEnv(env: SubscriptionEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of env.envNames) out[name] = undefined;
  for (const [name, value] of Object.entries(env.childEnv))
    if (CHILD_ENV_ALLOWLIST.includes(name)) out[name] = value;
  return out;
}

/** Each call's working directory: made fresh and empty for the call, removed after it. */
export interface SubscriptionWorkdir {
  make(): string;
  remove(dir: string): void;
}

export interface SubscriptionModelOptions extends SubscriptionEnv {
  readonly spawn: SpawnFn;
  /** The `claude` executable. */
  readonly command: string;
  readonly workdir: SubscriptionWorkdir;
  /** Waits before a transient retry. Default: a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly callTimeoutMs?: number;
}

/** Every stop reason the `result` and `assistant` events report, as given (any type). */
function stopReasons(events: readonly Record<string, unknown>[]): unknown[] {
  const out: unknown[] = [];
  for (const event of events) {
    if (event.type !== "result" && event.type !== "assistant") continue;
    for (const holder of [event, event.message])
      if (isPlainObject(holder) && holder.stop_reason !== undefined && holder.stop_reason !== null)
        out.push(holder.stop_reason);
  }
  return out;
}

/**
 * The output-token count of the last `result` event's `usage` (never an assistant event's or a
 * nested `message.usage`), read on its own for the above-ceiling check: any non-negative number
 * under a plain-object `usage`, else undefined. Any number above the ceiling counts, including a
 * fraction (1025.5), one past the safe integers (2^53, 1e21) and Infinity (1e999), since the API
 * route's planner throws on each of them. A non-numeric or negative count is no count (so is a
 * NaN handed to this function directly; one in a stream is not JSON and never parses), and a
 * decided reply with no count is executed (a listed difference); the undecided path does not use
 * this read. Read apart from the sibling fields, so an unreadable `input_tokens` or cache field
 * cannot hide a count above the ceiling.
 */
export function reportedOutputTokens(
  events: readonly Record<string, unknown>[],
): number | undefined {
  const results = events.filter((event) => event.type === "result");
  const usage = results[results.length - 1]?.usage;
  if (!isPlainObject(usage)) return undefined;
  const count = usage.output_tokens;
  return typeof count === "number" && count >= 0 ? count : undefined;
}

export interface SubscriptionModel {
  readonly model: ComputerUseModel;
  record(): SubscriptionRouteRecord;
  /** The halt that stopped the model, if any. */
  halted(): SubscriptionRouteHalt | undefined;
}

/** A malformed subscription seam: refused at construction, nothing spawned. */
export class SubscriptionSeamRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionSeamRefused";
  }
}

/**
 * Build the route's model. Throws `SubscriptionSeamRefused` when the seam's environment is not
 * names plus allowlisted values, and `PlannerHalt` (`api-key-path-configured`) when it names an
 * API-path variable: no transport is built and nothing is spawned.
 */
export function openSubscriptionModel(opts: SubscriptionModelOptions): SubscriptionModel {
  if (HCU_PLANNER_MODEL !== SUBSCRIPTION_MODEL)
    throw new Error("the subscription transport's model is not the API route's model");
  const shape = seamShapeProblem(opts);
  if (shape !== undefined) throw new SubscriptionSeamRefused(shape);
  const refused = preflightRefusal(opts.envNames);
  if (refused !== undefined) throw refused;
  const env = transportEnv(opts);
  const callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  /** One headless call in its own fresh working directory, which is removed after the call. */
  const callInFreshDir = async (input: string) => {
    const cwd = opts.workdir.make();
    try {
      return await openSubscriptionTransport({
        spawn: opts.spawn,
        command: opts.command,
        env,
        cwd,
        callTimeoutMs,
      }).call(input);
    } finally {
      // A directory that cannot be removed is left empty in the temp dir: the call has no
      // tools, so it wrote nothing there. It is never a reason to end the run.
      try {
        opts.workdir.remove(cwd);
      } catch {}
    }
  };
  const sleep = opts.sleep ?? ((ms: number) => sleepMs(ms).then(() => undefined));
  const decides = (text: string) => subscriptionReplyDecision(text) !== undefined;
  const servedModels = new Set<string>();
  const noteServedModel = (events: readonly Record<string, unknown>[]) =>
    collectServedModels(events, servedModels);
  let calls = 0;
  let transientRetries = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let halt: SubscriptionRouteHalt | undefined;

  const stop = (code: SubscriptionHaltCode, detail: string): never => {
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
      async act(instruction, screenshot, codes = []) {
        // A halted model makes no further call.
        if (halt !== undefined) throw halt;
        // The message is built by the harness from the harness's own screenshot, before any
        // call: a throw here is a harness fault, never the agent's (CLAUDE.md section 6). Its
        // text is the API route's, byte for byte (`turnText`, #1434).
        let input: string;
        try {
          input = streamJsonUserMessage(screenshot, turnText(PLANNER_PROMPT, instruction, codes));
        } catch {
          return stop(
            "planner-input-unbuildable",
            "the model's input message could not be built from the screenshot; no call was made",
          );
        }
        for (;;) {
          let read: ReturnType<typeof readPlannerCall>;
          let events: Record<string, unknown>[] = [];
          try {
            calls += 1;
            const ran = await callInFreshDir(input);
            events = parseStream(ran.stdout) ?? [];
            read = readPlannerCall(ran.stdout, ran.stderr, ran.code, () => null, decides);
          } catch (error) {
            // The call passed the subscription auth check and ran another model: record it.
            if (error instanceof PlannerHalt && error.code === "planner-model-mismatch")
              noteServedModel(events);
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
          noteServedModel(events);
          promptTokens += read.usage.prompt ?? 0;
          completionTokens += read.usage.completion ?? 0;
          const stops = stopReasons(events);
          // A refusal is a failed call, never the agent's decision, whatever the text holds
          // (the API route's planner throws on it too; CLAUDE.md section 6).
          if (stops.includes("refusal"))
            return stop(
              "planner-refusal",
              "the model refused the request (stop_reason refusal); not an agent decision",
            );
          const call = { model: SUBSCRIPTION_MODEL, usage: read.usage };
          const completion = read.usage.completion;
          const truncated = (): never =>
            stop(
              "planner-output-truncated",
              `the reply was cut off at the ${OUTPUT_CEILING}-token output ceiling; a partial reply is not an agent decision`,
            );
          // A reply the CLI flags as cut off is a harness fault whatever its text decodes to, as
          // in the API route's planner (src/baseline/planner.ts throws on stop_reason max_tokens
          // and on output tokens above the ceiling; CLAUDE.md section 6): halt, before any
          // decision is returned. Exactly at the ceiling without max_tokens is not flagged. The
          // output count is read on its own here, so an unreadable sibling field (input_tokens,
          // a cache field) cannot hide a count above the ceiling, and any number above the
          // ceiling counts (a fraction, 2^53, 1e21, Infinity), as the API route throws on each.
          const output = reportedOutputTokens(events);
          if (stops.includes("max_tokens") || (output !== undefined && output > OUTPUT_CEILING))
            return truncated();
          const decision = subscriptionReplyDecision(read.text);
          // Any other stop reason on a decided reply (pause_turn, an unknown one) leaves it the
          // agent's, as in the API route's planner, which has no rule for them.
          if (decision !== undefined) return { calls: [call], decision };
          // A reply with no decision is the agent's turn only when it is known to be complete:
          // one at the ceiling may be cut off, so it halts too.
          if (completion !== undefined && completion >= OUTPUT_CEILING) return truncated();
          if (completion === undefined)
            return stop(
              "planner-output-unmeasured",
              "a reply with no decision reported no readable output-token count, so a cut-off cannot be ruled out",
            );
          if (stops.some((reason) => !COMPLETE_STOP_REASONS.includes(reason)))
            return stop(
              "planner-stop-reason-unknown",
              "a reply with no decision ended with a stop reason other than end_turn or stop_sequence",
            );
          return { calls: [call] };
        }
      },
    },
  };
}

/** Record every short model id named on a `system/init` event (never free text). */
function collectServedModels(events: readonly Record<string, unknown>[], into: Set<string>): void {
  for (const event of events)
    if (
      event.type === "system" &&
      event.subtype === "init" &&
      typeof event.model === "string" &&
      MODEL_ID.test(event.model)
    )
      into.add(event.model);
}

/**
 * Closed outcome of `myco plan preflight --probe-subscription` (#1321 item 3). Holds closed
 * fields only: no env values, no paths, no reply text.
 */
export interface SubscriptionProbeResult {
  readonly ok: boolean;
  readonly requestedModel: typeof SUBSCRIPTION_MODEL;
  /** Short model ids reported on `system/init` when the call passed auth check. */
  readonly servedModels: readonly string[];
  /** `"none"` only when every `system/init` event verified `apiKeySource: "none"`, else null. */
  readonly apiKeySource: typeof SUBSCRIPTION_KEY_SOURCE | null;
  /** Closed halt code when the probe failed, else null. */
  readonly haltCode: SubscriptionHaltCode | null;
}

const PROBE_INSTRUCTION = 'Probe only: reply with {"claim":"failure"}.';

/**
 * Parent-environment check for `--probe-subscription`, by NAME only (`subscriptionPreflight`).
 * Returns a closed failure result when any API-key or other-provider variable is set, else null.
 */
export function probeSubscriptionPreflight(
  envNames: readonly string[],
): SubscriptionProbeResult | null {
  const refused = preflightRefusal(envNames);
  if (refused === undefined) return null;
  return {
    ok: false,
    requestedModel: SUBSCRIPTION_MODEL,
    servedModels: [],
    apiKeySource: null,
    haltCode: refused.code,
  };
}

/**
 * Opt-in subscription probe for `myco plan preflight --probe-subscription` (#1321 item 3):
 * checks the parent environment by name (`subscriptionPreflight`), then makes ONE headless
 * Claude Code call in a fresh empty working directory (removed after the call) verifying
 * `apiKeySource: "none"` and served model `SUBSCRIPTION_MODEL` on every `system/init` event.
 * Never retries; fails closed with a `SubscriptionHaltCode` and leaks no env values, paths or
 * reply text. Throws `SubscriptionSeamRefused` when the seam shape itself is malformed.
 */
export async function probeSubscription(
  opts: SubscriptionModelOptions,
): Promise<SubscriptionProbeResult> {
  if (HCU_PLANNER_MODEL !== SUBSCRIPTION_MODEL)
    throw new Error("the subscription transport's model is not the API route's model");
  const shape = seamShapeProblem(opts);
  if (shape !== undefined) throw new SubscriptionSeamRefused(shape);
  const envFailure = probeSubscriptionPreflight(opts.envNames);
  if (envFailure !== null) return envFailure;
  const env = transportEnv(opts);
  const callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  let input: string;
  try {
    input = streamJsonUserMessage(PROBE_SCREENSHOT, `${PROMPT}\nTask: ${PROBE_INSTRUCTION}`);
  } catch {
    return {
      ok: false,
      requestedModel: SUBSCRIPTION_MODEL,
      servedModels: [],
      apiKeySource: null,
      haltCode: "planner-input-unbuildable",
    };
  }
  const decides = (text: string) => subscriptionReplyDecision(text) !== undefined;
  const fail = (
    haltCode: SubscriptionHaltCode,
    servedModels: readonly string[] = [],
    apiKeySource: typeof SUBSCRIPTION_KEY_SOURCE | null = null,
  ): SubscriptionProbeResult => ({
    ok: false,
    requestedModel: SUBSCRIPTION_MODEL,
    servedModels,
    apiKeySource,
    haltCode,
  });
  let events: Record<string, unknown>[] = [];
  let cwd: string | undefined;
  try {
    cwd = opts.workdir.make();
    const ran = await openSubscriptionTransport({
      spawn: opts.spawn,
      command: opts.command,
      env,
      cwd,
      callTimeoutMs,
    }).call(input);
    events = parseStream(ran.stdout) ?? [];
    readPlannerCall(ran.stdout, ran.stderr, ran.code, () => null, decides);
  } catch (error) {
    if (error instanceof PlannerHalt) {
      if (error.code === "planner-model-mismatch") {
        const models = new Set<string>();
        collectServedModels(events, models);
        return fail(error.code, [...models].sort(), SUBSCRIPTION_KEY_SOURCE);
      }
      return fail(error.code);
    }
    if (error instanceof PlannerTransient) return fail("planner-rate-limit");
    if (error instanceof SubscriptionPlannerFailure) return fail(error.code);
    return fail("planner-fault-unknown");
  } finally {
    if (cwd !== undefined) {
      try {
        opts.workdir.remove(cwd);
      } catch {}
    }
  }
  const models = new Set<string>();
  collectServedModels(events, models);
  const servedModels = [...models].sort();
  const stops = stopReasons(events);
  if (stops.includes("refusal"))
    return fail("planner-refusal", servedModels, SUBSCRIPTION_KEY_SOURCE);
  const output = reportedOutputTokens(events);
  if (stops.includes("max_tokens") || (output !== undefined && output > OUTPUT_CEILING))
    return fail("planner-output-truncated", servedModels, SUBSCRIPTION_KEY_SOURCE);
  return {
    ok: true,
    requestedModel: SUBSCRIPTION_MODEL,
    servedModels,
    apiKeySource: SUBSCRIPTION_KEY_SOURCE,
    haltCode: null,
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
