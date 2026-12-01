/**
 * Write a mock demo run's frames to disk (issue #1019), in the layout `demo-frames.ts` reads:
 * each frame's SVG, exactly as the demo serves it, and the record it was drawn from. The run's
 * own decision log and timeline manifest are written beside them by the demo's `TrialRecorder`.
 *
 * Harness-side and mock only: the files live under the demo's output directory (never under
 * the agent's guest directory) and are never evidence. A frame file is created exclusively, so
 * a second demo into the same directory is refused rather than mixed with the first.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppState } from "../core/state.ts";
import type { DesktopObservation } from "../discovery/live-runner.ts";
import {
  DEMO_FRAME_SCHEMA,
  DEMO_FRAMES_FILE,
  type DemoFrameRecord,
  type DemoFrameView,
  demoFrameName,
  renderDemoFrame,
} from "./demo-frames.ts";

/** What `gridFrameSvg` draws a fake-sheet frame from: its cells, in node order. */
export function gridView(state: AppState): DemoFrameView {
  return {
    kind: "grid",
    cells: state.nodes
      .filter((node) => node.role === "cell")
      .map((node) => [node.id, node.value] as const),
  };
}

/** What `todoFrameSvg` draws a mock todo frame from. */
export function todoView(observation: DesktopObservation): DemoFrameView {
  return {
    kind: "todo",
    entryText: observation.entryText,
    listRows: [...observation.listRows],
    statusText: observation.statusText,
  };
}

/** Records each run's frames under `root/<runId>/` as they are drawn. */
export class DemoFrameRecorder {
  readonly #frames = new Map<string, number>();

  constructor(readonly root: string) {}

  /**
   * Draw one frame of `runId` from `view`, write its SVG and its record, and return the SVG
   * (the bytes the timeline hashes). `step` defaults to the frame's ordinal plus one. Throws
   * when the record is refused or a file cannot be written: a demo never records a frame the
   * replay could not re-draw.
   */
  draw(runId: string, view: DemoFrameView, step?: number): string {
    const frame = this.#frames.get(runId) ?? 0;
    const record: DemoFrameRecord = {
      schema: DEMO_FRAME_SCHEMA,
      mock: true,
      runId,
      frame,
      step: step ?? frame + 1,
      view,
    };
    const svg = renderDemoFrame(record);
    if (svg === null) throw new Error("demo frame record refused");
    const dir = join(this.root, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, demoFrameName(frame)), svg, { flag: "wx" });
    appendFileSync(join(dir, DEMO_FRAMES_FILE), `${JSON.stringify(record)}\n`);
    this.#frames.set(runId, frame + 1);
    return svg;
  }
}
