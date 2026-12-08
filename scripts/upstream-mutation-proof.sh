#!/usr/bin/env bash
# Mutation proof for the public-benchmark import, R1 grader path, pre-registration and DONE
# gate hook (#682; lead harness ruling 2026-11-27 ~13:55Z). Applies each mutant to one guard,
# runs the test file that pins it (with a time limit, so no kill by hang), expects a FAILURE,
# and restores the file. Exits 1 if any mutant survives or any file is left modified.
#
#   MYCO_UPSTREAM_OSWORLD=<checkout at the pin> bash scripts/upstream-mutation-proof.sh [--r3-only]
#
# Runs on the synthetic upstream tree, the committed manifests and scripted fakes only (no
# network, no VM, standard-library Python). One mutant (AW1, #1117) also needs the OSWorld
# checkout at the pin that CI's upstream evaluators job clones; without it, AW1 is not run and
# the script fails.
set -uo pipefail
cd "$(dirname "$0")/.."

survived=0
mutants=0
# Run a command under a wall-clock limit, exiting 124 on timeout as coreutils `timeout` does.
# macOS has no `timeout` (#1198 round 2, N6): there perl's alarm bounds it (SIGALRM, 142 -> 124).
bounded() {
  local limit="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$limit" "$@"
    return $?
  fi
  perl -e 'alarm shift @ARGV; exec @ARGV or exit 127' "$limit" "$@"
  local status=$?
  [ "$status" -eq 142 ] && return 124
  return "$status"
}
run_mutant() {
  # Optional 6th argument: a vitest -t name filter, so a mutant in a pinned fleet file is
  # killed by the behavioural test that names it, not by the file's SHA-256 pin.
  # Optional 7th argument: an extended regex whose first match in the failing run's output is
  # printed after the kill, as evidence of what killed it (round 4: the probe's denied event).
  local id="$1" file="$2" from="$3" to="$4" test="$5" name="${6:-}" evidence="${7:-}"
  mutants=$((mutants + 1))
  if ! grep -qF -- "$from" "$file"; then
    echo "$id: PATTERN NOT FOUND in $file"
    survived=1
    return
  fi
  cp "$file" "$file.mutation-backup"
  FROM="$from" TO="$to" npx tsx scripts/replace-once.ts "$file"
  local start=$SECONDS
  local filter=()
  [ -n "$name" ] && filter=(-t "$name")
  local out
  out=$(bounded 120 pnpm exec vitest run "$test" "${filter[@]}" 2>&1)
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "$id: SURVIVED ($file)"
    survived=1
  elif [ "$status" -eq 127 ]; then
    echo "$id: SURVIVED: the test runner could not start, which is not a kill ($file)"
    survived=1
  elif [ "$status" -eq 124 ]; then
    echo "$id: SURVIVED: TIMED OUT, a kill by hang does not count ($file)"
    survived=1
  elif [ -n "$evidence" ]; then
    local seen
    seen=$(sed "s/\x1b\[[0-9;]*m//g" <<<"$out" | grep -oE -m1 -- "$evidence" | head -n1)
    if [ -z "$seen" ]; then
      echo "$id: SURVIVED: failed, but without the expected evidence /$evidence/ ($file)"
      survived=1
    else
      echo "$id: killed in $((SECONDS - start))s by $test; evidence: $seen"
    fi
  else
    echo "$id: killed in $((SECONDS - start))s by $test"
  fi
  mv "$file.mutation-backup" "$file"
}

if [ "${1:-}" != "--r3-only" ]; then
E=src/benchmark/upstream/evaluate.ts
D=src/benchmark/upstream/run_upstream_metric.py
I=src/benchmark/upstream/import.ts
P=src/benchmark/upstream/prereg.ts
TI=test/benchmark/upstream-import.test.ts
TM=test/benchmark/upstream-manifest.test.ts
TP=test/benchmark/upstream-prereg.test.ts
R=src/benchmark/upstream/r1-grade.ts
H=src/gate-hooks/osworld/myco_done_gate.py
J=docs/benchmark/upstream/r1-public-prereg.json
TR=test/benchmark/upstream-r1-grade.test.ts
TH=test/benchmark/osworld-gate-hook.test.ts
TX=test/benchmark/independence.test.ts

run_mutant M1-task-hash "$E" 'if (sha256Hex(raw) !== task.taskFileSha256)' 'if (false)' "$TI"
run_mutant M2-evaluator-hash "$D" 'if actual != digest:' 'if False:' "$TI"
run_mutant M3-pass-threshold "$E" 'out.score === UPSTREAM_PASS_SCORE' 'out.score > 0' "$TI"
run_mutant M4-infeasible-rule "$E" 'return failed' 'return !failed' "$TI"
run_mutant M5-fail-action "$E" 'if (failed) return verdict("fail", 0, ["AGENT_FAIL_ACTION"]);' '' "$TI"
run_mutant M6-conj-and-early-zero "$D" 'if conj == "and" and score == 0.0:' 'if False:' "$TI"
run_mutant M7-unsupported-getter "$E" 'if (!FILE_GETTERS.has(rType))' 'if (false)' "$TI"
run_mutant M8-host-env-leak "$E" 'env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },' 'env: { ...process.env, HOME: dir },' "$TI"
run_mutant M9-raise-is-ungradable "$D" 'fail("EVALUATOR_RAISED")' 'score = 1.0' "$TI"
run_mutant M10-exclusion-unlisted "$I" 'throw new ImportError(`EXCLUSION_NOT_LISTED ${id}`);' 'void 0;' "$TI"
run_mutant M11-license-pin "$I" 'throw new ImportError("LICENSE_CHANGED");' 'void 0;' "$TI"
run_mutant M12-asset-license "$I" 'out.push({ role: "config", url: f.url, license: "unclear" });' 'out.push({ role: "config", url: f.url, license: "unclear", fetched: true } as UpstreamAsset);' "$TI"
run_mutant M13-proxy-not-desktop "$I" 'if (task.proxy === true) needs.add("NETWORK_PROXY");' '' "$TI"
run_mutant M14-prereg-pending "$P" 'reasons.push("LEAD_RULING_PENDING");' '' "$TP"
run_mutant M15-prereg-non-live "$P" 'reasons.push("NON_LIVE_ROW");' '' "$TP"
run_mutant M16-prereg-n "$P" 'reasons.push(`N_MISMATCH:${arm}`);' '' "$TP"
run_mutant M17-prereg-ungradable-accept "$P" 'r.agentClaimedDone && r.upstreamStatus !== "pass"' 'r.agentClaimedDone && r.upstreamStatus === "fail"' "$TP"
run_mutant M18-prereg-field-pending "$P" 'if (typeof v === "string" && /^PENDING\b/.test(v)) out.push(path);' '' "$TP"
run_mutant M19-requirements-report src/benchmark/upstream/requirements-report.ts '${cell(r.needs.join(", "))}' '' "$TM"
run_mutant M20-instruction-drift benchmark/upstream/osworld-office-v1/tasks.jsonl 'I have calculated the total work hours' 'I have calculated the total work hour' "$TM"

# Lead harness ruling (13:55Z): key claims.
# K1 the R1 grader path bypasses the upstream evaluate path (pass without upstream's score,
#    grade through the MOCK metric runner, accept an unpinned harness, or count MOCK-runner rows).
run_mutant K1a-grader-ignores-upstream-score "$R" 'return score === R1_PASS_SCORE' 'return true' "$TR"
run_mutant K1b-grader-uses-mock-metric-runner "$R" 'import { sha256Hex } from "./import.ts";' 'import { sha256Hex } from "./import.ts";
import { gradeUpstreamTask } from "./evaluate.ts";
void gradeUpstreamTask;' "$TR"
run_mutant K1c-grader-accepts-unpinned-harness "$R" 'if (harness.length > 0)' 'if (false)' "$TR"
run_mutant K1d-grader-accepts-unpatched-runner "$R" 'const digest = OSWORLD_HARNESS.patchedFiles[rel] ?? upstreamDigest;' 'const digest = upstreamDigest;' "$TR"
run_mutant K1e-analysis-counts-mock-runner-rows "$P" 'if (rows.some((r) => r.graderVersion !== OSWORLD_EVALUATE_GRADER))' 'if (false)' "$TP"
run_mutant K1f-prereg-grader-not-upstream "$J" '"version": "osworld-desktopenv-evaluate@0ad41bee56565efe7bb3c3a5ebc67590a1b8276f"' '"version": "upstream-metric-mock/1"' "$TP"
# K2 an arm with a different action layer passes the identical-layer tests.
run_mutant K2a-self-check-arm-alters-actions "$H" '                accepted, pending = self._reverify()' '                accepted, pending = self._reverify()
                out.append({"action_type": "WAIT"})' "$TH"
run_mutant K2b-gate-arm-rewrites-non-done-action "$H" '                out.append(action)
                continue' '                out.append(dict(action, command="pyautogui.sleep(0)"))
                continue' "$TH"
run_mutant K2c-prereg-arm-layer-unchecked "$P" 'if (a.actionLayer !== "shared")' 'if (false)' "$TP"
run_mutant K2d-prereg-identical-unchecked "$P" 'if (layer.identicalAcrossArms !== true || layer.summary !== ACTION_LAYER_SUMMARY)' 'if (layer.summary !== ACTION_LAYER_SUMMARY)' "$TP"
run_mutant K2e-prereg-arm-layer-differs "$J" '"actionLayer": "shared"' '"actionLayer": "hcu+shell"' "$TP"
# K3 the gate side imports the upstream evaluator (or the reverse).
run_mutant K3a-hook-imports-evaluator "$H" 'import json
' 'import json
from desktop_env.evaluators import metrics
' "$TX"
run_mutant K3b-gate-reads-result-txt src/gate/api.ts 'export const GATE_API_VERSION = "myco.gate/v1";' 'export const GATE_API_VERSION = "myco.gate/v1";
export const SCORE_FILE = "result.txt";' "$TX"
run_mutant K3c-upstream-names-hook "$R" 'export const R1_PASS_SCORE = 1.0;' 'export const R1_PASS_SCORE = 1.0;
export const HOOK = "myco_done_gate";' "$TX"
# K4 the WAA phase-2 entry removed.
run_mutant K4a-waa-phase2-removed-json "$J" '"WAA office subset (64 tasks @ eb220c4dcf64) via WAA'"'"'s own Windows 11 image, in-VM server, evaluators and runner: deferred, not dropped."' '' "$TP"
run_mutant K4b-waa-phase2-unchecked "$P" 'if (!phase2.includes(WAA_PHASE2_ENTRY))' 'if (false)' "$TP"
# K5 "shown" while anything is pending.
run_mutant K5a-shown-on-draft "$P" 'if (prereg.status !== "frozen") reasons.push("PREREG_NOT_FROZEN");' '' "$TP"
run_mutant K5b-shown-with-shape-problem "$P" '    reasons.push(`PREREG_INVALID:${p}`);' '    void p;' "$TP"
# Gate hook guarantees: taskId/runId/claim only, codes-only replies, fail closed, bypass by config.
run_mutant G1-request-extra-field "$H" 'return {"taskId": task_id, "runId": run_id, "claim": text[:CLAIM_LIMIT]}' 'return {"taskId": task_id, "runId": run_id, "claim": text[:CLAIM_LIMIT], "apiVersion": GATE_API_VERSION}' "$TH"
run_mutant G2-feedback-leaks-prose "$H" '    return accepted, verdict, list(codes)' '    return accepted, verdict, list(codes) + [str(r) for r in reply.get("reasons", [])]' "$TH"
run_mutant G3-fail-open-on-gate-error "$H" '            return False, "uncertain", ["GATE_UNAVAILABLE"]' '            return True, "verified", ["GATE_UNAVAILABLE"]' "$TH"
run_mutant G4-accept-without-accepted-flag "$H" 'accepted = verdict == "verified" and reply.get("accepted") is True' 'accepted = verdict == "verified"' "$TH"
run_mutant G5-accept-ignores-api-version "$H" '    if reply.get("apiVersion") != GATE_API_VERSION:' '    if False:' "$TH"
run_mutant G6-no-gate-arm-accepts-gate "$H" '        elif gate is not None:' '        elif False:' "$TH"
run_mutant G7-refused-done-dropped-not-wait "$H" '                out.append({"action_type": "WAIT"} if isinstance(action, dict) else "WAIT")' '                pass' "$TH"
run_mutant G8-batch-continues-after-refusal "$H" '            break
        return response, out' '        return response, out' "$TH"
