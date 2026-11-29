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
 *    own session ending, `session-exit`), `{"schema", "state": "lost", "cause"}`, and, FIRST,
 *    the same line in the sticky loss marker `HCU_ACTUATOR_LOST_MARKER` (created exclusively by
 *    the first loss of any actuator process in the trial, never rewritten);
 *  - #796, `closed`: written once, when the actuator's input ENDED (Claude Code closed its
 *    stdin, a clean MCP shutdown), every request was answered, and `Actuator.shutdown` judged
 *    the end clean (no loss, the tools were listed, and the shutdown screenshot on the agent's
 *    own session succeeded if one was opened). Only when this process last wrote `held` or
 *    `idle`. No signal or exit handler writes it, so an actuator that is killed (SIGTERM,
 *    SIGKILL) or never started leaves `held`, `idle`, `unconfirmed` or no record.
 *
 * #799 round 2, B1: every line carries the writing process's `instance` (pid plus a random
 * start nonce). `unconfirmed`, `held` and `closed` are written only under the record lock and
 * only while no loss marker exists and the record is byte for byte what THIS process last
 * wrote; anything else is a doubt, refused and recorded as a loss (`restart`). So a loss
 * recorded by one actuator process (a restart's `restart`, a crash's `crash`) is never replaced
 * by another process's `held` or `closed`, and the harness, which reads the marker first, sees
 * `lost` whatever is written after it. Within one process `lost` and `closed` are final.
 *
 * After `claude` exits the harness reads it (`liveVmDriver`, `src/pilot/vm-capture.ts`) and
 * accepts the agent's outcome ONLY when there is no loss marker and the record says exactly
 * `closed`, and
 * then only after its fresh-session backstop passes too. `held` and `idle` are the last
 * states a LIVE actuator wrote; a later kill leaves them in place, so they are faults (#796).
 * A missing record (the actuator never started, or ran somewhere else, so loss could not have
 * been reported), `unconfirmed`, `lost` or anything else is a harness fault (`transport-error`)
 * before the capture: the partial run is never scored. Fail closed.
 *
 * The record holds codes only: no HCU text, no path, no value from the environment. The
 * agent cannot write it: its launch grants no host tool (`--tools ""`, `src/pilot/config.ts`).
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HCU_LOSS_CAUSES, type HcuLossCause } from "../baseline/hcu-shell/hcu-loss.ts";

export const HCU_ACTUATOR_RECORD = "hcu-actuator.json";
export const HCU_ACTUATOR_RECORD_SCHEMA = "myco.pilot.hcu-actuator/1" as const;
/**
 * #799 round 2, B1: the sticky loss marker beside the record. Created exclusively by the FIRST
 * `markLost` of any actuator process in the trial directory, never rewritten, never removed by
 * an actuator. While it exists the harness reads the trial as `lost`, whatever the record says.
 */
export const HCU_ACTUATOR_LOST_MARKER = "hcu-actuator.lost.json";
/** #799 round 2, B1: the lock every record write holds across its read-check-write. */
export const HCU_ACTUATOR_RECORD_LOCK = "hcu-actuator.json.lock";
/** How long a write waits for the lock before it gives up (and fails closed). */
export const HCU_ACTUATOR_LOCK_WAIT_MS = 1_000;
/** One actuator process's identity in the record: its pid and a random start nonce. */
const INSTANCE_PATTERN = /^[1-9][0-9]*-[0-9a-f]{16}$/;

export interface ActuatorRecord {
  /** True when this trial's record was already there: the actuator restarted mid-trial. */
  readonly restarted: boolean;
  /** This process's identity in the record (`<pid>-<16 hex nonce>`). */
  readonly instance: string;
  markLost(cause: HcuLossCause): void;
  /** #743 round 3: about to open the session or send an action (nothing confirmed yet). */
  markUnconfirmed(): void;
  /** #743 round 3: the agent's own, still-alive session just produced a screenshot. */
  markHeld(): void;
  /**
   * #796: the actuator's input ended cleanly (Claude Code closed the MCP server's stdin) and
   * the actuator judged its shutdown clean (`Actuator.shutdown`). Writes the FINAL state
   * `closed`, and only when (a) this process last wrote `held` or `idle`, never `unconfirmed`
   * or `lost`, and (b) ON DISK, under the record lock, no loss marker exists and the record is
   * byte for byte what this process last wrote (#799 round 2, B1: no other actuator process
   * has written since). After `closed` this process writes nothing again. Returns true when
   * `closed` was written.
   *
   * Called ONLY from the normal end of the stdio loop (`scripts/myco-hcu.ts`), never from a
   * signal or exit handler: a killed actuator (SIGTERM, SIGKILL) must leave no `closed`.
   */
  markClosed(): boolean;
}

const line = (body: object) =>
  `${JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, ...body })}\n`;

const errorCode = (error: unknown) => (error as { code?: unknown }).code;

/** A synchronous pause (the record's writes are synchronous by design). */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run `body` holding the record lock (an exclusively created lock file), or return false when
 * the lock could not be taken within `HCU_ACTUATOR_LOCK_WAIT_MS`. A lock left behind by a
 * process killed inside its few-microsecond critical section is never broken: every later
 * `held` or `closed` is then refused, so the trial is a harness fault (fail closed).
 */
function withLock(lockPath: string, body: () => void): boolean {
  const deadline = Date.now() + HCU_ACTUATOR_LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx"));
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST" || Date.now() >= deadline) return false;
      pause(5);
    }
  }
  try {
    body();
  } finally {
    rmSync(lockPath, { force: true });
  }
  return true;
}

