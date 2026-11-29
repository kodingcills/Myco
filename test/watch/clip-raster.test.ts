/**
 * The demo-frame rasterizer of the mock preview (spec #589 §2.6, build PR B5; issue #666): it
 * reads exactly the SVG subset `render-frame.ts` writes and refuses anything else, so a frame
 * the clip draws is always one this process drew, never a parsed foreign document.
 */
import { describe, expect, it } from "vitest";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import { exportMockPreview } from "../../src/watch/clip/mock-preview.ts";
import { MAX_SVG_SIDE, rasterizeRenderedSvg } from "../../src/watch/clip/svg-raster.ts";
import { gridFrameSvg, todoFrameSvg } from "../../src/watch/render-frame.ts";
import { FAKE_ABS_PATH, MARKER } from "./helpers.ts";
import { previewInput, recordedRun } from "./recorded-run.ts";

const observation = {
  stateVersion: 3,
  entryText: "buy milk & eggs <now>",
  listRows: ["first 'item'", 'second "item"', "third · item…"],
  statusText: "Saved 3 items",
};
const grid = {
  stateVersion: 1,
  nodes: [
    { id: "A1", role: "cell", value: "Item" },
    { id: "B1", role: "cell", value: "Qty" },
    { id: "A2", role: "cell", value: "apples" },
    { id: "B2", role: "cell", value: "12" },
  ],
} as unknown as Parameters<typeof gridFrameSvg>[0];

function pixel(img: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const o = (y * img.width + x) * 4;
  return [img.data[o], img.data[o + 1], img.data[o + 2], img.data[o + 3]] as number[];
}

describe("demo frames rasterize (the renderer's own subset)", () => {
  it("the todo and grid frames rasterize at their own size, deterministically, colours in place", () => {
    const svg = Buffer.from(todoFrameSvg(observation, 7), "utf8");
    const img = rasterizeRenderedSvg(svg);
    if (img === null) throw new Error("refused");
    expect([img.width, img.height]).toEqual([440, 360]);
    expect(rasterizeRenderedSvg(svg)?.data).toEqual(img.data);
    expect(pixel(img, 2, 2)).toEqual([0x2b, 0x2f, 0x36, 255]); // background
    expect(pixel(img, 380, 70)).toEqual([0x4c, 0x6e, 0xf5, 255]); // the Add button
    expect(pixel(img, 26, 50)).toEqual([0x9a, 0xa3, 0xb2, 255]); // the entry box's stroke
    // Text is drawn: the title bar carries white glyph pixels.
    let white = 0;
    for (let x = 20; x < 200; x += 1)
      for (let y = 18; y < 32; y += 1) if (pixel(img, x, y)[0] === 255) white += 1;
    expect(white).toBeGreaterThan(40);
    const cells = rasterizeRenderedSvg(Buffer.from(gridFrameSvg(grid, 2), "utf8"));
    expect(cells?.width).toBe(440);
    expect(cells?.height).toBe(50 + 8 * 26 + 40);
  });

  it("different content gives different pixels", () => {
    const a = rasterizeRenderedSvg(Buffer.from(todoFrameSvg(observation, 1), "utf8"));
    const b = rasterizeRenderedSvg(
      Buffer.from(todoFrameSvg({ ...observation, entryText: "other" }, 1), "utf8"),
    );
    expect(Buffer.from(a?.data ?? []).equals(Buffer.from(b?.data ?? []))).toBe(false);
  });
});

