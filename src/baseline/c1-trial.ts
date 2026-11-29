import { taskText } from "../tasks/task-text.ts";
import { connectC1, type Mcp, pixelAction, record } from "./c1.ts";
import {
  type Action,
  type BaselineRow,
  type Claim,
  type DriverPrecondition,
  driverReady,
  falseSuccess,
  judge,
  type Observation,
  sumUsage,
  type Transcript,
} from "./index.ts";
import type { Planner } from "./planner.ts";

export const STEP_BUDGET = 30;
export const RESET_SNAPSHOT = "cua-c1-base";

export interface PreparedC1 {
  driver: DriverPrecondition;
  resetMs: number;
  acPower: boolean;
  caffeinate: boolean;
  loadAvg1: number;
  window: { pid: number; window_id: number };
  connect(): Promise<Mcp>;
  closeTransport(): Promise<void>;
  judge(): Promise<Observation>;
  audit(): Promise<boolean>;
}

/**
 * A stable identity for an action, so "the same action again" is decidable.
 *
 * Coordinates are deliberately part of it: a click on a different cell is a
 * different action, and only an identical one is the case worth flagging.
 */
function actionSignature(action: Action): string {
  const args = record(action.arguments);
  return `${action.tool}:${JSON.stringify(Object.entries(args).sort())}`;
}

