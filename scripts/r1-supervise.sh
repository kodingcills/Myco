#!/bin/bash
# Resumable supervisor for the measured R1 run (outer-loop ruling 2026-12-09 ~03:30Z): it runs
# every pre-registered trial once, one at a time, each through scripts/r1-evidence-watchdog.sh
# (which starts scripts/r1-evidence-drive.sh; the driver takes and frees the VM lock per trial).
#
#   MYCO_R1_RUNNER_IMAGE=<runner image@sha256:...> MYCO_R1_CLAUDE_CONFIG_DIR=<abs dir> \
#   nohup bash scripts/r1-supervise.sh [--clear-rerun-cap] MYCO_CHECKOUT PREREG TASKS_FILE \
#     FLEET_IMAGE RESULTS_ROOT RUN_PREFIX GATE_CMD < /dev/null > /dev/null 2>&1 &
#
# MYCO_CHECKOUT is the checkout whose watchdog and driver run the trials (the frozen run
# checkout); the classifier (scripts/r1-supervise-classify.ts) runs from this script's own
# checkout. The supervisor launches in Linux runner mode only: it refuses to start (exit 2)
# unless MYCO_R1_RUNNER_IMAGE is a digest reference and MYCO_R1_CLAUDE_CONFIG_DIR is an absolute
# path to an existing directory (checked with test -d only; never read or listed).
#
# - Order: TASKS_FILE holds one task id per line in the registered task order. For v7 that is
#   evaluation_examples/test_all.json at the pin taken domain by domain as libreoffice_calc,
#   libreoffice_writer, libreoffice_impress, each in file order (the JSON's own key order is
#   calc, impress, writer; the R1 order is not). The script checks the SET: exactly the tasks of
#   PREREG's armBSplit groups, each once; the order is the operator's file. Arms are PREREG's
#   `arms` in order (a, b, c); task index i runs them rotated by i % 3: abc, bca, cab, ...
# - Run ids: arm letter l's first run id is RUN_PREFIX + l + "-" + task (mr1v7a-<task>); a retry
#   uses RUN_PREFIX + l + "-r<k>-" + task. A run id is never reused; no log is deleted or moved.
# - Takeover guard: before the first launch, every RECORD.md line naming a planned (task, arm)
#   must carry one of that pair's own run ids (RUN_PREFIX + its letter, optional -r<k>, task);
#   any other line, any line naming an arm letter that does not match its arm, or any suffixed
#   -r<k> line whose lower ids (0..k-1) lack a watchdog log refuses the start (exit 2). So the
#   run-id checkpoint below cannot run a recorded pair again.
# - Checkpoint: the results root is the state. Before each trial every run id of that trial is
#   classified from disk, in suffix order, and the cause is appended to supervise/ledger.tsv:
#     * RECORD.md has a line for exactly that run id (matched as the whole id): RECORDED, unless
#       the classifier names a subscription fault (below);
#     * else the watchdog END line: driver exit 10 is LOCK_HELD (retry under the next suffix);
#       3 with REFUSED: DISK_FLOOR is DISK_REFUSED (retry); 3 with any other code
#       (RUN_DIR_EXISTS, OUTPUT_EXISTS) is OUTPUT_EXISTS (stop, exit 4); 2 is PRELAUNCH_REFUSED
#       (nothing was launched: stop, exit 9; a restart retries under the next suffix); 20-33 is
#       STAMP_REFUSED_<n> (final, counted, never rerun); any other code is DRIVER_EXIT_<n>
#       (final, ineligible), unless the classifier names a subscription fault;
#     * a watchdog log without END: wait while that run's watchdog or driver lives; with both
#       gone, no END and no RECORD line it is LOST_NO_END: the run left nothing to count, and
#       the trial is relaunched under the next run id;
#     * no log: the next run id to launch.
# - Subscription faults (scripts/r1-supervise-classify.ts: the repo's own vocabularies from
#   src/pilot/claude-cli.ts, classOfText on claude.stderr and classOfClaimlessCleanResult on a
#   claimless DONE/WAIT `response` in each example's traj.jsonl, plus the route's episode.jsonl
#   fault records):
#     * USAGE_LIMIT (stderr or a claimless clean result names the quota) and
#       POSSIBLE_USAGE_LIMIT (a Claude turn error or Claude process fault with no classifiable
#       text): a harness cause; sleep
#       until the reset (the epoch after "limit reached|" in stderr or traj.jsonl, else
#       MYCO_R1_SUPERVISE_LIMIT_SLEEP_S, default 3600 s), then rerun only that trial;
#     * TRANSIENT_RATE_LIMIT (a Claude fault whose stderr names only 429/529/overloaded): back
#       off MYCO_R1_SUPERVISE_RATE_BACKOFF_S (default 300 s), then rerun only that trial. A 429
#       line on a trial that completed is not a fault (Claude Code retried): RECORDED;
#     * AUTH / BILLING, UNREADABLE (fail closed: no route folder, or a traj.jsonl that is
#       missing, empty, not JSON objects, or has a non-string claim response) and a classifier
#       that fails (CLASSIFIER_FAILED): stop at once (exit 8);
#       these do not clear by waiting. On restart, they are re-classified from disk first (so a
#       fixed classifier recognizes a valid RECORDED trial without rerunning it); CLASSIFIER_FAILED
#       stops again until resolved, while persistent AUTH / BILLING / UNREADABLE advances under
#       the next run id after operator restart (as after PRELAUNCH_REFUSED).
#   Reruns of one trial are capped at MYCO_R1_SUPERVISE_MAX_RERUNS (default 3); the next one
#   stops the supervisor (exit 7, STOPPED_RERUN_CAP) for the operator instead of looping. To
#   resume after STOPPED_RERUN_CAP without touching supervise/ledger.tsv, pass --clear-rerun-cap
#   (persists a per-pair ledger baseline in supervise/rerun-cap-baselines.tsv and grants a fresh
#   MYCO_R1_SUPERVISE_MAX_RERUNS budget) or raise MYCO_R1_SUPERVISE_MAX_RERUNS.
# - Before each launch: free disk on the results root (stop, exit 3, at or below
#   MYCO_R1_SUPERVISE_DISK_FLOOR_KIB, default 10 GiB, or when df cannot be read; three
#   DISK_REFUSED in a row also stop), the load gate (wait while the 1-minute load average from
#   `uptime`, read between trials so none of ours runs, is at or above
#   MYCO_R1_SUPERVISE_MAX_LOAD, default 10), `colima status -p MYCO_R1_COLIMA_PROFILE`
#   (default myco-r1): down stops with exit 6 (never starts or restarts anything), and the VM
#   lock (MYCO_VM_LOCK_PATH, default /tmp/myco-win11.vm.lock): if held, wait every
#   MYCO_R1_SUPERVISE_LOCK_RETRY_S (default 60 s) without minting a new run id or log file.
# - One supervisor per results root: supervise/supervise.lock (flock); a second one exits 11.
# - Progress: supervise/progress.txt, rewritten after every step: state, done/total, the last
#   run id and its cause, and counts by cause. supervise/supervise.log has every event.
# - SIGTERM/SIGINT/SIGHUP stop it after logging; a running trial is left to its watchdog, and the
#   next start waits for it.
#
# Exit: 0 every trial has a final cause; 2 usage, environment, plan or takeover refusal; 3 disk;
# 4 output exists or the watchdog refused a fresh run id; 6 colima down; 7 rerun cap; 8 auth,
# billing, an unreadable trial (fail closed) or a classifier failure; 9 pre-launch driver refusal; 11 another supervisor holds the lock; 143 on a signal.
set -u

