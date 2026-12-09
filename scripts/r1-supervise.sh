#!/bin/bash
# Resumable supervisor for the measured R1 run (outer-loop ruling 2026-12-09 ~03:30Z): it runs
# every pre-registered trial once, one at a time, each through scripts/r1-evidence-watchdog.sh
# (which starts scripts/r1-evidence-drive.sh; the driver takes and frees the VM lock per trial).
#
#   nohup bash scripts/r1-supervise.sh MYCO_CHECKOUT PREREG TASKS_FILE FLEET_IMAGE RESULTS_ROOT \
#     RUN_PREFIX GATE_CMD < /dev/null > /dev/null 2>&1 &
#
# MYCO_R1_RUNNER_IMAGE and MYCO_R1_CLAUDE_CONFIG_DIR (paths and digests only) pass through to the
# watchdog and driver unchanged.
#
# - Order: TASKS_FILE holds one task id per line in the registered task order (for v7,
#   evaluation_examples/test_all.json at the pin: libreoffice_calc, libreoffice_writer,
#   libreoffice_impress, each in file order). It must hold exactly the tasks of PREREG's
#   armBSplit groups, each once. Arms are PREREG's `arms` in order (a, b, c); task index i runs
#   them rotated by i % 3: abc, bca, cab, abc, ... Total trials: 3 x tasks.
# - Run ids: arm letter l's first run id is RUN_PREFIX + l + "-" + task (mr1v7a-<task>); a retry
#   uses the next suffix, RUN_PREFIX + l + "-r<k>". A run id is never reused and no log is ever
#   deleted or moved.
# - Checkpoint: the results root is the state. Before each trial every run id of that trial is
#   classified from disk, in suffix order:
#     * a ledger entry (supervise/ledger.tsv) is final;
#     * a RECORD.md line for the run id: RECORDED, unless its run directory shows a Claude usage
#       limit (then USAGE_LIMIT, a harness cause: the trial is rerun under the next suffix);
#     * else a watchdog END line: driver_exit 10 is LOCK_HELD and 3 is DISK_REFUSED (both
#       retried under the next suffix); any other code is final (STAMP_REFUSED_<n> for 20-33,
#       else DRIVER_EXIT_<n>, ineligible), unless the run shows a usage limit;
#     * a watchdog log without END: the supervisor waits while that watchdog lives; if it is gone
#       with no END, the run is LOST_NO_END (final, ineligible; never rerun);
#     * no log: the next run id to launch.
#   The trial is done once a final cause exists; a restart continues at the first trial without
#   one, so no trial is run twice and none is dropped.
# - Usage limit: the trial is marked USAGE_LIMIT in the ledger, the supervisor sleeps until the
#   reset (the epoch after "limit reached|" when the message carries one, else
#   MYCO_R1_SUPERVISE_LIMIT_SLEEP_S, default 3600 s), then reruns only that trial.
# - Before each launch: free disk on the results root (stop, exit 3, at or below
#   MYCO_R1_SUPERVISE_DISK_FLOOR_KIB, default 10 GiB; three DISK_REFUSED retries in a row also
#   stop), the load gate (wait while the 1-minute load average from `uptime`, read between
#   trials so none of ours runs, is at or above MYCO_R1_SUPERVISE_MAX_LOAD, default 10), and
#   `colima status -p MYCO_R1_COLIMA_PROFILE` (default myco-r1): down stops with exit 6. It never
#   starts or restarts anything.
# - One supervisor per results root: supervise/supervise.lock (flock); a second one exits 11.
# - Progress: supervise/progress.txt, rewritten after every step: state, done/total, the last
#   run id and its cause, and counts by cause. supervise/supervise.log has every event.
# - SIGTERM/SIGINT/SIGHUP stop it after logging; a running trial is left to its watchdog, and the
#   next start waits for it.
#
# Exit: 0 all trials have a final cause; 2 usage or plan refusal; 3 disk; 4 watchdog refused to
# start a fresh run id; 6 colima down; 11 another supervisor holds the lock; 143 on a signal.
set -u

