import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import type { ResultRecord } from "../src/data/types.ts";
import { generalSansDir, generalSansProof, routeGeneralSans } from "./general-sans-route.ts";
import { boot, checkOffline, html, screenshotDir, waitForRun } from "./support.ts";

const nothingThisStep = "Nothing shared for this step.";
const nothingThisRun = "This agent shared no reasoning for this run.";
const nothingYet = "Nothing shared yet.";

// Pin locale and zone so the shown local time does not depend on the machine.
test.use({ locale: "en-US", timezoneId: "America/New_York" });

function claude(step: number, content: unknown[]) {
  return { step, type: "assistant", message: { role: "assistant", content } };
}

function codex(step: number, payload: unknown) {
  return { step, type: "response_item", payload };
}

async function openSavedFocus(page: Page, narration: unknown[]) {
  await boot(page);
  const result: ResultRecord = {
    recordKind: "session",
    runId: "narration-fixture",
    startedAt: "2026-11-21T12:00:00.000Z",
    steps: [0, 1, 2].map((step) => ({
      step,
      action: { kind: "type", text: `Work on row ${step + 1}` },
      preconditionResults: [],
      postconditionResults: [],
      stateVersionBefore: step,
      stateVersionAfter: step + 1,
    })),
  };
  const started = Date.parse(result.startedAt);
  const trace = result.steps.map(({ step, action }) => ({
    type: "action",
    step,
    timestamp: new Date(started + step * 1000).toISOString(),
    action,
  }));
  const frames = await page.evaluate(() =>
    [0, 1, 2].map((step) => {
      const canvas = document.createElement("canvas");
      canvas.width = 360 + step;
      canvas.height = 225;
      const drawing = canvas.getContext("2d")!;
      drawing.fillStyle = ["ivory", "lavender", "honeydew"][step]!;
      drawing.fillRect(0, 0, canvas.width, canvas.height);
      drawing.fillStyle = "black";
      drawing.font = "20px sans-serif";
      drawing.fillText(`Saved desktop, step ${step}`, 16, 36);
      return canvas.toDataURL("image/png").split(",")[1]!;
    }),
  );
  const lines = (events: unknown[]) =>
    strToU8(events.map((event) => JSON.stringify(event)).join("\n"));
  const archive: Record<string, Uint8Array> = {
    "result.json": strToU8(JSON.stringify(result)),
    "trace.jsonl": lines([
      {
        type: "run-start",
        runId: result.runId,
        taskId: "narration-fixture",
        startedAt: result.startedAt,
      },
      ...trace,
    ]),
    "trace.extended.jsonl": lines(narration),
  };
  for (const [step, frame] of frames.entries()) {
    archive[`artifacts/desktop-${step}.png`] = Buffer.from(frame, "base64");
    archive[`artifacts/desktop-${step}-meta.json`] = strToU8(JSON.stringify({ step }));
  }
  await page
    .locator("input[multiple]:not([webkitdirectory])")
    .first()
    .setInputFiles({
      name: "Narration fixture.mycotrace",
      mimeType: "application/zip",
      buffer: Buffer.from(zipSync(archive)),
    });
  await waitForRun(page, "Unknown");
  await page.getByRole("button", { name: "Open in Focus" }).click();
  return page.getByRole("region", { name: "Agent narration" });
}