usage() {
  echo 'Usage: r1-supervise.sh [--clear-rerun-cap] MYCO_CHECKOUT PREREG TASKS_FILE FLEET_IMAGE RESULTS_ROOT RUN_PREFIX GATE_CMD' >&2
  exit 2
}
clear_rerun_cap=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --clear-rerun-cap)
      clear_rerun_cap=1
      shift
      ;;
    -h | --help)
      usage
      ;;
    --)
      shift
      break
      ;;
    -*)
      usage
      ;;
    *)
      break
      ;;
  esac
done
[ "$#" -eq 7 ] || usage
MYCO=$1
PREREG=$2
TASKS=$3
FLEET=$4
ROOT=$5
PREFIX=$6
GATE=$7
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
CLASSIFY=$HERE/scripts/r1-supervise-classify.ts
TSX=$HERE/node_modules/.bin/tsx
[[ $PREFIX =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "RUN_PREFIX_INVALID" >&2; exit 2; }
WATCHDOG=$MYCO/scripts/r1-evidence-watchdog.sh
[ -f "$WATCHDOG" ] || { echo "WATCHDOG_MISSING" >&2; exit 2; }
[ -d "$ROOT" ] || { echo "RESULTS_ROOT_MISSING" >&2; exit 2; }
[ -f "$CLASSIFY" ] && [ -x "$TSX" ] || { echo "CLASSIFIER_MISSING" >&2; exit 2; }
# Runner mode only: the supervisor passes "-" for the host OSWorld, Python and claude paths.
[[ ${MYCO_R1_RUNNER_IMAGE:-} =~ ^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]] ||
  { echo "RUNNER_IMAGE_MISSING" >&2; exit 2; }
case ${MYCO_R1_CLAUDE_CONFIG_DIR:-} in
  /?*) ;;
  *) echo "CLAUDE_CONFIG_DIR_MISSING" >&2; exit 2 ;;
