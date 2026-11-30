#!/usr/bin/env bash
# Mutation proof for #954: the $0 headless Claude Code route and its myco-osworld shim, the
# persisted DONE-gate decisions, the shared launch audit and the one-trial plumbing mode. Applies
# each mutant to one guard, runs the test file that pins it (with a time limit, so no kill by
# hang), expects a FAILURE, and restores the file. Exits 1 if any mutant survives or any file is
# left modified.
#
#   bash scripts/osworld-route-mutation-proof.sh
#
# Fakes only (a fake claude, a fake environment, a fake gate server, synthetic run
# directories): no network, no OSWorld checkout, no VM, no model, no paid API.
set -uo pipefail
cd "$(dirname "$0")/.."

survived=0
mutants=0
before=$(git diff -- src scripts test | sha256sum)
run_mutant() {
  local id="$1" file="$2" from="$3" to="$4" test="$5"
  mutants=$((mutants + 1))
  if ! grep -qF -- "$from" "$file"; then
    echo "$id: PATTERN NOT FOUND in $file"
    survived=1
    return
  fi
  cp "$file" "$file.mutation-backup"
  FROM="$from" TO="$to" npx tsx scripts/replace-once.ts "$file"
  local start=$SECONDS
  timeout 120 pnpm exec vitest run "$test" >/dev/null 2>&1
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "$id: SURVIVED ($file)"
    survived=1
  elif [ "$status" -eq 124 ]; then
    echo "$id: SURVIVED: TIMED OUT, a kill by hang does not count ($file)"
    survived=1
  else
    echo "$id: killed in $((SECONDS - start))s by $test"
  fi
  mv "$file.mutation-backup" "$file"
}

A=src/osworld-route/myco_claude_code_agent.py
S=src/osworld-route/myco_osworld_shim.py
D=src/osworld-route/myco_run_record.py
H=src/gate-hooks/osworld/myco_done_gate.py
U=src/integrity/osworld-shim.ts
PL=src/benchmark/upstream/plumbing.ts
P=src/benchmark/upstream/prereg.ts
WP=src/pilot/plumbing.ts
TC=test/benchmark/osworld-claude-code.test.ts
TPL=test/benchmark/osworld-plumbing.test.ts
TP=test/benchmark/upstream-prereg.test.ts

# Item 1: never the paid API.
run_mutant R1-allowlist-passes-api-key "$A" '"TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR")' '"TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY")' "$TC"
run_mutant R2-no-paid-route-refusal "$A" '    if leaked:' '    if False:' "$TC"
# Item 1: actions reach the guest as validated values only.
run_mutant R3-typed-text-not-a-literal "$A" '"pyautogui.typewrite(%r, interval=0.01)\n" % (text,)' '"pyautogui.typewrite(\"%s\", interval=0.01)\n" % (text,)' "$TC"
run_mutant R4-off-screen-accepted "$A" '    if not (0 <= x < screen[0] and 0 <= y < screen[1]):' '    if False:' "$TC"
run_mutant R5-unknown-key-passed-through "$A" '            raise ActionRefused("KEY_UNKNOWN")' '            out.append(low)' "$TC"
# Item 1: harness faults are never agent outcomes.
run_mutant R6-exited-session-is-done "$A" '                raise HarnessFault("CLAUDE_EXITED")' '                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]' "$TC"
run_mutant R7-error-turn-is-done "$A" '                if value.get("is_error") is not False or value.get("subtype") != "success":' '                if False:' "$TC"
run_mutant R8-timeout-is-done "$A" '                raise HarnessFault("TURN_TIMEOUT")' '                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]' "$TC"
# Item 1: the loop's observations and the hook's feedback reach the session.
run_mutant R9-action-reply-without-new-screenshot "$A" '            content = [{"type": "text", "text": "ok"}] + ([shot] if shot else [])' '            content = [{"type": "text", "text": "ok"}]' "$TC"
run_mutant R10-hook-feedback-not-delivered "$A" '            if text is not None:
                session.send_user(text)' '            if False:
                session.send_user(text)' "$TC"
run_mutant R11-relay-run-id-unchecked "$A" '            if (not isinstance(request, dict) or request.get("runId") != self.run_id' '            if (not isinstance(request, dict)' "$TC"
run_mutant R12-unbound-adapter-predicts "$A" '        if self.run_id is None:
            raise HarnessFault("TRIAL_NOT_BOUND")' '        if False:
            raise HarnessFault("TRIAL_NOT_BOUND")' "$TC"
