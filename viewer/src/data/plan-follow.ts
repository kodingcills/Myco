/**
 * Following a growing events file from the browser (#1311 part B).
 *
 * The operator picks the events file once; the browser keeps a read-only handle to that one file
 * (File System Access, `showOpenFilePicker`) and re-reads it on a timer. Nothing else is read,
 * no path is known to the page (only the file's name), and nothing is sent anywhere: no server,
 * no watcher outside the browser's own permission for the picked file.
 *
 * `advance` is the whole rule, pure so it can be tested without a browser: given what the file
 * holds now, it says what the screen shows. It only ever moves forward on what was written:
 *  - a file whose earlier bytes changed (or that got shorter) was replaced: following stops,
 *    nothing new is read, and no step status is shown any more, as for a refused file;
 *  - a file that is gone, or can no longer be read, stops following with the last state shown
 *    as it was, labelled, never moved on;
 *  - a file that has not grown for `quietMs` while the run has not ended is labelled quiet: the
 *    run may still be working or may have been interrupted, and the screen says so;
 *  - once `run-ended` is read, following stops: an ended run is never shown as running.
 */
import type { PlanGraph } from "./plan.ts";
import { type LiveRead, type LiveRun, type LiveStep, readRunEvents } from "./plan-events.ts";
import { verdictDisplay } from "./plan-run.ts";

/** What one re-read of the picked file found. */
export type Snapshot =
  | { readonly kind: "read"; readonly text: string }
  /** The file is no longer there (`NotFoundError`). */
  | { readonly kind: "gone" }
  /** The file is there but could not be read. */
  | { readonly kind: "unreadable" };

export type SourceState =
  /** Still following: the run has not ended and the file grew within `quietMs`. */
  | "following"
  /** Still following, but nothing new for `quietMs` and no `run-ended`. */
  | "quiet"
  /** Stopped: `run-ended` was read. */
  | "ended"
  /** Stopped: the file is gone. */
  | "gone"
  /** Stopped: the file could not be read. */
  | "unreadable"
  /** Stopped: the bytes already read changed, so this is not the file that was being followed. */
  | "replaced"
  /** Stopped: the events could not be read against this plan. */
  | "refused";

/** What the screen remembers of an earlier followed file, to label a retry or another run. */
export interface EarlierAttempt {
  readonly name: string;
  readonly runId: string;
  readonly exitName: string | undefined;
  readonly outcomeStep: string | undefined;
  /** Each step the earlier file decided without unlocking it, with its round and verdict. */
  readonly notDone: ReadonlyMap<string, { readonly round: number; readonly verdict: string }>;
}

export interface FollowState {
  /** The picked file's name; the page never knows its path. */
  readonly name: string;
  /** Every byte read so far; later reads must start with it. */
  readonly text: string;
  /** The events read against the plan; `undefined` until a whole line is written. */
  readonly read: LiveRead | undefined;
  readonly source: SourceState;
  /** When the file last grew (or following began), in ms. */
  readonly grewAt: number;
  /** The file followed before this one, if any. */
  readonly earlier: EarlierAttempt | undefined;
}

/** Defaults the app uses. */
export const POLL_MS = 1000;
export const QUIET_MS = 30_000;

export function startFollow(name: string, now: number, earlier?: EarlierAttempt): FollowState {
  return { name, text: "", read: undefined, source: "following", grewAt: now, earlier };
}

/** Whether `advance` still reads the file: false once following has stopped for good. */
export function isFollowing(state: FollowState): boolean {
  return state.source === "following" || state.source === "quiet";
}

export function advance(
  state: FollowState,
  snapshot: Snapshot,
  now: number,
  plan: PlanGraph,
): FollowState {
  if (!isFollowing(state)) return state;
  if (snapshot.kind === "gone") return { ...state, source: "gone" };
  if (snapshot.kind === "unreadable") return { ...state, source: "unreadable" };
  const { text } = snapshot;
  if (!text.startsWith(state.text)) return { ...state, source: "replaced" };
  if (text === state.text)
    return { ...state, source: now - state.grewAt >= QUIET_MS ? "quiet" : "following" };
  const read = text.includes("\n") ? readRunEvents(text, plan) : undefined;
  const source: SourceState =
    read === undefined
      ? "following"
      : !read.ok
        ? "refused"
        : read.run.ended
          ? "ended"
          : "following";
  return { ...state, text, read, source, grewAt: now };
}

/**
 * The run read so far, only while the events are readable and the file is still the one that
 * was followed. A replaced (or truncated) file shows no step status at all, as a refused one:
 * the lines it was read from are no longer what the file says.
 */
export function liveRun(state: FollowState): LiveRun | undefined {
  if (state.source === "replaced") return undefined;
  return state.read?.ok ? state.read.run : undefined;
}

