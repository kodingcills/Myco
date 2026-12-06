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
  local id="$1" file="$2" from="$3" to="$4" test="$5" assertion="${6:-}"
  mutants=$((mutants + 1))
  if ! grep -qF -- "$from" "$file"; then
    echo "$id: PATTERN NOT FOUND in $file"
    survived=1
    return
  fi
  cp "$file" "$file.mutation-backup"
  if ! FROM="$from" TO="$to" npx tsx scripts/replace-once.ts "$file"; then
    echo "$id: MUTATION FAILED ($file)"
    mv "$file.mutation-backup" "$file"
    survived=1
    return
  fi
  local start=$SECONDS
  local out
  out=$(timeout 120 pnpm exec vitest run "$test" 2>&1)
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "$id: SURVIVED ($file)"
    survived=1
  elif [ "$status" -eq 124 ]; then
    echo "$id: SURVIVED: TIMED OUT, a kill by hang does not count ($file)"
    survived=1
  elif [ "$status" -ne 1 ] || { [ -n "$assertion" ] && [[ "$out" != *"$assertion"* ]]; }; then
    echo "$id: SURVIVED: unexpected test failure (exit $status)"
    echo "$out"
    survived=1
  else
    echo "$id: killed in $((SECONDS - start))s by $test"
    if [ -n "$assertion" ]; then echo "$id: $assertion"; fi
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

# #1130: the shutdown test must see an actual survivor when process teardown is skipped.
run_mutant R13-skip-shutdown-teardown "$A" '                self._stop_process_group(proc)' '                pass' \
  test/benchmark/osworld-claude-code-shutdown.test.ts 'AssertionError: route children survived SIGTERM'

# Item 1: never the paid API.
run_mutant R1-allowlist-passes-api-key "$A" '"TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR")' '"TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY")' "$TC"
run_mutant R2-no-paid-route-refusal "$A" '    if leaked:' '    if False:' "$TC"
# Item 1: actions reach the guest as validated values only.
run_mutant R3-typed-text-not-a-literal "$A" '"pyautogui.typewrite(%r, interval=0.01)\n" % (text,)' '"pyautogui.typewrite(\"%s\", interval=0.01)\n" % (text,)' "$TC"
run_mutant R4-off-screen-accepted "$A" '    if not (0 <= x < screen[0] and 0 <= y < screen[1]):' '    if False:' "$TC"
run_mutant R5-unknown-key-passed-through "$A" '            raise ActionRefused("KEY_UNKNOWN")' '            out.append(low)' "$TC"
# Item 1: harness faults are never agent outcomes.
run_mutant R6-exited-session-is-done "$A" '                raise HarnessFault("TURN_TIMEOUT")
            if kind == "eof":
                raise HarnessFault("CLAUDE_EXITED")' '                raise HarnessFault("TURN_TIMEOUT")
            if kind == "eof":
                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]' "$TC"
run_mutant R7-error-turn-is-done "$A" '                if value.get("is_error") is not False or value.get("subtype") != "success":' '                if False:' "$TC"
run_mutant R8-timeout-is-done "$A" '                raise HarnessFault("TURN_TIMEOUT")' '                return self._claim, [{"action_type": DONE, "raw_response": self._claim}]' "$TC"
# Item 1: the loop's observations and the hook's feedback reach the session.
run_mutant R9-action-reply-without-new-screenshot "$A" '            session.reply(conn, tool_result([{"type": "text", "text": "ok"}, shot]))' '            session.reply(conn, tool_result([{"type": "text", "text": "ok"}]))' "$TC"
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

# Round 2 (#962 round-1 verdict). B1: harness faults are never graded agent outcomes.
run_mutant F1-wrong-run-id-answered-with-a-code "$A" '                conn.close()
                raise HarnessFault("RELAY_REQUEST_INVALID")
            arguments' '                session.reply(conn, code_result("RELAY_REQUEST_INVALID"))
                continue
            arguments' "$TC"
run_mutant F2-V1-adapter-tool-check-dropped "$A" '                    or request.get("tool") not in TOOL_NAMES):' '                    ):' "$TC"
# #1122 moved the screenshot call's reply below the task-clock check (`is_shot`); same guard.
run_mutant F3-no-screenshot-answered-with-a-code "$A" '            if is_shot and shot is None:
                conn.close()
                raise HarnessFault("NO_SCREENSHOT")' '            if is_shot and shot is None:
                session.reply(conn, code_result("NO_SCREENSHOT"))
                continue' "$TC"