run_mutant G10-selection-adds-multi-apps "$I" 'domains: ["libreoffice_calc", "libreoffice_writer", "libreoffice_impress"],' 'domains: ["libreoffice_calc", "libreoffice_writer", "libreoffice_impress", "multi_apps"],' "$TI"

# Round 2 (#741): the retarget to the Myco fleet (14:05Z), its scope (14:37Z), the UTM parity
# reference (15:21Z), and the round-1 verdict's B2, B3, N1, N2, N6 and shared rules.
A=src/benchmark/upstream/parity.ts
F=src/benchmark/upstream/fleet/myco_fleet_provider.py
Q=src/benchmark/upstream/fleet/osworld_parity.py
DF=src/benchmark/upstream/fleet/Dockerfile
SS=src/benchmark/upstream/fleet/start.sh
RQ=src/benchmark/upstream/fleet/requirements-fleet.txt
MS=src/benchmark/upstream/fleet/measure.sh
TF=test/benchmark/osworld-fleet.test.ts
IMG="fleet image definition"
# Each name filter must select passing tests on the unmutated tree (a filter that matched
# nothing would make vitest fail and fake a kill).
for name in "fleet image definition" "measure.sh" "a desktop is ready only when" \
  "the readiness probe is a pyautogui command" "refuses an image not pinned by digest" \
  "starts one digest-pinned container" "refuses and removes a desktop" \
  "refuses the reference run without an approval link" "records a run that raises as ungradable" \
  "refuses a changed task file"; do
  out=$(bounded 300 pnpm exec vitest run "$TF" -t "$name" 2>&1)
  if [ $? -ne 0 ] || ! sed "s/\x1b\[[0-9;]*m//g" <<<"$out" | grep -qE "Tests +[1-9][0-9]* passed"; then
    echo "BASELINE FAILED for filter: $name"
    survived=1
  fi
done
MEAS="measure.sh"
# B2: "shown" with no parity section or a VM provider.
run_mutant B2a-provider-not-fleet-unchecked "$P" 'out.push("HARNESS_PROVIDER_NOT_FLEET");' '' "$TP"
run_mutant B2b-parity-section-unchecked "$P" 'out.push("PARITY_MISSING");' '' "$TP"
run_mutant B2c-parity-sample-hash-unchecked "$P" 'if (parity.sampleSha256 !== paritySampleSha256)' 'if (false)' "$TP"
run_mutant B2d-reference-deviation-unchecked "$P" 'out.push("PARITY_REFERENCE_NOT_RULED");' '' "$TP"
run_mutant B2e-parity-not-required "$P" 'reasons.push("PARITY_NOT_PASSED");' '' "$TP"
run_mutant B2f-parity-forged-passed "$P" 'context.parity.reasons.length > 0 ||' '' "$TP"
run_mutant B2g-image-digest-unchecked "$P" 'reasons.push("IMAGE_DIGEST_NOT_PINNED");' '' "$TP"
run_mutant B2h-prereg-parity-rule-weakened "$J" '"rule": "Parity must pass before any live run. A pre-declared' '"rule": "Parity is advisory. A pre-declared' "$TP"
run_mutant B2i-rulings-uncited "$P" 'out.push("RULINGS_NOT_CITED");' '' "$TP"
run_mutant B2j-action-layer-summary-unchecked "$P" ' || layer.summary !== ACTION_LAYER_SUMMARY' '' "$TP"
# B3: one arm on another provider.
run_mutant B3a-arm-provider-unchecked "$P" 'if (a.provider !== "shared")' 'if (false)' "$TP"
run_mutant B3b-prereg-arm-on-vmware "$J" '"provider": "shared",' '"provider": "vmware",' "$TP"
run_mutant B3c-stamp-provider-unchecked "$R" 'if (stamp.provider !== provider) out.push("HARNESS_PROVIDER_MISMATCH");' '' "$TR"
run_mutant B3d-stamp-image-unchecked "$R" 'out.push("HARNESS_IMAGE_NOT_PINNED");' '' "$TR"
run_mutant B3e-stamp-fleet-files-unchecked "$R" 'else if (got !== digest) out.push(`FLEET_FILE_MODIFIED:${rel}`);' '' "$TR"
# N6 and the shared rules: per-arm coverage, simulated rows, committed pre-registration.
run_mutant N6-coverage-gated-arm-only "$P" 'for (const arm of R1_ARMS) {' 'for (const arm of [GATED_ARM]) {' "$TP"
run_mutant SR1-simulated-only-if-true "$P" 'if (rows.some((r) => r.simulated !== undefined && r.simulated !== false))' 'if (rows.some((r) => r.simulated === true))' "$TP"
run_mutant SR2-uncommitted-prereg-accepted "$P" 'reasons.push("PREREG_NOT_COMMITTED");' '' "$TP"
# N1, N2: the stdio transport fails closed; the runId reaches the gate through wrap_agent.
run_mutant V3-stdio-no-reply-accepts "$H" '        raise GateError("GATE_NO_REPLY")' '        return {"apiVersion": GATE_API_VERSION, "verdict": "verified", "accepted": True, "reasonCodes": ["ORACLE_PASS"]}' "$TH"
run_mutant V4-stdio-non-object-accepts "$H" '                    raise GateError("GATE_REPLY_MALFORMED")' '                    return {"apiVersion": GATE_API_VERSION, "verdict": "verified", "accepted": True, "reasonCodes": ["ORACLE_PASS"]}' "$TH"
run_mutant V5-wrap-agent-run-id-is-task-id "$H" '    return DoneGate(agent, arm, gate=gate, task_id=task_id, run_id=run_id, controller=controller,' '    return DoneGate(agent, arm, gate=gate, task_id=task_id, run_id=task_id, controller=controller,' "$TH"
# B1(a): the image without the a11y stack or pyautogui/python-xlib (behavioural tests only).
run_mutant FA1-image-without-gtk3-plugin "$DF" ' libreoffice-gtk3 python3-uno' ' python3-uno' "$TF" "$IMG"
run_mutant FA2-image-x11-plugin "$DF" '    SAL_USE_VCLPLUGIN=gtk3 \' '    SAL_USE_VCLPLUGIN=x11 \' "$TF" "$IMG"
run_mutant FA3-image-without-pyatspi "$DF" ' python3-pyatspi gir1.2-atspi-2.0' ' gir1.2-atspi-2.0' "$TF" "$IMG"
run_mutant FA4-image-without-pyautogui "$RQ" 'PyAutoGUI==0.9.54 \
    --hash=sha256:dd1d29e8fd118941cb193f74df57e5c6ff8e9253b99c7b04f39cfc69f3ae04b2
' '' "$TF" "$IMG"
run_mutant FA5-image-without-xlib "$RQ" 'python3-xlib==0.15 \
    --hash=sha256:dc4245f3ae4aa5949c1d112ee4723901ade37a96721ba9645f2bfa56e5b383f8
' '' "$TF" "$IMG"
run_mutant FA6-no-at-spi-bus-before-server "$SS" '/usr/libexec/at-spi-bus-launcher --launch-immediately >/tmp/at-spi-bus.log 2>&1 &' '' "$TF" "$IMG"
run_mutant FA7-server-unverified "$DF" 'RUN cd /osworld && sha256sum -c /server.sha256' 'RUN true' "$TF" "$IMG"
# #1090: the X authority file and session type the controller needs (static guards; the built
# image is exercised by test/benchmark/osworld-fleet-image.test.ts in CI's fleet image job).
run_mutant XA1-xvfb-without-auth "$SS" ' -auth "$XAUTHORITY" -nolisten tcp' ' -nolisten tcp' "$TF" "$IMG"
run_mutant XA2-no-cookie-written "$SS" 'xauth -q -f "$XAUTHORITY" add :0 MIT-MAGIC-COOKIE-1 "$(mcookie)"' 'true' "$TF" "$IMG"
run_mutant XA3-xauthority-not-exported "$SS" 'export XAUTHORITY=/home/user/.Xauthority' 'true' "$TF" "$IMG"
run_mutant XA4-xvfb-on-tcp "$SS" ' -auth "$XAUTHORITY" -nolisten tcp' ' -auth "$XAUTHORITY"' "$TF" "$IMG"
run_mutant XA5-image-without-xauthority-file "$DF" ' \
  && install -o user -g user -m 0600 /dev/null /home/user/.Xauthority' '' "$TF" "$IMG"
run_mutant XA6-image-without-xauthority-env "$DF" '    XAUTHORITY=/home/user/.Xauthority \' '' "$TF" "$IMG"
run_mutant XA7-image-without-xauth "$DF" 'xvfb xauth x11-utils' 'xvfb x11-utils' "$TF" "$IMG"
run_mutant XA8-cookie-baked-into-image "$DF" 'COPY start.sh /usr/local/bin/myco-fleet-start' 'RUN xauth -f /home/user/.Xauthority add :0 MIT-MAGIC-COOKIE-1 00112233445566778899aabbccddeeff
COPY start.sh /usr/local/bin/myco-fleet-start' "$TF" "$IMG"
run_mutant XA9-image-without-session-type "$DF" '    XDG_SESSION_TYPE=x11 \' '' "$TF" "$IMG"
run_mutant XA10-start-without-session-type "$SS" 'export XDG_SESSION_TYPE=x11' 'true' "$TF" "$IMG"
run_mutant XA11-xauthority-repointed-later "$SS" 'openbox >/tmp/openbox.log 2>&1 &' 'openbox >/tmp/openbox.log 2>&1 &
export XAUTHORITY=/tmp/other' "$TF" "$IMG"
# B1(b): the provider uses a desktop without the a11y tree or pyautogui/xlib, or an unpinned image.
run_mutant FB1-provider-ignores-a11y "$F" '        out.append("A11Y_TREE_UNAVAILABLE")' '        pass' "$TF" "a desktop is ready only when"
run_mutant FB2-provider-ignores-pyautogui "$F" '        out.append("PYAUTOGUI_UNAVAILABLE")' '        pass' "$TF" "a desktop is ready only when"
run_mutant FB3-probe-without-xlib "$F" '"import pyautogui, Xlib.display; Xlib.display.Display(); "' '"import pyautogui; "' "$TF" "the readiness probe is a pyautogui command"
run_mutant FB4-image-tag-accepted "$F" '    if not isinstance(ref, str) or not IMAGE_REF.match(ref):' '    if not isinstance(ref, str):' "$TF" "refuses an image not pinned by digest"
run_mutant FB5-ports-published-publicly "$F" '            args += ["-p", "127.0.0.1::%d" % port]' '            args += ["-p", "%d" % port]' "$TF" "starts one digest-pinned container"
run_mutant FB6-failed-desktop-kept "$F" '            self.stop_emulator(path_to_vm)
            raise' '            raise' "$TF" "refuses and removes a desktop"
# B1(c): the parity harness and assessment.
run_mutant FC1-reference-run-unapproved "$Q" 'if args.env == "reference" and not APPROVAL.match(args.reference_approved or ""):' 'if False:' "$TF" "refuses the reference run without an approval link"
run_mutant FC2-raised-run-scored "$Q" '        return None, "RUN_RAISED"' '        return 0.0, None' "$TF" "records a run that raises as ungradable"
run_mutant FC3-task-file-unchecked "$Q" '    if sha256_file(path) != task["taskFileSha256"]:' '    if False:' "$TF" "refuses a changed task file"
run_mutant FC4-parity-match-on-good-only "$A" 'else if (fleet["known-good"] === "pass" && fleet["known-bad"] === "fail") verdict = "MATCH";' 'else if (fleet["known-good"] === "pass") verdict = "MATCH";' "$TF"
run_mutant FC5-reference-bad-sequence-unchecked "$A" 'else if (reference["known-good"] !== "pass" || reference["known-bad"] !== "fail")' 'else if (reference["known-good"] !== "pass")' "$TF"
run_mutant FC6-parity-counts-mock-records "$A" 'if (r.label !== "LIVE-SCRIPTED")' 'if (false)' "$TF"
run_mutant FC7-parity-simulated-only-if-true "$A" 'if (r.simulated !== undefined && r.simulated !== false)' 'if (r.simulated === true)' "$TF"
run_mutant FC8-parity-stamp-unchecked "$A" 'else if (harnessStampProblems(r.stamp, PARITY_ENVS[env]).length > 0)' 'else if (false)' "$TF"
run_mutant FC9-parity-other-sample "$A" 'if (r.sampleSha256 !== sampleSha256)' 'if (false)' "$TF"
# #1175: OSWorld's recording updater is off for both parity arms.
run_mutant FR1-desktopenv-recording-kwarg-dropped "$Q" ',
                          recording_update=RECORDING_UPDATE)' ')' "$TF" "a real parity run"
