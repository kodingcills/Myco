import { expect, test } from "vitest";
import tokens from "../../docs/design/tokens.json" with { type: "json" };
import {
  type CanvasPalette,
  checkCanvasContrast,
  contrastRatio,
  TEXT_FLOOR,
  UI_FLOOR,
} from "../src/canvas/canvas-contrast.ts";

const c = tokens.color.canvas;
const palette: CanvasPalette = {
  bg: c.bg,
  surface1: c.surface1,
  surface2: c.surface2,
  surface3: c.surface3,
  control: c.control,
  borderStrong: c.border.strong,
  accent: c.accent,
  text: c.text,
  verdict: c.verdict,
};

test("contrast helper matches WCAG reference values", () => {
  expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
  expect(contrastRatio("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
});

test("canvas palette: text >= 4.5:1 and UI >= 3:1 on every surface it is drawn on", () => {
  const rows = checkCanvasContrast(palette);
  expect(rows.length).toBeGreaterThan(30);
  const failures = rows.filter((r) => !r.pass);
  expect(failures.map((r) => `${r.fgName} on ${r.bgName}: ${r.ratio} < ${r.floor}`)).toEqual([]);
  for (const r of rows) expect(r.floor).toBe(r.kind === "text" ? TEXT_FLOOR : UI_FLOOR);
});

test("the check fails a palette that drops below a floor (positive control)", () => {
  const weak = { ...palette, text: { ...palette.text, tertiary: "#5E5851" } };
  const failures = checkCanvasContrast(weak).filter((r) => !r.pass);
  expect(failures.some((r) => r.fgName === "text.tertiary")).toBe(true);
  const weakUi = { ...palette, verdict: { ...palette.verdict, failed: "#4A2A26" } };
  expect(checkCanvasContrast(weakUi).some((r) => !r.pass && r.fgName === "verdict.failed")).toBe(
    true,
  );
});
