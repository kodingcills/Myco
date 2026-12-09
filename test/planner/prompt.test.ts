/** Track V planner slice 1 (#1224): the plan prompt template and builder. No model call. */
import { describe, expect, it } from "vitest";
import {
  PLAN_SCHEMA,
  PLANNER_DONE_CHECK_KINDS,
  parsePlan,
  validatePlan,
} from "../../src/planner/plan.ts";
import {
  buildPlanPrompt,
  PLAN_PROMPT_EXAMPLE,
  PLAN_PROMPT_TEMPLATE,
} from "../../src/planner/prompt.ts";

describe("plan prompt", () => {
  it("embeds an example that parses and validates", () => {
    const parsed = parsePlan(PLAN_PROMPT_EXAMPLE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(validatePlan(parsed.plan)).toEqual({ ok: true, order: ["edit-qty", "log-done"] });
  });

  it("fills the goal, schema, every allowed kind and the example, leaving no placeholder", () => {
    const prompt = buildPlanPrompt({ goal: "Update the quarterly sheet." });
    expect(prompt).toContain("Update the quarterly sheet.");
    expect(prompt).toContain(`"${PLAN_SCHEMA}"`);
    for (const kind of PLANNER_DONE_CHECK_KINDS) expect(prompt).toContain(`"${kind}"`);
    expect(prompt).toContain(PLAN_PROMPT_EXAMPLE);
    expect(prompt).not.toMatch(/\{\{[A-Z]+\}\}/);
    expect(PLAN_PROMPT_TEMPLATE).toContain("{{GOAL}}");
  });

  it("inserts the goal literally (no placeholder or $-pattern expansion)", () => {
    const goal = "Keep {{SCHEMA}} and $& and $1 as typed.";
    const prompt = buildPlanPrompt({ goal });
    expect(prompt).toContain(goal);
  });

  it("refuses an empty goal", () => {
    expect(() => buildPlanPrompt({ goal: "  " })).toThrow(/goal/);
  });
});
