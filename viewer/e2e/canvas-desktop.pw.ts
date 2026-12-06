import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as base, expect, type Page } from "@playwright/test";
import { startDesktopBridge } from "../scripts/desktop-bridge.mjs";
import { CONSENT_GUARD_MS } from "../src/canvas/consent-guard.ts";
import { generalSansDir, generalSansProof, routeGeneralSans } from "./general-sans-route.ts";
import { boot, checkOffline, html, runs, waitForRun, zipUpload } from "./support.ts";

const MOCK_FRAME_LABEL = "Mock · Not evidence";
const focusQuery = "#/canvas?live=1&scenario=scale&focus=scale-ext-061";
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r2sAAAAASUVORK5CYII=",
  "base64",
);

async function fakeController(png: Buffer) {
  const calls: number[] = [];
  const actions: string[] = [];
  let streaming = true;
  let stalled = false;
  const server = createServer(async (request, response) => {
    if (request.url === "/screenshot" && request.method === "GET") {
      calls.push(performance.now());
      if (stalled) return;
      if (streaming) {
        response.writeHead(200, { "Content-Type": "image/png" }).end(png);
      } else {
        response.writeHead(503).end();
      }
      return;
    }
    if (request.url === "/execute" && request.method === "POST") {
      let data = "";
      for await (const chunk of request) data += chunk;
      const body = JSON.parse(data);
      if (body.command?.[0] !== "python" || body.command[1] !== "-c" || body.shell !== false) {
        response.writeHead(400).end();
        return;
      }
      actions.push(body.command[2]);
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"returncode":0}');
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    calls,
    actions,
    port: (server.address() as AddressInfo).port,
    setStreaming(value: boolean) {
      streaming = value;
    },
    setStalled(value: boolean) {
      stalled = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function fakeDesktop(page: Page) {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.setContent(`
    <body style="margin:0;background:#dce6ed;color:#263949;font:16px system-ui">
      <header style="padding:13px 23px;background:#283f51;color:white">Spreadsheet · Sample inventory</header>
      <main style="padding:28px">
        <h2 style="margin:0 0 16px">Sample inventory</h2>
        <table style="width:100%;border-collapse:collapse;background:#f8fafb">
          <thead style="background:#ccdce5"><tr><th>Item</th><th>Category</th><th>On hand</th><th>Reorder at</th></tr></thead>
          <tbody>${Array.from(
            { length: 10 },
            (_, i) => `
            <tr><td>Item ${1040 + i}</td><td>${i % 2 ? "Valves" : "Fasteners"}</td>
            <td style="${i === 3 ? "outline:2px solid #406e89;background:#e7f1f6" : ""}">${14 + i * 3}</td>
            <td>${6 + i}</td></tr>`,
          ).join("")}</tbody>
        </table>
      </main>
      <style>th,td{border:1px solid #c5d1db;text-align:left;padding:10px 13px}</style>
    </body>`);
  return page.screenshot();
}

type Controller = Awaited<ReturnType<typeof fakeController>>;

const test = base.extend<{
  fleet: (options?: { count?: number; png?: Buffer; grantMs?: number }) => Promise<{
    controllers: Controller[];
    origin: string;
    audit: { type: string; desktop: string; reason?: string }[];
  }>;
}>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring fixture dependencies.
  fleet: async ({}, use) => {
    const controllers: Controller[] = [];
    let bridge: Awaited<ReturnType<typeof startDesktopBridge>> | undefined;
    try {
      await use(async ({ count = 1, png = tinyPng, grantMs } = {}) => {
        for (let i = 0; i < count; i++) controllers.push(await fakeController(png));
        const audit: { type: string; desktop: string; reason?: string }[] = [];
        bridge = await startDesktopBridge({
          desktops: controllers.map((controller, i) => [`d${i + 1}`, controller.port]),
          port: 0,
          grantMs,
          audit: (entry: (typeof audit)[number]) => audit.push(entry),
        });
        return { controllers, origin: bridge.origin, audit };
      });
    } finally {
      await bridge?.close();
      await Promise.all(controllers.map((controller) => controller.close()));
    }
  },
});

function bridgeClient(origin: string) {
  const viewer = randomUUID();
  return (path: string, body: object) =>
    fetch(`${origin}/desktop/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ viewer, ...body }),
    });
}

async function waitForFrame(post: ReturnType<typeof bridgeClient>, id: string) {
  await expect
    .poll(async () => {
      const view = await post("view", { mode: "focus", ids: [id] });
      return Boolean((await view.json()).frames[0]?.data);
    })
    .toBe(true);
}

test("bridge refuses input outside the desktop grant, including after a stall and timeout", async ({
  fleet,
}) => {
  const {
    origin,
    controllers: [first, second],
    audit,
  } = await fleet({ count: 2, grantMs: 1800 });
  const post = bridgeClient(origin);
  const event = { kind: "key", key: "a", modifiers: [] };
  const input = (token?: string, id = "d1") => post("input", { id, token, event });

  await waitForFrame(post, "d1");
  expect((await input()).status).toBe(403);
  expect(first!.actions).toEqual([]);
  const grant = async () => {
    const result = await post("take-over", { id: "d1" });
    expect(result.status).toBe(200);
    return (await result.json()).token as string;
  };
  const token = await grant();
  expect((await input(token, "d2")).status).toBe(403);
  expect(second!.actions).toEqual([]);
  expect((await input("invalid")).status).toBe(403);
  expect((await input(token)).status).toBe(204);
  expect(first!.actions).toEqual(['import pyautogui; pyautogui.hotkey("a")']);
  expect((await post("hand-back", { id: "d1", token })).status).toBe(204);
  expect((await input(token)).status).toBe(403);

  const stalled = await grant();
  first!.setStalled(true);
  await expect.poll(() => audit.some((entry) => entry.reason === "stream dropped")).toBe(true);
  expect((await input(stalled)).status).toBe(403);
  first!.setStalled(false);
  await waitForFrame(post, "d1");
  expect((await input(stalled)).status).toBe(403);

  const expired = await grant();
  await expect
    .poll(
      async () => {
        await post("view", { mode: "focus", ids: ["d1"] });
        return audit.some((entry) => entry.reason === "timeout");
      },
      { intervals: [125], timeout: 3000 },
    )
    .toBe(true);
  expect((await input(expired)).status).toBe(403);
  expect(first!.actions).toHaveLength(1);
  expect(second!.actions).toHaveLength(0);
});

test("bridge staggers twelve of fifteen thumbnail desktops and polls only the focused desktop", async ({
  fleet,
}) => {
  const { origin, controllers } = await fleet({ count: 15 });
  const post = bridgeClient(origin);
  const ids = controllers.map((_, i) => `d${i + 1}`);
  expect((await post("view", { mode: "thumbnails", ids })).status).toBe(400);
  for (let i = 0; i < 7; i++) {
    expect((await post("view", { mode: "thumbnails", ids: ids.slice(0, 12) })).status).toBe(200);
    await delay(430);
  }
  expect(controllers.slice(12).map((controller) => controller.calls.length)).toEqual([0, 0, 0]);
  const starts = controllers.slice(0, 12).map((controller) => controller.calls[0]!);
  expect(starts[11]! - starts[0]!).toBeGreaterThan(345);
  expect(starts.every((time, i) => i === 0 || time - starts[i - 1]! > 15)).toBe(true);
  for (const controller of controllers.slice(0, 12)) {
    expect(controller.calls.length).toBeGreaterThanOrEqual(5);
    expect(controller.calls.length).toBeLessThanOrEqual(7);
    const frequency =
      ((controller.calls.length - 1) * 1000) / (controller.calls.at(-1)! - controller.calls[0]!);
    expect(frequency).toBeGreaterThan(1.8);
    expect(frequency).toBeLessThan(2.2);
  }
  await waitForFrame(post, "d15");
  const counts = controllers.map((controller) => controller.calls.length);
  await delay(1050);
  const deltas = controllers.map((controller, i) => controller.calls.length - counts[i]!);
  expect(deltas.slice(0, 14)).toEqual(Array(14).fill(0));
  expect(deltas[14]).toBeGreaterThanOrEqual(7);
  expect(deltas[14]).toBeLessThanOrEqual(10);
  const frame = async () => {
    const view = await post("view", { mode: "focus", ids: ["d15"] });
    return (await view.json()).frames[0].time as number;
  };
  const time = await frame();
  await expect.poll(frame).toBeGreaterThan(time);
});

async function livePage(page: Page, origin: string, hash = focusQuery) {
  await page.context().setOffline(false);
  if (generalSansDir) {
    await routeGeneralSans(page.context(), origin);
  } else {
    await page.route(
      (url) => ["http:", "https:"].includes(url.protocol) && url.origin !== origin,
      (route) => route.abort(),
    );
  }
  await page.goto(`${origin}/${hash}`);
}

function takeoverButton(page: Page) {
  return page.locator("[data-desktop-control]").filter({ hasText: "Take over" });
}

async function desktopInput(page: Page) {
  const frame = page.locator("[data-live-desktop]");
  await frame.click({
    position: { x: Math.round((await frame.boundingBox())!.width / 2), y: 200 },
  });
  await frame.press("a");
}

test("the viewer sends input only between guarded Take over and Hand back", async ({
  page,
  fleet,
}) => {
  const png = await fakeDesktop(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const {
    origin,
    controllers: [first],
    audit,
  } = await fleet({ png });
  const inputs: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/desktop/input") inputs.push(request.url());
  });
  await livePage(page, origin);
  await expect(page.locator("[data-desktop-status]")).toHaveText("Live");
  await desktopInput(page);
  expect(inputs).toHaveLength(0);
  expect(first!.actions).toEqual([]);

  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await takeoverButton(page).click();
  await expect(page.locator("[data-live-desktop]")).toHaveAttribute("data-interactive", "true");
  await desktopInput(page);
  await expect.poll(() => first!.actions.length).toBe(2);
  expect(first!.actions[0]).toMatch(/pyautogui\.click\(480, \d+, button="left"\)/);
  expect(first!.actions[1]).toBe('import pyautogui; pyautogui.hotkey("a")');

  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await page.getByRole("button", { name: "Hand back" }).click();
  await expect(page.locator("[data-live-desktop]")).toHaveAttribute("data-interactive", "false");
  await expect.poll(() => audit.some((entry) => entry.reason === "hand back")).toBe(true);
  await desktopInput(page);
  expect(inputs).toHaveLength(2);
  expect(first!.actions).toHaveLength(2);
});

test("a real mouse press begun before Take over appeared cannot grant desktop input", async ({
  page,
  fleet,
}) => {
  const png = await fakeDesktop(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const {
    origin,
    controllers: [first],
    audit,
  } = await fleet({ png });
  await livePage(page, origin);
  const button = takeoverButton(page);
  await expect(button).toBeVisible();
  const rect = (await button.boundingBox())!;
  first!.setStreaming(false);
  await expect(button).toHaveCount(0);
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  first!.setStreaming(true);
  await expect(button).toBeVisible();
  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await page.mouse.up();
  await desktopInput(page);
  expect(first!.actions).toEqual([]);
  expect(audit).toEqual([]);
  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  first!.setStreaming(false);
  await expect(button).toHaveCount(0);
  first!.setStreaming(true);
  await expect(button).toHaveAttribute("data-consent-guard", "desktop-takeover:d1");
  const appeared = (await button.boundingBox())!;
  await page.mouse.move(appeared.x + appeared.width / 2, appeared.y + appeared.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await page.mouse.up();
  expect(audit).toEqual([]);
  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await button.click();
  await expect(page.locator("[data-live-desktop]")).toHaveAttribute("data-interactive", "true");
});

test("a frozen frame loses Live, dims, and recovers without restoring input", async ({
  page,
  fleet,
}) => {
  const png = await fakeDesktop(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const {
    origin,
    controllers: [first],
  } = await fleet({ png });
  await livePage(page, origin);
  const label = page.locator("[data-desktop-status]");
  await expect(label).toHaveText("Live");
  await page.waitForTimeout(CONSENT_GUARD_MS + 50);
  await takeoverButton(page).click();
  await expect(page.getByRole("button", { name: "Hand back" })).toBeVisible();
  first!.setStalled(true);
  await expect(label).toHaveText("Reconnecting", { timeout: 1400 });
  await expect(page.locator("[data-desktop-image]")).toHaveCSS("opacity", "0.35");
  await expect(page.getByRole("button", { name: "Hand back" })).toHaveCount(0);
  await desktopInput(page);
  first!.setStalled(false);
  await expect(label).toHaveText("Live");
  await expect(page.locator("[data-desktop-image]")).toHaveCSS("opacity", "1");
  await expect(page.locator("[data-live-desktop]")).toHaveAttribute("data-interactive", "false");
  expect(first!.actions).toEqual([]);
});

test("mock and real frames always carry their own provenance label", async ({ page, fleet }) => {
  const png = await fakeDesktop(page);
  const { origin } = await fleet({ png, count: 12 });
  await page.addInitScript(() => {
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const labels = new Set<string>();
    Object.assign(window, { recordedCanvasLabels: labels });
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (!this.canvas.isConnected || this.canvas.closest("[data-focus-frame]")) labels.add(text);
      fillText.call(this, text, x, y, maxWidth);
    };
  });
  const labels = () =>
    page.evaluate(() => [
      ...(window as unknown as { recordedCanvasLabels: Set<string> }).recordedCanvasLabels,
    ]);
  await livePage(page, origin, "#/canvas?live=1&scenario=scale&previews=1");
  await expect.poll(labels).toContain("Live");
  expect(await labels()).not.toContain(MOCK_FRAME_LABEL);
  await livePage(page, origin);
  await expect(page.locator("[data-desktop-status]")).toHaveText("Live");
  expect(await labels()).not.toContain(MOCK_FRAME_LABEL);

  await page.goto(new URL("#/canvas?scenario=scale&previews=1", html).href);
  await expect.poll(labels).toContain(MOCK_FRAME_LABEL);
  expect(await labels()).not.toContain("Live");
  await page.goto(new URL("#/canvas?focus=extract-initech", html).href);
  await page.reload();
  await expect.poll(labels).toContain(MOCK_FRAME_LABEL);
  expect(await labels()).not.toContain("Live");
});

test("an offline mycotrace opens and plays with no bridge", async ({ page }) => {
  const assertOffline = checkOffline(page);
  await boot(page);
  const run = runs[0]!;
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+o`);
  await expect(page.getByRole("menuitem", { name: "Open files…" })).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(await zipUpload(run.folder, run.name));
  await waitForRun(page, run.verdict);
  const playhead = page.getByRole("slider", { name: "Playhead" });
  const initial = await playhead.getAttribute("aria-valuenow");
  await page.keyboard.press("2");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(playhead).not.toHaveAttribute("aria-valuenow", initial!);
  assertOffline();
});

for (const width of [1440, 1280, 1024]) {
  test(`desktop colors, typography, and screenshots at ${width}`, async ({ page, fleet }, info) => {
    const png = await fakeDesktop(page);
    await page.setViewportSize({ width, height: 900 });
    const {
      origin,
      controllers: [first],
    } = await fleet({ png });
    await livePage(page, origin);
    const label = page.locator("[data-desktop-status]");
    const shot = async (state: string) => {
      await page.screenshot({ path: join(info.outputDir, `desktop-${state}-${width}.png`) });
    };
    await mkdir(info.outputDir, { recursive: true });
    await expect(label).toHaveText("Live");
    if (generalSansDir) {
      const font = await generalSansProof(page);
      expect(font.check).toBe(true);
      expect(font.faces).toContain("400 loaded");
    }
    const audit = () =>
      page
        .locator(
          "[data-live-desktop], [data-live-desktop] *, [data-desktop-status], [data-desktop-control]",
        )
        .evaluateAll((elements) => {
          const root = getComputedStyle(document.documentElement);
          const swatch = document.createElement("span");
          document.body.append(swatch);
          const allowed = new Set(["rgba(0, 0, 0, 0)"]);
          for (const variable of Array.from(root).filter((prop) =>
            prop.startsWith("--color-canvas-"),
          )) {
            swatch.style.color = `var(${variable})`;
            allowed.add(getComputedStyle(swatch).color);
          }
          swatch.remove();
          return elements.flatMap((element) => {
            const text = element.textContent ?? "";
            const style = getComputedStyle(element);
            const findings = [];
            if (/\b[A-Z]{2,}(?:[_-][A-Z0-9]+)*\b/.test(text) || style.textTransform === "uppercase")
              findings.push(text);
            if (
              !/^["']?General Sans/i.test(style.fontFamily) ||
              /monospace/i.test(style.fontFamily)
            )
              findings.push(style.fontFamily);
            for (const color of [style.color, style.backgroundColor, style.borderTopColor]) {
              if (!allowed.has(color)) findings.push(color);
            }
            return findings;
          });
        });
    expect(await audit()).toEqual([]);
    await shot("live");
    first!.setStreaming(false);
    await expect(label).toHaveText("Reconnecting");
    expect(await audit()).toEqual([]);
    await shot("reconnecting");
  });
}
