# j-v1 run: runbook for the local VM owner (queued)

**Status: queued. Do not run.** No j-v1 trial may start until the lead gives GO for track J
(capability spec §4), the live-run rule allows it (j-v1 runs on fc-v1, a Myco-authored task
set), and both trial adapters below exist on `main`. Nothing in this file has been run.

This is what the real run needs on the VM side. The pack writer itself is
`src/actions/j-v1-pack.ts` (GitHub #670); its tests use simulated rows and local git fixtures
only.

## What the pack writer does

| Step | Function | Refuses with (codes only) |
|---|---|---|
| Check the frozen commit | `verifyJV1FrozenCommit(repoRoot, commit)` | `FROZEN_COMMIT_FORMAT`, `FROZEN_COMMIT_UNKNOWN`, `FROZEN_COMMIT_MAIN_REF_MISSING`, `FROZEN_COMMIT_NOT_ON_MAIN`, `FROZEN_COMMIT_NO_PREREG`, `PREREG_LOAD_REFUSED`, `PREREG_HASH_MISMATCH` |
| Create or resume the pack | `openJV1Pack({ dir, repoRoot, commit, simulated })` | the codes above, `PACK_HEADER_MISSING`, `PACK_HEADER_MISMATCH`, `PACK_TORN_LINE`, `PACK_NOT_SCHEDULE_PREFIX`, `PACK_LEDGER_MISMATCH`, `PACK_HALTED`, `PACK_FINALIZED`; halts with `TRIAL_INTERRUPTED` |
| Run the loop | `runJV1(pack, runTrial)` | halts with `TRIAL_RUNNER_THREW`, `ROW_NOT_SCHEDULED`, `ROW_INVALID`, `ROW_MODE_MISMATCH`, `ROW_NOT_STARTED`, `TRIAL_ALREADY_STARTED` or `ANALYSIS_REFUSED` |
| Finalize | `finalizeJV1Pack({ dir, repoRoot })` | `PACK_HALTED`, `PACK_FINALIZED`, `PACK_INCOMPLETE`, and every open and frozen-commit code |

The frozen commit's check derives both hashes from the repository: the hash of `prereg.json`
as committed at the commit (`git show`), and the hash of the pre-registration the loader
accepts from the working tree. The pack records the derived hash; no caller supplies one. The
commit must be an ancestor of `refs/remotes/origin/main`. Git runs for this check with an
allowlisted environment (no inherited `GIT_*` variable, an empty `HOME`, no system or global
config, no graft file) and with replace refs, the commit-graph file, hooks and fsmonitor off,
so neither your shell's environment nor replace refs or grafts in the repository change the
answer.

The pack directory holds `pack.json` (header), `rows.jsonl` (one canonical JSON row per line,
in schedule order), `attempts.jsonl` (the append-only attempt ledger: a `start` line written
before each trial runs, and a `halt` line when the pack halts), and, at most once each,
`halted.json` and `analysis.json`.

## Before the run

1. Take the VM lock (`scripts/vm-session.sh`). VM work is local and single-owner.
2. `git fetch origin`, check out the commit on `main` to run from, and confirm the working
   tree is clean. The frozen commit is the commit on `main` whose `prereg.json` is the one in
   your working tree (the commit that last changed
   `docs/product/capability-prereg/j-v1/prereg.json`).
3. Confirm the TIF-266 isolation test passes with J's tools (a j-v1 guardrail, checked before
   the run, not by the pack writer).
4. Have both trial adapters (see below). The pack writer does not run a trial itself.

## The two trial adapters `runTrial` needs

`runJV1` calls `runTrial(trial)` once per scheduled trial, in `jV1Schedule` order, and expects
one `myco.capability.j-v1.trial/1` row back for exactly that trial's `seq`, `taskId` and
`arm`.

- **`hcu+shell+J` (capability arm):** run the trial on the Ultra harness with the fast-path
  arm, then build the row with `jTrialFromFastPathRow` (`src/actions/j-v1-harness.ts`) from the
  `myco.capability.fast-path-row/1` row plus the harness's own counts.
- **`hcu+shell` (baseline arm):** its row adapter is a follow-up. It waits for the Ultra
  `hcu+shell` harness, and the per-trial step count it must record, to land on `main`.

Each trial runs from a cold reset, is graded by the independent grader on the captured
persisted bytes, and never calls the gate (j-v1 is gate-absent in both arms).

## Faults and halts

- A harness fault the harness can classify (for example an unrecorded route) is part of the
  row (`harnessFault`): it stays in the denominator and is never verified.
- A `runTrial` that throws halts the pack (`TRIAL_RUNNER_THREW`). So does a row that does not
  fit. A halted pack cannot be resumed or finalized: j-v1's retry budget is 0, so no trial is
  re-run. Take a halted pack to the lead; do not delete `halted.json` or edit `rows.jsonl`.
- A torn last line in `rows.jsonl` or `attempts.jsonl` (the process died mid-write) is
  refused on resume (`PACK_TORN_LINE`) and never repaired. Take it to the lead.
- **What a killed run looks like.** If the process dies while a trial runs (SIGKILL, OOM,
  host reboot, Ctrl-C), `attempts.jsonl` ends with a `start` line for a trial that has no row
  in `rows.jsonl`. The next `openJV1Pack` halts the pack with `TRIAL_INTERRUPTED` (it writes
  a `halt` line and `halted.json` naming that trial's `seq`) and throws. The attempt is kept
  in the ledger, it is not an outcome (no row is written for it), and it is never re-run as a
  first attempt. Take the pack to the lead. Deleting `halted.json` does not reopen the pack:
  the `halt` line in the ledger keeps it halted. Do not edit or delete `attempts.jsonl`
  (`PACK_LEDGER_MISMATCH`).

## After the run

1. `finalizeJV1Pack` re-checks the frozen commit and every row, runs the frozen `analyzeJV1`
   and writes `analysis.json` once.
2. The analysis is an experiment row, never R1 evidence (capability spec §3 item 4). A pack
   opened with `simulated: true` accepts only simulated rows; its `analysis.json` says
   `simulated: true` and is never evidence.
3. Once any j-v1 run data is committed, any change to the pre-registration must be a new
   `j-v2` file; `prereg.json` is never edited again (lead ruling 2026-11-29 01:28Z).