test("saved trace groups narration by step, seeks the playhead and loads the matching desktop", async ({
  page,
}) => {
  const offline = checkOffline(page);
  const panel = await openSavedFocus(page, [
    {
      step: 2,
      type: "item.completed",
      item: { id: "item_1", type: "reasoning", text: "The workbook is ready to save." },
    },
    claude(0, [
      { type: "text", text: "I’ll open the workbook. KEY=test-only" },
      { type: "thinking", thinking: "Private thought." },
    ]),
    claude(0, [{ type: "text", text: "I found the first tab." }]),
    { step: 1, type: "gate-result", verdict: "Failed", text: "Gate-only message." },
  ]);

  const entries = panel.getByRole("button", { name: /Go to step/ });
  await expect(entries).toHaveCount(3);
  await expect(entries.nth(0)).toContainText("Step 0");
  await expect(entries.nth(0)).toContainText("I’ll open the workbook. KEY=[redacted]");
  await expect(entries.nth(0)).toContainText("I found the first tab.");
  await expect(entries.nth(0)).not.toContainText(nothingThisStep);
  await expect(entries.nth(2).locator("[data-narration-summary]")).toHaveText("Reasoning summary");
  await expect(entries.nth(1)).toContainText("Step 1");
  await expect(entries.nth(1).locator("[data-narration-body]")).toHaveText(nothingThisStep);
  await expect(entries.nth(2)).not.toContainText(nothingThisStep);
  await expect(panel.getByText(nothingThisStep)).toHaveCount(1);
  await expect(panel).not.toContainText(nothingThisRun);
  await expect(entries.nth(2)).toContainText("Step 2");
  await expect(entries.nth(2)).toContainText("The workbook is ready to save.");
  await expect(entries.nth(2).locator("time")).toHaveAttribute(
    "datetime",
    "2026-11-21T12:00:02.000Z",
  );
  await expect(panel).not.toContainText(
    /Private thought|Gate-only message|Failed|Unknown|Verified|Recovered/,
  );

  const first = page.getByRole("img", { name: "Desktop frame for step 0" });
  await expect(first).toHaveAttribute("width", "360");
  await entries.nth(2).click();
  await expect(entries.nth(2)).toHaveAttribute("aria-current", "step");
  await expect(page.getByRole("slider", { name: "Playhead" })).toHaveAttribute(
    "aria-valuenow",
    "2",
  );
  const desktop = page.getByRole("img", { name: "Desktop frame for step 2" });
  await expect(desktop).toHaveAttribute("width", "362");
  expect(
    await desktop.evaluate((node: HTMLCanvasElement) => [
      ...node.getContext("2d")!.getImageData(0, 0, 1, 1).data,
    ]),
  ).toEqual([240, 255, 240, 255]);

  await page.getByRole("button", { name: "Back to run" }).click();
  await expect(page.locator("[data-verdict-bar]")).toHaveAttribute("data-verdict", "Unknown");
  offline();
});

test("saved Focus uses the Canvas font and palette for narration and timeline", async ({
  page,
}) => {
  const panel = await openSavedFocus(page, [
    claude(0, [{ type: "text", text: "I’ll open the workbook." }]),
  ]);
  const time = panel.getByRole("button", { name: "Go to step 0" }).locator("time");
  await expect(time).toHaveText("7:00:00 AM");
  await expect(time).toHaveAttribute("datetime", "2026-11-21T12:00:00.000Z");
  await expect(time).toHaveAttribute("title", "2026-11-21T12:00:00.000Z");
  await expect(panel).not.toContainText(/utc/i);
  await expect(time).toHaveCSS("text-transform", "none");
  expect(await time.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(
    /^"?General Sans"?,/,
  );
  await page.getByRole("slider", { name: "Playhead" }).hover();
  const painted = await page.locator("[data-scrubber] canvas").evaluateAll((nodes) => {
    const colors = new Set<string>();
    const contexts = nodes.map((node) => (node as HTMLCanvasElement).getContext("2d")!);
    for (const context of contexts) {
      const { width, height } = context.canvas;
      const { data } = context.getImageData(0, 0, width, height);
      for (let index = 0; index < data.length; index += 4) {
        if (data[index + 3] !== 255) continue;
        const color = [...data.subarray(index, index + 3)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        colors.add(`#${color}`);
      }
    }
    return { rulerFont: contexts[0]!.font, colors: [...colors] };
  });
  expect(painted.rulerFont).toMatch(/General Sans/);
  const { canvas, bg, border, text, focus, live, verdict } = tokens.color;
  expect(painted.colors).toEqual(
    expect.arrayContaining(
      [canvas.surface3, canvas.border.subtle, canvas.border.strong, canvas.text.primary].map(
        (color) => color.toLowerCase(),
      ),
    ),
  );
  const baseColors = new Set(
    [
      ...Object.values(bg),
      ...Object.values(border),
      ...Object.values(text),
      ...Object.values(verdict).flatMap(({ fg, tint }) => [fg, tint]),
      focus,
      live,
    ].map((color) => color.toLowerCase()),
  );
  expect(painted.colors.filter((color) => baseColors.has(color))).toEqual([]);
});

test("saved Focus redacts credential fields and preserves ordinary paths and links", async ({
  page,
}) => {
  const paths = [
    "viewer/src/components/canvas/AgentNarrationPanel.tsx",
    "~/Documents/Quarterly/SupplierPrices2026/final.xlsx",
    "/workspace/project/src/components/Scrubber2.tsx",
    "file:///home/demo/Reports/SupplierPrices2026.xlsx",
    "https://docs.example.test/guides/getting-started/Install-2026",
  ];
  const credentials = [
    ["PROVIDER_API_KEY=fixture-assignment", "PROVIDER_API_KEY=[redacted]"],
    ["X-Api-Key: fixture-header", "X-Api-Key: [redacted]"],
    [
      "https://demo:fixture-password@docs.example.test/Install-2026?access_key=fixture-query&tab=files",
      "https://[redacted]@docs.example.test/Install-2026?access_key=[redacted]&tab=files",
    ],
  ] as const;
  const panel = await openSavedFocus(page, [
    claude(
      0,
      credentials.map(([text]) => ({ type: "text", text })),
    ),
    claude(
      1,
      paths.map((path) => ({ type: "text", text: `Open ${path}.` })),
    ),
  ]);
  const messages = (step: number) =>
    panel.getByRole("button", { name: `Go to step ${step}` }).locator("[data-narration-text]");
  await expect.soft(messages(0)).toHaveText(credentials.map(([, expected]) => expected));
  await expect.soft(messages(1)).toHaveText(paths.map((path) => `Open ${path}.`));
});

test("saved Focus keeps raw Claude and Codex thinking out of the DOM", async ({ page }) => {
  const claudeThinking = "Synthetic Claude reasoning about a fictional workbook.";
  const codexThinking = "Synthetic Codex reasoning about a fictional workbook.";
  const panel = await openSavedFocus(page, [
    claude(0, [{ type: "thinking", thinking: claudeThinking, signature: "fixture-signature" }]),
    codex(1, {
      type: "reasoning",
      summary: [],
      content: [{ type: "reasoning_text", text: codexThinking }],
    }),
  ]);
  const thinkingReachedDom = await page.evaluate(
    (markers) => markers.some((marker) => document.documentElement.outerHTML.includes(marker)),
    [claudeThinking, codexThinking],
  );
  expect(thinkingReachedDom, "Raw provider thinking reached the DOM").toBe(false);
  await expect(panel.getByText(nothingThisRun)).toHaveCount(1);
  await expect(panel.getByRole("button", { name: /Go to step/ })).toHaveCount(0);
});

test("a saved run with no narration shows exactly one run-level line", async ({ page }) => {
  const panel = await openSavedFocus(page, []);
  await expect(panel.getByText(nothingThisRun)).toHaveCount(1);
  await expect(panel.getByText(nothingThisStep)).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Go to step/ })).toHaveCount(0);
});

