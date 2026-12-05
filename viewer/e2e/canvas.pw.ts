import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import { generalSansDir, generalSansProof, routeGeneralSans } from "./general-sans-route.ts";
import { checkOffline, html, screenshotDir } from "./support.ts";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const canvasShotDir = join(screenshotDir, "canvas");

const BANNED_HTML_STRINGS = [
  "Gate verdicts cannot be overridden",
  "Hand back resolves as",
  "agent cursor hidden",
  "PASSIVE STREAM",
  "NEVER A GATE INPUT",
  "STEER FIELD",
  "Next: ",
  "nodes / 12 streams",
  "280×168",
  "structured cards",
  "class: ",
  "Hold: Approve",
];

/**
 * A deliberate click on a consent or recovery action: after the shared consent guard window
 * (500 ms from the moment it appeared) has passed. Earlier clicks are blocked by design.
 */
async function clickWhenArmed(button: Locator) {
  await expect(button).toBeVisible();
  await button.page().waitForTimeout(550);
  await button.click();
}

async function openCanvas(page: Page, query = "") {
  await page.addInitScript(() => {
    (globalThis as Record<string, unknown>).__MYCO_ASSERT_CANVAS_FONT__ = true;
  });
  const suffix = query ? `?${query}` : "";
  await page.goto(`${html.href}#/canvas${suffix}`);
  await expect(page.locator("[data-canvas-app]")).toBeVisible();
  await expect(page.locator("[data-canvas-status]")).toBeVisible();
  await page.evaluate(async () => {
    if ("fonts" in document) await document.fonts.ready;
  });
  await page.waitForTimeout(140);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

/** Answers soylent's open question through its Focus view, then closes Focus. */
async function answerSoylentInFocus(page: Page) {
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("extract-soylent"));
  const soylentFocus = page.getByRole("region", { name: "Focus view: extract soylent" });
  await clickWhenArmed(soylentFocus.getByRole("button", { name: "Answer" }));
  await page.keyboard.press("Escape");
  await expect(soylentFocus).toHaveCount(0);
}

async function shotCanvas(page: Page, name: string) {
  await mkdir(canvasShotDir, { recursive: true });
  if (generalSansDir) {
    // Screenshot runs with the local Fontshare folder must show real General Sans.
    const proof = await generalSansProof(page);
    process.stdout.write(`GENERAL_SANS_PROOF ${name} ${JSON.stringify(proof)}\n`);
    expect(proof.check && proof.linked, name).toBe(true);
    expect(proof.faces.filter((f) => f.endsWith("loaded")).length, name).toBeGreaterThanOrEqual(2);
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
  }
  await page.screenshot({ path: join(canvasShotDir, `${name}.png`) });
}

async function stitchStrip(
  page: Page,
  frames: Array<{ label: string; png: Buffer }>,
  outPath: string,
  tileW = 360,
  tileH = 260,
) {
  const dataUrls = frames.map((f) => ({
    label: f.label,
    url: `data:image/png;base64,${f.png.toString("base64")}`,
  }));
  const stitchedBase64 = await page.evaluate(
    async ({ items, w, h }) => {
      const imgs = await Promise.all(
        items.map(
          (item) =>
            new Promise<{ label: string; img: HTMLImageElement }>((resolve, reject) => {
              const img = new Image();
              img.onload = () => resolve({ label: item.label, img });
              img.onerror = reject;
              img.src = item.url;
            }),
        ),
      );
      const labelH = 26;
      const gap = 10;
      const pad = 12;
      const canvas = document.createElement("canvas");
      canvas.width = pad * 2 + imgs.length * w + (imgs.length - 1) * gap;
      canvas.height = pad * 2 + h + labelH;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#0B0C0E";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = "500 14px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      for (let i = 0; i < imgs.length; i++) {
        const { label, img } = imgs[i]!;
        const x = pad + i * (w + gap);
        ctx.drawImage(img, x, pad, w, h);
        ctx.fillStyle = "#A3AAB4";
        ctx.fillText(label, x + 4, pad + h + labelH / 2);
      }
      return canvas.toDataURL("image/png").split(",")[1]!;
    },
    { items: dataUrls, w: tileW, h: tileH },
  );
  await mkdir(canvasShotDir, { recursive: true });
  await writeFile(outPath, Buffer.from(stitchedBase64, "base64"));
}

async function stitchBeforeAfter(
  page: Page,
  beforePng: Buffer,
  afterPng: Buffer,
  beforeCrop: { x: number; y: number; w: number; h: number },
  afterCrop: { x: number; y: number; w: number; h: number },
  layout: "side-by-side" | "stacked",
  outPath: string,
) {
  const beforeUrl = `data:image/png;base64,${beforePng.toString("base64")}`;
  const afterUrl = `data:image/png;base64,${afterPng.toString("base64")}`;
  const stitchedBase64 = await page.evaluate(
    async ({ bUrl, aUrl, bCrop, aCrop, mode }) => {
      const load = (src: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = src;
        });
      const [bImg, aImg] = await Promise.all([load(bUrl), load(aUrl)]);
      const pad = 16;
      const gap = 16;
      const labelH = 26;
      const canvas = document.createElement("canvas");
      if (mode === "side-by-side") {
        const maxH = Math.max(bCrop.h, aCrop.h);
        canvas.width = pad * 2 + bCrop.w + gap + aCrop.w;
        canvas.height = pad * 2 + labelH + maxH;
      } else {
        const maxW = Math.max(bCrop.w, aCrop.w);
        canvas.width = pad * 2 + maxW;
        canvas.height = pad * 2 + labelH + bCrop.h + gap + labelH + aCrop.h;
      }
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#0B0C0E";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = "600 16px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#A3AAB4";

      if (mode === "side-by-side") {
        ctx.fillText("Before (398aebfc)", pad, pad + labelH / 2);
        ctx.drawImage(
          bImg,
          bCrop.x,
          bCrop.y,
          bCrop.w,
          bCrop.h,
          pad,
          pad + labelH,
          bCrop.w,
          bCrop.h,
        );
        const ax = pad + bCrop.w + gap;
        ctx.fillText("After (round 2)", ax, pad + labelH / 2);
        ctx.drawImage(aImg, aCrop.x, aCrop.y, aCrop.w, aCrop.h, ax, pad + labelH, aCrop.w, aCrop.h);
      } else {
        ctx.fillText("Before (398aebfc)", pad, pad + labelH / 2);
        ctx.drawImage(
          bImg,
          bCrop.x,
          bCrop.y,
          bCrop.w,
          bCrop.h,
          pad,
          pad + labelH,
          bCrop.w,
          bCrop.h,
        );
        const ay = pad + labelH + bCrop.h + gap;
        ctx.fillText("After (round 2)", pad, ay + labelH / 2);
        ctx.drawImage(aImg, aCrop.x, aCrop.y, aCrop.w, aCrop.h, pad, ay + labelH, aCrop.w, aCrop.h);
      }
      return canvas.toDataURL("image/png").split(",")[1]!;
    },
    { bUrl: beforeUrl, aUrl: afterUrl, bCrop: beforeCrop, aCrop: afterCrop, mode: layout },
  );
  await mkdir(canvasShotDir, { recursive: true });
  await writeFile(outPath, Buffer.from(stitchedBase64, "base64"));
}

test("loads 20 times and asserts synchronous canvas sizing (canvas.width === round(css * dpr)) with zero blank canvases", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  let passed = 0;
  const total = 20;
  for (let i = 0; i < total; i++) {
    const loadPage = await context.newPage();
    const loadOffline = checkOffline(loadPage);
    await loadPage.goto(`${html.href}#/canvas?t=20&run=${i}`);
    await expect(loadPage.locator("[data-canvas-world]")).toBeVisible();
    const check = await loadPage.evaluate(() => {
      const canvas = document.querySelector("[data-canvas-world]") as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const expectedW = Math.round(rect.width * dpr);
      const expectedH = Math.round(rect.height * dpr);
      const hitBoxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
      const dataUrl = canvas.toDataURL("image/png");
      return {
        width: canvas.width,
        height: canvas.height,
        expectedW,
        expectedH,
        nodeCount: hitBoxes.filter((b) => b.kind === "node").length,
        dataUrlLen: dataUrl.length,
      };
    });
    expect(check.width).toBe(check.expectedW);
    expect(check.height).toBe(check.expectedH);
    expect(check.width).toBeGreaterThan(0);
    expect(check.nodeCount).toBeGreaterThanOrEqual(15);
    expect(check.dataUrlLen).toBeGreaterThan(2000);
    loadOffline();
    await loadPage.close();
    passed++;
  }
  process.stdout.write(`CANVAS_20LOAD=${JSON.stringify({ passed, total })}\n`);
  expect(passed).toBe(total);

  await context.close();
});

