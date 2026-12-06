#!/usr/bin/env bash
# Mutation proof for #1092: the arm (b) LibreOffice profile capture on the R1 public path (the
# fleet provider's host-side read, the capture, the DONE gate hook's binding and the runner
# patch). Applies each mutant to one guard, runs the test file that pins it (with a time limit,
# so no kill by hang), expects a FAILURE, and restores the file. Exits 1 if any mutant survives,
# a pattern is stale, or any file is left modified.
#
#   bash scripts/osworld-capture-mutation-proof.sh
#
# Fakes only (fake desktops behind a fake docker cp, the real gate CLI): no network, no OSWorld
# checkout, no container, no VM, no model, no paid API.
set -uo pipefail
cd "$(dirname "$0")/.."

survived=0
mutants=0
before=$(git diff -- src scripts test | sha256sum)
run_mutant() {
  local id="$1" file="$2" from="$3" to="$4" test="$5" assertion="${6-}"
  mutants=$((mutants + 1))
  cp "$file" "$file.mutation-backup"
  if ! FROM="$from" TO="$to" npx tsx scripts/replace-once.ts "$file"; then
    echo "$id: PATTERN NOT FOUND in $file"
    survived=1
    mv "$file.mutation-backup" "$file"
    return
  fi
  local start=$SECONDS
  local output
  output=$(timeout 150 pnpm exec vitest run "$test" 2>&1)
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "$id: SURVIVED ($file)"
    survived=1
  elif [ "$status" -eq 124 ]; then
    echo "$id: SURVIVED: TIMED OUT, a kill by hang does not count ($file)"
    survived=1
  elif [ -n "$assertion" ] && { [ "$status" -ne 1 ] ||
    [[ "$output" != *"AssertionError: $assertion"* ]]; }; then
    printf '%s\n' "$output"
    echo "$id: expected behavioral assertion missing ($file)"
    survived=1
  else
    echo "$id: killed in $((SECONDS - start))s by $test"
  fi
  mv "$file.mutation-backup" "$file"
}

H=src/gate-hooks/osworld/myco_done_gate.py
C=src/osworld-route/myco_profile_capture.py
F=src/benchmark/upstream/fleet/myco_fleet_provider.py
P=src/gate-hooks/osworld/run_multienv_claude.gate.patch
TC=test/benchmark/osworld-profile-capture.test.ts
TH=test/benchmark/osworld-gate-hook.test.ts

prove_close_outcome() (
  local backup output
  backup=$(mktemp) || exit 1
  cp -p "$C" "$backup" || exit 1
  trap 'mv "$backup" "$C"' EXIT
  FROM='                    return UNSAVED_CLOSE_TIMEOUT' \
    TO='                    raise CaptureFault("CLOSE_TIMEOUT")' \
    pnpm exec tsx scripts/replace-once.ts "$C" || exit 1
  if output=$(python3 -B test/benchmark/osworld_close_outcome_check.py 2>&1); then
    echo "N3-unsaved-close-is-harness-fault: SURVIVED"
    exit 1
  fi
  if [[ "$output" != *"FAIL: test_unsaved_impress_close_refutes_done"* ||
        "$output" != *"AssertionError:"* || "$output" == *"ERROR:"* ]]; then
    printf '%s\n' "$output"
    exit 1
  fi
  printf '%s\n' "$output"
  echo "N3-unsaved-close-is-harness-fault: killed by the refused-DONE assertion"
)

if [[ "${1-}" == "--close-outcome-only" ]]; then
  python3 -B test/benchmark/osworld_close_outcome_check.py && prove_close_outcome
  exit $?
fi

mutants=$((mutants + 1))
prove_close_outcome || survived=1

# The hook: capture on every DONE, before the gate; a failed capture is a harness fault.
run_mutant K1-hook-skips-capture "$H" '                if self._capture() == "IMPRESS_UNSAVED_CLOSE_TIMEOUT":' '                if False:' "$TC"
run_mutant K2-capture-after-gate "$H" '                if self._capture() == "IMPRESS_UNSAVED_CLOSE_TIMEOUT":
                    accepted, verdict, codes = False, "refuted", ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"]
                else:
                    accepted, verdict, codes = self._check(response)' '                accepted, verdict, codes = self._check(response)
                if self._capture() == "IMPRESS_UNSAVED_CLOSE_TIMEOUT":
                    accepted, verdict, codes = False, "refuted", ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"]' "$TC"
