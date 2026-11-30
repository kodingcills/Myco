/**
 * Recorded mock demo frames (issue #1019): the frames `myco-gate demo` and `myco watch --demo`
 * drew, read back for replay (`myco watch --demo-frames`) and for the clip
 * (`myco clip export --demo-frames`). Mock only, never evidence.
 *
 * Layout, one directory per run, written by `demo-record.ts` beside the run's own log and
 * timeline manifest:
 *
 *   <root>/<runId>/frames.jsonl          one `myco.demo-frame/1` record per frame, in order:
 *                                        what the renderer drew the frame from
 *   <root>/<runId>/frame-000000.svg ...  the frame exactly as the demo drew and served it
 *   <root>/<runId>/timeline.jsonl        the run's timeline manifest (`myco.watch-timeline/1`)
 *   <root>/<runId>/gate-decisions.jsonl  the run's own decision log (its bound gate's lines)
 *
 * An SVG file can carry anything, so its bytes are never served as they are (`frames.ts`: file
 * frames are PNG only). This source re-draws every frame in this process with `render-frame.ts`
 * (which escapes and clips every string and reads no host fact) from its record, and yields it
 * only when the re-drawn bytes equal the recorded SVG file byte for byte. So what it yields is
 * SVG this process drew (provenance `rendered`, always MOCK: `run-trust.ts`), it still passes
 * the view's backstop scan (`servableFrame`), and a frame file or record that was edited, is
 * missing, or does not match the other is refused (null), never guessed. The timeline join then
 * checks each yielded frame against the manifest's digest (TL_FRAME_DIGEST).
 *
 * Read-only: every component is `lstat`ed, files are opened `O_RDONLY | O_NOFOLLOW` through
 * `readRegular`, and a run is addressed only by a listed safe id and a frame ordinal.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isSafeId } from "../gate/api.ts";
import { type FrameSource, readRegular, resolveListed, TIMELINE_FILE } from "./frames.ts";
import { type GridCell, gridCellsFrameSvg, todoFrameSvg } from "./render-frame.ts";

export const DEMO_FRAME_SCHEMA = "myco.demo-frame/1";
/** The per-run record list's fixed name. */
export const DEMO_FRAMES_FILE = "frames.jsonl";
/** At most this many frames per run (as `frames.ts`). */
export const MAX_DEMO_FRAMES = 10_000;
/** A record line longer than this refuses the whole list. */
export const MAX_DEMO_FRAME_LINE_BYTES = 256 * 1024;
const MAX_CELLS = 10_000;
const MAX_ROWS = 64;
const MAX_TEXT = 4096;
const CELL_ID = /^[A-Z]{1,3}[1-9]\d{0,5}$/;

/** What one frame was drawn from: the fake sheet's cells, or the mock todo app's view. */
export type DemoFrameView =
  | { readonly kind: "grid"; readonly cells: readonly (readonly [string, string])[] }
  | {
      readonly kind: "todo";
      readonly entryText: string;
      readonly listRows: readonly string[];
      readonly statusText: string;
    };

export interface DemoFrameRecord {
  readonly schema: typeof DEMO_FRAME_SCHEMA;
  readonly mock: true;
  readonly runId: string;
  /** The frame's ordinal in its run, 0-based, equal to its line's position. */
  readonly frame: number;
  /** The step number the frame shows (`mock · step <n>`). */
  readonly step: number;
  readonly view: DemoFrameView;
}

/** The fixed file name of frame `index` (six digits, so names sort in frame order). */
export function demoFrameName(index: number): string {
  return `frame-${String(index).padStart(6, "0")}.svg`;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).sort().join(",") === [...keys].sort().join(",");