esac
[ -d "$MYCO_R1_CLAUDE_CONFIG_DIR" ] || { echo "CLAUDE_CONFIG_DIR_NOT_A_DIRECTORY" >&2; exit 2; }
DISK_FLOOR_KIB=${MYCO_R1_SUPERVISE_DISK_FLOOR_KIB:-10485760}
MAX_LOAD=${MYCO_R1_SUPERVISE_MAX_LOAD:-10}
LOAD_POLL_S=${MYCO_R1_SUPERVISE_LOAD_POLL_S:-60}
LIMIT_SLEEP_S=${MYCO_R1_SUPERVISE_LIMIT_SLEEP_S:-3600}
RATE_BACKOFF_S=${MYCO_R1_SUPERVISE_RATE_BACKOFF_S:-300}
MAX_RERUNS=${MYCO_R1_SUPERVISE_MAX_RERUNS:-3}
LOCK_RETRY_S=${MYCO_R1_SUPERVISE_LOCK_RETRY_S:-60}
POLL_S=${MYCO_R1_SUPERVISE_POLL_S:-10}
PROFILE=${MYCO_R1_COLIMA_PROFILE:-myco-r1}
VM_LOCK_PATH=${MYCO_VM_LOCK_PATH:-/tmp/myco-win11.vm.lock}

SUP=$ROOT/supervise
mkdir -p "$SUP" "$ROOT/drive-logs"
LOG=$SUP/supervise.log
LEDGER=$SUP/ledger.tsv
PROGRESS=$SUP/progress.txt
touch "$LEDGER"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }

# One supervisor: an flock on FD 8, inherited by nothing long-lived we start.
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