usage() {
  echo 'Usage: r1-supervise.sh MYCO_CHECKOUT PREREG TASKS_FILE FLEET_IMAGE RESULTS_ROOT RUN_PREFIX GATE_CMD' >&2
  exit 2
}
[ "$#" -eq 7 ] || usage
MYCO=$1
PREREG=$2
TASKS=$3
FLEET=$4
ROOT=$5
PREFIX=$6
GATE=$7
[[ $PREFIX =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "RUN_PREFIX_INVALID" >&2; exit 2; }
WATCHDOG=$MYCO/scripts/r1-evidence-watchdog.sh
[ -f "$WATCHDOG" ] || { echo "WATCHDOG_MISSING" >&2; exit 2; }
[ -d "$ROOT" ] || { echo "RESULTS_ROOT_MISSING" >&2; exit 2; }
DISK_FLOOR_KIB=${MYCO_R1_SUPERVISE_DISK_FLOOR_KIB:-10485760}
MAX_LOAD=${MYCO_R1_SUPERVISE_MAX_LOAD:-10}
LOAD_POLL_S=${MYCO_R1_SUPERVISE_LOAD_POLL_S:-60}
LIMIT_SLEEP_S=${MYCO_R1_SUPERVISE_LIMIT_SLEEP_S:-3600}
LOCK_RETRY_S=${MYCO_R1_SUPERVISE_LOCK_RETRY_S:-60}
POLL_S=${MYCO_R1_SUPERVISE_POLL_S:-10}
PROFILE=${MYCO_R1_COLIMA_PROFILE:-myco-r1}
LIMIT_RE='usage limit|hit your limit|limit reached|rate[ _-]?limit|out of extra usage'

SUP=$ROOT/supervise
mkdir -p "$SUP" "$ROOT/drive-logs"
LOG=$SUP/supervise.log
LEDGER=$SUP/ledger.tsv
PROGRESS=$SUP/progress.txt
touch "$LEDGER"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }

# One supervisor: an flock on FD 8, inherited by nothing we start (closed for the watchdog).
exec 8>> "$SUP/supervise.lock" || exit 2
if ! python3 -I -c '
import fcntl, sys
try:
    fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(11)
'; then
  echo "SUPERVISOR_RUNNING: $(cat "$SUP/supervise.pid" 2> /dev/null)" >&2
  exit 11
fi
echo "$$" > "$SUP/supervise.pid"

# The plan: "index task letter arm" per trial, in order; refused unless the tasks are exactly
# PREREG's groups, each once, and PREREG has three arms.
PLAN=$SUP/plan.tsv
if ! python3 -I - "$PREREG" "$TASKS" "$PLAN" << 'PY'; then
import json, sys
prereg, tasks_path, out = sys.argv[1:]
d = json.load(open(prereg))
arms = [a["id"] for a in d["arms"]]
if len(arms) != 3:
    sys.exit("PLAN_REFUSED: prereg must register exactly three arms")
g = d["armBSplit"]
groups = set()
for k in ("decidable", "uncertainOnRealFiles", "uncertain", "unsupported", "profileFamily"):
    groups |= set(g[k])
tasks = [l.strip() for l in open(tasks_path) if l.strip()]
if len(tasks) != len(set(tasks)) or set(tasks) != groups:
    sys.exit("PLAN_REFUSED: tasks file is not exactly the prereg's registered tasks, each once")
letters = "abc"
with open(out, "w") as f:
    for i, t in enumerate(tasks):
        k = i % 3
        for j in list(range(k, 3)) + list(range(0, k)):
            f.write(f"{i}\t{t}\t{letters[j]}\t{arms[j]}\n")
PY
  log "PLAN_REFUSED"
  exit 2
fi
TOTAL=$(grep -c . "$PLAN")

state=STARTING
last="-"
progress() {
  local counts
  counts=$(cut -f2 "$LEDGER" | sort | uniq -c | awk '{printf "%s%s=%s", (NR>1?" ":""), $2, $1}')
  printf '%s state=%s done %s/%s last=%s causes: %s\n' "$(date -u +%FT%TZ)" "$state" \
    "$(done_count)" "$TOTAL" "$last" "${counts:-none}" > "$PROGRESS.tmp"
  mv "$PROGRESS.tmp" "$PROGRESS"
}
# shellcheck disable=SC2329 # invoked by the traps below
on_signal() {
  log "STOPPED signal $1 (a running trial is left to its watchdog)"
  state="STOPPED_SIGNAL_$1"
  progress
  exit 143
}
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap 'on_signal HUP' HUP