test("automated assertions: bounds, font >= 12px serif, zero borders, Reject/Undo, wheel-zoom target, 1-col < 1440", async ({
  browser,
}) => {
  // Check built HTML for §7 banned strings
  const builtHtml = await readFile(html, "utf8");
  for (const banned of BANNED_HTML_STRINGS) {
    expect(builtHtml, `Banned string in built HTML: ${banned}`).not.toContain(banned);
  }

  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const offline = checkOffline(page);

  // 1. Load (#/canvas): autoplays from 0:00, nothing selected, all nodes inside canvas rect
  await openCanvas(page);
  const loadCheck = await page.evaluate(() => {
    const state = window.__MYCO_CANVAS__?.getState();
    const stage = document.querySelector("[data-canvas-stage]")!.getBoundingClientRect();
    const boxes = (window.__MYCO_CANVAS__?.getHitBoxes() ?? []).filter((b) => b.kind === "node");
    const outside = boxes.filter(
      (b) => b.x < -1 || b.y < -1 || b.x + b.w > stage.width + 1 || b.y + b.h > stage.height + 1,
    );
    return { state, nodeCount: boxes.length, outside };
  });
  expect(loadCheck.state?.selectedNodeId).toBeUndefined();
  expect(loadCheck.state?.zoomLevel).toBe("card");
  expect(loadCheck.state?.minCanvasFontPx).toBeGreaterThanOrEqual(12);
  expect(loadCheck.nodeCount).toBeGreaterThanOrEqual(15);
  expect(loadCheck.outside).toEqual([]);

  // Check t=0: every Queued node has no fields and no actions
  await openCanvas(page, "t=0");
  const t0State = await page.evaluate(() => {
    const state = window.__MYCO_CANVAS__?.getState();
    return {
      state,
      hasMiddotInStatus: document
        .querySelector("[data-canvas-status]")
        ?.textContent?.includes(" · "),
    };
  });
  expect(t0State.state?.timelineT).toBe(0);
  expect(t0State.state?.playing).toBe(false);
  expect(t0State.hasMiddotInStatus).toBe(false);

  // Check t=41&fork=1: all nodes inside canvas rect, zero 1px borders on data-canvas-btn,
  // DOM typography >= 12px and within tokens (excluding verbatim .proto-picker chrome)
  await openCanvas(page, "t=41&fork=1");
  const t41Check = await page.evaluate((canvasFamily) => {
    const stage = document.querySelector("[data-canvas-stage]")!.getBoundingClientRect();
    const boxes = (window.__MYCO_CANVAS__?.getHitBoxes() ?? []).filter((b) => b.kind === "node");
    const outside = boxes.filter(
      (b) => b.x < -1 || b.y < -1 || b.x + b.w > stage.width + 1 || b.y + b.h > stage.height + 1,
    );
    const badBtnBorders = [...document.querySelectorAll("[data-canvas-btn]")].flatMap((el) => {
      const cs = getComputedStyle(el);
      const widths = [
        cs.borderTopWidth,
        cs.borderRightWidth,
        cs.borderBottomWidth,
        cs.borderLeftWidth,
      ];
      return widths.some((w) => w !== "0px") ? [{ text: el.textContent, widths }] : [];
    });
    const pickerCount = document.querySelectorAll(".proto-picker").length;
    const domFontIssues = [...document.querySelectorAll("[data-canvas-app] *")].flatMap((el) => {
      if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())) return [];
      const cs = getComputedStyle(el);
      const px = Number.parseFloat(cs.fontSize);
      const text = el.textContent?.trim();
      const allCaps = /^[^a-z]*[A-Z]{2}[^a-z]*$/.test(text ?? "");
      return px < 12 ||
        cs.fontFamily !== canvasFamily ||
        cs.textTransform === "uppercase" ||
        allCaps
        ? [
            {
              text,
              fontSize: cs.fontSize,
              fontFamily: cs.fontFamily,
              textTransform: cs.textTransform,
            },
          ]
        : [];
    });
    return {
      outside,
      badBtnBorders,
      pickerCount,
      domFontIssues,
      minCanvasFontPx: window.__MYCO_CANVAS__?.getState().minCanvasFontPx ?? 0,
    };
  }, tokens.font.family.canvas);
  expect(t41Check.outside).toEqual([]);
  expect(t41Check.badBtnBorders).toEqual([]);
  expect(t41Check.pickerCount).toBe(0);
  expect(t41Check.domFontIssues).toEqual([]);
  expect(t41Check.minCanvasFontPx).toBeGreaterThanOrEqual(12);

  // Reject decision shows "Undo" and "Approve instead", and Undo restores pending Hold
  await openCanvas(page, "t=50&fork=1&sel=merge");
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Reject" }),
  );
  await expect(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Undo" }),
  ).toBeVisible();
  await expect(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve instead" }),
  ).toBeVisible();
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Undo" }),
  );
  await expect(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  ).toBeVisible();

  // Wheel-zoom-to-Focus targets the exact node under the pointer
  await openCanvas(page, "t=28");
  const stForWheel = await page.locator("[data-canvas-stage]").boundingBox();
  const initechForWheel = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-initech"),
  );
  expect(initechForWheel).toBeDefined();
  await page.mouse.move(
    stForWheel!.x + initechForWheel!.x + initechForWheel!.w / 2,
    stForWheel!.y + initechForWheel!.y + initechForWheel!.h / 2,
  );
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(20);
  }
  await expect(page.getByRole("region", { name: "Focus view: extract initech" })).toBeVisible();

  // Hover quick-action toolbar never intersects selected node or any other node
  await openCanvas(page, "t=41&fork=1");
  const stageBox = await page.locator("[data-canvas-stage]").boundingBox();
  const initechBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-initech"),
  );
  expect(initechBox).toBeDefined();
  await page.mouse.move(stageBox!.x + initechBox!.x + 40, stageBox!.y + initechBox!.y + 20);
  const toolbar = page.locator("[data-canvas-quick-toolbar]");
  await expect(toolbar).toBeVisible();
  const toolbarOverlap = await page.evaluate(() => {
    const tb = document.querySelector("[data-canvas-quick-toolbar]")!.getBoundingClientRect();
    const stage = document.querySelector("[data-canvas-stage]")!.getBoundingClientRect();
    const nodes = (window.__MYCO_CANVAS__?.getHitBoxes() ?? []).filter((b) => b.kind === "node");
    return nodes.filter((b) => {
      const sx = stage.left + b.x;
      const sy = stage.top + b.y;
      return tb.left < sx + b.w && tb.right > sx && tb.top < sy + b.h && tb.bottom > sy;
    });
  });
  expect(toolbarOverlap).toEqual([]);

  // Fork creates exactly one new node, and only after user acts
  await openCanvas(page, "t=30");
  const beforeForkCount = await page.evaluate(() => window.__MYCO_CANVAS__?.getState().nodeCount);
  await page.waitForTimeout(550);
  await page
    .locator("[data-canvas-needs-you]")
    .getByRole("button", { name: "Fork from checkpoint 1" })
    .click();
  await page.waitForTimeout(100);
  const afterForkCount = await page.evaluate(() => window.__MYCO_CANVAS__?.getState().nodeCount);
  expect(afterForkCount).toBe((beforeForkCount ?? 0) + 1);

  // Status bar is a single line at 1024 wide AND < 1440 stays in 1-column Card zoom (not Group)
  await page.setViewportSize({ width: 1024, height: 700 });
  await openCanvas(page, "t=50&fork=1&sel=merge");
  const statusMetrics = await page.evaluate(() => {
    const el = document.querySelector("[data-canvas-status]")!;
    const rect = el.getBoundingClientRect();
    const st = window.__MYCO_CANVAS__?.getState();
    const groupBox = window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "group" && b.id === "group-extract");
    return {
      height: Math.round(rect.height),
      scrollHeight: el.scrollHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      zoomLevel: st?.zoomLevel,
      zoom: st?.zoom,
      stageWidth: groupBox?.worldW ?? 0,
    };
  });
  // Issue 1111: the bottom bar is the canvas-only 44px token and stays one line; the default
  // camera fits the whole graph, which at 1024x700 is the Group level (screen-space labels).
  expect(statusMetrics.height).toBe(tokens.layout.canvasStatusBar);
  expect(statusMetrics.scrollHeight).toBeLessThanOrEqual(tokens.layout.canvasStatusBar + 2);
  expect(statusMetrics.scrollWidth).toBeLessThanOrEqual(statusMetrics.clientWidth);
  expect(statusMetrics.zoomLevel).toBe("group");
  expect(statusMetrics.zoom).toBeLessThanOrEqual(0.5);
  // Below 1440 the stage still lays out in one column: read its width at Card zoom.
  await page.evaluate(() => window.__MYCO_CANVAS__?.setCamera(0, 0, 1));
  await page.waitForTimeout(80);
  const cardStageWidth = await page.evaluate(
    () =>
      window.__MYCO_CANVAS__
        ?.getHitBoxes()
        .find((b) => b.kind === "group" && b.id === "group-extract")?.worldW ?? 0,
  );
  expect(cardStageWidth).toBeGreaterThan(0);
  expect(cardStageWidth).toBeLessThanOrEqual(320);

  // Verify token font-size/line-height pairs on DOM (excluding verbatim .proto-picker)
  const allowedPairs = new Set(
    Object.values(tokens.font.size).map((s) => `${s.size}px/${s.lineHeight}px`),
  );
  const offPairs = await page.evaluate(() =>
    [...document.querySelectorAll("[data-canvas-app] *")].flatMap((el) => {
      if (el.closest(".proto-picker")) return [];
      if (![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim())) {
        return [];
      }
      const style = getComputedStyle(el);
      return [`${style.fontSize}/${style.lineHeight}`];
    }),
  );
  expect([...new Set(offPairs)].filter((pair) => !allowedPairs.has(pair))).toEqual([]);

  offline();
  await context.close();
});

