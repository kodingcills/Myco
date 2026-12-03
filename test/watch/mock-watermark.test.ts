/**
 * The MOCK watermark on every exported frame (spec #589 RS-08, build PR B5; issue #666): the
 * demo runs the spec names and recorded runs, each frame's band equal to its reference render,
 * the diagonal mark burned over the content, and no input that drops either.
 */
import { beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { compileIdentity, SHAPES_ONLY } from "../../src/proof/identity.ts";
import {
  BAND_H,
  BAND_SCALE,
  type BandFields,
  bandIds,
  bandLines,
  displayId,
  drawBand,
  INK,
  MOCK_LINE_3,
  MOCK_RED,
  MUTED_INK,
  REFUTED_INK,
  RESERVED,
  UNCERTAIN_INK,
  VERIFIED_INK,
  watermarkMask,
} from "../../src/watch/clip/band.ts";
import { glyphsFor } from "../../src/watch/clip/font.ts";
import {
  exportMockPreview,
  type MockPreview,
  type MockPreviewInput,
} from "../../src/watch/clip/mock-preview.ts";
import type { JoinedDecision } from "../../src/watch/timeline.ts";
import { type DemoRunClip, demoInput, multiStepDemoRun, todoDemoRun } from "./demo-clip.ts";
import { decodeGif } from "./gif-decode.ts";
import { OWN, previewInput, RUN, recordedRun, TASK } from "./recorded-run.ts";

/** The band a frame must carry: drawn by the reference renderer from the expected fields. */
function referenceBand(width: number, contentH: number, fields: BandFields): Buffer {
  const px = new Uint8Array(width * (contentH + BAND_H));
  drawBand(px, width, contentH, fields);
  return Buffer.from(px.subarray(width * contentH));
}

/** Pixels `text` sets in the band font at the band's scale, counted from the glyphs alone. */
function inkOf(text: string): number {
  const glyphs = glyphsFor(text);
  if (glyphs === null) throw new Error(`outside the font: ${text}`);
  return glyphs.reduce((n, g) => n + g.filter(Boolean).length, 0) * BAND_SCALE * BAND_SCALE;
}

/**
 * Independent of `drawBand`: the band holds exactly the ink of its three lines, in their
 * colours (white line 1, the verdict's colour or muted line 2, MOCK red line 3).
 */
function expectBandInk(band: Uint8Array, width: number, fields: BandFields, label: string): void {
  const count = (index: number) => band.reduce((n, v) => n + (v === index ? 1 : 0), 0);
  const [l1, l2, l3] = bandLines(fields, width);
  expect(count(MOCK_RED), `${label}: MOCK line ink`).toBe(inkOf(l3));
  expect(count(INK), `${label}: line 1 ink`).toBe(inkOf(l1));
  const ink =
    fields.decision === null
      ? MUTED_INK
      : { verified: VERIFIED_INK, refuted: REFUTED_INK, uncertain: UNCERTAIN_INK }[
          fields.decision.verdict
        ];
  expect(count(ink), `${label}: line 2 ink`).toBe(inkOf(l2));
  expect(l3).toBe("GATE MYCO.GATE/V1  MOCK · NOT EVIDENCE");
}

/**
 * Check every frame of a demo run's full-span preview: watermark pixels set, band equal to its
 * reference render with `expected(f)` as the decision, line 3 the MOCK line, and content drawn.
 */
function checkDemoPreview(run: DemoRunClip, expected: (f: number) => JoinedDecision | null): void {
  if (!run.join.joined) throw new Error(`${run.runId} did not join`);
  const total = run.join.frames.length;
  expect(total, run.runId).toBeGreaterThan(1);
  const preview = exportMockPreview(demoInput(run, 0, total - 1));
  if (!preview.ok) throw new Error(`${run.runId}: ${preview.code}`);
  expect(preview.mock).toBe(true);
  const gif = decodeGif(preview.gif);
  expect(gif.frames).toHaveLength(total + 1); // every frame and the end card
  const width = gif.width;
  const contentH = gif.height - BAND_H;
  const mask = watermarkMask(width, contentH);
  expect(mask.reduce((n, v) => n + v, 0)).toBeGreaterThan(500);
  // The ids band line 1 shows, by the product's fit rule (verdict #714 NB2): `displayId`'s forms
  // when the line fits on every frame, else each long id in its `H-` form.
  const ids = bandIds(run.runId, run.taskId, total, width, SHAPES_ONLY);
  if (ids === null) throw new Error(`${run.runId}: band line 1 does not fit`);
  gif.frames.forEach((frame, i) => {
    const f = Math.min(i, total - 1);
    for (let p = 0; p < mask.length; p += 1)
      if (mask[p] === 1)
        expect(frame.pixels[p], `${run.runId} frame ${i} pixel ${p}`).toBe(MOCK_RED);
    const d = expected(f);
    const fields: BandFields = {
      run: ids.run,
      task: ids.task,
      frame: f,
      frames: total,
      decision:
        d === null ? null : { call: d.call, verdict: d.verdict, reasonCodes: d.reasonCodes },
    };
    expect(
      Buffer.from(frame.pixels.subarray(width * contentH)).equals(
        referenceBand(width, contentH, fields),
      ),
      `${run.runId}: band of frame ${i}`,
    ).toBe(true);
    expectBandInk(frame.pixels.subarray(width * contentH), width, fields, `${run.runId} ${i}`);
    expect(bandLines(fields, width)[2]).toBe(MOCK_LINE_3);
    if (i < total) {
      // The demo's own content is drawn (rasterized from its SVG), not a blank frame: many
      // content-cube colours outside the watermark.
      const colours = new Set<number>();
      for (let p = 0; p < width * contentH; p += 1)
        if (mask[p] === 0) colours.add(frame.pixels[p] as number);
      expect(colours.size, `${run.runId} frame ${i} colours`).toBeGreaterThan(4);
      for (const c of colours) expect(c).toBeGreaterThanOrEqual(RESERVED);
    }
  });
  // Successive demo frames show successive steps: the content changes.
  const [a, b] = gif.frames;
  expect(Buffer.from(a?.pixels ?? []).equals(Buffer.from(b?.pixels ?? []))).toBe(false);
}

describe("the demo runs the spec names: every exported frame watermarked, band = reference (RS-08)", () => {
  let todo: DemoRunClip;
  let multi: DemoRunClip;
  beforeAll(async () => {
    [todo, multi] = await Promise.all([todoDemoRun(), multiStepDemoRun()]);
  }, 180_000);

  it("demo-df-s02: every call lands after the last capture, so no frame shows a verdict", () => {
    if (!todo.join.joined) throw new Error("demo-df-s02 did not join");
    const last = todo.join.frames.at(-1)?.frame;
    // B1's demo captures before its calls (#805 item 1): each call is pinned to the last frame,
    // which no later capture closes, so the band shows none of them, as the scrubber does.
    expect(todo.join.decisions.length).toBe(3);
    for (const d of todo.join.decisions) expect(d.frame).toBe(last);
    checkDemoPreview(todo, () => null);
  });

  // Spec #589 (docs/product/demo-replay-and-verify-any-agent.md):
  // RS-04, refuted by "a decision shown before its pinned frame, a verdict shown on a frame
  //   before its decision"; "call 1's pinned frame is before call 2's".
  // RS-08: "Every frame of `exportMockPreview` for `demo-df-s02` and `ms-slip-then-repair-retry`
  //   has the watermark band equal to its reference render, pixel for pixel, and band line 3 is
  //   `GATE myco.gate/v1  MOCK · NOT EVIDENCE`."
  it("ms-slip-then-repair-retry: each call is shown from its frame on, the refuted call 1, then the verified call 2", () => {
    if (!multi.join.joined) throw new Error("ms-slip-then-repair-retry did not join");
    const last = multi.join.frames.at(-1)?.frame as number;
    const [first, second] = multi.join.decisions;
    if (first === undefined || second === undefined) throw new Error("two calls expected");
    expect([first.call, first.verdict, second.call, second.verdict]).toEqual([
      1,
      "refuted",
      2,
      "verified",
    ]);
    // The demo captures after each gate call (#805 item 1), so both calls are anchored: call 1
    // before call 2, and a later capture closes call 2.
    expect(first.frame).not.toBeNull();
    expect(first.frame as number).toBeLessThan(last);
    expect(second.frame).not.toBeNull();
    expect(second.frame as number).toBeGreaterThan(first.frame as number);
    expect(second.frame as number).toBeLessThan(last);
    checkDemoPreview(multi, (f) =>
      f >= (second.frame as number) ? second : f >= (first.frame as number) ? first : null,
    );
  });
});

describe("every exported frame carries the MOCK watermark and its reference band (RS-08)", () => {
  it("every frame, end card included: watermark pixels set, band equal to its reference render", async () => {
    const rec = await recordedRun();
    const preview = exportMockPreview(previewInput(rec, 0, 3));
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.mock).toBe(true);
    const gif = decodeGif(preview.gif);
    expect(gif.frames).toHaveLength(5); // 4 source frames and the end card
    const width = gif.width;
    const contentH = gif.height - BAND_H;
    const mask = watermarkMask(width, contentH);
    const masked = mask.reduce((n, v) => n + v, 0);
    expect(masked).toBeGreaterThan(500);
    // The pins of this recording: call 1 on frame 0, call 2 on frame 2.
    const decisionFor = [1, 1, 2, 2];
    gif.frames.forEach((frame, i) => {
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p], `frame ${i} pixel ${p}`).toBe(MOCK_RED);
      const fields: BandFields = {
        run: displayId(RUN, SHAPES_ONLY),
        task: displayId(TASK, SHAPES_ONLY),
        frame: Math.min(i, 3),
        frames: 4,
        decision: {
          call: decisionFor[Math.min(i, 3)] as number,
          verdict: "refuted",
          reasonCodes: ["ORACLE_FAIL", "CLAIM_RECORDED"],
        },
      };
      const reference = new Uint8Array(width * (contentH + BAND_H));
      drawBand(reference, width, contentH, fields);
      const band = frame.pixels.subarray(width * contentH);
      expect(
        Buffer.from(band).equals(Buffer.from(reference.subarray(width * contentH))),
        `band of frame ${i}`,
      ).toBe(true);
      expect(bandLines(fields, width)[2]).toBe("GATE MYCO.GATE/V1  MOCK · NOT EVIDENCE");
    });
    expect(MOCK_LINE_3).toBe("GATE MYCO.GATE/V1  MOCK · NOT EVIDENCE");
  });

  it("no input drops the watermark: extra fields that claim a real run are ignored", async () => {
    const rec = await recordedRun();
    const forged = {
      ...previewInput(rec, 0, 1),
      mock: false,
      watermark: false,
      evidence: true,
      real: true,
      verified: { runId: RUN, transport: "vm", simulated: false },
    } as unknown as MockPreviewInput;
    const preview = exportMockPreview(forged);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const gif = decodeGif(preview.gif);
    const mask = watermarkMask(gif.width, gif.height - BAND_H);
    for (const frame of gif.frames)
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p]).toBe(MOCK_RED);
  });

  it("structurally: the input type has no field that drops the watermark or marks a run real", () => {
    // The exact parameter set of the only export function: nothing like `mock`, `evidence`,
    // `real`, `watermark` or a verified record can be passed, and a result is always `mock: true`.
    // `ocr` is the OCR engine a recorded frame must pass (B6's; verdict #714 NB9): it can only
    // refuse a frame, never drop the watermark.
    type Keys =
      | "runId"
      | "taskId"
      | "from"
      | "to"
      | "join"
      | "frame"
      | "needles"
      | "guard"
      | "ocr"
      | "width"
      | "expired";
    expectTypeOf<keyof MockPreviewInput>().toEqualTypeOf<Keys>();
    expectTypeOf<Extract<MockPreview, { ok: true }>["mock"]>().toEqualTypeOf<true>();
    expectTypeOf(exportMockPreview).parameters.toEqualTypeOf<[MockPreviewInput]>();
  });

  it("source content never uses the reserved palette indices 0-7", async () => {
    const rec = await recordedRun();
    const preview = exportMockPreview(previewInput(rec, 0, 0));
    if (!preview.ok) throw new Error(preview.code);
    const gif = decodeGif(preview.gif);
    const contentH = gif.height - BAND_H;
    const mask = watermarkMask(gif.width, contentH);
    const first = gif.frames[0]?.pixels as Uint8Array;
    // Counted, then one assertion: an expect per pixel (388 800 of them) nears the test timeout.
    let reserved = 0;
    let content = 0;
    for (let p = 0; p < gif.width * contentH; p += 1)
      if (mask[p] === 0) {
        content += 1;
        if ((first[p] as number) < 8) reserved += 1;
      }
    expect(content).toBeGreaterThan(300_000);
    expect(reserved).toBe(0);
  });

  it("a recorded run with file frames is mock and watermarked: no verified real-run record exists", async () => {
    // RS-08: a run is mock when it has no sealed run provenance (§2.6); nothing in B5 can
    // build one, so a recorded run's PNG frames are watermarked like the demo's.
    const rec = await recordedRun();
    const input = previewInput(rec, 0, 3);
    expect(input.frame(0)?.provenance).toBe("file");
    const preview = exportMockPreview(input);
    if (!preview.ok) throw new Error(preview.code);
    const gif = decodeGif(preview.gif);
    const mask = watermarkMask(gif.width, gif.height - BAND_H);
    for (const frame of gif.frames)
      for (let p = 0; p < mask.length; p += 1)
        if (mask[p] === 1) expect(frame.pixels[p]).toBe(MOCK_RED);
  });

  it("a line after the last capture is never drawn, as the scrubber never pins it (#721 verdict)", async () => {
    // Call 1 lands between frames 0 and 1 (pinned to 0); call 2 after the last frame.
    const rec = await recordedRun([{ frame: "a" }, { call: OWN }, { frame: "b" }, { call: OWN }]);
    const input = previewInput(rec, 0, 1);
    if (!input.join.joined) throw new Error("no join");
    expect(input.join.decisions.map((d) => [d.call, d.frame])).toEqual([
      [1, 0],
      [2, 1],
    ]);
    const preview = exportMockPreview(input);
    if (!preview.ok) throw new Error(preview.code);
    const gif = decodeGif(preview.gif);
    const contentH = gif.height - BAND_H;
    const call1 = input.join.decisions[0] as JoinedDecision;
    gif.frames.forEach((frame, i) => {
      const fields: BandFields = {
        run: displayId(RUN, SHAPES_ONLY),
        task: displayId(TASK, SHAPES_ONLY),
        frame: Math.min(i, 1),
        frames: 2,
        decision: { call: 1, verdict: call1.verdict, reasonCodes: call1.reasonCodes },
      };
      expect(
        Buffer.from(frame.pixels.subarray(gif.width * contentH)).equals(
          referenceBand(gif.width, contentH, fields),
        ),
        `band of frame ${i} shows call 1, never call 2`,
      ).toBe(true);
    });
  });

  it("an id carrying an identity is shown hashed on the band, never as written", () => {
    const guard = compileIdentity({ names: ["planted-fake-user"], homes: [] });
    const shown = displayId("run-planted-fake-user-1", guard);
    expect(shown).toMatch(/^H-[0-9A-F]{12}$/);
    expect(displayId("run-r", guard)).toBe("RUN-R");
    expect(displayId("../etc", guard)).toMatch(/^H-[0-9A-F]{12}$/);
  });
});
