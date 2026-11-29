/**
 * Band and end-card text is drawn whole, or the clip is refused (verdict #714 B1, NB1, NB2;
 * spec #589 §2.5, §2.6, §2.9). Every expected line here is rasterized from the bitmap font
 * alone (`glyphsFor`) from a literal string, never from `drawBand`, `bandLines` or `endCard`,
 * and compared with the exported GIF pixel for pixel, background included.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import {
  BAND_H,
  type BandFields,
  displayId,
  drawBand,
  RenderRefused,
  watermarkMask,
} from "../../src/watch/clip/band.ts";
import { clipMain } from "../../src/watch/clip/cli.ts";
import { glyphsFor } from "../../src/watch/clip/font.ts";
import { CLIP_BUDGET, exportMockPreview } from "../../src/watch/clip/mock-preview.ts";
import { decodeGif } from "./gif-decode.ts";
import { tempDir } from "./helpers.ts";
import { pngFrame, previewInput, RUN, recordedRun, verifiedRoot } from "./recorded-run.ts";

// Palette indices, as literals: band background, white, MOCK red, verified green, refuted salmon.
const BG = 0;
const WHITE = 1;
const RED = 2;
const GREEN = 3;
const SALMON = 4;

// The band's layout (§2.5), as literals: 5x7 glyphs at scale 2 with one blank column between
// them (a 12 px advance), a 4 px pad, an 18 px line pitch, three lines: 62 px. The end card's
// two fixed lines start 8 px from the left, 40 and 22 px above the band.
const SCALE = 2;
const ADVANCE = 12;
const PAD = 4;
const PITCH = 18;
const BAND = 62;
const GLYPH_ROWS = 14;
const CARD_X = 8;

const MOCK_LINE = "GATE MYCO.GATE/V1  MOCK · NOT EVIDENCE";
const NOT_A_GRADE = "GATE VERDICT · NOT A GRADE";

/**
 * Expect rows [top, top + 14) of `pixels` (`width` wide) to hold exactly `text` drawn from x =
 * `left` in `ink` on the band background, every glyph whole. `mask`, when given, is the content
 * watermark: a masked pixel is MOCK red whatever is under it.
 */
function expectText(
  pixels: Uint8Array,
  width: number,
  top: number,
  left: number,
  text: string,
  ink: number,
  label: string,
  mask?: Uint8Array,
): void {
  const glyphs = glyphsFor(text);
  if (glyphs === null) throw new Error(`outside the font: ${text}`);
  const want = new Uint8Array(width * GLYPH_ROWS).fill(BG);
  glyphs.forEach((bits, k) => {
    const x = left + k * ADVANCE;
    expect(x + 5 * SCALE, `${label}: "${text}" fits ${width} px`).toBeLessThanOrEqual(width);
    for (let gy = 0; gy < 7; gy += 1)
      for (let gx = 0; gx < 5; gx += 1)
        if (bits[gy * 5 + gx])
          for (let dy = 0; dy < SCALE; dy += 1)
            for (let dx = 0; dx < SCALE; dx += 1)
              want[(gy * SCALE + dy) * width + x + gx * SCALE + dx] = ink;
  });
  if (mask !== undefined)
    for (let i = 0; i < want.length; i += 1) if (mask[top * width + i] === 1) want[i] = RED;
  const got = pixels.subarray(top * width, (top + GLYPH_ROWS) * width);
  let wrong = -1;
  for (let i = 0; i < want.length; i += 1)
    if (got[i] !== want[i]) {
      wrong = i;
      break;
    }
  const where = wrong < 0 ? "" : ` (x ${wrong % width}, row ${Math.floor(wrong / width)})`;
  expect(wrong, `${label}: "${text}" first wrong pixel${where}`).toBe(-1);
}

/** Expect the band of one decoded frame to hold exactly these three lines. */
function expectBand(
  pixels: Uint8Array,
  width: number,
  contentH: number,
  lines: readonly [string, string, number],
  label: string,
): void {
  const [l1, l2, ink2] = lines;
  expectText(pixels, width, contentH + PAD, PAD, l1, WHITE, `${label} line 1`);
  expectText(pixels, width, contentH + PAD + PITCH, PAD, l2, ink2, `${label} line 2`);
  expectText(pixels, width, contentH + PAD + 2 * PITCH, PAD, MOCK_LINE, RED, `${label} line 3`);
}

