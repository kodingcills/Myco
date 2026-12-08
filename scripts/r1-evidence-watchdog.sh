#!/bin/bash
# The watchdog for one R1 evidence trial (#1158): it starts scripts/r1-evidence-drive.sh once,
# detached in a session of its own, and watches it until it exits.
#
#   nohup bash scripts/r1-evidence-watchdog.sh OSWORLD_CHECKOUT MYCO_CHECKOUT VENV_PYTHON IMAGE \
#     TASK_ID ARM RUN_PREFIX RESULTS_ROOT CLAUDE GATE_CMD &
#
# - The arguments are the driver's, passed to it unchanged. The driver run is the one in
#   MYCO_CHECKOUT (<MYCO_CHECKOUT>/scripts/r1-evidence-drive.sh), the checkout the driver takes
#   every other script from. A missing driver is refused (exit 2), and so are a wrong argument
#   count and a TASK_ID or RUN_PREFIX the driver would refuse (exit 2), since they name the log.
# - The log is <results root>/drive-logs/<run prefix>-<task id>.watchdog.log, next to the
#   driver's own log directory (drive-logs/<run id>/), which the driver refuses to find already
#   made (OUTPUT_EXISTS) and creates only once it holds the VM lock. A watchdog log that already
#   exists is refused (exit 3), so a run id is watched once. The driver's stdout and stderr are
#   appended to the same log; every line the watchdog writes carries the word WATCHDOG.
# - A driver refusal uses up the run id here too, although the driver itself leaves it free:
#   after a held lock (END driver_exit=10) or a disk refusal (driver_exit=3), with no
#   drive-logs/<run id>/ directory, a retry with the same run id is refused with exit 3 because
#   this log exists. To retry, rename the log aside first (keep it: it records the refusal), for
#   example to <run id>.watchdog.refused-1.log, or use a new run prefix. The watchdog does not do
#   this itself, so the noclobber check below stays the one guard that two watchdogs never
#   share a log.
# - The driver starts in a new session (python3's os.setsid, then exec, so its pid is its
#   session and process group id), with stdin from /dev/null. A hangup on the operator's
#   terminal, or a signal to the watchdog's group, never reaches it. SIGINT and SIGQUIT, which
#   bash ignores in a background job, are restored to their defaults first, so the driver's own
#   traps for them work as they do when it is run directly. setsid(1) is not used: it is
#   missing on macOS, and on Linux it forks when its caller leads a group, so the pid this
#   watchdog records would not be the driver's.
# - Every MYCO_R1_WATCHDOG_INTERVAL_S seconds (default 30, 1 to 300) it logs a LIVE line: the
#   elapsed time, the free disk of the results root and the last line of the driver's
#   progress.log.
# - Outer bounds, checked every second:
#   - Wall cap, 2400 s from the driver's start. The driver's own bound ends the launch at
#     1800 s, the runner bound kills its group at most 60 s later, the driver's sweep takes at
#     most its 60 s grace plus bounded post-SIGKILL verification and 5 s-capped docker calls
#     (<= 90 s worst case at defaults, measured 85.1 s; <= 95 s if a group signal interrupts an
#     in-flight 5 s call during the post-LAUNCH_END sweep), and the stamp check and the RECORD
#     line follow. So the cap leaves over 7 minutes (2400 - 1955 s) above the driver's worst case
#     and never pre-empts it; it acts only on a driver that hangs.
#   - Disk floor, 2 GiB free on the results root. The driver refuses to start below 10 GiB
#     (DISK_FLOOR_KIB); the watchdog's floor is lower so a trial that starts above 10 GiB is
#     never stopped for the space it is expected to use, and stops one that is filling the disk
#     before the Mac's 1.5 GB pause line. A df that cannot be read is logged and never acts.
#   On a breach it logs BREACH with the reason, sends SIGTERM to the driver's process group
#   (the driver then stops the trial and frees the lock itself, or starts the exit-125 keeper),
#   and SIGKILL to the group if the driver is still alive 120 s later (at least 25 s above the
#   driver's worst-case 95 s interrupted sweep, and 30 s above its 90 s direct sweep, even when
#   docker hangs or is slow). For a Linux-runner container trial (MYCO_R1_RUNNER_IMAGE set or arm
#   self-check), MYCO_R1_WATCHDOG_KILL_GRACE_S below drive_kill_grace + 35 s (95 s at the 60 s
#   driver default) is refused with KILL_GRACE_BELOW_SWEEP (exit 2) so a test override cannot
#   SIGKILL the driver before the keeper exists. SIGKILL is sent only while the driver lives:
#   once it has exited, its group may hold the lock keeper (driver exit 125), which must outlive
#   it.
# - SIGHUP, SIGINT, SIGQUIT and SIGTERM to the watchdog are logged (SIGNAL) and stop the driver
#   the same way. Under nohup a hangup is ignored and the trial goes on.
# - Whatever ends it, it logs one END line: the driver's exit code (or "unknown" when the
#   driver never started), the reason (DRIVER_EXIT, WALL_CAP, DISK_FLOOR, SIGNAL_HUP,
#   SIGNAL_INT, SIGNAL_QUIT, SIGNAL_TERM, WATCHDOG_ERROR) and the elapsed time.
# - It never relaunches the driver, and never touches the VM lock: the driver holds it.
# - Known limits: SIGKILL to the watchdog cannot be trapped and leaves the driver running
#   unwatched, with no END line. A SIGKILL to the driver's group kills its trial sweep; in a host
#   trial the trial's own processes (in sessions of their own) may still hold the lock until they
#   die, but in a Linux-runner container trial on macOS a SIGKILL to the driver mid-trial (before
#   any exit-125 keeper exists) frees the VM lock immediately while the `docker run` client and
#   the runner container live on in the VM. This is mitigated by bounding every docker call (5 s)
#   and the whole sweep (<= 90 s direct, <= 95 s if interrupted mid-sweep) in
#   `r1-evidence-drive.sh`, and refusing watchdog kill graces below `drive_kill_grace + 35 s`, so
#   on every watchdog breach or signal the driver finishes its sweep or hands the lock to the
#   exit-125 keeper (in its own session) before the watchdog's 120 s SIGKILL ever fires; only an
#   external SIGKILL to the driver can bypass that.
# - Signal handling (#1166). Until the driver's pid is recorded, a signal is only remembered
#   and is acted on at the next dispatch point: right after the EXIT trap is armed (END, no
#   driver started) and right after the pid is recorded (the driver is stopped). So a signal
#   between creating the log and arming the EXIT trap, or between starting the driver and
#   recording its pid, still gives one END line. Both windows are tested with a DEBUG trap
#   injected through BASH_ENV, which bash 4 and later run; bash 3.2 runs no such hook, so those
#   cases are skipped there. After the launch the main shell runs no foreground command or
#   $(...) while its traps are live: the polling runs in a background job (monitor), and each
#   log line is written by a background job it waits for. Bash can lose a trapped SIGINT sent
#   to its group while it runs a foreground command or a $(...): that was the macOS CI hang of
#   the group-SIGINT case. The round-1 verifier measured 0.1 to 0.4% of signals lost in such
#   loops, and none in a background-and-wait loop; here 3 of 2000 group SIGINTs were lost by
#   the round-1 watchdog under /bin/bash and 0 of 2000 by this one. The test file sends 40
#   such SIGINTs under /bin/bash on every run. The masks in on_signal and on_exit are each
#   pinned by a test.
# - Known limits, besides SIGKILL:
#   - Before the remembering traps are set (the first commands) a signal has its default
#     effect, and the checks before the log is created still run commands in the foreground,
#     so a SIGINT can be lost there; the watchdog then refuses or starts as if not signalled.
#   - A signal between the EXIT trap starting and its first command, the mask, would exit
#     inside the trap with no END line. Bash runs no DEBUG trap inside a trap, so this window
#     of one function call cannot be hit by a test.
#
# Exit: the driver's exit code when it exited by itself; 2 usage or missing driver; 3 watchdog
# log exists; 70 wall cap; 71 disk floor; 129, 130, 131, 143 on SIGHUP, SIGINT, SIGQUIT, SIGTERM;
# 1 on an internal error.
#
# For the watchdog's own tests only: MYCO_R1_WATCHDOG_WALL_CAP_S lowers the wall cap (1 to
# 2400 s) and MYCO_R1_WATCHDOG_KILL_GRACE_S lowers the kill grace (1 to 120 s). Either override
# is written to the log.
set -uo pipefail

