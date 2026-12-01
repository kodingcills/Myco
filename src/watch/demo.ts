/**
 * Live watch view, demo mode: start the watch server first, then run the existing mock gate
 * demo (`src/gate/demo.ts`, or the multi-step Calc demo `src/gate/multistep-demo.ts`) into
 * an operator directory, so the page fills in as the fake agent acts and the gate decides.
 * No VM, no model, no network beyond loopback.
 *
 * Roles stay apart: this module is the demo HARNESS. It renders one SVG frame per
 * mock-desktop action into an in-memory frame source (provenance `rendered`: the only SVG the
 * server will serve, round 2 D1), and the demo writes its decision log; the watch server only
 * reads both. Nothing here gives the server a handle on the gate.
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
import { type FrameSource, renderedFrameSource } from "./frames.ts";
import { gridFrameSvg, todoFrameSvg } from "./render-frame.ts";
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
  // Replay (issue #805, RS-04 demo variant): the multi-step demo writes each bound trial's own
  // log and timeline manifest under `replay/<runId>/`, a harness-owned directory beside the
  // shared log (never under the agent's guest dir). The server joins them for
  // `/timeline/<run>`: each run's own log, never the shared one (§1.2).
  const replayDir = opts.family === "calc-multi-step" ? join(outDir, "replay") : undefined;
  const served: FrameSource =
    replayDir === undefined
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
    ...(replayDir === undefined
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
  const writeFrame = (runId: string, svg: (step: number) => string): string | undefined => {
    const step = (steps.get(runId) ?? 0) + 1;
    steps.set(runId, step);
    const drawn = svg(step);
    const before = frames.count(runId);
    frames.push(runId, drawn);
    return frames.count(runId) > before ? drawn : undefined;
  };
  const done =
    opts.family === "calc-multi-step"
      ? runMultiStepMockDemo({
          outDir,
          ...(replayDir === undefined ? {} : { replayDir }),
          onFrame: (runId, state) => writeFrame(runId, (step) => gridFrameSvg(state, step)),
        })
      : runMockDemo({
          outDir,
          onFrame: (runId, observation) =>
            writeFrame(runId, (step) => todoFrameSvg(observation, step)),
        });
  // Keep an unobserved rejection from crashing the process; callers await `done`.
  done.catch(() => {});
  return { server, outDir, decisionLog, plan, done };
}
