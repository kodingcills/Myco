/**
 * The lead-approved override that re-opens a `transientCapped` trial (#606 item 5, the #598
 * builder's follow-up).
 *
 * On a live run a trial re-runs after at most one transient rate limit in total, counted from
 * the ledger (`transientFaultCounts`; lead ruling, PR #598 round 2, D3). A second limit pauses
 * the run, and later resumes do not start that trial again: the operator takes it to the lead.
 * When the lead decides the trial may run again, the operator records that decision here. It
 * appends one `transient-reopen` line to the run directory's progress file, naming the lead's
 * decision and the operator. The line forgives one of the trial's counted limits, so the trial
 * gets exactly one more transient re-run (one more cold reset); a limit on it caps it again. Nothing is rewritten or removed. The faulted
 * attempts stay in the ledger with their rows and costs, and the attempt budget
 * (`maxAttemptsPerTrial`) is unchanged.
 *
 * Fail closed. The re-open is refused (`TransientReopenRefusal`, nothing written) unless:
 *  - the directory holds a live, measured pilot ledger: not simulated (a simulated run has no
 *    transient cap), not a plumbing check (a plumbing check never re-runs), and not a
 *    corrections A/B arm (its #518 attempt ledger sits beside the progress file; the A/B's
 *    stage rules are not changed here);
 *  - the trial is open and capped right now: its last attempt is a closed harness fault (not
 *    decided, not crashed, not exhausted), and its transient count is above the cap;
 *  - the lead's decision reference and the operator are given (non-blank);
 *  - no runner holds the directory (the runner's own lock is taken while appending).
 *
 * A harness fault is never an agent outcome, so re-opening a trial changes no decided row and
 * no evidence. It only lets the harness try the trial again.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  AttemptLedger,
  loadLedger,
  PROGRESS_FILE,
  R1_ATTEMPT_LEDGER_FILE,
  taskStatus,
  transientFaultCounts,
} from "./ledger.ts";
import { acquireLock, RunnerLockHeld } from "./runner.ts";

/** The live default of `maxTransientRetriesPerTrial` (`runPilot`): one transient re-run. */
export const LIVE_MAX_TRANSIENT_RETRIES = 1;

export class TransientReopenRefusal extends Error {
  override name = "TransientReopenRefusal";
}

export interface TransientReopenOptions {
  readonly outDir: string;
  readonly taskId: string;
  /** Where the lead's decision is recorded (a comment link or ruling reference). */
  readonly leadDecision: string;
  readonly operator: string;
  /** The live config's `maxAttemptsPerTrial` (an exhausted trial is never re-opened). */
  readonly maxAttemptsPerTrial: number;
}

export interface TransientReopenResult {
  readonly taskId: string;
  /** The task's attempt count when it was re-opened. */
  readonly afterAttempt: number;
  /** The transient limits counted before the re-open. */
  readonly transientBefore: number;
}

export function reopenTransientTrial(o: TransientReopenOptions): TransientReopenResult {
  const refuse = (why: string): never => {
    throw new TransientReopenRefusal(`refusing to re-open ${o.taskId}: ${why}`);
  };
  if (o.leadDecision.trim() === "") refuse("the lead's decision reference is required");
  if (o.operator.trim() === "") refuse("the operator is required");
  const path = join(o.outDir, PROGRESS_FILE);
  if (!existsSync(path)) refuse(`${path} does not exist`);
  if (existsSync(join(o.outDir, R1_ATTEMPT_LEDGER_FILE)))
    refuse("this is a corrections A/B arm directory; its re-open is not covered here");
  let release: () => void;
  try {
    release = acquireLock(o.outDir);
  } catch (error) {
    // #890 round 1, D2: a live runner holding the directory is a refusal (exit 3, nothing
    // written), not a run failure. Any other lock error (I/O, a stale lock that could not be
    // replaced) still propagates as itself.
    if (error instanceof RunnerLockHeld) refuse(`${error.message}; nothing written`);
    throw error;
  }
  try {
    const state = loadLedger(path);
    if (state.header === null) refuse("the progress file has no header");
    if (state.header?.simulated !== false) refuse("a simulated run has no transient cap");
    if (state.header?.plumbing !== undefined) refuse("a plumbing check never re-runs a trial");
    const attempts = state.byTask.get(o.taskId);
    const st = taskStatus(attempts, o.maxAttemptsPerTrial);
    if (st.kind !== "open" || attempts === undefined || attempts.length === 0)
      refuse(`the trial is ${st.kind === "open" ? "not started" : st.kind}, not capped`);
    const before =
      transientFaultCounts(state.byTask, state.tornEnds, state.reopens).get(o.taskId) ?? 0;
    if (before <= LIVE_MAX_TRANSIENT_RETRIES)
      refuse(`it has ${before} counted transient limit(s); it is not capped`);
    const afterAttempt = (attempts as readonly unknown[]).length;
    new AttemptLedger(path, state.torn).transientReopen({
      taskId: o.taskId,
      afterAttempt,
      leadDecision: o.leadDecision,
      operator: o.operator,
    });
    return { taskId: o.taskId, afterAttempt, transientBefore: before };
  } finally {
    release();
  }
}
