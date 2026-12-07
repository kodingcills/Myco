#!/bin/bash
# One measured R1 evidence trial (#1158) under pre-registration v6
# (docs/benchmark/upstream/r1-public-prereg-v6.json: 32 steps, 100 s per task, as v4; the fleet
# image digest pinned and the recording updater off, #1177).
#
#   bash scripts/r1-evidence-drive.sh OSWORLD_CHECKOUT MYCO_CHECKOUT VENV_PYTHON IMAGE \
#     TASK_ID ARM RUN_PREFIX RESULTS_ROOT CLAUDE GATE_CMD
#
# - Refuses an existing run directory (<results root>/<run prefix>-<task id>) or driver log
#   directory (exit 3), and a results root with less than 10 GiB free (exit 3). It creates
#   neither before it holds the VM lock, so a refused lock leaves the run id free for a retry.
# - Holds the VM lock (scripts/vm-lock.sh) for the whole trial. A held lock is refused with
#   vm-lock's exit 10.
# - Calls scripts/r1-launch.ts once, without --plumbing, with --max-steps 32, --task-timeout 100
#   and an explicit --turn-timeout 100, under a hard wall cap (scripts/r1-runner-bound.mjs).
#   The cap is above the launcher's own bound (the 100 s task clock plus TRIAL_OVERHEAD_S,
#   1500 s, plus its kill grace of at most 30 s). It never relaunches, whatever the outcome.
# - The lock is held until no process of the trial is left. The launcher starts in a session
#   of its own under the wall cap, the runner in another under the launcher's bound, either can
#   outlive its parent, and the runner does not inherit the lock descriptor. So the trial has an
#   identity every process of it carries from its first instant: its process groups. The driver
#   creates an empty register (drive-logs/<run id>/trial-groups) and names it in
#   MYCO_R1_TRIAL_GROUPS; each bound (scripts/r1-runner-bound.mjs) starts its child through a
#   shim that, as the new session's leader, appends the new group's id to the register before
#   it execs anything, so both groups are registered before the launcher or the runner runs.
#   Group ids work the same on macOS and Linux, and a process stays in its group when its
#   parent dies. scripts/r1-trial-procs.py enumerates the trial as the outer bound, the members
#   of every registered group, and, to a fixed point, their children and the members of their
#   groups (rescanned every second). When the launch ends, is interrupted (SIGHUP, SIGINT,
#   SIGQUIT, SIGTERM), reaches the wall cap, or the driver exits through its EXIT trap for any
#   other reason after the launch, every process so enumerated is sent SIGTERM, then SIGKILL
#   with its group after a 60 s grace, and the lock is released only after a fresh enumeration
#   finds none left. If one survives SIGKILL, a keeper process holds the lock until it is gone
#   and the driver exits 125.
# - A hangup or a quit never reaches the runner as such: both bounds pass SIGHUP and SIGQUIT on
#   as SIGTERM, which the pinned OSWorld runner and the agent's Session handle. So a closed
#   terminal or Ctrl-\ stops `claude` (which runs in a session of its own) through Session's
#   normal close, while its parent is still alive for the sweep to follow.
# - Only a new session shields the driver from a hangup: setsid, or the shim
#   scripts/r1-evidence-watchdog.sh starts it through. nohup does not. Under nohup the driver
#   ignores SIGHUP (so its trap never runs), but the outer bound still handles it, so a SIGHUP
#   to the driver's whole group stops the launch with SIGTERM. The driver then exits with the
#   launch's code and appends its RECORD.md line (with the real launcher, "launch exit 143"),
#   which nothing downstream can tell apart from a launch that ended on SIGTERM for another
#   reason.
# - Operating rule: an evidence driver always runs under scripts/r1-evidence-watchdog.sh (same
#   arguments, itself under nohup), which starts it in a session of its own, logs liveness,
#   enforces an outer wall cap and disk floor, and always logs an END line; never from an
#   interactive terminal.
# - Known limits:
#   - A descendant that leaves its group (setsid or setpgid) is followed only through its
#     parent, so it escapes if its parent dies before a scan has seen it. In the real trial tree
#     two places start a new session, and neither escapes this way. `claude` keeps a live parent
#     on SIGINT, SIGTERM, SIGHUP and SIGQUIT: the runner's worker stops it through Session's
#     close before it exits. The fleet provider's `docker cp` registers its new group in the
#     register before docker starts (#1166), as the bounds do, so the sweep stops a copy still
#     running after its worker died. A SIGKILL of the runner's processes is not covered.
#   - SIGKILL to the driver cannot be trapped; with the driver's group SIGKILLed, the trial's
#     processes outlive it and the lock is freed when the outer bound dies.
#   - A SIGTERM to the driver alone within about a millisecond of the launch (between starting
#     the outer bound and recording its pid) can be missed: the driver exits, and the trial runs
#     on without a driver, the lock held by the outer bound for as long as it lives.
#   - The register is re-read from disk on every scan; truncating or rewriting
#     drive-logs/<run id>/trial-groups mid-trial loses the trial's identity. Nothing in the real
#     tree writes there.
# - GATE_CMD is passed as --gate-cmd. It is required for gate-before-done; pass "" for an arm
#   without one.
# - After the launch, whatever its exit code, it checks the run's myco-run-stamp.json exactly as
#   the grader does (scripts/r1-stamp-check.ts: schema, digest, run, task, arm) and appends one
#   line to <results root>/RECORD.md: run id, task, arm, the stamp's turn timeout and its
#   source, the launch exit code and the stamp's sha256. A stamp that is missing (20),
#   unparseable (21), without a turn timeout (22), not explicit (23), for another run, task or
#   arm (24), edited after it was written (25), not a run stamp (26) or with a turn timeout that
#   is not a whole number of seconds from 1 to 100 (27), without recordingUpdate "off" (29), or
#   whose desktop ledger names an image digest other than the pre-registered one (30) is refused
#   with that exit code and no RECORD.md line; 28 when the check itself could not run.
#
# Exit: the launch's exit code (0 ran, 1 runner failed, 2 launcher refusal, 124 stopped at the
# wall cap) when the stamp is accepted; 2 usage; 3 run directory, output or disk refusal; 10
# lock held; 20 to 30 stamp refusals; 125 a trial process survived SIGKILL (the lock is kept
# until it exits); 129, 130, 131, 143 on SIGHUP, SIGINT, SIGQUIT, SIGTERM.
#
# For the driver's own tests only: MYCO_R1_DRIVE_WALL_CAP_S lowers the wall cap (1 to 1800 s)
# and MYCO_R1_DRIVE_KILL_GRACE_S lowers the kill grace (1 to 60 s). Either override is written
# to progress.log and to the trial's RECORD.md line.
set -euo pipefail