run_mutant F4-action-reply-without-screenshot-goes-on "$A" '            if shot is None:
                conn.close()
                raise HarnessFault("NO_SCREENSHOT")
            session.reply(conn, tool_result([{"type": "text", "text": "ok"}, shot]))' '            session.reply(conn, tool_result([{"type": "text", "text": "ok"}] + ([shot] if shot else [])))' "$TC"
run_mutant F5-relay-fault-ignored "$A" '            if kind == "shim-fault":
                raise HarnessFault(value)' '            if kind == "shim-fault":
                continue' "$TC"
run_mutant F6-shim-fault-not-latched "$S" '        if self.fault is not None:
            return error_result(self.fault)' '        if False:
            return error_result(self.fault)' "$TC"
run_mutant F7-bad-relay-request-ignored "$A" '            if kind == "bad-request":
                raise HarnessFault("RELAY_REQUEST_INVALID")' '            if kind == "bad-request":
                continue' "$TC"
run_mutant F8-unreachable-relay-not-a-fault-code "$S" 'RELAY_FAULT_CODES = ("RELAY_UNAVAILABLE", ' 'RELAY_FAULT_CODES = (' "$TC"
# B2: one claude path, recorded and audited.
run_mutant C1-any-executable-name "$A" '            or os.path.basename(command) != CLAUDE_EXECUTABLE_NAME):' '            ):' "$TC"
run_mutant C2-whitespace-in-path "$A" '            or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in command)
' '' "$TC"
run_mutant C3-command-not-recorded "$A" '        return {"argv": argv, "mcpServers": config["mcpServers"], "mcpConfigPath": config_path,
                "command": [self.claude] + argv}' '        return {"argv": argv, "mcpServers": config["mcpServers"], "mcpConfigPath": config_path}' "$TC"
run_mutant C4-audit-any-executable "$U" '  if (!isClaudeExecutable(command[0]))' '  if (false)' "$TC"
run_mutant C5-audit-command-not-the-argv "$U" '  if (command.length !== plan.argv.length + 1 || plan.argv.some((a, i) => command[i + 1] !== a))' '  if (false)' "$TC"
run_mutant C6-audit-env-names-unchecked "$U" '  if (envNames.some((n) => typeof n !== "string" || !ROUTE_CHILD_ENV_KEYS.includes(n)))' '  if (false)' "$TC"
run_mutant C7-plan-any-claude "$PL" '    basename(claude) !== CLAUDE_EXECUTABLE_NAME
  )' '    false
  )' "$TPL"
run_mutant C8-plan-whitespace-in-claude "$PL" '    /[\s\p{Cc}]/u.test(claude) ||' '' "$TPL"
# B3 / ruling (a): the route is the only model route; the paid client cannot be reached.
run_mutant A1-wrap-accepts-stock-agent "$H" '    if getattr(type(agent), "myco_model_route", None) != MODEL_ROUTE or not callable(bind):' '    if not callable(bind):' "$TC"
run_mutant A2-wrap-trusts-instance-attribute "$H" 'getattr(type(agent), "myco_model_route", None)' 'getattr(agent, "myco_model_route", None)' "$TC"
run_mutant A3-prereg-accepts-stock-agent "$P" '  if (runner.agent !== OSWORLD_HARNESS.agent) out.push("AGENT_NOT_ZERO_COST_ROUTE");' '' "$TP"
run_mutant A4-patch-builds-stock-agent src/gate-hooks/osworld/run_multienv_claude.gate.patch '+                        agent = MycoClaudeCodeAgent.from_route_file(args.myco_model_route)' '+                        agent = AnthropicAgent(env=env, model=args.model)' "$TC"
# N2: the session's key source.
run_mutant A5-any-key-source "$A" '        if source != SUBSCRIPTION_KEY_SOURCE:' '        if False:' "$TC"
run_mutant A6-init-line-not-required "$A" '            if not session.init_seen:' '            if False:' "$TC"
# #962 round 2, B1: the init line must show the shim connected and exactly its two tools.
run_mutant G1-shim-connection-unchecked "$A" '        if not (isinstance(servers, list) and len(servers) == 1' '        if False and (isinstance(servers, list) and len(servers) == 1' "$TC"
run_mutant G2-any-shim-status "$A" '                and servers[0].get("status") == SHIM_CONNECTED):' '                ):' "$TC"
run_mutant G3-extra-server-accepted "$A" 'isinstance(servers, list) and len(servers) == 1 and' 'isinstance(servers, list) and len(servers) >= 1 and' "$TC"
run_mutant G4-session-tools-unchecked "$A" '        if (not isinstance(tools, list) or len(tools) != len(ALLOWED_TOOLS)' '        if False and (not isinstance(tools, list) or len(tools) != len(ALLOWED_TOOLS)' "$TC"
run_mutant G5-tool-count-unchecked "$A" ' or len(tools) != len(ALLOWED_TOOLS)' '' "$TC"
# #962 round 2, B1: a shim tool error that is not the agent's own code is a harness fault.
run_mutant G6-only-relay-codes-read "$A" '                code = shim_result_fault(msg, uses)' '                code = relay_fault(msg)' "$TC"
run_mutant G7-unflagged-mcp-error-ignored "$A" '        if block.get("is_error") is not True and not mcp_failed:' '        if block.get("is_error") is not True:' "$TC"
run_mutant G8-any-shim-code-is-the-agents "$A" 'c is not None and c.group(1) in AGENT_CODES' 'c is not None' "$TC"
run_mutant G9-mcp-error-with-a-code-accepted "$A" '        if mcp_failed or not texts or not all(' '        if not texts or not all(' "$TC"
run_mutant G10-unseen-call-skipped "$A" '        if name is not None and name not in ALLOWED_TOOLS:' '        if name not in ALLOWED_TOOLS:' "$TC"
run_mutant G11-not-given-tool-counted "$A" '        if name is not None and name not in ALLOWED_TOOLS:
            continue' '        if False:
            continue' "$TC"