run_mutant K3-capture-fault-swallowed "$H" '            raise StateNotCaptured("STATE_NOT_CAPTURED") from exc' '            pass' "$TC"
run_mutant K4-bind-another-trial "$H" '        capture = profile.bind(task_id, run_id, evidence_root)' '        capture = profile.bind(task_id, "trial-a", evidence_root)' "$TC"
run_mutant K5-gate-arm-without-capture "$H" '            if not callable(capture):
                raise ValueError(CAPTURE_REQUIRED)' '            pass' "$TH"
run_mutant K6-relative-evidence-root "$H" '    if not root.startswith("/") or root.startswith("//"):' '    if False:' "$TH"
run_mutant K7-second-evidence-root "$H" '    if (len(flags) != 1 or flags[0] + 1 >= len(argv)' '    if (len(flags) < 1 or flags[0] + 1 >= len(argv)' "$TH"
run_mutant K8-no-profile-no-capture "$H" '        if profile is None:
            raise ValueError(CAPTURE_REQUIRED)
        capture = profile.bind(task_id, run_id, evidence_root)' '        capture = profile.bind(task_id, run_id, evidence_root) if profile is not None else (lambda entry: None)' "$TH"

# The capture: this trial's folder, a stale copy never judged, a closed answer shape, no link.
run_mutant K9-capture-another-run-dir "$C" '        self.folder = os.path.join(evidence_root, run_id, *EVIDENCE_DIRS)' '        self.folder = os.path.join(evidence_root, task_id, *EVIDENCE_DIRS)' "$TC"
run_mutant K10-stale-copy-kept "$C" '        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise CaptureFault("STALE_COPY_NOT_REMOVED") from exc
        if os.path.lexists(self.path):
            raise CaptureFault("STALE_COPY_NOT_REMOVED")' '        pass' "$TC"
run_mutant K11-trial-check-dropped "$C" '                or entry.get("runId") != self.run_id):' '                or False):' "$TC"
run_mutant K12-answer-bytes-unchecked "$C" '        if not isinstance(data, bytes) or len(data) > PROFILE_LIMIT:' '        if False:' "$TC"
run_mutant K13-status-unchecked "$C" '        if not (isinstance(answer, tuple) and len(answer) == 2 and answer[0] in STATUSES):' '        if not (isinstance(answer, (tuple, list)) and len(answer) == 2):' "$TC"
run_mutant K14-link-in-evidence-path "$C" '            if os.path.islink(here) or not os.path.isdir(here):' '            if not os.path.isdir(here):' "$TC"
run_mutant K15-provider-fault-not-a-fault "$C" '            raise CaptureFault("GUEST_READ_FAILED") from exc' '            return "missing"' "$TC"

# The provider: host-side copy of this desktop's own file; fail closed on everything else.
run_mutant K16-copy-another-container "$F" '        code, data, err = self.docker_copy(["cp", "%s:%s" % (name, guest_path), "-"],' '        code, data, err = self.docker_copy(["cp", "%s:%s" % ("myco-fleet-trial-a", guest_path), "-"],' "$TC"
run_mutant K17-link-followed "$F" '            if not first.isreg():
                return "unreadable", None' '            if first.isdir():
                return "unreadable", None' "$TC"
run_mutant K18-two-members-accepted "$F" '            if len(members) != 1:' '            if False:' "$TC"
run_mutant K19-other-name-accepted "$F" '            if not members or members[0].name != name:' '            if not members:' "$TC"
run_mutant K20-oversized-member-accepted "$F" '            if first.size > limit:' '            if False:' "$TC"
run_mutant K21-oversized-copy-not-unreadable "$F" '        if data is None:
            # More archive than the limit allows: the guest file is over the limit.
            return "unreadable", None' '        pass' "$TC"
run_mutant K22-missing-without-running-check "$F" '                if running.strip() == "true":' '                if True:' "$TC"
run_mutant K23-unknown-docker-error-is-missing "$F" '            if COPY_MISSING.search(err or ""):' '            if True:' "$TC"
run_mutant K24-guest-path-unchecked "$F" '                or any(seg in (".", "..") for seg in guest_path.split("/"))):' '                and False):' "$TC"
# K25 and K26 target the round-2 runner (both pipes read together against one deadline, #1096
# N2): the same guarantees as round 1's patterns, an oversized copy killed and never read on.
run_mutant K25-runner-not-killed "$F" '        if over or timed_out:
            _kill_copy(proc)' '        if timed_out:
            _kill_copy(proc)' "$TC"
