/**
 * Clip export (spec #589 §2.6, build PR B5): rasterize a demo frame. The mock demo's frames are
 * SVG this process drew (`render-frame.ts`, provenance `rendered`); the mock preview needs their
 * pixels. This is a strict reader of exactly the subset `render-frame.ts` writes, not an SVG
 * renderer: one `<svg>` root with its fixed attributes, then only `<rect>` and `<text>` elements
 * with a closed attribute set, `#rgb`/`#rrggbb` colours and the five XML entities. Anything else
 * (another element or attribute, a URL, a style, a nested tag, an unknown entity) refuses the
 * whole frame (null, so the export refuses with CLIP_FRAME_REFUSED); nothing is skipped silently.
 *
 * Text is drawn with the clip's own bitmap font (`font.ts`), upper-cased; a character outside the
 * glyph set is left blank. A rotated `<text>` is the frame's own diagonal MOCK mark: it is not
 * drawn, because the clip burns its own watermark over every frame (`band.ts`). Pure; no I/O.
 */
import { GLYPH_H, GLYPH_W, glyphFor } from "./font.ts";
import type { Rgba } from "./png-decode.ts";

/** The largest demo frame accepted, per side (the renderer draws 440 to ~1000 px). */
export const MAX_SVG_SIDE = 2048;

const NUMBER = /^-?\d{1,5}(\.\d{1,3})?$/;
const COLOUR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const ROOT =
  /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d{1,4})" height="(\d{1,4})" viewBox="0 0 (\d{1,4}) (\d{1,4})" font-family="sans-serif" font-size="13">$/;
const ATTR = /\s+([a-z][a-z-]*)="([^"<>&]*)"/gy;

const RECT_ATTRS = new Set(["x", "y", "width", "height", "rx", "fill", "stroke", "fill-opacity"]);
const TEXT_ATTRS = new Set([
  "x",
  "y",
  "fill",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  "transform",
  "fill-opacity",
]);
const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

class Refused extends Error {}
const refuse = (): never => {
  throw new Refused();
};

function num(value: string | undefined, fallback?: number): number {
  if (value === undefined) {
    if (fallback === undefined) return refuse();
    return fallback;
  }
  if (!NUMBER.test(value)) return refuse();
  return Number(value);
}