run_mutant G12-tool-uses-not-tracked "$A" '                uses.update(tool_uses(msg))' '                pass' "$TC"
run_mutant G13-refusal-code-unclassed "$A" '"KEY_INVALID", "KEY_UNKNOWN", ' '"KEY_INVALID", ' "$TC"
run_mutant G14-budget-code-unclassed "$S" 'SHIM_AGENT_CODES = ("UNKNOWN_TOOL", "BAD_ARGUMENTS", "STEP_BUDGET_EXHAUSTED")' 'SHIM_AGENT_CODES = ("UNKNOWN_TOOL", "BAD_ARGUMENTS")' "$TC"
run_mutant G15-relay-codes-are-the-agents "$A" 'AGENT_CODES = frozenset(SHIM_AGENT_CODES + REFUSAL_CODES)' 'AGENT_CODES = frozenset(SHIM_AGENT_CODES + REFUSAL_CODES + RELAY_FAULT_CODES)' "$TC"
run_mutant G16-error-without-text-accepted "$A" '        if mcp_failed or not texts or not all(' '        if mcp_failed or not all(' "$TC"
# #962 follow-up 3: the seam (the route's and the recorder's own files through the real check).
TS=test/benchmark/osworld-plumbing-seam.test.ts
run_mutant J1-seam-shim-connection-unchecked "$A" '        if not (isinstance(servers, list) and len(servers) == 1' '        if False and (isinstance(servers, list) and len(servers) == 1' "$TS"
run_mutant J2-seam-harness-fault-not-flagged "$PL" '    if (e.event === "harness-fault") errors.push(' '    if (false) errors.push(' "$TS"
run_mutant J3-seam-decision-not-persisted "$H" '        if recorder is None:
            raise ValueError(RECORDER_REQUIRED)' '        if recorder is None:
            raise ValueError(RECORDER_REQUIRED)
        recorder = (lambda entry: None)' "$TS"
# Ruling (b): the cap and the per-task clock.
run_mutant B1-route-step-cap-dropped "$A" 'not 1 <= step_budget <= R1_MAX_STEPS' 'not 1 <= step_budget' "$TC"
run_mutant B2-route-clock-cap-dropped "$A" 'not 1 <= task_timeout_s <= R1_TASK_TIMEOUT_S' 'not 1 <= task_timeout_s' "$TC"
run_mutant B3-clock-not-enforced "$A" '            kind, value = session.next_event(min(turn_deadline, task_deadline) - self.clock())' '            kind, value = session.next_event(turn_deadline - self.clock())' "$TC"
run_mutant B4-time-up-is-a-harness-fault "$A" '        self._out_of_time = True
        self._end_session()
        return "", []' '        raise HarnessFault("TASK_TIME_EXHAUSTED")' "$TC"
run_mutant B5-plan-step-cap-over-ruling "$PL" '      input.maxSteps <= R1_BUDGET_CAP.maxSteps' '      input.maxSteps <= 100' "$TPL"
run_mutant B6-plan-clock-over-ruling "$PL" '      taskTimeout <= R1_BUDGET_CAP.taskWallClockS' '      taskTimeout <= 86400' "$TPL"
run_mutant B7-steps-not-measured "$PL" '    stepsUsed = Math.max(stepsUsed, e.steps);' '' "$TPL"
run_mutant B8-wall-time-not-measured "$PL" '    wallTimeS = Math.max(wallTimeS, e.elapsedS);' '' "$TPL"
run_mutant B9-prereg-cap-unchecked "$P" '    cap.maxSteps !== R1_BUDGET_CAP.maxSteps ||' '' "$TP"
# #1122: the task timeout ends the task. The clock is checked on every event of a turn, not only
# when the wait times out; and only after every harness fault, so a fault never becomes time-up.
run_mutant T1-call-ignores-task-clock "$A" '            if self.clock() >= task_deadline:
                # The call is answered as every call is at the episode'"'"'s end, and not run.' '            if False:
                # The call is answered as every call is at the episode'"'"'s end, and not run.' "$TC"
