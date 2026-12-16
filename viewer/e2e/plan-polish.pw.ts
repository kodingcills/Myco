import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  expectCleanDagEdges,
  expectDagUsesViewport,
  expectNoRawCodes,
  expectRealExampleButton,
  expectTextContrastAA,
} from "./plan-checks.ts";
import { checkOffline, html } from "./support.ts";

/**
 * #1394 & #1290 headless acceptance checks on `#/plan`:
 * - no raw ALL_CAPS_CODES in rendered text nodes outside `title` attributes;
 * - every visible text element meets WCAG AA (4.5:1) against its background;
 * - every dependency has one orthogonal right-edge-to-left-edge connector;
 * - "Show the recorded example" is styled as a real button like the other actions;
 * - the DAG uses the 1440x900 viewport rather than leaving the bottom half empty.
 */

const examples = new URL("../../examples/planner/", import.meta.url);
const openedFixtures = new URL("../fixtures/plan/opened/", import.meta.url);

interface PlanFile {
  steps: { id: string; dependsOn: string[] }[];
}

test("#1394(a): no raw ALL_CAPS_CODES in rendered text on the recorded plan view", async ({
  page,
}) => {
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await expectNoRawCodes(page);
  // Raw codes remain accessible in title attributes on the code spans.
  await expect(page.locator('[data-plan-app] [title="ALL_VERIFIED"]').first()).toBeVisible();
  await expect(page.locator('[data-plan-app] [title="ORACLE_PASS"]').first()).toBeVisible();
  offline();
});

test("#1394(d): secondary and body text meets WCAG AA (4.5:1) and DAG fits viewport at 1440", async ({
  page,
}) => {
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await expectTextContrastAA(page);
  await expectDagUsesViewport(page);
  offline();
});

test("#1290 & #1394(c): drawn DAG edges join each dependency right-to-left orthogonally", async ({
  page,
}) => {
  const plan = JSON.parse(await readFile(new URL("plan.json", examples), "utf8")) as PlanFile;
  const expectedEdges = plan.steps.flatMap((s) => s.dependsOn.map((d) => [d, s.id] as const));
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await expect(page.getByRole("listitem")).toHaveCount(plan.steps.length);
  await expectCleanDagEdges(page, expectedEdges);
  offline();
});

test("#1394(b): opened run header has a real 'Show the recorded example' button and clean edges", async ({
  page,
}) => {
  const planPath = fileURLToPath(new URL("two-step-plan.json", openedFixtures));
  const tracePath = fileURLToPath(new URL("two-step-trace.json", openedFixtures));
  const plan = JSON.parse(await readFile(planPath, "utf8")) as PlanFile;
  const expectedEdges = plan.steps.flatMap((s) => s.dependsOn.map((d) => [d, s.id] as const));
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await page.getByLabel("Plan file to open").setInputFiles(planPath);
  await page.getByLabel("Run trace to open").setInputFiles(tracePath);
  await expect(page.getByRole("listitem")).toHaveCount(plan.steps.length);
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await expectRealExampleButton(page);
  await expectCleanDagEdges(page, expectedEdges);
  await expectDagUsesViewport(page);
  offline();
});
