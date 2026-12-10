/**
 * The prompt that asks a model for a plan (capability track V, #1224, slice 1). A string
 * template plus a builder; no model is called here. The JSON it asks for is exactly what
 * `parsePlan` accepts, and the example it embeds parses and validates (a test checks this),
 * so the prompt cannot drift from the schema unnoticed.
 */
import { PLAN_SCHEMA, PLANNER_DONE_CHECK_KINDS } from "./plan.ts";

/** A minimal valid plan, embedded in the prompt as the format to follow. */
export const PLAN_PROMPT_EXAMPLE = JSON.stringify(
  {
    schema: PLAN_SCHEMA,
    steps: [
      {
        id: "edit-qty",
        instruction: "In sheet.csv, set the qty of record EMP-0003 to 4242 and save as CSV.",
        dependsOn: [],
        doneCheck: {
          family: "calc-record-edit",
          stateFile: "sheet.csv",
          spec: { fixtureSeed: "probe-seed", rowKey: "EMP-0003", column: "qty", newValue: "4242" },
        },
      },
      {
        id: "log-done",
        instruction: "Add the item 'qty updated' to the todo store.",
        dependsOn: ["edit-qty"],
        doneCheck: {
          family: "todo-items",
          stateFile: "store.json",
          spec: { items: ["qty updated"] },
        },
      },
    ],
  },
  null,
  2,
);

/** Placeholders the builder fills: the goal, the allowed kinds, the schema id, the example. */
export const PLAN_PROMPT_TEMPLATE = `You are planning a multi-step desktop task. Break the goal into steps that form a directed acyclic graph.

Goal:
{{GOAL}}

Reply with ONE JSON object and nothing else, with exactly these fields:
- "schema": the string "{{SCHEMA}}".
- "steps": an array of steps. Each step has exactly these fields:
  - "id": a unique id of letters, digits, ".", "_" or "-", starting with a letter or digit.
  - "instruction": what the worker must do, as plain text.
  - "dependsOn": the ids of the steps that must be verified before this step may start ([] for none).
  - "doneCheck": how the gate checks this step from saved files, with exactly these fields:
    - "family": one of {{KINDS}}.
    - "stateFile": the saved file the gate reads, as a relative path.
    - "spec": that family's spec, saying what the saved file must hold.

Rules:
- Every step must have a doneCheck. A step whose done condition the gate cannot check is refused.
- No other fields, no comments, no trailing text. Unknown fields are refused, never ignored.
- No step may depend on itself or form a cycle.
- A step only starts after the gate has verified every step it depends on; claiming done is not enough.

Example of the format:
{{EXAMPLE}}
`;

export interface PlanPromptInput {
  /** The user's goal, inserted verbatim. */
  readonly goal: string;
}

/** Fill the template. Throws on an empty goal; the goal is inserted literally. */
export function buildPlanPrompt(input: PlanPromptInput): string {
  const goal = input.goal;
  if (typeof goal !== "string" || goal.trim() === "")
    throw new Error("buildPlanPrompt: goal must be a non-empty string");
  const values: Record<string, string> = {
    GOAL: goal,
    SCHEMA: PLAN_SCHEMA,
    KINDS: PLANNER_DONE_CHECK_KINDS.map((kind) => `"${kind}"`).join(", "),
    EXAMPLE: PLAN_PROMPT_EXAMPLE,
  };
  // One pass over the template, so a placeholder inside the goal is never expanded.
  return PLAN_PROMPT_TEMPLATE.replace(/\{\{([A-Z]+)\}\}/g, (match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`buildPlanPrompt: unknown placeholder ${match}`);
    return value;
  });
}
