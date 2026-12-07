/**
 * The run-stamp check for scripts/r1-evidence-drive.sh (#1158 round 2, B2). The driver runs it
 * after the launch and writes a RECORD.md line only when it exits 0:
 *
 *   tsx scripts/r1-stamp-check.ts RUN_DIR RUN_ID TASK_ID ARM
 *
 * The stamp is checked exactly as the grader checks it (`runStampProblems` in
 * src/benchmark/upstream/r1-grade.ts: schema, the `runStampSha256` digest, run, task, result
 * path, harness and route), then for this driver's arm and an explicit turn timeout of a whole
 * number of seconds from 1 to the 100 s task cap. On success it prints
 * `<seconds>\t<source>\t<sha256>` and exits 0. Otherwise it prints the refusal code on stderr
 * and exits with that code's number:
 *
 *   20 STAMP_MISSING            21 STAMP_UNPARSEABLE        22 TURN_TIMEOUT_MISSING
 *   23 TURN_TIMEOUT_NOT_EXPLICIT 24 STAMP_MISMATCH (another run, task or arm)
 *   25 STAMP_DIGEST_MISMATCH (edited after the launcher wrote it)
 *   26 STAMP_INVALID (not a run stamp: schema, result path, harness or route)
 *   27 TURN_TIMEOUT_OUT_OF_RANGE (not a whole number of seconds from 1 to 100)
 *   2  usage
 */
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  RUN_STAMP_FILE,
  type RunStamp,
  runStampProblems,
} from "../src/benchmark/upstream/r1-grade.ts";

const TURN_TIMEOUT_CAP_S = 100;

const REFUSALS = {
  STAMP_MISSING: 20,
  STAMP_UNPARSEABLE: 21,
  TURN_TIMEOUT_MISSING: 22,
  TURN_TIMEOUT_NOT_EXPLICIT: 23,
  STAMP_MISMATCH: 24,
  STAMP_DIGEST_MISMATCH: 25,
  STAMP_INVALID: 26,
  TURN_TIMEOUT_OUT_OF_RANGE: 27,
} as const;

function refuse(code: keyof typeof REFUSALS): never {
  process.stderr.write(`${code}\n`);
  process.exit(REFUSALS[code]);
}

const [runDir, runId, taskId, arm, ...extra] = process.argv.slice(2);
if (!runDir || !runId || !taskId || !arm || extra.length > 0) {
  process.stderr.write("Usage: r1-stamp-check.ts RUN_DIR RUN_ID TASK_ID ARM\n");
  process.exit(2);
}

let text: string;
try {
  text = readFileSync(join(runDir, RUN_STAMP_FILE), "utf8");
} catch (e) {
  if ((e as NodeJS.ErrnoException).code === "ENOENT") refuse("STAMP_MISSING");
  refuse("STAMP_UNPARSEABLE");
}
let parsed: unknown;
try {
  parsed = JSON.parse(text);
} catch {
  refuse("STAMP_UNPARSEABLE");
}
const problems = runStampProblems(parsed, {
  runId,
  taskId,
  runDirName: basename(resolve(runDir)),
});
if (problems.includes("RUN_STAMP_UNPARSEABLE")) refuse("STAMP_UNPARSEABLE");
if (problems.includes("RUN_STAMP_DIGEST_MISMATCH")) refuse("STAMP_DIGEST_MISMATCH");
if (problems.includes("RUN_STAMP_SCHEMA")) refuse("STAMP_INVALID");
const stamp = parsed as RunStamp;
if (
  problems.includes("RUN_STAMP_OTHER_RUN") ||
  problems.includes("RUN_STAMP_OTHER_TASK") ||
  stamp.arm !== arm
)
  refuse("STAMP_MISMATCH");
if (problems.length > 0) refuse("STAMP_INVALID");

const tt: unknown = stamp.turnTimeout;
if (!tt || typeof tt !== "object" || Array.isArray(tt)) refuse("TURN_TIMEOUT_MISSING");
const { seconds, source } = tt as { seconds?: unknown; source?: unknown };
if (seconds === undefined) refuse("TURN_TIMEOUT_MISSING");
if (
  typeof seconds !== "number" ||
  !Number.isInteger(seconds) ||
  seconds < 1 ||
  seconds > TURN_TIMEOUT_CAP_S
)
  refuse("TURN_TIMEOUT_OUT_OF_RANGE");
if (source !== "explicit") refuse("TURN_TIMEOUT_NOT_EXPLICIT");
process.stdout.write(`${seconds}\t${source}\t${stamp.sha256}\n`);