run_mutant K26-runner-reads-on-after-cut-off "$F" '        while selector.get_map() and not over:' '        while selector.get_map():' "$TC"

# The runner patch: the profile source is handed to the hook.
run_mutant K27-patch-drops-profile "$P" '+                            profile=MycoGuestProfile(env.provider.read_guest_file, env.path_to_vm, env.provider.desktop_call),
' '' "$TC"

# Round 2 (#1096 verdict 7327842518): the round-1 verifier's surviving mutants, and the
# non-blocking items fixed in round 2.
# B1: a write fault after the O_EXCL open is a harness fault, and leaves no temporary file.
run_mutant V5-write-fault-swallowed "$C" '            except OSError:
                pass
            raise CaptureFault("CAPTURE_WRITE_FAILED") from exc' '            except OSError:
                pass
            return' "$TC"
run_mutant V5b-temporary-file-left "$C" '                os.unlink(tmp)' '                pass' "$TC"
# B2: docker inspect failing after "missing" is a fault, never a running desktop.
run_mutant V10-inspect-failure-is-running "$F" '                running = self.docker(["inspect", "--format", "{{.State.Running}}", name])' '                try:
                    running = self.docker(["inspect", "--format", "{{.State.Running}}", name])
                except Exception:
                    running = "true"' "$TC"
# B3: the documented kill of a hung docker at COPY_TIMEOUT_S.
run_mutant V13-copy-timeout-never-fires "$F" '            if left <= 0:' '            if False:' "$TC"
run_mutant V13b-hung-docker-not-killed "$F" '        if over or timed_out:
            _kill_copy(proc)' '        if over:
            _kill_copy(proc)' "$TC"
# N2: after the kill, nothing waits on a pipe a child still holds open.
run_mutant N2-drain-stdout-after-kill "$F" '        proc.stdout.close()
        proc.stderr.close()' '        proc.stdout.read()
        proc.stdout.close()
        proc.stderr.close()' "$TC"
# N4: only the capture's own stale temporary files are removed.
run_mutant N4a-stale-temp-kept "$C" '                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]' '                         if False]' "$TC"
run_mutant N4b-stale-temp-link-removed "$C" '                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]' '                         if TEMP_FILE.fullmatch(e.name) and not e.is_dir(follow_symlinks=False)]' "$TC"
run_mutant N4c-foreign-name-removed "$C" '                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]' '                         if e.name.endswith(".tmp") and e.is_file(follow_symlinks=False)]' "$TC"
# N1: no "." or ".." segment in the evidence root, in the hook and in the capture.
run_mutant N1a-hook-dot-segment-accepted "$H" '    if any(seg in (".", "..") for seg in root.split("/")):' '    if False:' "$TH"
run_mutant N1b-capture-dot-segment-accepted "$C" '                and not any(seg in (".", "..") for seg in evidence_root.split("/"))' '                and True' "$TC"

# Round 3 (#1096 verdict 7330274647): the round-2 verifier's surviving mutants and nits.
# B5: the cut-off and the deadline kill docker's whole process group, not docker alone.
run_mutant W1-group-kill-dropped "$F" '        os.killpg(proc.pid, signal.SIGKILL)' '        pass' "$TC"
run_mutant W2-group-kill-signal-0 "$F" '        os.killpg(proc.pid, signal.SIGKILL)' '        os.killpg(proc.pid, 0)' "$TC"
# B6: both pipes are read to their own EOF; the first EOF never ends the read.
run_mutant W3b-read-stops-at-first-eof "$F" '        while selector.get_map() and not over:' '        while len(selector.get_map()) == 2 and not over:' "$TC"
# N-a: after both pipes close, the wait for docker is bounded by the same deadline.
run_mutant Na-wait-unbounded "$F" '            code = proc.wait(timeout=max(0.0, deadline - time.monotonic()))' '            code = proc.wait()' "$TC"
# N-b: a trailing newline is part of the name ("$" alone matches before it).
run_mutant Nb1-name-trailing-newline-plain "$C" '    return isinstance(value, str) and bool(NAME.fullmatch(value)) and value not in (".", "..")' '    return isinstance(value, str) and bool(NAME.match(value)) and value not in (".", "..")' "$TC"
run_mutant Nb2-temp-name-trailing-newline-removed "$C" '                         if TEMP_FILE.fullmatch(e.name) and e.is_file(follow_symlinks=False)]' '                         if TEMP_FILE.match(e.name) and e.is_file(follow_symlinks=False)]' "$TC"

