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
# - Linux runner mode (#1193, docs/benchmark/upstream/host-requirements.md section 1b): set
#   MYCO_R1_RUNNER_IMAGE (runner image by digest, name@sha256:<64 hex>) and
#   MYCO_R1_CLAUDE_CONFIG_DIR (absolute plain path on the docker host holding Claude Code's login,
#   mounted at /home/runner/.claude-config; a path only, never a secret value). The driver then
#   launches the runner through scripts/r1-runner-docker.sh inside that image, naming the
#   container myco-r1-runner-<run id> (MYCO_R1_RUNNER_CONTAINER_NAME). Because the image supplies
#   --osworld, --python and --claude, OSWORLD_CHECKOUT, VENV_PYTHON and CLAUDE need not exist on
#   the host in this mode (pass "-" or host paths).
# - Arm (c) (self-check) requires MYCO_R1_RUNNER_IMAGE (refused with RUNNER_IMAGE_REQUIRED,
#   exit 2, before taking the lock if unset), because its self-check sandbox is Linux-only. Arms
#   (a) (no-gate) and (b) (gate-before-done) are unaffected when MYCO_R1_RUNNER_IMAGE is unset
#   and may also run through the Linux runner image when it is set.
# - Calls scripts/r1-launch.ts once (directly on the host, or inside the runner container through
#   scripts/r1-runner-docker.sh), without --plumbing, with --max-steps 32, --task-timeout 100
#   and an explicit --turn-timeout 100, under a hard wall cap (scripts/r1-runner-bound.mjs).
#   The cap is above the launcher's own bound (the 100 s task clock plus TRIAL_OVERHEAD_S,
#   1500 s, plus its kill grace of at most 30 s). It never relaunches, whatever the outcome.
# - The lock is held until no process of the trial (nor its Linux runner container, if any) is
#   left. The launcher starts in a session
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
#   other reason after the launch, every process so enumerated is sent SIGTERM (and the named
#   runner container, if running, is sent docker kill --signal=TERM), then SIGKILL with its group
#   (and docker kill / docker rm -f on the container) after a 60 s grace, and the lock is
#   released only after a fresh enumeration finds no trial process and `docker container inspect`
#   confirms the runner container is absent. Every docker call in the sweep is bounded to
#   DOCKER_TIMEOUT_S (5 s) through `scripts/r1-trial-procs.py docker` (portable across macOS and
#   Linux; ignores HUP/INT/QUIT/TERM so a group signal mid-sweep cannot kill the helper and
#   orphan docker, kills the timed-out docker process group and returns 124). A timeout or any
#   docker error other than "No such object"/"No such container" is never treated as absent. The
#   TERM grace is anchored to the sweep's start (`kill_grace + 1 s`), and the post-SIGKILL check
#   window is bounded by wall clock (`POST_KILL_WINDOW_S`, 10 s, hard-capped at `kill_grace +
#   15 s`). Worst-case sweep duration at defaults (even when every docker call takes ~4.8 s) is
#   <= 90 s (measured 85.1 s; <= 95 s if a group signal interrupts an in-flight 5 s call during
#   the post-LAUNCH_END sweep), so `start_keeper` (exit 125) always runs with >= 25 s of margin
#   before the watchdog's 120 s SIGKILL. The keeper itself bounds every `docker container inspect`
#   call to 5 s, treats timeouts and errors as not absent, and keeps holding the lock until both
#   trial processes and the container are confirmed gone.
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
#   whose desktop ledger names an image digest other than the pre-registered one (30), or an
#   arm (c) (self-check) stamp whose runnerHost is not Linux (31) or shows blocked user
#   namespaces (32), or whose runner image digest is missing or not pre-registration v7's
#   harness.runner.runnerImageDigest (33, RUNNER_IMAGE_DIGEST_NOT_REGISTERED; while v7 holds
#   the placeholder every runner trial is refused), is refused with that exit code and no
#   RECORD.md line; 28 when the check itself could not run.
# - Which pre-registration the stamp check reads (#1399) is this driver's mode, passed on its
#   argv, never anything the runner writes: R1 mode passes nothing more and the check reads
#   R1_CURRENT_PREREG (src/benchmark/upstream/prereg.ts), as before; R2 mode passes `r2` and the
#   check reads R2_CURRENT_PREREG, so codes 30 and 33 hold the trial to R2's
#   harness.provider.imageDigest and harness.runner.runnerImageDigest. While R2_CURRENT_PREREG
#   names the unfrozen draft, which pins no runner digest, every R2 runner trial is refused with
#   35 (RUNNER_IMAGE_DIGEST_NOT_IN_PREREG); R2 trials are plumbing until R2 is frozen, and
#   freezing swaps that constant. The check's stderr is kept in drive-logs/<run id>/
#   stamp-check.log, and its `STAMP_PREREG mode ... file ... sha256 ...` line (the file, its
#   SHA-256, its status and the digests it registers) is copied to progress.log before the
#   result, on a refusal too (`STAMP_PREREG none` if the check read none: it reads the file
#   only once the stamp itself has passed, so refusals 20 to 29 read none).
# - Runner mode (#1186 round 2): after taking the lock and before the launch, the driver reads
#   the runner image's RepoDigests with `docker image inspect` and passes the digest docker
#   resolved for the requested repository to the launcher as --runner-image-digest, which seals
#   it in the stamp's runnerImageDigest. An image docker cannot resolve that way is refused
#   (RUNNER_IMAGE_NOT_RESOLVED, exit 2).
# - The driver binds its own result (#1186 round 3, B3): it passes the stamp check what it did,
#   the digest it resolved in runner mode or `host` for a host launch, and the check refuses a
#   stamp that differs (33): a runner launch whose stamp says null or another digest, or a host
#   launch whose stamp carries a digest. A null digest passes only for a host launch the stamp
#   proves (runnerHost.container false) of arm (a) or (b).
#
# - R2 mode (R2 fidelity gap G4, lead ruling on #1308 issuecomment-7686136444): set
#   MYCO_R2_CLAUDE_LOGIN_FILE (absolute plain path of the operator's master copy of Claude
#   Code's login file; a path only) and MYCO_R2_CLAUDE_CONFIG_ROOT (absolute plain path of a
#   directory that holds per-trial config dirs and nothing else), with MYCO_R1_RUNNER_IMAGE and
#   without MYCO_R1_CLAUDE_CONFIG_DIR (else CLAUDE_CONFIG_MODE_CONFLICT or
#   R2_RUNNER_IMAGE_REQUIRED, exit 2, before the lock). Neither path may lie under the results
#   root, as given or with its parent dir canonicalized (R2_CLAUDE_CONFIG_IN_RESULTS; a parent
#   that does not exist is R2_CLAUDE_CONFIG_INVALID). After taking the lock, the driver makes
#   the trial's fresh config dir with scripts/r2-claude-config.sh create (its only entry the
#   login file, copied in with cp, mode 600; refused while an earlier trial's dir is left,
#   exit 3) and mounts it as the trial's CLAUDE_CONFIG_DIR. A HUP, INT, QUIT or TERM during
#   create, to the driver or to its group, is deferred until create has returned and the
#   driver holds the dir, then acted on, so any dir create made is finished (create runs as a
#   plain command, never in a command substitution). It also makes the run directory itself,
#   empty, so the runner gets the results root read-only and only the run directory writable
#   (MYCO_R2_RUN_DIR to scripts/r1-runner-docker.sh, --run-dir-premade to the launcher). The
#   launch also gets --r2 (#1308 item 7): the runner image's R2 checkout, whose runner checks the
#   task file against the R2 pre-registration before setup and keeps what OSWorld scored
#   (src/benchmark/upstream/myco_r2_scored.py, <run>/osworld-scored/manifest.json). Once
#   no process of the trial is left, on every exit path that reaches the sweep (normal end, a
#   failed or refused launch, a signal, a stamp refusal), it runs
#   scripts/r2-claude-config.sh finish: a changed login is copied back atomically over the
#   master, an unchanged one is left alone, and the dir is removed. The G4 stamp is
#   drive-logs/<run id>/claude-config.json (entry names at launch, removed at end; nothing from
#   the login's contents). A failed finish (copy-back failed, dir kept; or dir not removed) is
#   refused with exit 34 (CLAUDE_CONFIG_FINISH_FAILED) and no RECORD.md line. When a trial
#   process survives SIGKILL (exit 125), finish is not run: the dir stays, and the next R2
#   trial is refused until the operator recovers it.
# - R2 docker context (#1368, lead ruling outer-20261216T0317Z-r2-docker-context): R2 mode also
#   requires MYCO_R2_DOCKER_CONTEXT, the name of the docker context that holds R2's pinned fleet
#   image (IMAGE) and the runner image (a name only: [A-Za-z0-9][A-Za-z0-9._-]*). Unset in R2
#   mode it is refused with R2_DOCKER_CONTEXT_REQUIRED, malformed with
#   R2_DOCKER_CONTEXT_INVALID, and with DOCKER_HOST set (which docker lets override any
#   DOCKER_CONTEXT) with R2_DOCKER_HOST_SET, all exit 2 before the lock. Set outside R2 mode it
#   is refused with R2_DOCKER_CONTEXT_WITHOUT_R2_MODE (exit 2, before the lock): R1 mode always
#   uses colima-myco-r1, and a stray R2 context is never silently ignored. After taking the lock
#   the driver exports DOCKER_CONTEXT as that context, so every docker call of the trial (the
#   checks below, the runner launch through scripts/r1-runner-docker.sh, the sweep's container
#   inspect, kill and rm, and the keeper's inspects) goes to it. It then reads the context's
#   docker endpoint (`docker context inspect`; refused with R2_DOCKER_CONTEXT_NOT_FOUND if that
#   fails or names no endpoint, or one with whitespace, a control character, a quote or a
#   backslash) and records both as the run record of the daemon used: a
#   `DOCKER_CONTEXT context <name> endpoint <endpoint>` line in drive-logs/<run id>/progress.log
#   and drive-logs/<run id>/docker-context.json (schema myco.r2-docker-context/1: runId,
#   context, endpoint). Before the launch it checks, in that context, that the fleet image
#   exists (`docker image inspect IMAGE`; R2_FLEET_IMAGE_MISSING) and that the runner image
#   exists (R2_RUNNER_IMAGE_MISSING), then resolves the runner digest as in runner mode. Any
#   other failure of those inspects (a timeout, an unreachable daemon) is R2_DOCKER_UNREACHABLE.
#   All are exit 2 and logged REFUSED in progress.log, with no launch.
# - Runner reference: MYCO_R1_RUNNER_IMAGE is REPO@sha256:<64 hex>, resolved against the
#   image's RepoDigests by REPO. A reference that also carries a tag (REPO:TAG@sha256:...) is
#   refused in every mode before the lock (RUNNER_IMAGE_TAG_AND_DIGEST, exit 2): docker ignores
#   the tag of a digest reference, so the tag is never checked, and RepoDigests never lists it.
#
# Exit: the launch's exit code (0 ran, 1 runner failed, 2 launcher refusal, 124 stopped at the
# wall cap) when the stamp is accepted; 2 usage; 3 run directory, output or disk refusal; 10
# lock held; 20 to 33 stamp refusals; 34 R2 config dir finish failed; 35 R2 stamp refusal, no
# runner digest in the R2 pre-registration; 125 a trial process or
# container survived SIGKILL (the lock is kept until it exits); 129, 130, 131, 143 on SIGHUP,
# SIGINT, SIGQUIT, SIGTERM.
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
readonly SELF_CHECK_ARM=self-check
# The launcher bounds its runner at TASK_TIMEOUT_S + TRIAL_OVERHEAD_S (1600 s) and kills its
# group at most 30 s later; this cap sits above both.
readonly WALL_CAP_DEFAULT_S=1800
readonly KILL_GRACE_DEFAULT_S=60
readonly DOCKER_TIMEOUT_S=5
readonly POST_KILL_WINDOW_S=10
readonly REAP_HARD_EXTRA_S=15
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
digest_ref='^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$'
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