/** The band form of an id hashed for display (§2.5 F1): `H-` and 12 upper-case hex digits. */
function hashedForm(value: string): string {
  const hex = createHash("sha256").update(`myco.clip/1/text\u0000${value}`).digest("hex");
  return `H-${hex.slice(0, 12).toUpperCase()}`;
}

describe("no allowed width drops MOCK · NOT EVIDENCE (verdict #714 B1)", () => {
  it("every width from 462 to 960: band line 3 and the end card's two lines are whole on every frame", async () => {
    // 462 px = the end card's MOCK line, 38 glyphs from x = 8: 8 + (38 * 6 - 1) * 2.
    expect([CLIP_BUDGET.minWidth, CLIP_BUDGET.maxWidth]).toEqual([462, 960]);
    expect(BAND_H).toBe(BAND);
    // A short, wide source keeps every frame small (content 72 to 150 px high).
    const rec = await recordedRun(undefined, RUN, (i) => pngFrame(i, 64, 10));
    for (let width = CLIP_BUDGET.minWidth; width <= CLIP_BUDGET.maxWidth; width += 1) {
      const preview = exportMockPreview({ ...previewInput(rec, 0, 0), width });
      if (!preview.ok) throw new Error(`width ${width}: ${preview.code}`);
      const gif = decodeGif(preview.gif);
      expect(gif.width).toBe(width);
      expect(gif.frames).toHaveLength(2); // the frame and the end card
      const contentH = gif.height - BAND;
      // Line 2 drops reason codes it has no room for, and says so with "...".
      const line2 =
        width >= 548
          ? "CALL 1 REFUTED ORACLE_FAIL CLAIM_RECORDED"
          : "CALL 1 REFUTED ORACLE_FAIL ...";
      for (const [i, frame] of gif.frames.entries())
        expectBand(
          frame.pixels,
          width,
          contentH,
          ["RUN RUN-R  TASK DF-S02  FRAME 1/4", line2, SALMON],
          `${width} px frame ${i}`,
        );
      const card = (gif.frames[1] as { pixels: Uint8Array }).pixels;
      const mask = watermarkMask(width, contentH);
      expectText(card, width, contentH - 40, CARD_X, NOT_A_GRADE, WHITE, `${width} px card`, mask);
      expectText(card, width, contentH - 22, CARD_X, MOCK_LINE, RED, `${width} px card`, mask);
    }
  }, 300_000);

  it("under 462 px the clip is refused with CLIP_BUDGET before any frame is read; the CLI too", async () => {
    // From the font alone: the fixed lines' right edges at scale 2.
    const right = (text: string, left: number) =>
      left + ((glyphsFor(text)?.length ?? 0) * 6 - 1) * SCALE;
    expect(right(MOCK_LINE, PAD)).toBe(458); // band line 3
    expect(right(MOCK_LINE, CARD_X)).toBe(462); // the end card's MOCK line
    expect(right(NOT_A_GRADE, CARD_X)).toBe(318);
    const rec = await recordedRun();
    let reads = 0;
    const input = previewInput(rec, 0, 3);
    const counted = {
      ...input,
      frame: (i: number) => {
        reads += 1;
        return input.frame(i);
      },
    };
    for (const width of [461, 460, 458, 457, 300, 160, 16, 1])
      expect(exportMockPreview({ ...counted, width }), `${width} px`).toEqual({
        ok: false,
        code: "CLIP_BUDGET",
      });
    expect(reads).toBe(0);
    expect(exportMockPreview({ ...previewInput(rec, 0, 3), width: 462 }).ok).toBe(true);
    // Through the CLI: --width 160 (round 1's least width) and 461 are refused, nothing written.
    const outDir = tempDir("myco-clip-width-out-");
    for (const width of ["160", "461"]) {
      let out = "";
      const io = {
        stdout: new Writable({
          write(chunk, _e, done) {
            out += String(chunk);
            done();
          },
        }),
        stderr: new Writable({ write: (_c, _e, done) => done() }),
      };
      const args = ["export", "--run", RUN, "--task", "df-s02", "--from", "0", "--to", "3"];
      const files = ["--decision-log", rec.log, "--frames", rec.root];
      const rest = ["--out", join(outDir, "c.gif"), "--width", width, "--json"];
      expect(clipMain([...args, ...files, ...rest], io), width).toBe(1);
      expect(JSON.parse(out), width).toEqual({ ok: false, code: "CLIP_BUDGET" });
    }
    expect(readdirSync(outDir)).toEqual([]);
  });

  it("a content area too short for the end card's lines (under 58 px) is refused with CLIP_BUDGET", async () => {
    expect(CLIP_BUDGET.minContentHeight).toBe(58);
    // 64x7 frames: 462 px wide gives 51 px of content; 960 px gives 105.
    const short = await recordedRun(undefined, RUN, (i) => pngFrame(i, 64, 7));
    expect(exportMockPreview({ ...previewInput(short, 0, 1), width: 462 })).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
    const wide = exportMockPreview({ ...previewInput(short, 0, 1), width: 960 });
    if (!wide.ok) throw new Error(wide.code);
    const gif = decodeGif(wide.gif);
    const contentH = gif.height - BAND;
    expect(contentH).toBe(105);
    const card = (gif.frames.at(-1) as { pixels: Uint8Array }).pixels;
    const mask = watermarkMask(960, contentH);
    expectText(card, 960, contentH - 40, CARD_X, NOT_A_GRADE, WHITE, "960 px card", mask);
    expectText(card, 960, contentH - 22, CARD_X, MOCK_LINE, RED, "960 px card", mask);
    // A one-row source (verdict #714 NB10) leaves 1 px of content: refused, not drawn.
    const flat = await recordedRun(undefined, RUN, (i) => pngFrame(i, 1440, 1));
    expect(exportMockPreview(previewInput(flat, 0, 0))).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
  });

  it("text that does not fit is refused, never cut: drawBand throws and leaves only background", () => {
    const fields: BandFields = {
      // A long closed id, as written: line 1 runs past 720 px.
      run: displayId(`run-${"a".repeat(80)}`, SHAPES_ONLY),
      task: displayId("df-s02", SHAPES_ONLY),
      frame: 0,
      frames: 4,
      decision: null,
    };
    const width = 720;
    const px = new Uint8Array(width * BAND_H).fill(9);
    expect(() => drawBand(px, width, 0, fields)).toThrow(RenderRefused);
    expect(px.every((v) => v === BG)).toBe(true);
  });
});

