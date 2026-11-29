/**
 * Screen variation (#903, desktop-agent gap 3 of 6): the axes a real machine's screen varies
 * on, their levels, the covering design of variants worth running, and the harness
 * parameters a Linux desktop needs to realise each variant. Spec:
 * `docs/product/screen-variation.md`.
 *
 * This module is pure data and arithmetic: it starts nothing, applies nothing and imports no
 * gate, grader or task code (`test/desktops/import-boundary.test.ts`). The grader reads the
 * saved document, never the screen, so a variant can change what the agent sees and never
 * what the grader is given.
 *
 * Axes and levels. Level 0 of every axis is the default: the configuration the Linux fleet
 * runs today (Xvfb `1280x800x24`, 96 dpi, the stock light theme, `en-US`). A variant is one
 * level per axis.
 *
 * Covering design: not the full product (4 x 4 x 3 x 4 = 192 variants) but a strength-2
 * covering array of 16 variants in which every pair of levels of every two axes appears at
 * least once, so any effect of one axis, or of two axes together, has a variant that shows it.
 * It is built from the orthogonal array OA(16, 4, 4, 2) over GF(4): rows (a, b) for a, b in
 * GF(4), columns a, b, a + b, a + 2b. The theme axis has 3 levels, so its column's level 3 is
 * folded onto level 0 (folding keeps every pair covered). Row (0, 0) is the default variant,
 * so the default is one of the 16 and every other variant is compared against it.
 */

export const SCREEN_VARIANT_SCHEMA = "myco.desktops.screen-variant/1" as const;

export const RESOLUTIONS = ["1280x800", "1366x768", "1920x1080", "2560x1440"] as const;
export const DPI_SCALES = [100, 125, 150, 200] as const;
export const THEMES = ["light", "dark", "high-contrast"] as const;
export const LANGUAGES = ["en-US", "de-DE", "ja-JP", "ar-SA"] as const;

export type Resolution = (typeof RESOLUTIONS)[number];
export type DpiScale = (typeof DPI_SCALES)[number];
export type Theme = (typeof THEMES)[number];
export type Language = (typeof LANGUAGES)[number];

/** One level per axis. Every desktop states the variant it runs under. */
export interface ScreenVariant {
  readonly resolution: Resolution;
  readonly dpiScale: DpiScale;
  readonly theme: Theme;
  readonly language: Language;
}

export const SCREEN_AXES = {
  resolution: RESOLUTIONS,
  dpiScale: DPI_SCALES,
  theme: THEMES,
  language: LANGUAGES,
} as const;

export type ScreenAxis = keyof typeof SCREEN_AXES;
export const AXIS_NAMES: readonly ScreenAxis[] = ["resolution", "dpiScale", "theme", "language"];

/** Level 0 of every axis: what the Linux fleet runs today. */
export const DEFAULT_SCREEN_VARIANT: ScreenVariant = Object.freeze({
  resolution: RESOLUTIONS[0],
  dpiScale: DPI_SCALES[0],
  theme: THEMES[0],
  language: LANGUAGES[0],
});

/** Code-only failure: the message is the code, never the offending value. */
export class ScreenVariantError extends Error {
  readonly code: "SCREEN_VARIANT_INVALID";
  constructor() {
    super("SCREEN_VARIANT_INVALID");
    this.name = "ScreenVariantError";
    this.code = "SCREEN_VARIANT_INVALID";
  }
}

/**
 * Validate a variant: an object with exactly the four axes, each at one of its levels.
 * Returns a fresh frozen copy so a caller cannot change it after the check.
 */
export function checkScreenVariant(value: unknown): ScreenVariant {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ScreenVariantError();
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== [...AXIS_NAMES].sort().join(",")) throw new ScreenVariantError();
  for (const axis of AXIS_NAMES) {
    if (!(SCREEN_AXES[axis] as readonly unknown[]).includes(record[axis])) {
      throw new ScreenVariantError();
    }
  }
  return Object.freeze({
    resolution: record.resolution as Resolution,
    dpiScale: record.dpiScale as DpiScale,
    theme: record.theme as Theme,
    language: record.language as Language,
  });
}

