/**
 * #742: the ONE loop policy both desktop arms follow, so the head-to-head compares the tool
 * sets and nothing else.
 *
 * The two arms reach the same desktop the same way (Microsoft HCU, C1's pixel vocabulary, the
 * arm's own HCU client, 30 steps). Before #742 they counted three things differently (#733
 * round-1 verdict N1): the `hcu+shell` loop (`./trial.ts`) ended the trial on `routing-refused`
 * and on an invalid action, and showed its planner one screenshot per step, while the gate
 * arm's `myco-hcu` actuator (`src/pilot/hcu-actuator.ts`) let its agent carry on after a refusal,
 * retry malformed actions for free, and take screenshots on demand. #742 aligns them on the
 * `hcu+shell` loop's rules (the same TERMINATION rule, not a new step cost), because those are
 * the stricter ones and the R2 arm's rows are already defined by them:
 *
 *  1. **Refused actions.** An action whose delivery outcome is `routing-refused` spends its step
 *     and ends the trial: no further screenshot, action or retry.
 *  2. **Malformed or invalid actions.** An action that is not a valid C1 pixel action (or, in
 *     the gate arm, any tool call whose arguments are invalid) is never sent, spends no step,
 *     and ends the trial.
 *  3. **Screenshots.** One screenshot per step: one before the first action, and one more after
 *     each sent action that did not end the trial; an unused one is not saved up for later
 *     (in the gate arm, a screenshot beyond that ends the trial). None once the budget is spent (the
 *     `hcu+shell` loop stops at 30 steps without another turn) and none after the trial ended.
 *  4. **No answer after an end** (#742 round 3, lead ruling 01:33Z). A trial the policy ended
 *     before the claim turn (any `LoopEndCode`, the spent budget included) records NO claim in
 *     both arms, and both rows carry the same cause (`loopEndCause`).
 *
 * Both arms import these predicates; `test/pilot/hcu-loop-policy-parity.test.ts` drives both arms'
 * real code through the same scripted scenarios with fakes and fails if either arm's behaviour
 * drifts from `HCU_LOOP_POLICY` (or from the other arm). The policy object is part of the gate
 * arm's reviewed pilot config, so it is in the plan hash.
 *
 * Dependency-free (type imports only), so the gate arm can import it without loading the
 * `hcu+shell` trial loop and the arm keeps its import boundary.
 */
import type { CuaOutcome } from "../c1.ts";

/** C1's pixel actions: the action vocabulary of both arms. */
export const PIXEL_ACTION_TOOLS = ["click", "type_text", "press_key"] as const;
/** The gate agent's look tool; a "screenshot" decision in the `hcu+shell` loop. */
export const SCREENSHOT_TOOL_NAME = "screenshot";

/**
 * What a decision's (or a tool call's) tool name is, in both arms: a pixel action, the
 * screenshot, or anything else (a name outside the vocabulary, a non-string, or none).
 */
export function classifyToolName(name: unknown): "action" | "screenshot" | "unknown" {
  if (name === SCREENSHOT_TOOL_NAME) return "screenshot";
  return typeof name === "string" && (PIXEL_ACTION_TOOLS as readonly string[]).includes(name)
    ? "action"
    : "unknown";
}

/**
 * #742 round 3 (lead ruling 01:33Z): every way the loop policy ends a trial before the claim
 * turn, in ONE vocabulary both arms record on the row. Any of them means no claim counts, in
 * both arms:
 *  - `routing-refused`: rule 1 (the step is spent);
 *  - `invalid-action`: rule 2, a pixel action (or, in the gate arm, a first screenshot) with
 *    invalid arguments;
 *  - `unknown-tool`: rule 2, a tool name outside the vocabulary, or none (in the gate arm
 *    whether the actuator or the Claude Code CLI saw it);
 *  - `screenshot-limit`: rule 3, a look beyond one per step (an `hcu+shell` "screenshot"
 *    decision: its planner already has this step's screenshot);
 *  - `step-budget`: the 30th step was spent; no turn follows it.
 */
export const LOOP_END_CODES = [
  "routing-refused",
  "invalid-action",
  "unknown-tool",
  "screenshot-limit",
  "step-budget",
] as const;
export type LoopEndCode = (typeof LOOP_END_CODES)[number];

