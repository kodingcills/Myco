import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { type OpenedFile, PlanView } from "../src/components/PlanView.tsx";
import { formatExitPhrase, planCodeLabel } from "../src/data/plan-codes.ts";

/**
 * #1305: on `#/plan` an operator opens their own plan file and the trace `myco plan run --trace`
 * wrote for it, and sees that plan's DAG with each step's verdict from that trace. The opened
 * fixtures were made on main with the repo's own offline command (see
 * `viewer/fixtures/plan/README.md`). Every expectation is read from the opened files, and the
 * bundled example is always passed too, so a screen that shows the bundled run instead of the
 * opened one fails here.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const bundledPlan = read("../../examples/planner/plan.json");
const bundledRecording = read("../../examples/planner/recorded-goal.json");
const bundledTrace = read("../fixtures/plan/run-trace.json");
const bundledGoal = (JSON.parse(bundledRecording) as { goal: string }).goal;

const examplePlan: OpenedFile = { name: "plan.json", text: bundledPlan };
const operatorTrace: OpenedFile = {
  name: "operator-trace.json",
  text: read("../fixtures/plan/opened/operator-trace.json"),
};
const twoStepPlan: OpenedFile = {
  name: "two-step-plan.json",
  text: read("../fixtures/plan/opened/two-step-plan.json"),
};
const twoStepTrace: OpenedFile = {
  name: "two-step-trace.json",
  text: read("../fixtures/plan/opened/two-step-trace.json"),
};

interface PlanFile {
  steps: { id: string; instruction: string; doneCheck: { stateFile: string } }[];
}
interface Trace {
  runId: string;
  exit: { code: number; name: string };
  verified: string[];
  rounds: {
    round: number;
    stepId: string;
    verdict: string;
    accepted: boolean;
    unlocked: boolean;
    reasonCodes: string[];
  }[];
}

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

/** The screen with the bundled example loaded, plus whatever the operator opened. */
function render(opened: { plan?: OpenedFile; trace?: OpenedFile } | undefined) {
  return renderToStaticMarkup(
    <PlanView
      planText={bundledPlan}
      recordingText={bundledRecording}
      runText={bundledTrace}
      goal={bundledGoal}
      opened={opened}
    />,
  );
}

/** Each rendered node: its step id, its visible text, and its verdict badge if any. */
function nodesOf(html: string) {
  return html
    .split("<li data-plan-node")
    .slice(1)
    .map((chunk) => {
      const node = chunk.split("</li>")[0]!;
      const detail = node.split("data-plan-verdict-detail")[1]?.split("</p>")[0];
      return {
        id: node.match(/aria-label="Step ([^"]*)"/)?.[1],
        text: textOf(`<li ${node}`),
        badge: node.match(/data-plan-verdict="([^"]*)"/)?.[1],
        detail: detail === undefined ? undefined : textOf(`<p ${detail}`),
      };
    });
}

const LABEL: Record<string, string> = {
  verified: "Verified",
  refuted: "Refuted",
  uncertain: "Uncertain",
};

/** The opened plan's DAG with exactly the opened trace's verdict on each node. */
function expectOpenedRun(html: string, plan: OpenedFile, trace: OpenedFile) {
  const steps = (JSON.parse(plan.text!) as PlanFile).steps;
  const t = JSON.parse(trace.text!) as Trace;
  const nodes = nodesOf(html);
  expect(nodes.map((n) => n.id).sort()).toEqual(steps.map((s) => s.id).sort());
  for (const step of steps) {
    const node = nodes.find((n) => n.id === step.id)!;
    expect(node.text).toContain(step.instruction);
    expect(node.text).toContain(step.doneCheck.stateFile);
    const round = t.rounds.find((r) => r.stepId === step.id);
    expect(round, `the opened trace decides ${step.id}`).toBeDefined();
    expect(node.badge, `${step.id} badge`).toBe(LABEL[round!.verdict]);
    expect(node.detail, `${step.id} detail`).toBe(
      `Round ${round!.round}, gate verdict ${round!.verdict} — ${round!.reasonCodes.map(planCodeLabel).join(" · ")}`,
    );
  }
  const text = textOf(html);
  expect(text).toContain(`Run ${t.runId} · ${formatExitPhrase(t.exit.name)} (exit ${t.exit.code})`);
  expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
  expect(html).toContain(`title="${t.exit.name}"`);
  expect(text).toContain(`Plan file ${plan.name}`);
  expect(text).toContain(`Run trace ${trace.name}`);
  expect(html).not.toMatch(/role="alert"/);
}

/** Nothing about the bundled example is presented as the operator's run. */
function expectNoBundledRun(html: string) {
  const text = textOf(html);
  const bundled = JSON.parse(bundledTrace) as Trace;
  expect(text).not.toContain(`Recorded run ${bundled.runId}`);
  expect(text).not.toContain("Recorded example.");
  expect(text).not.toContain("viewer/fixtures/plan/run-trace.json");
}