readonly WALL_CAP_DEFAULT_S=2400
readonly KILL_GRACE_DEFAULT_S=120
readonly INTERVAL_DEFAULT_S=30
readonly DISK_FLOOR_KIB=2097152
readonly WALL_CAP_EXIT=70
readonly DISK_FLOOR_EXIT=71

# Until the driver's pid is recorded, a signal is only remembered (the first one wins) and
# acted on at the next dispatch point, so no signal can land between two steps that must go
# together: creating the log and arming the EXIT trap, or starting the driver and recording
# its pid (#1166, races (a) and (c)).
pending=
defer() {
  if [ -z "$pending" ]; then pending="$1 $2"; fi
}
trap 'defer HUP 129' HUP
trap 'defer INT 130' INT
trap 'defer QUIT 131' QUIT
trap 'defer TERM 143' TERM

refuse() {
  echo "REFUSED: $1" >&2
  exit "$2"
}

[ "$#" -eq 10 ] || refuse USAGE 2
segment='^[A-Za-z0-9][A-Za-z0-9._-]*$'
[[ $5 =~ $segment ]] || refuse TASK_ID_INVALID 2
[[ $7 =~ $segment ]] || refuse RUN_PREFIX_INVALID 2
myco=$(cd -- "$2" 2>/dev/null && pwd -P) || refuse DRIVER_MISSING 2
driver=$myco/scripts/r1-evidence-drive.sh
[ -f "$driver" ] || refuse DRIVER_MISSING 2