/** A stable, readable id, e.g. `r1280x800-s100-light-en-US`. */
export function screenVariantId(variant: ScreenVariant): string {
  const v = checkScreenVariant(variant);
  return `r${v.resolution}-s${v.dpiScale}-${v.theme}-${v.language}`;
}

export function isDefaultScreenVariant(variant: ScreenVariant): boolean {
  return screenVariantId(variant) === screenVariantId(DEFAULT_SCREEN_VARIANT);
}

/** The covering design's id, bound into every variation plan. */
export const COVERING_DESIGN_ID = "pairwise-oa16-gf4" as const;

// GF(4) = {0, 1, x, x + 1} as 0..3 with x^2 = x + 1: addition is XOR.
const GF4_MUL: readonly (readonly number[])[] = [
  [0, 0, 0, 0],
  [0, 1, 2, 3],
  [0, 2, 3, 1],
  [0, 3, 1, 2],
];

/** The 16 variants of the covering design, in row order; row 0 is the default. */
export function coveringDesign(): ScreenVariant[] {
  const rows: ScreenVariant[] = [];
  for (let a = 0; a < 4; a += 1) {
    for (let b = 0; b < 4; b += 1) {
      const themeColumn = a ^ b;
      const languageColumn = a ^ (GF4_MUL[2] as readonly number[])[b]!;
      rows.push(
        Object.freeze({
          resolution: RESOLUTIONS[a]!,
          dpiScale: DPI_SCALES[b]!,
          theme: THEMES[themeColumn % THEMES.length]!,
          language: LANGUAGES[languageColumn]!,
        }),
      );
    }
  }
  return rows;
}

/** Every (axis, level, axis, level) pair the variants leave uncovered; empty for a covering design. */
export function uncoveredPairs(variants: readonly ScreenVariant[]): string[] {
  const missing: string[] = [];
  for (let i = 0; i < AXIS_NAMES.length; i += 1) {
    for (let j = i + 1; j < AXIS_NAMES.length; j += 1) {
      const x = AXIS_NAMES[i] as ScreenAxis;
      const y = AXIS_NAMES[j] as ScreenAxis;
      for (const lx of SCREEN_AXES[x]) {
        for (const ly of SCREEN_AXES[y]) {
          if (!variants.some((v) => v[x] === lx && v[y] === ly)) {
            missing.push(`${x}=${String(lx)}|${y}=${String(ly)}`);
          }
        }
      }
    }
  }
  return missing;
}

/**
 * What a display-capable Linux desktop sets to realise a variant. A backend that applies a
 * variant must apply all of it; one that cannot reports so and refuses any non-default
 * variant (`DesktopBackend.appliesScreen`).
 *  - resolution: the Xvfb screen `WxHx24`;
 *  - DPI scaling: Xvfb `-dpi` and the `Xft.dpi` resource, 96 x scale / 100;
 *  - theme: `GTK_THEME` (LibreOffice's GTK VCL plug-in follows it, high contrast included);
 *  - language: `LANG`, `LC_ALL` and `LANGUAGE` (UI language and formatting locale together,
 *    as on a real machine set to that language).
 */
export interface LinuxScreenParams {
  readonly xvfbScreen: string;
  readonly dpi: number;
  readonly xvfbArgs: readonly string[];
  readonly xresources: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export const GTK_THEMES: Readonly<Record<Theme, string>> = {
  light: "Adwaita",
  dark: "Adwaita:dark",
  "high-contrast": "HighContrast",
};

export function linuxScreenParams(variant: ScreenVariant): LinuxScreenParams {
  const v = checkScreenVariant(variant);
  const xvfbScreen = `${v.resolution}x24`;
  const dpi = (96 * v.dpiScale) / 100;
  const posix = `${v.language.replace("-", "_")}.UTF-8`;
  return {
    xvfbScreen,
    dpi,
    xvfbArgs: ["-screen", "0", xvfbScreen, "-dpi", String(dpi)],
    xresources: [`Xft.dpi: ${dpi}`],
    env: {
      GTK_THEME: GTK_THEMES[v.theme],
      LANG: posix,
      LC_ALL: posix,
      LANGUAGE: v.language.replace("-", "_"),
    },
  };
}
