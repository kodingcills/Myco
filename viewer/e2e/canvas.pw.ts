import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { checkOffline, html, screenshotDir } from "./support.ts";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const canvasShotDir = join(screenshotDir, "canvas");

async function openCanvas(page: Page) {
  await page.goto(`${html.href}#/canvas`);
  await expect(
    page.getByRole("heading", { name: "Collect Q3 prices from 12 supplier sheets" }),
  ).toBeVisible();
  await expect(page.locator("[data-example-badge]")).toContainText("EXAMPLE DATA");
  await page.waitForTimeout(120);
}

async function shotCanvas(page: Page, name: string) {
  await mkdir(canvasShotDir, { recursive: true });
  await page.screenshot({ path: join(canvasShotDir, `${name}.png`), animations: "disabled" });
}

test("canvas renders W1 at Card zoom offline with token typography and captures screenshots", async ({
  page,
}) => {
  const offline = checkOffline(page);
  await openCanvas(page);

  const initialState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(initialState?.zoomLevel).toBe("card");
  expect(initialState?.activeStreamCount).toBe(0);

  // Verify every rendered text node uses a token font-size / line-height pair.
  const allowedPairs = new Set(
    Object.values(tokens.font.size).map((s) => `${s.size}px/${s.lineHeight}px`),
  );
  const offPairs = await page.evaluate(() =>
    [...document.querySelectorAll("body *")].flatMap((el) => {
      if (![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim())) {
        return [];
      }
      const style = getComputedStyle(el);
      return [`${style.fontSize}/${style.lineHeight}`];
    }),
  );
  expect([...new Set(offPairs)].filter((pair) => !allowedPairs.has(pair))).toEqual([]);

  // Screenshot 1: Card zoom (default W1 landing with hold & failed visible)
  await shotCanvas(page, "card-1440");

  // Screenshot 2: Hold state focused in Needs-you + node overlay
  await page.getByRole("button", { name: "Group" }).click();
  await page.waitForTimeout(150);
  const groupState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(groupState?.zoomLevel).toBe("group");
  expect(groupState?.activeStreamCount).toBe(0);
  await shotCanvas(page, "group-1440");

  // Expand `extract ×12` back to Card zoom using Enter
  await page.locator("[data-canvas-stage]").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  const expandedState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(expandedState?.zoomLevel).toBe("card");

  // Screenshot 3: Hold state (`merge` overwrite hold selected & centered at Card zoom)
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Select merge");
  await page.keyboard.press("Enter");
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setCamera(-220, -640, 0.9);
  });
  await page.waitForTimeout(150);
  await shotCanvas(page, "hold-1440");

  // Screenshot 4: Failed `extract umbrella` + fork `umbrella·f1` (`fork@cp1` + 2px winner edge)
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Select extract umbrella");
  await page.keyboard.press("Enter");
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setCamera(-80, -480, 0.88);
  });
  await page.waitForTimeout(150);
  await shotCanvas(page, "failed-fork-1440");

  // Screenshot 5: Focus view (S4) on `extract initech` (takeover YOU state)
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Focus extract initech");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Focus view: extract initech" })).toBeVisible();
  await page.waitForTimeout(120);
  await shotCanvas(page, "focus-1440");
  await page.keyboard.press("Escape");

  // Screenshot 6: Pixel mode on failed `extract umbrella`
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Open Pixel mode on extract umbrella");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Focus view: extract umbrella" })).toBeVisible();
  await page.waitForTimeout(120);
  await shotCanvas(page, "pixel-1440");

  offline();
});

test("keyboard navigation (J/K, Enter, Esc, ⌘K) and instant 0ms transitions", async ({ page }) => {
  const offline = checkOffline(page);
  await openCanvas(page);

  const stage = page.locator("[data-canvas-stage]");
  await stage.focus();
  await expect(stage).toBeFocused();

  // Walk nodes with J and K
  await page.keyboard.press("j");
  const overlayAfterJ = page.locator("[data-canvas-node-overlay]");
  await expect(overlayAfterJ).toBeVisible();
  const firstLabel = await overlayAfterJ.getAttribute("aria-label");

  await page.keyboard.press("j");
  const secondLabel = await overlayAfterJ.getAttribute("aria-label");
  expect(secondLabel).not.toBe(firstLabel);

  await page.keyboard.press("k");
  await expect(overlayAfterJ).toHaveAttribute("aria-label", firstLabel!);

  // Enter opens Focus in-place with 0ms keyboard transition
  await page.keyboard.press("Enter");
  const focusShell = page.locator("[data-canvas-focus-shell]");
  await expect(focusShell).toBeVisible();
  await expect(focusShell).toHaveAttribute("data-instant", "true");
  expect(await focusShell.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");

  // Esc steps out with 0ms
  await page.keyboard.press("Escape");
  await expect(focusShell).toHaveCount(0);
  await expect(stage).toBeFocused();

  // ⌘K command menu opens and executes
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("dialog", { name: "Command menu" })).toBeVisible();
  await page.getByLabel("Filter commands").fill("Scale");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(120);
  const scaleState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(scaleState?.nodeCount).toBe(100);

  offline();
});

