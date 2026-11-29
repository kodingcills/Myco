/**
 * #743: how the agent's actuator tells the HARNESS that HCU was lost mid-trial.
 *
 * The actuator (`scripts/myco-hcu.ts`) is started by Claude Code, not by the harness, so its
 * only channel back is the trial directory: `claudeDriver` starts `claude` with
 * `cwd: <trialDir>` (`src/pilot/claude-transport.ts`), Claude Code starts its stdio MCP
 * servers there, and each attempt has its own trial directory (`runner.ts`: one per trial
 * key). The actuator writes ONE fixed-name record there, `HCU_ACTUATOR_RECORD`:
 *
 *  - at start, `{"schema", "state": "idle"}` (no HCU session opened yet), created exclusively
 *    (`wx`). If the file is already there, this actuator is a RESTART within the same attempt
 *    (the first process died, and its HCU session and budget count died with it): it records
 *    `lost` with cause `restart` and refuses every call;
 *  - #743 round 3, `unconfirmed`: written BEFORE the actuator opens its HCU session and BEFORE
 *    it sends each action. From that moment nothing has yet shown that the agent's own session
 *    survived what was sent;
 *  - #743 round 3, `held`: written only after a screenshot succeeded ON THE AGENT'S OWN SESSION
 *    (the agent's screenshot, or the one the actuator takes on that session after every action,
 *    before it replies) and no loss was latched (an END of that session latches one at once,
 *    `HcuSession.onEnd`). So `held` means the agent's own session produced a screenshot
 *    strictly after its last action;
 *  - the moment HCU is judged lost (`../baseline/hcu-shell/hcu-loss.ts`, including the agent's
 *    own session ending, `session-exit`), `{"schema", "state": "lost", "cause"}`. Nothing ever
 *    turns `lost` back into anything else: after `markLost` the other writes do nothing;
 *  - #796, `closed`: written once, when the actuator's input ENDED (Claude Code closed its
 *    stdin, a clean MCP shutdown), every request was answered, and `Actuator.shutdown` judged
 *    the end clean (no loss, the tools were listed, and the shutdown screenshot on the agent's
 *    own session succeeded if one was opened). Only from `held` or `idle`. Final: nothing is
 *    written after it. No signal or exit handler writes it, so an actuator that is killed
 *    (SIGTERM, SIGKILL) or never started leaves `held`, `idle`, `unconfirmed` or no record.
 *
 * After `claude` exits the harness reads it (`liveVmDriver`, `src/pilot/vm-capture.ts`) and
 * accepts the agent's outcome ONLY when the record is there and says exactly `closed`, and
 * then only after its fresh-session backstop passes too. `held` and `idle` are the last
 * states a LIVE actuator wrote; a later kill leaves them in place, so they are faults (#796).
 * A missing record (the actuator never started, or ran somewhere else, so loss could not have
 * been reported), `unconfirmed`, `lost` or anything else is a harness fault (`transport-error`)
 * before the capture: the partial run is never scored. Fail closed.
 *
 * The record holds codes only: no HCU text, no path, no value from the environment. The
 * agent cannot write it: its launch grants no host tool (`--tools ""`, `src/pilot/config.ts`).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HCU_LOSS_CAUSES, type HcuLossCause } from "../baseline/hcu-shell/hcu-loss.ts";

export const HCU_ACTUATOR_RECORD = "hcu-actuator.json";
export const HCU_ACTUATOR_RECORD_SCHEMA = "myco.pilot.hcu-actuator/1" as const;

export interface ActuatorRecord {
  /** True when this trial's record was already there: the actuator restarted mid-trial. */
  readonly restarted: boolean;
  markLost(cause: HcuLossCause): void;
  /** #743 round 3: about to open the session or send an action (nothing confirmed yet). */
  markUnconfirmed(): void;
  /** #743 round 3: the agent's own, still-alive session just produced a screenshot. */
  markHeld(): void;
  /**
   * #796: the actuator's input ended cleanly (Claude Code closed the MCP server's stdin) and
   * the actuator judged its shutdown clean (`Actuator.shutdown`). Writes the FINAL state
   * `closed`, and only when the record's current state is exactly `held` or `idle`: never
   * after `unconfirmed` or `lost`. After `closed` nothing is ever written again. Returns true
   * when `closed` was written.
   *
   * Called ONLY from the normal end of the stdio loop (`scripts/myco-hcu.ts`), never from a
   * signal or exit handler: a killed actuator (SIGTERM, SIGKILL) must leave no `closed`.
   */
  markClosed(): boolean;
}

