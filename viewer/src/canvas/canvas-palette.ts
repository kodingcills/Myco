import tokens from "../../../docs/design/tokens.json";

/**
 * Canvas palette: every colour the canvas draws comes from `color.canvas` (issue 1111 colour
 * redo), reshaped to the names the renderer already uses. Verdict colours are accents only:
 * dots, 2px rules, glyphs and small fills, never a full card background.
 */
const cc = tokens.color.canvas;
export const canvasColor = {
  bg: {
    canvas: cc.bg,
    gridDot: cc.gridDot,
    surface1: cc.surface1,
    surface2: cc.surface2,
    surface3: cc.surface3,
  },
  border: cc.border,
  text: cc.text,
  control: cc.control,
  accent: cc.accent,
  /** Selection and keyboard focus use the one accent. */
  focus: cc.accent,
  verdict: {
    verified: { fg: cc.verdict.verified },
    needsYou: { fg: cc.verdict.needsYou },
    failed: { fg: cc.verdict.failed, fill: cc.verdict.failedFill },
    retired: { fg: cc.verdict.retired },
  },
} as const;

/** General Sans with a system sans fallback: the only family on the canvas. */
export const CANVAS_FONT_FAMILY = tokens.font.family.canvas;

/**
 * General Sans is served by Fontshare under the ITF Free Font License. Its redistribution terms
 * could not be confirmed, so no font file is committed: the canvas links Fontshare's official
 * stylesheet when the browser is online, and falls back to the system sans offline.
 */
export const GENERAL_SANS_CSS_URL =
  "https://api.fontshare.com/v2/css?f[]=general-sans@400,500,600&display=swap";

/** Adds the Fontshare stylesheet once, only when online. Returns true if a link was added. */
export function ensureGeneralSansStylesheet(doc: Document = document): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (doc.querySelector("link[data-general-sans]")) return false;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = GENERAL_SANS_CSS_URL;
  link.dataset.generalSans = "true";
  doc.head.appendChild(link);
  return true;
}