# #1122: close LibreOffice cleanly, wait for it to exit, only then copy; a close that does not
# end it in time is a harness fault; Impress is reopened after a close.
run_mutant C1-capture-before-close "$C" '        closed = close_libreoffice(base)
        if closed == UNSAVED_CLOSE_TIMEOUT:
            return closed
        try:
            answer = self._read(self._vm_path, GUEST_PROFILE, PROFILE_LIMIT)
        except Exception as exc:  # noqa: BLE001 - any provider failure is a harness fault
            raise CaptureFault("GUEST_READ_FAILED") from exc' '        try:
            answer = self._read(self._vm_path, GUEST_PROFILE, PROFILE_LIMIT)
        except Exception as exc:  # noqa: BLE001 - any provider failure is a harness fault
            raise CaptureFault("GUEST_READ_FAILED") from exc
        closed = close_libreoffice(base)
        if closed == UNSAVED_CLOSE_TIMEOUT:
            return closed' "$TC" "expected false to be true"
run_mutant C2-no-wait-for-exit "$C" '        sleep(POLL_S)
        if not libreoffice_running(base):
            return True' '        return True' "$TC"
run_mutant C3-close-timeout-is-success "$C" '            raise CaptureFault("CLOSE_TIMEOUT")

' '            return True

' "$TC"
run_mutant C4-close-skipped "$C" '        closed = close_libreoffice(base)' '        closed = False' "$TC"
run_mutant C5-close-refusal-ignored "$C" '        if status != 200:
            raise CaptureFault("CLOSE_REQUEST_FAILED")' '        pass' "$TC"
run_mutant C6-missing-after-close-is-state-missing "$C" '                raise CaptureFault("PROFILE_MISSING_AFTER_CLOSE")' '                pass' "$TC"
run_mutant C7-no-reopen "$C" '        if closed:
            reopen_impress(base)' '        pass' "$TC"
run_mutant C8-reopen-timeout-ignored "$C" '            raise CaptureFault("REOPEN_TIMEOUT")' '            return' "$TC"
run_mutant C9-no-answer-is-an-answer "$C" '        if status == 0:
            raise CaptureFault("SERVER_UNREACHABLE")' '        pass' "$TC"
run_mutant C10-provider-answer-unchecked "$C" '        if not (isinstance(answer, tuple) and len(answer) == 2 and type(answer[0]) is int
                and isinstance(answer[1], bytes)):' '        if False:' "$TC"
run_mutant C11-provider-any-route "$F" '        if not isinstance(route, str) or route not in DESKTOP_ROUTES:' '        if False:' "$TC"
run_mutant C12-provider-call-unstarted "$F" '        if self.ports is None:
            raise FleetError("NOT_STARTED")
        if body == SAVE_PROMPT_REQUEST:' '        if body == SAVE_PROMPT_REQUEST:' "$TC"

# Round 2, B2: desktop_call sends exactly the four fixed calls and refuses any other body.
run_mutant B2a-provider-any-body "$F" '        if not desktop_call_allowed(route, body):' '        if not isinstance(body, dict):' "$TC"
run_mutant B2b-allowed-body-any-route "$F" '        route == allowed_route and seen == _canonical(allowed_body)' '        seen == _canonical(allowed_body)' "$TC"
run_mutant B2c-allowed-body-loose-equality "$F" '        route == allowed_route and seen == _canonical(allowed_body)' '        route == allowed_route and seen is not None and json.loads(seen) == allowed_body' "$TC"
run_mutant B2d-not-json-body-not-a-code "$F" '    except (TypeError, ValueError):
        return None' '    except ZeroDivisionError:
        return None' "$TC"
