/**
 * #743: how the agent's actuator tells the HARNESS that HCU was lost mid-trial.
 *
 * The actuator (`scripts/myco-hcu.ts`) is started by Claude Code, not by the harness, so its
 * only channel back is the trial directory: `claudeDriver` starts `claude` with
 * `cwd: <trialDir>` (`src/pilot/claude-transport.ts`), Claude Code starts its stdio MCP
 * servers there, and each attempt has its own trial directory (`runner.ts`: one per trial
 * key). The actuator writes ONE fixed-name record there, `HCU_ACTUATOR_RECORD`:
 *
 *  - at start, `{"schema", "state": "serving"}`, created exclusively (`wx`). If the file is
 *    already there, this actuator is a RESTART within the same attempt (the first process died,
 *    and its HCU session and budget count died with it): it records `lost` with cause
 *    `restart` and refuses every call;
 *  - the moment HCU is judged lost (`../baseline/hcu-shell/hcu-loss.ts`), `{"schema", "state":
 *    "lost", "cause"}`. Nothing ever turns `lost` back into `serving`: only the exclusive
 *    create writes `serving`.
 *
 * After `claude` exits the harness reads it (`liveVmDriver`, `src/pilot/vm-capture.ts`) and
 * accepts the agent's outcome ONLY when the record is there and says exactly `serving`. A
 * missing record (the actuator never started, or ran somewhere else, so loss could not have
 * been reported) or anything else is a harness fault (`transport-error`) before the capture:
 * the partial run is never scored. Fail closed.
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
}

const line = (body: object) =>
  `${JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, ...body })}\n`;

/** The actuator's side: create the record in `dir` (its working directory, the trial dir). */
export function startActuatorRecord(dir: string): ActuatorRecord {
  const path = join(dir, HCU_ACTUATOR_RECORD);
  const markLost = (cause: HcuLossCause) => writeFileSync(path, line({ state: "lost", cause }));
  let restarted = false;
  try {
    writeFileSync(path, line({ state: "serving" }), { flag: "wx" });
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    restarted = true;
    markLost("restart");
  }
  return { restarted, markLost };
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

export type ActuatorRecordReading =
  | { readonly state: "serving" }
  | { readonly state: "lost"; readonly cause: HcuLossCause | "unknown" }
  | { readonly state: "missing" };

/**
 * The harness's side: what the trial directory's record says. `serving` only for an exact,
 * well-formed serving record; a record that cannot be read as one is `lost` (cause `unknown`).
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
  if (
    record.schema === HCU_ACTUATOR_RECORD_SCHEMA &&
    record.state === "serving" &&
    Object.keys(record).length === 2
  )
    return { state: "serving" };
  const cause = (HCU_LOSS_CAUSES as readonly unknown[]).includes(record.cause)
    ? (record.cause as HcuLossCause)
    : "unknown";
  return { state: "lost", cause };
}