const isText = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_TEXT;
const isCount = (v: unknown, min: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min;

function isView(v: unknown): v is DemoFrameView {
  if (!isRecord(v)) return false;
  if (v.kind === "grid") {
    if (!hasKeys(v, ["kind", "cells"]) || !Array.isArray(v.cells)) return false;
    if (v.cells.length > MAX_CELLS) return false;
    return v.cells.every(
      (c) =>
        Array.isArray(c) &&
        c.length === 2 &&
        typeof c[0] === "string" &&
        CELL_ID.test(c[0]) &&
        isText(c[1]),
    );
  }
  if (v.kind === "todo") {
    return (
      hasKeys(v, ["kind", "entryText", "listRows", "statusText"]) &&
      isText(v.entryText) &&
      isText(v.statusText) &&
      Array.isArray(v.listRows) &&
      v.listRows.length <= MAX_ROWS &&
      v.listRows.every(isText)
    );
  }
  return false;
}

/** The closed schema of one record: no unknown field, none missing, every value typed. */
export function isDemoFrameRecord(v: unknown): v is DemoFrameRecord {
  return (
    isRecord(v) &&
    hasKeys(v, ["schema", "mock", "runId", "frame", "step", "view"]) &&
    v.schema === DEMO_FRAME_SCHEMA &&
    v.mock === true &&
    typeof v.runId === "string" &&
    isSafeId(v.runId) &&
    isCount(v.frame, 0) &&
    isCount(v.step, 1) &&
    isView(v.view)
  );
}

/** Draw a record's frame with the demo's own renderer, or null when the record is refused. */
export function renderDemoFrame(record: unknown): string | null {
  if (!isDemoFrameRecord(record)) return null;
  const view = record.view;
  if (view.kind === "grid") {
    const cells: GridCell[] = view.cells.map(([id, value]) => ({ id, value }));
    return gridCellsFrameSvg(cells, record.step);
  }
  return todoFrameSvg(
    {
      stateVersion: 0,
      entryText: view.entryText,
      listRows: [...view.listRows],
      statusText: view.statusText,
    },
    record.step,
  );
}

/**
 * Parse a run's record list: one record per complete line, ordinals 0..n-1 in order, each for
 * `runId`. Anything else (a malformed or over-long line, a gap, another run's record, an
 * unterminated last line) refuses the whole list: null.
 */
export function parseDemoFrames(bytes: Buffer, runId: string): DemoFrameRecord[] | null {
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) return null;
  const text = bytes.toString("utf8");
  if (Buffer.byteLength(text, "utf8") !== bytes.length) return null;
  const records: DemoFrameRecord[] = [];
  for (const line of text.split("\n").slice(0, -1)) {
    if (Buffer.byteLength(line, "utf8") > MAX_DEMO_FRAME_LINE_BYTES) return null;
    if (records.length >= MAX_DEMO_FRAMES) return null;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isDemoFrameRecord(value) || value.runId !== runId || value.frame !== records.length)
      return null;
    records.push(value);
  }
  return records;
}

function isDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Recorded demo frames under `root` (the layout above). `runs` is the operator's list; any
 * other run has no frames. Rebuilt on every call, so nothing is cached between reads.
 */
export function recordedDemoFrameSource(root: string, runs: ReadonlySet<string>): FrameSource {
  const runDir = (runId: string): string | null => {
    if (!isSafeId(runId) || !runs.has(runId)) return null;
    if (!isDir(root) || !isDir(join(root, runId))) return null;
    return join(root, runId);
  };
  const records = (runId: string): { dir: string; list: DemoFrameRecord[] } | null => {
    const dir = runDir(runId);
    if (dir === null) return null;
    const path = resolveListed(dir, DEMO_FRAMES_FILE);
    const bytes = path === null ? null : readRegular(path);
    const list = bytes === null ? null : parseDemoFrames(bytes, runId);
    return list === null ? null : { dir, list };
  };
  return {
    provenance: "rendered",
    timelineFile(runId) {
      const dir = runDir(runId);
      return dir === null ? null : resolveListed(dir, TIMELINE_FILE);
    },
    count(runId) {
      return records(runId)?.list.length ?? 0;
    },
    read(runId, index) {
      if (!Number.isInteger(index) || index < 0) return null;
      const found = records(runId);
      const record = found?.list[index];
      if (found === null || record === undefined) return null;
      const drawn = renderDemoFrame(record);
      const path = resolveListed(found.dir, demoFrameName(index));
      const recorded = path === null ? null : readRegular(path);
      if (drawn === null || recorded === null) return null;
      const bytes = Buffer.from(drawn, "utf8");
      // Only what this process drew, and only when it is exactly the frame the demo recorded.
      return bytes.equals(recorded)
        ? { bytes, contentType: "image/svg+xml", provenance: "rendered" }
        : null;
    },
  };
}
