import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkOffline, html, screenshotDir } from "./support.ts";

/**
 * The planned-DAG screen (`#/plan`) in the built viewer, driven the way an operator uses it:
 * type a goal, press Enter, read the nodes. Offline, like every viewer journey.
 */

const examples = new URL("../../examples/planner/", import.meta.url);

interface PlanFile {
  steps: { id: string; instruction: string; doneCheck: Record<string, unknown> }[];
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

  await page.screenshot({ path: join(screenshotDir, "plan-dag-1440.png") });
  offline();
});

test("a goal with no recording shows no plan, at 1440", async ({ page }) => {
  await page.goto(`${html.href}#/plan`);
  const field = page.getByLabel("Goal");
  await field.fill("Book a flight to Lisbon");
  await field.press("Enter");
  await expect(page.getByText("No plan is recorded for this goal.")).toBeVisible();
  await page.screenshot({ path: join(screenshotDir, "plan-unrecorded-goal-1440.png") });
});
