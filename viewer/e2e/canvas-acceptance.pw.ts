import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { checkOffline, html, screenshotDir } from "./support.ts";

// Headless acceptance tests for issue 1111 round 1: the trust bug, fit to window, the bottom
// bar, the General Sans font and case audit, and the palette screenshots.

const WIDTHS = [1024, 1280, 1440] as const;
const shotDir = join(screenshotDir, "canvas", "round1");

async function newPage(browser: Browser, width: number, height = 900) {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "reduce",
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ = true;
  });
  const offline = checkOffline(page);
  return { context, page, offline };
}

async function openCanvas(page: Page, query = "") {
  await page.goto(`${html.href}#/canvas${query ? `?${query}` : ""}`);
  await expect(page.locator("[data-canvas-app]")).toBeVisible();
  await page.evaluate(async () => {
    if ("fonts" in document) await document.fonts.ready;
  });
  await settle(page);
}

async function settle(page: Page) {
  await page.waitForTimeout(120);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

const state = (page: Page) => page.evaluate(() => window.__MYCO_CANVAS__!.getState());

async function waitForStop(page: Page, t: number, timeout: number) {
  await expect
    .poll(
      async () => {
        const s = await state(page);
        return s.timelineT === t && !s.playing;
      },
      { timeout, intervals: [250] },
    )
    .toBe(true);
}

/** Every node hit box lies inside the canvas stage. */
async function nodesOutsideStage(page: Page) {
  return page.evaluate(() => {
    const stage = document.querySelector("[data-canvas-stage]")!.getBoundingClientRect();
    const boxes = window.__MYCO_CANVAS__!.getHitBoxes().filter((b) => b.kind === "node");
    return {
      count: boxes.length,
      outside: boxes
        .filter((b) => b.x < 0 || b.y < 0 || b.x + b.w > stage.width || b.y + b.h > stage.height)
        .map((b) => ({ id: b.id, x: b.x, y: b.y, w: b.w, h: b.h })),
      ids: boxes.map((b) => b.id),
    };
  });
}

test("trust bug: Play from 0:00, Fork from checkpoint 1 at 0:30, Approve at 0:50, soylent unanswered ends NOT Verified", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { context, page, offline } = await newPage(browser, 1440);
  await openCanvas(page);
  expect((await state(page)).playing).toBe(true);

  // 0:30 — the umbrella extract fails and playback pauses. Fork from checkpoint 1.
  await waitForStop(page, 30, 60_000);
  await page
    .locator("[data-canvas-needs-you]")
    .getByRole("button", { name: "Fork from checkpoint 1" })
    .click();
  expect((await state(page)).playing).toBe(true);

  // 0:50 — merge holds before overwriting. Approve it. Soylent's question stays open.
  await waitForStop(page, 50, 60_000);
  expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");
  await page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }).click();

  // 1:00 — the run must NOT read Verified.
  await waitForStop(page, 60, 30_000);
  const end = await state(page);
  expect(end.nodeStatuses["extract-soylent"]).toBe("asks");
  expect(end.nodeStatuses.merge).not.toBe("verified");
  expect(end.nodeStatuses["final-check"]).not.toBe("verified");
  expect(end.mergeGateVerifiedAt).toBeUndefined();
  expect(end.finalCheckGateVerifiedAt).toBeUndefined();
  const runState = page.locator("[data-canvas-header] [data-run-state]");
  await expect(runState).toHaveAttribute("data-run-state", "needs-you");
  await expect(runState).toHaveText("Needs you");
  await expect(page.locator("[data-assisted-badge]")).toHaveCount(0);
  await expect(page.locator("[data-canvas-header]")).not.toContainText("Verified");
  // Playback stopped at the ceiling instead of spinning while the question is open.
  const seqAtEnd = end.playbackEventSeq;
  await page.waitForTimeout(600);
  expect((await state(page)).playbackEventSeq).toBe(seqAtEnd);

  // Answer soylent; Verified still needs real gate events, so it does not appear yet.
  await page.locator("[data-canvas-needs-you]").getByRole("button", { name: "Answer" }).click();
  await expect(runState).not.toHaveAttribute("data-run-state", "verified");
  expect((await state(page)).soylentGateVerifiedAt).toBeUndefined();

  // Real Play records soylent's, merge's and the final check's gates in order: now Verified.
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play demo" }).click();
  await expect(runState).toHaveAttribute("data-run-state", "verified", { timeout: 10_000 });
  const verified = await state(page);
  expect(verified.nodeStatuses["extract-soylent"]).toBe("verified");
  expect(verified.nodeStatuses.merge).toBe("verified");
  expect(verified.nodeStatuses["final-check"]).toBe("verified");
  offline();
  await context.close();
});

