import { type Browser, expect, type Page, test } from "@playwright/test";
import { checkOffline, html } from "./support.ts";

// Issue 1111, the shared consent guard. No consent action (Approve, Reject, Answer, ...) and no
// recovery action (Fork, Take over) can be triggered by input that began before it appeared, on
// any route: strip, card, command menu, Focus rail, keyboard and touch.
//
// Every test uses real playback and real mouse, keyboard or touch input. The appearance tests
// play the lead's sequence from 0:00 (Play, strip Fork at 0:30, then the 0:50 hold), click where
// the action appears as soon as it is in the DOM, and assert, from timestamps recorded in the
// page, that the input began within 300 ms of the action appearing.

const GUARD_MS = 500;
const mod = process.platform === "darwin" ? "Meta" : "Control";

declare global {
  interface Window {
    __guardLog?: {
      appear: Array<{ action: string; t: number }>;
      downs: Array<{ action: string | null; t: number; kind: string }>;
      /** For each key-down: the command menu row highlighted at that moment. */
      highlight: string[];
    };
  }
}

async function newPage(browser: Browser, width: number, hasTouch = false) {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "reduce",
    viewport: { width, height: 900 },
    deviceScaleFactor: 1,
    hasTouch,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ = true;
    // Name each action by where it is and what it says ("card:Approve", "rail:Approve",
    // "menu:Approve merge overwrite"), from the DOM alone, so these tests run unchanged against
    // any implementation (and fail by assertion on one without the guard).
    const keyOf = (el: Element | null): string | null => {
      const button = el?.closest("button");
      if (!button) return null;
      const scope = button.closest("[data-canvas-card-actions]")
        ? "card"
        : button.closest("[data-canvas-focus-shell]")
          ? "rail"
          : button.closest('[role="listbox"]')
            ? "menu"
            : button.closest("[data-canvas-needs-you]")
              ? "strip"
              : null;
      if (!scope) return null;
      const label = button.querySelector(".type-body-strong")?.textContent ?? button.textContent;
      return `${scope}:${(label ?? "").trim()}`;
    };
    (window as unknown as { __guardKey: typeof keyOf }).__guardKey = keyOf;
    // Record when each action appears and when each press begins, in page time.
    const log = { appear: [], downs: [], highlight: [] } as NonNullable<Window["__guardLog"]>;
    window.__guardLog = log;
    const seen = new WeakMap<Element, string>();
    const ACTION_BUTTONS =
      "[data-canvas-card-actions] button, [data-canvas-focus-shell] button, " +
      '[role="listbox"] button, [data-canvas-needs-you] button';
    const scan = () => {
      for (const el of document.querySelectorAll(ACTION_BUTTONS)) {
        const action = keyOf(el);
        if (action && seen.get(el) !== action) {
          seen.set(el, action);
          log.appear.push({ action, t: performance.now() });
        }
      }
    };
    // Only added or removed nodes can make an action appear (every action button is keyed).
    new MutationObserver(scan).observe(document, { subtree: true, childList: true });
    const press = (kind: string) => (event: Event) => {
      log.downs.push({
        kind,
        t: performance.now(),
        action: keyOf(event.target instanceof Element ? event.target : null),
      });
    };
    window.addEventListener("pointerdown", press("pointer"), true);
    window.addEventListener("keydown", press("key"), true);
    window.addEventListener(
      "keydown",
      (event) => {
        const row = document.querySelector('[role="option"][aria-selected="true"]');
        log.highlight.push(`${event.key}:${row ? keyOf(row) : ""}`);
      },
      true,
    );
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
  await page.waitForTimeout(120);
}

const state = (page: Page) => page.evaluate(() => window.__MYCO_CANVAS__!.getState());

