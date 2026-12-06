#!/bin/bash
# One measured R1 evidence trial (#1158) under pre-registration v4
# (docs/benchmark/upstream/r1-public-prereg-v4.json: 32 steps, 100 s per task).
#
#   bash scripts/r1-evidence-drive.sh OSWORLD_CHECKOUT MYCO_CHECKOUT VENV_PYTHON IMAGE \
#     TASK_ID ARM RUN_PREFIX RESULTS_ROOT CLAUDE GATE_CMD
#
# - Refuses an existing run directory (<results root>/<run prefix>-<task id>) or driver log
#   directory before it takes the VM lock or launches anything (exit 3), and a results root with
#   less than 10 GiB free (exit 3).
# - Holds the VM lock (scripts/vm-lock.sh) for the whole trial; the EXIT trap releases it on
#   every exit path. A held lock is refused with vm-lock's exit 10.
# - Calls scripts/r1-launch.ts once, without --plumbing, with --max-steps 32, --task-timeout 100
#   and an explicit --turn-timeout 100, under a hard wall cap (scripts/r1-runner-bound.mjs).
#   The cap is above the launcher's own bound (the 100 s task clock plus TRIAL_OVERHEAD_S,
#   1500 s, plus its kill grace of at most 30 s). It never relaunches, whatever the outcome.
# - GATE_CMD is passed as --gate-cmd. It is required for gate-before-done; pass "" for an arm
#   without one.
# - After the launch, whatever its exit code, it reads the run's myco-run-stamp.json and
#   appends one line to <results root>/RECORD.md: run id, task, arm, the stamp's turn timeout
#   and its source, the launch exit code and the stamp's sha256. A missing stamp (20), an
#   unparseable one (21), one without a turn timeout (22), one whose turn timeout is not
#   explicit (23) or one naming another run, task or arm (24) is refused with that exit code
#   and no RECORD.md line.
#
# Exit: the launch's exit code (0 ran, 1 runner failed, 2 launcher refusal, 124 stopped at the
# wall cap) when the stamp is accepted; 2 usage; 3 run directory, output or disk refusal; 10
# lock held; 20 to 24 stamp refusals; 129, 130, 143 on SIGHUP, SIGINT, SIGTERM.
#
# MYCO_R1_DRIVE_WALL_CAP_S replaces the wall cap, for the driver's own tests. Any override is
# written to progress.log and to the trial's RECORD.md line.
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
readonly KILL_GRACE_S=60
readonly DISK_FLOOR_KIB=10485760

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
for path in scripts/r1-launch.ts scripts/vm-lock.sh scripts/r1-runner-bound.mjs; do
  [ -f "$myco/$path" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
done
[ -x "$tsx" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
wall_cap=${MYCO_R1_DRIVE_WALL_CAP_S:-$WALL_CAP_DEFAULT_S}
[[ $wall_cap =~ ^[1-9][0-9]*$ ]] || refuse WALL_CAP_INVALID 2

mkdir -p -- "$8"
results_root=$(cd -- "$8" && pwd -P)
run_id=$prefix-$task
run_dir=$results_root/$run_id
logs_dir=$results_root/drive-logs/$run_id
if [ -e "$run_dir" ] || [ -L "$run_dir" ]; then refuse RUN_DIR_EXISTS 3; fi
if [ -e "$logs_dir" ] || [ -L "$logs_dir" ]; then refuse OUTPUT_EXISTS 3; fi
free=$(df -Pk "$results_root" | awk 'NR == 2 {print $4}')
if ! [[ ${free:-} =~ ^[0-9]+$ ]] || [ "$free" -lt "$DISK_FLOOR_KIB" ]; then
  refuse DISK_FLOOR 3
fi
mkdir -p -- "$results_root/drive-logs"
mkdir -- "$logs_dir"
progress=$logs_dir/progress.log
launch_log=$logs_dir/launch.log
record=$results_root/RECORD.md

source "$myco/scripts/vm-lock.sh"
bound_pid=
terminate() {
  local child i
  if [ -n "$bound_pid" ]; then
    note "INTERRUPTED signal exit=$1"
    # The bound passes SIGTERM on to the launcher's process group. A group still running after
    # the grace is killed with the bound, so nothing that inherited the lock outlives the driver.
    child=$(pgrep -P "$bound_pid" 2>/dev/null || true)
    kill -TERM "$bound_pid" 2>/dev/null || true
    for ((i = 0; i < KILL_GRACE_S; i++)); do
      kill -0 "$bound_pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$bound_pid" 2>/dev/null; then
      if [ -n "$child" ]; then kill -KILL -- "-$child" 2>/dev/null || true; fi
      kill -KILL "$bound_pid" 2>/dev/null || true
    fi
    wait "$bound_pid" 2>/dev/null || true
  fi
  exit "$1"
}
trap vm_lock_release EXIT
trap 'terminate 129' HUP
trap 'terminate 130' INT
trap 'terminate 143' TERM

vm_lock_acquire "r1-evidence-drive-$run_id" "$progress" || {
  status=$?
  note LOCK_REFUSED
  exit "$status"
}
note "LOCK_ACQUIRED pid $$ disk ${free}KiB"
if [ "$wall_cap" != "$WALL_CAP_DEFAULT_S" ]; then note "WALL_CAP_OVERRIDE ${wall_cap}s"; fi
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

note "LAUNCH_START run $run_id task $task arm $arm wall cap ${wall_cap}s"
node "$myco/scripts/r1-runner-bound.mjs" "$wall_cap" "$KILL_GRACE_S" "${launch[@]}" \
  3>>"$progress" >>"$launch_log" 2>&1 </dev/null &
bound_pid=$!
status=0
wait "$bound_pid" || status=$?
bound_pid=
if grep -qx RUNNER_TIMED_OUT "$progress"; then
  status=124
  note LAUNCH_WALL_CAP_REACHED
fi
note "LAUNCH_END exit=$status"

# Read the stamp the launcher wrote. Every value on the RECORD.md line except the exit code
# comes from it, never from this driver's own options.
stamp_status=0
stamp=$(python3 -I -c '
import json, re, sys
path, run_id, task, arm = sys.argv[1:]
try:
    with open(path, encoding="utf-8") as f:
        text = f.read()
except FileNotFoundError:
    sys.exit(20)
except (OSError, UnicodeDecodeError):
    sys.exit(21)
try:
    stamp = json.loads(text)
except ValueError:
    sys.exit(21)
if not isinstance(stamp, dict):
    sys.exit(21)
sha = stamp.get("sha256")
if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
    sys.exit(21)
if stamp.get("runId") != run_id or stamp.get("taskId") != task or stamp.get("arm") != arm:
    sys.exit(24)
tt = stamp.get("turnTimeout")
if not isinstance(tt, dict):
    sys.exit(22)
seconds = tt.get("seconds")
if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not seconds > 0:
    sys.exit(22)
if tt.get("source") != "explicit":
    sys.exit(23)
print("\t".join((format(seconds, "g"), tt["source"], sha)))
' "$run_dir/myco-run-stamp.json" "$run_id" "$task" "$arm") || stamp_status=$?
case "$stamp_status" in
  0) ;;
  20) refuse STAMP_MISSING 20 ;;
  22) refuse TURN_TIMEOUT_MISSING 22 ;;
  23) refuse TURN_TIMEOUT_NOT_EXPLICIT 23 ;;
  24) refuse STAMP_MISMATCH 24 ;;
  *) refuse STAMP_UNPARSEABLE 21 ;;
esac
IFS=$'\t' read -r seconds source sha <<< "$stamp"

line="- run $run_id, task $task, arm $arm: turn-timeout $seconds s ($source), launch exit $status, stamp sha256 $sha"
if [ "$wall_cap" != "$WALL_CAP_DEFAULT_S" ]; then line="$line, wall cap override ${wall_cap} s"; fi
printf '%s\n' "$line" >> "$record"
note "RECORDED $line"
exit "$status"
