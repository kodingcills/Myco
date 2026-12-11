import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PlanView } from "../src/components/PlanView.tsx";

/**
 * #1296: each node on `#/plan` shows the verdict a recorded plan run gives that step. The
 * committed fixture is the trace of the repo's own offline example run (see
 * `viewer/fixtures/plan/README.md` for the exact command). Every expectation is read from the
 * trace itself, so a verdict moved to another step, a refuted step shown as verified, or a broken
 * trace shown as if it were fine fails here.
 */

const planText = readFileSync(new URL("../../examples/planner/plan.json", import.meta.url), "utf8");
const recordingText = readFileSync(
  new URL("../../examples/planner/recorded-goal.json", import.meta.url),
  "utf8",
);
const traceText = readFileSync(new URL("../fixtures/plan/run-trace.json", import.meta.url), "utf8");
const goal = (JSON.parse(recordingText) as { goal: string }).goal;

interface Round {
  round: number;
  stepId: string;
  claim: string;
  verdict: string;
  accepted: boolean;
  reasonCodes: string[];
  unlocked: boolean;
}
interface Trace {
  schema: string;
  runId: string;
  exit: { code: number; name: string };
  verified: string[];
  rounds: Round[];
  [key: string]: unknown;
}
const trace = JSON.parse(traceText) as Trace;
const stepIds = (JSON.parse(planText) as { steps: { id: string }[] }).steps.map((s) => s.id);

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

function render(runText: string | undefined) {
  return renderToStaticMarkup(
    <PlanView planText={planText} recordingText={recordingText} goal={goal} runText={runText} />,
  );
}

/** The raw markup of one plan node. */
function nodeHtml(html: string, stepId: string): string {
  const chunk = html
    .split("<li data-plan-node")
    .slice(1)
    .find((c) => c.includes(`aria-label="Step ${stepId}"`));
  expect(chunk, `node ${stepId} is rendered`).toBeDefined();
  return chunk!.split("</li>")[0]!;
}

/** The verdict badge word and the detail line shown in one node, or undefined if none. */
function verdictOf(html: string, stepId: string) {
  const node = nodeHtml(html, stepId);
  const badge = node.match(/data-plan-verdict="([^"]*)"/)?.[1];
  const detail = node.split("data-plan-verdict-detail")[1]?.split("</p>")[0];
  return {
    badge,
    detail: detail === undefined ? undefined : textOf(`<p ${detail}`),
    text: textOf(`<li ${node}`),
  };
}

function expectedDetail(round: Round): string {
  const reasons = round.reasonCodes.length > 0 ? `: ${round.reasonCodes.join(", ")}` : "";
  const accepted = round.verdict === "verified" && !round.accepted ? ", not accepted" : "";
  return `Round ${round.round}, gate verdict ${round.verdict}${accepted}${reasons}`;
}

const LABEL: Record<string, string> = {
  verified: "Verified",
  refuted: "Refuted",
  uncertain: "Uncertain",
};

/** Asserts every node shows exactly what the given trace records for that step. */
function expectNodesMatch(html: string, t: Trace) {
  for (const id of stepIds) {
    const shown = verdictOf(html, id);
    const round = t.rounds.find((r) => r.stepId === id);
    if (round === undefined) {
      expect(shown.badge, `${id} has no verdict`).toBe("No verdict");
      expect(shown.detail).toBe("The recorded run never reached this step");
      continue;
    }
    expect(shown.badge, `${id} badge`).toBe(LABEL[round.verdict]);
    expect(shown.detail, `${id} detail`).toBe(expectedDetail(round));
    // Only a step the trace verifies may say Verified anywhere in its node.
    if (!(round.unlocked && t.verified.includes(id)))
      expect(shown.text, `${id} is not shown as verified`).not.toContain("Verified");
  }
}

function variant(change: (t: Trace) => void): string {
  const copy = structuredClone(trace);
  change(copy);
  return JSON.stringify(copy);
}

/** A run that verified milk, was refuted on bread, and so never reached eggs. */
const refutedText = variant((t) => {
  const [milk, bread] = [t.rounds[0]!, t.rounds[1]!];
  expect([milk.stepId, bread.stepId]).toEqual(["milk", "bread"]);
  t.exit = { code: 1, name: "STEP_REFUTED" };
  t.outcome = { kind: "STEP_REFUTED", stepId: "bread" };
  t.verified = ["milk"];
  t.rounds = [
    milk,
    {
      ...bread,
      verdict: "refuted",
      accepted: false,
      unlocked: false,
      reasonCodes: ["ORACLE_FAIL", "CLAIM_RECORDED"],
    },
  ];
});