/** Waits (every frame) for an action (by its key) to be on screen and returns its centre. */
async function waitForAction(page: Page, action: string, timeout = 45_000) {
  const handle = await page.waitForFunction(
    (action) => {
      const keyOf = (window as unknown as { __guardKey: (el: Element) => string | null })
        .__guardKey;
      for (const el of document.querySelectorAll("button")) {
        if (keyOf(el) !== action) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return null;
    },
    action,
    { polling: "raf", timeout },
  );
  return (await handle.jsonValue())!;
}

/**
 * The time from the action's last appearance to the last press. The press must be on that
 * action (pointer) or anywhere (key), so the assertion proves the early input really hit it.
 */
async function pressDelay(page: Page, action: string, kind: "pointer" | "key") {
  return page.evaluate(
    ({ action, kind }) => {
      const log = window.__guardLog!;
      const appear = log.appear.filter((a) => a.action === action).at(-1);
      const down = log.downs.filter((d) => d.kind === kind).at(-1);
      return {
        delay: appear && down ? down.t - appear.t : Number.NaN,
        target: down?.action ?? null,
      };
    },
    { action, kind },
  );
}

async function waitForT(page: Page, t: number, timeout = 60_000) {
  await page.waitForFunction((t) => window.__MYCO_CANVAS__!.getState().timelineT >= t, t, {
    polling: 100,
    timeout,
  });
}

async function waitForStop(page: Page, t: number, timeout = 60_000) {
  await page.waitForFunction(
    (t) => {
      const s = window.__MYCO_CANVAS__!.getState();
      return s.timelineT === t && !s.playing;
    },
    t,
    { polling: 100, timeout },
  );
}

/** Opens the command menu and waits until its filter has focus, so typing reaches it. */
async function openMenu(page: Page) {
  await page.keyboard.press(`${mod}+k`);
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("textbox", { name: "Filter commands" })).toBeFocused();
  return menu;
}

const stripButton = (page: Page, name: string) =>
  page.locator("[data-canvas-needs-you]").getByRole("button", { name, exact: true });

/** The lead's sequence: Play from 0:00, then a deliberate strip Fork at the 0:30 failure. */
async function leadSequenceThroughFork(page: Page) {
  await openCanvas(page);
  expect((await state(page)).playing).toBe(true);
  await waitForStop(page, 30);
  await expect(stripButton(page, "Fork from checkpoint 1")).toBeVisible();
  await page.waitForTimeout(GUARD_MS + 50);
  await stripButton(page, "Fork from checkpoint 1").click();
  await expect.poll(async () => (await state(page)).playing).toBe(true);
}

async function expectMergeOnHold(page: Page, label: string) {
  const s = await state(page);
  expect(s.nodeStatuses.merge, label).toBe("hold");
  expect(s.nodeStatuses["extract-soylent"], label).toBe("asks");
  expect(s.mergeGateVerifiedAt, label).toBeUndefined();
}

async function expectMergeApproved(page: Page, label: string) {
  await expect
    .poll(async () => (await state(page)).nodeStatuses.merge, { message: label, timeout: 3_000 })
    .not.toBe("hold");
  // Approving never answers soylent.
  expect((await state(page)).nodeStatuses["extract-soylent"], label).toBe("asks");
}

const CARD_APPROVE = "card:Approve";
const RAIL_APPROVE = "rail:Approve";
const MENU_APPROVE = "menu:Approve merge overwrite";