wall_cap=${MYCO_R1_WATCHDOG_WALL_CAP_S:-$WALL_CAP_DEFAULT_S}
[[ $wall_cap =~ ^[1-9][0-9]{0,3}$ ]] && [ "$wall_cap" -le "$WALL_CAP_DEFAULT_S" ] ||
  refuse WALL_CAP_INVALID 2
kill_grace=${MYCO_R1_WATCHDOG_KILL_GRACE_S:-$KILL_GRACE_DEFAULT_S}
[[ $kill_grace =~ ^[1-9][0-9]{0,2}$ ]] && [ "$kill_grace" -le "$KILL_GRACE_DEFAULT_S" ] ||
  refuse KILL_GRACE_INVALID 2
if [ -n "${MYCO_R1_RUNNER_IMAGE:-}" ] || [ "$6" = "self-check" ]; then
  drive_kill_grace=${MYCO_R1_DRIVE_KILL_GRACE_S:-60}
  [[ $drive_kill_grace =~ ^[1-9][0-9]{0,1}$ ]] && [ "$drive_kill_grace" -le 60 ] ||
    refuse KILL_GRACE_INVALID 2
  min_kill_grace=$((drive_kill_grace + 35))
  [ "$kill_grace" -ge "$min_kill_grace" ] || refuse KILL_GRACE_BELOW_SWEEP 2
fi
interval=${MYCO_R1_WATCHDOG_INTERVAL_S:-$INTERVAL_DEFAULT_S}
[[ $interval =~ ^[1-9][0-9]{0,2}$ ]] && [ "$interval" -le 300 ] || refuse INTERVAL_INVALID 2

mkdir -p -- "$8/drive-logs" 2>/dev/null || refuse RESULTS_ROOT_UNWRITABLE 2
results_root=$(cd -- "$8" && pwd -P) || refuse RESULTS_ROOT_UNWRITABLE 2
run_id=$7-$5
log=$results_root/drive-logs/$run_id.watchdog.log
progress=$results_root/drive-logs/$run_id/progress.log
if [ -e "$log" ] || [ -L "$log" ]; then refuse WATCHDOG_LOG_EXISTS 3; fi
# noclobber makes the creation itself the check, so two watchdogs never share a log.
(set -C && : > "$log") 2>/dev/null || refuse WATCHDOG_LOG_EXISTS 3

# The line is written by a background job that the shell waits for (#1166): bash can lose a
# trapped SIGINT that reaches its group while it runs a foreground command or a $(...), and
# never while it waits for a background job. A wait cut short by a remembered signal resumes.
note() {
  local p
  { printf '%s WATCHDOG %s\n' "$(date -u +%FT%TZ)" "$*" >> "$log"; } </dev/null &
  p=$!
  while ! wait "$p" 2>/dev/null; do kill -0 "$p" 2>/dev/null || break; done
}
disk_free() {
  local free
  free=$(df -Pk "$results_root" 2>/dev/null | awk 'NR == 2 {print $4}')
  if [[ ${free:-} =~ ^[0-9]+$ ]]; then echo "$free"; else echo unknown; fi
}

start_s=$SECONDS
driver_pid=
driver_exit=
monitor_pid=
reason=
code=
ended=

