/**
 * Replay B1 (#795 gap 6): the watch demo's frame writer (`src/watch/demo.ts`) returns nothing
 * when its frame source dropped the frame, so the demo's in-memory timeline gets no record
 * for a frame that is not served.
 *
 * The rendered frame source is wrapped (a test fake) so that it drops every second frame it
 * is given for each run; everything else about the source is the real one. No VM, no model;
 * the watch server listens on loopback only.
 */
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { DemoReport } from "../../src/gate/demo.ts";
import type { RenderedFrameSource } from "../../src/watch/frames.ts";
import { joinTimeline } from "../../src/watch/timeline.ts";
import { tempDir } from "./helpers.ts";
import { manifestOf } from "./timeline-fixture.ts";

const fake = vi.hoisted(() => ({
  sources: [] as RenderedFrameSource[],
  offered: new Map<string, number>(),
}));

vi.mock("../../src/watch/frames.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/watch/frames.ts")>();
  return {
    ...real,
    renderedFrameSource(runs: ReadonlySet<string>): RenderedFrameSource {
      const inner = real.renderedFrameSource(runs);
      const source: RenderedFrameSource = {
        ...inner,
        push(runId, svg) {
          const n = (fake.offered.get(runId) ?? 0) + 1;
          fake.offered.set(runId, n);
          if (n % 2 === 0) return; // dropped: never served
          inner.push(runId, svg);
        },
      };
      fake.sources.push(source);
      return source;
    },
  };
});

const { startWatchDemo } = await import("../../src/watch/demo.ts");

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("watch demo: a frame the source drops gets no timeline record (#795 gap 6)", () => {
  let close: (() => Promise<void>) | undefined;
  afterAll(async () => {
    await close?.();
  });

  it("each trial's timeline holds exactly the served frames, in order, and joins", async () => {
    const demo = await startWatchDemo({ family: "todo-items", port: 0, outDir: tempDir() });
    close = () => demo.server.close();
    const report = (await demo.done) as DemoReport;
    expect(fake.sources).toHaveLength(1);
    const frames = fake.sources[0] as RenderedFrameSource;
    expect(report.trials.length).toBeGreaterThan(0);
    for (const t of report.trials) {
      const offered = fake.offered.get(t.runId) ?? 0;
      const served = frames.count(t.runId);
      // Some frames were dropped, and the timeline has one record per served frame only.
      expect(offered, t.runId).toBeGreaterThan(2);
      expect(served, t.runId).toBe(Math.ceil(offered / 2));
      expect(t.timeline, t.runId).toHaveLength(served);
      t.timeline.forEach((record, i) => {
        expect(record.frame).toBe(i);
        expect(record.frameSha256).toBe(sha256(frames.read(t.runId, i)?.bytes ?? Buffer.alloc(0)));
      });
      const join = joinTimeline({
        binding: { taskId: t.taskId, runId: t.runId },
        listedRuns: new Set(report.trials.map((x) => x.runId)),
        manifest: manifestOf(t.timeline),
        frameCount: served,
        frameBytes: (i) => frames.read(t.runId, i)?.bytes ?? null,
        log: Buffer.from(t.log, "utf8"),
      });
      expect(join.joined, t.runId).toBe(true);
    }
  }, 120_000);
});