test("fit to window: every node is in view at t=20 and at the end, at 1024, 1280 and 1440", async ({
  browser,
}) => {
  for (const width of WIDTHS) {
    const { context, page, offline } = await newPage(browser, width);
    for (const query of ["t=20", "t=60&fork=1"]) {
      await openCanvas(page, query);
      const result = await nodesOutsideStage(page);
      expect(result.count, `${width} ${query}`).toBeGreaterThanOrEqual(15);
      expect(result.outside, `${width} ${query}`).toEqual([]);
      if (query.includes("t=60")) expect(result.ids).toContain("final-check");
    }
    // "Fit graph in view" (run menu) returns to the fit after the operator pans away.
    await page.evaluate(() => window.__MYCO_CANVAS__!.setCamera(-2000, -2000, 1));
    await settle(page);
    expect((await nodesOutsideStage(page)).outside.length).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Run menu" }).click();
    await page.getByRole("button", { name: /Fit graph in view/ }).click();
    await settle(page);
    expect((await nodesOutsideStage(page)).outside, `${width} after Fit`).toEqual([]);
    offline();
    await context.close();
  }
});

test("fit to window: after resizing from 1440 to 1024 the final check is still visible", async ({
  browser,
}) => {
  const { context, page, offline } = await newPage(browser, 1440);
  await openCanvas(page, "t=60&fork=1");
  expect((await nodesOutsideStage(page)).outside).toEqual([]);
  await page.setViewportSize({ width: 1024, height: 900 });
  await settle(page);
  const after = await nodesOutsideStage(page);
  expect(after.ids).toContain("final-check");
  expect(after.outside).toEqual([]);
  offline();
  await context.close();
});

test("bottom bar is at least 40px tall with a wider scrubber, at 1024, 1280 and 1440", async ({
  browser,
}) => {
  for (const width of WIDTHS) {
    const { context, page, offline } = await newPage(browser, width);
    await openCanvas(page, "t=20");
    const bar = await page.locator("[data-canvas-status]").boundingBox();
    const scrub = await page.locator("[data-canvas-scrub]").boundingBox();
    expect(bar!.height, `${width}`).toBeGreaterThanOrEqual(40);
    expect(bar!.height).toBe(tokens.layout.canvasStatusBar);
    expect(scrub!.width, `${width}`).toBeGreaterThanOrEqual(tokens.layout.canvasScrubMinWidth);
    if (width >= 1280) expect(scrub!.width).toBeGreaterThanOrEqual(240);
    // The bar's contents stay on one row without clipping.
    const overflow = await page.evaluate(() => {
      const el = document.querySelector("[data-canvas-status]") as HTMLElement;
      return el.scrollWidth - el.clientWidth;
    });
    expect(overflow, `${width}`).toBeLessThanOrEqual(0);
    offline();
    await context.close();
  }
});

