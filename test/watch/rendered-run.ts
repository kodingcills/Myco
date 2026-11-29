/**
 * Test helper: a run whose frames this process drew (`render-frame.ts`, provenance `rendered`),
 * with a timeline manifest and its own log, recorded the way a trusted harness records one (a
 * real gate bound to the trial writes every line). It stands in for `myco watch --demo` once
 * the demo writes a timeline (#805 item 1). No frame of it is a recorded screenshot, so its clip
 * needs no OCR backstop and the watch server serves it (verdict #714 NB9).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import type { MockPreviewInput } from "../../src/watch/clip/mock-preview.ts";
import { type FrameSource, renderedFrameSource } from "../../src/watch/frames.ts";
import { todoFrameSvg } from "../../src/watch/render-frame.ts";
import { joinTimeline, readManifest } from "../../src/watch/timeline.ts";
import { tempDir } from "./helpers.ts";
import { DEFAULT_STEPS, RUN, TASK } from "./recorded-run.ts";
import { manifestBytes, type RecordedTrial, recordTrial, type Step } from "./timeline-fixture.ts";

export interface RenderedRun {
  readonly runId: string;
  /** The drawn frames, and the manifest at `manifest` as the run's timeline file. */
  readonly frames: FrameSource;
  readonly manifest: string;
  /** The run's own decision log on disk. */
  readonly log: string;
  readonly trial: RecordedTrial;
}

/** Frame `i` as the todo demo draws a step: a distinct entry, rows and status per frame. */
export function demoSvg(i: number): string {
  return todoFrameSvg(
    {
      stateVersion: i + 1,
      entryText: `item ${i}`,
      listRows: Array.from({ length: i % 5 }, (_, k) => `row ${k}`),
      statusText: `step ${i}`,
    },
    i + 1,
  );
}

export async function renderedRun(
  steps: readonly Step[] = DEFAULT_STEPS,
  runId = RUN,
): Promise<RenderedRun> {
  const svgs: string[] = [];
  const trial = await recordTrial({ taskId: TASK, runId }, steps, {
    encode: (i) => {
      const svg = demoSvg(i);
      svgs.push(svg);
      return Buffer.from(svg, "utf8");
    },
  });
  const manifest = join(tempDir("myco-clip-rendered-"), "timeline.jsonl");
  writeFileSync(manifest, manifestBytes(trial.records));
  const log = join(tempDir("myco-clip-rendered-log-"), `${runId}.jsonl`);
  writeFileSync(log, trial.log);
  const drawn = renderedFrameSource(new Set([runId]));
  for (const svg of svgs) drawn.push(runId, svg);
  const frames: FrameSource = {
    ...drawn,
    timelineFile: (r) => (r === runId ? manifest : null),
  };
  return { runId, frames, manifest, log, trial };
}

/** The preview input for frames `from..to` of a rendered run (the host guard: shapes only). */
export function renderedInput(run: RenderedRun, from: number, to: number): MockPreviewInput {
  const { runId, frames } = run;
  return {
    runId,
    taskId: TASK,
    from,
    to,
    join: joinTimeline({
      binding: { taskId: TASK, runId },
      listedRuns: new Set([runId]),
      manifest: readManifest(run.manifest),
      frameCount: frames.count(runId),
      frameBytes: (i) => frames.read(runId, i)?.bytes ?? null,
      log: run.trial.log,
    }),
    frame: (i) => frames.read(runId, i),
    needles: [],
    guard: SHAPES_ONLY,
  };
}
