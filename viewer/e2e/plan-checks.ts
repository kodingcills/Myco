import { expect, type Page } from "@playwright/test";

/** Matches raw internal ALL_CAPS_CODES that must never appear in rendered text nodes. */
export const RAW_CODE_RE = /[A-Z]{2,}_[A-Z]/;

/**
 * Asserts that no rendered text node under `[data-plan-app]` contains a raw ALL_CAPS_CODE
 * (matching `/[A-Z]{2,}_[A-Z]/`). Raw codes may appear only inside `title` attributes.
 */
export async function expectNoRawCodes(page: Page): Promise<void> {
  const offenders = await page.locator("[data-plan-app]").evaluate((root) => {
    const pattern = /[A-Z]{2,}_[A-Z]/;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const bad: { text: string; tag: string }[] = [];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const value = node.textContent ?? "";
      if (pattern.test(value)) {
        bad.push({
          text: value.trim(),
          tag: node.parentElement?.tagName.toLowerCase() ?? "unknown",
        });
      }
    }
    return bad;
  });
  expect(offenders, "no raw ALL_CAPS_CODE in rendered plan view text").toEqual([]);
}

/**
 * Asserts that every visible non-disabled text element under `[data-plan-app]` meets WCAG AA
 * (contrast ratio >= 4.5:1) against its effective rendered background.
 */