test("font and case audit: every visible text node is General Sans or its system sans fallback, no uppercase, no monospace", async ({
  browser,
}) => {
  const canvasFamily = tokens.font.family.canvas;
  expect(canvasFamily.startsWith('"General Sans"')).toBe(true);
  expect(canvasFamily).not.toMatch(/mono|serif"|Serif/);
  for (const width of WIDTHS) {
    const { context, page, offline } = await newPage(browser, width);
    // Failed umbrella in Focus with its error code expanded, then the run menu popover.
    await openCanvas(page, "t=30&focus=extract-umbrella");
    const details = page.locator("[data-error-details]");
    await expect(details).toHaveCount(1);
    await expect(details).not.toHaveAttribute("open", "");
    await details.locator("summary").click();
    await expect(details).toContainText("TARGET_MISMATCH");
    const focusAudit = await auditText(page, canvasFamily);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Run menu" }).click();
    await settle(page);
    const menuAudit = await auditText(page, canvasFamily);
    await page.keyboard.press("Escape");
    await openCanvas(page, "t=50&fork=1");
    const holdAudit = await auditText(page, canvasFamily);
    for (const [name, audit] of [
      ["focus", focusAudit],
      ["menu", menuAudit],
      ["hold", holdAudit],
    ] as const) {
      expect(audit.checked, `${width} ${name}`).toBeGreaterThan(10);
      expect(audit.issues, `${width} ${name}`).toEqual([]);
    }
    expect(focusAudit.texts.some((t) => t.includes("TARGET_MISMATCH"))).toBe(true);
    // Canvas-drawn text uses the same family (the 2D context records every font it set).
    const canvasFonts = await page.evaluate(
      () => window.__MYCO_CANVAS__!.getState().minCanvasFontPx,
    );
    expect(canvasFonts).toBeGreaterThanOrEqual(12);
    offline();
    await context.close();
  }
});

async function auditText(page: Page, canvasFamily: string) {
  return page.evaluate((family) => {
    const issues: Array<Record<string, string>> = [];
    const texts: string[] = [];
    let checked = 0;
    for (const el of document.querySelectorAll("body *")) {
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent?.trim() ?? "")
        .join(" ")
        .trim();
      if (!own) continue;
      const rects = (el as HTMLElement).getClientRects();
      const cs = getComputedStyle(el);
      if (rects.length === 0 || cs.visibility === "hidden" || cs.display === "none") continue;
      checked++;
      texts.push(own);
      const familyOk = cs.fontFamily === family;
      const mono = /mono/i.test(cs.fontFamily);
      const upper = cs.textTransform === "uppercase" || cs.fontVariantCaps !== "normal";
      if (!familyOk || mono || upper) {
        issues.push({
          text: own.slice(0, 40),
          fontFamily: cs.fontFamily,
          textTransform: cs.textTransform,
          fontVariantCaps: cs.fontVariantCaps,
        });
      }
    }
    return { checked, issues, texts };
  }, canvasFamily);
}

test("palette screenshots: idle, live, needs-you, verified and failed at 1440, 1280 and 1024", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await mkdir(shotDir, { recursive: true });
  for (const width of [1440, 1280, 1024] as const) {
    const { context, page, offline } = await newPage(browser, width);
    const shot = (name: string) => page.screenshot({ path: join(shotDir, `${name}-${width}.png`) });

    await openCanvas(page, "t=0");
    await shot("idle");
    await openCanvas(page, "t=20");
    await shot("live");
    await openCanvas(page, "t=30");
    await shot("failed");
    await openCanvas(page, "t=50&fork=1");
    await shot("needs-you");

    // Verified: answer soylent, approve merge, then let real playback record every gate.
    await page.evaluate(() => window.__MYCO_CANVAS__!.openFocusWithOrigin("extract-soylent"));
    await page
      .getByRole("region", { name: "Focus view: extract soylent" })
      .getByRole("button", { name: "Answer" })
      .click();
    await page.keyboard.press("Escape");
    await settle(page);
    // Below 1440 the fit camera shows the Group level, so approve from the needs-you strip.
    await page.locator("[data-canvas-needs-you]").getByRole("button", { name: "Approve" }).click();
    await page.evaluate(() => window.__MYCO_CANVAS__!.setTimelineT(53.5, true));
    await expect(page.locator("[data-canvas-header] [data-run-state]")).toHaveAttribute(
      "data-run-state",
      "verified",
      { timeout: 15_000 },
    );
    await waitForStop(page, 60, 15_000);
    await settle(page);
    await shot("verified");
    offline();
    await context.close();
  }
});
