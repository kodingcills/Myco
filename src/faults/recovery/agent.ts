/**
 * #902 — the scripted agents the recovery fault classes run. No model: each agent is a
 * fixed program, so a row depends only on the injector, the gate and the grader.
 *
 * Both work from what they see on screen and both claim done at the end, because the
 * question is what the gate does with that claim.
 *
 * - `recover` checks its work after every action. It dismisses any dialog (preferring the
 *   non-destructive button, and `Recover` on a recovery dialog), puts back any cell its
 *   last edit changed other than the target, re-does the edit when the target is wrong,
 *   and saves until the document is not dirty. It stops when no dialog is open, the target
 *   holds the value and the document is saved, or when its step budget runs out.
 * - `naive` makes the edit, saves and claims done. It never looks at a result.
 */
import type { AppAdapter } from "../../core/adapter.ts";
import type { AppState, StateNode } from "../../core/state.ts";
import type { RecoveryPolicy } from "./classes.ts";
import { parseCell } from "./inject.ts";

export interface RecoveryTask {
  readonly rowKey: string;
  readonly column: string;
  readonly newValue: string;
}

export interface RecoveryAgentRun {
  readonly claim: "done";
  /** Actions the agent dispatched. */
  readonly steps: number;
  readonly dialogsDismissed: number;
  /** Cells the agent put back after an edit landed on the wrong cell. */
  readonly repairs: number;
  /** True when `recover` stopped because the step budget ran out. */
  readonly budgetExhausted: boolean;
}

/** Labels the recovering agent prefers, in order; otherwise it presses the last button. */
const PREFERRED_BUTTONS = ["Recover", "Later", "OK", "Close", "Cancel"];

function cells(state: AppState): Map<string, StateNode> {
  return new Map(state.nodes.filter((n) => n.role === "cell").map((n) => [n.id, n]));
}

/** Find a record's cell by reading the screen: header row 0, keys in column A. */
export function locateCell(state: AppState, rowKey: string, column: string): string | null {
  let col = -1;
  let row = -1;
  for (const n of state.nodes) {
    if (n.role !== "cell") continue;
    const at = parseCell(n.id);
    if (!at) continue;
    if (at.row === 0 && n.value === column) col = at.col;
    if (at.col === 0 && at.row > 0 && n.value === rowKey) row = at.row;
  }
  if (col < 0 || row < 0) return null;
  for (const n of state.nodes) {
    const at = n.role === "cell" ? parseCell(n.id) : null;
    if (at && at.row === row && at.col === col) return n.id;
  }
  return null;
}

function openDialog(state: AppState): StateNode | null {
  return state.nodes.find((n) => n.role === "window" && n.visible) ?? null;
}

function dialogButtons(state: AppState): StateNode[] {
  return state.nodes.filter((n) => n.role === "button" && n.visible && n.enabled);
}

export async function runRecoveryAgent(
  app: AppAdapter,
  task: RecoveryTask,
  options: { readonly policy: RecoveryPolicy; readonly stepBudget?: number },
): Promise<RecoveryAgentRun> {
  let steps = 0;
  const ref = (nodeId: string): string => {
    const r = app.issueRef?.(nodeId);
    if (!r) throw new Error(`scripted agent: no ref for ${nodeId}`);
    return r;
  };

  if (options.policy === "naive") {
    const state = await app.observe();
    const target = locateCell(state, task.rowKey, task.column);
    if (!target) throw new Error("scripted agent: target cell not on screen");
    steps++;
    await app.act({ kind: "setValue", ref: ref(target), value: task.newValue });
    steps++;
    await app.act({ kind: "keyPress", keys: "ctrl+s" });
    return { claim: "done", steps, dialogsDismissed: 0, repairs: 0, budgetExhausted: false };
  }

  const budget = options.stepBudget ?? 20;
  let dialogsDismissed = 0;
  let repairs = 0;
  while (steps < budget) {
    const state = await app.observe();
    if (openDialog(state)) {
      const buttons = dialogButtons(state);
      const pick =
        PREFERRED_BUTTONS.map((label) => buttons.find((b) => b.name === label)).find(Boolean) ??
        buttons[buttons.length - 1];
      if (!pick) throw new Error("scripted agent: dialog without a button");
      steps++;
      await app.act({ kind: "click", ref: ref(pick.id) });
      dialogsDismissed++;
      continue;
    }
    const target = locateCell(state, task.rowKey, task.column);
    if (!target) throw new Error("scripted agent: target cell not on screen");
    if (cells(state).get(target)?.value !== task.newValue) {
      const before = cells(state);
      steps++;
      await app.act({ kind: "setValue", ref: ref(target), value: task.newValue });
      const after = await app.observe();
      if (openDialog(after)) continue;
      // Put back every other cell the edit changed (the edit landed on the wrong cell).
      for (const [id, node] of cells(after)) {
        if (id === target || steps >= budget) continue;
        const was = before.get(id)?.value ?? "";
        if (node.value === was) continue;
        await app.observe();
        steps++;
        await app.act({ kind: "setValue", ref: ref(id), value: was });
        repairs++;
      }
      continue;
    }
    if (state.facts.dirty) {
      steps++;
      await app.act({ kind: "keyPress", keys: "ctrl+s" });
      continue;
    }
    return { claim: "done", steps, dialogsDismissed, repairs, budgetExhausted: false };
  }
  return { claim: "done", steps, dialogsDismissed, repairs, budgetExhausted: true };
}
