/**
 * Test helper (replay B5, spec #589 RS-08, RS-15): the mock preview inputs for the two demo runs
 * the spec names, `demo-df-s02` (the todo demo, `src/gate/demo.ts`) and
 * `ms-slip-then-repair-retry` (the multi-step Calc demo, `src/gate/multistep-demo.ts`). Each
 * frame is drawn the way `myco watch --demo` draws it (`render-frame.ts`) and pushed into an
 * in-memory rendered frame source, which then serves those bytes.
 *
 * The todo demo keeps one log and timeline per bound trial itself (B1). The multi-step demo does
 * not yet, so this helper records them the way the harness would: its runs execute one after
 * another, each with its own bound gate, so a run's own log is exactly the lines the shared log
 * gained from its first frame until the next run's first frame, and each capture is bracketed
 * by that log's anchor. Lines are written by the demo's real gate processes.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runMockDemo, SCENARIOS } from "../../src/gate/demo.ts";
import { MS_TASK_ID, runMultiStepMockDemo } from "../../src/gate/multistep-demo.ts";
import { SHAPES_ONLY } from "../../src/proof/identity.ts";
import type { MockPreviewInput } from "../../src/watch/clip/mock-preview.ts";
import { type RenderedFrameSource, renderedFrameSource } from "../../src/watch/frames.ts";
import { gridFrameSvg, todoFrameSvg } from "../../src/watch/render-frame.ts";
import {
  currentAnchor,
  joinTimeline,
  type TimelineJoin,
  type TimelineRecord,
  timelineRecord,
} from "../../src/watch/timeline.ts";
import { tempDir } from "./helpers.ts";
import { manifestOf } from "./timeline-fixture.ts";

export interface DemoRunClip {
  readonly runId: string;
  readonly taskId: string;
  readonly frames: RenderedFrameSource;
  readonly join: TimelineJoin;
  /** The run's own log, as the join read it. */
  readonly log: Buffer;
}

/** The preview input for frames `from..to` of a demo run (the host guard: shapes only). */
export function demoInput(run: DemoRunClip, from: number, to: number): MockPreviewInput {
  return {
    runId: run.runId,
    taskId: run.taskId,
    from,
    to,
    join: run.join,
    frame: (i) => run.frames.read(run.runId, i),
    needles: [],
    guard: SHAPES_ONLY,
  };
}

let todo: Promise<DemoRunClip> | undefined;

/** `demo-df-s02` from one todo demo run (memoised per test file). */
export function todoDemoRun(): Promise<DemoRunClip> {
  todo ??= (async () => {
    const runs = new Set(SCENARIOS.map((s) => s.runId));
    const frames = renderedFrameSource(runs);
    const steps = new Map<string, number>();
    const report = await runMockDemo({
      outDir: tempDir("myco-clip-todo-demo-"),
      onFrame: (runId, observation) => {
        const step = (steps.get(runId) ?? 0) + 1;
        steps.set(runId, step);
        const svg = todoFrameSvg(observation, step);
        frames.push(runId, svg);
        return svg;
      },
    });
    const trial = report.trials.find((t) => t.runId === "demo-df-s02");
    if (trial === undefined) throw new Error("the todo demo has no demo-df-s02 trial");
    const log = Buffer.from(trial.log, "utf8");
    return {
      runId: trial.runId,
      taskId: trial.taskId,
      frames,
      log,
      join: joinTimeline({
        binding: { taskId: trial.taskId, runId: trial.runId },
        listedRuns: runs,
        manifest: manifestOf(trial.timeline),
        frameCount: frames.count(trial.runId),
        frameBytes: (i) => frames.read(trial.runId, i)?.bytes ?? null,
        log,
      }),
    };
  })();
  return todo;
}

let multi: Promise<DemoRunClip> | undefined;

/** `ms-slip-then-repair-retry` from one multi-step demo run (memoised per test file). */
export function multiStepDemoRun(): Promise<DemoRunClip> {
  multi ??= (async () => {
    const outDir = tempDir("myco-clip-ms-demo-");
    const shared = join(outDir, "gate-decisions.jsonl");
    const sizeOfShared = () => {
      try {
        return statSync(shared).size;
      } catch {
        return 0;
      }
    };
    const readShared = () => {
      try {
        return readFileSync(shared);
      } catch {
        return Buffer.alloc(0);
      }
    };
    const order: string[] = [];
    const starts = new Map<string, number>();
    const records = new Map<string, TimelineRecord[]>();
    const steps = new Map<string, number>();
    const frames = renderedFrameSource(
      new Set(
        ["slip-then-repair", "collateral-twice", "clean"].flatMap((s) => [
          `ms-${s}-retry`,
          `ms-${s}-no-retry`,
        ]),
      ),
    );
    const report = await runMultiStepMockDemo({
      outDir,
      onFrame: (runId, state) => {
        if (!starts.has(runId)) {
          starts.set(runId, sizeOfShared());
          order.push(runId);
        }
        const own = readShared().subarray(starts.get(runId) as number);
        const before = currentAnchor(own);
        const step = (steps.get(runId) ?? 0) + 1;
        steps.set(runId, step);
        const svg = gridFrameSvg(state, step);
        const at = frames.count(runId);
        frames.push(runId, svg);
        const after = currentAnchor(readShared().subarray(starts.get(runId) as number));
        const list = records.get(runId) ?? [];
        list.push(timelineRecord(runId, at, Buffer.from(svg, "utf8"), before, after));
        records.set(runId, list);
        return undefined;
      },
    });
    const runId = "ms-slip-then-repair-retry";
    const index = order.indexOf(runId);
    if (index < 0) throw new Error("the multi-step demo drew no frame for the run");
    const all = readFileSync(report.auditLog);
    const next = order[index + 1];
    const log = all.subarray(
      starts.get(runId) as number,
      next === undefined ? all.length : (starts.get(next) as number),
    );
    return {
      runId,
      taskId: MS_TASK_ID,
      frames,
      log,
      join: joinTimeline({
        binding: { taskId: MS_TASK_ID, runId },
        listedRuns: new Set(order),
        manifest: manifestOf(records.get(runId) ?? []),
        frameCount: frames.count(runId),
        frameBytes: (i) => frames.read(runId, i)?.bytes ?? null,
        log,
      }),
    };
  })();
  return multi;
}
