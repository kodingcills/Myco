/**
 * #743: how the agent's actuator tells the HARNESS that HCU was lost mid-trial.
 *
 * The actuator (`scripts/myco-hcu.ts`) is started by Claude Code, not by the harness, so its
 * only channel back is the trial directory: each attempt has its own (`runner.ts`: one per
 * trial key), and the plan passes the actuator `--state-file <trialDir>/actuator-state.json`,
 * a path the launch audit pins next to the trial's `mcp.json`. #833 hardening: the actuator
 * takes the directory of that path, never its working directory (Claude Code is started with
 * `cwd: <trialDir>`, but a wrong working directory must not misplace the record). It writes
 * ONE fixed-name record there, `HCU_ACTUATOR_RECORD`:
 *
 *  - at start, `{"schema", "state": "idle"}` (no HCU session opened yet), created exclusively
 *    (`wx`). If the file is already there, this actuator is a RESTART within the same attempt
 *    (the first process died, and its HCU session and budget count died with it): it records
 *    `lost` with cause `restart` and refuses every call (in a real restart the first
 *    actuator's state file is there too, so the CLI's first state write fails and the
 *    restarted actuator exits before answering; #833 D2: its cause stays `restart`);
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
 *    turns `lost` back into anything else: after `markLost` the other writes do nothing, and
 *    (#833 D2) the first cause written is final: a later `markLost` writes nothing.
 *
 * After `claude` exits the harness reads it (`liveVmDriver`, `src/pilot/vm-capture.ts`) and
 * accepts the agent's outcome ONLY when the record is there and says exactly `held`, or
 * exactly `idle` (the agent never touched the GUI, so it had no session to lose), and then only
 * after its fresh-session backstop passes too. A missing record (the actuator never started, or
 * ran somewhere else, so loss could not have been reported), `unconfirmed`, `lost` or anything
 * else is a harness fault (`transport-error`) before the capture: the partial run is never
 * scored. Fail closed.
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
}

const line = (body: object) =>
  `${JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, ...body })}\n`;

/** The actuator's side: create the record in `dir` (the trial dir: `dirname(--state-file)`). */
export function startActuatorRecord(dir: string): ActuatorRecord {
  const path = join(dir, HCU_ACTUATOR_RECORD);
  // Sticky: once `lost` is written, nothing else is ever written again.
  let lost = false;
  // #833 D2: the FIRST `lost` cause that reached the file is final. A restarted actuator
  // (`restart`) whose first state-record write then fails (the first actuator's state file is
  // already there) dies through the crash latch, and that later `crash` must not overwrite
  // `restart`. A write that failed is not final: a later cause may still be recorded.
  let lostWritten = false;
  const markLost = (cause: HcuLossCause) => {
    lost = true;
    if (lostWritten) return;
    writeFileSync(path, line({ state: "lost", cause }));
    lostWritten = true;
  };
  const mark = (state: "unconfirmed" | "held") => {
    if (!lost) writeFileSync(path, line({ state }));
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
 * harness never reads `serving` from a dead actuator. A failure to write the record still exits:
 * the harness's post-agent check (`confirmHcuDesktop`) is the other line of defence. Nothing of
 * the error is written anywhere: the record carries the code only.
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

/** The record states written without a cause (#743 round 3). */
const PLAIN_STATES = ["idle", "unconfirmed", "held"] as const;

export type ActuatorRecordReading =
  | { readonly state: (typeof PLAIN_STATES)[number] }
  | { readonly state: "lost"; readonly cause: HcuLossCause | "unknown" }
  | { readonly state: "missing" };

/**
 * The harness's side: what the trial directory's record says. `idle`, `unconfirmed` or `held`
 * only for an exact, well-formed record of that state; a record that cannot be read as one is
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