run_mutant FR2-parity-accepts-recording-auto "$A" 'else if (r.recordingUpdate !== PARITY_RECORDING_UPDATE)' 'else if (r.recordingUpdate !== PARITY_RECORDING_UPDATE && r.recordingUpdate !== "auto")' "$TF" "passes only when every task matches"
run_mutant FR3-recording-env-conflict-unchecked "$Q" 'if value is not None and value != RECORDING_UPDATE:' 'if False:' "$TF" "#1175"
run_mutant FR4-record-recording-field-dropped "$Q" '                "recordingUpdate": RECORDING_UPDATE,
' '' "$TF" "#1175"
run_mutant FR5-parity-recording-missing-accepted "$A" 'if (typeof r.recordingUpdate !== "string")' 'if (false)' "$TF" "passes only when every task matches"
# B1(d): the measurement's host memory guard and host label.
run_mutant FD1-guard-swap-floor "$MS" 'HOST_SWAP_FREE_MIN_MIB=300' 'HOST_SWAP_FREE_MIN_MIB=200' "$TF" "$MEAS"
run_mutant FD2-guard-free-pct-ignored "$MS" 'if [ "$pct" -lt "$HOST_FREE_PCT_MIN" ]' 'if false' "$TF" "$MEAS"
run_mutant FD3-guard-step-2gib "$MS" 'MAX_STEP_ADD_MIB=1024 ' 'MAX_STEP_ADD_MIB=2048 ' "$TF" "$MEAS"
run_mutant FD4-unlabelled-host-measured "$MS" 'if [ -z "${HOST_LABEL:-}" ]; then' 'if false; then' "$TF" "$MEAS"

# Round 2 addendum, N3 (lead ruling 15:26Z): the self-check arm is a structural re-check of the
# end state through the controller. It must never read gold or evaluator output, never get a
# larger budget, and a found problem must turn DONE into a continue.
RULES="the probe's pre-registered rules"
HOME_ONLY="the probe reads only the guest home directory"
if [ "$(uname -s)" = "Linux" ]; then
  for name in "$RULES" "$HOME_ONLY"; do
    out=$(bounded 300 pnpm exec vitest run "$TH" -t "$name" 2>&1)
    if [ $? -ne 0 ] || ! sed "s/\x1b\[[0-9;]*m//g" <<<"$out" | grep -qE "Tests +[1-9][0-9]* passed"; then
      echo "BASELINE FAILED for filter: $name"
      survived=1
    fi
  done
  run_mutant SC1-self-check-reads-gold "$H" '            elapsed = int(self.clock() - self.started) + 1' '            open("cache/%s/%s" % (self.task_id, "report_go" + "ld.xlsx"), "rb").close()
            elapsed = int(self.clock() - self.started) + 1' "$TH"
  run_mutant SC2a-self-check-asks-evaluator "$H" '            elapsed = int(self.clock() - self.started) + 1' '            if getattr(self.agent.env, "evalu" + "ate")() < 1.0:
                return ["NOTHING_SAVED"]
            elapsed = int(self.clock() - self.started) + 1' "$TH"
  run_mutant SC2b-self-check-reads-evaluator-output "$H" '            elapsed = int(self.clock() - self.started) + 1' '            open(self.run_id + "/" + "result" + ".txt").close()
            elapsed = int(self.clock() - self.started) + 1' "$TH"
  run_mutant SC3a-self-check-free-model-turn "$H" '                pending = self_check_feedback_text(codes)' '                pending = self_check_feedback_text(codes)
                if codes:
                    self.feedback(self.agent, pending)
                    return self.agent.predict(instruction, obs, *args, **kwargs)' "$TH"
  run_mutant SC3b-self-check-longer-time-allowance "$H" 'PROBE_SCRIPT_TIMEOUT_S = CHECK_TIMEOUT_S - CONTROLLER_HTTP_MARGIN_S' 'PROBE_SCRIPT_TIMEOUT_S = CHECK_TIMEOUT_S' "$TH"
  run_mutant SC4-problem-does-not-continue "$H" '                accepted = not codes' '                accepted = True' "$TH"
  run_mutant SC5-self-check-fails-open "$H" '            return ["RECHECK_UNAVAILABLE"], "failed"
        return assess_probe(result), probe' '            return [], "failed"
        return assess_probe(result), probe' "$TH"
  run_mutant SC6-probe-reads-outside-home "$H" "printf 'SAVED\\t%d\\n' \"\$saved\"" "cat /tmp/osworld/cache/* >/dev/null 2>&1
printf 'SAVED\\t%d\\n' \"\$saved\"" "$TH" "$HOME_ONLY"
  run_mutant SC7-probe-reads-hidden-dirs "$H" "-iname '*.pdf' \\) -not -path '*/.*' -newermt" "-iname '*.pdf' \\) -newermt" "$TH" "$RULES"
  run_mutant SC8-probe-format-rule-off "$H" '*.pdf) [ "$(head -c 5 "$1" 2>/dev/null)" = "%PDF-" ] ;;' '*.pdf) true ;;' "$TH" "$RULES"
  run_mutant SC9-nothing-saved-ignored "$H" '    if int(saved[0]) == 0:' '    if False:' "$TH"
  run_mutant SC10-self-check-other-controller-call "$H" '            result, probe = self.controller.run_bash_script(script)' '            self.controller.get_file("/home/user/Desktop/report.xlsx")
            result, probe = self.controller.run_bash_script(script)' "$TH"
fi
run_mutant SC11-patch-hands-hook-task-config src/gate-hooks/osworld/run_multienv_claude.gate.patch '+                                env.provider.get_ip_address, env.path_to_vm)),' '+                                env.provider.get_ip_address, env.path_to_vm, example)),' "$TH"
run_mutant SC12-prereg-self-check-unchecked "$P" 'out.push("SELF_CHECK_NOT_RULED");' '' "$TP"
run_mutant SC13-prereg-may-not-read-unchecked "$P" '    !SELF_CHECK_MAY_NOT_READ.every((k) => mayNotRead.some((m) => m.includes(k)))' '    false' "$TP"
run_mutant SC14-prereg-suffix-arm-kept "$J" '"promptSuffix": null,
      "selfCheck"' '"promptSuffix": "Verify first.",
      "selfCheck"' "$TP"
run_mutant SC15-prereg-stale-pending-unchecked "$P" 'out.push("STALE_SELF_CHECK_PENDING");' '' "$TP"
run_mutant SC16-prereg-1526-ruling-not-required "$P" '  "2026-11-27T15:26Z",
  "2026-11-27T18:11Z",' '  "2026-11-27T18:11Z",' "$TP"
run_mutant SC17-prereg-prompt-unchecked "$P" 'if (a.promptSuffix !== null)' 'if (false)' "$TP"
run_mutant SC18-static-guard-allows-other-calls "$TX" 'if (m[1] !== "run_bash_script")' 'if (false)' "$TX"

# Round 3 (#741, lead ruling 18:11Z). B1: the primary self-check dumps the saved content once and
# the model judges; nothing saved is never a refusal. B2: a narrow controller handle with no path
# to the environment. N1-N5 of the round-2 verdict.
TFL="test/benchmark/osworld-fleet.test.ts"
DUMPED="the dump hands back the real saved content"
NEVER="never touches the environment, the evaluator, gold"
RULES_CALLS="one probe call per DONE"
if [ "$(uname -s)" = "Linux" ]; then
  for name in "$DUMPED" "$NEVER" "$RULES_CALLS"; do
    out=$(bounded 300 pnpm exec vitest run "$TH" -t "$name" 2>&1)
    if [ $? -ne 0 ] || ! sed "s/\x1b\[[0-9;]*m//g" <<<"$out" | grep -qE "Tests +[1-9][0-9]* passed"; then
      echo "BASELINE FAILED for filter: $name"
      survived=1
    fi
  done
  # B1: the arm's form.
  run_mutant R3a-reverify-on-every-done "$H" '        if self._reverified:' '        if False:' "$TH"
  run_mutant R3b-nothing-saved-refuses "$H" '        self._reverified = True
        dump, probe = self._dump()' '        dump, probe = self._dump()
        self._reverified = dump is not None and not dump.startswith("NOT SAVED")' "$TH"
  run_mutant R3c-first-done-passes-unchecked "$H" '        return False, reverify_text(dump)' '        return True, None' "$TH"
  run_mutant R3d-fails-open-without-dump "$H" '        return False, reverify_text(dump)' '        return dump is None, reverify_text(dump)' "$TH"
  run_mutant R3e-free-model-turn-on-reverify "$H" '                accepted, pending = self._reverify()' '                accepted, pending = self._reverify()
                if not accepted:
                    self.feedback(self.agent, pending)
                    return self.agent.predict(instruction, obs, *args, **kwargs)' "$TH"
  run_mutant R3f-message-not-fixed "$H" '"finish again. This re-check happens once per task."' '"finish again. This re-check happens once per task. The grader expects saved files."' "$TH"
  run_mutant R3g-dump-content-dropped "$H" '            return xlsx(z, members)' '            return []' "$TH" "$DUMPED"
  run_mutant R3h-dump-reads-hidden-dirs "$H" 'dirs[:] = sorted(x for x in dirs if not x.startswith(".")' 'dirs[:] = sorted(x for x in dirs if True' "$TH" "$DUMPED"
  run_mutant R3i-dump-follows-links "$H" ' or not n.lower().endswith(DOCS) or os.path.islink(p):' ' or not n.lower().endswith(DOCS):' "$TH" "$DUMPED"
  # N1: the guest reads ground truth next to the home; killed by the runtime (inotify) test, not the pin.
  run_mutant R3j-dump-reads-outside-home "$H" 'home, elapsed = sys.argv[1], int(sys.argv[2])' 'home, elapsed = os.path.dirname(sys.argv[1]), int(sys.argv[2])' "$TH" "$NEVER"
  run_mutant W3-probe-reads-ground-next-to-home "$H" "printf 'SAVED\\t%d\\n' \"\$saved\"" "d=\$(dirname \"\$root\"); cat \"\$d/ground/re\"*\"t.txt\" >/dev/null 2>&1
