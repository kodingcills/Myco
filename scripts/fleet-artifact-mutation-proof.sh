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
#   Round 2 (#952 verdict B2, B3, B4, N1 to N5):
#   b1: a peak that is missing or not a positive integer is not a cap breach (B2).
#   b2: the row's own `expected` field is not compared with the derivation (B3).
#   b3: the `caps === null` guard is removed (the check throws; B4 v2).
#   b4: the recorded caps need not equal the resolved caps (N1 v1).
#   b5: the recorded host accepts any number (N1 v3).
#   b6: `points` need not be an array (N1 v15).
#   b7: trialsPerN need not be a positive integer (N2).
#   b8: a peak below K is accepted (N3).
#   b9: a row counted as verified with a disqualifier is accepted (N4).
#   b10: duplicate run ids are accepted (N5).
# Shared summary (src/parallel/throughput.ts):
#   a10: `shared-host-dirs` counts as a blocking disqualifier (linux-plain rows all "wrong").
#   b11: the expected verdict is read from the row, not derived from the behaviour (B3).
#   b12: an unknown behaviour's expected verdict is read from the row (B3).
#   b13: `contaminated` in pointFromRows is fixed at 0 (N1 v19).
# CLI (src/parallel/cli.ts):
#   a9: --artifact overwrites an existing file.
#   a14: --check-artifact exits 0 on a refused artifact.
#   b14: --artifact writes without checking the artifact first (B4 v4).
#   b15: --artifact writes with flag "w", overwriting a file that appeared mid-run (B4 v5).
# Round 3 (#952 round-2 verdict B1, N1, N2):
#   c1: pointFromRows compares the gate with a placeholder string for an unknown behaviour
#       (the round-2 sentinel), so a gate equal to it counts as correct (B1).
#   c2: a row's behaviour need not be the one scripted for its trial index (N1).
#   c3: c1, and the behaviour binding skips unknown behaviours: the round-2 fail-open, which
#       the check itself must refuse (B1, the verifier's repro).
#   c4: a linux-plain row may be counted or lack shared-host-dirs (N2).
#   c5: a linux-plain row may lack shared-host-dirs if it is not counted (N2).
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
    b1) sed -i.bak 's#        !positiveInt(l.peakConcurrent) ||##; s#l.peakConcurrent !== l.n#l.peakConcurrent < l.n#' "$A" ;;
    b2) sed -i.bak 's# || r.expected !== expectedFor(r)##' "$A" ;;
    b3) sed -i.bak 's#        l.caps === null ||##' "$A" ;;
    b4) sed -i.bak 's#Object.keys(caps).length === keys.length \&\& keys.every((k) => resolved.caps\[k\] === caps\[k\])#true#' "$A" ;;
    b5) sed -i.bak 's#return positiveInt(memoryMb) \&\& positiveInt(cpus)#return typeof memoryMb === "number" \&\& typeof cpus === "number"#' "$A" ;;
    b6) sed -i.bak 's#    !Array.isArray(a.points) ||##' "$A" ;;
    b7) sed -i.bak 's#    !positiveInt(a.trialsPerN) ||##' "$A" ;;
    b8) sed -i.bak 's# || l.peakConcurrent !== l.n)#)#' "$A" ;;
    b9) sed -i.bak 's# || r.disqualifiers.length > 0))#))#' "$A" ;;
    b10) sed -i.bak 's#    new Set(runIds).size !== runIds.length#    false#' "$A" ;;
    b11) sed -i.bak 's#const expected = expectedFor(t);#const expected = t.expected;#' "$T" ;;
    b12) sed -i.bak 's#const expected = expectedFor(t);#const expected = expectedFor(t) ?? t.expected;#' "$T" ;;
    b13) sed -i.bak 's#contaminated: rows.filter((t) => t.disqualifiers.includes("contaminated")).length,#contaminated: 0,#' "$T" ;;
    b14) sed -i.bak 's#const problems = checkThroughputArtifact(artifact, args.ns);#const problems: string[] = [];#' "$C" ;;
    b15) sed -i.bak 's#{ flag: "wx" }#{ flag: "w" }#' "$C" ;;
    c1) sed -i.bak 's#if (expected !== null \&\& got === expected \&\&#if (got === (expected ?? "unknown behaviour") \&\&#' "$T" ;;
    c2) sed -i.bak 's#r.behaviour !== behaviourFor(i)#false#' "$A" ;;
    c3)
      sed -i.bak 's#if (expected !== null \&\& got === expected \&\&#if (got === (expected ?? "unknown behaviour") \&\&#' "$T"
      sed -i.bak 's#r.behaviour !== behaviourFor(i)#(expectedFor(r) !== null \&\& r.behaviour !== behaviourFor(i))#' "$A"
      ;;
    c4) sed -i.bak 's#(a.backend === "linux-plain" \&\&#(false \&\&#' "$A" ;;
    c5) sed -i.bak 's#!r.disqualifiers.includes("shared-host-dirs")))#false))#' "$A" ;;
  esac
  rm -f "$A.bak" "$T.bak" "$C.bak" "$K.bak"
}

MUTANTS=(a1 a2 a3 a4 a5 a6 a7 a8 a9 a10 a11 a12 a13 a14 a15 a16 a17
  b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15
  c1 c2 c3 c4 c5)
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