test("gate integrity: paused Answer, Reject/Undo scrub, and late-time Fork never manufacture Verified", async ({
  browser,
}) => {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const offline = checkOffline(page);

  // 1. Paused Answer on extract-soylent at frozen t=50&fork=1 must transition to Running, NEVER Verified
  await openCanvas(page, "t=50&fork=1&focus=extract-soylent");
  const focusRegion = page.getByRole("region", { name: "Focus view: extract soylent" });
  await expect(focusRegion).toBeVisible();
  await expect(focusRegion.locator("[data-focus-state]")).toHaveText("Asks");
  const beforeAnswerState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(beforeAnswerState?.timelineT).toBe(50);
  expect(beforeAnswerState?.playing).toBe(false);

  await clickWhenArmed(focusRegion.getByRole("button", { name: "Answer" }));
  await expect(focusRegion.locator("[data-focus-state]")).toHaveText("Running");
  const afterAnswerState = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(afterAnswerState?.timelineT).toBe(50);
  expect(afterAnswerState?.playing).toBe(false);

  await page.keyboard.press("Escape");
  await expect(focusRegion).toHaveCount(0);
  await page.waitForTimeout(80);
  const soylentBoxAt50 = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-soylent"),
  );
  expect(soylentBoxAt50?.worldH).toBe(tokens.layout.canvasCardHeight);

  // Scrubbing forward without playback must still keep extract-soylent Running (not 40px Verified chip)
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(58, false));
  await page.waitForTimeout(80);
  const soylentBoxAt58 = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-soylent"),
  );
  expect(soylentBoxAt58?.worldH).toBe(tokens.layout.canvasCardHeight);
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("extract-soylent"));
  await expect(focusRegion.locator("[data-focus-state]")).toHaveText("Running");
  await page.keyboard.press("Escape");

  // 2. Reject / Undo on merge never sets Verified across subsequent scrub forward,
  //    and invalidating a previously playback-verified merge clears its Verified state on scrub forward.
  await openCanvas(page, "t=50&fork=1&sel=merge");
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Reject" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(55, false));
  await page.waitForTimeout(80);
  const mergeBoxAfterReject = await page.evaluate(() =>
    window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "merge"),
  );
  expect(mergeBoxAfterReject?.worldH).toBe(156);
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("merge"));
  const mergeFocus = page.getByRole("region", { name: "Focus view: merge" });
  await expect(mergeFocus.locator("[data-focus-state]")).toHaveText("Hold");
  await expect(mergeFocus).toContainText("Rejected by you");

  await clickWhenArmed(mergeFocus.getByRole("button", { name: "Undo" }));
  await expect(mergeFocus.locator("[data-focus-state]")).toHaveText("Hold");
  await expect(mergeFocus.getByRole("button", { name: "Approve" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(58, false));
  await page.waitForTimeout(80);
  const mergeBoxAfterUndo = await page.evaluate(() =>
    window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "merge"),
  );
  expect(mergeBoxAfterUndo?.worldH).toBe(156);

  // Verify merge via real playback past 54s, scrub back to 50s, take over, then scrub forward to 55s.
  // Merge waits on every extract (issue 1111), so soylent's question is answered first.
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(50, false));
  await page.waitForTimeout(80);
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(53.8, true));
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "merge")
              ?.worldH,
        ),
      { timeout: 3000 },
    )
    .toBe(tokens.layout.canvasChipHeight);
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(50, false));
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("merge"));
  await clickWhenArmed(mergeFocus.getByRole("button", { name: /Take over/ }));
  await expect(mergeFocus.locator("[data-focus-state]")).toHaveText("You");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(55, false));
  await page.waitForTimeout(80);
  await expect(mergeFocus.locator("[data-focus-state]")).toHaveText("You");
  await page.keyboard.press("Escape");
  const mergeBoxAfterTakeoverScrub = await page.evaluate(() =>
    window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "merge"),
  );
  expect(mergeBoxAfterTakeoverScrub?.worldH).toBe(156);

  // 3. Late-time Fork from checkpoint 1 on extract-umbrella at frozen t=50 (fork=false) spawns Running,
  //    never pre-verified, and keeps extract-umbrella unretired across scrub forward.
  await openCanvas(page, "t=50");
  await page.waitForTimeout(550);
  await page
    .locator("[data-canvas-needs-you]")
    .getByRole("button", { name: "Fork from checkpoint 1" })
    .click();
  await page.waitForTimeout(100);
  const forkCheck = await page.evaluate(() => {
    const state = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      timelineT: state?.timelineT,
      playing: state?.playing,
      parentH: boxes.find((b) => b.kind === "node" && b.id === "extract-umbrella")?.worldH,
      childH: boxes.find((b) => b.kind === "node" && b.id === "extract-umbrella-f1")?.worldH,
    };
  });
  expect(forkCheck.timelineT).toBe(50);
  expect(forkCheck.playing).toBe(false);
  expect(forkCheck.parentH).toBe(156);
  expect(forkCheck.childH).toBe(tokens.layout.canvasCardHeight);

  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("extract-umbrella-f1"));
  const forkFocus = page.getByRole("region", { name: "Focus view: umbrella·f1" });
  await expect(forkFocus.locator("[data-focus-state]")).toHaveText("Running");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(60, false));
  await page.waitForTimeout(80);
  await expect(forkFocus.locator("[data-focus-state]")).toHaveText("Running");
  await page.keyboard.press("Escape");
  const forkAfterScrub = await page.evaluate(() => {
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      parentH: boxes.find((b) => b.kind === "node" && b.id === "extract-umbrella")?.worldH,
      childH: boxes.find((b) => b.kind === "node" && b.id === "extract-umbrella-f1")?.worldH,
    };
  });
  expect(forkAfterScrub.parentH).toBe(156);
  expect(forkAfterScrub.childH).toBe(tokens.layout.canvasCardHeight);

  // 4. Late merge approval at paused t=59: first playback tick at 59.1 verifies merge ONLY,
  //    leaving final-check Running until its own later gate tick at 59.2.
  await openCanvas(page, "t=50&fork=1&sel=merge");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(59, false));
  await page.waitForTimeout(80);
  // Merge waits on every extract (issue 1111): answer soylent and let one tick record the fork
  // and soylent gates before the 59.1 tick that records merge's gate.
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.05));
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.1));
  await page.waitForTimeout(80);
  const at591 = await page.evaluate(() => {
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      mergeH: boxes.find((b) => b.kind === "node" && b.id === "merge")?.worldH,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(at591.mergeH).toBe(tokens.layout.canvasChipHeight);
  expect(at591.finalH).toBe(tokens.layout.canvasCardHeight);

  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  const finalFocus = page.getByRole("region", { name: "Focus view: final check" });
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // Scrubbing forward and calling backward advancePlaybackTo(59.2) from 60 must keep final-check Running.
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(60, false));
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.2));
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // Positive control: genuine forward playback (59.1 -> 59.2) verifies final-check.
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setTimelineT(59.1, false);
    window.__MYCO_CANVAS__?.advancePlaybackTo(59.2);
  });
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Verified");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(60);
  const finalHAfterGate = await page.evaluate(
    () =>
      window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "final-check")
        ?.worldH,
  );
  expect(finalHAfterGate).toBe(tokens.layout.canvasChipHeight);

  // 5. Hovering a still-running extract-umbrella-f1 at paused t=50 paints its fan-in connector
  //    neutral text.primary (#E6E8EB), while hovering a verified extract-umbrella-f1 paints
  //    Verified green (#3FB950).
  const strokePage = await context.newPage();
  const strokeOffline = checkOffline(strokePage);
  await strokePage.addInitScript(() => {
    const strokes: Array<{ strokeStyle: string; lineWidth: number }> = [];
    (globalThis as Record<string, unknown>).__MYCO_FAN_IN_STROKES__ = strokes;
    let isBezier = false;
    const proto = CanvasRenderingContext2D.prototype;
    const origBeginPath = proto.beginPath;
    const origBezier = proto.bezierCurveTo;
    const origStroke = proto.stroke;
    proto.beginPath = function (...args) {
      isBezier = false;
      return origBeginPath.apply(this, args);
    };
    proto.bezierCurveTo = function (...args) {
      isBezier = true;
      return origBezier.apply(this, args);
    };
    proto.stroke = function (this: CanvasRenderingContext2D, path?: Path2D) {
      if (isBezier && Math.abs(this.lineWidth - 1.75) < 0.05) {
        strokes.push({ strokeStyle: String(this.strokeStyle), lineWidth: this.lineWidth });
      }
      Reflect.apply(origStroke, this, path !== undefined ? [path] : []);
    };
  });

  await openCanvas(strokePage, "t=50");
  await strokePage.waitForTimeout(550);
  await strokePage
    .locator("[data-canvas-needs-you]")
    .getByRole("button", { name: "Fork from checkpoint 1" })
    .click();
  await strokePage.waitForTimeout(100);
  const runStageBox = await strokePage.locator("[data-canvas-stage]").boundingBox();
  const runForkBox = await strokePage.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-umbrella-f1"),
  );
  expect(runForkBox).toBeDefined();
  await strokePage.mouse.move(
    runStageBox!.x + runForkBox!.x + runForkBox!.w / 2,
    runStageBox!.y + runForkBox!.y + runForkBox!.h / 2,
  );
  const runningHoverStrokes = await strokePage.evaluate(async () => {
    const list = (globalThis as Record<string, unknown>).__MYCO_FAN_IN_STROKES__ as Array<{
      strokeStyle: string;
      lineWidth: number;
    }>;
    list.length = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return list.map((s) => s.strokeStyle.toLowerCase());
  });
  expect(runningHoverStrokes.length).toBeGreaterThan(0);
  for (const stroke of runningHoverStrokes) {
    expect(stroke).toBe(tokens.color.canvas.text.primary.toLowerCase());
    expect(stroke).not.toBe(tokens.color.canvas.verdict.verified.toLowerCase());
  }

  // Positive control: verified extract-umbrella-f1 hover connector paints Verified green.
  await openCanvas(strokePage, "t=50&fork=1");
  const verStageBox = await strokePage.locator("[data-canvas-stage]").boundingBox();
  const verForkBox = await strokePage.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-umbrella-f1"),
  );
  expect(verForkBox).toBeDefined();
  await strokePage.mouse.move(
    verStageBox!.x + verForkBox!.x + verForkBox!.w / 2,
    verStageBox!.y + verForkBox!.y + verForkBox!.h / 2,
  );
  const verifiedHoverStrokes = await strokePage.evaluate(async () => {
    const list = (globalThis as Record<string, unknown>).__MYCO_FAN_IN_STROKES__ as Array<{
      strokeStyle: string;
      lineWidth: number;
    }>;
    list.length = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return list.map((s) => s.strokeStyle.toLowerCase());
  });
  expect(verifiedHoverStrokes.length).toBeGreaterThan(0);
  for (const stroke of verifiedHoverStrokes) {
    expect(stroke).toBe(tokens.color.canvas.verdict.verified.toLowerCase());
  }
  strokeOffline();
  await strokePage.close();

  // 6. Ceiling playback at 59.95s -> 60.05s: Merge verifies on tick 1 (clamped 60s) while
  //    final-check stays Running across zero-delta ticks and scrubs, and actual rAF Play
  //    delivers the distinct later ceiling gate event so final-check verifies and stops cleanly.
  await openCanvas(page, "t=50&fork=1&sel=merge&case=ceiling1");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(59.95, false));
  await page.waitForTimeout(80);
  // Merge waits on every extract (issue 1111): soylent answered, upstream gates on 59.98.
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.98));
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(60.05));
  await page.waitForTimeout(80);

  const ceilingTick1 = await page.evaluate(() => {
    const state = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      timelineT: state?.timelineT,
      mergeH: boxes.find((b) => b.kind === "node" && b.id === "merge")?.worldH,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(ceilingTick1.timelineT).toBe(60);
  expect(ceilingTick1.mergeH).toBe(tokens.layout.canvasChipHeight);
  expect(ceilingTick1.finalH).toBe(tokens.layout.canvasCardHeight);

  // Zero-delta ceiling tick and scrub must keep final-check Running.
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.advancePlaybackTo(60);
    window.__MYCO_CANVAS__?.setTimelineT(59.95, false);
    window.__MYCO_CANVAS__?.setTimelineT(60, false);
  });
  await page.waitForTimeout(60);
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");
  await page.keyboard.press("Escape");

  // Click real Play button: actual rAF autoplay delivers the later ceiling event and stops cleanly.
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const st = window.__MYCO_CANVAS__?.getState();
          const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
          return {
            timelineT: st?.timelineT,
            playing: st?.playing,
            finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
          };
        }),
      { timeout: 3000 },
    )
    .toEqual({ timelineT: 60, playing: false, finalH: tokens.layout.canvasChipHeight });

  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Verified");
  await page.keyboard.press("Escape");

  // Pure real rAF playback from 59.995s (guaranteed to cross 60s on frame 1) with no direct
  // advancePlaybackTo calls completes both Merge and final-check on separate frames and stops.
  await openCanvas(page, "t=50&fork=1&sel=merge&case=ceiling2");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(59.995, false));
  await page.waitForTimeout(80);
  // Soylent answered first (issue 1111): real frames then record soylent and fork, merge, and
  // final-check gates on three separate ceiling frames before playback stops.
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const st = window.__MYCO_CANVAS__?.getState();
          const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
          return {
            timelineT: st?.timelineT,
            playing: st?.playing,
            mergeH: boxes.find((b) => b.kind === "node" && b.id === "merge")?.worldH,
            finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
          };
        }),
      { timeout: 3000 },
    )
    .toEqual({
      timelineT: 60,
      playing: false,
      mergeH: tokens.layout.canvasChipHeight,
      finalH: tokens.layout.canvasChipHeight,
    });

  // 7. Dedicated entry-path regression (R3 FINAL FAIL): Merge verifies at 59.125s, then verify
  //    final-check stays Running across scrub, seek, pause/resume, zero-elapsed (60->60),
  //    negative-elapsed (60->59.5), and clamped ceiling, and verifies ONLY on genuine forward playback.
  await openCanvas(page, "t=50&fork=1&sel=merge&case=r3-entry-paths");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(58.875, false));
  await page.waitForTimeout(80);
  // Merge waits on every extract (issue 1111): answer soylent, and let one tick record the fork and
  // soylent gates before the tick that records merge's gate.
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59));
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.125));
  await page.waitForTimeout(80);

  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (a) Scrub to 60s while paused -> stays Running
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(60, false));
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (b) Zero-elapsed ceiling tick (60 -> 60) -> stays Running (exact R3 FINAL FAIL)
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(60));
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (c) Negative-elapsed playback call (60 -> 59.5) and sub-ceiling zero-elapsed (59.5 -> 59.5) -> stays Running
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.advancePlaybackTo(59.5);
    window.__MYCO_CANVAS__?.advancePlaybackTo(59.5);
  });
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (d) Seek via focus timeline bar click to end (60s) -> stays Running
  const scrubberTrack = finalFocus.locator("[data-canvas-timeline-track]");
  const trackBox = await scrubberTrack.boundingBox();
  expect(trackBox).not.toBeNull();
  await page.mouse.click(trackBox!.x + trackBox!.width - 1, trackBox!.y + trackBox!.height / 2);
  await page.waitForTimeout(60);
  const soughtT = await page.evaluate(() => window.__MYCO_CANVAS__?.getState().timelineT);
  expect(soughtT).toBeGreaterThanOrEqual(59.5);
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(60, false));
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(60));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (e) Pause/resume toggle with zero elapsed -> stays Running
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.setTimelineT(60, true);
    window.__MYCO_CANVAS__?.setTimelineT(60, false);
    window.__MYCO_CANVAS__?.advancePlaybackTo(60);
  });
  await page.waitForTimeout(60);
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");

  // (f) Positive control: genuine forward playback (via real Play at ceiling) verifies final-check and stops
  await page.keyboard.press("Escape");
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const st = window.__MYCO_CANVAS__?.getState();
          const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
          return {
            timelineT: st?.timelineT,
            playing: st?.playing,
            finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
          };
        }),
      { timeout: 3000 },
    )
    .toEqual({ timelineT: 60, playing: false, finalH: tokens.layout.canvasChipHeight });

  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Verified");
  await page.keyboard.press("Escape");

  offline();
  await context.close();
});