readonly MAX_STEPS=32
readonly TASK_TIMEOUT_S=100
readonly TURN_TIMEOUT_S=100
readonly MODEL=claude-sonnet-5-5
readonly PROVIDER=myco-fleet
readonly GATED_ARM=gate-before-done
# The launcher bounds its runner at TASK_TIMEOUT_S + TRIAL_OVERHEAD_S (1600 s) and kills its
# group at most 30 s later; this cap sits above both.
readonly WALL_CAP_DEFAULT_S=1800
readonly KILL_GRACE_DEFAULT_S=60
readonly DISK_FLOOR_KIB=10485760
readonly LOCK_KEPT_EXIT=125

usage() {
  echo 'Usage: r1-evidence-drive.sh OSWORLD_CHECKOUT MYCO_CHECKOUT VENV_PYTHON IMAGE TASK_ID ARM RUN_PREFIX RESULTS_ROOT CLAUDE GATE_CMD' >&2
  exit 2
}

progress=
note() {
  if [ -n "$progress" ]; then
    echo "$(date -u +%FT%TZ) $*" | tee -a "$progress"
  else
    echo "$(date -u +%FT%TZ) $*"
  fi
}
refuse() {
  echo "REFUSED: $1" >&2
  if [ -n "$progress" ]; then
    echo "$(date -u +%FT%TZ) REFUSED $1" >> "$progress"
  fi
  exit "$2"
}

