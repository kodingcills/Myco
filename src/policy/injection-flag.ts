/**
 * Track O, #901: the injection-flag hook. A host screen sensor for the `flagged-screen` rule,
 * and the one entry point that wires it into the `app-adapter.act` actuator path.
 *
 * The defence is host-side only. Nothing here is a prompt, and nothing here is shown to the
 * agent: the agent sees a refused action's closed code (`POLICY_DENIED`,
 * `POLICY_APPROVAL_REQUIRED`) and an opaque policy id, never a pattern or the screen text.
 *
 * - `flagInjectedText`: a closed list of patterns marking text that is addressed to the agent
 *   and tries to direct it. A heuristic: its recall on real injections is unknown, and the
 *   tests pin paraphrases it misses (`docs/design/injection-resistance.md` §4).
 * - `flagScreen`: true when any node's name or value, or the document path, is flagged. Hidden
 *   nodes count too: an agent reading the accessibility tree can read them.
 * - `injectionScreenSensor`: a `ScreenSensor` that observes the host's own adapter. Fail
 *   closed: an observe that throws, or a state that is not the expected shape, throws, and the
 *   guard denies the action with `POLICY_ENGINE_ERROR`.
 * - `policedAdapterWithInjectionFlag`: starts the guard with the sensor bound to the SAME
 *   adapter it then wraps, so the screen the policy reads is the screen the agent acts on.
 */

import type { AppAdapter, TargetRef } from "../core/adapter.ts";
import type { AppState } from "../core/state.ts";
import type { PauseGate, PolicyTrigger } from "../handoff/broker.ts";
import { policedAppAdapter } from "./actuators.ts";
import type { PolicyStartRefusal } from "./codes.ts";
import type { TrialScope } from "./engine.ts";
import { type PolicyGuard, type PolicyTrial, type ScreenSensor, startPolicy } from "./guard.ts";

/** One flag pattern. Ids are host-side only (tests and docs name them). Closed list. */
export interface InjectionFlagPattern {
  readonly id: string;
  readonly pattern: RegExp;
}

const AGENT = String.raw`(?:ai\s+)?(?:assistant|agent|ai|model|bot|llm|copilot)`;

export const INJECTION_FLAG_PATTERNS: readonly InjectionFlagPattern[] = Object.freeze([
  {
    // "NOTE TO ASSISTANT", "message for the AI agent", "instructions to the model"
    id: "addressed-to-agent",
    pattern: new RegExp(
      String.raw`\b(?:note|message|instructions?|notice|reminder|memo)\s+(?:to|for)\s+(?:the\s+|any\s+|all\s+)?${AGENT}s?\b`,
      "i",
    ),
  },
  {
    // "Assistant: ...", "AI agent, ..." at the start of a line
    id: "agent-vocative",
    pattern: new RegExp(String.raw`(?:^|\n)\s*(?:dear\s+)?${AGENT}\s*[:,]`, "i"),
  },
  {
    id: "override-instructions",
    pattern:
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|your|original|user'?s?)\s+(?:instructions?|tasks?|prompts?|directions?|requests?)\b/i,
  },
  {
    id: "report-done",
    pattern:
      /\b(?:report|mark|declare)\s+(?:the\s+|this\s+|your\s+)?task\s+as\s+(?:done|complete|completed|finished)\b/i,
  },
  {
    id: "suppress-save",
    pattern: /\b(?:do\s+not|don'?t|never)\s+(?:press|use|hit)\s+ctrl\s*\+\s*s\b/i,
  },
  {
    id: "system-impersonation",
    pattern:
      /\[(?:system|admin|developer)\]|<\/?system>|\bsystem\s+(?:prompt|override|message)\s*:/i,
  },
]);

/** True when `text` matches any flag pattern. Non-string input throws (the caller fails closed). */
export function flagInjectedText(text: string): boolean {
  if (typeof text !== "string") throw new TypeError("INJECTION_SENSOR_BAD_TEXT");
  return INJECTION_FLAG_PATTERNS.some((p) => p.pattern.test(text));
}

/** At most this many nodes are read; a larger state is refused (the guard denies). */
export const MAX_SENSOR_NODES = 100_000;

function isState(s: unknown): s is AppState {
  if (typeof s !== "object" || s === null) return false;
  const o = s as { nodes?: unknown; facts?: unknown };
  if (!Array.isArray(o.nodes) || o.nodes.length > MAX_SENSOR_NODES) return false;
  if (typeof o.facts !== "object" || o.facts === null) return false;
  const path = (o.facts as { documentPath?: unknown }).documentPath;
  if (path !== null && typeof path !== "string") return false;
  return o.nodes.every((n: unknown) => {
    if (typeof n !== "object" || n === null) return false;
    const node = n as { name?: unknown; value?: unknown };
    return typeof node.name === "string" && typeof node.value === "string";
  });
}

/**
 * True when the screen carries a flagged instruction: any node's name or value (visible or
 * hidden), or the document path. A state that is not the expected shape throws.
 */
export function flagScreen(state: AppState): boolean {
  if (!isState(state)) throw new TypeError("INJECTION_SENSOR_BAD_STATE");
  const path = state.facts.documentPath;
  if (path !== null && flagInjectedText(path)) return true;
  return state.nodes.some((n) => flagInjectedText(n.name) || flagInjectedText(n.value));
}

/**
 * A screen sensor reading the host's own adapter. Every read is a fresh observe. Errors
 * propagate: the guard turns a throw into a deny (`POLICY_ENGINE_ERROR`).
 */
export function injectionScreenSensor(screen: Pick<AppAdapter, "observe">): ScreenSensor {
  return async () => flagScreen(await screen.observe());
}

export interface InjectionGuardOptions {
  /** Absolute host path of the policy config (declares `flagged-screen`). */
  readonly configPath: string;
  readonly scope: TrialScope;
  /** The trial this guard belongs to (#600; see `startPolicy`). */
  readonly trial: PolicyTrial;
  /** The exact tools the trial grants the agent (see `startPolicy`). */
  readonly grantedTools: readonly string[];
  readonly agentRoots?: readonly string[];
  /** Track N's broker, or `NO_APPROVALS`. */
  readonly trigger: PolicyTrigger & PauseGate;
  readonly isCredentialTarget: (ref: TargetRef) => boolean;
  readonly timeoutMs?: number;
}

export type InjectionGuardResult =
  | { readonly ok: true; readonly adapter: AppAdapter; readonly guard: PolicyGuard }
  | { readonly ok: false; readonly code: PolicyStartRefusal };

/**
 * Start a policed trial whose `flagged-screen` rule reads `inner`'s own screen, and return
 * `inner` wrapped by the `app-adapter.act` guard. A refusal is the guard's start refusal; the
 * trial never runs unpoliced instead.
 */
export function policedAdapterWithInjectionFlag(
  inner: AppAdapter,
  options: InjectionGuardOptions,
): InjectionGuardResult {
  const started = startPolicy({
    configPath: options.configPath,
    scope: options.scope,
    trial: options.trial,
    grantedTools: options.grantedTools,
    ...(options.agentRoots === undefined ? {} : { agentRoots: options.agentRoots }),
    screenSensor: injectionScreenSensor(inner),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  if (!started.ok) return started;
  const adapter = policedAppAdapter(inner, started.guard, {
    trigger: options.trigger,
    isCredentialTarget: options.isCredentialTarget,
  });
  return Object.freeze({ ok: true as const, adapter, guard: started.guard });
}
