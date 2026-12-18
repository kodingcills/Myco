#!/usr/bin/env bash
# Mutation proof for the R2 G1/G2 keeper wiring (#1308 open item 7): the R2-only runner patch,
# R2's staged module list and launch, R2's grader read of osworld-scored/manifest.json, the
# runner image's R2 checkout and entry point, and the driver's --r2. Applies each mutant to one
# guard, runs the tests that pin it (filtered by name, so a behavioural test must kill it, not a
# digest pin), expects a FAILURE, and restores the file. Exits 1 if any mutant survives, a
# pattern is stale, or any file is left modified.
#
#   bash scripts/r2-keeper-wiring-mutation-proof.sh
#
# Fakes only: no network, no OSWorld checkout, no container, no VM, no model, no paid API.
set -uo pipefail
cd "$(dirname "$0")/.."

survived=0
mutants=0
before=$(git diff -- src scripts test | sha256sum)
run_mutant() {
  local id="$1" file="$2" from="$3" to="$4" test="$5" filter="$6"
  mutants=$((mutants + 1))
  cp "$file" "$file.mutation-backup"
  if ! FROM="$from" TO="$to" pnpm exec tsx scripts/replace-once.ts "$file"; then
    echo "$id: PATTERN NOT FOUND in $file"
    survived=1
    mv "$file.mutation-backup" "$file"
    return
  fi
  local start=$SECONDS
  timeout 600 pnpm exec vitest run "$test" -t "$filter" >/dev/null 2>&1
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "$id: SURVIVED ($file)"
    survived=1
  elif [ "$status" -eq 124 ]; then
    echo "$id: SURVIVED: TIMED OUT, a kill by hang does not count ($file)"
    survived=1
  else
    echo "$id: killed in $((SECONDS - start))s by $test -t \"$filter\""
  fi
  mv "$file.mutation-backup" "$file"
}

P=src/benchmark/upstream/runner/run_multienv_claude.r2-keeper.patch
L=src/benchmark/upstream/launch.ts
CLI=scripts/r1-launch.ts
G=src/benchmark/upstream/r2-scored-grade.ts
E=src/benchmark/upstream/runner/entrypoint.sh
D=src/benchmark/upstream/runner/Dockerfile
DRV=scripts/r1-evidence-drive.sh
T=test/benchmark/r2-keeper-wiring.test.ts
TD=test/benchmark/r1-evidence-drive-linux-runner.test.ts

# The runner patch: the keeper not called, called after setup, not armed, given no digest.
run_mutant M1-keeper-not-called "$P" \
  '+                    example = myco_keeper.load_example(config_file, example, myco_pin_hf_assets)' \
  '+                    example = myco_pin_hf_assets(example)' "$T" "fake-env"
run_mutant M2-load-example-after-setup "$P" \
  '+                    example = myco_keeper.load_example(config_file, example, myco_pin_hf_assets)
                     task_prepared = example_id == SLIDE_PANE_TASK
                     if task_prepared:
                         prepare_slide_pane(env, example)
' \
  '                     task_prepared = example_id == SLIDE_PANE_TASK
                     if task_prepared:
                         prepare_slide_pane(env, example)
+                    example = myco_keeper.load_example(config_file, example, myco_pin_hf_assets)
' "$T" "fake-env"
run_mutant M3-keeper-not-armed "$P" \
  '+                    myco_keeper.arm(env)  # Myco R2 G1' \
  '+                    myco_keeper  # Myco R2 G1' "$T" "fake-env"
run_mutant M4-keeper-given-no-digest "$P" \
  'example_id, args.myco_r2_task_sha256)' 'example_id, None)' "$T" "fake-env"

# Staging: R1's list changed; R2's list without the keeper.
run_mutant M5-r1-list-changed "$CLI" \
  '  "src/osworld-route/myco_run_record.py",
];' \
  '  "src/osworld-route/myco_run_record.py",
  "src/benchmark/upstream/myco_r2_scored.py",
];' "$T" "R1 is untouched"
run_mutant M6-r2-list-without-keeper "$CLI" \
  '[...R1_ROUTE_MODULES, R2_KEEPER.repoPath]' '[...R1_ROUTE_MODULES]' "$T" "R2's staged list"

# The launcher: the keeper accepted in R1 mode; R1's runner accepted in R2 mode; the keeper not
# required; an unregistered task accepted; the wrong digest passed to the runner.
run_mutant M7-r1-launch-accepts-keeper "$L" \
  ': r2 && name === R2_KEEPER.name' ': name === R2_KEEPER.name' "$T" "an R1 launch"
run_mutant M8-r2-launch-any-runner "$L" \
  'if (runner === null || sha256Hex(runner) !== R2_PATCHED_AGENT_RUNNER_SHA256)' \
  'if (runner === null)' "$T" "an R2 launch refuses"