ledger_cause() { awk -F'\t' -v r="$1" '$1 == r {c = $2} END {print c}' "$LEDGER"; }
ledger_add() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$(date -u +%FT%TZ)" >> "$LEDGER"; }
done_count() {
  awk -F'\t' '$2 != "USAGE_LIMIT" && $2 != "LOCK_HELD" && $2 != "DISK_REFUSED" {print $3 "\t" $4}' \
    "$LEDGER" | sort -u | grep -c .
}
run_id_for() { # letter task k
  if [ "$3" -eq 0 ]; then echo "$PREFIX$1-$2"; else echo "$PREFIX$1-r$3-$2"; fi
}
prefix_for() { if [ "$2" -eq 0 ]; then echo "$PREFIX$1"; else echo "$PREFIX$1-r$2"; fi; }
# Only the route's own logs (<run>/claude-code/) are scanned, never the grader's output.
limit_hit() {
  [ -d "$ROOT/$1/claude-code" ] && grep -r -I -q -i -E "$LIMIT_RE" "$ROOT/$1/claude-code" 2> /dev/null
}
# An interruptible sleep (a trap runs at once) that does not inherit the supervisor lock.
nap() {
  sleep "$1" 8>&- &
  wait $!
}
end_line() { grep 'WATCHDOG.*END driver_exit=' "$ROOT/drive-logs/$1.watchdog.log" 2> /dev/null | tail -1; }
watchdog_alive() { pgrep -f "r1-evidence-watchdog.sh .* $2 $3 $4 " > /dev/null 2>&1; } # run task arm prefix

# Classify one run id from disk (no ledger entry yet). Prints a cause, or WAIT / FRESH.
classify() { # run_id task arm prefix
  local run=$1 end code
  if grep -q -F -- "- run $run, " "$ROOT/RECORD.md" 2> /dev/null; then
    if limit_hit "$run"; then echo USAGE_LIMIT; else echo RECORDED; fi
    return
  fi
  end=$(end_line "$run")
  if [ -n "$end" ]; then
    code=$(printf '%s' "$end" | sed -E 's/.*driver_exit=([^ ]+).*/\1/')
    case $code in
      10) echo LOCK_HELD ;;
      3) echo DISK_REFUSED ;;
      *)
        if limit_hit "$run"; then
          echo USAGE_LIMIT
        elif [[ $code =~ ^[0-9]+$ ]] && [ "$code" -ge 20 ] && [ "$code" -le 33 ]; then
          echo "STAMP_REFUSED_$code"
        else
          echo "DRIVER_EXIT_$code"
        fi
        ;;
    esac
    return
  fi
  if [ -f "$ROOT/drive-logs/$run.watchdog.log" ]; then
    if watchdog_alive "$run" "$2" "$3" "$4"; then echo WAIT; else echo LOST_NO_END; fi
    return
  fi
  echo FRESH
}

limit_reset_sleep() { # run_id: seconds to sleep until the reset
  python3 -I - "$ROOT/$1/claude-code" "$LIMIT_SLEEP_S" << 'PY'
import os, re, sys, time
root, default = sys.argv[1], int(sys.argv[2])
best = None
for d, _, files in os.walk(root):
    for f in files:
        try:
            text = open(os.path.join(d, f), errors="ignore").read()
        except OSError:
            continue
        for m in re.finditer(r"limit reached\|(\d{10})", text, re.I):
            best = max(best or 0, int(m.group(1)))
print(max(1, best - int(time.time()) + 30) if best else default)
PY
}

preflight() {
  local free load
  while :; do
    free=$(df -Pk "$ROOT" | awk 'NR == 2 {print $4}')
    if [ -n "$free" ] && [ "$free" -le "$DISK_FLOOR_KIB" ]; then
      log "STOP disk free ${free}KiB <= floor ${DISK_FLOOR_KIB}KiB"
      state=STOPPED_DISK
      progress
      exit 3
    fi
    if ! colima status -p "$PROFILE" > /dev/null 2>&1; then
      log "STOP colima profile $PROFILE is not running (nothing restarted)"
      state=STOPPED_COLIMA
      progress
      exit 6
    fi
    load=$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')
    if awk -v l="$load" -v m="$MAX_LOAD" 'BEGIN {exit !(l + 0 >= m + 0)}'; then
      log "LOAD_WAIT 1-minute load $load >= $MAX_LOAD"
      state=LOAD_WAIT
      progress
      nap "$LOAD_POLL_S"
      continue
    fi
    PRE_FREE=$free
    return
  done
}