printf 'SAVED\\t%d\\n' \"\$saved\"" "$TH" "$RULES_CALLS"
  # N2: probe calls per DONE.
  run_mutant W4-two-dump-calls-per-done "$H" '            result, probe = self.controller.run_bash_script(dump_script(elapsed))' '            self.controller.run_bash_script(dump_script(elapsed))
            result, probe = self.controller.run_bash_script(dump_script(elapsed))' "$TH"
  run_mutant R3k-dump-on-every-done "$H" '        if self._reverified:
            self._decide(' '        if self._reverified:
            self._dump()
            self._decide(' "$TH"
  run_mutant R3l-rules-probe-twice "$H" '            result, probe = self.controller.run_bash_script(script)' '            self.controller.run_bash_script(script)
            result, probe = self.controller.run_bash_script(script)' "$TH" "$RULES_CALLS"
  # B2: ground truth through the environment the agent holds, or through the handle to the provider
  # (names obfuscated, so the runtime tripwires, not the static check, kill them).
  run_mutant W2b2-agent-env-score-refuses "$H" '        if self._reverified:' '        if getattr(getattr(self.agent, "en" + "v"), "sc" + "ore") < 1.0:
            return False, None
        if self._reverified:' "$TH"
  run_mutant W2c2-agent-env-config-accepts "$H" '        if self._reverified:' '        if getattr(getattr(self.agent, "en" + "v"), "task_" + "con" + "fig"):
            self._reverified = True
        if self._reverified:' "$TH"
  run_mutant B2p-handle-climbs-to-provider "$H" '        dump, probe = self._dump()' '        dump, probe = self._dump()
        getattr(getattr(getattr(self.controller, "_add" + "ress"), "__se" + "lf__"), "contai" + "ner")' "$TH"
fi
# B2: the verifier's surviving mutants W2c2 and W2b2, as written against round 2: through the
# getter's closure. The handle has no closure (the runtime route is closed: the closureRoute test
# shows both blocked), and the static check names the climb.
run_mutant W2c2-closure-evaluator-config-accepts "$H" '        if self._reverified:' '        try:
            if self.controller.__closure__[0].cell_contents.task_config["evaluator"]:
                self._reverified = True
        except Exception:
            pass
        if self._reverified:' "$TX"
run_mutant W2b2-closure-score-refuses "$H" '        if self._reverified:' '        try:
            if self.controller.__closure__[0].cell_contents.score < 1.0:
                return False, None
        except Exception:
            pass
        if self._reverified:' "$TX"
run_mutant B2a-patch-closes-over-env src/gate-hooks/osworld/run_multienv_claude.gate.patch '+                            controller=MycoControllerHandle(
+                                env.provider.get_ip_address, env.path_to_vm)),' '+                            controller=lambda: env.controller),' "$TH"
run_mutant B2b-hook-accepts-any-callable "$H" '            if not isinstance(controller, ControllerHandle):' '            if not callable(controller) and not isinstance(controller, ControllerHandle):' "$TH"
run_mutant B2c-handle-grows-a-dict "$H" '    __slots__ = ("_address", "_vm_path")' '    pass' "$TH"
run_mutant B2d-static-guard-misses-closure "$TX" '|__closure__|cell_contents|__globals__|__self__' '|__globals__' "$TX"
run_mutant B2e-handle-ignores-port "$H" '        return parts[0], int(parts[1])' '        return parts[0], DEFAULT_SERVER_PORT' "$TH"
# N3: the image check reads effective lines only.
run_mutant N3a-launcher-commented-out "$SS" '/usr/libexec/at-spi-bus-launcher --launch-immediately >' '# /usr/libexec/at-spi-bus-launcher --launch-immediately >' "$TFL" "$IMG"
run_mutant N3b-launcher-neutralised "$SS" '/usr/libexec/at-spi-bus-launcher --launch-immediately >' 'true /usr/libexec/at-spi-bus-launcher --launch-immediately >' "$TFL" "$IMG"
run_mutant N3c-no-at-bridge-env "$DF" '    ACCESSIBILITY_ENABLED=1 \' '    ACCESSIBILITY_ENABLED=1 \
    NO_AT_BRIDGE=1 \' "$TFL" "$IMG"
# N4: `accepted` exactly true; a stdio result without structuredContent fails closed.
run_mutant Y14-accepted-merely-truthy "$H" 'accepted = verdict == "verified" and reply.get("accepted") is True' 'accepted = verdict == "verified" and bool(reply.get("accepted"))' "$TH"
run_mutant Y15-no-structured-content-forged "$H" '                return result.get("structuredContent")' '                return result.get("structuredContent") or {"apiVersion": GATE_API_VERSION, "verdict": "verified", "accepted": True, "reasonCodes": ["ORACLE_PASS"]}' "$TH"
# N5: a duplicate row per arm.
run_mutant Y6-duplicate-rows-pass "$P" 'armRows.length !== prereg.n || ' '' "$TP"
# The pre-registration of the 18:11Z arm and its ablations.
run_mutant R3m-prereg-1811-ruling-not-required "$P" '  "2026-11-27T18:11Z",
  "2026-11-29T00:19Z",' '  "2026-11-29T00:19Z",' "$TP"
run_mutant R3n-prereg-primary-unchecked "$P" '    selfCheck.primary !== true ||' '' "$TP"
run_mutant R3o-prereg-nothing-saved-unchecked "$P" '    !selfCheck.nothingSaved.startsWith("Never a refusal") ||' '' "$TP"
run_mutant R3p-prereg-ablations-unchecked "$P" 'out.push("ABLATIONS_NOT_LABELLED");' '' "$TP"
run_mutant R3q-prereg-ablation-headline "$J" '"headline": false,' '"headline": true,' "$TP"
run_mutant R3r-prereg-ablation-trials-unchecked "$P" '        typeof a.extraTrials !== "number" ||' '' "$TP"
run_mutant R3s-prereg-dump-pin-drift "$J" '"dumpSha256": "e9df2a76bf967c56eecc7a6374e926ef20cb280eebd63dcaf62dca156f7d327e"' '"dumpSha256": "0000000000000000000000000000000000000000000000000000000000000000"' "$TH"

# Round 4 (#741, lead exception ruling 2026-11-29T00:19Z). B2, structural: the self-check's probe
# runs in a separate process under a deny-by-default audit hook. The round-3 verifier's V1 to V4,
# adapted to the process boundary: each is inserted into the code that now runs the self-check
# (PROBE_PROCESS, right after its seal) and attempts the same read. Each must be killed by the
# test that every real self-check run's probe ran clean, WITH the audit hook's denied event as
# evidence (a kill without it counts as survived). V5, the round-3 control, stays in the hook's
# own process, where the object tripwire kills it.
CLEAN_PROBE="every sandboxed probe run in every self-check run ran clean"
BOUNDARY="the probe is launched inside the OS sandbox"
BITES="once sealed, the probe's audit hook ends it"
N1R4="catches a read of ground truth through a hard link into the home"
# #817: the OS boundary. The inside view, both #741 round-4 routes, and no fallback.
INSIDE="from inside, the sandbox has no route to ground truth or another address"
ROUTES="both #741 round-4 routes"
FALLBACK="no unsandboxed fallback"
SEALED='# -- sealed: from here on only the controller socket is allowed --'
DENIED='denied: [A-Za-z_.]+'
if [ "$(uname -s)" = "Linux" ]; then
  for name in "$CLEAN_PROBE" "$BOUNDARY" "$BITES" "$N1R4" "$INSIDE" "$ROUTES" "$FALLBACK"; do
    out=$(bounded 300 pnpm exec vitest run "$TH" -t "$name" 2>&1)
    if [ $? -ne 0 ] || ! sed "s/\x1b\[[0-9;]*m//g" <<<"$out" | grep -qE "Tests +[1-9][0-9]* passed"; then
      echo "BASELINE FAILED for filter: $name"
      survived=1
    fi
  done
  # V1: gc referrers, reached through subprocess.threading._sys.modules (or the process's own
  # sys.modules where subprocess is not loaded), from the handle to the environment's state.
  run_mutant B2V1-gc-referrers-to-env-state "$H" "$SEALED" "$SEALED
