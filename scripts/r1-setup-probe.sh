#!/bin/bash
# Run one model-free probe under the same VM lock as the R1 plumbing driver.
set -euo pipefail

if [ "$#" -ne 5 ]; then
  echo 'Usage: r1-setup-probe.sh OSWORLD_CHECKOUT MYCO_CHECKOUT VENV_PYTHON IMAGE OUTPUT_DIR' >&2
  exit 2
fi
for arg in "$@"; do
  case "$arg" in
    --*) echo 'REFUSED: unexpected option' >&2; exit 2 ;;
  esac
done

osworld=$(cd "$1" && pwd -P)
myco=$(cd "$2" && pwd -P)
python=$(cd "$(dirname -- "$3")" && pwd -P)/$(basename -- "$3")
image=$4
output=$(cd "$(dirname -- "$5")" && pwd -P)/$(basename -- "$5")
if [ ! -x "$python" ] || [ ! -f "$myco/scripts/r1-setup-probe.py" ]; then
  echo 'REFUSED: probe script or Python unavailable' >&2
  exit 2
fi
if [ -e "$output" ] || [ -L "$output" ]; then
  echo 'REFUSED: OUTPUT_EXISTS' >&2
  exit 3
fi
free=$(df -Pk / | awk 'NR == 2 {print $4}')
if [ "${free:-0}" -lt 10485760 ]; then
  echo 'REFUSED: less than 10 GiB free on output filesystem' >&2
  exit 3
fi
mkdir -- "$output"
progress=$output/progress.log
note() { echo "$(date -u +%FT%TZ) $*" | tee -a "$progress"; }

source "$myco/scripts/vm-lock.sh"
bound_pid=
terminate() {
  if [ -n "$bound_pid" ]; then
    kill -TERM "$bound_pid" 2>/dev/null || true
    wait "$bound_pid" || true
  fi
  exit "$1"
}
trap vm_lock_release EXIT
trap 'terminate 129' HUP
trap 'terminate 130' INT
trap 'terminate 143' TERM

vm_lock_acquire r1-setup-probe "$progress" || { status=$?; note LOCK_REFUSED; exit "$status"; }
note LOCK_ACQUIRED
export DOCKER_CONTEXT=colima-myco-r1
cd "$osworld"

note PROBE_START
# SIGTERM at 570s allows the probe to clean up and write its report before the 600s hard cap.
node "$myco/scripts/r1-runner-bound.mjs" 570 30 "$python" -I -B "$myco/scripts/r1-setup-probe.py" \
  --image "$image" --out "$output/report.json" 3>>"$progress" >/dev/null 2>&1 &
bound_pid=$!
status=0
wait "$bound_pid" || status=$?
bound_pid=
if grep -qx RUNNER_TIMED_OUT "$progress"; then
  status=124
  note PROBE_TIMED_OUT
fi
note "PROBE_END exit=$status"
exit "$status"