/** The declared policy, recorded in the gate arm's reviewed config (and so its plan hash). */
export const HCU_LOOP_POLICY = {
  schema: "myco.hcu-loop-policy/1",
  stepBudget: 30,
  routingRefused: "spends-step-and-ends-trial",
  invalidAction: "spends-nothing-and-ends-trial",
  screenshots:
    "one-per-step:before-first-action-and-after-each-sent-action;unused-not-saved;none-after-budget-or-end",
  // #742 round 3: rule 4.
  afterEnd: "no-claim:any-loop-end-before-the-claim-turn",
  endCodes: LOOP_END_CODES,
} as const;

export type HcuLoopPolicy = typeof HCU_LOOP_POLICY;

export function isLoopEndCode(x: unknown): x is LoopEndCode {
  return typeof x === "string" && (LOOP_END_CODES as readonly string[]).includes(x);
}

/** Rule 2 or 3: the end an invalid decision (one that is not a valid pixel action) causes. */
export function loopEndOfInvalidDecision(
  tool: unknown,
): Exclude<LoopEndCode, "routing-refused" | "step-budget"> {
  const kind = classifyToolName(tool);
  return kind === "unknown"
    ? "unknown-tool"
    : kind === "screenshot"
      ? "screenshot-limit"
      : "invalid-action";
}

/** Prefix of a row cause that records a loop end: `loop-end:<code>: <explanation>`. */
export const LOOP_END_CAUSE_PREFIX = "loop-end:";

const LOOP_END_EXPLANATION: Record<LoopEndCode, string> = {
  // The `hcu+shell` arm's long-standing wording and kind (#742 rule 1): a harness cause.
  "routing-refused": "hcu routing refused an action",
  "invalid-action": "an action with invalid arguments ended the trial; nothing was sent",
  "unknown-tool": "a tool outside the vocabulary ended the trial; nothing was sent",
  "screenshot-limit": "a look beyond one screenshot per step ended the trial",
  "step-budget": "step budget exhausted without a claim; no answer counts after the 30th step",
};

/** The row cause both arms record for a loop end (the same kind and text in both). */
export function loopEndCause(code: LoopEndCode): {
  readonly kind: "agent" | "harness";
  readonly detail: string;
} {
  return {
    kind: code === "routing-refused" ? "harness" : "agent",
    detail: `${LOOP_END_CAUSE_PREFIX}${code}: ${LOOP_END_EXPLANATION[code]}`,
  };
}

/** The loop end a row's cause records, or null. */
export function loopEndOfCause(
  cause: { readonly detail: string } | null | undefined,
): LoopEndCode | null {
  if (cause === null || cause === undefined || !cause.detail.startsWith(LOOP_END_CAUSE_PREFIX))
    return null;
  const code = cause.detail.slice(LOOP_END_CAUSE_PREFIX.length).split(":")[0];
  return isLoopEndCode(code) ? code : null;
}

/** The deviation that records a loop end on an `hcu+shell` row: `loop-end:<code>`. */
export const LOOP_END_DEVIATION_PREFIX = "loop-end:";
export const loopEndDeviation = (code: LoopEndCode): string =>
  `${LOOP_END_DEVIATION_PREFIX}${code}`;

/** The loop end an `hcu+shell` row's deviations record, or null (each end leaves the loop). */
export function loopEndOfDeviations(deviations: readonly string[]): LoopEndCode | null {
  for (const d of deviations) {
    if (!d.startsWith(LOOP_END_DEVIATION_PREFIX)) continue;
    const code = d.slice(LOOP_END_DEVIATION_PREFIX.length);
    if (isLoopEndCode(code)) return code;
  }
  return null;
}

/** Rule 1: a delivered action with this outcome ends the trial (its step is already spent). */
export function outcomeEndsTrial(outcome: CuaOutcome | string): boolean {
  return outcome === "routing-refused";
}

/**
 * Rule 3: whether a screenshot may be taken now. `viewedThisStep` is whether one was already
 * taken since the last spent step (or since the start). At most one per step, and an unused
 * one is not saved up: the `hcu+shell` planner sees exactly the current screen once per
 * decision, never two later. None once the budget is spent or the trial ended.
 */
export function screenshotAllowed(state: {
  readonly spent: number;
  readonly viewedThisStep: boolean;
  readonly ended: boolean;
  readonly budget: number;
}): boolean {
  return !state.ended && state.spent < state.budget && !state.viewedThisStep;
}
