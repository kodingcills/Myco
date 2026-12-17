/**
 * The run-stamp check for scripts/r1-evidence-drive.sh (#1158 round 2, B2). The driver runs it
 * after the launch and writes a RECORD.md line only when it exits 0:
 *
 *   tsx scripts/r1-stamp-check.ts RUN_DIR RUN_ID TASK_ID ARM LAUNCHED [MODE]
 *
 * LAUNCHED is what the driver itself did (#1186 round 3, B3): `host` for a launch on the host,
 * or the runner digest (`sha256:<64 hex>`) it resolved with `docker image inspect` and passed to
 * the launcher. The stamp must match it (exit 33 otherwise).
 *
 * MODE (#1399) is the driver's mode and chooses the pre-registration the check holds the trial
 * to: omitted or `r1`, R1's `R1_CURRENT_PREREG` (as before #1399); `r2`, R2's `R2_CURRENT_PREREG`
 * (src/benchmark/upstream/prereg.ts). Anything else is usage (exit 2). Only the driver chooses it,
 * on argv; nothing the runner writes (the run dir, the stamp or the ledger) is consulted. It
 * reads the file where it always read R1's, once the stamp itself has passed (codes 20 to 29
 * come first and read none), and then writes one line on stderr naming what it read, which the
 * driver copies to the run's progress.log:
 *
 *   STAMP_PREREG mode <r1|r2> file <repo path> sha256 <file sha256> status <status|none>
 *     fleet <imageDigest|absent|invalid> runner <runnerImageDigest|absent|invalid>
 *
 * (one line). The file's SHA-256 is of the exact bytes the checks below parse.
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
 *   29 RECORDING_UPDATE_NOT_OFF (#1177, v6: no `recordingUpdate`, or not "off")
 *   30 IMAGE_DIGEST_NOT_REGISTERED (v6: a desktop ledger line names an image digest other than
 *      the current pre-registration's `harness.provider.imageDigest`; no ledger is not refused
 *      here, the grader refuses it as IMAGE_DIGEST_MISSING)
 *   31 RUNNER_HOST_NOT_LINUX (#1193: arm `self-check` stamp lacks `runnerHost` or `os !== "linux"`)
 *   32 RUNNER_USERNS_BLOCKED (#1193: arm `self-check` stamp shows blocked user namespaces in
 *      `runnerHost.userns`: `apparmorRestrictUnprivilegedUserns` not `"0"`/null,
 *      `unprivilegedUsernsClone` not `"1"`/null, or `maxUserNamespaces` not a positive integer)
 *   33 RUNNER_IMAGE_DIGEST_NOT_REGISTERED (#1186 round 2, v7: `runnerImageProblems` in
 *      r1-grade.ts: the stamp has no `runnerImageDigest`; it has null without a proven host
 *      launch (`runnerHost.container` not `false`, or `runnerHost` missing or malformed) or on
 *      arm `self-check`; it has a digest with `runnerHost.container` not `true`; it does not
 *      match LAUNCHED (null for `host`, that digest otherwise; a LAUNCHED that is neither
 *      refuses); or a runner digest differs from the current pre-registration's
 *      `harness.runner.runnerImageDigest`, or that registration is not a `sha256:<64 hex>`
 *      string, so the placeholder PENDING_REBUILD_FROM_MAIN refuses every runner trial. Only a
 *      proven host launch of arm (a) or (b) records null and is not held to the registration)
 *   35 RUNNER_IMAGE_DIGEST_NOT_IN_PREREG (#1399, MODE r2 only: the R2 pre-registration has no
 *      `harness.runner.runnerImageDigest` field at all, as the unfrozen draft has none; every
 *      check of 33 that needs no registration still runs first and refuses 33. Fail closed: no
 *      R2 runner trial passes until the R2 pre-registration pins a runner digest)
 *   2  usage
 *
 * In "the current pre-registration" above, read the file MODE chooses.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { R1_CURRENT_PREREG, R2_CURRENT_PREREG } from "../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  RUN_STAMP_FILE,
  type RunStamp,
  runnerImageProblems,
  runStampProblems,
} from "../src/benchmark/upstream/r1-grade.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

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
  RECORDING_UPDATE_NOT_OFF: 29,
  IMAGE_DIGEST_NOT_REGISTERED: 30,
  RUNNER_HOST_NOT_LINUX: 31,
  RUNNER_USERNS_BLOCKED: 32,
  RUNNER_IMAGE_DIGEST_NOT_REGISTERED: 33,
  RUNNER_IMAGE_DIGEST_NOT_IN_PREREG: 35,
} as const;

function refuse(code: keyof typeof REFUSALS): never {
  process.stderr.write(`${code}\n`);
  process.exit(REFUSALS[code]);
}

const [runDir, runId, taskId, arm, launched, mode = "r1", ...extra] = process.argv.slice(2);
if (
  !runDir ||
  !runId ||
  !taskId ||
  !arm ||
  launched === undefined ||
  (mode !== "r1" && mode !== "r2") ||
  extra.length > 0
) {
  process.stderr.write("Usage: r1-stamp-check.ts RUN_DIR RUN_ID TASK_ID ARM LAUNCHED [r1|r2]\n");
  process.exit(2);
}

// #1399: the pre-registration the driver's mode names. It is read where R1's always was, once
// the stamp itself has passed (so a refusal from 20 to 29 reads none).
const preregPath = mode === "r2" ? R2_CURRENT_PREREG : R1_CURRENT_PREREG;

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
if (
  problems.includes("RUN_STAMP_RECORDING_UPDATE_MISSING") ||
  problems.includes("RUN_STAMP_RECORDING_UPDATE_WRONG")
)
  refuse("RECORDING_UPDATE_NOT_OFF");
if (problems.length > 0) refuse("STAMP_INVALID");

// #1399: read once; the hash and the checks below both use these bytes.
const preregBytes = readFileSync(join(REPO_ROOT, preregPath));
const prereg = JSON.parse(preregBytes.toString("utf8")) as {
  status?: unknown;
  harness?: { provider?: { imageDigest?: unknown }; runner?: { runnerImageDigest?: unknown } };
};
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const runnerSection: unknown = prereg.harness?.runner;
const runnerPinned =
  !!runnerSection &&
  typeof runnerSection === "object" &&
  !Array.isArray(runnerSection) &&
  Object.hasOwn(runnerSection, "runnerImageDigest");
const shown = (present: boolean, v: unknown) =>
  !present ? "absent" : typeof v === "string" && SHA256_DIGEST.test(v) ? v : "invalid";
const fleetDigest = prereg.harness?.provider?.imageDigest;
const preregLine = [
  "STAMP_PREREG mode",
  mode,
  "file",
  preregPath,
  "sha256",
  createHash("sha256").update(preregBytes).digest("hex"),
  "status",
  typeof prereg.status === "string" && /^[a-z]+$/.test(prereg.status) ? prereg.status : "none",
  "fleet",
  shown(fleetDigest !== undefined, fleetDigest),
  "runner",
  shown(runnerPinned, prereg.harness?.runner?.runnerImageDigest),
].join(" ");
process.stderr.write(`${preregLine}\n`);

// v6: every desktop the run started ran the pre-registered fleet image digest.
let ledger: string | null = null;
try {
  ledger = readFileSync(join(runDir, DESKTOP_LEDGER_FILE), "utf8");
} catch {
  ledger = null;
}
if (ledger !== null) {
  const registered = prereg.harness?.provider?.imageDigest;
  for (const line of ledger.split("\n").filter((l) => l.trim().length > 0)) {
    let digest: unknown = null;
    try {
      digest = (JSON.parse(line) as { imageDigest?: unknown }).imageDigest;
    } catch {
      digest = null;
    }
    if (typeof registered !== "string" || digest !== registered)
      refuse("IMAGE_DIGEST_NOT_REGISTERED");
  }
}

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

// #1193: arm (c)'s self-check sandbox is Linux-only and needs unprivileged user namespaces.
// Arms (a) and (b) are unaffected.
if (arm === "self-check") {
  const rh: unknown = stamp.runnerHost;
  if (!rh || typeof rh !== "object" || Array.isArray(rh)) refuse("RUNNER_HOST_NOT_LINUX");
  const host = rh as { os?: unknown; userns?: unknown };
  if (host.os !== "linux") refuse("RUNNER_HOST_NOT_LINUX");
  const u: unknown = host.userns;
  if (!u || typeof u !== "object" || Array.isArray(u)) refuse("RUNNER_USERNS_BLOCKED");
  const userns = u as Record<string, unknown>;
  const apparmor = userns.apparmorRestrictUnprivilegedUserns;
  const clone = userns.unprivilegedUsernsClone;
  const maxNs = userns.maxUserNamespaces;
  if (apparmor !== null && apparmor !== "0") refuse("RUNNER_USERNS_BLOCKED");
  if (clone !== null && clone !== "1") refuse("RUNNER_USERNS_BLOCKED");
  if (typeof maxNs !== "string" || !/^[1-9][0-9]*$/.test(maxNs)) refuse("RUNNER_USERNS_BLOCKED");
}

// v7 (#1186 rounds 2 and 3): the runner image the trial ran in, as docker resolved it and the
// launcher sealed it in the stamp, is the registered `harness.runner.runnerImageDigest`, and the
// stamp matches what the driver itself did (LAUNCHED: `host`, or the digest it resolved). Fail
// closed: a missing field, null without a proven host launch (`runnerHost.container === false`)
// or on arm (c), a malformed or contradictory `runnerHost`, a driver mismatch, a registration
// mismatch, or a registration that is not a sha256 digest (the placeholder) refuses. It runs
// after arm (c)'s runnerHost check, so a non-Linux or missing runnerHost still reads 31 or 32.
// #1399: an R2 pre-registration with no runner digest field (the unfrozen draft) fails closed
// with its own code, after the checks that need no registration (the stamp against LAUNCHED as
// the only digest it may name), which still read 33. R1 mode is unchanged: a v7 without the
// field refuses 33 as before.
if (mode === "r2" && !runnerPinned) {
  const driverDid = { launched };
  if (runnerImageProblems(stamp, launched, driverDid).length > 0)
    refuse("RUNNER_IMAGE_DIGEST_NOT_REGISTERED");
  refuse("RUNNER_IMAGE_DIGEST_NOT_IN_PREREG");
}
if (runnerImageProblems(stamp, prereg.harness?.runner?.runnerImageDigest, { launched }).length > 0)
  refuse("RUNNER_IMAGE_DIGEST_NOT_REGISTERED");

process.stdout.write(`${seconds}\t${source}\t${stamp.sha256}\n`);