test("steering edits and injected actions require confirmation and stream cap stays <= 12", async ({
  page,
}) => {
  const offline = checkOffline(page);
  await openCanvas(page);

  // Check operator steering hold workflow
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Focus extract umbrella");
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Steer" }).click();
  await page.getByLabel("C9").fill("19.50");
  await page.getByRole("button", { name: "Propose" }).first().click();

  await expect(page.getByText("Pending operator holds")).toBeVisible();
  await page.getByRole("button", { name: "Confirm handoff" }).first().click();
  await expect(page.getByText("operator-handoff (gate impact: none)")).toBeVisible();

  // Verdict on umbrella remains Failed
  await page.getByRole("tab", { name: "Decisions" }).click();
  await expect(page.getByText('TARGET_MISMATCH: mapped "Category", not "Item #"')).toBeVisible();
  await page.keyboard.press("Escape");

  // Scale mode + expand group + Previews ON: assert <= 12 active streams (exactly 12 running)
  await page.getByRole("button", { name: "Scale · 100" }).click();
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Expand extract ×96");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Previews" }).click();
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setCamera(-680, 10, 0.7);
  });
  await page.waitForTimeout(200);
  const state = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(state?.nodeCount).toBe(100);
  expect(state?.zoomLevel).toBe("card");
  expect(state?.activeStreamCount).toBe(12);

  offline();
});

test("reduced motion uses opacity only without transform animations", async ({ browser }) => {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "reduce",
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const offline = checkOffline(page);
  await openCanvas(page);

  await page.locator("[data-canvas-node-overlay]").getByRole("button", { name: "Focus" }).click();
  const focusShell = page.locator("[data-canvas-focus-shell]");
  await expect(focusShell).toBeVisible();
  const style = await focusShell.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      transitionProperty: cs.transitionProperty,
      transformAnimations: el
        .getAnimations()
        .filter(
          (a) =>
            a.effect instanceof KeyframeEffect &&
            a.effect.getKeyframes().some((k) => "transform" in k),
        ).length,
    };
  });
  expect(style.transitionProperty).toBe("opacity");
  expect(style.transformAnimations).toBe(0);

  offline();
  await context.close();
});

test("100 nodes with 12 live streams stays under 8ms p95 frame time and 50ms long-task limit", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const offline = checkOffline(page);
  await openCanvas(page);

  await page.getByRole("button", { name: "Scale · 100" }).click();
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Expand extract ×96");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Previews" }).click();
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setCamera(-680, 10, 0.7);
  });
  await page.waitForTimeout(200);

  const metrics = await page.evaluate(async () => {
    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) longTasks.push(entry.duration);
      }
    });
    observer.observe({ entryTypes: ["longtask"] });

    window.__MYCO_CANVAS__?.drainFrameTimes();
    const start = performance.now();
    const durationMs = 10_000;

    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        const elapsed = now - start;
        if (elapsed >= durationMs) {
          resolve();
          return;
        }
        const phase = elapsed / durationMs;
        // Sweep across the 12 live streams (col 2-3, rows 0-5) and surrounding 100-node grid at Card zoom.
        const panX = -680 - Math.sin(phase * Math.PI * 4) * 140;
        const panY = 10 - Math.cos(phase * Math.PI * 3) * 60;
        const zoom = 0.68 + 0.08 * Math.sin(phase * Math.PI * 2);
        window.__MYCO_CANVAS__?.setCamera(panX, panY, zoom);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    observer.disconnect();
    const frameTimes = window.__MYCO_CANVAS__?.drainFrameTimes() ?? [];
    const sorted = frameTimes.toSorted((a, b) => a - b);
    const n = sorted.length;
    const round = (v: number) => Number(v.toFixed(2));
    return {
      n,
      min: round(sorted[0] ?? 0),
      median: round(sorted[Math.floor(n / 2)] ?? 0),
      p95: round(sorted[Math.ceil(0.95 * n) - 1] ?? 0),
      max: round(sorted[n - 1] ?? 0),
      longTasks,
      state: window.__MYCO_CANVAS__?.getState(),
    };
  });

  process.stdout.write(`CANVAS_PERF=${JSON.stringify(metrics)}\n`);
  expect(metrics.state?.nodeCount).toBe(100);
  expect(metrics.state?.zoomLevel).toBe("card");
  expect(metrics.state?.activeStreamCount).toBeGreaterThan(0);
  expect(metrics.state?.activeStreamCount).toBeLessThanOrEqual(12);
  expect(metrics.longTasks).toEqual([]);
  expect(metrics.n).toBeGreaterThan(250);
  expect(metrics.p95).toBeLessThan(8);

  offline();
});
