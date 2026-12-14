#!/bin/bash
# Start the Linux R1 runner image (#1187) in the runner VM's docker, with exactly what arm (c)'s
# sandbox and the fleet need, and nothing secret on the command line.
#
#   bash scripts/r1-runner-docker.sh IMAGE RESULTS_DIR CLAUDE_CONFIG_DIR SUBCOMMAND [ARGS...]
#
#   IMAGE              the runner image by digest (name@sha256:<64 hex>)
#   RESULTS_DIR        absolute path on the docker host, mounted at the same path (the launcher's
#                      --results-root names it)
#   CLAUDE_CONFIG_DIR  absolute path on the docker host of Claude Code's config directory, holding
#                      its login; mounted at /home/runner/.claude-config and named by
#                      CLAUDE_CONFIG_DIR, so `claude` reads its login at the point of use. It is a
#                      path, never a value: no key or token is in argv, ENV or the image.
#   SUBCOMMAND         the image's: host, preflight, launch (see its entrypoint)
#
# What it passes to docker, and why:
#  - --network host: the fleet provider publishes each desktop on the docker host's 127.0.0.1
#    and connects there;
#  - the docker socket and its group (--group-add): the provider starts the desktops with the
#    docker CLI, on the same daemon;
#  - --security-opt seccomp=unconfined, apparmor=unconfined, systempaths=unconfined: docker's
#    default profiles refuse the sandbox's user namespace (seccomp), its mounts (AppArmor) and
#    its proc mount (the masked /proc paths). Each one alone leaves the sandbox unbuildable
#    (measured in myco-r1, #1187). The sandbox itself still runs with no capabilities,
#    no_new_privs, an empty network namespace and a read-only root;
#  - never --privileged, never -e with a value.
#
# MYCO_R2_RUN_DIR (R2 fidelity gap G4, R2 mode of scripts/r1-evidence-drive.sh): the trial's run
# directory, RESULTS_DIR/<run id>, which the driver has already made (an existing directory, not
# a symbolic link). With it, RESULTS_DIR is mounted read-only and only that run directory
# writable, at the same paths; it is allowed for `launch` only, and the launch must pass
# --run-dir-premade exactly once (else REFUSED: RUN_DIR_PREMADE_REQUIRED), so the launcher
# writes into the directory the driver made instead of making it.
#
# MYCO_R1_RUNNER_CONTAINER_NAME optionally names the container (--name, plain segment) so an
# evidence driver can stop and verify its removal before releasing the VM lock (#1193).
# MYCO_R1_DOCKER_DRY_RUN=1 prints the docker argv (one per line) instead of running it (tests).
# Hold the Myco VM lock around a real run (scripts/vm-lock.sh). Exit 2 on a usage error.
set -euo pipefail

usage() {
  echo 'Usage: r1-runner-docker.sh IMAGE RESULTS_DIR CLAUDE_CONFIG_DIR SUBCOMMAND [ARGS...]' >&2
  exit 2
}
[ "$#" -ge 4 ] || usage
image=$1 results=$2 config=$3
shift 3
[[ $image =~ ^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]] || { echo 'REFUSED: IMAGE_NOT_DIGEST_PINNED' >&2; exit 2; }
for p in "$results" "$config"; do
  case $p in /?*) ;; *) echo 'REFUSED: PATH_NOT_ABSOLUTE' >&2; exit 2 ;; esac
  case /$p/ in */../* | */./* | *:*) echo 'REFUSED: PATH_NOT_PLAIN' >&2; exit 2 ;; esac
done
case $1 in host | preflight | launch | help) ;; *) usage ;; esac

# #1186 round 3 (B3): a launch in the runner image must name the runner digest it runs in, so
# the launcher never records null there. Exactly one --runner-image-digest sha256:<64 hex>, or
# the launch is refused before docker starts (the image's entrypoint refuses the same).
if [ "$1" = launch ]; then
  digest_flags=0
  prev=
  for a in "${@:2}"; do
    if [ "$prev" = --runner-image-digest ] && ! [[ $a =~ ^sha256:[0-9a-f]{64}$ ]]; then
      echo 'REFUSED: RUNNER_IMAGE_DIGEST_REQUIRED' >&2
      exit 2
    fi
    if [ "$a" = --runner-image-digest ]; then digest_flags=$((digest_flags + 1)); fi
    prev=$a
  done
  if [ "$digest_flags" != 1 ] || [ "$prev" = --runner-image-digest ]; then
    echo 'REFUSED: RUNNER_IMAGE_DIGEST_REQUIRED' >&2
    exit 2
  fi
fi

run_dir=${MYCO_R2_RUN_DIR:-}
if [ -n "$run_dir" ]; then
  [ "$1" = launch ] || { echo 'REFUSED: RUN_DIR_LAUNCH_ONLY' >&2; exit 2; }
  run_name=${run_dir#"$results"/}
  if [ "$run_dir" != "$results/$run_name" ] || ! [[ $run_name =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    echo 'REFUSED: RUN_DIR_INVALID' >&2
    exit 2
  fi
  [ -d "$run_dir" ] && [ ! -L "$run_dir" ] || { echo 'REFUSED: RUN_DIR_INVALID' >&2; exit 2; }
  premade=0
  for a in "${@:2}"; do
    if [ "$a" = --run-dir-premade ]; then premade=$((premade + 1)); fi
  done
  [ "$premade" = 1 ] || { echo 'REFUSED: RUN_DIR_PREMADE_REQUIRED' >&2; exit 2; }
fi

container_name=${MYCO_R1_RUNNER_CONTAINER_NAME:-}
if [ -n "$container_name" ]; then
  [[ $container_name =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || {
    echo 'REFUSED: CONTAINER_NAME_INVALID' >&2
    exit 2
  }
fi

socket=${MYCO_R1_DOCKER_SOCKET:-/var/run/docker.sock}
if [ "${MYCO_R1_DOCKER_DRY_RUN:-}" = 1 ]; then
  gid=${MYCO_R1_DOCKER_SOCKET_GID:-0}
else
  gid=$(docker run --rm --entrypoint stat -v "$socket:/s" "$image" -c %g /s)
fi
[[ $gid =~ ^[0-9]+$ ]] || { echo 'REFUSED: SOCKET_GROUP_UNKNOWN' >&2; exit 2; }

argv=(docker run --rm --init)
if [ -n "$container_name" ]; then argv+=(--name "$container_name"); fi
argv+=(
  --network host
  --security-opt seccomp=unconfined
  --security-opt apparmor=unconfined
  --security-opt systempaths=unconfined
  -v "$socket:/var/run/docker.sock"
  --group-add "$gid"
)
if [ -n "$run_dir" ]; then
  argv+=(-v "$results:$results:ro" -v "$run_dir:$run_dir")
else
  argv+=(-v "$results:$results")
fi
argv+=(
  -v "$config:/home/runner/.claude-config"
  -e CLAUDE_CONFIG_DIR=/home/runner/.claude-config
  "$image" "$@"
)
if [ "${MYCO_R1_DOCKER_DRY_RUN:-}" = 1 ]; then
  printf '%s\n' "${argv[@]}"
  exit 0
fi
exec "${argv[@]}"
