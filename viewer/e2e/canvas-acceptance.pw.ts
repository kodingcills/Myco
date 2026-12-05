import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { generalSansDir, generalSansProof, routeGeneralSans } from "./general-sans-route.ts";
import { checkOffline, html, screenshotDir } from "./support.ts";

// Headless acceptance tests for issue 1111 round 1: the trust bug, fit to window, the bottom
// bar, the General Sans font and case audit, and the palette screenshots.

const WIDTHS = [1024, 1280, 1440] as const;
const shotDir = join(screenshotDir, "canvas", "round1");

async function newPage(browser: Browser, width: number, height = 900, hasTouch = false) {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "reduce",
    viewport: { width, height },
    deviceScaleFactor: 1,
    hasTouch,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ = true;
  });
  const offline = checkOffline(page);
  return { context, page, offline };
}

/**
 * Like `newPage`, but when MYCO_GENERAL_SANS_DIR is set the page is online with Fontshare served
 * from that local folder, so screenshots and the font audit see real General Sans. Without the
 * variable it is the offline page above (system sans fallback). The returned check asserts that
 * nothing but the two Fontshare hosts was requested, and that every font request was local.
 */
async function newFontPage(browser: Browser, width: number, height = 900) {
  if (!generalSansDir) return newPage(browser, width, height);
  const context = await browser.newContext({
    offline: false,
    reducedMotion: "reduce",
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  const route = await routeGeneralSans(context);
  const page = await context.newPage();
  await page.addInitScript(() => {
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ = true;
  });
  const offline = () => {
    expect(route.unexpected).toEqual([]);
    expect(route.served.length).toBeGreaterThan(0);
  };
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

const stripAction = (page: Page, name: string) =>
  page.locator("[data-canvas-needs-you]").getByRole("button", { name, exact: true });

async function letStripArm(page: Page, name: string) {
  await expect(stripAction(page, name)).toBeVisible();
  await page.waitForTimeout(550);
}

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
  await letStripArm(page, "Fork from checkpoint 1");
  await page
    .locator("[data-canvas-needs-you]")
    .getByRole("button", { name: "Fork from checkpoint 1" })
    .click();
  expect((await state(page)).playing).toBe(true);

  // 0:50 — merge holds before overwriting. Approve it. Soylent's question stays open.
  await waitForStop(page, 50, 60_000);
  expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");
  // A deliberate Approve: after the shared consent guard window has passed.
  const cardApprove = page
    .locator("[data-canvas-card-actions]")
    .getByRole("button", { name: "Approve" });
  await expect(cardApprove).toBeVisible();
  await page.waitForTimeout(550);
  await cardApprove.click();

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

/**
 * Round 2, B1: the strip shows merge's Approve on top and soylent's Answer next. A double
 * activation aimed at Approve must never answer soylent. Approve at the hold resumes playback,
 * so the run plays to 1:00 and must stop there NOT Verified, with soylent still asking.
 */
async function expectDoubleApproveLeavesSoylentOpen(page: Page, label: string) {
  await waitForStop(page, 60, 30_000);
  const end = await state(page);
  expect(end.nodeStatuses["extract-soylent"], label).toBe("asks");
  expect(end.soylentGateVerifiedAt, label).toBeUndefined();
  expect(end.nodeStatuses.merge, label).not.toBe("verified");
  expect(end.nodeStatuses["final-check"], label).not.toBe("verified");
  const runState = page.locator("[data-canvas-header] [data-run-state]");
  await expect(runState, label).toHaveAttribute("data-run-state", "needs-you");
  // The strip still offers soylent's Answer: the question was never answered.
  await expect(
    page.locator("[data-canvas-needs-you]").getByRole("button", { name: "Answer" }),
    label,
  ).toBeVisible();
}

async function waitForStripSwap(page: Page, node: string) {
  await page.waitForFunction(
    (id) =>
      document.querySelector("[data-needs-you-action]")?.getAttribute("data-needs-you-action") ===
      id,
    node,
  );
}

async function expectActionAt(page: Page, x: number, y: number, node: string) {
  expect(
    await page.evaluate(
      ({ x, y }) =>
        document
          .elementFromPoint(x, y)
          ?.closest("[data-needs-you-action]")
          ?.getAttribute("data-needs-you-action"),
      { x, y },
    ),
  ).toBe(node);
}

for (const width of [1440, 1024] as const) {
  test(`B1-R: playback appearance and replacement protect the new target (${width})`, async ({
    browser,
  }) => {
    test.setTimeout(45_000);
    const { context, page, offline } = await newPage(browser, width);
    // Measure the layout at 0:35, then rewind and play through the real appearance.
    await openCanvas(page, "t=35&fork=1");
    const answer = stripAction(page, "Answer");
    const box = (await answer.boundingBox())!;
    const y = box.y + box.height / 2;
    const appearanceX = box.x + box.width / 2;
    await openCanvas(page, "t=50&fork=1");
    const approveBox = (await stripAction(page, "Approve").boundingBox())!;
    await openCanvas(page, "t=34&fork=1");
    await expect(page.locator("[data-canvas-needs-you]")).toHaveCount(0);
    expect(
      await page.evaluate(
        ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("[data-canvas-stage]")),
        { x: appearanceX, y },
      ),
    ).toBe(true);
    await page.getByRole("button", { name: "Play demo" }).click();
    await waitForStripSwap(page, "extract-soylent");
    const appearedAt = Date.now();
    await expectActionAt(page, appearanceX, y, "extract-soylent");
    await page.mouse.click(appearanceX, y);
    expect(Date.now() - appearedAt).toBeLessThan(300);
    expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");

    // Playback keeps going. The next hold puts Approve under the old Answer.
    const oldAnswer = (await answer.boundingBox())!;
    const left = Math.max(oldAnswer.x, approveBox.x);
    const right = Math.min(oldAnswer.x + oldAnswer.width, approveBox.x + approveBox.width);
    const top = Math.max(oldAnswer.y, approveBox.y);
    const bottom = Math.min(oldAnswer.y + oldAnswer.height, approveBox.y + approveBox.height);
    expect(right).toBeGreaterThan(left);
    expect(bottom).toBeGreaterThan(top);
    const x = (left + right) / 2;
    const oldY = (top + bottom) / 2;
    await expectActionAt(page, x, oldY, "extract-soylent");
    await page.mouse.move(x, oldY);
    await waitForStripSwap(page, "merge");
    const swappedAt = Date.now();
    await expectActionAt(page, x, oldY, "merge");
    await page.mouse.click(x, oldY);
    expect(Date.now() - swappedAt).toBeLessThan(300);
    expect(await state(page)).toMatchObject({
      timelineT: 50,
      playing: false,
      nodeStatuses: { merge: "hold", "extract-soylent": "asks" },
    });
    await page.mouse.down();
    await page.waitForTimeout(550);
    await page.mouse.up();
    expect((await state(page)).nodeStatuses.merge).toBe("hold");
    await letStripArm(page, "Approve");
    await stripAction(page, "Approve").click();
    expect((await state(page)).nodeStatuses.merge).not.toBe("hold");
    expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");
    offline();
    await context.close();
  });

  test(`B1-R: four clicks restart the guard after Approve (${width})`, async ({ browser }) => {
    const { context, page, offline } = await newPage(browser, width);
    await openCanvas(page, "t=50&fork=1");
    await letStripArm(page, "Approve");
    const box = (await stripAction(page, "Approve").boundingBox())!;
    const x = box.x + box.width * 0.8;
    const y = box.y + box.height / 2;
    await page.mouse.click(x, y);
    await waitForStripSwap(page, "extract-soylent");
    await expectActionAt(page, x, y, "extract-soylent");
    for (let index = 0; index < 3; index++) {
      await page.waitForTimeout(170);
      await page.mouse.click(x, y);
      expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");
    }
    await letStripArm(page, "Answer");
    await stripAction(page, "Answer").click();
    expect((await state(page)).nodeStatuses["extract-soylent"]).not.toBe("asks");
    offline();
    await context.close();
  });

  test(`B1-R: a key held across the window and an early touch cannot approve (${width})`, async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, width, 900, true);
    // Held touches need raw touch events. The session is slow to open, so open it on a first
    // load at 0:49 (no Approve yet), then follow the 0:50 link: Approve mounts afresh there and
    // the guard timing below starts from it. (A full reload after opening the session would
    // drop the offline emulation.)
    await openCanvas(page, "t=49&fork=1");
    await expect(stripAction(page, "Approve")).toHaveCount(0);
    const cdp = await context.newCDPSession(page);
    await openCanvas(page, "t=50&fork=1");
    const approve = stripAction(page, "Approve");
    const box = (await approve.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    // An early tap is blocked and restarts the guard window.
    await page.touchscreen.tap(cx, cy);
    expect((await state(page)).nodeStatuses.merge, "early tap").toBe("hold");
    // A touch that starts inside that restarted window and is held well past it. The window is
    // over when it ends, so only the own-press rule (the press began under the guard) blocks it.
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cx, y: cy }],
    });
    await page.waitForTimeout(800);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect((await state(page)).nodeStatuses.merge, "touch held across the window").toBe("hold");
    // The blocked touch restarted the window again: a key pressed now and held past it.
    await approve.focus();
    await page.keyboard.down("Space");
    await page.waitForTimeout(800);
    await page.keyboard.up("Space");
    expect((await state(page)).nodeStatuses.merge, "Space held across the window").toBe("hold");
    await letStripArm(page, "Approve");
    await approve.tap();
    expect((await state(page)).nodeStatuses.merge).not.toBe("hold");
    expect((await state(page)).nodeStatuses["extract-soylent"]).toBe("asks");
    offline();
    await context.close();
  });

  test(`B1 keyboard: Enter twice on the strip's Approve never answers soylent (${width})`, async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const { context, page, offline } = await newPage(browser, width);
    await openCanvas(page, "t=50&fork=1");
    const strip = page.locator("[data-canvas-needs-you]");
    const approve = strip.getByRole("button", { name: "Approve" });
    await letStripArm(page, "Approve");
    await approve.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    // Focus parked on the strip itself, never on the next item's button.
    const active = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return { tag: el?.tagName, strip: el?.hasAttribute("data-canvas-needs-you") };
    });
    expect(active).toEqual({ tag: "SECTION", strip: true });
    await page.keyboard.press("Enter");
    await expectDoubleApproveLeavesSoylentOpen(page, `keyboard ${width}`);
    offline();
    await context.close();
  });

  test(`B1 mouse: double-click at the right side of the strip's Approve never answers soylent (${width})`, async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const { context, page, offline } = await newPage(browser, width);
    await openCanvas(page, "t=50&fork=1");
    await letStripArm(page, "Approve");
    const approve = page
      .locator("[data-canvas-needs-you]")
      .getByRole("button", { name: "Approve" });
    const box = (await approve.boundingBox())!;
    // The second click of the double-click lands where soylent's Answer now sits.
    await page.mouse.dblclick(box.x + box.width * 0.8, box.y + box.height / 2);
    await expectDoubleApproveLeavesSoylentOpen(page, `mouse ${width}`);
    offline();
    await context.close();
  });
}