# The plan ("index task letter arm" per trial, in order) and the takeover guard.
PLAN=$SUP/plan.tsv
if ! python3 -I - "$PREREG" "$TASKS" "$PLAN" "$ROOT/RECORD.md" "$PREFIX" "$ROOT" << 'PY'; then
import json, os, re, sys
prereg, tasks_path, out, record, prefix, root = sys.argv[1:]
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
letter_of = dict(zip(arms, letters))
if os.path.exists(record):
    line_re = re.compile(r"^- run (\S+), task (\S+), arm (\S+):")
    for line in open(record):
        m = line_re.match(line)
        if not m:
            continue
        run, task, arm = m.groups()
        if task not in groups or arm not in letter_of:
            continue
        own = re.compile(
            re.escape(prefix + letter_of[arm]) + r"(?:-r([1-9][0-9]*))?-" + re.escape(task)
        )
        mo = own.fullmatch(run)
        if not mo:
            sys.exit(f"TAKEOVER_REFUSED: RECORD.md line for ({task}, {arm}) has run id {run}, "
                     f"not one of this plan's ids for that pair")
        if mo.group(1) is not None:
            k = int(mo.group(1))
            for j in range(k):
                lower = (
                    f"{prefix}{letter_of[arm]}-{task}"
                    if j == 0
                    else f"{prefix}{letter_of[arm]}-r{j}-{task}"
                )
                wlog = os.path.join(root, "drive-logs", f"{lower}.watchdog.log")
                if not os.path.isfile(wlog):
                    sys.exit(
                        f"TAKEOVER_REFUSED: RECORD.md line for ({task}, {arm}) has suffixed run id {run}, "
                        f"but lower id {lower} has no watchdog log"
                    )
with open(out, "w") as f:
    for i, t in enumerate(tasks):
        k = i % 3
        for j in list(range(k, 3)) + list(range(0, k)):
            f.write(f"{i}\t{t}\t{letters[j]}\t{arms[j]}\n")
PY
  log "PLAN_OR_TAKEOVER_REFUSED"
  exit 2
fi
RERUN_CAP_BASELINES=$SUP/rerun-cap-baselines.tsv
touch "$RERUN_CAP_BASELINES"
if [ "$clear_rerun_cap" -eq 1 ]; then
  awk -F'\t' '
    $2 == "USAGE_LIMIT" || $2 == "POSSIBLE_USAGE_LIMIT" || $2 == "TRANSIENT_RATE_LIMIT" {
      c[$3 "\t" $4]++
    }
    END {
      for (k in c) print k "\t" c[k]
    }
  ' "$LEDGER" > "$RERUN_CAP_BASELINES.tmp"
  mv "$RERUN_CAP_BASELINES.tmp" "$RERUN_CAP_BASELINES"
  log "CLEAR_RERUN_CAP baseline updated from ledger"
fi
TOTAL=$(grep -c . "$PLAN")