for (const width of [1440, 1280, 1024]) {
  test(`saved Focus screenshot at ${width}`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 900 });
    const fontRoute = await routeGeneralSans(context);
    if (generalSansDir) await context.setOffline(false);
    await openSavedFocus(page, [
      claude(0, [{ type: "text", text: "I’ll open the workbook." }]),
      codex(1, {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "The first tab has the price table." }],
      }),
    ]);
    await expect(page.getByRole("img", { name: "Desktop frame for step 0" })).toBeVisible();
    if (generalSansDir) {
      const proof = await generalSansProof(page);
      expect(proof.linked && proof.faces.some((face) => face.endsWith("loaded"))).toBe(true);
    }
    expect(fontRoute.unexpected).toEqual([]);
    const folder = join(screenshotDir, "canvas", "agent-narration");
    await mkdir(folder, { recursive: true });
    await page.screenshot({ path: join(folder, `saved-focus-${width}.png`) });
  });
}

for (const provider of ["claude", "codex"] as const) {
  test(`${provider} message without a summary shows its text and no per-step line`, async ({
    page,
  }) => {
    const panel = await openSavedFocus(page, [
      provider === "claude"
        ? claude(0, [{ type: "text", text: "I found the workbook." }])
        : codex(0, {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "I found the workbook." }],
          }),
    ]);
    const first = panel.getByRole("button", { name: "Go to step 0" });
    await expect(first).toContainText("I found the workbook.");
    await expect(first).not.toContainText(nothingThisStep);
    await expect(panel).not.toContainText(nothingThisRun);
    await expect(panel.locator("[data-narration-summary]")).toHaveCount(0);
  });
}

async function openDemoFocus(page: Page, time: number, nodeId = "extract-acme") {
  await page.goto(`${html.href}#/canvas?t=${time}`);
  await expect(page.locator("[data-canvas-app]")).toBeVisible();
  await page.evaluate((id) => window.__MYCO_CANVAS__?.openFocusWithOrigin(id), nodeId);
  const panel = page.getByRole("region", { name: "Agent narration" });
  await expect(panel).toBeVisible();
  return panel;
}

test("a running node without narration says nothing is shared yet, never the run-level line", async ({
  page,
}) => {
  // initech runs from 4s to 41s and has no demo narration.
  const panel = await openDemoFocus(page, 13, "extract-initech");
  await expect(page.locator("[data-canvas-focus-header]")).toContainText("Running");
  await expect(panel.getByText(nothingYet)).toHaveCount(1);
  await expect(panel).not.toContainText(nothingThisRun);
  await expect(panel.getByRole("button", { name: /Go to step/ })).toHaveCount(0);
});

