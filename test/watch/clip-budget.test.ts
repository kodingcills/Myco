/**
 * The postable budget (spec #589 §2.9, RS-15, build PR B5; issue #666): a caught false-done mock
 * preview is GIF89a, loops forever, is at most 5 MiB, 15 s, 150 frames and 10 fps, 720 px wide,
 * and ends on a 2-3 s end card. An over-budget request is refused with CLIP_BUDGET and writes
 * nothing; there is never a silent downscale or truncation. (B5 makes no poster PNG, so the
 * poster's 1 MiB cap has nothing to bind yet; the evidence clip's checks are B6's.)
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { beforeAll, describe, expect, it } from "vitest";
import { BAND_SCALE } from "../../src/watch/clip/band.ts";
import { clipMain } from "../../src/watch/clip/cli.ts";
import { GLYPH_H } from "../../src/watch/clip/font.ts";
import {
  CLIP_BUDGET,
  exportMockPreview,
  type MockPreview,
} from "../../src/watch/clip/mock-preview.ts";
import { type DemoRunClip, demoInput, multiStepDemoRun, todoDemoRun } from "./demo-clip.ts";
import { decodeGif } from "./gif-decode.ts";
import { encodePng, tempDir } from "./helpers.ts";
import { OWN, pngFrame, previewInput, RUN, recordedRun, TASK } from "./recorded-run.ts";
import { manifestBytes, recordTrial } from "./timeline-fixture.ts";

const MIB = 1024 * 1024;

/** Every §2.9 limit, read back from the file by an independent decoder. */
function expectWithinBudget(preview: MockPreview, name: string): void {
  if (!preview.ok) throw new Error(`${name}: ${preview.code}`);
  const bytes = preview.gif;
  expect(bytes.subarray(0, 6).toString("latin1"), name).toBe("GIF89a");
  expect(bytes.length, name).toBeLessThanOrEqual(5 * MIB);
  const gif = decodeGif(bytes);
  expect(gif.loops, `${name}: loops forever`).toBe(0);
  expect(gif.frames.length, name).toBeLessThanOrEqual(150);
  const total = gif.frames.reduce((s, f) => s + f.delayCs, 0);
  expect(total, `${name}: total length`).toBeLessThanOrEqual(1500);
  for (const f of gif.frames) expect(f.delayCs, `${name}: <= 10 fps`).toBeGreaterThanOrEqual(10);
  const card = gif.frames.at(-1)?.delayCs ?? 0;
  expect(card, `${name}: end card`).toBeGreaterThanOrEqual(200);
  expect(card, `${name}: end card`).toBeLessThanOrEqual(300);
  expect(gif.width, name).toBe(720);
  // Band text at least 12 px high at 720 px.
  expect(GLYPH_H * BAND_SCALE).toBeGreaterThanOrEqual(12);
}

describe("a caught false-done mock preview fits the postable budget (RS-15)", () => {
  let todo: DemoRunClip;
  let multi: DemoRunClip;
  beforeAll(async () => {
    [todo, multi] = await Promise.all([todoDemoRun(), multiStepDemoRun()]);
  }, 180_000);

  it("demo-df-s02, every frame", () => {
    if (!todo.join.joined) throw new Error("no join");
    // The run the demo's false done is caught on: its log holds the refuted verdict.
    expect(todo.join.decisions.some((d) => d.verdict === "refuted" && !d.accepted)).toBe(true);
    expectWithinBudget(
      exportMockPreview(demoInput(todo, 0, todo.join.frames.length - 1)),
      todo.runId,
    );
  });

  it("ms-slip-then-repair-retry, every frame", () => {
    if (!multi.join.joined) throw new Error("no join");
    expectWithinBudget(
      exportMockPreview(demoInput(multi, 0, multi.join.frames.length - 1)),
      multi.runId,
    );
  });

  it("the longest span the budget allows (125 frames) is still within 15 s and 10 fps", async () => {
    // Frames the view's scan serves (a few gradient indices, such as 33, deflate to bytes that
    // look like smuggled text and are refused, which would refuse the clip: CLIP_FRAME_REFUSED).
    const steps = [...Array.from({ length: 126 }, (_, i) => ({ frame: `f${i}` })), { call: OWN }];
    const trial = await recordTrial({ taskId: TASK, runId: RUN }, steps, {
      encode: (i) => pngFrame(i % 30),
    });
    const root = tempDir("myco-clip-long-");
    mkdirSync(join(root, RUN));
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(root, RUN, `f${String(i).padStart(3, "0")}.png`), bytes);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(trial.records));
    const rec = { root, log: join(root, "log"), trial };
    expectWithinBudget(exportMockPreview(previewInput(rec, 0, 124)), "125 frames");
    for (const to of [0, 1, 4, 24, 49, 99])
      expectWithinBudget(exportMockPreview(previewInput(rec, 0, to)), `${to + 1} frames`);
  }, 120_000);
});