[ "$#" -eq 10 ] || usage
for arg in "$@"; do
  case "$arg" in
    --*) refuse UNEXPECTED_OPTION 2 ;;
  esac
done

segment='^[A-Za-z0-9][A-Za-z0-9._-]*$'
image=$4
task=$5
arm=$6
prefix=$7
claude=$9
gate=${10}
[[ $task =~ $segment ]] || refuse TASK_ID_INVALID 2
[[ $prefix =~ $segment ]] || refuse RUN_PREFIX_INVALID 2
case "$arm" in
  no-gate | gate-before-done | self-check) ;;
  *) refuse ARM_NOT_REGISTERED 2 ;;
esac
if [ "$arm" = "$GATED_ARM" ] && [ -z "$gate" ]; then refuse GATE_CMD_MISSING 2; fi
[[ $image == *@sha256:* ]] || refuse IMAGE_NOT_DIGEST_PINNED 2
osworld=$(cd -- "$1" 2>/dev/null && pwd -P) || refuse OSWORLD_MISSING 2
myco=$(cd -- "$2" 2>/dev/null && pwd -P) || refuse MYCO_MISSING 2
python=$3
for path in "$python" "$claude"; do
  [[ $path == /* ]] && [ -f "$path" ] && [ -x "$path" ] || refuse EXECUTABLE_MISSING 2
done
tsx=$myco/node_modules/.bin/tsx
procs=$myco/scripts/r1-trial-procs.py
for path in scripts/r1-launch.ts scripts/vm-lock.sh scripts/r1-runner-bound.mjs \
  scripts/r1-trial-procs.py scripts/r1-stamp-check.ts; do
  [ -f "$myco/$path" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
done
[ -x "$tsx" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
wall_cap=${MYCO_R1_DRIVE_WALL_CAP_S:-$WALL_CAP_DEFAULT_S}
[[ $wall_cap =~ ^[1-9][0-9]{0,3}$ ]] || refuse WALL_CAP_INVALID 2
[ "$wall_cap" -le "$WALL_CAP_DEFAULT_S" ] || refuse WALL_CAP_ABOVE_DEFAULT 2
kill_grace=${MYCO_R1_DRIVE_KILL_GRACE_S:-$KILL_GRACE_DEFAULT_S}
[[ $kill_grace =~ ^[1-9][0-9]{0,1}$ ]] || refuse KILL_GRACE_INVALID 2
[ "$kill_grace" -le "$KILL_GRACE_DEFAULT_S" ] || refuse KILL_GRACE_INVALID 2

mkdir -p -- "$8"
results_root=$(cd -- "$8" && pwd -P)
run_id=$prefix-$task
run_dir=$results_root/$run_id
logs_dir=$results_root/drive-logs/$run_id
outputs_free() {
  if [ -e "$run_dir" ] || [ -L "$run_dir" ]; then refuse RUN_DIR_EXISTS 3; fi
  if [ -e "$logs_dir" ] || [ -L "$logs_dir" ]; then refuse OUTPUT_EXISTS 3; fi
}
outputs_free
free=$(df -Pk "$results_root" | awk 'NR == 2 {print $4}')
if ! [[ ${free:-} =~ ^[0-9]+$ ]] || [ "$free" -lt "$DISK_FLOOR_KIB" ]; then
  refuse DISK_FLOOR 3
fi
record=$results_root/RECORD.md
driver_pgid=$(ps -o pgid= -p "$$" | tr -d ' ')
[[ $driver_pgid =~ ^[0-9]+$ ]] || refuse PROCESS_TABLE_UNREADABLE 2

source "$myco/scripts/vm-lock.sh"

# The trial's processes, as r1-trial-procs.py tokens; bound_pid is the outer bound while it runs;
# groups is the trial's register and retired the registered groups already found empty.
launched=
settled=
bound_pid=
trial=
groups=
retired=-
# scan SIGNAL: refresh the tracked set (and send SIGNAL to it unless it is -). Fails, leaving
# the set as it was, when the process table or the register could not be read.
scan() {
  local out
  # shellcheck disable=SC2086 # tokens are [0-9A-Za-z:_] words
  out=$(python3 -I "$procs" scan "$1" "${bound_pid:-0}" "$$" "$driver_pgid" "$groups" \
    "$retired" $trial) || return 1
  trial=${out%%$'\n'*}
  retired=${out#*$'\n'}
}
# Stop every process of the trial: SIGTERM, the grace, then SIGKILL with its group. Succeeds,
# and settles the trial, only when a fresh enumeration (registered groups included) finds none.
reap() {
  local i end
  if scan - && [ -z "$trial" ]; then settled=1; return 0; fi
  note "TRIAL_STOP SIGTERM to $trial" || true
  scan TERM || true
  # SECONDS counts whole seconds, so the grace runs between kill_grace and kill_grace + 1 s
  # (round 2 measured 1.4 times the nominal grace when it was counted in polls).
  end=$((SECONDS + kill_grace + 1))
  while [ "$SECONDS" -lt "$end" ]; do
    if scan - && [ -z "$trial" ]; then settled=1; return 0; fi
    sleep 0.2
  done
  note "TRIAL_STOP SIGKILL to $trial" || true
  scan KILL || true
  for ((i = 0; i < 50; i++)); do
    if scan - && [ -z "$trial" ]; then settled=1; return 0; fi
    if [ "$i" -gt 0 ] && [ $((i % 10)) -eq 0 ]; then scan KILL || true; fi
    sleep 0.2
  done
  return 1
}
# A process of the trial survived SIGKILL (or the table could not be read): a keeper in its own
# session keeps the lock descriptor until the register and the tokens name nothing alive.
start_keeper() {
  settled=1
  note "LOCK_KEPT trial processes alive: ${trial:-unknown}; a keeper holds the lock until they exit" || true
  # shellcheck disable=SC2086
  nohup python3 -I "$procs" hold "$driver_pgid" "$groups" "$retired" $trial \
    </dev/null >/dev/null 2>&1 &
  note "KEEPER pid $!" || true
}
keep_lock() {
  start_keeper
  exit "$LOCK_KEPT_EXIT"
}
terminate() {
  trap '' HUP INT QUIT TERM
  if [ -n "$launched" ]; then
    note "INTERRUPTED signal exit=$1" || true
    reap || keep_lock
  fi
  exit "$1"
}
# Whatever ends the driver after the launch (a failed command under set -e included), the trial
# is enumerated and stopped before the lock is released.
finish() {
  local status=$?
  if [ -n "$launched" ] && [ -z "$settled" ]; then
    trap '' HUP INT QUIT TERM
    note "TRIAL_STOP_ON_EXIT exit=$status" || true
    if ! reap; then
      start_keeper
      status=$LOCK_KEPT_EXIT
    fi
  fi
  vm_lock_release
  exit "$status"
}
trap finish EXIT
trap 'terminate 129' HUP
trap 'terminate 130' INT
trap 'terminate 131' QUIT
trap 'terminate 143' TERM

vm_lock_acquire "r1-evidence-drive-$run_id" || {
  status=$?
  note LOCK_REFUSED
  exit "$status"
}
# Created only now, so a refused lock leaves nothing behind for this run id.
outputs_free
mkdir -p -- "$results_root/drive-logs"
mkdir -- "$logs_dir"
progress=$logs_dir/progress.log
launch_log=$logs_dir/launch.log
note "LOCK_ACQUIRED pid $$ disk ${free}KiB"
overrides=
if [ "$wall_cap" != "$WALL_CAP_DEFAULT_S" ]; then
  note "WALL_CAP_OVERRIDE ${wall_cap}s"
  overrides="$overrides, wall cap override ${wall_cap} s"
fi
if [ "$kill_grace" != "$KILL_GRACE_DEFAULT_S" ]; then
  note "KILL_GRACE_OVERRIDE ${kill_grace}s"
  overrides="$overrides, kill grace override ${kill_grace} s"
fi
export DOCKER_CONTEXT=colima-myco-r1
cd "$myco"

launch=(
  "$tsx" "$myco/scripts/r1-launch.ts"
  --osworld "$osworld"
  --results-root "$results_root"
  --run-prefix "$prefix"
  --task "$task"
  --arm "$arm"
  --provider "$PROVIDER"
  --model "$MODEL"
  --max-steps "$MAX_STEPS"
  --task-timeout "$TASK_TIMEOUT_S"
  --turn-timeout "$TURN_TIMEOUT_S"
  --image "$image"
  --claude "$claude"
  --python "$python"
)
if [ -n "$gate" ]; then launch+=(--gate-cmd "$gate"); fi

groups=$logs_dir/trial-groups
: > "$groups"
note "LAUNCH_START run $run_id task $task arm $arm wall cap ${wall_cap}s"
launched=1
MYCO_R1_TRIAL_GROUPS=$groups node "$myco/scripts/r1-runner-bound.mjs" "$wall_cap" "$kill_grace" \
  "${launch[@]}" 3>>"$progress" >>"$launch_log" 2>&1 </dev/null &
bound_pid=$!
while kill -0 "$bound_pid" 2>/dev/null; do
  scan - || true
  sleep 1 &
  wait "$!" 2>/dev/null || true
done
status=0
wait "$bound_pid" || status=$?
bound_pid=
if grep -qx RUNNER_TIMED_OUT "$progress"; then
  status=124
  note LAUNCH_WALL_CAP_REACHED
fi
note "LAUNCH_END exit=$status"
reap || keep_lock
note "TRIAL_PROCESSES_GONE"

# Check the stamp the launcher wrote, as the grader does. Every value on the RECORD.md line
# except the exit code comes from it, never from this driver's own options.
stamp_status=0
stamp=$("$tsx" "$myco/scripts/r1-stamp-check.ts" "$run_dir" "$run_id" "$task" "$arm" 2>/dev/null) ||
  stamp_status=$?
case "$stamp_status" in
  0) ;;
  20) refuse STAMP_MISSING 20 ;;
  21) refuse STAMP_UNPARSEABLE 21 ;;
  22) refuse TURN_TIMEOUT_MISSING 22 ;;
  23) refuse TURN_TIMEOUT_NOT_EXPLICIT 23 ;;
  24) refuse STAMP_MISMATCH 24 ;;
  25) refuse STAMP_DIGEST_MISMATCH 25 ;;
  26) refuse STAMP_INVALID 26 ;;
  27) refuse TURN_TIMEOUT_OUT_OF_RANGE 27 ;;
  29) refuse RECORDING_UPDATE_NOT_OFF 29 ;;
  30) refuse IMAGE_DIGEST_NOT_REGISTERED 30 ;;
  *) refuse STAMP_CHECK_FAILED 28 ;;
esac
IFS=$'\t' read -r seconds source sha <<< "$stamp"

line="- run $run_id, task $task, arm $arm: turn-timeout $seconds s ($source), launch exit $status, stamp sha256 $sha$overrides"
printf '%s\n' "$line" >> "$record"
note "RECORDED $line"
exit "$status"