test("gate integrity: queued rAF after Pause or Pause/Play never records Final check gate while resumed Play completes", async ({
  browser,
}) => {
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const offline = checkOffline(page);

  await page.addInitScript(() => {
    type CapturedRaf = {
      id: number;
      cb: FrameRequestCallback;
      scheduledAt: number;
      nativeTs: number | null;
      cancelled: boolean;
      dispatched: boolean;
    };
    const origRAF = window.requestAnimationFrame.bind(window);
    const origCAF = window.cancelAnimationFrame.bind(window);
    const knownIdleCallbacks = new Set<FrameRequestCallback>();
    const captured: CapturedRaf[] = [];
    let recordingIdle = false;
    let capturingPlayback = false;
    let nextFakeId = 1_000_000;

    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      if (recordingIdle) {
        knownIdleCallbacks.add(cb);
        return origRAF(cb);
      }
      if (capturingPlayback && !knownIdleCallbacks.has(cb)) {
        const entry: CapturedRaf = {
          id: ++nextFakeId,
          cb,
          scheduledAt: performance.now(),
          nativeTs: null,
          cancelled: false,
          dispatched: false,
        };
        captured.push(entry);
        const recordNativeTs = (ts: number) => {
          if (ts <= entry.scheduledAt) {
            origRAF(recordNativeTs);
            return;
          }
          entry.nativeTs = ts;
        };
        origRAF(recordNativeTs);
        return entry.id;
      }
      return origRAF(cb);
    };

    window.cancelAnimationFrame = (id: number): void => {
      const entry = captured.find((item) => item.id === id);
      if (entry) {
        entry.cancelled = true;
        return;
      }
      origCAF(id);
    };

    (globalThis as Record<string, unknown>).__MYCO_RAF_PROBE__ = {
      recordIdleCallbacks: () =>
        new Promise<number>((resolve) => {
          recordingIdle = true;
          origRAF(() =>
            origRAF(() =>
              origRAF(() => {
                recordingIdle = false;
                resolve(knownIdleCallbacks.size);
              }),
            ),
          );
        }),
      startCapture: () => {
        captured.length = 0;
        capturingPlayback = true;
      },
      stopCapture: () => {
        capturingPlayback = false;
      },
      getSummary: () =>
        captured.map((e) => ({
          id: e.id,
          hasNativeTs: e.nativeTs !== null,
          cancelled: e.cancelled,
          dispatched: e.dispatched,
        })),
      dispatchCaptured: (index: number) => {
        const entry = captured[index];
        if (!entry || entry.nativeTs === null) {
          throw new Error(`No ready captured rAF at index ${index}`);
        }
        entry.dispatched = true;
        entry.cb(entry.nativeTs);
        return { capturedCount: captured.length };
      },
      clickPausePlaySyncAndDispatch: (index: number) => {
        const entry = captured[index];
        if (!entry || entry.nativeTs === null) {
          throw new Error(`No ready captured rAF at index ${index}`);
        }
        const btn = document.querySelector<HTMLButtonElement>(
          '[data-canvas-status] button[aria-label="Pause demo"]',
        );
        if (!btn) {
          throw new Error("Pause demo button not found");
        }
        // Synchronously toggle playing true -> false -> true before React effect cleanup runs.
        btn.click();
        btn.click();
        entry.dispatched = true;
        entry.cb(entry.nativeTs);
        return { capturedCount: captured.length };
      },
    };
  });

  // Exact R1 FAIL setup: fork-parameter W1 demo, approve Merge at 58.875s, advance to 59.125s
  // for Merge's gate, scrub to 60s. Final check is Running and playback is paused.
  await openCanvas(page, "t=50&fork=1&sel=merge&case=r2-queued-raf");
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(58.875, false));
  await page.waitForTimeout(80);
  // Merge waits on every extract (issue 1111): answer soylent, and let one tick record the fork and
  // soylent gates before the tick that records merge's gate.
  await answerSoylentInFocus(page);
  await clickWhenArmed(
    page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
  );
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59));
  await page.evaluate(() => window.__MYCO_CANVAS__?.advancePlaybackTo(59.125));
  await page.evaluate(() => window.__MYCO_CANVAS__?.setTimelineT(60, false));
  await page.waitForTimeout(80);

  const initial = await page.evaluate(() => {
    const st = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      timelineT: st?.timelineT,
      playing: st?.playing,
      playbackEventSeq: st?.playbackEventSeq,
      mergeH: boxes.find((b) => b.kind === "node" && b.id === "merge")?.worldH,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(initial.timelineT).toBe(60);
  expect(initial.playing).toBe(false);
  expect(initial.mergeH).toBe(tokens.layout.canvasChipHeight);
  expect(initial.finalH).toBe(tokens.layout.canvasCardHeight);
  const seqBefore = initial.playbackEventSeq!;

  // Identify steady-state render-loop rAF callbacks so only playback callbacks are interposed.
  const idleCount = await page.evaluate(() =>
    (
      globalThis as unknown as {
        __MYCO_RAF_PROBE__: { recordIdleCallbacks: () => Promise<number> };
      }
    ).__MYCO_RAF_PROBE__.recordIdleCallbacks(),
  );
  expect(idleCount).toBeGreaterThan(0);

  // 1. Exact R1 FAIL race: Play queues a playback rAF callback; click real Pause immediately
  //    before dispatching that callback with a real native frame timestamp.
  await page.evaluate(() =>
    (
      globalThis as unknown as { __MYCO_RAF_PROBE__: { startCapture: () => void } }
    ).__MYCO_RAF_PROBE__.startCapture(),
  );
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play demo" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = (
            globalThis as unknown as {
              __MYCO_RAF_PROBE__: {
                getSummary: () => Array<{ hasNativeTs: boolean; cancelled: boolean }>;
              };
            }
          ).__MYCO_RAF_PROBE__.getSummary();
          return list.length >= 1 && list[0]!.hasNativeTs;
        }),
      { timeout: 3000 },
    )
    .toBe(true);

  await page.locator("[data-canvas-status]").getByRole("button", { name: "Pause demo" }).click();
  const pausedBeforeDispatch = await page.evaluate(() => window.__MYCO_CANVAS__?.getState());
  expect(pausedBeforeDispatch?.playing).toBe(false);

  const afterPausedDispatch = await page.evaluate(() => {
    const res = (
      globalThis as unknown as {
        __MYCO_RAF_PROBE__: { dispatchCaptured: (index: number) => { capturedCount: number } };
      }
    ).__MYCO_RAF_PROBE__.dispatchCaptured(0);
    const st = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      capturedCount: res.capturedCount,
      playing: st?.playing,
      timelineT: st?.timelineT,
      playbackEventSeq: st?.playbackEventSeq,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(afterPausedDispatch.playing).toBe(false);
  expect(afterPausedDispatch.timelineT).toBe(60);
  expect(afterPausedDispatch.playbackEventSeq).toBe(seqBefore);
  expect(afterPausedDispatch.finalH).toBe(tokens.layout.canvasCardHeight);
  expect(afterPausedDispatch.capturedCount).toBe(1);

  // Stop capturing before opening/closing Focus so Focus/Escape rAF callbacks run normally.
  await page.evaluate(() =>
    (
      globalThis as unknown as { __MYCO_RAF_PROBE__: { stopCapture: () => void } }
    ).__MYCO_RAF_PROBE__.stopCapture(),
  );
  await page.waitForTimeout(80);
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  const finalFocus = page.getByRole("region", { name: "Focus view: final check" });
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Running");
  await page.keyboard.press("Escape");
  await expect(finalFocus).toHaveCount(0);
  // Drain Escape's focus-restore rAF before capturing playback callbacks for the Pause/Play cycle.
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );

  // 2a. Stale callback dispatched AFTER a full Pause -> Play cycle while live playback is playing.
  await page.evaluate(() =>
    (
      globalThis as unknown as { __MYCO_RAF_PROBE__: { startCapture: () => void } }
    ).__MYCO_RAF_PROBE__.startCapture(),
  );
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play demo" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = (
            globalThis as unknown as {
              __MYCO_RAF_PROBE__: { getSummary: () => Array<{ hasNativeTs: boolean }> };
            }
          ).__MYCO_RAF_PROBE__.getSummary();
          return list.length >= 1 && list[0]!.hasNativeTs;
        }),
      { timeout: 3000 },
    )
    .toBe(true);
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Pause demo" }).click();
  expect(await page.evaluate(() => window.__MYCO_CANVAS__?.getState().playing)).toBe(false);
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play demo" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = (
            globalThis as unknown as {
              __MYCO_RAF_PROBE__: { getSummary: () => Array<{ hasNativeTs: boolean }> };
            }
          ).__MYCO_RAF_PROBE__.getSummary();
          return list.length >= 2 && list[1]!.hasNativeTs;
        }),
      { timeout: 3000 },
    )
    .toBe(true);

  const afterStaleCycleDispatch = await page.evaluate(() => {
    const res = (
      globalThis as unknown as {
        __MYCO_RAF_PROBE__: { dispatchCaptured: (index: number) => { capturedCount: number } };
      }
    ).__MYCO_RAF_PROBE__.dispatchCaptured(0);
    const st = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      capturedCount: res.capturedCount,
      playing: st?.playing,
      timelineT: st?.timelineT,
      playbackEventSeq: st?.playbackEventSeq,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(afterStaleCycleDispatch.playing).toBe(true);
  expect(afterStaleCycleDispatch.timelineT).toBe(60);
  expect(afterStaleCycleDispatch.playbackEventSeq).toBe(seqBefore);
  expect(afterStaleCycleDispatch.finalH).toBe(tokens.layout.canvasCardHeight);
  expect(afterStaleCycleDispatch.capturedCount).toBe(2);

  // 2b. Synchronous Pause + Play before React effect cleanup runs: stale frame from session 2
  //     must still be rejected by live playbackSessionId even though playing is already true again.
  const afterSyncCycleDispatch = await page.evaluate(() => {
    const res = (
      globalThis as unknown as {
        __MYCO_RAF_PROBE__: {
          clickPausePlaySyncAndDispatch: (index: number) => { capturedCount: number };
        };
      }
    ).__MYCO_RAF_PROBE__.clickPausePlaySyncAndDispatch(1);
    const st = window.__MYCO_CANVAS__?.getState();
    const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
    return {
      capturedCount: res.capturedCount,
      playing: st?.playing,
      timelineT: st?.timelineT,
      playbackEventSeq: st?.playbackEventSeq,
      finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
    };
  });
  expect(afterSyncCycleDispatch.playing).toBe(true);
  expect(afterSyncCycleDispatch.timelineT).toBe(60);
  expect(afterSyncCycleDispatch.playbackEventSeq).toBe(seqBefore);
  expect(afterSyncCycleDispatch.finalH).toBe(tokens.layout.canvasCardHeight);

  // 3. Positive control: release capture and let ordinary resumed forward playback complete
  //    Final check cleanly at the 60s ceiling.
  await page.evaluate(() =>
    (
      globalThis as unknown as { __MYCO_RAF_PROBE__: { stopCapture: () => void } }
    ).__MYCO_RAF_PROBE__.stopCapture(),
  );
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Pause demo" }).click();
  await page.locator("[data-canvas-status]").getByRole("button", { name: "Play demo" }).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const st = window.__MYCO_CANVAS__?.getState();
          const boxes = window.__MYCO_CANVAS__?.getHitBoxes() ?? [];
          return {
            timelineT: st?.timelineT,
            playing: st?.playing,
            progressed: (st?.playbackEventSeq ?? 0) > 0,
            finalH: boxes.find((b) => b.kind === "node" && b.id === "final-check")?.worldH,
          };
        }),
      { timeout: 3000 },
    )
    .toEqual({
      timelineT: 60,
      playing: false,
      progressed: true,
      finalH: tokens.layout.canvasChipHeight,
    });

  const finalSeq = await page.evaluate(() => window.__MYCO_CANVAS__?.getState().playbackEventSeq);
  expect(finalSeq).toBeGreaterThan(seqBefore);
  await page.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("final-check"));
  await expect(finalFocus.locator("[data-focus-state]")).toHaveText("Verified");
  await page.keyboard.press("Escape");

  offline();
  await context.close();
});