describe("an over-budget request refuses with CLIP_BUDGET and writes nothing (RS-15)", () => {
  it("more than 125 frames, or a width outside 462-960 or not whole: refused, never downscaled", async () => {
    const steps = [...Array.from({ length: 126 }, (_, i) => ({ frame: `f${i}` })), { call: OWN }];
    const rec = await recordedRun(steps);
    expect(exportMockPreview(previewInput(rec, 0, 125))).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
    // Refused before any frame is read: the render work is bounded up front.
    let reads = 0;
    const counted = (input: ReturnType<typeof previewInput>) => ({
      ...input,
      frame: (i: number) => {
        reads += 1;
        return input.frame(i);
      },
    });
    expect(exportMockPreview(counted(previewInput(rec, 0, 125)))).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
    for (const width of [CLIP_BUDGET.maxWidth + 1, CLIP_BUDGET.minWidth - 1, 720.5])
      expect(exportMockPreview({ ...counted(previewInput(rec, 0, 1)), width })).toEqual({
        ok: false,
        code: "CLIP_BUDGET",
      });
    expect(reads).toBe(0);
    expect(exportMockPreview({ ...previewInput(rec, 0, 1), width: 960 }).ok).toBe(true);
    // Through the CLI: refused with the code, and the output directory stays empty.
    const outDir = tempDir("myco-clip-budget-out-");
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
    const args = (to: string, extra: string[] = []) => [
      "export",
      "--run",
      RUN,
      "--task",
      TASK,
      "--from",
      "0",
      "--to",
      to,
      "--decision-log",
      rec.log,
      "--frames",
      rec.root,
      "--out",
      join(outDir, "c.gif"),
      "--json",
      ...extra,
    ];
    expect(clipMain(args("125"), io)).toBe(1);
    expect(JSON.parse(out)).toEqual({ ok: false, code: "CLIP_BUDGET" });
    out = "";
    expect(clipMain(args("1", ["--width", "961"]), io)).toBe(1);
    expect(JSON.parse(out)).toEqual({ ok: false, code: "CLIP_BUDGET" });
    expect(readdirSync(outDir)).toEqual([]);
  }, 120_000);

  it("output over 5 MiB is refused at the first frame that crosses it (full-size noise)", async () => {
    const width = 960;
    const height = 1080;
    const noisy = (i: number) => {
      const row = width * 3 + 1;
      const raw = Buffer.alloc(row * height);
      // xorshift32: noise the frame backstop accepts and LZW cannot compress.
      let s = (0x9e3779b1 ^ (i * 7919)) >>> 0 || 1;
      for (let y = 0; y < height; y += 1)
        for (let x = 1; x < row; x += 1) {
          s ^= s << 13;
          s >>>= 0;
          s ^= s >>> 17;
          s ^= s << 5;
          s >>>= 0;
          raw[y * row + x] = s & 0xff;
        }
      return encodePng({ width, height, colorType: 2, raw, level: 1 });
    };
    const steps = [...Array.from({ length: 8 }, (_, i) => ({ frame: `n${i}` })), { call: OWN }];
    const trial = await recordTrial({ taskId: TASK, runId: RUN }, steps, { encode: noisy });
    const root = tempDir("myco-clip-noise-");
    mkdirSync(join(root, RUN));
    for (const [i, bytes] of trial.frames.entries())
      writeFileSync(join(root, RUN, `f${i}.png`), bytes);
    writeFileSync(join(root, RUN, "timeline.jsonl"), manifestBytes(trial.records));
    const rec = { root, log: join(root, "log"), trial };
    // Compared field by field: a failure must not ask the reporter to diff a 10+ MB GIF.
    const over = exportMockPreview({ ...previewInput(rec, 0, 7), width: 960 });
    expect(over.ok ? `a GIF of ${over.gif.length} bytes` : over.code).toBe("CLIP_BUDGET");
    // One such frame alone fits: the cap is on the output, not a frame count in disguise.
    expect(exportMockPreview({ ...previewInput(rec, 0, 0), width: 960 }).ok).toBe(true);
  }, 120_000);

  it("a render past its time cap stops and returns nothing (CLIP_BUDGET)", async () => {
    const rec = await recordedRun();
    let checks = 0;
    const late = exportMockPreview({ ...previewInput(rec, 0, 3), expired: () => ++checks > 2 });
    expect(late).toEqual({ ok: false, code: "CLIP_BUDGET" });
    expect(checks).toBe(3); // checked before the first frame, then between frames
    expect(exportMockPreview({ ...previewInput(rec, 0, 3), expired: () => true })).toEqual({
      ok: false,
      code: "CLIP_BUDGET",
    });
    expect(exportMockPreview({ ...previewInput(rec, 0, 3), expired: () => false }).ok).toBe(true);
  });
});