describe("the band's text, pinned by literals (verdict #714 NB1)", () => {
  it("a refuted run: lines 1 and 2 on every frame and the end card", async () => {
    const rec = await recordedRun();
    const preview = exportMockPreview(previewInput(rec, 0, 3));
    if (!preview.ok) throw new Error(preview.code);
    const gif = decodeGif(preview.gif);
    const contentH = gif.height - BAND;
    const call1 = "CALL 1 REFUTED ORACLE_FAIL CLAIM_RECORDED";
    const call2 = "CALL 2 REFUTED ORACLE_FAIL CLAIM_RECORDED";
    const want: readonly [string, string, number][] = [
      ["RUN RUN-R  TASK DF-S02  FRAME 1/4", call1, SALMON],
      ["RUN RUN-R  TASK DF-S02  FRAME 2/4", call1, SALMON],
      ["RUN RUN-R  TASK DF-S02  FRAME 3/4", call2, SALMON],
      ["RUN RUN-R  TASK DF-S02  FRAME 4/4", call2, SALMON],
      ["RUN RUN-R  TASK DF-S02  FRAME 4/4", call2, SALMON], // the end card
    ];
    expect(gif.frames).toHaveLength(want.length);
    gif.frames.forEach((frame, i) => {
      expectBand(frame.pixels, gif.width, contentH, want[i] as [string, string, number], `${i}`);
    });
  });

  it("a verified run: lines 1 and 2 on every frame and the end card", async () => {
    const rec = await recordedRun(undefined, RUN, undefined, verifiedRoot());
    const input = previewInput(rec, 0, 3);
    if (!input.join.joined) throw new Error("no join");
    expect(input.join.decisions.map((d) => [d.call, d.verdict, d.reasonCodes])).toEqual([
      [1, "verified", ["ORACLE_PASS", "CLAIM_RECORDED"]],
      [2, "verified", ["ORACLE_PASS", "CLAIM_RECORDED"]],
    ]);
    const preview = exportMockPreview(input);
    if (!preview.ok) throw new Error(preview.code);
    const gif = decodeGif(preview.gif);
    const contentH = gif.height - BAND;
    const call1 = "CALL 1 VERIFIED ORACLE_PASS CLAIM_RECORDED";
    const call2 = "CALL 2 VERIFIED ORACLE_PASS CLAIM_RECORDED";
    const want: readonly [string, string, number][] = [
      ["RUN RUN-R  TASK DF-S02  FRAME 1/4", call1, GREEN],
      ["RUN RUN-R  TASK DF-S02  FRAME 2/4", call1, GREEN],
      ["RUN RUN-R  TASK DF-S02  FRAME 3/4", call2, GREEN],
      ["RUN RUN-R  TASK DF-S02  FRAME 4/4", call2, GREEN],
      ["RUN RUN-R  TASK DF-S02  FRAME 4/4", call2, GREEN], // the end card
    ];
    expect(gif.frames).toHaveLength(want.length);
    gif.frames.forEach((frame, i) => {
      expectBand(frame.pixels, gif.width, contentH, want[i] as [string, string, number], `${i}`);
    });
  });
});