test("keyboard Enter/Esc produce 0ms animation, reduced motion uses no transform, and group persistence survives reload", async ({
  browser,
}) => {
  // Normal motion context for keyboard 0ms check + group persistence check
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const offline = checkOffline(page);

  await openCanvas(page, "t=30");
  const stage = page.locator("[data-canvas-stage]");
  await stage.focus();

  // J selects first node, Enter opens Focus with 0ms (zero animations)
  await page.keyboard.press("j");
  await expect(page.locator("[data-canvas-quick-toolbar]")).toBeVisible();
  await page.keyboard.press("Enter");
  const focusShell = page.locator("[data-canvas-focus-shell]");
  await expect(focusShell).toBeVisible();
  await expect(focusShell).toHaveAttribute("data-instant", "true");
  const enterAnims = await focusShell.evaluate((el) => el.getAnimations().length);
  expect(enterAnims).toBe(0);

  // Esc closes Focus in 0ms
  await page.keyboard.press("Escape");
  await expect(focusShell).toHaveCount(0);

  // Group drag/pin persistence across reload
  await page.keyboard.press(`${mod}+k`);
  await page.getByLabel("Filter commands").fill("Allow moving nodes");
  await page.keyboard.press("Enter");

  const stageRect = await stage.boundingBox();
  const groupBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "group" && b.id === "group-extract"),
  );
  expect(groupBox).toBeDefined();
  const startX = stageRect!.x + groupBox!.x + 40;
  const startY = stageRect!.y + groupBox!.y + 16;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 48, startY + 24, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(120);

  const movedBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "group" && b.id === "group-extract"),
  );
  expect(Math.round(movedBox!.worldX)).toBeGreaterThan(Math.round(groupBox!.worldX) + 20);

  await page.reload();
  await expect(page.locator("[data-canvas-app]")).toBeVisible();
  await page.waitForTimeout(160);
  const reloadedBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "group" && b.id === "group-extract"),
  );
  expect(Math.round(reloadedBox!.worldX)).toBe(Math.round(movedBox!.worldX));

  offline();
  await context.close();

  // Reduced motion context: zero transform animations on pointer Focus enter
  const rmContext = await browser.newContext({
    offline: true,
    reducedMotion: "reduce",
    viewport: { width: 1440, height: 900 },
  });
  const rmPage = await rmContext.newPage();
  const rmOffline = checkOffline(rmPage);
  await openCanvas(rmPage, "t=30");
  await rmPage.evaluate(() => window.__MYCO_CANVAS__?.openFocusWithOrigin("extract-initech"));
  const rmShell = rmPage.locator("[data-canvas-focus-shell]");
  await expect(rmShell).toBeVisible();
  const transformAnims = await rmPage.evaluate(() => {
    const els = [
      document.querySelector("[data-canvas-focus-shell]"),
      document.querySelector("[data-canvas-focus-morph]"),
    ].filter((e): e is Element => Boolean(e));
    return els.flatMap((el) =>
      el
        .getAnimations()
        .filter(
          (a) =>
            a.effect instanceof KeyframeEffect &&
            a.effect.getKeyframes().some((k) => "transform" in k),
        ),
    ).length;
  });
  expect(transformAnims).toBe(0);
  rmOffline();
  await rmContext.close();
});