run_mutant M9-keeper-not-required "$L" \
  'if (r2 && !staged.has(R2_KEEPER.name)) throw new LaunchError("R2_KEEPER_NOT_STAGED");' \
  '' "$T" "an R2 launch refuses"
run_mutant M10-unregistered-task-accepted "$L" \
  'if (r2TaskSha256 === null) throw new LaunchError("R2_TASK_NOT_REGISTERED");' \
  'r2TaskSha256 ??= "0".repeat(64);' "$T" "an R2 launch refuses"
run_mutant M11-runner-gets-wrong-digest "$L" \
  'R2_RUNNER_TASK_SHA256_ARG, r2TaskSha256]' 'R2_RUNNER_TASK_SHA256_ARG, "0".repeat(64)]' \
  "$T" "an R2 launch stages"

# The grader: a missing manifest accepted; another run's stamp accepted; the manifest's own codes
# ignored; a kept file not re-hashed; another task digest accepted; evaluate not required.
run_mutant M12-grader-accepts-missing-manifest "$G" \
  'return { gradable: false, codes: [C.missing] };
  }' \
  'return { gradable: true, manifest: {} };
  }' "$T" "grader"
run_mutant M13-grader-ignores-stamp "$G" '    codes.add(C.stampMismatch);' '' "$T" "grader"
run_mutant M14-grader-ignores-manifest-codes "$G" \
  'const codes = new Set<string>(m.codes as string[]);' 'const codes = new Set<string>();' \
  "$T" "grader"
run_mutant M15-grader-trusts-kept-digest "$G" \
  'ok = lstatSync(p).isFile() && sha256Hex(readFileSync(p)) === sha256;' 'ok = true;' "$T" "grader"
run_mutant M16-grader-ignores-task-digest "$G" \
  '    tf.sha256BeforeRewrite !== expect.taskFileSha256 ||' '' "$T" "grader"
run_mutant M17-grader-ignores-evaluate "$G" \
  'if (m.evaluate !== "returned") codes.add(C.evaluateNotReturned);' '' "$T" "grader"

# The runner image and the driver: --r2 ignored; the R2 patch applied to R1's checkout; no --r2.
run_mutant M18-entrypoint-ignores-r2 "$E" '--r2) osworld=$OSWORLD_R2 ;;' '--r2) ;;' "$T" \
  "the entry point"
run_mutant M19-r2-patch-on-r1-checkout "$D" \
  'git -C /opt/osworld-r2 apply /tmp/r2/' 'git -C /opt/osworld apply /tmp/r2/' "$T" "the Dockerfile"
run_mutant M20-driver-no-r2 "$DRV" 'launch_args+=(--run-dir-premade --r2)' \
  'launch_args+=(--run-dir-premade)' "$TD" "normal end: a fresh dir"

# Round 2 (the round-1 verifier's survivors): the image's R2 import check without the keeper
# (V27); the grader not recursing into nested kept records (V12), allowing a `..` step (V4),
# following a symbolic link (V8); the registered digest read from a task listed twice (V14) or
# not checked as 64 hex (V15).
R2R=src/benchmark/upstream/r2-runner.ts
run_mutant M21-image-r2-import-check-without-keeper "$D" 'hf_asset_pin, myco_r2_scored"' \
  'hf_asset_pin"' "$T" "the Dockerfile's R2 import check"
run_mutant M22-grader-no-nested-kept-files "$G" \
  '    for (const x of Object.values(v)) if (isRecord(x) || Array.isArray(x)) keptFiles(x, out);' \
  '' "$T" "grader: re-hashes a kept file nested"
run_mutant M23-grader-allows-dotdot "$G" \
  'parts.every((p) => p !== "" && p !== "." && p !== "..")' \
  'parts.every((p) => p !== "" && p !== ".")' "$T" "grader: refuses a kept file named outside"
run_mutant M24-grader-follows-symlink "$G" 'ok = lstatSync(p).isFile() && sha256Hex' \
  'ok = sha256Hex' "$T" "grader: refuses a kept file that is a symbolic link"
run_mutant M25-task-listed-twice-accepted "$R2R" 'if (hits.length !== 1) return null;' \
  'if (hits.length < 1) return null;' "$T" "listed exactly once"
run_mutant M26-digest-not-checked-as-hex "$R2R" \
  'return typeof digest === "string" && SHA256.test(digest) ? digest : null;' \
  'return typeof digest === "string" ? digest : null;' "$T" "listed exactly once"

after=$(git diff -- src scripts test | sha256sum)
if [ "$before" != "$after" ]; then
  echo "FILES LEFT MODIFIED"
  survived=1
fi
echo "$mutants mutants, $([ "$survived" -eq 0 ] && echo 'all killed' || echo 'SOME SURVIVED')"
exit "$survived"
