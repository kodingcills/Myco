import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { formatExitPhrase, planCodeLabel } from "../src/data/plan-codes.ts";
import {
  expectCleanDagEdges,
  expectDagUsesViewport,
  expectNoRawCodes,
  expectRealExampleButton,
  expectTextContrastAA,
} from "./plan-checks.ts";
import { checkOffline, html, screenshotDir } from "./support.ts";

/**
 * The planned-DAG screen (`#/plan`) in the built viewer, driven the way an operator uses it:
 * type a goal, press Enter, read the nodes. Offline, like every viewer journey.
 */

const examples = new URL("../../examples/planner/", import.meta.url);

interface PlanFile {
  steps: {
    id: string;
    instruction: string;
    dependsOn: string[];
    doneCheck: Record<string, unknown>;
  }[];
}

test("an operator types the recorded goal and sees its planned steps with their done-checks", async ({
  page,
}) => {
  const plan = JSON.parse(await readFile(new URL("plan.json", examples), "utf8")) as PlanFile;
  const { goal } = JSON.parse(await readFile(new URL("recorded-goal.json", examples), "utf8")) as {
    goal: string;
  };
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  const field = page.getByLabel("Goal");
  await expect(field).toBeVisible();

  await field.fill("");
  await field.press("Enter");
  await expect(page.getByText("Type a goal to see its plan.")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(0);

  await field.fill("Book a flight to Lisbon");
  await field.press("Enter");
  await expect(page.getByText("No plan is recorded for this goal.")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(0);

  await field.fill(goal);
  await field.press("Enter");
  const nodes = page.getByRole("listitem");
  await expect(nodes).toHaveCount(plan.steps.length);
  for (const step of plan.steps) {
    const node = page.getByRole("listitem", { name: `Step ${step.id}` });
    await expect(node).toContainText(step.instruction);
    const { family, stateFile, spec } = step.doneCheck;
    await expect(node).toContainText(
      `Done when ${family} checks ${stateFile} for ${JSON.stringify(spec)}`,
    );
  }
  await expect(page.getByText("No model is called")).toBeVisible();

  // Every node is fully on screen at the design viewport, and nodes do not overlap.
  const boxes = await nodes.evaluateAll((items) =>
    items.map((item) => {
      const r = item.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }),
  );
  for (const [i, a] of boxes.entries()) {
    expect(a.right).toBeLessThanOrEqual(1440);
    for (const b of boxes.slice(i + 1)) {
      const apart =
        a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      expect(apart).toBe(true);
    }
  }
  // No all-caps and no monospace anywhere on the screen.
  const styles = await page
    .locator("[data-plan-app] *")
    .evaluateAll((elements) =>
      elements.map((element) => [
        getComputedStyle(element).textTransform,
        getComputedStyle(element).fontFamily,
      ]),
    );
  for (const [transform, family] of styles) {
    expect(transform).not.toBe("uppercase");
    expect(family).not.toMatch(/mono/i);
  }
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await expectCleanDagEdges(
    page,
    plan.steps.flatMap((s) => s.dependsOn.map((d) => [d, s.id] as const)),
  );
  await expectDagUsesViewport(page);

  await page.screenshot({ path: join(screenshotDir, "plan-dag-1440.png") });
  offline();
});

test("each planned step shows the verdict the recorded run gives it, at 1440", async ({ page }) => {
  const trace = JSON.parse(
    await readFile(new URL("../fixtures/plan/run-trace.json", import.meta.url), "utf8"),
  ) as {
    runId: string;
    exit: { code: number; name: string };
    rounds: {
      round: number;
      stepId: string;
      verdict: "verified" | "refuted" | "uncertain";
      reasonCodes: string[];
    }[];
  };
  const plan = JSON.parse(await readFile(new URL("plan.json", examples), "utf8")) as PlanFile;
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await expect(page.getByRole("listitem")).toHaveCount(plan.steps.length);
  await expect(page.getByText("Recorded run.")).toBeVisible();
  await expect(page.getByText("No model is called")).toBeVisible();
  await expect(
    page.getByText(
      `Recorded run ${trace.runId} · ${formatExitPhrase(trace.exit.name)} (exit ${trace.exit.code})`,
    ),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  for (const step of plan.steps) {
    const round = trace.rounds.find((r) => r.stepId === step.id);
    expect(round, `the fixture decides ${step.id}`).toBeDefined();
    const node = page.getByRole("listitem", { name: `Step ${step.id}` });
    const word = { verified: "Verified", refuted: "Refuted", uncertain: "Uncertain" }[
      round!.verdict
    ];
    await expect(node.locator("[data-plan-verdict]")).toHaveText(word);
    await expect(node.locator("[data-plan-verdict-detail]")).toHaveText(
      `Round ${round!.round}, gate verdict ${round!.verdict} — ${round!.reasonCodes.map(planCodeLabel).join(" · ")}`,
    );
    // Glyph + word + colour: the glyph is drawn, the word is visible.
    await expect(node.locator("[data-plan-verdict] svg")).toHaveCount(1);
    await expect(node.locator("[data-plan-verdict]")).toBeVisible();
  }
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await expectCleanDagEdges(
    page,
    plan.steps.flatMap((s) => s.dependsOn.map((d) => [d, s.id] as const)),
  );
  await expectDagUsesViewport(page);
  await page.screenshot({ path: join(screenshotDir, "plan-verdicts-1440.png") });
  offline();
});

test("an operator opens their own plan and run trace and sees each step's verdict, at 1440", async ({
  page,
}) => {
  // #1305. The opened files were made on main by `myco plan run` (viewer/fixtures/plan/README.md).
  const opened = new URL("../fixtures/plan/opened/", import.meta.url);
  const planPath = fileURLToPath(new URL("two-step-plan.json", opened));
  const tracePath = fileURLToPath(new URL("two-step-trace.json", opened));
  const otherTracePath = fileURLToPath(new URL("operator-trace.json", opened));
  const plan = JSON.parse(await readFile(planPath, "utf8")) as PlanFile;
  const trace = JSON.parse(await readFile(tracePath, "utf8")) as {
    runId: string;
    exit: { code: number; name: string };
    rounds: { round: number; stepId: string; verdict: string; reasonCodes: string[] }[];
  };
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  // The bundled example is the default.
  await expect(page.getByText("Recorded example.")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(3);

  await page.getByLabel("Plan file to open").setInputFiles(planPath);
  await page.getByLabel("Run trace to open").setInputFiles(tracePath);
  await expect(
    page.getByText(
      `Run ${trace.runId} · ${formatExitPhrase(trace.exit.name)} (exit ${trace.exit.code})`,
    ),
  ).toBeVisible();
  await expect(page.getByText("Recorded example.")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("listitem")).toHaveCount(plan.steps.length);
  for (const step of plan.steps) {
    const round = trace.rounds.find((r) => r.stepId === step.id)!;
    const node = page.getByRole("listitem", { name: `Step ${step.id}` });
    await expect(node).toContainText(step.instruction);
    await expect(node.locator("[data-plan-verdict]")).toHaveText("Verified");
    await expect(node.locator("[data-plan-verdict-detail]")).toHaveText(
      `Round ${round.round}, gate verdict ${round.verdict} — ${round.reasonCodes.map(planCodeLabel).join(" · ")}`,
    );
  }
  // No all-caps and no monospace on the opened run either.
  const styles = await page
    .locator("[data-plan-app] *")
    .evaluateAll((elements) =>
      elements.map((element) => [
        getComputedStyle(element).textTransform,
        getComputedStyle(element).fontFamily,
      ]),
    );
  for (const [transform, family] of styles) {
    expect(transform).not.toBe("uppercase");
    expect(family).not.toMatch(/mono/i);
  }
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await expectRealExampleButton(page);
  await expectCleanDagEdges(
    page,
    plan.steps.flatMap((s) => s.dependsOn.map((d) => [d, s.id] as const)),
  );
  await expectDagUsesViewport(page);
  await page.screenshot({ path: join(screenshotDir, "plan-opened-run-1440.png") });

  // A trace written for another plan: an error, and no step carries a verdict.
  await page.getByLabel("Run trace to open").setInputFiles(otherTracePath);
  await expect(page.getByRole("alert")).toContainText("does not match this plan");
  await expect(page.locator("[data-plan-verdict]")).toHaveCount(0);
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await page.screenshot({ path: join(screenshotDir, "plan-opened-mismatch-1440.png") });

  // Back to the bundled example.
  await page.getByRole("button", { name: "Show the recorded example" }).click();
  await expect(page.getByText("Recorded example.")).toBeVisible();
  await expect(page.locator("[data-plan-verdict]")).toHaveCount(3);
  offline();
});

test("a goal with no recording shows no plan, at 1440", async ({ page }) => {
  await page.goto(`${html.href}#/plan`);
  const field = page.getByLabel("Goal");
  await field.fill("Book a flight to Lisbon");
  await field.press("Enter");
  await expect(page.getByText("No plan is recorded for this goal.")).toBeVisible();
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await page.screenshot({ path: join(screenshotDir, "plan-unrecorded-goal-1440.png") });
});