/**
 * The actuator's side: create the record in `dir` (its working directory, the trial dir).
 *
 * #799 round 2, B1: the record file is shared by EVERY actuator process started in the trial
 * directory (a restart starts a second one while the first may still be finishing), so
 * "final" is enforced on disk, not only in this process's memory:
 *  - every line this process writes carries its `instance` (pid plus a random start nonce);
 *  - `markUnconfirmed`, `markHeld` and `markClosed` write only under the record lock, and only
 *    when no loss marker exists and the record is byte for byte the line this process last
 *    wrote. Anything else (another process wrote, the record is gone or unreadable, or the
 *    lock cannot be taken) is a doubt: the write is refused and this process records `lost`
 *    (`restart`: another actuator process touched this trial's record);
 *  - `markLost` first creates the sticky loss marker (exclusively; an existing one is kept),
 *    then writes `lost` to the record under the lock. The harness reads the marker first, so
 *    no later write by any process can turn a recorded loss back into `held` or `closed`.
 */
export function startActuatorRecord(
  dir: string,
  instance = `${process.pid}-${randomBytes(8).toString("hex")}`,
): ActuatorRecord {
  if (!INSTANCE_PATTERN.test(instance)) throw new Error("invalid actuator instance");
  const path = join(dir, HCU_ACTUATOR_RECORD);
  const markerPath = join(dir, HCU_ACTUATOR_LOST_MARKER);
  const lockPath = join(dir, HCU_ACTUATOR_RECORD_LOCK);
  // What this process last wrote. `lost` and `closed` are final for this process (#796: a loss
  // after its own `closed` is after the agent's end).
  let state: "idle" | "unconfirmed" | "held" | "lost" | "closed" = "idle";
  // The exact line this process last wrote to the record (null: it has written none).
  let lastWritten: string | null = null;
  const final = () => state === "lost" || state === "closed";
  /** Under the lock: the record on disk is still exactly this process's last line. */
  const unchangedOnDisk = (): boolean => {
    if (lastWritten === null || existsSync(markerPath)) return false;
    try {
      return readFileSync(path, "utf8") === lastWritten;
    } catch {
      return false;
    }
  };
  const markLost = (cause: HcuLossCause) => {
    if (state === "closed") return;
    state = "lost";
    const text = line({ state: "lost", cause, instance });
    let failure: unknown = null;
    try {
      writeFileSync(markerPath, text, { flag: "wx" });
    } catch (error) {
      // An earlier loss (this process's or another's) already made the trial lost.
      if (errorCode(error) !== "EEXIST") failure = error;
    }
    // The record follows the marker; if the lock cannot be taken the marker alone decides.
    withLock(lockPath, () => {
      writeFileSync(path, text);
      lastWritten = text;
    });
    if (failure !== null) throw failure;
  };
  /** Write `next` only if the record on disk is still this process's; otherwise a loss. */
  const guardedWrite = (next: "unconfirmed" | "held" | "closed"): boolean => {
    let written = false;
    withLock(lockPath, () => {
      if (!unchangedOnDisk()) return;
      const text = line({ state: next, instance });
      writeFileSync(path, text);
      lastWritten = text;
      written = true;
    });
    if (written) {
      state = next;
      return true;
    }
    // Another actuator process wrote this trial's record (or it is gone, unreadable or locked
    // past the wait): this process can no longer vouch for anything. Fail closed.
    markLost("restart");
    return false;
  };
  const mark = (next: "unconfirmed" | "held") => {
    if (final()) return;
    guardedWrite(next);
  };
  const markClosed = (): boolean => {
    if (state !== "held" && state !== "idle") return false;
    return guardedWrite("closed");
  };
  let restarted = false;
  try {
    const text = line({ state: "idle", instance });
    writeFileSync(path, text, { flag: "wx" });
    lastWritten = text;
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    restarted = true;
    markLost("restart");
  }
  return {
    instance,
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

/** A record or marker file parsed as a JSON object, or null when it is not one. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const lossCause = (record: Record<string, unknown> | null): HcuLossCause | "unknown" =>
  record !== null && (HCU_LOSS_CAUSES as readonly unknown[]).includes(record.cause)
    ? (record.cause as HcuLossCause)
    : "unknown";

/**
 * The harness's side: what the trial directory's record says.
 *
 * #799 round 2, B1: the sticky loss marker is read FIRST. If it exists in any form (even
 * unreadable), the trial is `lost` with the marker's cause (`unknown` if it has none), whatever
 * the record says: a later write by an older actuator process cannot hide a loss.
 *
 * Otherwise `idle`, `unconfirmed`, `held` or `closed` only for an exact, well-formed record of
 * that state: exactly the keys `schema`, `state` and `instance`, the instance well formed. A
 * record that cannot be read as one is `lost` (cause `unknown`); no record is `missing`.
 */
export function readActuatorRecord(dir: string): ActuatorRecordReading {
  try {
    const marker = readFileSync(join(dir, HCU_ACTUATOR_LOST_MARKER), "utf8");
    return { state: "lost", cause: lossCause(parseObject(marker)) };
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return { state: "lost", cause: "unknown" };
  }
  let text: string;
  try {
    text = readFileSync(join(dir, HCU_ACTUATOR_RECORD), "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { state: "missing" };
    return { state: "lost", cause: "unknown" };
  }
  const record = parseObject(text);
  if (record === null) return { state: "lost", cause: "unknown" };
  for (const state of PLAIN_STATES)
    if (
      record.schema === HCU_ACTUATOR_RECORD_SCHEMA &&
      record.state === state &&
      typeof record.instance === "string" &&
      INSTANCE_PATTERN.test(record.instance) &&
      Object.keys(record).length === 3
    )
      return { state };
  return { state: "lost", cause: lossCause(record) };
}