state=STARTING
last="-"
# shellcheck disable=SC2016 # an awk program, expanded by awk
# Causes after which the trial still needs a run id that ends in a final cause.
FINAL_FILTER='$2 !~ /^(USAGE_LIMIT|POSSIBLE_USAGE_LIMIT|TRANSIENT_RATE_LIMIT|LOCK_HELD|DISK_REFUSED|PRELAUNCH_REFUSED|AUTH|BILLING|CLASSIFIER_FAILED|UNREADABLE|OUTPUT_EXISTS|LOST_NO_END)$/'
done_count() { awk -F'\t' "$FINAL_FILTER {print \$3 \"\t\" \$4}" "$LEDGER" | sort -u | grep -c .; }
progress() {
  local counts
  counts=$(cut -f2 "$LEDGER" | sort | uniq -c | awk '{printf "%s%s=%s", (NR>1?" ":""), $2, $1}')
  printf '%s state=%s done %s/%s last=%s causes: %s\n' "$(date -u +%FT%TZ)" "$state" \
    "$(done_count)" "$TOTAL" "$last" "${counts:-none}" > "$PROGRESS.tmp"
  mv "$PROGRESS.tmp" "$PROGRESS"
}
stop() { # exit-code state message
  log "STOP $3"
  state=$2
  progress
  exit "$1"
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

# An interruptible sleep (a trap runs at once) that does not inherit the supervisor lock.
nap() {
  sleep "$1" 8>&- &
  wait $!
}
ledger_cause() { awk -F'\t' -v r="$1" '$1 == r {c = $2} END {print c}' "$LEDGER"; }
ledger_add() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$(date -u +%FT%TZ)" >> "$LEDGER"; }
ledger_set() {
  local run=$1 cause=$2 task=$3 arm=$4 ts
  ts=$(date -u +%FT%TZ)
  awk -F'\t' -v OFS='\t' -v r="$run" -v c="$cause" -v t="$task" -v a="$arm" -v ts="$ts" '
    $1 == r { if (!done) { print r, c, t, a, ts; done = 1 } next }
    { print }
    END { if (!done) print r, c, t, a, ts }
  ' "$LEDGER" > "$LEDGER.tmp"
  mv "$LEDGER.tmp" "$LEDGER"
}
limit_baseline() {
  awk -F'\t' -v t="$1" -v a="$2" '$1 == t && $2 == a {b = $3} END {print b + 0}' "$RERUN_CAP_BASELINES"
}
limit_count_for_pair() {
  awk -F'\t' -v t="$1" -v a="$2" '
    $3 == t && $4 == a && ($2 == "USAGE_LIMIT" || $2 == "POSSIBLE_USAGE_LIMIT" || $2 == "TRANSIENT_RATE_LIMIT") {c++}
    END {print c + 0}
  ' "$LEDGER"
}
limit_pos_for_run() {
  awk -F'\t' -v r="$1" -v t="$2" -v a="$3" '
    $3 == t && $4 == a && ($2 == "USAGE_LIMIT" || $2 == "POSSIBLE_USAGE_LIMIT" || $2 == "TRANSIENT_RATE_LIMIT") {
      c++
      if ($1 == r) {p = c}
    }
    END {print p + 0}
  ' "$LEDGER"
}
vm_lock_held() {
  [ -e "$VM_LOCK_PATH" ] || return 1
  python3 -I - "$VM_LOCK_PATH" << 'PY'
import fcntl, os, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY)
except OSError:
    sys.exit(1)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(0)
except OSError:
    sys.exit(1)
finally:
    os.close(fd)
sys.exit(1)
PY
}
run_id_for() { if [ "$3" -eq 0 ]; then echo "$PREFIX$1-$2"; else echo "$PREFIX$1-r$3-$2"; fi; }
prefix_for() { if [ "$2" -eq 0 ]; then echo "$PREFIX$1"; else echo "$PREFIX$1-r$2"; fi; }
recorded() { # whole run id, on the driver's RECORD.md line form
  awk -v r="$1" 'index($0, "- run " r ", ") == 1 {f = 1} END {exit !f}' "$ROOT/RECORD.md" 2> /dev/null
}
wlog_of() { echo "$ROOT/drive-logs/$1.watchdog.log"; }
end_line() { grep 'WATCHDOG.*END driver_exit=' "$(wlog_of "$1")" 2> /dev/null | tail -1; }
refusal_code() { grep -o 'REFUSED: [A-Z_]*' "$(wlog_of "$1")" 2> /dev/null | tail -1 | cut -d' ' -f2; }
# A live watchdog or driver for this run (argv: ... TASK ARM PREFIX RESULTS_ROOT ...).
trial_alive() { pgrep -f "r1-evidence-(watchdog|drive)\.sh .* $2 $3 $4 " > /dev/null 2>&1; } # run task arm prefix
subscription_class() { TSX_DISABLE_CACHE=1 "$TSX" "$CLASSIFY" "$ROOT/$1" 8>&- 2> /dev/null || echo CLASSIFIER_FAILED; }