run_mutant B2e-capture-call-not-allowed "$F" '    ("/execute", {"command": ["wmctrl", "-l"], "shell": False}),' '    ("/execute", {"command": ["wmctrl", "-lx"], "shell": False}),' "$TC"
# Round 2, B4: the capture's own guards on the close and the reopen.
run_mutant G1-process-probe-failure-is-not-running "$C" '    if code != 0 or not rows or any(' '    if not rows or any(' "$TC"
run_mutant G1b-empty-process-probe-is-not-running "$C" '    if code != 0 or not rows or any(' '    if code != 0 or any(' "$TC" "processProbeEmptySuccess: expected null to be 'StateNotCaptured'"
# Round 3 (#1140): exit 1 with rows is invalid and only Z is an exited state.
run_mutant V6-exit-1-with-rows-is-not-running "$C" '    if code == 1 and not rows:' '    if code == 1:' "$TC" "processProbeExit1WithZombie: expected null to be 'StateNotCaptured'"
run_mutant V9-x-is-exited "$C" '    return any(row.split() != ["Z", "1"] for row in rows)' '    return any(row.split()[0] not in "ZX" or row.split()[1] != "1" for row in rows)' "$TC" "X: expected null to be 'StateNotCaptured'"
run_mutant V10-stopped-is-exited "$C" '    return any(row.split() != ["Z", "1"] for row in rows)' '    return any(row.split()[0] not in "ZTt" or row.split()[1] != "1" for row in rows)' "$TC" "T: expected null to be 'StateNotCaptured'"
run_mutant V11-only-s-is-live "$C" '    return any(row.split() != ["Z", "1"] for row in rows)' '    return any(row.split()[0] == "S" or row.split()[1] != "1" for row in rows)' "$TC" "D: expected null to be 'StateNotCaptured'"
run_mutant V12-leader-only-liveness "$C" '    return any(row.split() != ["Z", "1"] for row in rows)' '    return any(row.split()[0] != "Z" for row in rows)' "$TC" "live sibling: expected null to be 'StateNotCaptured'"
run_mutant G2-close-wait-unbounded-above "$C" '        if clock() >= deadline:
            try:
                if impress_save_prompt_open(base):' '        if clock() >= deadline + 6:
            try:
                if impress_save_prompt_open(base):' "$TC"
run_mutant G3-reopen-ignores-window "$C" '        if libreoffice_running(base) and impress_window_open(base):' '        if libreoffice_running(base):' "$TC"
# Round 2, N2: the default HTTP client bounds the whole answer, not each socket read.
run_mutant N2a-per-read-timeout-only "$F" '        timer.start()' '        pass' "$TC"
run_mutant N2b-expired-answer-returned "$F" '        if expired.is_set() or time.monotonic() > deadline:
            return 0, b""' '        pass' "$TC"
run_mutant N2c-error-status-body-returned "$F" '        if not 200 <= resp.status < 300:
            return resp.status, b""' '        pass' "$TC"
# #1128 N3 round 2: the save-prompt probe at the close deadline. $TC runs
# test/benchmark/osworld_close_outcome_check.py, which drives the probe through the real
# provider and runs the committed SAVE_PROMPT_SCRIPT against fake pyatspi trees.
run_mutant N3-B1-probe-failure-is-unsaved "$C" '            except CaptureFault as exc:
                raise CaptureFault("CLOSE_TIMEOUT") from exc' '            except CaptureFault as exc:
                return UNSAVED_CLOSE_TIMEOUT' "$TC"
run_mutant N3-probe-exit-code-ignored "$C" '    return code == 0 and output.strip() == "IMPRESS_SAVE_PROMPT"' '    return output.strip() == "IMPRESS_SAVE_PROMPT"' "$TC"
run_mutant N3-B2a-probe-any-frame "$F" '    if len(frames) != 1 or not frames[0].name.endswith(" - LibreOffice Impress"):' '    if False:' "$TC"
run_mutant N3-B2b-probe-modal-unchecked "$F" '        if (state.contains(a.STATE_MODAL) and state.contains(a.STATE_SHOWING)' '        if (state.contains(a.STATE_SHOWING)' "$TC"
run_mutant N3-B2c-probe-buttons-subset "$F" '                and buttons(window, 6) == {"save", "don'"'"'t save", "cancel"}):' '                and {"save", "don'"'"'t save", "cancel"} <= buttons(window, 6)):' "$TC"
run_mutant N3-B2d-probe-hidden-buttons-count "$F" '    if node.getRole() == a.ROLE_PUSH_BUTTON and node.getState().contains(a.STATE_SHOWING):' '    if node.getRole() == a.ROLE_PUSH_BUTTON:' "$TC"

after=$(git diff -- src scripts test | sha256sum)
if [ "$before" != "$after" ]; then
  echo "a mutant left a file modified"
  survived=1
fi
echo "$mutants mutants"
if [ "$survived" -ne 0 ]; then
  echo "MUTATION PROOF FAILED"
  exit 1
fi
echo "all mutants killed"