/** What to remember of `state` when the operator follows another file. */
export function earlierAttempt(state: FollowState): EarlierAttempt | undefined {
  const run = liveRun(state);
  if (run === undefined) return undefined;
  const notDone = new Map<string, { round: number; verdict: string }>();
  for (const [id, step] of run.steps)
    if (step.kind === "decided" && !step.verdict.unlocked)
      notDone.set(id, { round: step.verdict.round, verdict: step.verdict.verdict });
  return {
    name: state.name,
    runId: run.runId,
    exitName: run.ended?.exitName,
    outcomeStep: run.ended?.outcomeStep,
    notDone,
  };
}

/** How the step is shown live: the badge word and the sentence under it. */
export interface LiveStepDisplay {
  readonly label:
    | "Pending"
    | "Running"
    | "Last seen running"
    | "Not reached"
    | "Verified"
    | "Refuted"
    | "Uncertain"
    | "Not accepted";
  readonly detail: string;
}

/**
 * A step as the events so far say: a verdict only from its `step-decided` line (`Verified` only
 * when that line unlocked it), `Running` only while the file is still being followed.
 */
export function liveStepDisplay(step: LiveStep, state: FollowState, run: LiveRun): LiveStepDisplay {
  if (step.kind === "decided") {
    const shown = verdictDisplay(step.verdict);
    if (shown.label === "No verdict") throw new Error("a decided step always has a verdict");
    return { label: shown.label, detail: shown.detail };
  }
  if (step.kind === "running")
    return state.source === "following"
      ? {
          label: "Running",
          detail: `Round ${step.round}: the agent is on this step, no verdict yet`,
        }
      : {
          label: "Last seen running",
          detail: `Round ${step.round}: no verdict was written for it`,
        };
  if (run.ended !== undefined) return { label: "Not reached", detail: "The run ended before it" };
  return { label: "Pending", detail: "Not started yet" };
}

/** The line under a step that an earlier followed file of the same run did not get done. */
export function retryNote(stepId: string, state: FollowState, run: LiveRun): string | undefined {
  const earlier = state.earlier;
  if (earlier === undefined || earlier.runId !== run.runId) return undefined;
  const before = earlier.notDone.get(stepId);
  if (before === undefined) return undefined;
  return `Retried: ${earlier.name} ended with it ${before.verdict} in round ${before.round}`;
}

/** The sentence about the run as a whole, and whether it is an alert. */
export function liveRunLine(state: FollowState): {
  readonly text: string;
  readonly alert: boolean;
} {
  const run = liveRun(state);
  const read = state.read;
  if (state.source === "replaced")
    return {
      text: `${state.name} changed under the viewer: the lines already read are no longer the same, so it is not the file that was being followed. Following stopped and no step status is shown; open the events file again to follow it.`,
      alert: true,
    };
  if (read !== undefined && !read.ok)
    return {
      text: `Can't follow ${state.name}: ${read.problem}. No step status is shown.`,
      alert: true,
    };
  const sofar =
    run === undefined
      ? "No event was written yet"
      : `Run ${run.runId}, ${run.events} ${run.events === 1 ? "event" : "events"} so far`;
  switch (state.source) {
    case "ended": {
      const end = run!.ended!;
      const at = end.outcomeStep === undefined ? "" : ` at step ${end.outcomeStep}`;
      return {
        text: `Run ${run!.runId} ended: exit ${end.exitCode} ${end.exitName}${at}.`,
        alert: false,
      };
    }
    case "gone":
      return {
        text: `${sofar}. ${state.name} is gone and the run never ended in it: it may have been interrupted, or the file was moved. Nothing after the last event is shown.`,
        alert: true,
      };
    case "unreadable":
      return {
        text: `${sofar}. ${state.name} can no longer be read and the run never ended in it. Nothing after the last event is shown.`,
        alert: true,
      };
    case "quiet":
      return {
        text: `${sofar}, and nothing new for ${Math.round(QUIET_MS / 1000)} seconds. The run has not ended: it may still be working, or it may have been interrupted. Only what was written is shown.`,
        alert: false,
      };
    default:
      return { text: `${sofar}. Following ${state.name} as the run writes it.`, alert: false };
  }
}

/** How the followed run relates to the file followed before it, if any. */
export function earlierLine(state: FollowState): string | undefined {
  const run = liveRun(state);
  const earlier = state.earlier;
  if (run === undefined || earlier === undefined) return undefined;
  const ended = earlier.exitName === undefined ? "did not end" : `ended ${earlier.exitName}`;
  const at = earlier.outcomeStep === undefined ? "" : ` at step ${earlier.outcomeStep}`;
  if (earlier.runId !== run.runId)
    return `This is run ${run.runId}, a different run from run ${earlier.runId} in ${earlier.name}. Nothing from ${earlier.name} is shown here.`;
  return `Retry of run ${run.runId}: the earlier events file, ${earlier.name}, ${ended}${at}.`;
}