# Classify one run id from disk (no ledger entry yet). Prints a cause, or WAIT / FRESH.
classify() { # run_id task arm prefix
  local run=$1 end code sub
  end=$(end_line "$run")
  if recorded "$run" || { [ -n "$end" ] && ! [[ $end =~ driver_exit=(2|3|10)\  ]]; }; then
    sub=$(subscription_class "$run")
    case $sub in
      CLEAN) ;;
      USAGE_LIMIT | POSSIBLE_USAGE_LIMIT | TRANSIENT_RATE_LIMIT | AUTH | BILLING | UNREADABLE)
        echo "$sub"
        return
        ;;
      *)
        echo CLASSIFIER_FAILED
        return
        ;;
    esac
    if recorded "$run"; then
      echo RECORDED
      return
    fi
  fi
  if [ -n "$end" ]; then
    code=$(printf '%s' "$end" | sed -E 's/.*driver_exit=([^ ]+).*/\1/')
    case $code in
      10) echo LOCK_HELD ;;
      2) echo PRELAUNCH_REFUSED ;;
      3) if [ "$(refusal_code "$run")" = DISK_FLOOR ]; then echo DISK_REFUSED; else echo OUTPUT_EXISTS; fi ;;
      *)
        if [[ $code =~ ^[0-9]+$ ]] && [ "$code" -ge 20 ] && [ "$code" -le 33 ]; then
          echo "STAMP_REFUSED_$code"
        else
          echo "DRIVER_EXIT_$code"
        fi
        ;;
    esac
    return
  fi
  if [ -f "$(wlog_of "$run")" ]; then
    if trial_alive "$run" "$2" "$3" "$4"; then echo WAIT; else echo LOST_NO_END; fi
    return
  fi
  echo FRESH
}

