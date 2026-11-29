#!/usr/bin/env bash
# clock-capture.sh <label>: the read-only host/guest clock capture for trial-base build evidence
# (#772 F4; it replaces the out-of-repo wrapper that wrote build2-clock-sync.log).
#
# usage (under the same scripts/vm-session.sh hold as the build, appending to the evidence):
#   scripts/trial-base/clock-capture.sh "start (step 2)" >> <evidence-dir>/clock-sync.log
#
# It reads clocks and nothing else: it sets no time, starts or stops no service and writes no
# file in the guest or on the host (its only output is stdout). The commands it runs are exactly
# HOST_DATE and GUEST_COMMANDS below, and each is printed into the log, verbatim, before its
# output, so "read-only" is checkable from the log itself. `w32tm /query /status` only queries;
# on the trial base it reports that Windows Time is not running (0x80070426), which is the point.
set -uo pipefail

LABEL=${1:?usage: clock-capture.sh <label>}
VM=${MYCO_VM_SCRIPTS:-$HOME/VMs/myco-win11/scripts}
VSSH="$VM/vssh"

HOST_DATE=(date -u +%Y-%m-%dT%H:%M:%SZ)
GUEST_COMMANDS=(
  'Get-Date -Format o'
  "(Get-Date).ToUniversalTime().ToString('o')"
  'w32tm /query /status'
)

echo "== $LABEL, host $("${HOST_DATE[@]}")"
echo "host command: ${HOST_DATE[*]}"
for c in "${GUEST_COMMANDS[@]}"; do
  echo "guest command (vssh): $c"
  "$VSSH" "$c" 2>&1 | tr -d '\r' | grep -v -e 'post-quantum' -e 'openssh.com/pq.html'
done
echo "== host after $("${HOST_DATE[@]}")"