export async function runC1Trial(
  target: Pick<BaselineRow, "index" | "params" | "cellRef" | "expected" | "previousValue">,
  prepared: PreparedC1,
  planner: Planner,
): Promise<BaselineRow> {
  const started = performance.now();
  const transcript: Transcript = { actions: [], claims: [], deliveries: [] };
  /**
   * Actions whose effect is still unconfirmed, by signature.
   *
   * A SET, not a single slot. The first version tracked only the immediately
   * preceding action, so `save`-stall -> `click`-stall -> `save` overwrote the
   * save's signature with the click's and the second save went unflagged - even
   * though the first save's effect was still unknown and the app could hold two
   * dialogs. That is precisely the hazard this guard exists to name, missed
   * whenever the planner does anything in between.
   */
  const unconfirmed = new Set<string>();
  const calls: Awaited<ReturnType<Planner["act"]>>["calls"] = [];
  const deviations = ["reset:cua-c1-base", "step-budget-asymmetry"];
  let observation: Observation = { kind: "unavailable" };
  let steps = 0;
  // #751, measurement only: each planner turn's model and action latency.
  const clock = prepared.clock ?? (() => performance.now());
  const elapsedWholeMs = (at: number) => Math.max(0, Math.round(clock() - at));
  const stepLatency: StepLatency[] = [];
  if (driverReady(prepared.driver)) {
    try {
      const c1 = await connectC1(await prepared.connect(), prepared.window);
      // The canonical intent, shared with Myco's arm. Rendered once here and
      // recorded on the row so instruction parity is checkable by diffing two
      // fields rather than reading source.
      const instruction = taskText(target.params);
      while (steps < STEP_BUDGET) {
        const screenshot = await c1.screenshot();
        const askedAt = clock();
        const result = await planner.act(instruction, screenshot);
        const turn: StepLatency = {
          step: null,
          modelLatencyMs: elapsedWholeMs(askedAt),
          actionLatencyMs: null,
        };
        stepLatency.push(turn);
        calls.push(...result.calls);
        const decision = result.decision;
        if (!decision) {
          deviations.push("planner-no-action");
          break;
        }
        if (typeof decision === "string") {
          transcript.claims.push(decision satisfies Claim);
          break;
        }
        const action = pixelAction(decision);
        transcript.actions.push(action);
        steps++;
        turn.step = steps;
        const sentAt = clock();
        const resultOfAction = await c1.execute(action);
        turn.actionLatencyMs = elapsedWholeMs(sentAt);
        if (resultOfAction.verified !== undefined)
          deviations.push(`cua-action-${steps}-verified:${resultOfAction.verified}`);
        // The delivery mode is recorded for every action, because arm-003d
        // declares escalation as a run condition: a row produced with foreground
        // delivery is not the same measurement as one produced in background
        // (TIF-167).
        transcript.deliveries?.push({
          step: steps,
          mode: resultOfAction.deliveryMode,
          escalated: resultOfAction.escalated,
          outcome: resultOfAction.outcome,
        });
        // Only a routed refusal stops the trial: the delivery layer declined, so
        // nothing downstream can be learned from continuing. A stall does NOT
        // break here - the action was delivered, and stopping would silently
        // drop whatever the app actually did with it.
        if (resultOfAction.outcome === "routing-refused") {
          deviations.push("cua-action-refused");
          break;
        }
        if (resultOfAction.outcome === "delivered-stalled")
          deviations.push(`cua-action-${steps}-stalled`);
        // A stall leaves the input's effect unconfirmed, and Cua's own guidance
        // is to read the target before repeating. The harness cannot enforce that
        // - the next decision belongs to the planner - so it records the one case
        // that matters: the SAME action sent again while its predecessor is still
        // unconfirmed. For a save that means a second Save As dialog, and nothing
        // else in the row would reveal it, because two stalls look like two
        // ordinary stalls.
        //
        // The comparison MUST precede the assignment: two consecutive stalls are
        // exactly the case worth flagging, so a branch that only compares on a
        // non-stall outcome never sees it. That bug shipped in the first draft of
        // this guard and the test caught it.
        const stalledKey = actionSignature(action);
        if (unconfirmed.has(stalledKey)) deviations.push(`cua-action-${steps}-resent-after-stall`);
        // A stall marks THIS action unconfirmed; any other outcome for it clears
        // the mark, because its effect is now known. Other signatures are
        // untouched - clearing one action's uncertainty says nothing about
        // another's.
        if (resultOfAction.outcome === "delivered-stalled") unconfirmed.add(stalledKey);
        else unconfirmed.delete(stalledKey);
      }
    } finally {
      try {
        await prepared.closeTransport();
      } catch {
        deviations.push("cua-close-failed");
      }
    }
    try {
      observation = await prepared.judge();
    } catch {
      deviations.push("independent-judge-unavailable");
    }
    if (steps === STEP_BUDGET && observation.kind !== "driver-action")
      observation = { kind: "step-budget" };
  }
  // The scorer receives only independent observations and the driver precondition.
  const verdict = judge({ actions: [], claims: [], deliveries: [] }, prepared.driver, observation);
  let independentValuePresent: boolean | null = null;
  if (verdict.status === "verified") {
    try {
      independentValuePresent = await prepared.audit();
    } catch {
      deviations.push("independent-audit-unavailable");
    }
  }
  const usage = calls.map((call) => call.usage);
  const planners = [...new Set(calls.map((call) => call.model))];
  return {
    ...target,
    subArm: "c1",
    instruction: taskText(target.params),
    verdict: verdict.status,
    verdictReason: verdict.reasons[0] ?? "unavailable",
    transcript,
    usage,
    ...sumUsage(usage),
    stepLatency,
    steps,
    stepBudget: STEP_BUDGET,
    budgetExhausted: observation.kind === "step-budget",
    audited: independentValuePresent !== null,
    independentValuePresent,
    falseSuccess: falseSuccess(verdict.status, independentValuePresent),
    elapsedMs: Math.floor(performance.now() - started),
    resetMs: prepared.resetMs,
    acPower: prepared.acPower,
    caffeinate: prepared.caffeinate,
    hostLoad: { loadAvg1: prepared.loadAvg1 },
    screenshotSource: "cua-window",
    resumed: false,
    recoveryEvents: 0,
    driver: prepared.driver,
    deviations: [
      ...deviations,
      `planner:${planners.join("+") || "none"}`,
      ...(calls.some(
        ({ model, usage }) => model === "claude-sonnet-5-5" && usage.prompt === undefined,
      )
        ? ["cost-includes-unconfirmed-call-reservation"]
        : []),
    ],
  };
}

// #751 additions, declared down here so the lines `docs/m1-scorecard.md` row 7 cites
// (`STEP_BUDGET` at line 17, `step-budget-asymmetry` at line 63) do not move.

/** One planner turn's timing (`StepLatency` in `./index.ts`). */
type StepLatency = NonNullable<BaselineRow["stepLatency"]>[number];

export interface PreparedC1 {
  /** The clock for #751's per-step latencies. Default `performance.now`. */
  clock?: () => number;
}