limit_reset_sleep() { # run_id: seconds to sleep until the reset
  # The reset epoch from claude.stderr or an example's traj.jsonl (a clean-result quota).
  python3 -I - "$ROOT/$1" "$LIMIT_SLEEP_S" << 'PY'
import os, re, sys, time
root, default = sys.argv[1], int(sys.argv[2])
best = None
for d, dirs, files in os.walk(root):
    dirs[:] = [x for x in dirs if x not in ("myco-pycache", "myco-modules")]
    for f in files:
        if f not in ("claude.stderr", "traj.jsonl"):
            continue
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
    free=$(df -Pk "$ROOT" 2> /dev/null | awk 'NR == 2 {print $4}')
    [[ $free =~ ^[0-9]+$ ]] || stop 3 STOPPED_DISK "free disk on $ROOT could not be read"
    [ "$free" -le "$DISK_FLOOR_KIB" ] && stop 3 STOPPED_DISK "disk free ${free}KiB <= floor ${DISK_FLOOR_KIB}KiB"
    colima status -p "$PROFILE" > /dev/null 2>&1 8>&- ||
      stop 6 STOPPED_COLIMA "colima profile $PROFILE is not running (nothing restarted)"
    load=$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')
    if awk -v l="$load" -v m="$MAX_LOAD" 'BEGIN {exit !(l + 0 >= m + 0)}'; then
      log "LOAD_WAIT 1-minute load $load >= $MAX_LOAD"
      state=LOAD_WAIT
      progress
      nap "$LOAD_POLL_S"
      continue
    fi
    if vm_lock_held; then
      log "LOCK_WAIT $run: VM lock held ($VM_LOCK_PATH)"
      state="LOCK_WAIT $run"
      progress
      nap "$LOCK_RETRY_S"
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
    # fresh: the cause was found in this pass (not read back from the ledger after a restart).
    fresh=0
    if [ -z "$cause" ]; then
      fresh=1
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
    elif [ "$cause" = CLASSIFIER_FAILED ] || [ "$cause" = AUTH ] || [ "$cause" = BILLING ] || [ "$cause" = UNREADABLE ]; then
      prior=$cause
      cause=$(classify "$run" "$task" "$arm" "$pfx")
      while [ "$cause" = WAIT ]; do
        state="WAITING_ON_RUNNING_TRIAL $run"
        progress
        nap "$POLL_S"
        cause=$(classify "$run" "$task" "$arm" "$pfx")
      done
      if [ "$cause" != "$prior" ]; then
        if [ "$cause" != FRESH ]; then
          ledger_set "$run" "$cause" "$task" "$arm"
          log "RECLASSIFIED trial $n/$TOTAL $run $cause (was $prior)"
          last="$run($cause)"
        fi
        fresh=1
      elif [ "$cause" = CLASSIFIER_FAILED ]; then
        # Never skip past an unresolved CLASSIFIER_FAILED: stop again instead of rerunning.
        fresh=1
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
      [ -f "$(wlog_of "$run")" ] || stop 4 STOPPED_WATCHDOG "watchdog exit $wrc wrote no log for fresh run id $run"
      if [ -z "$(end_line "$run")" ] && [ "$wrc" -ne 0 ]; then
        stop 4 STOPPED_WATCHDOG "watchdog exit $wrc refused fresh run id $run"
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
        [ "$disk_refusals" -ge 3 ] && stop 3 STOPPED_DISK "three disk refusals in a row (last $run)"
        ;;
      LOST_NO_END)
        # No RECORD line, no END line, and neither its watchdog nor its driver lives: the run
        # left nothing to count, so the trial goes on under the next run id (N4).
        log "RELAUNCH $run: LOST_NO_END; relaunching ($task, $arm) under the next run id"
        ;;
      PRELAUNCH_REFUSED | AUTH | BILLING | CLASSIFIER_FAILED | UNREADABLE)
        # Stops when found; after the operator restarts, the trial goes on under the next run id.
        [ "$fresh" -eq 0 ] && { k=$((k + 1)); continue; }
        [ "$cause" = PRELAUNCH_REFUSED ] || stop 8 "STOPPED_$cause" "$run: $cause (does not clear by waiting; operator)"
        stop 9 STOPPED_PRELAUNCH_REFUSED "driver refused $run before launching ($(refusal_code "$run")); fix and restart: it retries under the next run id"
        ;;
      OUTPUT_EXISTS)
        stop 4 STOPPED_OUTPUT_EXISTS "driver refused $run: $(refusal_code "$run") (a run made outside the supervisor?)"
        ;;
      USAGE_LIMIT | POSSIBLE_USAGE_LIMIT | TRANSIENT_RATE_LIMIT)
        disk_refusals=0
        # Counted from the ledger (minus any --clear-rerun-cap baseline), so a restart does not reset the cap.
        baseline=$(limit_baseline "$task" "$arm")
        if [ "$fresh" -eq 0 ]; then
          pos=$(limit_pos_for_run "$run" "$task" "$arm")
          if [ "$pos" -gt 0 ] && [ "$pos" -le "$baseline" ]; then
            log "RERUN_CAP_CLEARED_SKIP $run: $cause ($pos <= baseline $baseline); continuing to next run id"
            k=$((k + 1))
            continue
          fi
        fi
        total_limits=$(limit_count_for_pair "$task" "$arm")
        reruns=$((total_limits - baseline))
        [ "$reruns" -lt 0 ] && reruns=0
        [ "$reruns" -gt "$MAX_RERUNS" ] &&
          stop 7 STOPPED_RERUN_CAP "$run: $cause after $MAX_RERUNS reruns of ($task, $arm); operator (restart with --clear-rerun-cap or raise MYCO_R1_SUPERVISE_MAX_RERUNS)"
        next_run=$(run_id_for "$letter" "$task" "$((k + 1))")
        if [ "$fresh" -eq 0 ] && { [ -n "$(ledger_cause "$next_run")" ] || [ -f "$(wlog_of "$next_run")" ]; }; then
          k=$((k + 1))
          continue
        fi
        if [ "$cause" = TRANSIENT_RATE_LIMIT ]; then s=$RATE_BACKOFF_S; else s=$(limit_reset_sleep "$run"); fi
        log "USAGE_LIMIT_PAUSE $run: $cause; sleeping ${s}s, then rerunning this trial only (rerun $reruns/$MAX_RERUNS)"
        state="PAUSED_$cause until $(date -u -r $(($(date +%s) + s)) +%FT%TZ 2> /dev/null || date -u -d "@$(($(date +%s) + s))" +%FT%TZ)"
        progress
        nap "$s"
        ;;
      *)
        disk_refusals=0
        state=RUNNING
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