export async function expectTextContrastAA(page: Page): Promise<void> {
  const failures = await page.locator("[data-plan-app]").evaluate((root) => {
    type Rgba = [number, number, number, number];
    const parseColor = (css: string): Rgba => {
      const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i.exec(
        css.trim(),
      );
      if (!m) return [0, 0, 0, 0];
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const over = (fg: Rgba, bg: Rgba): Rgba => {
      const a = fg[3] + bg[3] * (1 - fg[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [
        (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
        (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
        (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
        a,
      ];
    };
    const channel = (c: number) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (c: Rgba) =>
      0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
    const contrast = (fg: Rgba, bg: Rgba) => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const effectiveBg = (el: Element): Rgba => {
      const layers: Rgba[] = [];
      let cur: Element | null = el;
      while (cur) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0) layers.push(bg);
        if (bg[3] >= 1) break;
        cur = cur.parentElement;
      }
      let out: Rgba = [0, 0, 0, 1];
      for (let i = layers.length - 1; i >= 0; i--) out = over(layers[i]!, out);
      return out;
    };

    const bad: { text: string; fg: string; bg: string; ratio: number }[] = [];
    for (const el of root.querySelectorAll("*")) {
      if (el instanceof SVGElement) continue;
      if (el.closest("button:disabled, input:disabled, [aria-disabled='true']")) continue;
      const directText = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? "")
        .join("")
        .trim();
      if (directText === "") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      const bg = effectiveBg(el);
      const rawFg = parseColor(style.color);
      const fg = over([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * Number(style.opacity)], bg);
      const ratio = Math.round(contrast(fg, bg) * 100) / 100;
      if (ratio < 4.5) {
        bad.push({
          text: directText.slice(0, 60),
          fg: style.color,
          bg: `rgb(${Math.round(bg[0])}, ${Math.round(bg[1])}, ${Math.round(bg[2])})`,
          ratio,
        });
      }
    }
    return bad;
  });
  expect(failures, "all visible text meets WCAG AA (4.5:1)").toEqual([]);
}

/**
 * Asserts #1290 and #1394(c): the DAG draws exactly one SVG connector per dependency, each
 * leaving its source card's right edge and entering its target card's left edge orthogonally
 * (never a skewed diagonal from a card's bottom edge).
 */
export async function expectCleanDagEdges(
  page: Page,
  expectedEdges: readonly (readonly [string, string])[],
): Promise<void> {
  const geometry = await page.locator("[data-plan-grid]").evaluate((grid) => {
    const boxes: Record<string, { left: number; right: number; top: number; bottom: number }> = {};
    for (const item of grid.querySelectorAll("li[data-plan-node]")) {
      const label = item.getAttribute("aria-label") ?? "";
      const match = /^Step (.+)$/.exec(label);
      if (!match) continue;
      const r = item.getBoundingClientRect();
      boxes[match[1]!] = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }
    const svg = grid.querySelector("svg[data-plan-edges]");
    const drawn: {
      start: { x: number; y: number };
      end: { x: number; y: number };
      orthogonal: boolean;
      d: string;
    }[] = [];
    if (svg) {
      for (const el of svg.querySelectorAll("path, line")) {
        const geom = el as SVGGeometryElement;
        const ctm = geom.getScreenCTM();
        if (!ctm) continue;
        const len = geom.getTotalLength();
        const toScreen = (pt: DOMPoint) => {
          const t = pt.matrixTransform(ctm);
          return { x: t.x, y: t.y };
        };
        const start = toScreen(geom.getPointAtLength(0));
        const end = toScreen(geom.getPointAtLength(len));
        let orthogonal = false;
        const d = el.getAttribute("d") ?? "";
        if (el.tagName.toLowerCase() === "line") {
          orthogonal = Math.abs(start.x - end.x) <= 1 || Math.abs(start.y - end.y) <= 1;
        } else {
          // Parse M / H / V / L segments and check every segment is strictly axis-aligned.
          const tokens = d.match(/[MHVL]|-?\d+(?:\.\d+)?/g) ?? [];
          let i = 0;
          let cx = 0;
          let cy = 0;
          let ok = tokens.length > 0;
          while (i < tokens.length && ok) {
            const cmd = tokens[i++];
            if (cmd === "M") {
              cx = Number(tokens[i++]);
              cy = Number(tokens[i++]);
            } else if (cmd === "H") {
              cx = Number(tokens[i++]);
            } else if (cmd === "V") {
              cy = Number(tokens[i++]);
            } else if (cmd === "L") {
              const nx = Number(tokens[i++]);
              const ny = Number(tokens[i++]);
              if (Math.abs(nx - cx) > 0.5 && Math.abs(ny - cy) > 0.5) ok = false;
              cx = nx;
              cy = ny;
            } else {
              ok = false;
            }
          }
          orthogonal = ok;
        }
        drawn.push({ start, end, orthogonal, d });
      }
    }
    return { boxes, drawn };
  });

  expect(geometry.drawn, "exactly one drawn edge per dependency").toHaveLength(
    expectedEdges.length,
  );

  const used = new Set<number>();
  for (const [from, to] of expectedEdges) {
    const fromBox = geometry.boxes[from];
    const toBox = geometry.boxes[to];
    expect(fromBox, `card for source step ${from}`).toBeDefined();
    expect(toBox, `card for target step ${to}`).toBeDefined();
    const fromMidY = (fromBox!.top + fromBox!.bottom) / 2;
    const toMidY = (toBox!.top + toBox!.bottom) / 2;
    const matchIndex = geometry.drawn.findIndex((edge, index) => {
      if (used.has(index)) return false;
      const startsRight =
        Math.abs(edge.start.x - fromBox!.right) <= 2 && Math.abs(edge.start.y - fromMidY) <= 2;
      const endsLeft =
        Math.abs(edge.end.x - toBox!.left) <= 2 && Math.abs(edge.end.y - toMidY) <= 2;
      return startsRight && endsLeft && edge.orthogonal;
    });
    expect(
      matchIndex,
      `orthogonal right-edge-to-left-edge connector for ${from} -> ${to}; drawn=${JSON.stringify(geometry.drawn)}, from=${JSON.stringify(fromBox)}, to=${JSON.stringify(toBox)}`,
    ).toBeGreaterThanOrEqual(0);
    used.add(matchIndex);
  }
}

/**
 * Asserts #1394(d): the DAG stage uses the viewport space rather than leaving the bottom half
 * empty, and every node stays on screen without overlapping.
 */
export async function expectDagUsesViewport(page: Page): Promise<void> {
  const layout = await page.locator("[data-plan-grid]").evaluate((grid) => {
    const g = grid.getBoundingClientRect();
    const nodes = [...grid.querySelectorAll("li[data-plan-node]")].map((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    return { gridBottom: g.bottom, gridHeight: g.height, nodes };
  });
  expect(
    layout.gridBottom,
    "DAG stage reaches into the lower half of 900px viewport",
  ).toBeGreaterThan(750);
  for (const [i, a] of layout.nodes.entries()) {
    expect(a.right).toBeLessThanOrEqual(1440);
    expect(a.bottom).toBeLessThanOrEqual(900);
    for (const b of layout.nodes.slice(i + 1)) {
      const apart =
        a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      expect(apart).toBe(true);
    }
  }
}

/**
 * Asserts #1394(b): "Show the recorded example" is styled as a real button like "Open plan".
 */
export async function expectRealExampleButton(page: Page): Promise<void> {
  const openBtn = page.getByRole("button", { name: "Open plan" });
  const exampleBtn = page.getByRole("button", { name: "Show the recorded example" });
  await expect(exampleBtn).toBeVisible();
  const [openBg, exampleBg] = await Promise.all([
    openBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
    exampleBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
  ]);
  expect(exampleBg).toBe(openBg);
  expect(exampleBg).not.toBe("rgba(0, 0, 0, 0)");
}