describe("a long id is never cut from line 1 (verdict #714 NB2)", () => {
  // Two closed ids of 100 characters that share their first 90.
  const prefix = `run-${"x".repeat(86)}`;
  const longA = `${prefix}-aaaaaaaa`;
  const longB = `${prefix}-bbbbbbbb`;

  it("a run id too long for line 1 is drawn in its H- form; two that share a prefix still differ", async () => {
    expect(longA).toHaveLength(99);
    for (const [id, other] of [
      [longA, longB],
      [longB, longA],
    ] as const) {
      const rec = await recordedRun(undefined, id);
      const preview = exportMockPreview(previewInput(rec, 0, 3));
      if (!preview.ok) throw new Error(preview.code);
      const gif = decodeGif(preview.gif);
      const contentH = gif.height - BAND;
      const line1 = `RUN ${hashedForm(id)}  TASK DF-S02  FRAME 1/4`;
      expect(line1).not.toContain(hashedForm(other));
      expectText(
        (gif.frames[0] as { pixels: Uint8Array }).pixels,
        gif.width,
        contentH + PAD,
        PAD,
        line1,
        WHITE,
        id.slice(-8),
      );
    }
  });

  it("a short id stays as written; a line 1 that fits only by cutting is refused (CLIP_BUDGET)", async () => {
    const short = await recordedRun();
    const ok = exportMockPreview({ ...previewInput(short, 0, 0), width: 462 });
    if (!ok.ok) throw new Error(ok.code);
    const okGif = decodeGif(ok.gif);
    const okFrame = (okGif.frames[0] as { pixels: Uint8Array }).pixels;
    const okLine1 = "RUN RUN-R  TASK DF-S02  FRAME 1/4";
    expectText(okFrame, 462, okGif.height - BAND + PAD, PAD, okLine1, WHITE, "short id");
    // `RUN H-<12>  TASK DF-S02  FRAME 4/4` is 42 glyphs, 506 px: too wide for 462 px.
    const rec = await recordedRun(undefined, longA);
    let reads = 0;
    const input = previewInput(rec, 0, 3);
    const counted = {
      ...input,
      frame: (i: number) => {
        reads += 1;
        return input.frame(i);
      },
    };
    expect(exportMockPreview({ ...counted, width: 462 })).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
    expect(reads).toBe(0);
    expect(exportMockPreview({ ...counted, width: 506 }).ok).toBe(true);
  });
});