test("live playback follows new steps until a wheel scroll and resumes on Back to live", async ({
  page,
}) => {
  await page.clock.install();
  const panel = await openDemoFocus(page, 4);
  await page.getByRole("button", { name: "Play demo" }).click();
  await page.clock.runFor(6250);
  const scroll = panel.locator("[data-narration-scroll]");
  const positions = () =>
    scroll.evaluate((el) => ({ top: el.scrollTop, bottom: el.scrollHeight - el.clientHeight }));
  await expect(panel.getByRole("button", { name: "Go to step 3" })).toBeVisible();
  await expect
    .poll(async () => {
      const { top, bottom } = await positions();
      return bottom > 0 && Math.abs(top - bottom) <= 1;
    })
    .toBe(true);
  await scroll.hover();
  await page.mouse.wheel(0, -600);
  const resume = panel.getByRole("button", { name: "Back to live" });
  await expect(resume).toBeVisible();
  await expect.poll(async () => (await positions()).top).toBe(0);
  await page.clock.runFor(3250);
  await expect(panel.getByRole("button", { name: "Go to step 4" })).toBeAttached();
  await expect.poll(async () => (await positions()).top).toBe(0);
  await resume.click();
  await expect(resume).toHaveCount(0);
  await expect
    .poll(async () => {
      const { top, bottom } = await positions();
      return Math.abs(top - bottom);
    })
    .toBeLessThanOrEqual(1);

  await panel.getByRole("button", { name: "Go to step 2" }).click();
  await expect(page.getByRole("slider", { name: "Node timeline scrubber" })).toHaveAttribute(
    "aria-valuenow",
    "7",
  );
  await expect(panel.getByRole("button", { name: "Go to step 4" })).toBeAttached();
  await resume.click();
  await expect(page.getByRole("button", { name: "Pause demo" })).toBeVisible();
});

for (const width of [1440, 1280, 1024]) {
  test(`narration uses sentence case, General Sans and neutral palette tokens at ${width}`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const fontRoute = await routeGeneralSans(context);
    if (generalSansDir) await context.setOffline(false);
    const panel = await openDemoFocus(page, 13);
    await expect(panel.getByRole("button", { name: "Go to step 4" })).toBeVisible();
    // Show the first entry in the screenshot and exercise the detached-follow affordance.
    const scroll = panel.locator("[data-narration-scroll]");
    await scroll.hover();
    await page.mouse.wheel(0, -600);
    await expect(panel.getByRole("button", { name: "Back to live" })).toBeVisible();
    if (generalSansDir) {
      const proof = await generalSansProof(page);
      expect(proof.linked && proof.faces.some((face) => face.endsWith("loaded"))).toBe(true);
    }
    expect(fontRoute.unexpected).toEqual([]);

    const { canvas } = tokens.color;
    const neutral = [
      ...Object.values(canvas.text),
      ...Object.values(canvas.border),
      canvas.surface2,
      canvas.surface3,
      canvas.accent,
    ];
    const problems = await panel.evaluate((root, allowedHex) => {
      const rgb = (hex: string) =>
        `rgb(${[1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16)).join(", ")})`;
      const colors = new Set([...allowedHex.map(rgb), "rgba(0, 0, 0, 0)"]);
      const failures: string[] = [];
      for (const el of [root, ...root.querySelectorAll("*")]) {
        if (!el.getClientRects().length) continue;
        const style = getComputedStyle(el);
        if (
          !/^(?:"General Sans"|General Sans),/.test(style.fontFamily) ||
          /mono/i.test(style.fontFamily)
        ) {
          failures.push(`Font ${style.fontFamily}`);
        }
        if (style.textTransform !== "none") failures.push(`Transform ${style.textTransform}`);
        for (const property of [
          "color",
          "background-color",
          "border-inline-start-color",
          "border-top-color",
          "border-bottom-color",
        ]) {
          const value = style.getPropertyValue(property);
          if (!colors.has(value)) failures.push(`${property} ${value}`);
        }
      }
      return failures;
    }, neutral);
    expect(problems).toEqual([]);
    expect(await panel.textContent()).not.toMatch(
      /\b[A-Z][A-Z_\d]{1,}\b|\b(?:Verified|Failed|Recovered|Unknown)\b/,
    );
    const folder = join(screenshotDir, "canvas", "agent-narration");
    await mkdir(folder, { recursive: true });
    await page.screenshot({ path: join(folder, `focus-${width}.png`) });
  });
}
