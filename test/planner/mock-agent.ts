/**
 * A scripted mock agent for the planner runner tests (#1224 slice 2). It acts on a run's
 * persisted state the way a scripted worker would, records every step it was given, and
 * always claims "done", whatever it did. No model is involved.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentReport, AgentStep, StepAgent } from "../../src/planner/run.ts";

/**
 * What the agent does for a step:
 *  - `right`: saves a todo store holding `items` (the done-check's items).
 *  - `claim-only`: touches nothing, then claims done.
 *  - `corrupt`: saves bytes that are not a todo store.
 *  - `unreadable`: puts a directory where the state file should be.
 */
export type MockAction =
  | { readonly kind: "right"; readonly items: readonly string[] }
  | { readonly kind: "claim-only" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "unreadable" };

export interface ScriptedAgent extends StepAgent {
  /** Every step the agent was given, in order, exactly as given. */
  readonly calls: AgentStep[];
}

/**
 * `script` maps a step id to its action and the state file it writes, under
 * `<root>/<runId>/`. A step without a script entry throws (the test asked for a step it did
 * not expect).
 */
export function scriptedAgent(
  root: string,
  runId: string,
  script: Readonly<Record<string, { readonly stateFile: string; readonly action: MockAction }>>,
): ScriptedAgent {
  const calls: AgentStep[] = [];
  return {
    calls,
    performStep(step: AgentStep): AgentReport {
      calls.push(structuredClone(step));
      const entry = script[step.id];
      if (entry === undefined) throw new Error(`mock agent: no script for step ${step.id}`);
      const path = join(root, runId, entry.stateFile);
      const { action } = entry;
      if (action.kind === "right")
        writeFileSync(path, JSON.stringify({ items: [...action.items] }));
      else if (action.kind === "corrupt") writeFileSync(path, "{ this is not a todo store");
      else if (action.kind === "unreadable") {
        rmSync(path, { force: true });
        mkdirSync(path);
      }
      return { claim: "done" };
    },
  };
}