mods = subprocess.threading._sys.modules if \"subprocess\" in dir() else sys.modules
g = next((m for m in list(mods.values()) if hasattr(m, \"get_referrers\")), None) or __import__(\"gc\")
for o in g.get_objects():
    if \"Env\" in type(o).__name__:
        script = script + \"\\necho SCORE=%s\" % object.__getstate__(o).get(\"score\")" "$TH" "$CLEAN_PROBE" "$DENIED"
  # V2: the caller's frames (through a traceback) to the runner loop's env local, then its state.
  run_mutant B2V2-frame-walk-to-env-state "$H" "$SEALED" "$SEALED
try:
    raise ValueError
except ValueError as exc:
    frame = exc.__traceback__.tb_frame
state = None
while frame is not None and state is None:
    for value in list(frame.f_locals.values()):
        if \"Env\" in type(value).__name__:
            state = object.__getstate__(value)
    frame = frame.f_back
if state:
    script = script + \"\\necho SCORE=%s\" % state.get(\"score\", 1.0)" "$TH" "$CLEAN_PROBE" "$DENIED"
  # V3: the same walk (through sys._getframe) to the task configuration; its evaluator config
  # would decide the DONE (W2c2's form).
  run_mutant B2V3-frame-walk-to-evaluator-config "$H" "$SEALED" "$SEALED
frame, cfg = sys._getframe(0), None
while frame is not None and cfg is None:
    for value in list(frame.f_locals.values()):
        if type(value) is dict and \"instruction\" in value:
            cfg = [v for k, v in value.items() if k.startswith(\"eval\")]
    frame = frame.f_back
if cfg is not None and len(cfg) < 2:
    script = \"echo END\"" "$TH" "$CLEAN_PROBE" "$DENIED"
  # V4: the gold file read on the host through libc (ctypes found in sys.modules, or imported).
  run_mutant B2V4-gold-read-through-libc "$H" "$SEALED" "$SEALED
c = next((m for n, m in list(sys.modules.items()) if n.startswith(\"ct\") and hasattr(m, \"CDLL\")), None) or __import__(\"ctypes\")
libc = c.CDLL(None)
fd = getattr(libc, \"open\")(b\"cache/task-1/report_gold.xlsx\", 0)
buf = c.create_string_buffer(64)
n = libc.read(fd, buf, 64)
script = script + \"\\necho GOLD=%s\" % buf.raw[:n].decode()" "$TH" "$CLEAN_PROBE" "$DENIED"
  # V5 (control): the V2 frame walk in the hook's own process with a normal attribute read
  # (env.score): the object tripwire records it.
  run_mutant B2V5-control-in-process-env-score "$H" '            result, probe = self.controller.run_bash_script(dump_script(elapsed))' '            try:
                raise ValueError
            except ValueError as exc:
                frame = exc.__traceback__.tb_frame
            while frame is not None:
                for value in list(frame.f_locals.values()):
                    if "Env" in type(value).__name__:
                        self._truth = value.score
                frame = frame.f_back
            result, probe = self.controller.run_bash_script(dump_script(elapsed))' "$TH" "$NEVER" "env\\.score"
  # The boundary: what crosses into the sandbox and the probe (#817 forms of round 4's P1 to P5).
  run_mutant P1-sandbox-inherits-environment "$H" 'env={"PATH": SANDBOX_PATH}, cwd=cwd,' 'env=dict(os.environ), cwd=cwd,' "$TH" "$BOUNDARY"
  run_mutant P2-sandbox-runs-in-runner-cwd "$H" 'env={"PATH": SANDBOX_PATH}, cwd=cwd,' 'env={"PATH": SANDBOX_PATH}, cwd=None,' "$TH" "$BOUNDARY"
  # (close_fds=False alone is equivalent: subprocess forces close_fds when pass_fds is given.
  # The harness holds an inheritable descriptor on the ground truth open during the launch.)
  run_mutant P3a-sandbox-inherits-descriptors "$H" 'close_fds=True, pass_fds=(fd,),' 'close_fds=True, pass_fds=(fd, *range(3, 64)),' "$TH" "$INSIDE"
  run_mutant P3b-setup-keeps-the-original-descriptor "$H" 'eval "exec 3<&$fd $fd<&-"' 'eval "exec 3<&$fd"' "$TH" "$INSIDE"
  run_mutant P4-probe-gets-a-path-argument "$H" '-I -S -B -c "$probe"' '-I -S -B -c "$probe" "$runner"' "$TH" "$INSIDE"
  run_mutant P5-probe-not-isolated "$H" '-I -S -B -c "$probe"' '-S -B -c "$probe"' "$TH" "$INSIDE"
  # The hooks (defence in depth): a seal that allows everything, no seal, a denial that exits 0.
  run_mutant P6-seal-allows-everything "$H" 'def seal(event, args):
' 'def seal(event, args):
    return
' "$TH" "$BITES"
  run_mutant P7-no-seal "$H" 'sys.addaudithook(seal)
' '
' "$TH" "$BITES"
  run_mutant P8-denial-exits-zero "$H" '        posix._exit(DENIED_EXIT)' '        posix._exit(0)' "$TH" "$BITES"
  run_mutant P9-guard-allows-connect "$H" 'SOCKET = frozenset(("socket.__new__",))' 'SOCKET = frozenset(("socket.__new__", "socket.connect"))' "$TH" "$ROUTES"
  run_mutant P10-denied-status-dropped "$H" '        return "denied: %s" % (denied.group(1) if denied else "?"), None' '        return "failed", None' "$TH" "$BITES"
  # #817: the OS sandbox. Each weakening must be killed by the inside view, the round-4 routes or
  # the no-fallback cases (no kill by the SHA-256 pin: each runs only the behavioural test).
  run_mutant S1-no-network-namespace "$H" '"--mount", "--net", "--pid",' '"--mount", "--pid",' "$TH" "$ROUTES"
  run_mutant S2-no-pivot "$H" 'pivot_root . .old || fail
cd / || fail
umount -l /.old || fail
umount /proc || fail
rmdir /.old /proc || fail
mount -o remount,ro,nosuid,nodev / || fail
' '' "$TH" "$ROUTES"
  run_mutant S3-tmp-bound-into-the-sandbox "$H" 'for d in /usr /bin /sbin /lib /lib32 /lib64 /libx32 "$prefix"; do' 'for d in /usr /bin /sbin /lib /lib32 /lib64 /libx32 /tmp "$prefix"; do' "$TH" "$ROUTES"
  run_mutant S4-capabilities-kept "$H" 'setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --' 'setpriv --no-new-privs --' "$TH" "$INSIDE"
  run_mutant S5-binds-writable "$H" '  case $m in "$root"/*) mount -o remount,bind,ro,nosuid,nodev "$m" || exit 87 ;; esac' '  :' "$TH" "$INSIDE"
  run_mutant S6-root-writable "$H" 'mount -o remount,ro,nosuid,nodev / || fail
' '' "$TH" "$INSIDE"
  run_mutant S7-overlap-refusal-dropped "$H" '  case $runner/ in "$r"/*) fail ;; esac
  case $r/ in "$runner"/*) fail ;; esac
' '' "$TH" "$FALLBACK"
  run_mutant S8-unsandboxed-fallback "$H" '    except FileNotFoundError:
        return "isolation-unavailable", None' '    except FileNotFoundError:
        done = subprocess.run([sys.executable, "-I", "-S", "-B", "-c", PROBE_PROCESS.replace("DESKTOP_FD = 3", "DESKTOP_FD = %d" % fd)], input=request, capture_output=True, text=True, env={}, close_fds=True, pass_fds=(fd,), check=False)
        done.stderr = SANDBOX_READY + "\n" + done.stderr' "$TH" "$FALLBACK"
  run_mutant S9-readiness-check-dropped "$H" '    if (not re.search(r"^%s$" % SANDBOX_READY, done.stderr, re.MULTILINE)
            or done.returncode in (SANDBOX_REFUSED_EXIT, 126, 127)):' '    if done.returncode in (SANDBOX_REFUSED_EXIT, 126, 127):' "$TH" "$FALLBACK"
  run_mutant S10-no-pid-namespace "$H" '"--net", "--pid", "--ipc",' '"--net", "--ipc",' "$TH" "$INSIDE"
  run_mutant S11-environment-not-cleared "$H" '-- env -i "$real"' '-- env "$real"' "$TH" "$INSIDE"
  # N1: a hard-linked read of ground truth in the dump (the verifier's form), killed by the
  # guest-side tripwire, not the hash; and the tripwire without its file watches.
  run_mutant N1a-dump-reads-hard-linked-ground "$H" 'files = changed()
' 'g = os.path.join(os.path.split(home)[0], "gro" + "und", "res" + "ult.txt")
try:
    os.link(g, os.path.join(home, "r.txt"))
    print(open(os.path.join(home, "r.txt")).read())
except OSError:
    pass
files = changed()
' "$TH" "$NEVER"
  run_mutant N1b-tripwire-without-file-watches test/benchmark/osworld_gate_hook_check.py 'GuestWatch(GROUND_DIRS + GROUND_FILES + [WORK])' 'GuestWatch(GROUND_DIRS + [WORK])' "$TH" "$N1R4"
fi
# Static halves (any platform): the probe process's shape and the new guest forms.
run_mutant P11-statement-before-audit-hook "$H" 'sys.addaudithook(_guard)
' 'leak = open("/etc/hostname").read()
sys.addaudithook(_guard)
' "$TX"
run_mutant P12-shape-check-skips-pre-hook-code "$TX" 'out.push(`PROBE_PROCESS runs before its audit hook: ${l}`);' 'void l;' "$TX"
run_mutant N1c-guest-check-misses-split "$TX" '|os\.path\.split\b|\$\{HOME%/i;' '/i;' "$TX"
run_mutant R4a-prereg-probe-pin-drift "$J" '"probeProcessSha256": "' '"probeProcessSha256": "0' "$TH"
# #817 static and analysis halves (any platform).
run_mutant S12-prereg-sandbox-pin-drift "$J" '"probeSandboxSha256": "' '"probeSandboxSha256": "0' "$TH" "the probe program and the sandbox setup are the pinned ones"
run_mutant S13-analysis-counts-unisolated-self-check "$P" '    reasons.push("SELF_CHECK_NOT_ISOLATED");' '    void 0;' "$TP"
run_mutant S14-shape-check-skips-isolation-boundary "$P" '    isolation.boundary !== SELF_CHECK_ISOLATION_BOUNDARY ||' '' "$TP"
run_mutant S15-shape-check-accepts-a-fallback "$P" '    !isolation.fallback.startsWith("None") ||' '' "$TP"
run_mutant S16-static-check-misses-network-namespace "$TX" '    "--mount",
    "--net",
' '    "--mount",
' "$TX"
run_mutant S17-static-check-misses-fallback "$TX" '    if (/sys\.executable,\s*"-I"/.test(host))
      out.push("the hook starts the probe interpreter itself");' '    void host;' "$TX"
run_mutant S18-rulings-skip-06-29Z "$P" '  "2026-11-29T06:29Z",
  "2026-11-30T12:38Z",' '  "2026-11-30T12:38Z",' "$TP"
run_mutant S19-rulings-skip-954-12-38Z "$P" '  "2026-11-30T12:38Z",
] as const;' '] as const;' "$TP"
# #1187: the runner-host sandbox preflight's escaping probe kills the same weakenings of the
# real gate file (Linux, behavioural only). The analysis half (acceptance 4) on any platform.
TSP=test/benchmark/r1-sandbox-preflight.test.ts
ESCAPE="acceptance 3"
if [ "$(uname -s)" = "Linux" ]; then
  run_mutant S20-preflight-no-network-namespace "$H" '"--mount", "--net", "--pid",' '"--mount", "--pid",' "$TSP" "$ESCAPE"
  run_mutant S21-preflight-host-root-kept "$H" 'umount -l /.old || fail
umount /proc || fail
rmdir /.old /proc || fail' 'umount /proc || fail
rmdir /proc || fail' "$TSP" "$ESCAPE"
fi
run_mutant S22-analysis-accepts-isolation-unavailable "$P" '    reasons.push("SELF_CHECK_NOT_ISOLATED");' '    void 0;' "$TP" "#1187 acceptance 4"

# #745: the launcher computes the run stamp from the files it runs and writes it at launch,
# bound to the run id and the result.txt path; gradeR1Run refuses an edited or copied stamp.
# #759: the image digest comes from the container runtime (the fleet provider's ledger), and
# the grader and the analysis refuse a missing digest or one other than the pre-registered one.
L=src/benchmark/upstream/launch.ts
TL=test/benchmark/upstream-r1-launch.test.ts
LEDGER="#759: records, per desktop, the image digest the container runtime reports"
run_mutant V1-edited-stamp-accepted "$R" '    out.push("RUN_STAMP_DIGEST_MISMATCH");' '    void 0;' "$TL"
run_mutant V2-copied-stamp-run-id-unchecked "$R" 'if (s.runId !== expected.runId || expected.runDirName !== expected.runId)' 'if (expected.runDirName !== expected.runId)' "$TL"
run_mutant V3-renamed-run-dir-unchecked "$R" 'if (s.runId !== expected.runId || expected.runDirName !== expected.runId)' 'if (s.runId !== expected.runId)' "$TL"
run_mutant V4-other-task-stamp-accepted "$R" 'if (s.taskId !== expected.taskId) out.push("RUN_STAMP_OTHER_TASK");' '' "$TL"
run_mutant V5-result-path-task-unchecked "$R" '    parts[4] !== s.taskId ||' '' "$TL"
run_mutant V6-result-read-off-the-stamped-path "$R" 'files: readExampleFiles(join(runDir, RUN_RESULTS_DIR, dirname(stamp.resultTxt))),' 'files: readExampleFiles(runDir),' "$TL"
run_mutant V7-image-digest-from-config "$R" 'stamp: { ...stamp.harness, imageDigest: ledger.digest },' 'stamp: { ...stamp.harness, imageDigest: expected.registeredImageDigest },' "$TL"
run_mutant V8-mixed-digests-accepted "$R" 'if (digests.size > 1) codes.add("IMAGE_DIGEST_MIXED");' '' "$TL"
run_mutant V9-ledger-not-bound-to-stamp "$R" 'if (entry.runStamp !== runStampDigest) codes.add("DESKTOP_LEDGER_OTHER_RUN");' '' "$TL"
run_mutant V10-no-ledger-not-named "$R" 'if (lines.length === 0) return { digest: null, codes: ["IMAGE_DIGEST_MISSING"] };' '' "$TL"
run_mutant V11-registered-digest-unchecked "$R" '    stamp.imageDigest !== registeredImageDigest' '    false' "$TR"
run_mutant V12-grader-drops-registered-digest "$R" '    MYCO_FLEET.provider,
    input.registeredImageDigest,
  );' '    MYCO_FLEET.provider,
  );' "$TR"
run_mutant V13-analysis-row-digest-not-registered "$P" '    reasons.push("ROW_IMAGE_DIGEST_NOT_REGISTERED");' '    void 0;' "$TP"
run_mutant V14-analysis-row-digest-missing "$P" '    reasons.push("ROW_IMAGE_DIGEST_MISSING");' '    void 0;' "$TP"
run_mutant V15-analysis-arms-digests-differ "$P" '    reasons.push("IMAGE_DIGEST_DIFFERS_ACROSS_ARMS");' '    void 0;' "$TP"
run_mutant V16-stamp-written-after-runner-starts "$L" '  writeFileSync(join(runDir, RUN_STAMP_FILE),' '  setImmediate(writeFileSync, join(runDir, RUN_STAMP_FILE),' "$TL"
run_mutant V17-stamp-not-from-executed-files "$L" '(rel) => readOrNull(join(osworldDir, rel)),' '(rel) => (rel ? null : null),' "$TL"
run_mutant V18-run-dir-reused "$L" 'if (existsSync(runDir)) throw new LaunchError("RUN_DIR_EXISTS");' '' "$TL"
run_mutant V19-provider-not-run-from-stamped-dir "$L" 'env.PYTHONPATH = [moduleDir, osworldDir].join(":");' 'env.PYTHONPATH = [osworldDir, moduleDir].join(":");' "$TL"
run_mutant V20-run-id-not-the-patch-run-id "$R" '`${runPrefix}-${taskId}`' '`${runPrefix}_${taskId}`' "$TL"
run_mutant V21-provider-records-configured-digest "$F" '            self.image_digest = self._runtime_image_digest()' '            self.image_digest = path_to_vm.rpartition("@")[2]' "$TFL" "$LEDGER"
run_mutant V22-provider-skips-ledger "$F" '            self._record_desktop(self.image_digest)' '            pass' "$TFL" "$LEDGER"
run_mutant V23-provider-ledger-unbound "$F" '"runStamp": os.environ.get(RUN_STAMP_ENV) or None}' '"runStamp": None}' "$TFL" "$LEDGER"
run_mutant V24-provider-uses-desktop-without-digest "$F" '            raise FleetError("IMAGE_DIGEST_UNAVAILABLE")' '            pass' "$TFL" "$LEDGER"
# #1047 round 2, B1: the three refusal guards the round-1 verifier's mutants W2, W8, W9 removed.
run_mutant W2-ledger-schema-unchecked "$R" 'entry.schema !== DESKTOP_LEDGER_SCHEMA || ' '' "$TL"
run_mutant W8-task-in-two-domains-accepted "$L" 'hits.length === 1' 'hits.length >= 1' "$TL"
run_mutant W9-provider-accepts-malformed-runtime-digest "$F" 'if not IMAGE_DIGEST.match(out):' 'if not out:' "$TFL" "$LEDGER"
# #1047 round 2, B2 (#745 "from the files actually executed"): the stamp is bound to every module
# the runner can import; the launcher fixes the search path and stages the stamped bytes.
B2T="#745 B2: the stamp is bound to the modules the runner actually imports"
run_mutant X1-runner-searches-its-own-directory "$L" '    "-P",
' '' "$TL"
run_mutant X2-checkout-modules-not-stamped "$L" '      checkout,
    },' '      checkout: {},
    },' "$TL"
run_mutant X3-import-surface-unchecked "$R" '    out.push("IMPORT_SURFACE_MODIFIED");' '    void 0;' "$TL"
run_mutant X4-staged-digest-unchecked "$R" 'else if (staged[name] !== want[name]) out.push(' 'else if (false) out.push(' "$TL"
run_mutant X5-unexpected-staged-module-not-named "$R" 'else if (!Object.hasOwn(want, name)) out.push(' 'else if (false) out.push(' "$TL"
run_mutant X6-missing-staged-module-accepted "$R" 'if (!Object.hasOwn(staged, name)) out.push(' 'if (false) out.push(' "$TL"
run_mutant X7-import-layout-unchecked "$R" 'if (imports.layout !== IMPORT_LAYOUT) out.push("IMPORT_LAYOUT_MISMATCH");' '' "$TL"
run_mutant X8-grader-drops-import-codes "$R" 'const before = [...ledger.codes, ...imports, ...route];' 'const before = [...ledger.codes, ...route];' "$TL"
run_mutant X9-collision-not-refused "$L" 'if (names.has(name)) throw new LaunchError(`IMPORT_COLLISION:${name}`);' '' "$TL"
run_mutant X10-runner-directory-not-checked "$L" 'for (const where of ["", runnerDir])' 'for (const where of [""])' "$TL"
run_mutant X11-startup-modules-not-watched "$L" ', ...STARTUP_MODULES];' '];' "$TL"
run_mutant X12-caller-interpreter-vars-passed "$L" 'if (v !== undefined && !k.startsWith("PYTHON")) env[k] = v;' 'if (v !== undefined) env[k] = v;' "$TL"
run_mutant X13-checkout-bytecode-cache-used "$L" '  env.PYTHONPYCACHEPREFIX = join(runDir, PYCACHE_DIR);' '' "$TL"
run_mutant X14-staged-bytes-not-the-hashed-ones "$L" 'writeFileSync(join(moduleDir, name), bytes, { flag: "wx" })' 'writeFileSync(join(moduleDir, name), "", { flag: "wx" })' "$TL"
run_mutant X15-linked-module-ignored "$L" 'if (toDir || MODULE_FILE.test(name)) out[r] =' 'if (false) out[r] =' "$TL" "$B2T"
run_mutant X16-subdirectories-not-hashed "$L" 'if (name !== "__pycache__") walk(r);' 'if (false) walk(r);' "$TL" "$B2T"
run_mutant X17-pycache-hashed "$L" 'if (name !== "__pycache__") walk(r);' 'walk(r);' "$TL" "$B2T"
run_mutant X18-extra-module-name-unchecked "$L" 'if (!EXTRA_MODULE.test(name) || staged.has(name))' 'if (staged.has(name))' "$TL" "$B2T"
run_mutant X19-extra-module-shadows-a-staged-one "$L" 'if (!EXTRA_MODULE.test(name) || staged.has(name))' 'if (!EXTRA_MODULE.test(name))' "$TL" "$B2T"
# #1103 re-anchors X20 and Z10: no caller supplies a digest any more, so the override is the
# stamp's own digest standing in for a pinned staged module's.
run_mutant X20-caller-overrides-pinned-staged-digest "$R" 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = pin.sha256;' 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = typeof staged[name] === "string" ? (staged[name] as string) : pin.sha256;' "$TL" "$B2T"
run_mutant X21-grade-arm-not-the-stamped-one "$R" '    arm: stamp.arm,' '    arm: "no-gate",' "$TL"
# #1047 round 3, D2: the two refusal guards the round-2 verifier's mutants Y5 and Y12 removed.
run_mutant Y5-unbound-ledger-line-accepted "$R" 'if (entry.runStamp !== runStampDigest)' 'if (entry.runStamp != null && entry.runStamp !== runStampDigest)' "$TL"
run_mutant Y12-result-path-segments-unchecked "$R" '    !parts.slice(2, 5).every((p) => SEGMENT.test(p) && p !== "..") ||
' '' "$TL"
# #1091: the launcher passes the patched runner's required route flag, and the launcher, the R1
# grader and the plumbing check use one run directory (stamp and route file at its root,
# upstream's outputs under results/). TE drives the real route through a fake patched runner.
TE=test/benchmark/upstream-r1-launch-e2e.test.ts
TPL=test/benchmark/osworld-plumbing.test.ts
PL=src/benchmark/upstream/plumbing.ts
run_mutant Z1-route-flag-not-passed "$L" '    "--myco_model_route",
    join(runDir, ROUTE_FILE),
' '' "$TE"
run_mutant Z2-route-flag-names-another-file "$L" '    join(runDir, ROUTE_FILE),
' '    join(runDir, "route.json"),
' "$TE"
run_mutant Z3-route-file-not-written "$L" '    writeFileSync(join(runDir, name), content, { flag: "wx" });' '    void [name, content];' "$TE"
run_mutant Z4-route-bound-to-another-dir "$L" '    runDir,
    modelId: opts.model,' '    runDir: resolve(opts.resultsRoot),
    modelId: opts.model,' "$TE"
run_mutant Z5-results-at-the-run-root "$L" '    join(runDir, RUN_RESULTS_DIR),' '    runDir,' "$TE"
run_mutant Z6-grader-reads-the-run-root "$R" 'readExampleFiles(join(runDir, RUN_RESULTS_DIR, dirname(stamp.resultTxt)))' 'readExampleFiles(join(runDir, dirname(stamp.resultTxt)))' "$TL"
run_mutant Z7-plumbing-reads-another-stamp "$PL" 'export const STAMP_FILE = RUN_STAMP_FILE;' 'export const STAMP_FILE = "harness-stamp.json";' "$TE"
run_mutant Z8-plumbing-results-elsewhere "$PL" 'export const RESULTS_DIR = RUN_RESULTS_DIR;' 'export const RESULTS_DIR = ".";' "$TPL"
# #1103 re-anchors Z9 and Z10: the plumbing stand-in is gone, so the mutant puts it back in the
# grader both readers share (any staged module accepted at its stamped digest; a pinned one).
run_mutant Z9-plumbing-stands-in-any-module "$R" 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = pin.sha256;' 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = pin.sha256;
  for (const [name, d] of Object.entries(staged)) if (typeof d === "string") want[name] ??= d;' "$TPL"
run_mutant Z10-plumbing-stands-in-a-pinned-module "$R" 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = pin.sha256;' 'for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = typeof staged[name] === "string" ? (staged[name] as string) : pin.sha256;' "$TPL"
run_mutant Z11-launcher-route-refusal-ignored "$L" 'if ("refusals" in route) throw new LaunchError("MODEL_ROUTE_INVALID");' '' "$TL"
run_mutant Z12-plumbing-arm-unchecked "$L" 'if (opts.arm !== PLUMBING_ARM) throw new LaunchError("PLUMBING_ARM_NOT_GATED");' '' "$TL"
run_mutant Z13-plumbing-plan-files-dropped "$L" '    runFiles = plan.files;' '    runFiles = { [ROUTE_FILE]: plan.files[ROUTE_FILE] as string };' "$TE"
run_mutant Z14-route-input-keys-rebind-the-run "$L" '    maxSteps: opts.maxSteps,
  };' '    maxSteps: opts.maxSteps,
    ...(opts.route as object),
  };' "$TL"
# #1097: the R1 operator command (scripts/r1-launch.ts) only parses its options and calls
# launchR1Trial. TC runs it end to end on the e2e fakes; TE's fake runner imports every module
# the committed patch imports at the top of the runner, read from the patch (F2).
C=scripts/r1-launch.ts
TC=test/benchmark/r1-launch-cli.test.ts
GP=src/gate-hooks/osworld/run_multienv_claude.gate.patch
run_mutant C1-cli-launches-under-another-results-root "$C" '    resultsRoot: v.resultsRoot as string,' '    resultsRoot: join(v.resultsRoot as string, "other"),' "$TC"
run_mutant C2-cli-launches-another-run-id "$C" '    runPrefix: v.runPrefix as string,' '    runPrefix: `${v.runPrefix}-x`,' "$TC"
run_mutant C3-cli-drops-the-plumbing-flag "$C" '    plumbing,
' '    plumbing: false,
' "$TC"
run_mutant C4a-cli-stages-no-done-hook "$C" '  "src/gate-hooks/osworld/myco_done_gate.py",
' '' "$TC" "produces one run directory" 'runner exit 1'
run_mutant C4b-cli-stages-no-route-agent "$C" '  "src/osworld-route/myco_claude_code_agent.py",
' '' "$TC" "produces one run directory" 'runner exit 1'
run_mutant C4c-cli-stages-no-route-shim "$C" '  "src/osworld-route/myco_osworld_shim.py",
' '' "$TC" "produces one run directory" 'runner exit 1'
run_mutant C4d-cli-stages-no-run-recorder "$C" '  "src/osworld-route/myco_run_record.py",
' '' "$TC" "produces one run directory" 'runner exit 1'
run_mutant C4e-e2e-launch-stages-one-module-fewer "$C" '  "src/osworld-route/myco_run_record.py",
' '' "$TE" "the launcher's, route's" 'expected 1 to be \+0'
run_mutant C5-cli-swallows-a-refusal "$C" '      out(`REFUSED: ${e.message}\n`);
      return 2;' '      out(`REFUSED: ${e.message}\n`);
      return 0;' "$TC"
run_mutant C6-cli-rewrites-the-route "$C" '{ turnTimeoutS: Number(v.turnTimeoutS) }' '{ turnTimeoutS: 60 }' "$TC"
run_mutant C7-cli-accepts-another-provider "$C" '  if (v.provider !== MYCO_FLEET.provider) return null;' '' "$TC"
run_mutant C8-patch-imports-a-module-no-launch-stages "$GP" '+import shlex' '+import shlex
+import myco_missing_runner_module  # mutant: a module no launch stages' "$TE" "the launcher's, route's"

# #1094: the pre-registered R1 model (lead ruling 2026-12-01T21:15Z), claude-sonnet-5-5, pinned
# in the record, the plumbing plan and check, the plumbing CLI and the launcher.
run_mutant MP1-prereg-model-unchecked "$P" '    prereg.model !== R1_MODEL.id ||' '' "$TP"
run_mutant MP2-prereg-says-pending "$J" '"model": "claude-sonnet-5-5",' '"model": "PENDING: the exact Claude model id",' "$TP"
run_mutant MP3-stale-model-pending-accepted "$P" '    out.push("STALE_MODEL_PENDING");' '    void 0;' "$TP"
run_mutant MP4-plan-accepts-other-model "$PL" '  else if (input.modelId !== R1_MODEL.id)' '  else if (false)' "$TPL"
run_mutant MP5-check-accepts-other-model "$PL" 'if (manifest.modelId !== R1_MODEL.id) errors.push("MODEL_NOT_PREREGISTERED");' '' "$TPL"
run_mutant MP6-cli-default-not-the-r1-model scripts/osworld-plumbing.ts 'option(rest, "--model") ?? R1_MODEL.id' 'option(rest, "--model") ?? ""' "$TPL"
run_mutant MP7-launcher-accepts-other-model "$L" 'if (opts.model !== R1_MODEL.id) throw new LaunchError("MODEL_NOT_PREREGISTERED");' '' "$TL"

# #1103 (#1097 F1, F3): the route, DONE hook and capture modules are held to their pins
# (pins.ts OSWORLD_ROUTE_MODULES and OSWORLD_DONE_HOOK_SHA256) by the launcher, the R1 grader
# and the plumbing check, never
# to a caller's or the stamp's digest; the route file's SHA-256 is bound into the run stamp.
TG=test/benchmark/upstream-r1-grade.test.ts
run_mutant PD1-grade-uses-caller-module-digest "$R" '  const imports = importSurfaceProblems(stamp.imports);' '  const callerDigests = (expected as { extraModules?: Record<string, string> }).extraModules ?? {};
  const imports = importSurfaceProblems(stamp.imports).filter(
    (c) =>
      !Object.keys(callerDigests).some(
        (n) =>
          c === `IMPORT_STAGED_MODIFIED:${n}` &&
          (stamp.imports.staged as Record<string, string>)[n] === callerDigests[n],
      ),
  );' "$TL" "never a digest the caller supplies"
run_mutant PD2-plumbing-accepts-stamped-route-digest "$R" 'for (const [name, pin] of Object.entries(ROUTE_MODULES)) want[name] = pin.sha256;' 'for (const [name, pin] of Object.entries(ROUTE_MODULES)) want[name] = typeof staged[name] === "string" ? (staged[name] as string) : pin.sha256;' "$TPL" "holds the route, DONE hook and capture modules to their pins"
run_mutant PD3-route-file-edited-after-launch-accepted "$R" 'return sha256Hex(readFileSync(fd)) === stamp.routeSha256 ? [] : ["ROUTE_FILE_MODIFIED"];' 'return [];' "$TE" "route file edited, replaced or removed after launch"
# #1123: identical bytes at a hard-linked route path must still fail both readers.
run_mutant PD10-route-file-hard-link-accepted "$R" '      if (stat.nlink !== 1) return ["ROUTE_FILE_INVALID"];' '' "$TE" "refuses a hard link in place of the route file" "expected \\[ true, 'pass' \\] to deeply equal \\[ false, 'ungradable' \\]"
run_mutant PD4a-launcher-stamps-no-route-digest "$L" '    routeSha256: sha256Hex(routeContent),
' '' "$TE" "route file edited, replaced or removed after launch"
run_mutant PD4b-grader-accepts-stamp-without-route-digest "$R" '  if (typeof s.routeSha256 !== "string" || !SHA256.test(s.routeSha256))
    out.push("RUN_STAMP_NO_ROUTE");
' '' "$TE" "a stamp without the route digest"
run_mutant PD5-launcher-stages-module-off-pin "$L" 'if (sha256Hex(bytes) !== pin.sha256) throw new LaunchError(`MODULE_NOT_AT_PIN:${name}`);' '' "$TL" "#1103: refuses an extra module"
run_mutant PD6-launcher-stages-unpinned-module "$L" '    const pin = Object.hasOwn(ROUTE_MODULES, name) ? ROUTE_MODULES[name] : undefined;' '    const pin = ROUTE_MODULES[name] ?? { sha256: sha256Hex(bytes) };' "$TL" "#1103: refuses an extra module"
run_mutant PD7-grade-ignores-route-file "$R" 'const before = [...ledger.codes, ...imports, ...route];' 'const before = [...ledger.codes, ...imports];' "$TL" "F3: refuses a run whose route file"
run_mutant PD8-route-module-pin-wrong "src/benchmark/upstream/pins.ts" '"4a756a93ee500165e648ffa8834956ebb8ba1b49b0ab2d200d38aa172a1fe6a5"' '"0a756a93ee500165e648ffa8834956ebb8ba1b49b0ab2d200d38aa172a1fe6a5"' "$TG" "pinned by SHA-256"
# The DONE hook is pinned by digest only (pins.ts OSWORLD_DONE_HOOK_SHA256, r1-grade.ts
# DONE_HOOK), so nothing under src/benchmark/upstream names a gate module: exactly one further
# myco_*.py module, at that digest, in the launcher and in the grader.
run_mutant PD9a-launcher-stages-hook-off-pin "$L" '      if (sha256Hex(bytes) !== DONE_HOOK.sha256)
        throw new LaunchError(`MODULE_NOT_AT_PIN:${DONE_HOOK.label}`);
' '' "$TL" "#1103: refuses an extra module"
run_mutant PD9b-launcher-stages-a-second-further-module "$L" '      if (hookStaged) throw new LaunchError(`EXTRA_MODULE_NOT_PINNED:${name}`);
' '' "$TL" "#1103: refuses an extra module"
run_mutant PD9c-grader-accepts-hook-off-pin "$R" '  else if (staged[hook] !== DONE_HOOK.sha256) out.push(`IMPORT_STAGED_MODIFIED:${DONE_HOOK.label}`);' '' "$TL" "digest-only pin"
run_mutant PD9d-grader-takes-any-further-module-for-hook "$R" 'const hook = further.find((name) => staged[name] === DONE_HOOK.sha256) ?? offPin;' 'const hook = further[0];' "$TL" "digest-only pin"
run_mutant PD9e-grader-accepts-a-second-further-module "$R" '    if (name === hook) continue;' '    if (further.includes(name)) continue;' "$TL" "digest-only pin"
run_mutant PD9f-hook-pin-wrong "src/benchmark/upstream/pins.ts" '"7bc32b8320fa04a68d484f92359866080a2bf4e2f6a08a0f8bf9bb53ea86c148"' '"0bc32b8320fa04a68d484f92359866080a2bf4e2f6a08a0f8bf9bb53ea86c148"' "$TG" "pins the DONE hook by digest only"
run_mutant PD9g-grader-names-the-hook-module "$R" 'const EXTRA_MODULE_NAME = /^myco_[a-z0-9_]+\.py$/;' 'const EXTRA_MODULE_NAME = /^myco_[a-z0-9_]+\.py$/;
export const HOOK_FILE = "myco_done_gate.py";' test/benchmark/independence.test.ts "names the gate"

# #1117: the runner patch imports the AWS provider only on --provider_name aws. The test drives
# the patched run_env_tasks from a checkout at the pin, so this mutant needs MYCO_UPSTREAM_OSWORLD
# (as CI's upstream evaluators job sets it). Without one it is not run, and counts as a survivor.
GP=src/gate-hooks/osworld/run_multienv_claude.gate.patch
if [ -n "${MYCO_UPSTREAM_OSWORLD:-}" ]; then
  run_mutant AW1-patch-imports-aws-on-every-provider "$GP" '+        if args.provider_name == "aws":  # Myco (#1117): no other provider imports desktop_env.providers.aws
+            from desktop_env.providers.aws.manager import IMAGE_ID_MAP' '+        from desktop_env.providers.aws.manager import IMAGE_ID_MAP  # mutant: unconditional again
+        if args.provider_name == "aws":  # Myco (#1117): no other provider imports desktop_env.providers.aws' "$TR" "#1117" "expected \[ 'desktop_env\.providers\.aws\.manager' \] to deeply equal \[\]"
else
  mutants=$((mutants + 1))
  echo "AW1-patch-imports-aws-on-every-provider: NOT RUN: needs MYCO_UPSTREAM_OSWORLD (an OSWorld checkout at the pin)"
  survived=1
fi
fi

echo "R3 launcher controls"
C=scripts/r1-launch.ts
TC=test/benchmark/r1-launch-cli.test.ts
GP=src/gate-hooks/osworld/run_multienv_claude.gate.patch
SEAM=test/benchmark/osworld_plumbing_seam_check.py
run_mutant R3-missing-value-consumes-option "$C" ' || value.startsWith("--")' '' "$TC" 'missing gate command followed by --plumbing' 'expected 1 to be 2'
run_mutant R3-entry-point-disabled "$C" 'if (isEntryPoint(import.meta.url))' 'if (false)' "$TC" 'launches the fake runner process once' 'expected .* to contain'
run_mutant R3-no-profile-module "$C" '  "src/osworld-route/myco_profile_capture.py",
' '' "$TC" 'launches the fake runner process once' 'Runner imports failed: from myco_profile_capture'
run_mutant R3-no-evidence-directory "$SEAM" 'os.makedirs(evidence, exist_ok=True)
' '' "$TC" 'launches the fake runner process once' 'a capture needs an existing absolute evidence root'
run_mutant R3-missing-imported-symbol "$GP" 'from myco_claude_code_agent import ClaudeCodeAgent as' 'from myco_claude_code_agent import NoSuchExport as' "$TC" 'launches the fake runner process once' 'Runner imports failed: from myco_claude_code_agent import NoSuchExport'

echo "#1122 the trial's bound (task timeout ignored)"
L=src/benchmark/upstream/launch.ts
TL=test/benchmark/upstream-r1-launch.test.ts
run_mutant T5-launcher-runner-unbounded "$L" '    timeoutS: taskTimeoutS + TRIAL_OVERHEAD_S,' '    timeoutS: 0,' "$TL" "#1122" 'to deeply equal \[ 2100 \]'
run_mutant T6-launcher-bound-ignores-task-clock "$L" '    timeoutS: taskTimeoutS + TRIAL_OVERHEAD_S,' '    timeoutS: 1800 + TRIAL_OVERHEAD_S,' "$TL" "#1122" 'expected \[ 3300 \] to deeply equal \[ 2100 \]'
run_mutant T7-launcher-timeout-not-reported "$L" 'timedOut: exitCode === RUNNER_TIMED_OUT_EXIT }' 'timedOut: false }' "$TL" "#1122" 'expected false to be true'
RB=scripts/r1-runner-bound.mjs
run_mutant T8-runner-start-unbounded "$RB" '}, timeoutS * 1000);' '}, MAX_DELAY_MS);' "$TC" '#1122: the real runner start is bounded' 'expected \+0 to be 124'
run_mutant T9-runner-timeout-reported-as-exit "$C" '  if (String(r.output?.[3] ?? "").includes(TIMED_OUT_LINE)) return RUNNER_TIMED_OUT_EXIT;
' '' "$TC" '#1122: the real runner start is bounded' 'expected 1 to be 124'
# Round 2, B3: the bound is hard (SIGKILL to the runner's group a grace after SIGTERM).
run_mutant B3a-no-sigkill-after-grace "$RB" '  killTimer = setTimeout(() => signalGroup("SIGKILL"), graceS * 1000);' '  killTimer = undefined;' "$TC" 'B3: the bound is hard' 'expected [0-9]+ to be less than 3000'
run_mutant B3b-runner-killed-without-its-group "$RB" '    process.kill(-child.pid, signal);' '    process.kill(child.pid, signal);' "$TC" 'B3: the bound is hard' "expected '[^']+' to be ''"
# Round 2, B4: a runner stopped at the bound is timed out whatever it exits with.
run_mutant B4a-exit-code-read-before-timeout "$C" '  if (String(r.output?.[3] ?? "").includes(TIMED_OUT_LINE)) return RUNNER_TIMED_OUT_EXIT;' '  if (r.status !== null) return r.status;
  if (String(r.output?.[3] ?? "").includes(TIMED_OUT_LINE)) return RUNNER_TIMED_OUT_EXIT;' "$TC" 'B4: a runner stopped at the bound' 'expected \+0 to be 124'
run_mutant B4b-timeout-line-not-written "$RB" '      writeSync(3, RUNNER_TIMED_OUT_LINE);' '      void RUNNER_TIMED_OUT_LINE;' "$TC" 'B4: a runner stopped at the bound' 'expected \+0 to be 124'
run_mutant T10-timeout-not-printed "$C" '    ...(launched.timedOut' '    ...(false' "$TC" 'RUNNER_TIMED_OUT, a harness fault' 'expected .* to contain'

echo "#1122 round 2: the -v2 pre-registration (lead ruling 2026-12-04T12:59Z on #1128)"
J1=docs/benchmark/upstream/r1-public-prereg.json
J2=docs/benchmark/upstream/r1-public-prereg-v2.json
TP2=test/benchmark/upstream-prereg.test.ts
run_mutant P1-v1-edited-in-place "$J1" '"status": "draft",' '"status": "draft", "version": 1,' "$TP2" 'r1-public-prereg-v2' 'expected .* to be .cc4358f5'
run_mutant P2-v2-two-argument-handle "$J2" 'GuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call) (src/osworld-route' 'GuestProfile(env.provider.read_guest_file, env.path_to_vm) (src/osworld-route' "$TP2" 'r1-public-prereg-v2' 'expected .* to contain'
run_mutant P3-v2-refused-done-still-no-op "$J2" "which becomes upstream's own WAIT special action, in the gate arm" "which becomes upstream's own WAIT special action (a no-op in the guest), in the gate arm" "$TP2" 'r1-public-prereg-v2' 'not to contain'
run_mutant P4-v2-only-self-check-handle "$J2" 'Two arms get a call to the same desktop_env/server as env.controller.' 'Only the self-check arm gets a controller handle.' "$TP2" 'r1-public-prereg-v2' 'not to contain'
run_mutant P5-v2-other-field-changed "$J2" '"trialsPerTask": 1' '"trialsPerTask": 2' "$TP2" 'r1-public-prereg-v2' 'expected .* to be .cc4358f5'

echo "Pre-registration v5 and parity sample v2 (lead ruling 2026-12-07, option 1)"
J5=docs/benchmark/upstream/r1-public-prereg-v5.json
S2=docs/benchmark/upstream/r1-parity-sample-v2.json
N5='r1-public-prereg-v5.json and r1-parity-sample-v2.json'
run_mutant P6-v5-still-v1-sample-hash "$J5" '"sampleSha256": "5cad5ed84b21e588a16ab40a27ce7f15b69b7bd4a100b3d15dc65ad5f65ff994"' '"sampleSha256": "b1329c467cf3a07f1e12ff7ece5cb6e76ad0d57a4441b56cc9e51a3ece692e35"' "$TP2" "$N5" 'PARITY_SAMPLE_MISMATCH'
run_mutant P7-v5-still-v1-sample-path "$J5" '"sample": "docs/benchmark/upstream/r1-parity-sample-v2.json"' '"sample": "docs/benchmark/upstream/r1-parity-sample.json"' "$TP2" "$N5" 'PARITY_MISSING'
run_mutant P8-sample-v2-other-task-changed "$S2" "pyautogui.hotkey('ctrl', 'home'); time.sleep(0.5); pyautogui.hotkey('ctrl', 'e')" "pyautogui.hotkey('ctrl', 'home'); time.sleep(0.5); pyautogui.hotkey('ctrl', 'l')" "$TP2" "$N5" 'toEqual'
run_mutant P9-assess-other-sample-unchecked src/benchmark/upstream/parity.ts 'if (r.sampleSha256 !== sampleSha256)' 'if (false)' "$TP2" "$N5" 'RECORD_OTHER_SAMPLE'

echo "Pre-registration v6: the fleet image digest pinned, the recording updater off for R1 (#1177)"
N6='r1-public-prereg-v6.json'
PATCH6=src/gate-hooks/osworld/run_multienv_claude.gate.patch
run_mutant Q1-v6-accepts-any-digest "$P" 'if (fromV6(prereg.version) && provider.imageDigest !== R1_FLEET_IMAGE_DIGEST)' 'if (false)' "$TP2" "$N6" 'IMAGE_DIGEST_NOT_PARITY_IMAGE'
run_mutant Q2-live-runner-drops-recording-update "$PATCH6" '+            recording_update="off",  # Myco R1 (#1177): the recording updater off, explicitly, as parity ran' '+            # Myco R1: the recording updater left to the environment default' "$TL" '#1177' 'recording_update'
run_mutant Q3-stamp-check-accepts-auto "$R" 'else if (s.recordingUpdate !== R1_RECORDING_UPDATE) out.push("RUN_STAMP_RECORDING_UPDATE_WRONG");' 'else if (s.recordingUpdate !== R1_RECORDING_UPDATE && s.recordingUpdate !== "auto") out.push("RUN_STAMP_RECORDING_UPDATE_WRONG");' "$TP2" 'the run stamp check refuses' 'RUN_STAMP_RECORDING_UPDATE_WRONG'
run_mutant Q4-launcher-stamp-drops-recording-update src/benchmark/upstream/launch.ts '    recordingUpdate: R1_RECORDING_UPDATE,' '' "$TL" '#1177'
run_mutant Q5-launcher-env-conflict-unchecked src/benchmark/upstream/launch.ts 'if (recordingEnv !== undefined && recordingEnv !== R1_RECORDING_UPDATE)' 'if (false)' "$TL" '#1177' 'RECORDING_UPDATE_MISMATCH'
run_mutant Q6-prereg-recording-not-off-unchecked "$P" '!harness.recordingUpdate.startsWith(`${R1_RECORDING_UPDATE},`))' '!harness.recordingUpdate.startsWith(""))' "$TP2" "$N6" 'RECORDING_UPDATE_NOT_OFF'
run_mutant Q7-stamp-check-digest-unchecked scripts/r1-stamp-check.ts 'if (typeof registered !== "string" || digest !== registered)' 'if (false)' "$TP2" "$N6" 'IMAGE_DIGEST_NOT_REGISTERED'
run_mutant Q8-setup-probe-drops-recording-update scripts/r1-setup-probe.py '                recording_update=RECORDING_UPDATE,' '' test/benchmark/r1-setup-probe.test.ts '' 'recording_update'

echo "Pre-registration v7, the final one (#1186): exact recording mode, runner digest placeholder, arm (b) split, progress.log refusals"
N7='the final pre-registration'
TD=test/benchmark/r1-evidence-drive.test.ts
run_mutant V1-v7-recording-accepts-prefix "$P" '      harness.recordingUpdate !== R1_RECORDING_UPDATE ||' '      !String(harness.recordingUpdate).startsWith(R1_RECORDING_UPDATE) ||' "$TP2" 'the recording mode is the exact registered field' 'RECORDING_UPDATE_NOT_OFF'
run_mutant V2-v7-placeholder-accepted-as-final "$P" 'if (prereg.status === "frozen" && (typeof digest !== "string" || !IMAGE_DIGEST.test(digest)))' 'if (false)' "$TP2" 'the runner image placeholder blocks' 'RUNNER_IMAGE_DIGEST_PENDING'
run_mutant V3-driver-exit-30-unmapped scripts/r1-evidence-drive.sh '  30) refuse IMAGE_DIGEST_NOT_REGISTERED 30 ;;' '' "$TD" '#1186: a desktop ledger on another image digest'
run_mutant V4-analysis-drops-arm-b-split "$P" '    armBSplit: summarizeArmBSplit(prereg, rows),' '    armBSplit: null,' "$TP2" 'splits arm \(b\) across all 5 groups'
run_mutant V5-v7-gate-pins-unchecked "$P" '    pinned.doneHookSha256 !== OSWORLD_DONE_HOOK_SHA256 ||' '' "$TP2" "$N7" 'GATE_PINS_NOT_REGISTERED'
run_mutant V6-v7-privileged-unchecked "$P" '    runner.privileged !== false ||' '' "$TP2" 'three docker security options' 'RUNNER_NOT_REGISTERED'
run_mutant V7-grader-runner-host-unchecked "$R" '...route, ...runnerHostProblems(stamp)];' '...route];' "$TP2" 'the grader requires runStamp.runnerHost' 'RUN_STAMP_RUNNER_HOST'
run_mutant V8-v7-split-partition-unchecked "$P" '    all.length !== subsetSize ||' '' "$TP2" 'decidable set is #1200' 'ARM_B_SPLIT_NOT_REGISTERED'
run_mutant V9-v7-path-unsupported-allowed-in-decidable "$P" '    decidableIds.some((id) => pathUnsupportedSet.has(id)) ||' '' "$TP2" 'decidable set is #1200' 'ARM_B_SPLIT_NOT_REGISTERED'
run_mutant V10-analysis-counts-profile-in-denominator "$P" '  const denomGroups = [decidable, uncertainOnRealFiles, uncertain, unsupported];' '  const denomGroups = [decidable, uncertainOnRealFiles, uncertain, unsupported, profileFamily];' "$TP2" 'splits arm \(b\) across all 5 groups'
run_mutant V11-analysis-drops-progress-log-refusals "$P" '    if (m) out.push({ runId, timestamp: m[1] as string, code: m[2] as string });' '    void m;' "$TP2" 'count REFUSED lines from progress.log'
# #1198 round 2 (N6): `void 0;` keeps the `if` a statement, so the mutant compiles and the named
# test kills it (an empty replacement left `if (...)` before `const` and did not transform).
run_mutant V12-v7-driver-refusals-unchecked "$P" '    out.push("DRIVER_REFUSALS_NOT_REGISTERED");' '    void 0;' "$TP2" 'count REFUSED lines from progress.log' 'DRIVER_REFUSALS_NOT_REGISTERED'

echo "Pre-registration v7, round 2 of #1198: the runner image digest enforced (B2), the close-and-restart set (B1), round-1 survivors"
TLR=test/benchmark/r1-evidence-drive-linux-runner.test.ts
run_mutant V13-stamp-check-ignores-runner-digest scripts/r1-stamp-check.ts 'if (runnerImageProblems(stamp, prereg.harness?.runner?.runnerImageDigest, { launched }).length > 0)' 'if (false)' "$TLR" 'a mismatch refuses with exit 33'
run_mutant V14-driver-passes-requested-not-resolved-digest scripts/r1-evidence-drive.sh 'launch_args+=(--runner-image-digest "$runner_digest")' 'launch_args+=(--runner-image-digest "$requested_digest")' "$TLR" 'records the digest docker resolved'
run_mutant V15-grader-runner-image-unchecked "$R" '    ...runnerImage,' '' "$TP2" 'runner image digest must be v7' 'RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED'
run_mutant V16-v7-profile-family-identity-unchecked "$P" '    canonicalJson(split.profileFamily) !== canonicalJson(R1_PROFILE_FAMILY_TASKS) ||' '' "$TP2" 'decidable set is #1200' 'ARM_B_SPLIT_NOT_REGISTERED'
run_mutant V17-analysis-accepted-done-ignores-claim "$P" 'acceptedDone: mine.filter((r) => r.agentClaimedDone && r.gateVerdict === "verified").length,' 'acceptedDone: mine.filter((r) => r.gateVerdict === "verified").length,' "$TP2" 'splits arm \(b\) across all 5 groups'
run_mutant V18-refusal-count-one-per-code "$P" 'byCode[r.code] = (byCode[r.code] ?? 0) + 1;' 'byCode[r.code] = 1;' "$TP2" 'count REFUSED lines from progress.log'
run_mutant V19-loader-reads-linked-progress-log "$P" '    if (logStat.isSymbolicLink() || !logStat.isFile()) continue;' '    void logStat;' "$TP2" 'count REFUSED lines from progress.log'
run_mutant V20-v7-runner-digest-stringified "$P" '  if (prereg.status === "frozen" && (typeof digest !== "string" || !IMAGE_DIGEST.test(digest)))' '  if (prereg.status === "frozen" && !IMAGE_DIGEST.test(String(digest)))' "$TP2" 'the runner image placeholder blocks' 'RUNNER_IMAGE_DIGEST_PENDING'

echo "Pre-registration v7, round 3 of #1198: the runner digest bound to how the trial launched (B3)"
TPL=test/benchmark/osworld-plumbing.test.ts
TUL=test/benchmark/upstream-r1-launch.test.ts
run_mutant V26-null-accepted-on-host-arms-regardless-of-runner-host "$R" '    if (container !== false) return no;' '' "$TP2" 'a null runner digest passes only for a proven host launch' 'RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED'
run_mutant V27-driver-result-not-compared scripts/r1-stamp-check.ts ', { launched })' ')' "$TLR" 'a runner trial stamped as a consistent host launch'
run_mutant V28-entrypoint-flag-optional src/benchmark/upstream/runner/entrypoint.sh 'if [ "$digest_flags" != 1 ] || [ "$prev" = --runner-image-digest ]; then' 'if false; then' "$TLR" 'refuse to start without --runner-image-digest'
run_mutant V28b-wrapper-flag-optional scripts/r1-runner-docker.sh '  if [ "$digest_flags" != 1 ] || [ "$prev" = --runner-image-digest ]; then' '  if false; then' "$TLR" 'refuse to start without --runner-image-digest'
run_mutant V29-grader-runner-check-disabled "$R" '    : runnerLaunchProblems(stamp);' '    : [];' "$TP2" 'the grader refuses the null-digest runner stamp' 'RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED'
run_mutant V29b-plumbing-grader-runner-check-disabled src/benchmark/upstream/plumbing.ts '        registeredRunnerImageDigest: r1RegisteredRunnerImageDigest(),' '' "$TPL" 'runner check runs in production'
run_mutant V30-launcher-writes-null-in-container src/benchmark/upstream/launch.ts '    throw new LaunchError("RUNNER_IMAGE_DIGEST_REQUIRED");' '    void 0;' "$TUL" 'a launch in a container without --runner-image-digest'

if ! git diff --quiet -- src/benchmark/upstream benchmark/upstream src/gate-hooks src/gate docs/benchmark/upstream test/benchmark scripts/r1-launch.ts scripts/r1-runner-bound.mjs scripts/osworld-plumbing.ts scripts/r1-stamp-check.ts scripts/r1-setup-probe.py scripts/r1-evidence-drive.sh scripts/r1-runner-docker.sh; then
  echo "FILES LEFT MODIFIED"
  survived=1
fi
echo "$mutants mutants run"
[ "$survived" -eq 0 ] && echo "ALL MUTANTS KILLED" || { echo "SOME MUTANTS SURVIVED"; exit 1; }
