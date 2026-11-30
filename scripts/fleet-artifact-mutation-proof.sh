#!/usr/bin/env bash
# Mutation proofs for the Linux desktop fleet's throughput artifact (#668). Not run in CI: it
# edits src/parallel in place and restores it on exit. Each mutant must make the targeted tests
# fail (not hang: each run has a timeout); the script exits 0 only when every mutant is caught
# and the restored tree passes. No VM, no network, no model.
#
# Artifact check (src/parallel/throughput-artifact.ts):
#   a1: the summary is not compared with its recomputation from the raw rows.
#   a2: `evidence: false` is not required.
#   a3: the levels need not be exactly K = 1, 2, 4.
#   a4: a peak above K is not a cap breach.
#   a5: K desktops above the memory budget is not a cap breach (resolveCaps, src/parallel/caps.ts,
#       which the artifact check re-runs on the recorded caps).
#   a6: K above the pool's desktop cap is not a cap breach.
#   a7: a wrong gate verdict or blocking disqualifier is accepted.
#   a8: a contaminated trial is accepted.
#   a11: the recomputation ignores the first level's rate (speedups not recomputed).
#   a12: a malformed level makes the check throw instead of returning SCHEMA.
#   a13: the MOCK/SIMULATED notice is not required.
#   a15: the recorded caps are not re-resolved (hard ceiling, host memory, CPU budget unchecked).
#   a16: an artifact with no recorded host is not a cap breach.
#   a17: a null raw row makes the check throw instead of refusing it.
# Shared summary (src/parallel/throughput.ts):
#   a10: `shared-host-dirs` counts as a blocking disqualifier (linux-plain rows all "wrong").
# CLI (src/parallel/cli.ts):
#   a9: --artifact overwrites an existing file.
#   a14: --check-artifact exits 0 on a refused artifact.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PATHS=(src/parallel)
if ! git diff --quiet -- "${PATHS[@]}"; then
  echo "fleet-artifact-mutation-proof: ${PATHS[*]} have uncommitted changes; commit or discard them first" >&2
  exit 3
fi
restore() { git checkout -- "${PATHS[@]}"; }
trap restore EXIT

A=src/parallel/throughput-artifact.ts
T=src/parallel/throughput.ts
C=src/parallel/cli.ts
K=src/parallel/caps.ts
TESTS=(test/parallel/throughput-artifact.test.ts test/parallel/throughput.test.ts)

# sed patterns below use `#` as the delimiter; anchors avoid regex metacharacters except `.`
# (which also matches itself) and an escaped `*`. In basic regex `|`, `(`, `?` are literal.
mutate() {
  case "$1" in
    a1) sed -i.bak 's#JSON.stringify(recomputed) !== JSON.stringify(a.points)#false#' "$A" ;;
    a2) sed -i.bak 's#a.evidence !== false ||##' "$A" ;;
    a3) sed -i.bak 's#JSON.stringify(levels.map((l) => l.n)) !== JSON.stringify(expectedKs) ||#false ||#' "$A" ;;
    a4) sed -i.bak 's#l.peakConcurrent > l.n,#false,#' "$A" ;;
    a5) sed -i.bak 's#if (maxConcurrent \* memoryMbPerTrial > memoryBudgetMb)#if (false)#' "$K" ;;
    a6) sed -i.bak 's#l.n > l.caps.maxConcurrent ||##' "$A" ;;
    a7) sed -i.bak 's#recomputed.some((p) => p.mismatches.length > 0)#false#' "$A" ;;
    a8) sed -i.bak 's#r.disqualifiers.includes("contaminated")#false#' "$A" ;;
    a9) sed -i.bak 's#if (args.artifact !== undefined && existsSync(args.artifact)) {#if (false) {#' "$C" ;;
    a10) sed -i.bak 's#const blocking = t.disqualifiers.filter((d) => d !== "shared-host-dirs");#const blocking = t.disqualifiers;#' "$T" ;;
    a11) sed -i.bak 's#l.peakConcurrent, first));#l.peakConcurrent, null));#' "$A" ;;
    a12) sed -i.bak 's#a.levels.some((l) => l === null || typeof l !== "object" || !Array.isArray(l.rows))#false#' "$A" ;;
    a13) sed -i.bak 's#a.notice !== ARTIFACT_NOTICE#false#' "$A" ;;
    a14) sed -i.bak 's#return problems.length === 0 ? 0 : 1;#return 0;#' "$C" ;;
    a15) sed -i.bak 's#!capsHold(l.caps, host) ||##' "$A" ;;
    a16) sed -i.bak 's#host === null ||##; s#!capsHold(l.caps, host) ||#(host !== null \&\& !capsHold(l.caps, host)) ||#' "$A" ;;
    a17) sed -i.bak 's#        r === null ||##; s#        typeof r !== "object" ||##' "$A" ;;
  esac
  rm -f "$A.bak" "$T.bak" "$C.bak" "$K.bak"
}

MUTANTS=(a1 a2 a3 a4 a5 a6 a7 a8 a9 a10 a11 a12 a13 a14 a15 a16 a17)
failed=0
for m in "${MUTANTS[@]}"; do
  mutate "$m"
  if git diff --quiet -- "${PATHS[@]}"; then
    echo "$m: ANCHOR NOT FOUND (mutant not applied)"
    failed=1
    continue
  fi
  start=$(date +%s)
  if timeout 300 pnpm -s exec vitest run "${TESTS[@]}" >/dev/null 2>&1; then
    echo "$m: SURVIVED"
    failed=1
  else
    code=$?
    if [ "$code" -eq 124 ]; then
      echo "$m: TIMED OUT (a hang is not a kill)"
      failed=1
    else
      echo "$m: killed in $(($(date +%s) - start)) s"
    fi
  fi
  restore
done

if timeout 300 pnpm -s exec vitest run "${TESTS[@]}" >/dev/null 2>&1; then
  echo "restored tree: tests pass"
else
  echo "restored tree: TESTS FAIL"
  failed=1
fi
exit "$failed"