alive() {
  [ -n "$driver_pid" ] && kill -0 "$driver_pid" 2>/dev/null
}
# SIGTERM to the driver's group, then SIGKILL to it after the grace while the driver lives.
stop_driver() {
  local end
  note "STOP SIGTERM to group $driver_pid"
  kill -TERM -- "-$driver_pid" 2>/dev/null || kill -TERM "$driver_pid" 2>/dev/null || true
  end=$((SECONDS + kill_grace))
  while alive && [ "$SECONDS" -lt "$end" ]; do sleep 0.2; done
  if alive; then
    note "STOP SIGKILL to group $driver_pid"
    kill -KILL -- "-$driver_pid" 2>/dev/null || kill -KILL "$driver_pid" 2>/dev/null || true
  fi
}
# Every path out ends here: stop a driver still running, collect its exit code, log END once.
# The EXIT trap passes the exit status in, so masking the signals is the first command.
on_exit() {
  trap '' HUP INT QUIT TERM
  local status=$1
  if [ -n "$ended" ]; then return; fi
  ended=1
  if [ -z "$reason" ]; then
    reason=WATCHDOG_ERROR
    code=$status
    [ "$code" -ne 0 ] || code=1
  fi
  if [ -n "$monitor_pid" ]; then kill "$monitor_pid" 2>/dev/null || true; fi
  if [ -n "$driver_pid" ]; then
    if alive; then stop_driver; fi
    if [ -z "$driver_exit" ]; then
      driver_exit=0
      wait "$driver_pid" 2>/dev/null || driver_exit=$?
    fi
  fi
  note "END driver_exit=${driver_exit:-unknown} reason=$reason elapsed=$((SECONDS - start_s))s"
  exit "$code"
}
on_signal() {
  trap '' HUP INT QUIT TERM
  reason=SIGNAL_$1
  code=$2
  note "SIGNAL $1"
  exit "$2"
}
# Act on a signal remembered by defer.
dispatch() {
  # shellcheck disable=SC2086 # "NAME CODE", two words
  if [ -n "$pending" ]; then on_signal $pending; fi
}
# The polling runs here, as a background job (bash starts it with SIGINT and SIGQUIT ignored,
# and its commands inherit that), so the main shell only ever waits for it. It exits 0 when the
# driver has exited, or the breach's exit code after logging BREACH.
monitor() {
  local pgid i elapsed free last next_live
  # The driver leads its own group once os.setsid has run; wait briefly to record that.
  pgid=
  for ((i = 0; i < 50; i++)); do
    pgid=$(ps -o pgid= -p "$driver_pid" 2>/dev/null | tr -d ' ')
    if [ "$pgid" = "$driver_pid" ] || ! alive; then break; fi
    sleep 0.05
  done
  note "DRIVER_START pid $driver_pid pgid ${pgid:-gone}"
  next_live=$((start_s + interval))
  while alive; do
    elapsed=$((SECONDS - start_s))
    free=$(disk_free)
    if [ "$elapsed" -ge "$wall_cap" ]; then
      note "BREACH WALL_CAP elapsed ${elapsed}s cap ${wall_cap}s"
      exit "$WALL_CAP_EXIT"
    fi
    if [ "$free" != unknown ] && [ "$free" -lt "$DISK_FLOOR_KIB" ]; then
      note "BREACH DISK_FLOOR free ${free}KiB floor ${DISK_FLOOR_KIB}KiB"
      exit "$DISK_FLOOR_EXIT"
    fi
    if [ "$SECONDS" -ge "$next_live" ]; then
      last=-
      if [ -f "$progress" ]; then last=$(tail -n 1 -- "$progress" 2>/dev/null) || last=-; fi
      note "LIVE elapsed=${elapsed}s disk_free=${free}KiB progress: ${last:--}"
      next_live=$((next_live + interval))
    fi
    sleep 1
  done
  exit 0
}
trap 'on_exit $?' EXIT
dispatch

note "START run $run_id driver $driver wall cap ${wall_cap}s kill grace ${kill_grace}s interval ${interval}s disk floor ${DISK_FLOOR_KIB}KiB"
if [ "$wall_cap" != "$WALL_CAP_DEFAULT_S" ]; then note "WALL_CAP_OVERRIDE ${wall_cap}s"; fi
if [ "$kill_grace" != "$KILL_GRACE_DEFAULT_S" ]; then note "KILL_GRACE_OVERRIDE ${kill_grace}s"; fi

# bash starts a background job with SIGINT and SIGQUIT ignored, and a script cannot trap a
# signal ignored on entry, so the shim restores both before the driver (which traps them) runs.
python3 -I -c 'import os, signal, sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGQUIT, signal.SIG_DFL)
os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])' \
  bash "$driver" "$@" </dev/null >>"$log" 2>&1 &
driver_pid=$!
trap 'on_signal HUP 129' HUP
trap 'on_signal INT 130' INT
trap 'on_signal QUIT 131' QUIT
trap 'on_signal TERM 143' TERM
dispatch

monitor </dev/null >/dev/null 2>&1 &
monitor_pid=$!
monitor_exit=0
wait "$monitor_pid" || monitor_exit=$?
monitor_pid=
case "$monitor_exit" in
  0)
    driver_exit=0
    wait "$driver_pid" 2>/dev/null || driver_exit=$?
    reason=DRIVER_EXIT code=$driver_exit
    ;;
  "$WALL_CAP_EXIT") reason=WALL_CAP code=$WALL_CAP_EXIT ;;
  "$DISK_FLOOR_EXIT") reason=DISK_FLOOR code=$DISK_FLOOR_EXIT ;;
  *)
    note "MONITOR_FAILED exit=$monitor_exit"
    reason=WATCHDOG_ERROR code=1
    ;;
esac
exit "$code"