function colour(value: string | undefined): [number, number, number] {
  const m = value === undefined ? null : COLOUR.exec(value);
  if (m === null) return refuse();
  const hex =
    (m[1] as string).length === 3 ? [...(m[1] as string)].map((c) => c + c).join("") : m[1];
  return [0, 2, 4].map((i) => Number.parseInt((hex as string).slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/** Parse ` name="value"` pairs that make up the whole of `text`; refuse anything else. */
function attrs(text: string, allowed: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  ATTR.lastIndex = 0;
  let at = 0;
  while (at < text.length) {
    ATTR.lastIndex = at;
    const m = ATTR.exec(text);
    if (m === null) return refuse();
    const [, name, value] = m as unknown as [string, string, string];
    if (!allowed.has(name) || out.has(name)) return refuse();
    out.set(name, value);
    at = ATTR.lastIndex;
  }
  return out;
}

function xmlText(text: string): string {
  if (/[<>]/.test(text)) return refuse();
  return text.replace(/&[a-z]*;?/g, (entity) => ENTITIES[entity] ?? refuse());
}

class Canvas {
  readonly data: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8Array(width * height * 4);
    for (let i = 3; i < this.data.length; i += 4) this.data[i] = 255;
  }
  /** Blend `rgb` at `alpha` over the pixel at (x, y), clipped to the canvas. */
  plot(x: number, y: number, rgb: readonly number[], alpha: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const o = (y * this.width + x) * 4;
    for (let c = 0; c < 3; c += 1) {
      const under = this.data[o + c] as number;
      this.data[o + c] = Math.round(under + ((rgb[c] as number) - under) * alpha);
    }
  }
  fill(x0: number, y0: number, w: number, h: number, rgb: readonly number[], alpha: number): void {
    const x1 = Math.min(this.width, Math.round(x0 + w));
    const y1 = Math.min(this.height, Math.round(y0 + h));
    for (let y = Math.max(0, Math.round(y0)); y < y1; y += 1)
      for (let x = Math.max(0, Math.round(x0)); x < x1; x += 1) this.plot(x, y, rgb, alpha);
  }
}

function drawRect(canvas: Canvas, a: Map<string, string>): void {
  const x = num(a.get("x"), 0);
  const y = num(a.get("y"), 0);
  const w = num(a.get("width"));
  const h = num(a.get("height"));
  if (a.has("rx")) num(a.get("rx"));
  const alpha = num(a.get("fill-opacity"), 1);
  if (w < 0 || h < 0 || alpha < 0 || alpha > 1) refuse();
  canvas.fill(x, y, w, h, colour(a.get("fill")), alpha);
  const stroke = a.get("stroke");
  if (stroke !== undefined) {
    const rgb = colour(stroke);
    canvas.fill(x, y, w, 1, rgb, 1);
    canvas.fill(x, y + h - 1, w, 1, rgb, 1);
    canvas.fill(x, y, 1, h, rgb, 1);
    canvas.fill(x + w - 1, y, 1, h, rgb, 1);
  }
}

function drawText(canvas: Canvas, a: Map<string, string>, raw: string): void {
  const text = xmlText(raw);
  const rgb = colour(a.get("fill"));
  const alpha = num(a.get("fill-opacity"), 1);
  const size = num(a.get("font-size"), 13);
  const weight = a.get("font-weight");
  if (weight !== undefined && !/^(bold|900)$/.test(weight)) refuse();
  const anchor = a.get("text-anchor");
  if (anchor !== undefined && anchor !== "middle") refuse();
  const baseline = a.get("dominant-baseline");
  if (baseline !== undefined && baseline !== "middle") refuse();
  const transform = a.get("transform");
  if (transform !== undefined) {
    if (!/^rotate\(-?\d{1,3} -?\d{1,5}(\.\d{1,3})? -?\d{1,5}(\.\d{1,3})?\)$/.test(transform))
      refuse();
    return; // the frame's own diagonal MOCK: the clip burns its own watermark instead
  }
  if (alpha < 0 || alpha > 1 || size <= 0) refuse();
  const scale = Math.max(1, Math.round(size / 13));
  const advance = (GLYPH_W + 1) * scale;
  const chars = [...text.toUpperCase()];
  let x = num(a.get("x"));
  if (anchor === "middle") x -= (chars.length * advance) / 2;
  let top = num(a.get("y")) - GLYPH_H * scale;
  if (baseline === "middle") top += (GLYPH_H * scale) / 2;
  const x0 = Math.round(x);
  const y0 = Math.round(top);
  chars.forEach((ch, i) => {
    const bits = glyphFor(ch);
    if (bits === null) return;
    for (let gy = 0; gy < GLYPH_H; gy += 1)
      for (let gx = 0; gx < GLYPH_W; gx += 1)
        if (bits[gy * GLYPH_W + gx])
          canvas.fill(x0 + i * advance + gx * scale, y0 + gy * scale, scale, scale, rgb, alpha);
  });
}

const ELEMENT =
  /<rect((?:\s+[a-z][a-z-]*="[^"<>&]*")*)\/>|<text((?:\s+[a-z][a-z-]*="[^"<>&]*")*)>([^<]*)<\/text>/y;

/** Rasterize one demo frame to RGBA, or null when it is not exactly the renderer's subset. */
export function rasterizeRenderedSvg(svg: Buffer): Rgba | null {
  try {
    const text = svg.toString("utf8");
    if (Buffer.byteLength(text, "utf8") !== svg.length) return null;
    const firstBreak = text.indexOf("\n");
    if (firstBreak < 0) return null;
    const root = ROOT.exec(text.slice(0, firstBreak));
    if (root === null) return null;
    const [, w, h, vw, vh] = root.map(Number) as [number, number, number, number, number];
    if (w !== vw || h !== vh || w < 1 || h < 1 || w > MAX_SVG_SIDE || h > MAX_SVG_SIDE) return null;
    const end = "</svg>\n";
    if (!text.endsWith(end)) return null;
    const body = text.slice(firstBreak + 1, text.length - end.length);
    const canvas = new Canvas(w, h);
    let at = 0;
    while (at < body.length) {
      if (body[at] === "\n") {
        at += 1;
        continue;
      }
      ELEMENT.lastIndex = at;
      const m = ELEMENT.exec(body);
      if (m === null) return null;
      if (m[1] !== undefined) drawRect(canvas, attrs(m[1], RECT_ATTRS));
      else drawText(canvas, attrs(m[2] ?? "", TEXT_ATTRS), m[3] ?? "");
      at = ELEMENT.lastIndex;
    }
    return { width: w, height: h, data: canvas.data };
  } catch {
    // Refused (outside the subset) or any parse failure: the frame is refused, never guessed.
    return null;
  }
}