describe("anything outside the subset refuses the whole frame (never skipped silently)", () => {
  const good = todoFrameSvg(observation, 1);
  const lines = good.split("\n");
  const withLine = (line: string) =>
    Buffer.from([...lines.slice(0, 3), line, ...lines.slice(3)].join("\n"), "utf8");
  const cases: [string, Buffer][] = [
    ["an image element", withLine(`<image href="file:///etc/passwd" width="9" height="9"/>`)],
    ["a script element", withLine("<script>alert(1)</script>")],
    ["a foreignObject", withLine("<foreignObject><p>x</p></foreignObject>")],
    ["a use element", withLine(`<use href="#a"/>`)],
    [
      "a style attribute",
      withLine(`<rect x="1" y="1" width="2" height="2" fill="#fff" style="x"/>`),
    ],
    [
      "an unknown attribute",
      withLine(`<rect x="1" y="1" width="2" height="2" fill="#fff" id="a"/>`),
    ],
    ["a namespaced attribute", withLine(`<text x="1" y="1" fill="#fff" xlink:href="x">a</text>`)],
    ["a URL fill", withLine(`<rect x="1" y="1" width="2" height="2" fill="url(#g)"/>`)],
    ["a named colour", withLine(`<rect x="1" y="1" width="2" height="2" fill="red"/>`)],
    [
      "a duplicated attribute",
      withLine(`<rect x="1" x="2" y="1" width="2" height="2" fill="#fff"/>`),
    ],
    ["an unknown entity", withLine(`<text x="1" y="9" fill="#fff">a&nbsp;b</text>`)],
    ["a numeric entity", withLine(`<text x="1" y="9" fill="#fff">a&#60;b</text>`)],
    ["a nested tag", withLine(`<text x="1" y="9" fill="#fff">a<tspan>b</tspan></text>`)],
    ["a non-numeric length", withLine(`<rect x="1" y="1" width="1e9" height="2" fill="#fff"/>`)],
    ["a skew transform", withLine(`<text x="1" y="9" fill="#fff" transform="skewX(9)">a</text>`)],
    ["a comment", withLine("<!-- x -->")],
    ["text between elements", withLine(MARKER)],
    ["a root with another width", Buffer.from(good.replace('width="440"', 'width="441"'), "utf8")],
    [
      "a root with an extra attribute",
      Buffer.from(good.replace("<svg ", '<svg onload="x" '), "utf8"),
    ],
    [
      "an oversized root",
      Buffer.from(
        good.replace(
          'width="440" height="360" viewBox="0 0 440 360"',
          `width="${MAX_SVG_SIDE + 1}" height="360" viewBox="0 0 ${MAX_SVG_SIDE + 1} 360"`,
        ),
        "utf8",
      ),
    ],
    ["bytes after </svg>", Buffer.from(`${good}<svg/>`, "utf8")],
    ["no closing </svg>", Buffer.from(good.replace("</svg>\n", ""), "utf8")],
    [
      "not UTF-8",
      Buffer.concat([
        Buffer.from(good.slice(0, 200), "utf8"),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(good.slice(200), "utf8"),
      ]),
    ],
    ["an empty document", Buffer.alloc(0)],
  ];
  for (const [name, bytes] of cases)
    it(name, () => {
      expect(rasterizeRenderedSvg(bytes)).toBeNull();
    });

  it("the preview refuses such a frame with CLIP_FRAME_REFUSED, and never renders a file SVG", async () => {
    const rec = await recordedRun();
    const input = previewInput(rec, 0, 1);
    const foreign = {
      bytes: withLine(`<image href="x" width="9" height="9"/>`),
      contentType: "image/svg+xml",
      provenance: "rendered" as const,
    };
    expect(exportMockPreview({ ...input, frame: () => foreign })).toEqual({
      ok: false,
      code: "CLIP_FRAME_REFUSED",
    });
    // An SVG that came from a file is never drawn, even the renderer's own bytes.
    const fileSvg = {
      bytes: Buffer.from(good, "utf8"),
      contentType: "image/svg+xml",
      provenance: "file" as const,
    };
    expect(exportMockPreview({ ...input, frame: () => fileSvg, guard: SHAPES_ONLY })).toEqual({
      ok: false,
      code: "CLIP_FRAME_REFUSED",
    });
    // A demo frame whose own text carries a host path (an agent can type one into the todo app)
    // is refused by the view's scan before it is read, as the live view refuses to serve it.
    const typed = {
      bytes: Buffer.from(todoFrameSvg({ ...observation, entryText: FAKE_ABS_PATH }, 1), "utf8"),
      contentType: "image/svg+xml",
      provenance: "rendered" as const,
    };
    expect(rasterizeRenderedSvg(typed.bytes)).not.toBeNull(); // the subset itself is fine
    expect(exportMockPreview({ ...input, frame: () => typed })).toEqual({
      ok: false,
      code: "CLIP_FRAME_REFUSED",
    });
    // The renderer's own bytes, served as rendered, are drawn.
    const own = {
      bytes: Buffer.from(good, "utf8"),
      contentType: "image/svg+xml",
      provenance: "rendered" as const,
    };
    expect(exportMockPreview({ ...input, frame: () => own }).ok).toBe(true);
  });
});