/** A run that verified milk and bread, then the gate could not decide eggs. */
const uncertainText = variant((t) => {
  t.exit = { code: 2, name: "STEP_UNCERTAIN" };
  t.outcome = { kind: "STEP_UNCERTAIN", stepId: "eggs" };
  t.verified = ["milk", "bread"];
  t.rounds[2] = {
    ...t.rounds[2]!,
    verdict: "uncertain",
    accepted: false,
    unlocked: false,
    reasonCodes: ["STATE_MISSING"],
  };
});

test("the committed fixture is the offline example run, every step verified", () => {
  expect(trace.schema).toBe("myco.planner.run-trace/1");
  expect(trace.exit).toEqual({ code: 0, name: "ALL_VERIFIED" });
  expect(trace.agent).toBeUndefined();
  expect([...trace.rounds.map((r) => r.stepId)].sort()).toEqual([...stepIds].sort());
  expect(trace.rounds.every((r) => r.verdict === "verified" && r.unlocked)).toBe(true);
});

test("each node shows the verdict the recorded run gives that step, with the trace's text", () => {
  const html = render(traceText);
  expectNodesMatch(html, trace);
  // Each step's own round, not another step's: rounds differ per step in the fixture.
  for (const round of trace.rounds)
    expect(verdictOf(html, round.stepId).detail).toContain(`Round ${round.round},`);
  expect(textOf(html)).not.toContain("Can't read the recorded run");
});

test("the screen says the verdicts come from a recorded run and that no model is called", () => {
  const text = textOf(render(traceText));
  expect(text).toContain("Recorded run");
  expect(text).toContain("No model is called");
  expect(text).toContain("viewer/fixtures/plan/run-trace.json");
  expect(text).toContain(`run ${trace.runId}`);
  expect(text).toContain(`exit ${trace.exit.code} ${trace.exit.name}`);
});

test("a refuted step shows Refuted, never Verified, and a step the run never reached shows no verdict", () => {
  const html = render(refutedText);
  expectNodesMatch(html, JSON.parse(refutedText) as Trace);
  expect(verdictOf(html, "milk").badge).toBe("Verified");
  expect(verdictOf(html, "bread").badge).toBe("Refuted");
  expect(verdictOf(html, "eggs").badge).toBe("No verdict");
});

test("an uncertain step shows Uncertain, never Verified", () => {
  const html = render(uncertainText);
  expectNodesMatch(html, JSON.parse(uncertainText) as Trace);
  expect(verdictOf(html, "eggs").badge).toBe("Uncertain");
});

function expectRefused(html: string, problem: string) {
  const text = textOf(html);
  expect(text).toContain("Can't read the recorded run");
  expect(text).toContain(problem);
  expect(html).toMatch(/role="alert"/);
  // The plan still shows, but no node carries any verdict.
  for (const id of stepIds) {
    expect(verdictOf(html, id).badge, `${id} has no verdict badge`).toBeUndefined();
    expect(verdictOf(html, id).text).not.toMatch(/Verified|Refuted|Uncertain|gate verdict/);
  }
}

test("a trace whose step ids do not match the plan shows an error and no verdicts", () => {
  const wrong = variant((t) => {
    t.rounds[1]!.stepId = "butter";
  });
  expectRefused(render(wrong), "does not match this plan");
  expectRefused(render(wrong), "butter");
});

test("a missing trace shows an error and no verdicts", () => {
  expectRefused(render(undefined), "No recorded run was found");
});

test("a malformed trace shows an error and no verdicts", () => {
  expectRefused(render("{ not json"), "The run trace is not valid JSON");
  expectRefused(render("[]"), "The run trace must be a JSON object");
  expectRefused(
    render(variant((t) => (t.schema = "myco.planner.run-trace/2"))),
    "schema must be myco.planner.run-trace/1",
  );
  expectRefused(
    render(variant((t) => (t.rounds[0]!.verdict = "done"))),
    "rounds[0].verdict must be one of verified, refuted, uncertain",
  );
  expectRefused(
    render(variant((t) => delete (t as Partial<Trace>).rounds)),
    "rounds must be a list",
  );
  expectRefused(render(variant((t) => (t.extra = 1))), "unknown field(s): extra");
});

test("a trace that contradicts itself is refused rather than shown as verified", () => {
  // A refuted round that claims to have unlocked its step.
  expectRefused(
    render(variant((t) => (t.rounds[0]!.verdict = "refuted"))),
    "rounds[0].unlocked must be true exactly when the verdict is verified and accepted",
  );
  // A verified list naming a step its rounds never unlocked.
  expectRefused(
    render(refutedText.replace('"verified":["milk"]', '"verified":["milk","bread"]')),
    "verified list does not match its rounds",
  );
  // The same step decided twice.
  expectRefused(
    render(variant((t) => (t.rounds[2]!.stepId = "bread"))),
    "decides step bread more than once",
  );
});
