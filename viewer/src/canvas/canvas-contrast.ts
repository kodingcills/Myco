/**
 * WCAG 2.x contrast check for the canvas palette (issue 1111 colour redo).
 * Body text needs at least 4.5:1 against every surface it sits on; UI elements (verdict accents,
 * the one accent, focus ring, control outlines) need at least 3:1. Borders that only separate
 * surfaces are decorative and are not listed. `test/canvas-contrast.test.ts` fails the build
 * when any listed pair drops below its floor; `scripts/check-canvas-contrast.ts` prints the table.
 */

export type ContrastKind = "text" | "ui";

export interface CanvasPalette {
  bg: string;
  surface1: string;
  surface2: string;
  surface3: string;
  control: string;
  /** Pending edges and lineage connectors carry information, so they are UI, not decoration. */
  borderStrong: string;
  accent: string;
  text: { primary: string; secondary: string; tertiary: string };
  verdict: { verified: string; needsYou: string; failed: string; retired: string };
}

export interface ContrastRow {
  fg: string;
  fgName: string;
  bg: string;
  bgName: string;
  kind: ContrastKind;
  ratio: number;
  floor: number;
  pass: boolean;
}

export const TEXT_FLOOR = 4.5;
export const UI_FLOOR = 3;

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const m = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Expected #rrggbb, got ${hex}`);
  const [r, g, b] = [m[1]!, m[2]!, m[3]!].map((h) => channel(Number.parseInt(h, 16)));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Every foreground/background pair the canvas actually draws, with its WCAG floor. */
export function canvasContrastPairs(p: CanvasPalette): Omit<ContrastRow, "ratio" | "pass">[] {
  const surfaces: Array<[string, string]> = [
    ["bg", p.bg],
    ["surface1", p.surface1],
    ["surface2", p.surface2],
    ["surface3", p.surface3],
  ];
  const text: Array<[string, string]> = [
    ["text.primary", p.text.primary],
    ["text.secondary", p.text.secondary],
    ["text.tertiary", p.text.tertiary],
  ];
  const ui: Array<[string, string]> = [
    ["accent", p.accent],
    ["control", p.control],
    ["border.strong", p.borderStrong],
    ["verdict.verified", p.verdict.verified],
    ["verdict.needsYou", p.verdict.needsYou],
    ["verdict.failed", p.verdict.failed],
    ["verdict.retired", p.verdict.retired],
  ];
  const rows: Omit<ContrastRow, "ratio" | "pass">[] = [];
  for (const [bgName, bg] of surfaces) {
    for (const [fgName, fg] of text) {
      rows.push({ fg, fgName, bg, bgName, kind: "text", floor: TEXT_FLOOR });
    }
    for (const [fgName, fg] of ui) {
      rows.push({ fg, fgName, bg, bgName, kind: "ui", floor: UI_FLOOR });
    }
  }
  // Text on the accent fill (the primary button label uses the darkest surface colour).
  rows.push({
    fg: p.bg,
    fgName: "bg (label on accent)",
    bg: p.accent,
    bgName: "accent",
    kind: "text",
    floor: TEXT_FLOOR,
  });
  return rows;
}

export function checkCanvasContrast(p: CanvasPalette): ContrastRow[] {
  return canvasContrastPairs(p).map((row) => {
    const ratio = Math.round(contrastRatio(row.fg, row.bg) * 100) / 100;
    return { ...row, ratio, pass: ratio >= row.floor };
  });
}