test.describe("consent guard", () => {
  test.describe.configure({ timeout: 120_000 });

  test("1. card: a click where Approve appears at the 0:50 hold (1440) leaves merge on Hold; a deliberate click later approves", async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await leadSequenceThroughFork(page);
    const at = await waitForAction(page, CARD_APPROVE);
    await page.mouse.click(at.x, at.y);
    const press = await pressDelay(page, CARD_APPROVE, "pointer");
    expect(press.target).toBe(CARD_APPROVE);
    expect(press.delay).toBeLessThan(300);
    expect((await state(page)).timelineT).toBe(50);
    await expectMergeOnHold(page, "early card click");
    // A second click inside the restarted window is still blocked.
    await page.waitForTimeout(200);
    await page.mouse.click(at.x, at.y);
    await expectMergeOnHold(page, "second early card click");
    // Item 4: a deliberate click after the window acts.
    await page.waitForTimeout(GUARD_MS + 50);
    await page.mouse.click(at.x, at.y);
    await expectMergeApproved(page, "deliberate card click");
    offline();
    await context.close();
  });

  test("1. card: a double-click on the merge card that straddles the 0:50 hold does not approve (1440)", async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await openCanvas(page, "t=47&fork=1");
    await page.getByRole("button", { name: "Play demo" }).click();
    await waitForT(page, 49.75, 10_000);
    expect(
      await page
        .locator("[data-canvas-card-actions]")
        .getByRole("button", { name: "Approve" })
        .count(),
    ).toBe(0);
    // First click of the pair lands on the merge card body, just before the hold.
    const body = await page.evaluate(() => {
      const stage = document.querySelector("[data-canvas-stage]")!.getBoundingClientRect();
      const merge = window
        .__MYCO_CANVAS__!.getHitBoxes()
        .find((b) => b.kind === "node" && b.id === "merge")!;
      return { x: stage.x + merge.x + merge.w / 2, y: stage.y + merge.y + 24 };
    });
    await page.mouse.move(body.x, body.y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    const first = await page.evaluate(() => window.__guardLog!.downs.at(-1)!);
    expect(first.action).toBeNull();
    // Second click of the pair, on Approve as soon as it appears.
    const at = await waitForAction(page, CARD_APPROVE, 5_000);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    const second = await page.evaluate(() => window.__guardLog!.downs.at(-1)!);
    expect(second.action).toBe(CARD_APPROVE);
    expect(second.t - first.t).toBeLessThan(500);
    await expectMergeOnHold(page, "straddling double-click");
    offline();
    await context.close();
  });

  for (const width of [1440, 1024] as const) {
    test(`2. command menu: merge plus Enter as the hold lands leaves merge on Hold; the highlight stays on its item (${width})`, async ({
      browser,
    }) => {
      const { context, page, offline } = await newPage(browser, width);
      await leadSequenceThroughFork(page);
      await waitForT(page, 46);
      const menu = await openMenu(page);
      await page.keyboard.type("merge");
      await expect(menu.getByRole("option").first()).toContainText("Select merge");
      await expect(menu.locator('[aria-selected="true"]')).toContainText("Select merge");
      await waitForAction(page, MENU_APPROVE);
      await page.keyboard.press("Enter");
      const press = await pressDelay(page, MENU_APPROVE, "key");
      // The Approve row arrived above the highlighted row; the highlight did not move onto it.
      // (Checked after Enter so the check cannot delay the Enter; the menu has closed by then.)
      const highlighted = await page.evaluate(() =>
        window.__guardLog!.highlight.at(-1)?.replace(/^.*?:/, ""),
      );
      expect(highlighted).toBe("menu:Select merge");
      expect(press.delay).toBeLessThan(300);
      await expectMergeOnHold(page, `menu Enter ${width}`);
      // Enter went to the highlighted item (Select merge), not to the row now above it.
      expect((await state(page)).selectedNodeId).toBe("merge");

      // A query that matches only Approve: when it appears first and highlighted, Enter at once
      // is still blocked; Enter after the window approves (item 4).
      await openMenu(page);
      await page.keyboard.type("approve merge");
      await expect(menu.locator('[aria-selected="true"]')).toContainText("Approve merge overwrite");
      await page.keyboard.press("Enter");
      await expectMergeOnHold(page, `menu Enter on a fresh Approve row ${width}`);
      await expect(menu).toBeVisible();
      await page.waitForTimeout(GUARD_MS + 50);
      await page.keyboard.press("Enter");
      await expectMergeApproved(page, `deliberate menu Enter ${width}`);
      offline();
      await context.close();
    });

    test(`2. command menu: a mouse click on the first row as the hold lands leaves merge on Hold (${width})`, async ({
      browser,
    }) => {
      const { context, page, offline } = await newPage(browser, width);
      await leadSequenceThroughFork(page);
      await waitForT(page, 46);
      const menu = await openMenu(page);
      await page.keyboard.type("merge");
      const firstRow = menu.getByRole("option").first();
      await expect(firstRow).toContainText("Select merge");
      const box = (await firstRow.boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await waitForAction(page, MENU_APPROVE);
      await expect(firstRow).toContainText("Approve merge overwrite");
      // The row slid under a resting pointer: the highlight did not follow it.
      await expect(menu.locator('[aria-selected="true"]')).toContainText("Select merge");
      await page.mouse.click(x, y);
      const press = await pressDelay(page, MENU_APPROVE, "pointer");
      expect(press.target).toBe(MENU_APPROVE);
      expect(press.delay).toBeLessThan(300);
      await expectMergeOnHold(page, `menu click ${width}`);
      await expect(menu).toBeVisible();
      // Item 4: a deliberate click on the same row after the window approves.
      await page.waitForTimeout(GUARD_MS + 50);
      await page.mouse.click(x, y);
      await expectMergeApproved(page, `deliberate menu click ${width}`);
      offline();
      await context.close();
    });

    test(`3. Focus rail: a click where Approve appears at the hold leaves merge on Hold; a deliberate click later approves (${width})`, async ({
      browser,
    }) => {
      const { context, page, offline } = await newPage(browser, width);
      await leadSequenceThroughFork(page);
      await waitForT(page, 44);
      // Open Focus on merge with real input: the command menu's "Focus merge".
      await openMenu(page);
      await page.keyboard.type("Focus merge");
      await page.keyboard.press("Enter");
      const focus = page.getByRole("region", { name: "Focus view: merge" });
      await expect(focus).toBeVisible();
      expect((await state(page)).playing).toBe(true);
      // Rest the pointer on the rail, then click where Approve appears.
      const rail = (await focus.locator("[data-rail-section]").first().boundingBox())!;
      await page.mouse.move(rail.x + rail.width / 2, rail.y + 10);
      const at = await waitForAction(page, RAIL_APPROVE);
      await page.mouse.click(at.x, at.y);
      const press = await pressDelay(page, RAIL_APPROVE, "pointer");
      expect(press.target).toBe(RAIL_APPROVE);
      expect(press.delay).toBeLessThan(300);
      await expectMergeOnHold(page, `rail click ${width}`);
      await page.waitForTimeout(GUARD_MS + 50);
      await page.mouse.click(at.x, at.y);
      await expectMergeApproved(page, `deliberate rail click ${width}`);
      offline();
      await context.close();
    });
  }

  test("5. card Fork and Take over: clicks as they appear at the 0:30 stop neither fork nor take over; a deliberate Take over works", async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await openCanvas(page);
    const fork = await waitForAction(page, "card:Fork");
    const before = await state(page);
    await page.mouse.click(fork.x, fork.y);
    const forkPress = await pressDelay(page, "card:Fork", "pointer");
    expect(forkPress.target).toBe("card:Fork");
    expect(forkPress.delay).toBeLessThan(300);
    const takeOver = page
      .locator("[data-canvas-card-actions]")
      .getByRole("button", { name: "Take over" });
    const tb = (await takeOver.boundingBox())!;
    await page.mouse.click(tb.x + tb.width / 2, tb.y + tb.height / 2);
    const takePress = await pressDelay(page, "card:Take over", "pointer");
    expect(takePress.target).toBe("card:Take over");
    expect(takePress.delay).toBeLessThan(GUARD_MS);
    let s = await state(page);
    expect(s.nodeCount).toBe(before.nodeCount);
    expect(s.nodeStatuses["extract-umbrella"]).toBe("failed");
    expect(s.nodeStatuses["extract-umbrella-f1"]).toBeUndefined();
    // Item 4 for card recovery actions: deliberate Take over after the window.
    await page.waitForTimeout(GUARD_MS + 50);
    await takeOver.click();
    s = await state(page);
    expect(s.nodeStatuses["extract-umbrella"]).toBe("takeover");
    offline();
    await context.close();
  });

  test("4. card Fork: a deliberate click after the window forks", async ({ browser }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await openCanvas(page, "t=30");
    const fork = page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Fork" });
    await expect(fork).toBeVisible();
    const before = (await state(page)).nodeCount;
    await page.waitForTimeout(GUARD_MS + 50);
    await fork.click();
    await expect.poll(async () => (await state(page)).nodeCount).toBe(before + 1);
    offline();
    await context.close();
  });

  test("4. keyboard: T takes over after the window; T again at once does not hand back; after the window it does", async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await openCanvas(page, "t=30&sel=extract-umbrella&zoom=1");
    await page.locator("[data-canvas-stage]").focus();
    await page.keyboard.press("t");
    expect((await state(page)).nodeStatuses["extract-umbrella"]).toBe("failed");
    await page.waitForTimeout(GUARD_MS + 50);
    await page.keyboard.press("t");
    expect((await state(page)).nodeStatuses["extract-umbrella"]).toBe("takeover");
    await page.keyboard.press("t");
    expect((await state(page)).nodeStatuses["extract-umbrella"]).toBe("takeover");
    await page.waitForTimeout(GUARD_MS + 50);
    await page.keyboard.press("t");
    expect((await state(page)).nodeStatuses["extract-umbrella"]).not.toBe("takeover");
    offline();
    await context.close();
  });

  for (const swap of [
    { start: "t=21", at: 24, before: "Take over", after: "Hand back", status: "takeover" },
    { start: "t=37&fork=1", at: 40, before: "Hand back", after: "Take over", status: "running" },
  ]) {
    test(`Focus header: held Space cannot activate ${swap.after} after the 0:${swap.at} swap`, async ({
      browser,
    }) => {
      const { context, page, offline } = await newPage(browser, 1440);
      await openCanvas(page, `${swap.start}&focus=extract-initech`);
      const focus = page.getByRole("region", { name: "Focus view: extract initech" });
      const before = focus.getByRole("button", { name: new RegExp(`^${swap.before}`) });
      const after = focus.getByRole("button", { name: new RegExp(`^${swap.after}`) });
      await page.locator("[data-canvas-status]").getByRole("button", { name: "Play" }).click();
      await before.focus();
      await page.waitForFunction(
        (at) => window.__MYCO_CANVAS__!.getState().timelineT >= at - 0.7,
        swap.at,
        { timeout: 5_000 },
      );
      await expect(before).toBeFocused({ timeout: 500 });
      await page.keyboard.down("Space");
      await expect(after).toBeFocused({ timeout: 3_000 });
      await page.waitForTimeout(GUARD_MS + 150);
      await page.keyboard.up("Space");
      expect(
        (await state(page)).nodeStatuses["extract-initech"],
        "after releasing held Space",
      ).toBe(swap.status);

      await page.waitForTimeout(GUARD_MS + 50);
      await page.keyboard.press("Space");
      expect((await state(page)).nodeStatuses["extract-initech"], "after a fresh Space press").toBe(
        swap.status === "takeover" ? "running" : "takeover",
      );
      offline();
      await context.close();
    });
  }

  test("bare click: a click with no press of its own acts only after the window, never inside it", async ({
    browser,
  }) => {
    const { context, page, offline } = await newPage(browser, 1440);
    await openCanvas(page, "t=50&fork=1");
    const approve = page
      .locator("[data-canvas-card-actions]")
      .getByRole("button", { name: "Approve", exact: true });
    await expect(approve).toBeVisible();
    // An assistive tool's click: a click event with detail 0 and no pointer or key press.
    const bareClick = () =>
      approve.evaluate((el) =>
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })),
      );
    // A pointer-like click (detail 1) with no press of its own never acts, even after the window,
    // and like every attempt it restarts the window.
    await page.waitForTimeout(GUARD_MS + 50);
    await approve.evaluate((el) =>
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })),
    );
    await expectMergeOnHold(page, "pointer click with no press");
    // A bare click inside that restarted window is blocked.
    await bareClick();
    await expectMergeOnHold(page, "bare click inside the window");
    await page.waitForTimeout(GUARD_MS + 50);
    await bareClick();
    await expectMergeApproved(page, "bare click after the window");
    offline();
    await context.close();
  });
});