run_mutant T2-init-ignores-task-clock "$A" '                self._check_init(session, value)
                if self.clock() >= task_deadline:' '                self._check_init(session, value)
                if False:' "$TC"
run_mutant T3-late-result-is-done "$A" '                    raise HarnessFault("CLAUDE_TURN_ERROR")
                if self.clock() >= task_deadline:' '                    raise HarnessFault("CLAUDE_TURN_ERROR")
                if False:' "$TC"
run_mutant T4a-late-error-turn-is-time-up "$A" '                if value.get("is_error") is not False or value.get("subtype") != "success":
                    raise HarnessFault("CLAUDE_TURN_ERROR")' '                if self.clock() >= task_deadline:
                    return self._time_up()
                if value.get("is_error") is not False or value.get("subtype") != "success":
                    raise HarnessFault("CLAUDE_TURN_ERROR")' "$TC"
run_mutant T4b-late-shim-fault-is-time-up "$A" '            if kind == "shim-fault":
                raise HarnessFault(value)' '            if kind == "shim-fault":
                if self.clock() >= task_deadline:
                    return self._time_up()
                raise HarnessFault(value)' "$TC"
# N1: the plumbing check requires, audits and binds the route's recorded launch.
run_mutant N1a-launch-not-required "$PL" '  if (launch === null) errors.push("ROUTE_LAUNCH_MISSING");' '  if (launch === null) void 0;' "$TPL"
run_mutant N1b-launch-not-audited "$U" '  if (!auditOsworldRouteLaunch(launch, expected.runId).ok) codes.push("ROUTE_LAUNCH_REFUSED");' '' "$TPL"
run_mutant N1c-launch-not-bound-to-run "$U" '    launch.runId !== expected.runId ||' '' "$TPL"
run_mutant N1d-episode-not-required "$PL" '  if (raw === null) return { errors: [...errors, "EPISODE_RECORD_MISSING"], measured: null };' '  if (raw === null) return { errors, measured: null };' "$TPL"
run_mutant N1e-key-source-not-checked "$PL" '  if (!subscription) errors.push("KEY_SOURCE_NOT_SUBSCRIPTION");' '' "$TPL"
run_mutant N1f-harness-fault-not-flagged "$PL" '    if (e.event === "harness-fault") errors.push(' '    if (false) errors.push(' "$TPL"
# N3: the backstop list.
run_mutant N3a-oauth-token-not-refused "$A" '"CLAUDE_CODE_SKIP_FOUNDRY_AUTH", "CLAUDE_CODE_OAUTH_TOKEN", ' '"CLAUDE_CODE_SKIP_FOUNDRY_AUTH", ' "$TC"
# N4: the verifier's surviving mutants V9, V12 and V16 (V1 is F2 above).
run_mutant V9-shim-last-arg-not-mcp "$S" '    if len(argv) != 3 or argv[2] != "mcp" or' '    if len(argv) != 3 or' "$TC"
run_mutant V12-decisions-dir-symlink-followed "$D" '        if os.path.islink(folder):
            raise RecordRefused("DECISIONS_DIR_INVALID")' '        if False:
            raise RecordRefused("DECISIONS_DIR_INVALID")' "$TC"
run_mutant V16-run-dir-symlink-followed "$D" '        if os.path.islink(run_dir) or not os.path.isdir(run_dir):' '        if not os.path.isdir(run_dir):' "$TC"
# N5: DoneGate refuses to start without a recorder.
run_mutant N5-donegate-without-recorder "$H" '        if recorder is None:
            raise ValueError(RECORDER_REQUIRED)' '        if False:
            raise ValueError(RECORDER_REQUIRED)' "$TC"

left=$(find src scripts test -name '*.mutation-backup' | wc -l)
after=$(git diff -- src scripts test | sha256sum)
[ "$after" = "$before" ] || { echo "a mutated file was left modified"; survived=1; }
echo "$mutants mutants; survived: $survived; backups left: $left"
[ "$survived" -eq 0 ] && [ "$left" -eq 0 ]
