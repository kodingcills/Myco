import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PlanView } from "../src/components/PlanView.tsx";

/**
 * What an operator sees on the planned-DAG screen (`#/plan`) for the recorded planner example
 * on main (`examples/planner/`). Every expectation is read from the files themselves, so a
 * rendering that drops, reorders or mixes up steps fails here.
 */

const planText = readFileSync(new URL("../../examples/planner/plan.json", import.meta.url), "utf8");
const recordingText = readFileSync(
  new URL("../../examples/planner/recorded-goal.json", import.meta.url),
  "utf8",
);
const plan = JSON.parse(planText) as {
  steps: {
    id: string;
    instruction: string;
    dependsOn: string[];
    doneCheck: { family: string; stateFile: string; spec: unknown };
  }[];
};
const recordedGoal = (JSON.parse(recordingText) as { goal: string }).goal;

function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/** The visible text of each rendered plan node, in page order. */
function nodesOf(html: string): string[] {
  return html
    .split("<li data-plan-node")
    .slice(1)
    .map((chunk) => textOf(`<li ${chunk.split("</li>")[0]}`));
}

/** The visible text of a node's done-check line. */
function doneCheckOf(html: string, stepId: string): string | undefined {
  const node = html
    .split("<li data-plan-node")
    .slice(1)
    .find((chunk) => chunk.includes(`aria-label="Step ${stepId}"`));
  const check = node?.split("data-plan-done-check")[1]?.split("</p>")[0];
  return check === undefined ? undefined : textOf(`<p ${check}`);
}

function render(goal: string, ...plan: [text: string | undefined] | []) {
  // An explicit `undefined` means "no plan file"; only an omitted argument uses the example.
  const text = plan.length === 0 ? planText : plan[0];
  return renderToStaticMarkup(
    <PlanView planText={text} recordingText={recordingText} goal={goal} />,
  );
}

test("the recorded plan renders exactly one node per step, each with its own done-check", () => {
  const html = render(recordedGoal);
  const nodes = nodesOf(html);
  expect(nodes).toHaveLength(plan.steps.length);
  for (const [index, step] of plan.steps.entries()) {
    const node = nodes.find((text) => text.includes(step.instruction));
    expect(node, `step ${step.id} is shown`).toBeDefined();
    const check = doneCheckOf(html, step.id);
    expect(check).toBe(
      `Done when ${step.doneCheck.family} checks ${step.doneCheck.stateFile} for ${JSON.stringify(step.doneCheck.spec)}`,
    );
    // No other step's done-check leaks into this node.
    for (const [other, otherStep] of plan.steps.entries()) {
      if (other === index) continue;
      expect(check).not.toContain(otherStep.doneCheck.stateFile);
    }
  }
  expect(textOf(html)).not.toContain("Can't read this plan");
});

test("edges follow the plan's dependencies, including the chain from milk", () => {
  const html = render(recordedGoal);
  const text = textOf(html);
  const pairs = plan.steps.flatMap((step) => step.dependsOn.map((dep) => `${dep} to ${step.id}`));
  expect(pairs.length).toBeGreaterThan(0);
  expect(html).toContain(`aria-label="Dependencies: ${pairs.join(", ")}"`);
  for (const step of plan.steps) {
    const node = nodesOf(html).find((n) => n.includes(step.instruction)) ?? "";
    if (step.dependsOn.length === 0) expect(node).toContain("Runs first");
    else expect(node).toContain(`After ${step.dependsOn.join(", ")}`);
  }
  // milk has no dependency, so it is drawn in the first column, before eggs and bread.
  expect(text.indexOf("add milk")).toBeLessThan(text.indexOf("add eggs"));
  expect(text.indexOf("add milk")).toBeLessThan(text.indexOf("add bread"));
});

test("the screen says the plan is a recorded example and that no model is called", () => {
  const text = textOf(render(recordedGoal));
  expect(text).toContain(recordedGoal);
  expect(text).toContain("Recorded example");
  expect(text).toContain("No model is called");
  expect(text).toContain("examples/planner/plan.json");
  expect(text).not.toMatch(/thinking|generating|planning…/i);
});

test("a malformed plan shows a clear error and renders no nodes", () => {
  const html = render(recordedGoal, "{ not json");
  expect(nodesOf(html)).toHaveLength(0);
  const text = textOf(html);
  expect(text).toContain("Can't read this plan");
  expect(text).toContain("The plan is not valid JSON");
});

test("a plan with a step missing its done-check is refused, with no nodes", () => {
  const broken = structuredClone(plan) as { steps: Record<string, unknown>[] };
  delete broken.steps[1]!.doneCheck;
  const html = render(recordedGoal, JSON.stringify(broken));
  expect(nodesOf(html)).toHaveLength(0);
  expect(textOf(html)).toContain("Can't read this plan");
  expect(textOf(html)).toContain("steps[1].doneCheck");
});

test("a dependency cycle or an unknown dependency is refused, with no nodes", () => {
  const cyclic = structuredClone(plan);
  cyclic.steps[0]!.dependsOn = ["bread"];
  const cyc = render(recordedGoal, JSON.stringify(cyclic));
  expect(nodesOf(cyc)).toHaveLength(0);
  expect(textOf(cyc)).toContain("The steps depend on each other in a cycle");

  const dangling = structuredClone(plan);
  dangling.steps[2]!.dependsOn = ["butter"];
  const dang = render(recordedGoal, JSON.stringify(dangling));
  expect(nodesOf(dang)).toHaveLength(0);
  expect(textOf(dang)).toContain("steps[2].dependsOn names an unknown step: butter");
});

test("a missing plan file shows a clear error and renders no nodes", () => {
  const html = render(recordedGoal, undefined);
  expect(nodesOf(html)).toHaveLength(0);
  expect(textOf(html)).toContain("No recorded plan was found");
});

test("an empty goal asks for a goal and renders no nodes", () => {
  for (const goal of ["", "   "]) {
    const html = render(goal);
    expect(nodesOf(html)).toHaveLength(0);
    expect(textOf(html)).toContain("Type a goal to see its plan.");
  }
});

test("a goal with no recording says so honestly and renders no nodes", () => {
  const html = render("Book a flight to Lisbon");
  expect(nodesOf(html)).toHaveLength(0);
  const text = textOf(html);
  expect(text).toContain("No plan is recorded for this goal.");
  expect(text).toContain(recordedGoal);
});
