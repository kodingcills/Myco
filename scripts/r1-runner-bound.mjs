/**
 * The hard trial bound for one public-R1 runner (#1122 round 2, B3). `spawnRunner` in
 * scripts/r1-launch.ts starts this file with the operator's node, synchronously, and this file
 * starts the runner:
 *
 *   node scripts/r1-runner-bound.mjs <timeoutS> <graceS> <command> [args...]
 *
 * - The runner starts in its own process group (a new session), with this process's stdio,
 *   working directory and environment, which are the launcher's.
 * - At `timeoutS` the runner's group is sent SIGTERM (OSWorld's runner then closes its
 *   desktops). A runner still running `graceS` later is sent SIGKILL, with its whole group, so
 *   no runner outlives the bound by more than the grace, whatever it does with SIGTERM.
 * - This process exits with the runner's own code (1 when the runner died from a signal, 127
 *   when it could not be started, 2 on a usage error). When it stopped the runner at the bound
 *   it first writes the line `RUNNER_TIMED_OUT` on fd 3, and `spawnRunner` reports the trial as
 *   timed out from that line alone, whatever the runner exited with (OSWorld's handler exits 0
 *   after SIGTERM).
 * - SIGINT and SIGTERM sent to this process are passed on to the runner's group unchanged.
 *   SIGHUP and SIGQUIT are passed on as SIGTERM (#1158): the pinned OSWorld runner and the
 *   agent's `Session` handle only SIGINT and SIGTERM, so a forwarded hangup would kill every
 *   process of the runner's group at once and `Session.close()` would never stop `claude`,
 *   which runs in a session of its own. As SIGTERM, the runner shuts down through its own
 *   handlers and `claude` is stopped through its normal path.
 * - When MYCO_R1_TRIAL_GROUPS names a file (scripts/r1-evidence-drive.sh sets it to the trial's
 *   register, #1158 round 3), the runner is started through a /bin/sh shim that, as the leader
 *   of the new session, appends its own pid (the new group's id) to that file and only then
 *   execs the command. The group is therefore registered before any code of the runner runs,
 *   and the driver finds its members even after this process and the launcher have died. A
 *   shim that cannot register exits 127 without starting the runner; a command the shim cannot
 *   exec exits 127 (not found) or 126 (not executable).
 *
 * Plain JavaScript and node builtins only, so the operator's node runs it without a loader.
 */
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const RUNNER_TIMED_OUT_LINE = "RUNNER_TIMED_OUT\n";
const USAGE_EXIT = 2;
const NOT_STARTED_EXIT = 127;

const [timeoutArg, graceArg, command, ...args] = process.argv.slice(2);
const timeoutS = Number(timeoutArg);
const graceS = Number(graceArg);
// setTimeout fires at once for a delay over 2^31 - 1 ms, so a bound that long is refused too.
const MAX_DELAY_MS = 2 ** 31 - 1;
if (
  !command ||
  !(timeoutS > 0 && timeoutS * 1000 <= MAX_DELAY_MS) ||
  !(graceS >= 0 && graceS * 1000 <= MAX_DELAY_MS)
)
  process.exit(USAGE_EXIT);

const REGISTER_SHIM = 'printf "%s\\n" "$$" >> "$MYCO_R1_TRIAL_GROUPS" || exit 127; exec "$@"';
const child = process.env.MYCO_R1_TRIAL_GROUPS
  ? spawn("/bin/sh", ["-c", REGISTER_SHIM, "r1-trial-group", command, ...args], {
      stdio: "inherit",
      detached: true,
    })
  : spawn(command, args, { stdio: "inherit", detached: true });
let timedOut = false;
let killTimer;

/** Signal the runner's whole group; a group that is already gone is not an error. */
function signalGroup(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // ESRCH: nothing of the runner's group is left to signal.
  }
}

const boundTimer = setTimeout(() => {
  timedOut = true;
  signalGroup("SIGTERM");
  killTimer = setTimeout(() => signalGroup("SIGKILL"), graceS * 1000);
}, timeoutS * 1000);

/** What each signal sent to this process becomes when it is passed on to the runner's group. */
const FORWARDED = { SIGINT: "SIGINT", SIGTERM: "SIGTERM", SIGHUP: "SIGTERM", SIGQUIT: "SIGTERM" };
for (const [signal, forwarded] of Object.entries(FORWARDED))
  process.on(signal, () => signalGroup(forwarded));

child.on("error", () => {
  clearTimeout(boundTimer);
  process.exit(NOT_STARTED_EXIT);
});

child.on("exit", (code) => {
  clearTimeout(boundTimer);
  clearTimeout(killTimer);
  if (timedOut) {
    try {
      writeSync(3, RUNNER_TIMED_OUT_LINE);
    } catch {
      // No fd 3: run by hand, with nobody to report the timeout to.
    }
  }
  process.exit(code ?? 1);
});
