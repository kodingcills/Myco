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

/** The declared policy, recorded in the gate arm's reviewed config (and so its plan hash). */
export const HCU_LOOP_POLICY = {
  schema: "myco.hcu-loop-policy/1",
  stepBudget: 30,
  routingRefused: "spends-step-and-ends-trial",
  invalidAction: "spends-nothing-and-ends-trial",
  screenshots:
    "one-per-step:before-first-action-and-after-each-sent-action;unused-not-saved;none-after-budget-or-end",
} as const;

export type HcuLoopPolicy = typeof HCU_LOOP_POLICY;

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