log "START pid $$ total $TOTAL prefix $PREFIX root $ROOT"
state=RUNNING
progress
disk_refusals=0
n=0
while IFS=$'\t' read -r idx task letter arm; do
  n=$((n + 1))
  k=0
  while :; do
    run=$(run_id_for "$letter" "$task" "$k")
    pfx=$(prefix_for "$letter" "$k")
    cause=$(ledger_cause "$run")
    if [ -z "$cause" ]; then
      cause=$(classify "$run" "$task" "$arm" "$pfx")
      while [ "$cause" = WAIT ]; do
        state="WAITING_ON_RUNNING_TRIAL $run"
        progress
        nap "$POLL_S"
        cause=$(classify "$run" "$task" "$arm" "$pfx")
      done
      if [ "$cause" != FRESH ]; then
        ledger_add "$run" "$cause" "$task" "$arm"
        log "CLASSIFIED trial $n/$TOTAL $run $cause"
        last="$run($cause)"
      fi
    fi
    if [ "$cause" = FRESH ]; then
      preflight
      gate=""
      [ "$arm" = gate-before-done ] && gate=$GATE
      log "TRIAL_START $n/$TOTAL index $idx run $run task $task arm $arm free ${PRE_FREE}KiB"
      state="RUNNING_TRIAL $run"
      progress
      nohup bash "$WATCHDOG" - "$MYCO" - "$FLEET" "$task" "$arm" "$pfx" "$ROOT" - "$gate" \
        < /dev/null > /dev/null 2>&1 8>&- &
      wpid=$!
      wait "$wpid"
      wrc=$?
      # A signal interrupts wait; the watchdog keeps the trial. Wait for it unless stopping.
      while kill -0 "$wpid" 2> /dev/null; do nap "$POLL_S"; done
      if [ ! -f "$ROOT/drive-logs/$run.watchdog.log" ]; then
        log "STOP watchdog exit $wrc wrote no log for fresh run id $run"
        state=STOPPED_WATCHDOG
        progress
        exit 4
      fi
      if [ -z "$(end_line "$run")" ] && [ "$wrc" -ne 0 ]; then
        log "STOP watchdog exit $wrc refused fresh run id $run"
        state=STOPPED_WATCHDOG
        progress
        exit 4
      fi
      cause=$(classify "$run" "$task" "$arm" "$pfx")
      ledger_add "$run" "$cause" "$task" "$arm"
      log "TRIAL_END $n/$TOTAL $run $cause watchdog_exit $wrc $(end_line "$run" | cut -d' ' -f2-)"
      last="$run($cause)"
    fi
    case $cause in
      LOCK_HELD)
        disk_refusals=0
        state="LOCK_HELD_RETRY $run"
        progress
        nap "$LOCK_RETRY_S"
        ;;
      DISK_REFUSED)
        disk_refusals=$((disk_refusals + 1))
        if [ "$disk_refusals" -ge 3 ]; then
          log "STOP three disk refusals in a row (last $run)"
          state=STOPPED_DISK
          progress
          exit 3
        fi
        ;;
      USAGE_LIMIT)
        disk_refusals=0
        s=$(limit_reset_sleep "$run")
        log "USAGE_LIMIT_PAUSE $run: sleeping ${s}s until the reset, then rerunning this trial only"
        state="PAUSED_USAGE_LIMIT until $(date -u -r $(($(date +%s) + s)) +%FT%TZ 2> /dev/null || date -u -d "@$(($(date +%s) + s))" +%FT%TZ)"
        progress
        nap "$s"
        ;;
      *)
        disk_refusals=0
        progress
        break
        ;;
    esac
    k=$((k + 1))
  done
done < "$PLAN"
state=COMPLETE
progress
log "COMPLETE $(done_count)/$TOTAL"
exit 0