const line = (body: object) =>
  `${JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, ...body })}\n`;

/** The actuator's side: create the record in `dir` (its working directory, the trial dir). */
export function startActuatorRecord(dir: string): ActuatorRecord {
  const path = join(dir, HCU_ACTUATOR_RECORD);
  // What this process last wrote. `lost` and `closed` are final: once either is written,
  // nothing else is ever written again (#796: a loss after `closed` is after the agent's end).
  let state: "idle" | "unconfirmed" | "held" | "lost" | "closed" = "idle";
  const final = () => state === "lost" || state === "closed";
  const markLost = (cause: HcuLossCause) => {
    if (state === "closed") return;
    state = "lost";
    writeFileSync(path, line({ state: "lost", cause }));
  };
  const mark = (next: "unconfirmed" | "held") => {
    if (final()) return;
    state = next;
    writeFileSync(path, line({ state: next }));
  };
  const markClosed = (): boolean => {
    if (state !== "held" && state !== "idle") return false;
    state = "closed";
    writeFileSync(path, line({ state: "closed" }));
    return true;
  };
  let restarted = false;
  try {
    writeFileSync(path, line({ state: "idle" }), { flag: "wx" });
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    restarted = true;
    markLost("restart");
  }
  return {
    restarted,
    markLost,
    markUnconfirmed: () => mark("unconfirmed"),
    markHeld: () => mark("held"),
    markClosed,
  };
}

/** The slice of `process` the crash latch needs (a test passes an `EventEmitter`). */
export interface CrashSource {
  on(event: "uncaughtException" | "unhandledRejection", listener: () => void): unknown;
  exit(code: number): never | undefined;
}

/**
 * #743 round 2, B2: the actuator's last-resort latch. Any uncaught exception or unhandled
 * rejection after the record was created (the actuator is about to die, and the agent with it
 * loses its tools) records `lost` with cause `crash` BEFORE the process exits (exit 1), so the
 * harness never reads `held` or `idle` from a crashed actuator. A failure to write the record
 * still exits: the record then never says `closed` (#796), so the harness faults the attempt.
 * Nothing of the error is written anywhere: the record carries the code only.
 */
export function latchCrashAsLost(proc: CrashSource, record: ActuatorRecord): void {
  const crash = () => {
    try {
      record.markLost("crash");
    } catch {
      // The exit below still happens.
    }
    proc.exit(1);
  };
  proc.on("uncaughtException", crash);
  proc.on("unhandledRejection", crash);
}

/** The record states written without a cause (#743 round 3; `closed`, #796). */
const PLAIN_STATES = ["idle", "unconfirmed", "held", "closed"] as const;

export type ActuatorRecordReading =
  | { readonly state: (typeof PLAIN_STATES)[number] }
  | { readonly state: "lost"; readonly cause: HcuLossCause | "unknown" }
  | { readonly state: "missing" };

/**
 * The harness's side: what the trial directory's record says. `idle`, `unconfirmed`, `held` or
 * `closed` only for an exact, well-formed record of that state; a record that cannot be read as one is
 * `lost` (cause `unknown`).
 */
export function readActuatorRecord(dir: string): ActuatorRecordReading {
  let text: string;
  try {
    text = readFileSync(join(dir, HCU_ACTUATOR_RECORD), "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { state: "missing" };
    return { state: "lost", cause: "unknown" };
  }
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { state: "lost", cause: "unknown" };
    record = parsed as Record<string, unknown>;
  } catch {
    return { state: "lost", cause: "unknown" };
  }
  for (const state of PLAIN_STATES)
    if (
      record.schema === HCU_ACTUATOR_RECORD_SCHEMA &&
      record.state === state &&
      Object.keys(record).length === 2
    )
      return { state };
  const cause = (HCU_LOSS_CAUSES as readonly unknown[]).includes(record.cause)
    ? (record.cause as HcuLossCause)
    : "unknown";
  return { state: "lost", cause };
}