test.describe("checkpoint lane", () => {
  test.use({ deviceScaleFactor: 2 });

  test("keeps merge hold checkpoint labels clear", async ({ page }, testInfo) => {
    await page.addInitScript((borderColor) => {
      const lanes: { x: number; y: number; w: number }[] = [];
      const labels: {
        y: number;
        left: number;
        right: number;
        top: number;
        bottom: number;
      }[] = [];
      Object.assign(window, { checkpointDrawing: { lanes, labels } });

      const proto = CanvasRenderingContext2D.prototype;
      const fillRect = proto.fillRect;
      proto.fillRect = function (x, y, w, h) {
        if (h === 1 && this.fillStyle === borderColor) lanes.push({ x, y, w });
        fillRect.call(this, x, y, w, h);
      };
      const fillText = proto.fillText;
      proto.fillText = function (text, x, y, maxWidth) {
        if (/^Checkpoint \d+$/.test(text)) {
          const metrics = this.measureText(text);
          labels.push({
            y,
            left: x - Math.max(0, metrics.actualBoundingBoxLeft),
            right: x + Math.max(metrics.width, metrics.actualBoundingBoxRight),
            top: y - metrics.actualBoundingBoxAscent,
            bottom: y + metrics.actualBoundingBoxDescent,
          });
        }
        fillText.call(this, text, x, y, ...(maxWidth === undefined ? [] : [maxWidth]));
      };
    }, tokens.color.canvas.border.default.toLowerCase());

    await openCanvas(page, "t=50&fork=1&sel=merge");
    await expect(
      page.locator("[data-canvas-card-actions]").getByRole("button", { name: "Approve" }),
    ).toBeVisible();
    const drawing = await page.evaluate(() => {
      const { lanes, labels } = (
        window as typeof window & {
          checkpointDrawing: {
            lanes: { x: number; y: number; w: number }[];
            labels: {
              y: number;
              left: number;
              right: number;
              top: number;
              bottom: number;
            }[];
          };
        }
      ).checkpointDrawing;
      const checkpointLanes = lanes.filter((lane) => labels.some((label) => lane.y === label.y));
      return {
        count: checkpointLanes.length,
        overlaps: checkpointLanes.filter((lane) =>
          labels.some(
            (label) =>
              lane.x < label.right &&
              lane.x + lane.w > label.left &&
              lane.y < label.bottom &&
              lane.y + 1 > label.top,
          ),
        ),
      };
    });
    expect(drawing.count).toBeGreaterThan(0);
    expect(drawing.overlaps).toEqual([]);

    const stage = await page.locator("[data-canvas-stage]").boundingBox();
    const card = await page.evaluate(() =>
      window
        .__MYCO_CANVAS__!.getHitBoxes()
        .find((box) => box.kind === "node" && box.id === "merge"),
    );
    expect(stage).toBeTruthy();
    expect(card).toBeTruthy();
    await page.screenshot({
      path: testInfo.outputPath("merge-hold-card-2x.png"),
      clip: {
        x: stage!.x + card!.x - 6,
        y: stage!.y + card!.y - 6,
        width: card!.w + 12,
        height: card!.h + 12,
      },
    });
  });
});