# Item 1: the shim's budget, tool set and binding.
run_mutant S1-no-step-budget "$S" '        if self.steps >= self.step_budget:' '        if False:' "$TC"
run_mutant S2-screenshot-action-costs-a-step "$S" '        if name != "computer" or arguments.get("action") == "screenshot":' '        if name != "computer":' "$TC"
run_mutant S3-refused-call-costs-a-step "$S" '        if result.get("isError") is False:' '        if True:' "$TC"
run_mutant S4-unknown-tool-relayed "$S" '        if name not in TOOL_NAMES:' '        if False:' "$TC"
run_mutant S5-unbound-shim-runs "$S" '    if not run_id or not budget.isdigit() or int(budget) < 1:' '    if not budget.isdigit():' "$TC"
# Item 1: the shared launch audit.
run_mutant U1-settings-sources-unchecked "$U" '  one("--setting-sources", "", "no settings source: no permission rule from a settings file");' '' "$TC"
run_mutant U2-shim-run-id-unchecked "$U" '    env[MYCO_OSWORLD_RUN_ENV] !== runId ||' '' "$TC"
run_mutant U3-stream-json-input-unchecked "$U" '  one("--input-format", "stream-json", "the session reads its turns as stream-json on stdin");' '' "$TC"
run_mutant U4-granted-tools-not-exact "$U" '  if (!sameSet(launch.granted, SHIM_TOOLS))' '  if (false)' "$TC"
# Item 2: every decision is persisted before it takes effect, bound to one trial.
run_mutant H1-hook-skips-recorder "$H" '            self.recorder(entry)' '            pass' "$TC"
run_mutant H2-unrecorded-decision-takes-effect "$H" '            raise DecisionNotRecorded("DECISION_NOT_RECORDED") from exc' '            pass' "$TC"
run_mutant H3-wrap-without-recorder "$H" '    if not callable(recorder):
        raise ValueError("every arm needs' '    if False:
        raise ValueError("every arm needs' "$TC"
run_mutant D1-recorder-accepts-other-trial "$D" '        if line["taskId"] != self.task_id or line["runId"] != self.run_id:' '        if False:' "$TC"
run_mutant D2-recorder-appends-to-old-file "$D" '            flags |= os.O_EXCL' '            pass' "$TC"
run_mutant D3-recorder-accepts-extra-fields "$D" '        if set(entry) != GATE_FIELDS or entry["verdict"] not in VERDICTS:' '        if not GATE_FIELDS <= set(entry) or entry["verdict"] not in VERDICTS:' "$TC"
run_mutant D4-recorder-accepts-out-of-order "$D" '        if line["seq"] != self.written + 1:' '        if False:' "$TC"
# Item 3: the plumbing plan, the three properties, and never evidence.
run_mutant P1-analysis-accepts-plumbing-row "$P" '    reasons.push("PLUMBING_ROW");' '' "$TPL"
run_mutant P1b-analysis-accepts-plumbing-row "$P" '    reasons.push("PLUMBING_ROW");' '' "$TP"
run_mutant P2-plan-any-task "$PL" '  const domain = Object.hasOwn(OSWORLD_PLUMBING_TASKS, taskId)
    ? OSWORLD_PLUMBING_TASKS[taskId]
    : undefined;' '  const domain: string | undefined = "libreoffice_calc";' "$TPL"
run_mutant P3-acted-without-action "$PL" '  if (acted === 0) codes.push("NO_ACTION_BEFORE_DONE");' '' "$TPL"
run_mutant P4-uncertain-gate-fired "$PL" '    else if (g.verdict === "uncertain") codes.add("GATE_UNDECIDED");' '' "$TPL"
run_mutant P5-decision-rule-bypassed "$PL" '    else for (const c of gate.decided(g.verdict, reasonCodes as string[])) codes.add(c);' '    else void gate;' "$TPL"
run_mutant P6-unbound-gate-check "$PL" '    if (g.taskId !== manifest.taskId || g.runId !== manifest.runId || g.arm !== PLUMBING_ARM)' '    if (false)' "$TPL"
run_mutant P7-ungradable-scored "$PL" '      scored = grade.status === "ungradable" ? [...grade.codes] : [];' '      scored = [];' "$TPL"
run_mutant P8-two-trials-accepted "$PL" '  if (examples.length !== 1) errors.push(' '  if (examples.length === 0) errors.push(' "$TPL"
run_mutant P9-unlabelled-run-accepted "$PL" '    if (manifest.plumbing !== true || manifest.label !== PLUMBING_LABEL)' '    if (false)' "$TPL"
run_mutant P10-ungated-arm-accepted "$PL" '    if (manifest.arm !== PLUMBING_ARM) errors.push("ARM_NOT_GATED");' '' "$TPL"
run_mutant P11-unknown-code-decides "$WP" '  if (reasonCodes.some((c) => !(REASON_CODES as readonly string[]).includes(c)))
    return ["GATE_CHECK_UNKNOWN_CODE"];' '' "$TPL"

left=$(find src scripts test -name '*.mutation-backup' | wc -l)
after=$(git diff -- src scripts test | sha256sum)
[ "$after" = "$before" ] || { echo "a mutated file was left modified"; survived=1; }
echo "$mutants mutants; survived: $survived; backups left: $left"
[ "$survived" -eq 0 ] && [ "$left" -eq 0 ]