test("B1 control: after the guard window a deliberate click on Answer still works", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, page, offline } = await newPage(browser, 1440);
  await openCanvas(page, "t=50&fork=1");
  const strip = page.locator("[data-canvas-needs-you]");
  await letStripArm(page, "Approve");
  await strip.getByRole("button", { name: "Approve" }).click();
  await page.waitForTimeout(700);
  await strip.getByRole("button", { name: "Answer" }).click();
  await expect
    .poll(async () => (await state(page)).soylentGateVerifiedAt !== undefined, { timeout: 15_000 })
    .toBe(true);
  offline();
  await context.close();
});

test("B2: while recovery runs, Focus, keyboard T, quick actions and the command menu offer no Take over or Fork", async ({
  browser,
}) => {
  const { context, page, offline } = await newPage(browser, 1440);
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  // globex failed at t=24 while its automatic retry globex·2 runs.
  await openCanvas(page, "t=24&focus=extract-globex");
  const focus = page.getByRole("region", { name: "Focus view: extract globex" });
  await expect(focus).toBeVisible();
  await expect(focus.locator("[data-replacement-running]")).toContainText("globex·2 is running");
  await expect(focus.getByRole("button", { name: /Take over/ })).toHaveCount(0);
  await expect(focus.getByRole("button", { name: /Fork from checkpoint 1/ })).toHaveCount(0);
  await expect(focus.getByRole("button", { name: /Retry from checkpoint 1/ })).toHaveCount(0);

  // Keyboard T and its Cmd/Ctrl+Shift+T twin leave the failed node alone.
  await page.keyboard.press("t");
  await page.keyboard.press(`${mod}+Shift+T`);
  await settle(page);
  expect((await state(page)).nodeStatuses["extract-globex"]).toBe("failed");
  await page.keyboard.press("Escape");
  await openCanvas(page, "t=24&sel=extract-globex&zoom=1");
  await page.locator("[data-canvas-stage]").focus();
  await page.keyboard.press("t");
  await settle(page);
  expect((await state(page)).nodeStatuses["extract-globex"]).toBe("failed");

  const stage = (await page.locator("[data-canvas-stage]").boundingBox())!;
  const globex = await page.evaluate(() =>
    window
      .__MYCO_CANVAS__!.getHitBoxes()
      .find((box) => box.kind === "node" && box.id === "extract-globex"),
  );
  expect(globex).toBeDefined();
  await page.mouse.move(stage.x + globex!.x + globex!.w / 2, stage.y + globex!.y + globex!.h / 2);
  const toolbar = page.getByRole("toolbar", { name: "Quick actions for extract globex" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Take over" })).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "Fork from checkpoint 1" })).toHaveCount(0);

  // Command menu: no second fork of the umbrella while umbrella·f1 runs.
  await openCanvas(page, "t=35&fork=1");
  expect((await state(page)).nodeStatuses["extract-umbrella-f1"]).not.toBe("verified");
  await page.keyboard.press(`${mod}+k`);
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /Fork extract umbrella/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Control: with the umbrella failed and no fork yet (0:30), the menu does offer the fork.
  await openCanvas(page, "t=30");
  await page.keyboard.press(`${mod}+k`);
  await expect(
    page.getByRole("dialog", { name: "Command menu" }).getByRole("option", {
      name: /Fork extract umbrella/,
    }),
  ).toHaveCount(1);
  offline();
  await context.close();
});

test("UX 3: an approved merge blocked by soylent's open question says it waits for the answer", async ({
  browser,
}) => {
  const { context, page, offline } = await newPage(browser, 1440);
  await openCanvas(page, "t=50&fork=1");
  await letStripArm(page, "Approve");
  await page.locator("[data-canvas-needs-you]").getByRole("button", { name: "Approve" }).click();
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Pause demo" }).click();
  await page.evaluate(() => window.__MYCO_CANVAS__!.setTimelineT(55, false));
  await settle(page);
  expect((await state(page)).nodeStatuses.merge).toBe("queued");
  await page.evaluate(() => window.__MYCO_CANVAS__!.openFocusWithOrigin("merge"));
  const mergeFocus = page.getByRole("region", { name: "Focus view: merge" });
  await expect(mergeFocus).toContainText("waits for extract soylent to be answered");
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
    const { context, page, offline } = await newFontPage(browser, width);
    // Failed umbrella in Focus with its error code expanded, then the run menu popover.
    await openCanvas(page, "t=30&focus=extract-umbrella");
    await expectGeneralSansRendered(page, `audit ${width}`);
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

/**
 * With MYCO_GENERAL_SANS_DIR set, prove General Sans really rendered (faces loaded, the font check
 * passes, the stylesheet link is present) and print the proof. Offline runs skip this: they render
 * the system sans fallback by design.
 */
async function expectGeneralSansRendered(page: Page, label: string) {
  if (!generalSansDir) return;
  const proof = await generalSansProof(page);
  process.stdout.write(`GENERAL_SANS_PROOF ${label} ${JSON.stringify(proof)}\n`);
  expect(proof.linked, label).toBe(true);
  expect(proof.check, label).toBe(true);
  expect(proof.faces.filter((f) => f.endsWith("loaded")).length, label).toBeGreaterThanOrEqual(2);
  expect(proof.computedFamily, label).toBe(tokens.font.family.canvas);
}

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
    const { context, page, offline } = await newFontPage(browser, width);
    const shot = async (name: string) => {
      await expectGeneralSansRendered(page, `${name}-${width}`);
      await settle(page);
      await page.screenshot({ path: join(shotDir, `${name}-${width}.png`) });
    };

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
    const railAnswer = page
      .getByRole("region", { name: "Focus view: extract soylent" })
      .getByRole("button", { name: "Answer" });
    await expect(railAnswer).toBeVisible();
    await page.waitForTimeout(550);
    await railAnswer.click();
    await page.keyboard.press("Escape");
    await settle(page);
    // Below 1440 the fit camera shows the Group level, so approve from the needs-you strip.
    await letStripArm(page, "Approve");
    await page.locator("[data-canvas-needs-you]").getByRole("button", { name: "Approve" }).click();
    await page.evaluate(() => window.__MYCO_CANVAS__!.setTimelineT(53.5, true));
    await expect(page.locator("[data-canvas-header] [data-run-state]")).toHaveAttribute(
      "data-run-state",
      "verified",
      { timeout: 15_000 },
    );
    await waitForStop(page, 60, 30_000);
    await settle(page);
    await shot("verified");
    offline();
    await context.close();
  }
});