test("captures all 13 screenshots (1440x900@2x, reducedMotion OFF), 1280/1024 responsive shots, and 6-frame motion strips", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  // Screenshot run: with MYCO_GENERAL_SANS_DIR set, Fontshare is served from that local folder so
  // the committed shots show real General Sans (lead ruling, round 2). Otherwise fully offline.
  const context = await browser.newContext({
    offline: !generalSansDir,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const fontRoute = await routeGeneralSans(context);
  const page = await context.newPage();
  const offline = generalSansDir
    ? () => {
        expect(fontRoute.unexpected).toEqual([]);
        expect(fontRoute.served.length).toBeGreaterThan(0);
      }
    : checkOffline(page);

  // 1. Load
  await openCanvas(page);
  await shotCanvas(page, "01-load-1440");

  // 2. Mid run (unified card)
  await openCanvas(page, "t=20");
  await shotCanvas(page, "02-mid-run-1440");

  // 3. Failure pause
  await openCanvas(page, "t=30");
  await shotCanvas(page, "03-failure-pause-1440");

  // 4. Hold, merge selected
  await openCanvas(page, "t=50&fork=1&sel=merge");
  await shotCanvas(page, "04-hold-merge-1440");

  // 5. Hover toolbar on initech
  await openCanvas(page, "t=28");
  const stRect = await page.locator("[data-canvas-stage]").boundingBox();
  const iniBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__
      ?.getHitBoxes()
      .find((b) => b.kind === "node" && b.id === "extract-initech"),
  );
  await page.mouse.move(stRect!.x + iniBox!.x + 40, stRect!.y + iniBox!.y + 20);
  await expect(page.locator("[data-canvas-quick-toolbar]")).toBeVisible();
  await page.waitForTimeout(80);
  await shotCanvas(page, "05-hover-toolbar-initech-1440");
  // Move pointer off the stage so later shots don't show a stray hover toolbar
  await page.mouse.move(4, 4);
  await page.waitForTimeout(160);

  // 6. After fork
  await openCanvas(page, "t=45&fork=1");
  await shotCanvas(page, "06-after-fork-1440");

  // 7. End, Verified and Assisted
  await openCanvas(page, "t=60&fork=1");
  await shotCanvas(page, "07-end-verified-assisted-1440");

  // 8. Group
  await openCanvas(page, "t=45&fork=1&zoom=0.4");
  await shotCanvas(page, "08-group-1440");

  // 9. Focus initech
  await openCanvas(page, "focus=extract-initech");
  await expect(page.getByRole("region", { name: "Focus view: extract initech" })).toBeVisible();
  await page.waitForTimeout(160);
  await shotCanvas(page, "09-focus-initech-1440");

  // 10. Pixel on umbrella
  await openCanvas(page, "focus=extract-umbrella&pixel=1");
  await expect(page.locator("[data-pixel-caption]")).toContainText(
    "Read cell B3 (Category) with text recognition, 61% sure. Expected cell A3 (Item #).",
  );
  await page.waitForTimeout(160);
  await shotCanvas(page, "10-pixel-umbrella-1440");

  // 11. Scale (0 live)
  await openCanvas(page, "scenario=scale");
  await expect(page.locator("[data-canvas-status]")).toHaveAttribute("data-live-count", "0");
  await shotCanvas(page, "11-scale-1440");

  // 12. Scale with previews (12 live)
  await openCanvas(page, "scenario=scale&previews=1");
  await expect(page.locator("[data-canvas-status]")).toHaveAttribute("data-live-count", "12");
  await shotCanvas(page, "12-scale-previews-1440");

  // 13. Worst case
  await openCanvas(page, "worst=1");
  await expect(page.locator("[data-needs-you-count]")).toContainText("14 need you");
  await shotCanvas(page, "13-worst-case-1440");

  // Responsive captures: states 1 and 9 at 1280x800 and 1024x700
  for (const [w, h] of [
    [1280, 800],
    [1024, 700],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await openCanvas(page);
    await shotCanvas(page, `01-load-${w}`);
    await openCanvas(page, "focus=extract-initech");
    await page.waitForTimeout(160);
    await shotCanvas(page, `09-focus-initech-${w}`);
  }

  // Motion strips (6 tightly-cropped readable frames at 0, 40, 80, 120, 160, 220 ms) at 1440x900
  await page.setViewportSize({ width: 1440, height: 900 });
  const timestamps = [0, 40, 80, 120, 160, 220];

  // Strip A: Focus enter (cropped cleanly to just the Focus stage area without app/status bars)
  await openCanvas(page, "t=28");
  const focusStageBox = await page.locator("[data-canvas-stage]").boundingBox();
  const focusClip = focusStageBox
    ? {
        x: Math.round(focusStageBox.x + 12),
        y: Math.round(focusStageBox.y + 12),
        width: Math.round(focusStageBox.width - 24),
        height: Math.round(focusStageBox.height - 24),
      }
    : undefined;
  const focusFrames: Array<{ label: string; png: Buffer }> = [];
  await page.evaluate(() => {
    window.__MYCO_CANVAS__?.openFocusWithOrigin("extract-initech");
  });
  await page.waitForSelector("[data-canvas-focus-shell]");
  for (const ms of timestamps) {
    await page.evaluate((t) => {
      for (const a of document.getAnimations()) {
        a.pause();
        a.currentTime = t;
      }
    }, ms);
    await page.waitForTimeout(20);
    focusFrames.push({ label: `${ms} ms`, png: await page.screenshot({ clip: focusClip }) });
  }
  await stitchStrip(page, focusFrames, join(canvasShotDir, "strip-focus-enter.png"), 420, 240);

  // Strip B: Verified fold (cropped tightly to JUST extract-acme card, overlapping fade-out + fade-in)
  await openCanvas(page, "t=16");
  // Pan slightly upward so the full 196px unfolding card sits well above the bottom bar
  await page.evaluate(() => {
    const st = window.__MYCO_CANVAS__?.getState();
    if (st) window.__MYCO_CANVAS__?.setCamera(st.panX, st.panY - 140, st.zoom);
  });
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  const stageBoxForCrop = await page.locator("[data-canvas-stage]").boundingBox();
  const acmeFoldBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "extract-acme"),
  );
  const foldClip =
    acmeFoldBox && stageBoxForCrop
      ? {
          x: Math.max(0, Math.round(stageBoxForCrop.x + acmeFoldBox.x - 16)),
          y: Math.max(0, Math.round(stageBoxForCrop.y + acmeFoldBox.y - 12)),
          width: 312,
          height: 220,
        }
      : undefined;
  const foldFrames: Array<{ label: string; png: Buffer }> = [];
  for (const ms of timestamps) {
    await page.evaluate((t) => {
      window.__MYCO_CANVAS__?.triggerMotionState("verified", "extract-acme", t);
    }, ms);
    await page.waitForTimeout(24);
    foldFrames.push({ label: `${ms} ms`, png: await page.screenshot({ clip: foldClip }) });
  }
  await stitchStrip(page, foldFrames, join(canvasShotDir, "strip-verified-fold.png"), 312, 220);

  // Strip C: Chip starts running (cropped tightly to JUST extract-acme card)
  await openCanvas(page, "t=4");
  const acmeStartBox = await page.evaluate(() =>
    window.__MYCO_CANVAS__?.getHitBoxes().find((b) => b.kind === "node" && b.id === "extract-acme"),
  );
  const startClip =
    acmeStartBox && stageBoxForCrop
      ? {
          x: Math.max(0, Math.round(stageBoxForCrop.x + acmeStartBox.x - 16)),
          y: Math.max(0, Math.round(stageBoxForCrop.y + acmeStartBox.y - 12)),
          width: 312,
          height: 220,
        }
      : undefined;
  const startFrames: Array<{ label: string; png: Buffer }> = [];
  for (const ms of timestamps) {
    await page.evaluate((t) => {
      window.__MYCO_CANVAS__?.triggerMotionState("chipStart", "extract-acme", t);
    }, ms);
    await page.waitForTimeout(24);
    startFrames.push({ label: `${ms} ms`, png: await page.screenshot({ clip: startClip }) });
  }
  await stitchStrip(
    page,
    startFrames,
    join(canvasShotDir, "strip-chip-starts-running.png"),
    312,
    220,
  );

  // Optional before/after comparison crops when MYCO_BEFORE_DIR is provided
  const beforeDir = process.env.MYCO_BEFORE_DIR;
  if (beforeDir) {
    const beforeMid = await readFile(join(beforeDir, "02-mid-run-1440.png"));
    const afterMid = await readFile(join(canvasShotDir, "02-mid-run-1440.png"));
    const beforeFail = await readFile(join(beforeDir, "03-failure-pause-1440.png"));
    const afterFail = await readFile(join(canvasShotDir, "03-failure-pause-1440.png"));

    // Card crop (2x Retina PNG = 2880x1800): extract initech card
    await openCanvas(page, "t=20");
    const st20 = await page.locator("[data-canvas-stage]").boundingBox();
    const afterCardBox = await page.evaluate(() =>
      window.__MYCO_CANVAS__
        ?.getHitBoxes()
        .find((b) => b.kind === "node" && b.id === "extract-initech"),
    );
    if (st20 && afterCardBox) {
      await stitchBeforeAfter(
        page,
        beforeMid,
        afterMid,
        { x: 1188, y: 240, w: 600, h: 376 },
        {
          x: Math.max(0, Math.round((st20.x + afterCardBox.x - 10) * 2)),
          y: Math.max(0, Math.round((st20.y + afterCardBox.y - 10) * 2)),
          w: 600,
          h: 432,
        },
        "side-by-side",
        join(canvasShotDir, "before-after-card.png"),
      );
    }

    // Top bar + needs-you strip crop (full 2880 width, top 176 px)
    await stitchBeforeAfter(
      page,
      beforeFail,
      afterFail,
      { x: 0, y: 0, w: 2880, h: 176 },
      { x: 0, y: 0, w: 2880, h: 164 },
      "stacked",
      join(canvasShotDir, "before-after-topbar.png"),
    );

    // Bottom bar + picker crop (full 2880 width, bottom 160 px)
    await stitchBeforeAfter(
      page,
      beforeMid,
      afterMid,
      { x: 0, y: 1640, w: 2880, h: 160 },
      { x: 0, y: 1690, w: 2880, h: 110 },
      "stacked",
      join(canvasShotDir, "before-after-bottombar.png"),
    );
  }

  offline();
  await context.close();
});

test("100 nodes with 12 live previews stays under 8ms p95 frame time and 50ms long-task limit", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({
    offline: true,
    reducedMotion: "no-preference",
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const offline = checkOffline(page);

  await openCanvas(page, "scenario=scale&previews=1");
  await expect(page.locator("[data-canvas-status]")).toHaveAttribute("data-live-count", "12");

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
        const panX = Math.sin(phase * Math.PI * 4) * 80;
        const panY = Math.cos(phase * Math.PI * 3) * 40;
        const zoom = 0.4 + 0.06 * Math.sin(phase * Math.PI * 2);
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
  expect(metrics.state?.activeStreamCount).toBe(12);
  expect(metrics.state?.minCanvasFontPx).toBeGreaterThanOrEqual(12);
  expect(metrics.longTasks).toEqual([]);
  expect(metrics.n).toBeGreaterThan(250);
  expect(metrics.p95).toBeLessThan(8);

  offline();
  await context.close();
});
