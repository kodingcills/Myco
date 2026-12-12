/**
 * The run's events file (#1311, part A): `myco plan run --events <file>` appends one JSON
 * object per line as the run happens, so an operator, or the viewer's `#/plan` (part B), can
 * follow a running plan live. The trace stays the record; the events file is how to watch it.
 *
 * Format `myco.planner.run-events/1`. Every line has `seq` (0, 1, 2, … with no gap), `runId`
 * and `kind`; the first line also has `schema`. Kinds, in order:
 *  - `run-started` (seq 0): `source`, `approval`. Written with the first event of the run.
 *  - `plan-approved`: `steps`, the approved plan's step ids in run order.
 *  - `step-started`: `round`, `stepId`. Before the agent acts on the step.
 *  - `step-decided`: `round`, `stepId`, `verdict`, `accepted`, `reasonCodes`, `unlocked`.
 *    After the gate decides; the same values as that round in the trace (no `claim`).
 *  - `run-ended`: `exit` ({code, name}), `outcome`, `refusal`, `verified`. After the trace
 *    file is written, so a follower that sees it can read the trace.
 * No timestamp and no host path. A run that is interrupted has no `run-ended`: a follower
 * shows it as interrupted, never as finished.
 *
 * Writes are synchronous, each line whole and fsynced before the run moves on, to a file
 * created exclusively (it is never overwritten or extended). A write that fails stops the
 * file at that `seq`: nothing after it is written, so a follower never sees a gap or an end
 * that did not happen, and the command reports the stop on stderr. The run itself goes on.
 */
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";

export const RUN_EVENTS_SCHEMA = "myco.planner.run-events/1";

/** An event the run emits. `seq`, `runId` (and `schema` on the first line) are added here. */
export type RunEvent =
  | { readonly kind: "plan-approved"; readonly steps: readonly string[] }
  | { readonly kind: "step-started"; readonly round: number; readonly stepId: string }
  | {
      readonly kind: "step-decided";
      readonly round: number;
      readonly stepId: string;
      readonly verdict: string;
      readonly accepted: boolean;
      readonly reasonCodes: readonly string[];
      readonly unlocked: boolean;
    }
  | {
      readonly kind: "run-ended";
      readonly exit: { readonly code: number; readonly name: string };
      readonly outcome: unknown;
      readonly refusal: unknown;
      readonly verified: readonly string[];
    };

/** Test seam: how one whole line reaches the open file. Default: write it, then fsync. */
export interface RunEventsIo {
  readonly append?: (fd: number, line: string) => void;
}

export interface RunEventsWriter {
  /** Append one event (after `run-started`, on the first call). Never throws. */
  emit(event: RunEvent): void;
  /** The `seq` whose write failed, or `undefined` while every write has landed. */
  stoppedAt(): number | undefined;
  /** Close the file, if it was opened. */
  close(): void;
}

function defaultAppend(fd: number, line: string): void {
  writeFileSync(fd, line);
  fsyncSync(fd);
}

/**
 * A writer for `path`, which is opened (exclusively) at the first `emit`. `started` holds the
 * `run-started` fields beyond `kind`, `seq` and `runId`.
 */
export function runEventsWriter(
  path: string,
  runId: string,
  io: RunEventsIo = {},
  started: Readonly<Record<string, unknown>> = {},
): RunEventsWriter {
  const append = io.append ?? defaultAppend;
  let fd: number | undefined;
  let seq = 0;
  let stopped: number | undefined;

  const write = (fields: Readonly<Record<string, unknown>>): boolean => {
    if (stopped !== undefined) return false;
    try {
      const line = `${JSON.stringify({ ...(seq === 0 ? { schema: RUN_EVENTS_SCHEMA } : {}), seq, runId, ...fields })}\n`;
      if (fd === undefined) fd = openSync(path, "wx");
      append(fd, line);
    } catch {
      stopped = seq;
      return false;
    }
    seq += 1;
    return true;
  };

  return {
    emit(event) {
      if (seq === 0 && !write({ kind: "run-started", ...started })) return;
      write(event);
    },
    stoppedAt: () => stopped,
    close() {
      if (fd === undefined) return;
      try {
        closeSync(fd);
      } catch {
        // Nothing to report: every line that landed was fsynced when it was written.
      }
      fd = undefined;
    },
  };
}