runner_image=${MYCO_R1_RUNNER_IMAGE:-}
claude_config_dir=${MYCO_R1_CLAUDE_CONFIG_DIR:-}
r2_login=${MYCO_R2_CLAUDE_LOGIN_FILE:-}
r2_config_root=${MYCO_R2_CLAUDE_CONFIG_ROOT:-}
r2_docker_context=${MYCO_R2_DOCKER_CONTEXT:-}
r2=
if [ -n "$r2_login" ] || [ -n "$r2_config_root" ]; then
  r2=1
  [ -n "$runner_image" ] || refuse R2_RUNNER_IMAGE_REQUIRED 2
  [ -z "$claude_config_dir" ] || refuse CLAUDE_CONFIG_MODE_CONFLICT 2
  [ -n "$r2_docker_context" ] || refuse R2_DOCKER_CONTEXT_REQUIRED 2
  [[ $r2_docker_context =~ $segment ]] || refuse R2_DOCKER_CONTEXT_INVALID 2
  [ -z "${DOCKER_HOST:-}" ] || refuse R2_DOCKER_HOST_SET 2
  for p in "$r2_login" "$r2_config_root"; do
    case "$p" in
      /?*) ;;
      *) refuse R2_CLAUDE_CONFIG_INVALID 2 ;;
    esac
    case "$p/" in
      */../* | */./* | *:* | *//*) refuse R2_CLAUDE_CONFIG_INVALID 2 ;;
    esac
  done
elif [ -n "$r2_docker_context" ]; then
  refuse R2_DOCKER_CONTEXT_WITHOUT_R2_MODE 2
fi
if [ "$arm" = "$SELF_CHECK_ARM" ] && [ -z "$runner_image" ]; then
  refuse RUNNER_IMAGE_REQUIRED 2
fi
osworld=
python=$3
if [ -n "$runner_image" ]; then
  [[ $runner_image =~ $digest_ref ]] || refuse RUNNER_IMAGE_NOT_DIGEST_PINNED 2
  # The repository's last path component never carries a tag (a registry's :port comes before
  # the first slash, so it is not in that component).
  runner_repo=${runner_image%@sha256:*}
  case "${runner_repo##*/}" in
    *:*) refuse RUNNER_IMAGE_TAG_AND_DIGEST 2 ;;
  esac
  if [ -z "$r2" ]; then
    [ -n "$claude_config_dir" ] || refuse CLAUDE_CONFIG_DIR_MISSING 2
    case "$claude_config_dir" in
      /?*) ;;
      *) refuse CLAUDE_CONFIG_DIR_INVALID 2 ;;
    esac
    case "/$claude_config_dir/" in
      */../* | */./* | *:*) refuse CLAUDE_CONFIG_DIR_INVALID 2 ;;
    esac
  fi
  myco=$(cd -- "$2" 2>/dev/null && pwd -P) || refuse MYCO_MISSING 2
  [ -f "$myco/scripts/r1-runner-docker.sh" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
  if [ -n "$r2" ]; then
    [ -f "$myco/scripts/r2-claude-config.sh" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
  fi
else
  osworld=$(cd -- "$1" 2>/dev/null && pwd -P) || refuse OSWORLD_MISSING 2
  myco=$(cd -- "$2" 2>/dev/null && pwd -P) || refuse MYCO_MISSING 2
  for path in "$python" "$claude"; do
    [[ $path == /* ]] && [ -f "$path" ] && [ -x "$path" ] || refuse EXECUTABLE_MISSING 2
  done
  [ -f "$myco/scripts/r1-launch.ts" ] || refuse MYCO_CHECKOUT_INCOMPLETE 2
fi
tsx=$myco/node_modules/.bin/tsx
procs=$myco/scripts/r1-trial-procs.py
for path in scripts/vm-lock.sh scripts/r1-runner-bound.mjs \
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

if [ -n "$runner_image" ]; then
  case "$8" in
    / | *:*) refuse RESULTS_ROOT_INVALID 2 ;;
  esac
fi
mkdir -p -- "$8"
results_root=$(cd -- "$8" && pwd -P)
if [ -n "$runner_image" ]; then
  case "$results_root" in
    / | *:*) refuse RESULTS_ROOT_INVALID 2 ;;
  esac
fi
if [ -n "$r2" ]; then
  # The login never sits under the results root, which is an artifact and is mounted into the
  # runner (read-only in R2 mode). The results root is canonical (pwd -P), so each path is
  # checked both as given and with its parent dir canonicalized: a parent that reaches the
  # results root through a symbolic link is refused too. (The last component itself is never a
  # symbolic link: r2-claude-config.sh refuses a linked login file or config root.)
  for p in "$r2_login" "$r2_config_root"; do
    parent=${p%/*}
    parent=$(cd -- "${parent:-/}" 2>/dev/null && pwd -P) || refuse R2_CLAUDE_CONFIG_INVALID 2
    for q in "$p" "${parent%/}/${p##*/}"; do
      case "$q/" in
        "$results_root"/*) refuse R2_CLAUDE_CONFIG_IN_RESULTS 2 ;;
      esac
    done
  done
fi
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
runner_container=
# R2 mode (G4): the trial's config dir once created, set when its finish ran, and set when a
# keeper holds the lock (then finish never runs: a trial process may still use the dir).
r2_config_dir=
r2_config_done=
kept=
# G4 finish: copy a changed login back atomically, remove the dir, complete the G4 stamp. Runs
# only once no process of the trial is left (or none ever started).
finish_r2_config() {
  r2_config_done=1
  if bash "$myco/scripts/r2-claude-config.sh" finish "$r2_config_dir" "$r2_login" \
    "$logs_dir/claude-config.json" 2>>"$progress"; then
    note "CLAUDE_CONFIG_REMOVED $r2_config_dir" || true
    return 0
  fi
  note "CLAUDE_CONFIG_FINISH_FAILED $r2_config_dir" || true
  return 1
}
# Run a docker subcommand with a hard per-call timeout (portable across macOS and Linux).
# Exits with docker's exit code, 124 on timeout, or 127 if docker could not be started.
docker_bounded() {
  python3 -I "$procs" docker "$DOCKER_TIMEOUT_S" "$@"
}
# Container state for a Linux-runner trial: absent, stopped, running, timeout, or unknown.
container_state() {
  if [ -z "$runner_container" ]; then
    echo absent
    return 0
  fi
  local out status=0
  out=$(docker_bounded container inspect -f '{{.State.Running}}' "$runner_container" 2>&1) || status=$?
  if [ "$status" -eq 0 ]; then
    case "$out" in
      true) echo running ;;
      false) echo stopped ;;
      *) echo unknown ;;
    esac
  elif [ "$status" -eq 124 ]; then
    echo timeout
  else
    case "$out" in
      *"No such object"* | *"No such container"*) echo absent ;;
      *) echo unknown ;;
    esac
  fi
}
# Remove a stopped container (if --rm did not finish), record its latest state in cstate, and
# return 0 iff confirmed absent, 2 on timeout, or 1 otherwise (running, stopped, unknown error).
container_gone() {
  cstate=absent
  if [ -z "$runner_container" ]; then return 0; fi
  cstate=$(container_state)
  if [ "$cstate" = stopped ]; then
    if docker_bounded rm -f "$runner_container" >/dev/null 2>&1; then
      cstate=$(container_state)
    fi
  fi
  case "$cstate" in
    absent) return 0 ;;
    timeout) return 2 ;;
    *) return 1 ;;
  esac
}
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
# Stop every process of the trial (and its Linux runner container, if any): SIGTERM, the grace,
# then SIGKILL with its group (and bounded docker kill / docker rm -f). Succeeds, and settles the
# trial, only when a fresh enumeration finds no trial process and `docker container inspect`
# confirms the runner container is absent. Every docker call is bounded by DOCKER_TIMEOUT_S and
# the whole sweep is bounded by wall clock (<= 90 s at defaults, <= 95 s if interrupted mid-sweep)
# so start_keeper always runs with >= 25 s of margin before the watchdog's 120 s kill grace.
reap() {
  local reap_start term_end post_end hard_end last_kill cstate cg_rc kill_rc docker_hung
  reap_start=$SECONDS
  cstate=absent
  if scan - && [ -z "$trial" ]; then
    if container_gone; then settled=1; return 0; fi
  else
    container_gone || true
  fi
  note "TRIAL_STOP SIGTERM to ${trial:-none}${runner_container:+ container=$runner_container($cstate)}" || true
  scan TERM || true
  if [ -n "$runner_container" ] && [ "$cstate" != absent ]; then
    docker_bounded kill --signal=TERM "$runner_container" >/dev/null 2>&1 || true
  fi
  # SECONDS counts whole seconds, so the grace runs between kill_grace and kill_grace + 1 s
  # (round 2 measured 1.4 times the nominal grace when it was counted in polls). Anchored to
  # reap_start so slow or timed-out docker calls never push the sweep past the watchdog's grace.
  term_end=$((reap_start + kill_grace + 1))
  while [ "$SECONDS" -lt "$term_end" ]; do
    if scan - && [ -z "$trial" ] && container_gone; then settled=1; return 0; fi
    sleep 0.2
  done
  note "TRIAL_STOP SIGKILL to ${trial:-none}${runner_container:+ container=$runner_container}" || true
  scan KILL || true
  docker_hung=
  if [ -n "$runner_container" ]; then
    kill_rc=0
    docker_bounded kill "$runner_container" >/dev/null 2>&1 || kill_rc=$?
    if [ "$kill_rc" -eq 124 ]; then
      docker_hung=1
    else
      docker_bounded rm -f "$runner_container" >/dev/null 2>&1 || kill_rc=$?
      if [ "$kill_rc" -eq 124 ]; then docker_hung=1; fi
    fi
  fi
  hard_end=$((reap_start + kill_grace + REAP_HARD_EXTRA_S))
  post_end=$((SECONDS + POST_KILL_WINDOW_S))
  if [ "$post_end" -gt "$hard_end" ]; then post_end=$hard_end; fi
  last_kill=$SECONDS
  while [ "$SECONDS" -lt "$post_end" ]; do
    if scan - && [ -z "$trial" ]; then
      if [ -n "$docker_hung" ]; then return 1; fi
      cg_rc=0
      container_gone || cg_rc=$?
      if [ "$cg_rc" -eq 0 ]; then settled=1; return 0; fi
      if [ "$cg_rc" -eq 2 ]; then return 1; fi
    fi
    if [ $((SECONDS - last_kill)) -ge 2 ]; then
      last_kill=$SECONDS
      scan KILL || true
      if [ -n "$runner_container" ] && [ -z "$docker_hung" ]; then
        kill_rc=0
        docker_bounded kill "$runner_container" >/dev/null 2>&1 || kill_rc=$?
        if [ "$kill_rc" -eq 124 ]; then
          docker_hung=1
        else
          docker_bounded rm -f "$runner_container" >/dev/null 2>&1 || kill_rc=$?
          if [ "$kill_rc" -eq 124 ]; then docker_hung=1; fi
        fi
      fi
    fi
    sleep 0.2
  done
  return 1
}
# A process of the trial survived SIGKILL (or the table could not be read, or the runner
# container could not be confirmed absent): a keeper in its own session keeps the lock
# descriptor until the register, the tokens and the container name nothing alive.
start_keeper() {
  settled=1
  kept=1
  note "LOCK_KEPT trial processes alive: ${trial:-unknown}${runner_container:+ container=$runner_container}; a keeper holds the lock until they exit" || true
  # shellcheck disable=SC2086
  MYCO_R1_KEEPER_CONTAINER=$runner_container nohup python3 -I "$procs" hold "$driver_pgid" "$groups" "$retired" $trial \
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
  if [ -n "$r2_config_dir" ] && [ -z "$r2_config_done" ] && [ -z "$kept" ]; then
    trap '' HUP INT QUIT TERM
    if ! finish_r2_config && [ "$status" != "$LOCK_KEPT_EXIT" ]; then status=34; fi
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
if [ -n "$r2" ]; then
  export DOCKER_CONTEXT=$r2_docker_context
else
  export DOCKER_CONTEXT=colima-myco-r1
fi
cd "$myco"

# R2 mode (#1368): the context's endpoint is recorded, then both images are checked in it.
# r2_image_present REF MISSING_CODE refuses unless docker finds REF in DOCKER_CONTEXT.
r2_image_present() {
  local err status=0
  err=$(docker_bounded image inspect --format '{{.Id}}' "$1" 2>&1 >/dev/null) || status=$?
  if [ "$status" = 0 ]; then return 0; fi
  case "$err" in
    *"No such image"*) refuse "$2" 2 ;;
    *) refuse R2_DOCKER_UNREACHABLE 2 ;;
  esac
}
if [ -n "$r2" ]; then
  docker_endpoint=$(docker_bounded context inspect --format '{{.Endpoints.docker.Host}}' \
    "$DOCKER_CONTEXT" 2>/dev/null) || refuse R2_DOCKER_CONTEXT_NOT_FOUND 2
  # One URL with nothing JSON would have to escape: no whitespace, control character, quote or
  # backslash (a backslash is literal inside brackets).
  endpoint_re='^[A-Za-z][A-Za-z0-9+.-]*://[^[:space:][:cntrl:]"\]+$'
  [[ $docker_endpoint =~ $endpoint_re ]] || refuse R2_DOCKER_CONTEXT_NOT_FOUND 2
  printf '{"schema":"myco.r2-docker-context/1","runId":"%s","context":"%s","endpoint":"%s"}\n' \
    "$run_id" "$DOCKER_CONTEXT" "$docker_endpoint" > "$logs_dir/docker-context.json"
  note "DOCKER_CONTEXT context $DOCKER_CONTEXT endpoint $docker_endpoint"
  r2_image_present "$image" R2_FLEET_IMAGE_MISSING
  note "FLEET_IMAGE_PRESENT $image"
  r2_image_present "$runner_image" R2_RUNNER_IMAGE_MISSING
  note "RUNNER_IMAGE_PRESENT $runner_image"
fi

# #1186 round 2 (pre-registration v7, harness.runner.runnerImageDigest): the runner image digest
# the launcher seals in the run stamp is the one docker resolved, never only the requested
# string. `docker image inspect` lists the image's RepoDigests; the entries for the requested
# repository give it: the requested digest when docker lists it there, else the one other digest
# docker lists for that repository. None, more than one other, or a failed inspect is refused
# before the launch (RUNNER_IMAGE_NOT_RESOLVED). The stamp check then holds the sealed digest to
# the registered one (exit 33).
runner_digest=
if [ -n "$runner_image" ]; then
  runner_repo=${runner_image%@sha256:*}
  requested_digest=${runner_image##*@}
  repo_digests=$(docker_bounded image inspect --format '{{json .RepoDigests}}' "$runner_image" 2>/dev/null) ||
    refuse RUNNER_IMAGE_NOT_RESOLVED 2
  repo_digest_re='"([^"]+)@(sha256:[0-9a-f]{64})"'
  listed=()
  rest=$repo_digests
  while [[ $rest =~ $repo_digest_re ]]; do
    if [ "${BASH_REMATCH[1]}" = "$runner_repo" ]; then listed+=("${BASH_REMATCH[2]}"); fi
    rest=${rest#*"${BASH_REMATCH[0]}"}
  done
  for d in ${listed[@]+"${listed[@]}"}; do
    if [ "$d" = "$requested_digest" ]; then runner_digest=$d; fi
  done
  if [ -z "$runner_digest" ]; then
    others=$(printf '%s\n' ${listed[@]+"${listed[@]}"} | sort -u | grep -c . || true)
    [ "$others" = 1 ] || refuse RUNNER_IMAGE_NOT_RESOLVED 2
    runner_digest=${listed[0]}
  fi
  note "RUNNER_IMAGE_RESOLVED requested $requested_digest resolved $runner_digest"
fi

# R2 mode (G4): the trial's own fresh config dir, then its run directory, made here (empty) so
# the runner can get the results root read-only and only this directory writable.
if [ -n "$r2" ]; then
  # A HUP, INT, QUIT or TERM during create is deferred, not acted on at once: create ignores it
  # from before its mkdir to its end, and the driver only notes it until it holds the dir. It
  # then acts on it as usual (terminate), and the EXIT trap finishes the dir, so none of these
  # four signals, to the driver or to its process group, leaves a dir behind (round 2 N1).
  # create runs as a plain command, never inside $( ): a command substitution forks a subshell
  # with the driver's traps reset, which a TERM, HUP or QUIT to the group kills, and the driver
  # would never learn of the dir create went on to make (#1349 round 3 F1). The driver names
  # the dir itself (ROOT/RUN_ID, as create makes it), so it needs no output from create. A
  # trapped signal that arrives while create runs is acted on by bash only once create returns.
  r2_signal=
  trap 'r2_signal=129' HUP
  trap 'r2_signal=130' INT
  trap 'r2_signal=131' QUIT
  trap 'r2_signal=143' TERM
  created_status=0
  bash "$myco/scripts/r2-claude-config.sh" create "$r2_config_root" "$run_id" \
    "$r2_login" "$logs_dir/claude-config.json" >/dev/null 2>>"$progress" || created_status=$?
  if [ "$created_status" = 0 ]; then
    r2_config_dir=$r2_config_root/$run_id
    claude_config_dir=$r2_config_dir
  fi
  trap 'terminate 129' HUP
  trap 'terminate 130' INT
  trap 'terminate 131' QUIT
  trap 'terminate 143' TERM
  if [ -n "$r2_signal" ]; then terminate "$r2_signal"; fi
  if [ "$created_status" != 0 ]; then
    if [ "$created_status" = 3 ]; then refuse CLAUDE_CONFIG_NOT_FRESH 3; fi
    refuse CLAUDE_CONFIG_NOT_CREATED 2
  fi
  note "CLAUDE_CONFIG_CREATED $r2_config_dir"
  mkdir -- "$run_dir"
  export MYCO_R2_RUN_DIR=$run_dir
fi

launch_args=(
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
)
if [ -n "$runner_image" ]; then
  runner_container="myco-r1-runner-$run_id"
  launch_args+=(--runner-image-digest "$runner_digest")
  # R2 mode also runs R2's runner, which calls the G1/G2 keeper (--r2, #1308 item 7).
  if [ -n "$r2" ]; then launch_args+=(--run-dir-premade --r2); fi
  export MYCO_R1_RUNNER_CONTAINER_NAME=$runner_container
  launch=(
    bash "$myco/scripts/r1-runner-docker.sh"
    "$runner_image"
    "$results_root"
    "$claude_config_dir"
    launch
    "${launch_args[@]}"
  )
else
  launch=(
    "$tsx" "$myco/scripts/r1-launch.ts"
    --osworld "$osworld"
    "${launch_args[@]}"
    --claude "$claude"
    --python "$python"
  )
fi
if [ -n "$gate" ]; then launch+=(--gate-cmd "$gate"); fi

groups=$logs_dir/trial-groups
: > "$groups"
note "LAUNCH_START run $run_id task $task arm $arm wall cap ${wall_cap}s${runner_image:+ runner_image=$runner_image container=$runner_container}"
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
if [ -n "$r2_config_dir" ]; then
  finish_r2_config || refuse CLAUDE_CONFIG_FINISH_FAILED 34
fi

# Check the stamp the launcher wrote, as the grader does. Every value on the RECORD.md line
# except the exit code comes from it, never from this driver's own options.
# #1186 round 3 (B3): the check is told what this driver actually did, the digest it resolved
# and passed in runner mode or `host` for a host launch, and refuses a stamp that differs (33).
launched_as=host
if [ -n "$runner_image" ]; then launched_as=$runner_digest; fi
# #1399: the pre-registration the check holds the trial to is this driver's mode: R2 mode names
# R2's (R2_CURRENT_PREREG) with a trailing `r2`; R1 mode passes nothing more, so it reads
# R1_CURRENT_PREREG as before. The check's stderr is kept in the run's drive log
# (stamp-check.log), and its STAMP_PREREG line (which file, its SHA-256, the digests it
# registers) is copied to progress.log, on a refusal too; `STAMP_PREREG none` when the check
# refused before reading one (20 to 29).
stamp_args=("$run_dir" "$run_id" "$task" "$arm" "$launched_as")
if [ -n "$r2" ]; then stamp_args+=(r2); fi
stamp_status=0
stamp=$("$tsx" "$myco/scripts/r1-stamp-check.ts" "${stamp_args[@]}" 2>"$logs_dir/stamp-check.log") ||
  stamp_status=$?
stamp_prereg=$(grep -m 1 '^STAMP_PREREG ' "$logs_dir/stamp-check.log" 2>/dev/null) || stamp_prereg=
note "${stamp_prereg:-STAMP_PREREG none}"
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
  31) refuse RUNNER_HOST_NOT_LINUX 31 ;;
  32) refuse RUNNER_USERNS_BLOCKED 32 ;;
  33) refuse RUNNER_IMAGE_DIGEST_NOT_REGISTERED 33 ;;
  35) refuse RUNNER_IMAGE_DIGEST_NOT_IN_PREREG 35 ;;
  *) refuse STAMP_CHECK_FAILED 28 ;;
esac
IFS=$'\t' read -r seconds source sha <<< "$stamp"

line="- run $run_id, task $task, arm $arm: turn-timeout $seconds s ($source), launch exit $status, stamp sha256 $sha$overrides"
printf '%s\n' "$line" >> "$record"
note "RECORDED $line"
exit "$status"
