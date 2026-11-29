/**
 * Clip GIF encoder (spec #589 §2.7 encoder output; issue #666) and the mock preview's refusals.
 * Structure is checked by an independent reader (gif-decode.ts) and by Chromium. The postable
 * budget (RS-15) is `clip-budget.test.ts`.
 */

import { type Browser, chromium } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PALETTE } from "../../src/watch/clip/band.ts";
import { encodeGif, GifWriter, lzwEncode } from "../../src/watch/clip/gif.ts";
import { exportMockPreview } from "../../src/watch/clip/mock-preview.ts";
import { decodeGif } from "./gif-decode.ts";
import { OWN, previewInput, recordedRun } from "./recorded-run.ts";

function noise(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i += 1) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = s % 251;
  }
  return out;
}

describe("GIF encoder (§2.7)", () => {
  it("round-trips through an independent reader, including LZW table resets", () => {
    const width = 97;
    const height = 61;
    const frames = [
      { pixels: noise(width * height, 1), delayCs: 10 },
      { pixels: new Uint8Array(width * height).fill(7), delayCs: 250 },
      { pixels: noise(width * height, 2), delayCs: 33 },
    ];
    const gif = decodeGif(encodeGif(width, height, PALETTE, frames));
    expect([gif.width, gif.height, gif.loops]).toEqual([width, height, 0]);
    expect(Buffer.from(gif.palette).equals(Buffer.from(PALETTE))).toBe(true);
    gif.frames.forEach((frame, i) => {
      expect(frame.delayCs).toBe(frames[i]?.delayCs);
      expect(Buffer.from(frame.pixels).equals(Buffer.from(frames[i]?.pixels ?? []))).toBe(true);
    });
    // Noise this large overflows the 4096-entry table at least once.
    expect(lzwEncode(noise(width * height, 1)).length).toBeGreaterThan(4096);
  });

  it("a capped writer refuses the first frame that would cross the cap, and adds nothing", () => {
    const frame = { pixels: noise(64 * 64, 5), delayCs: 10 };
    const full = encodeGif(64, 64, PALETTE, [frame, frame]).length;
    const writer = new GifWriter(64, 64, PALETTE, full - 1);
    expect(writer.add(frame)).toBe(true);
    expect(writer.add(frame)).toBe(false);
    const out = writer.finish();
    expect(decodeGif(out).frames).toHaveLength(1);
    expect(out.length).toBeLessThan(full);
    expect(new GifWriter(64, 64, PALETTE, full).add(frame)).toBe(true);
  });

  it("is deterministic: the same frames give the same bytes", () => {
    const frames = [{ pixels: noise(40 * 30, 9), delayCs: 20 }];
    expect(encodeGif(40, 30, PALETTE, frames).equals(encodeGif(40, 30, PALETTE, frames))).toBe(
      true,
    );
  });

  it("carries no comment, plain-text or extra application extension and nothing after the trailer", () => {
    const bytes = encodeGif(8, 8, PALETTE, [{ pixels: noise(64, 3), delayCs: 10 }]);
    expect(bytes.subarray(0, 6).toString("latin1")).toBe("GIF89a");
    expect(bytes.at(-1)).toBe(0x3b);
    expect(() => decodeGif(bytes)).not.toThrow();
    expect(bytes.includes(Buffer.from([0x21, 0xfe]))).toBe(false);
    expect(bytes.includes(Buffer.from([0x21, 0x01]))).toBe(false);
    expect(() => decodeGif(Buffer.concat([bytes, Buffer.from([0])]))).toThrow(/after the trailer/);
  });
});

describe("Chromium decodes the exported preview (independent decoder)", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it("the first frame's pixels in Chromium equal the palette colours of the decoded indices", async () => {
    const rec = await recordedRun();
    const preview = exportMockPreview(previewInput(rec, 0, 1));
    if (!preview.ok) throw new Error(preview.code);
    const decoded = decodeGif(preview.gif);
    const page = await browser.newPage();
    const data = `data:image/gif;base64,${preview.gif.toString("base64")}`;
    const pixels = (await page.evaluate(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(data)};
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      return [c.width, c.height, Array.from(g.getImageData(0, 0, c.width, c.height).data)];
    })()`)) as [number, number, number[]];
    await page.close();
    expect([pixels[0], pixels[1]]).toEqual([decoded.width, decoded.height]);
    const first = decoded.frames[0]?.pixels as Uint8Array;
    let mismatches = 0;
    for (let p = 0; p < first.length; p += 1) {
      const idx = first[p] as number;
      for (let c = 0; c < 3; c += 1)
        if (pixels[2][p * 4 + c] !== decoded.palette[idx * 3 + c]) mismatches += 1;
    }
    expect(mismatches).toBe(0);
  }, 60_000);
});

describe("mock preview refusals", () => {
  it("refuses an invalid join (CLIP_TIMELINE), an out-of-range span (CLIP_FRAMES) and a bad frame", async () => {
    const rec = await recordedRun();
    const input = previewInput(rec, 0, 1);
    expect(exportMockPreview({ ...input, join: { joined: false, code: "TL_LOG_PREFIX" } })).toEqual(
      {
        ok: false,
        code: "CLIP_TIMELINE",
      },
    );
    expect(exportMockPreview(previewInput(rec, 2, 9))).toEqual({ ok: false, code: "CLIP_FRAMES" });
    expect(exportMockPreview(previewInput(rec, 3, 2))).toEqual({ ok: false, code: "CLIP_FRAMES" });
    expect(exportMockPreview({ ...input, frame: () => null })).toEqual({
      ok: false,
      code: "CLIP_FRAME_REFUSED",
    });
    const svg = {
      bytes: Buffer.from("<svg/>"),
      contentType: "image/svg+xml",
      provenance: "rendered" as const,
    };
    expect(exportMockPreview({ ...input, frame: () => svg })).toEqual({
      ok: false,
      code: "CLIP_FRAME_REFUSED",
    });
    // A decision before the first frame has no frame to stand on.
    const early = await recordedRun([{ call: OWN }, { frame: "a" }, { frame: "b" }]);
    expect(exportMockPreview(previewInput(early, 0, 1))).toEqual({
      ok: false,
      code: "CLIP_TIMELINE",
    });
  });
});