function expectNoVerdicts(html: string) {
  for (const node of nodesOf(html)) {
    expect(node.badge, `${node.id} has no verdict`).toBeUndefined();
    expect(node.text).not.toMatch(/Verified|Refuted|Uncertain|gate verdict/);
  }
  expect(textOf(html)).not.toMatch(/\bRun \S+ · .*\(exit /);
}

function expectAlert(html: string, title: string, problem: string) {
  const text = textOf(html);
  expect(html).toMatch(/role="alert"/);
  expect(text).toContain(title);
  expect(text).toContain(problem);
}

test("the fixtures are offline runs of the plans they sit beside, every step verified", () => {
  for (const [plan, trace, runId] of [
    [examplePlan, operatorTrace, "operator-run"],
    [twoStepPlan, twoStepTrace, "two-step"],
  ] as const) {
    const t = JSON.parse(trace.text!) as Trace & { source: string };
    expect(t.runId).toBe(runId);
    expect(t.source).toBe("plan-file");
    expect(t.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
    const ids = (JSON.parse(plan.text!) as PlanFile).steps.map((s) => s.id);
    expect([...t.verified].sort()).toEqual([...ids].sort());
  }
  // The opened run must be told apart from the bundled one on screen.
  expect((JSON.parse(bundledTrace) as Trace).runId).not.toBe("operator-run");
});

test("an opened plan and the trace written for it show that plan's DAG with each step's verdict", () => {
  const html = render({ plan: examplePlan, trace: operatorTrace });
  expectOpenedRun(html, examplePlan, operatorTrace);
  expectNoBundledRun(html);
  const text = textOf(html);
  expect(text).toContain("nothing is uploaded");
  expect(text).toContain("no model call is made");
});

test("a different opened plan shows its own steps, not the bundled example's", () => {
  const html = render({ plan: twoStepPlan, trace: twoStepTrace });
  expectOpenedRun(html, twoStepPlan, twoStepTrace);
  expectNoBundledRun(html);
  const bundledSteps = (JSON.parse(bundledPlan) as PlanFile).steps;
  for (const step of bundledSteps) expect(textOf(html)).not.toContain(step.instruction);
});

test("a trace written for another plan shows an error and no verdicts", () => {
  // The two-step run verified every step of its own plan, so it cannot be this plan's run.
  const short = render({ plan: examplePlan, trace: twoStepTrace });
  expectAlert(short, "Can't read this run trace", "does not match this plan");
  expectAlert(short, "Can't read this run trace", "eggs");
  expect(nodesOf(short)).toHaveLength(3);
  expectNoVerdicts(short);
  expectNoBundledRun(short);

  // The three-step run names a step the two-step plan does not have.
  const long = render({ plan: twoStepPlan, trace: operatorTrace });
  expectAlert(long, "Can't read this run trace", "does not match this plan");
  expect(nodesOf(long)).toHaveLength(2);
  expectNoVerdicts(long);
});

test("a plan opened without a trace shows its DAG with no verdicts and says so", () => {
  const html = render({ plan: twoStepPlan });
  expect(nodesOf(html).map((n) => n.id)).toEqual(["milk", "bread"]);
  expectNoVerdicts(html);
  expectNoBundledRun(html);
  expect(textOf(html)).toContain("No run trace is open, so no step shows a verdict.");
  expect(html).not.toMatch(/role="alert"/);
});

test("a trace opened without a plan shows no DAG and asks for the plan", () => {
  const html = render({ trace: operatorTrace });
  expect(nodesOf(html)).toHaveLength(0);
  expect(textOf(html)).toContain("Open the plan file this run trace was written for.");
  expectNoBundledRun(html);
});

test("a malformed opened plan shows an error and no DAG", () => {
  for (const [text, problem] of [
    ["{ not json", "The plan is not valid JSON"],
    ['{"schema":"myco.planner.plan/2","steps":[]}', "schema must be myco.planner.plan/1"],
  ] as const) {
    const html = render({ plan: { name: "mine.json", text }, trace: operatorTrace });
    expectAlert(html, "Can't read this plan", problem);
    expect(nodesOf(html)).toHaveLength(0);
    expectNoBundledRun(html);
  }
  const unreadable = render({ plan: { name: "mine.json", text: undefined } });
  expectAlert(unreadable, "Can't read this plan", "mine.json could not be read");
  expect(nodesOf(unreadable)).toHaveLength(0);
});

test("a malformed opened trace shows an error and no verdicts, never the plan as verified", () => {
  const broken = (change: (t: Trace & Record<string, unknown>) => void) => {
    const t = JSON.parse(operatorTrace.text!) as Trace & Record<string, unknown>;
    change(t);
    return JSON.stringify(t);
  };
  for (const [text, problem] of [
    ["{ not json", "The run trace is not valid JSON"],
    ["[]", "The run trace must be a JSON object"],
    [broken((t) => (t.rounds[0]!.verdict = "done")), "rounds[0].verdict must be one of"],
    [broken((t) => (t.verified = ["milk"])), "verified list does not match its rounds"],
  ] as const) {
    const html = render({ plan: examplePlan, trace: { name: "mine-trace.json", text } });
    expectAlert(html, "Can't read this run trace", problem);
    expect(nodesOf(html)).toHaveLength(3);
    expectNoVerdicts(html);
    expectNoBundledRun(html);
  }
  const unreadable = render({ plan: examplePlan, trace: { name: "t.json", text: undefined } });
  expectAlert(unreadable, "Can't read this run trace", "t.json could not be read");
  expectNoVerdicts(unreadable);
});

test("with nothing opened, the bundled example is still the default view", () => {
  const html = render(undefined);
  const bundled = JSON.parse(bundledTrace) as Trace;
  const text = textOf(html);
  expect(text).toContain("Recorded example.");
  expect(text).toContain(`Recorded run ${bundled.runId} · All steps verified (exit 0)`);
  expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
  expect(nodesOf(html)).toHaveLength(3);
  for (const node of nodesOf(html)) expect(node.badge).toBe("Verified");
  // The way to open your own run is offered.
  expect(text).toContain("Open your own run");
});
