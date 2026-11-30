/**
 * Live watch view, demo mode: start the watch server first, then run the existing mock gate
 * demo (`src/gate/demo.ts`, or the multi-step Calc demo `src/gate/multistep-demo.ts`) into
 * an operator directory, so the page fills in as the fake agent acts and the gate decides.
 * No VM, no model, no network beyond loopback.
 *
 * Roles stay apart: this module is the demo HARNESS. It renders one SVG frame per
 * mock-desktop action into an in-memory frame source (provenance `rendered`: the only SVG the
 * server will serve, round 2 D1), and the demo writes its decision log; the watch server only
 * reads both. Each frame is also written under `replay/<runId>/` with what it was drawn from
 * (`demo-record.ts`, issue #1019), never served from there by this server. Nothing here gives
 * the server a handle on the gate.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DemoReport, runMockDemo, SCENARIOS } from "../gate/demo.ts";
import {
  MS_SCENARIOS,
  MS_TASK_ID,
  type MsReport,
  replayFiles,
  runMultiStepMockDemo,
} from "../gate/multistep-demo.ts";
import type { DemoFrameView } from "./demo-frames.ts";
import { DemoFrameRecorder, gridView, todoView } from "./demo-record.ts";
import { type FrameSource, renderedFrameSource } from "./frames.ts";
import { startWatchServer, type WatchServer, type WatchServerOptions } from "./server.ts";

export type DemoFamily = "todo-items" | "calc-multi-step";

export interface DemoPlan {
  readonly runs: readonly string[];
  readonly tasks: readonly string[];
}

export function demoPlan(family: DemoFamily): DemoPlan {
  if (family === "calc-multi-step") {
    const runs = MS_SCENARIOS.flatMap((s) => [`ms-${s.name}-retry`, `ms-${s.name}-no-retry`]);
    return { runs, tasks: [MS_TASK_ID] };
  }
  return {
    runs: [...new Set(SCENARIOS.map((s) => s.runId))],
    tasks: [...new Set(SCENARIOS.map((s) => s.taskId))],
  };
}

export interface WatchDemo {
  readonly server: WatchServer;
  readonly outDir: string;
  readonly decisionLog: string;
  readonly plan: DemoPlan;
  /** Resolves when the demo finished; the server keeps serving until closed. */
  readonly done: Promise<DemoReport | MsReport>;
}

export interface WatchDemoOptions
  extends Pick<WatchServerOptions, "host" | "port" | "allowNonLoopback" | "pollMs"> {
  readonly family: DemoFamily;
  readonly outDir?: string;
}

export async function startWatchDemo(opts: WatchDemoOptions): Promise<WatchDemo> {
  const outDir = opts.outDir ?? mkdtempSync(join(tmpdir(), "myco-watch-demo-"));
  mkdirSync(outDir, { recursive: true });
  const decisionLog = join(outDir, "gate-decisions.jsonl");
  const plan = demoPlan(opts.family);
  const listed = new Set(plan.runs);
  const frames = renderedFrameSource(listed);
  // Replay (issue #805, RS-04 demo variant; issue #1019): both demos write each bound trial's
  // own log, timeline manifest and frames under `replay/<runId>/`, a harness-owned directory
  // beside the shared log (never under the agent's guest dir), for `myco watch --demo-frames`
  // and `myco clip export --demo-frames` later. Live, the server joins them for
  // `/timeline/<run>` on the multi-step demo, whose one task binds every run: each run's own
  // log, never the shared one (§1.2). The todo demo binds two tasks, so its live view stays
  // unjoined (TL_NO_TIMELINE) and is replayed from the recorded files, one run at a time.
  const replayDir = join(outDir, "replay");
  const recorder = new DemoFrameRecorder(replayDir);
  const joinLive = opts.family === "calc-multi-step";
  const served: FrameSource = !joinLive
    ? frames
    : {
        provenance: frames.provenance,
        count: (runId) => frames.count(runId),
        read: (runId, index) => frames.read(runId, index),
        timelineFile: (runId) =>
          listed.has(runId) ? replayFiles(replayDir, runId).manifest : null,
      };
  const server = await startWatchServer({
    ...(opts.host === undefined ? {} : { host: opts.host }),
    ...(opts.port === undefined ? {} : { port: opts.port }),
    ...(opts.allowNonLoopback === undefined ? {} : { allowNonLoopback: opts.allowNonLoopback }),
    ...(opts.pollMs === undefined ? {} : { pollMs: opts.pollMs }),
    runs: plan.runs,
    tasks: plan.tasks,
    decisionLog,
    ...(!joinLive
      ? {}
      : {
          decisionLogs: new Map(
            plan.runs.map((runId) => [runId, replayFiles(replayDir, runId).log] as const),
          ),
        }),
    frames: served,
  });
  const steps = new Map<string, number>();
  /**
   * Draw and serve one frame. Returns the SVG exactly as the frame source now serves it, so
   * the demo's in-memory timeline (B1) hashes the served bytes; nothing if it was not kept.
   */
  const writeFrame = (runId: string, view: DemoFrameView): string | undefined => {
    const step = (steps.get(runId) ?? 0) + 1;
    steps.set(runId, step);
    // Drawn once, by the recorder: the same bytes go to disk (with what they were drawn from)
    // and to the in-memory source the server serves.
    const drawn = recorder.draw(runId, view, step);
    const before = frames.count(runId);
    frames.push(runId, drawn);
    return frames.count(runId) > before ? drawn : undefined;
  };
  const done =
    opts.family === "calc-multi-step"
      ? runMultiStepMockDemo({
          outDir,
          replayDir,
          onFrame: (runId, state) => writeFrame(runId, gridView(state)),
        })
      : runMockDemo({
          outDir,
          replayDir,
          onFrame: (runId, observation) => writeFrame(runId, todoView(observation)),
        });
  // Keep an unobserved rejection from crashing the process; callers await `done`.
  done.catch(() => {});
  return { server, outDir, decisionLog, plan, done };
}
