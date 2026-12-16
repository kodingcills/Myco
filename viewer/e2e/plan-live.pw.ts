import { copyFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import {
  EXAMPLE_PLAN,
  type PausedRun,
  runPlace,
  startPausedRun,
} from "../test/support/paused-plan-run.ts";
import {
  expectCleanDagEdges,
  expectDagUsesViewport,
  expectNoRawCodes,
  expectRealExampleButton,
  expectTextContrastAA,
} from "./plan-checks.ts";
import { checkOffline, html, screenshotDir } from "./support.ts";

/**
 * #1311 part B, headless: `#/plan` follows a running `myco plan run --events` live. The run is
 * the real command over `examples/planner/` (scripted agent, real gate, $0), held at each agent
 * and gate hook so the screen is checked while the run is in progress.
 *
 * The only stand-in is the browser's file picker: no headless browser can show the File System
 * Access dialog, so `showOpenFilePicker` is replaced by one that hands the page a handle whose
 * `getFile()` reads the events file from disk at that moment (or throws `NotFoundError` when it is
 * gone), exactly what a picked handle does. Everything after the pick is the app's own code.
 */

type Source = { path: string; name: string };

/** A run trace to open while following (any trace: opening one must stop the following). */
const TRACE = fileURLToPath(new URL("../fixtures/plan/run-trace.json", import.meta.url));

async function installPicker(page: Page, source: Source) {
  await page.exposeFunction("__mycoReadEvents", () => {
    try {
      return { text: readFileSync(source.path, "utf8") };
    } catch {
      return { gone: true };
    }
  });
  await page.exposeFunction("__mycoEventsName", () => source.name);
  await page.addInitScript(() => {
    const w = window as unknown as {
      __mycoReadEvents: () => Promise<{ text?: string; gone?: boolean }>;
      __mycoEventsName: () => Promise<string>;
      showOpenFilePicker: unknown;
    };
    w.showOpenFilePicker = async () => {
      const name = await w.__mycoEventsName();
      return [
        {
          kind: "file",
          name,
          getFile: async () => {
            const read = await w.__mycoReadEvents();
            if (read.gone) throw new DOMException("The file is gone", "NotFoundError");
            return new File([read.text ?? ""], name);
          },
        },
      ];
    };
  });
}

const step = (page: Page, id: string) =>
  page.getByRole("listitem", { name: `Step ${id}` }).locator("[data-plan-live-status]");

async function expectSteps(page: Page, want: Record<string, string>) {
  for (const [id, label] of Object.entries(want)) await expect(step(page, id)).toHaveText(label);
}

async function openPlanAndFollow(page: Page) {
  await page.getByLabel("Plan file to open").setInputFiles(EXAMPLE_PLAN);
  const follow = page.getByRole("button", { name: "Follow a running run" });
  await expect(follow).toBeEnabled();
  await follow.click();
}

async function noAllCapsNoMono(page: Page) {
  const styles = await page
    .locator("[data-plan-app] *")
    .evaluateAll((elements) =>
      elements.map((e) => [getComputedStyle(e).textTransform, getComputedStyle(e).fontFamily]),
    );
  for (const [transform, family] of styles) {
    expect(transform).not.toBe("uppercase");
    expect(family).not.toMatch(/mono/i);
  }
}

const EXAMPLE_EDGES: readonly (readonly [string, string])[] = [
  ["milk", "eggs"],
  ["milk", "bread"],
];

const shot = async (page: Page, name: string) => {
  await expectNoRawCodes(page);
  await expectTextContrastAA(page);
  await expectRealExampleButton(page);
  await expectCleanDagEdges(page, EXAMPLE_EDGES);
  await expectDagUsesViewport(page);
  await page.screenshot({ path: join(screenshotDir, `plan-live-${name}-1440.png`) });
};

let place: ReturnType<typeof runPlace>;
let run: PausedRun | undefined;
test.beforeEach(() => {
  place = runPlace();
});
test.afterEach(async () => {
  await run?.stop();
  run = undefined;
  place.close();
});

async function hold(at: string) {
  const message = await run!.next();
  expect(message).toEqual({ kind: "held", at });
}

test("repro: the screen follows a running run step by step, in order, while it runs", async ({
  page,
}) => {
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await installPicker(page, { path: run.events, name: "events.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await hold("agent:milk");
  await openPlanAndFollow(page);
  const line = page.locator("[data-plan-live-run]");

  await expectSteps(page, { milk: "Running", bread: "Pending", eggs: "Pending" });
  await expect(line).toHaveAttribute("data-plan-live-run", "following");
  await expect(line).toContainText("Run example, 3 events so far. Following events.jsonl");
  await noAllCapsNoMono(page);
  await shot(page, "running");

  run.release();
  await hold("gate:milk");
  // The gate is deciding, but no verdict is written yet: still Running, never a verdict.
  await page.waitForTimeout(1500);
  await expectSteps(page, { milk: "Running", bread: "Pending", eggs: "Pending" });

  run.release();
  await hold("agent:bread");
  await expectSteps(page, { milk: "Verified", bread: "Running", eggs: "Pending" });
  await shot(page, "verified");
  run.release();
  await hold("gate:bread");
  run.release();
  await hold("agent:eggs");
  await expectSteps(page, { milk: "Verified", bread: "Verified", eggs: "Running" });
  run.release();
  await hold("gate:eggs");
  await page.waitForTimeout(1500);
  await expect(step(page, "eggs")).toHaveText("Running");
  await expect(line).toHaveAttribute("data-plan-live-run", "following");

  run.release();
  expect(await run.next()).toMatchObject({ kind: "done", code: 0 });
  await expectSteps(page, { milk: "Verified", bread: "Verified", eggs: "Verified" });
  await expect(line).toHaveAttribute("data-plan-live-run", "ended");
  await expect(line).toHaveText("Run example ended: All steps verified (exit 0).");
  await expect(page.locator('[data-plan-live-status="Running"]')).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await shot(page, "ended");
  offline();
});

test("the run starts: every step is pending until its step-started is written", async ({
  page,
}) => {
  // The first two lines a real run wrote (run-started, plan-approved), before any step started.
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await hold("agent:milk");
  const firstTwo = readFileSync(run.events, "utf8").split("\n").slice(0, 2).join("\n");
  const path = join(place.out, "start.jsonl");
  writeFileSync(path, `${firstTwo}\n`);
  await installPicker(page, { path, name: "start.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await openPlanAndFollow(page);
  await expectSteps(page, { milk: "Pending", bread: "Pending", eggs: "Pending" });
  await expect(page.locator("[data-plan-live-run]")).toContainText("Run example, 2 events so far");
  await shot(page, "pending");
  offline();
});

test("refuted, then retried: the refuted step is followed to its retry on a new events file", async ({
  page,
}) => {
  const source: Source = { path: "", name: "first.jsonl" };
  run = startPausedRun({ place, eventsName: "first.jsonl", agent: "agent-eggs-slips.json" });
  source.path = run.events;
  await installPicker(page, source);
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await hold("agent:milk");
  await openPlanAndFollow(page);
  for (const at of ["gate:milk", "agent:bread", "gate:bread", "agent:eggs", "gate:eggs"]) {
    run.release();
    await hold(at);
  }
  await expect(step(page, "eggs")).toHaveText("Running");
  run.release();
  expect(await run.next()).toMatchObject({ kind: "done", code: 1 });
  await expectSteps(page, { milk: "Verified", bread: "Verified", eggs: "Refuted" });
  await expect(page.locator("[data-plan-live-run]")).toHaveText(
    "Run example ended: Refuted at eggs (exit 1).",
  );
  await shot(page, "refuted");
  await run.stop();

  // The retry: the same run directory, a new events file, followed while it runs.
  run = startPausedRun({ place, eventsName: "retry.jsonl" });
  source.path = run.events;
  source.name = "retry.jsonl";
  for (const at of ["agent:milk", "gate:milk", "agent:bread", "gate:bread", "agent:eggs"]) {
    await hold(at);
    if (at !== "agent:eggs") run.release();
  }
  await page.getByRole("button", { name: "Follow a running run" }).click();
  await expect(page.locator("[data-plan-live-earlier]")).toHaveText(
    "Retry of run example: the earlier events file, first.jsonl, ended Refuted at eggs.",
  );
  await expectSteps(page, { milk: "Verified", bread: "Verified", eggs: "Running" });
  await expect(page.locator("[data-plan-live-retry]")).toHaveText(
    "Retried: first.jsonl ended with it refuted in round 3",
  );
  await shot(page, "retried");
  run.release();
  await hold("gate:eggs");
  run.release();
  expect(await run.next()).toMatchObject({ kind: "done", code: 0 });
  await expect(step(page, "eggs")).toHaveText("Verified");
  await expect(page.locator("[data-plan-live-run] [data-plan-detail]")).toHaveText(
    "Run example ended: All steps verified (exit 0).",
  );
  offline();
});

test("interrupted: the events file disappears mid-run, and the screen says so and stops", async ({
  page,
}) => {
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await installPicker(page, { path: run.events, name: "events.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await hold("agent:milk");
  await openPlanAndFollow(page);
  run.release();
  await hold("gate:milk");
  run.release();
  await hold("agent:bread");
  await expectSteps(page, { milk: "Verified", bread: "Running", eggs: "Pending" });
  // Keep what was written, then take the file away while the run is held.
  copyFileSync(run.events, join(place.out, "kept.jsonl"));
  unlinkSync(run.events);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("events.jsonl is gone and the run never ended in it");
  await expectSteps(page, { milk: "Verified", bread: "Last seen running", eggs: "Pending" });
  await expect(page.locator('[data-plan-live-status="Running"]')).toHaveCount(0);
  await shot(page, "interrupted");
  offline();
});

test("a file that stops growing is labelled quiet after 30 seconds, never moved on", async ({
  page,
}) => {
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await installPicker(page, { path: run.events, name: "events.jsonl" });
  const offline = checkOffline(page);
  await page.clock.install();
  await page.goto(`${html.href}#/plan`);
  await hold("agent:milk");
  run.release();
  await hold("gate:milk");
  run.release();
  await hold("agent:bread");
  await openPlanAndFollow(page);
  await page.clock.runFor(1000);
  await expectSteps(page, { milk: "Verified", bread: "Running", eggs: "Pending" });
  const line = page.locator("[data-plan-live-run]");
  for (let i = 0; i < 40; i++) {
    await page.clock.runFor(1000);
    if ((await line.getAttribute("data-plan-live-run")) === "quiet") break;
  }
  await expect(line).toHaveAttribute("data-plan-live-run", "quiet");
  await expect(line).toContainText("nothing new for 30 seconds. The run has not ended");
  await expectSteps(page, { milk: "Verified", bread: "Last seen running", eggs: "Pending" });
  await shot(page, "quiet");
  offline();
});

test("a line about another run is refused: an alert, and no step status", async ({ page }) => {
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await hold("agent:milk");
  run.release();
  await hold("gate:milk");
  run.release();
  await hold("agent:bread");
  const lines = readFileSync(run.events, "utf8").trimEnd().split("\n");
  const foreign = JSON.stringify({ ...JSON.parse(lines[4]!), runId: "run-9" });
  const path = join(place.out, "foreign.jsonl");
  writeFileSync(path, `${[...lines.slice(0, 4), foreign].join("\n")}\n`);
  await installPicker(page, { path, name: "foreign.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await openPlanAndFollow(page);
  await expect(page.getByRole("alert")).toContainText("is about run run-9, not run example");
  await expect(page.locator("[data-plan-live-status]")).toHaveCount(0);
  await shot(page, "foreign");
  offline();
});

/** The first `n` lines a real run wrote, held at `agent:bread` (milk verified, bread started). */
async function linesAtBread(n: number): Promise<string[]> {
  run = startPausedRun({ place, eventsName: "events.jsonl" });
  await hold("agent:milk");
  run.release();
  await hold("gate:milk");
  run.release();
  await hold("agent:bread");
  return readFileSync(run.events, "utf8").trimEnd().split("\n").slice(0, n);
}

const jsonl = (lines: readonly string[]) => lines.map((l) => `${l}\n`).join("");

test("round 1 repro: a file re-pointed to another run under the viewer shows no step status", async ({
  page,
}) => {
  const lines = await linesAtBread(4);
  const path = join(place.out, "picked.jsonl");
  writeFileSync(path, jsonl(lines));
  await installPicker(page, { path, name: "picked.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await openPlanAndFollow(page);
  await expectSteps(page, { milk: "Verified", bread: "Pending", eggs: "Pending" });

  // The same four lines, now about run-9 and with milk refuted: not the file being followed.
  const repointed = lines.map((l, i) =>
    JSON.stringify({
      ...JSON.parse(l),
      runId: "run-9",
      ...(i === 3 ? { verdict: "refuted", accepted: false, unlocked: false } : {}),
    }),
  );
  writeFileSync(path, jsonl(repointed));
  const line = page.locator("[data-plan-live-run]");
  await expect(line).toHaveAttribute("data-plan-live-run", "replaced");
  await expect(page.getByRole("alert")).toContainText("picked.jsonl changed under the viewer");
  await expect(page.getByRole("alert")).toContainText("no step status is shown");
  await expect(page.locator("[data-plan-live-status]")).toHaveCount(0);
  await expect(page.getByText("gate verdict verified")).toHaveCount(0);
  await noAllCapsNoMono(page);
  await shot(page, "replaced");
  offline();
});

test("a truncated file under the viewer shows no step status", async ({ page }) => {
  const lines = await linesAtBread(5);
  const path = join(place.out, "picked.jsonl");
  writeFileSync(path, jsonl(lines));
  await installPicker(page, { path, name: "picked.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  await openPlanAndFollow(page);
  await expectSteps(page, { milk: "Verified", bread: "Running", eggs: "Pending" });
  writeFileSync(path, jsonl(lines.slice(0, 3)));
  await expect(page.locator("[data-plan-live-run]")).toHaveAttribute(
    "data-plan-live-run",
    "replaced",
  );
  await expect(page.locator("[data-plan-live-status]")).toHaveCount(0);
  offline();
});

test("opening a new plan or a trace stops following", async ({ page }) => {
  const lines = await linesAtBread(4);
  const path = join(place.out, "picked.jsonl");
  writeFileSync(path, jsonl(lines));
  await installPicker(page, { path, name: "picked.jsonl" });
  const offline = checkOffline(page);
  await page.goto(`${html.href}#/plan`);
  const gone = async () => {
    await expect(page.locator("[data-plan-live-run]")).toHaveCount(0);
    await expect(page.locator("[data-plan-live-status]")).toHaveCount(0);
    await expect(page.getByText("picked.jsonl")).toHaveCount(0);
  };

  // A trace opened while following replaces the followed run.
  await openPlanAndFollow(page);
  await expectSteps(page, { milk: "Verified", bread: "Pending", eggs: "Pending" });
  await page.getByLabel("Run trace to open").setInputFiles(TRACE);
  await gone();

  // So does a plan opened again while following; a later write to the file brings nothing back.
  await page.getByRole("button", { name: "Follow a running run" }).click();
  await expectSteps(page, { milk: "Verified", bread: "Pending", eggs: "Pending" });
  await page.getByLabel("Plan file to open").setInputFiles(EXAMPLE_PLAN);
  await gone();
  writeFileSync(path, jsonl(lines.slice(0, 3)));
  await page.waitForTimeout(1500);
  await gone();
  offline();
});
