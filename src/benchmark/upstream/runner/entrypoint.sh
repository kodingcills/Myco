#!/bin/bash
# The Linux R1 runner image's entry point (#1187). Subcommands:
#
#   help                 this text
#   host                 the runner host as the run stamp records it (OS, kernel, userns sysctls)
#   preflight [ARGS]     arm (c)'s sandbox preflight (scripts/r1-sandbox-preflight.py) from the
#                        runner's working directory; exit 0 only when every case met its
#                        expectation. ARGS go to the script (for example --case clean).
#   launch ARGS          one R1 trial: scripts/r1-launch.ts with --osworld, --python and --claude
#                        fixed to this image's own (do not pass them), and ARGS for the rest
#                        (--results-root, --run-prefix, --task, --arm, --provider myco-fleet,
#                        --model, --max-steps, --image, --task-timeout, --turn-timeout,
#                        --runner-image-digest sha256:<64 hex> (required), [--gate-cmd]).
#                        With --r2 (an R2 trial, #1308 item 7) the checkout is /opt/osworld-r2,
#                        R2's runner (R1's plus the keeper patch); without it /opt/osworld, R1's.
#
# Nothing here reads a secret. `claude` finds its login in CLAUDE_CONFIG_DIR, a directory the
# operator mounts; the route passes that variable's name through, never a value from here.
set -euo pipefail

readonly MYCO=/opt/myco
readonly OSWORLD=/opt/osworld
readonly OSWORLD_R2=/opt/osworld-r2
readonly PYTHON=/opt/r1-venv/bin/python
readonly CLAUDE=/usr/local/bin/claude

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; }

cmd=${1:-help}
[ "$#" -gt 0 ] && shift
case "$cmd" in
  help | -h | --help)
    usage
    ;;
  host)
    cd "$OSWORLD"
    exec /usr/bin/python3 -I "$MYCO/scripts/r1-sandbox-preflight.py" --case host
    ;;
  preflight)
    cd "$OSWORLD"
    # The runner's own interpreter (the venv's, which resolves to the distribution Python), as
    # the gate runs under it.
    exec "$PYTHON" -I "$MYCO/scripts/r1-sandbox-preflight.py" "$@"
    ;;
  launch)
    digest_flags=0
    prev=
    osworld=$OSWORLD
    for a in "$@"; do
      case "$a" in
        --osworld | --python | --claude)
          echo "REFUSED: $a is fixed by the runner image" >&2
          exit 2
          ;;
        # R2 (#1308 item 7): R2's checkout, whose runner calls the G1/G2 keeper. The launcher
        # refuses an R2 launch on any other runner, and r1-launch.ts a repeated --r2.
        --r2) osworld=$OSWORLD_R2 ;;
      esac
      if [ "$prev" = --runner-image-digest ]; then
        [[ $a =~ ^sha256:[0-9a-f]{64}$ ]] || {
          echo 'REFUSED: RUNNER_IMAGE_DIGEST_REQUIRED' >&2
          exit 2
        }
      fi
      if [ "$a" = --runner-image-digest ]; then digest_flags=$((digest_flags + 1)); fi
      prev=$a
    done
    # #1186 round 3 (B3): a trial in this image always records the runner digest it ran in; a
    # launch without exactly one --runner-image-digest sha256:<64 hex> is refused, so the
    # launcher never writes null here.
    if [ "$digest_flags" != 1 ] || [ "$prev" = --runner-image-digest ]; then
      echo 'REFUSED: RUNNER_IMAGE_DIGEST_REQUIRED' >&2
      exit 2
    fi
    # The docker CLI talks to the mounted socket; a context name from the operator's host does
    # not exist here.
    unset DOCKER_CONTEXT
    cd "$MYCO"
    exec "$MYCO/node_modules/.bin/tsx" "$MYCO/scripts/r1-launch.ts" \
      --osworld "$osworld" --python "$PYTHON" --claude "$CLAUDE" "$@"
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
