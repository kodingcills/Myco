# Track I pre-registration, version 2 (structured state access, OSWorld Calc)

**Status: draft.** No trial has been run and none may run under this file: it lists five
pending lead rulings, its status is `draft`, and two of its grade pins are `PENDING`. Each of
those alone makes the analysis report `LEAD_RULING_PENDING` (exit 3) or refuse the pack.
Nothing here is a result. Refs #856, #626, #675, #682, #741, #671, #623.

`i-v1` (`../i-v1/`, task set fc-v1) is left untouched. It has no run data, so an in-place edit
would have been allowed, but a new file keeps the fc-v1 record. fc-v1 is Myco-authored and
cannot run live until the #671 audit keeps it; #675 ruling 4 repoints capability
pre-registrations to public-subset tasks where they exist, so i-v2 moves track I to OSWorld.

| File | What it is |
|---|---|
| `prereg.json` | The draft pre-registration (capability spec §3 item 1) |
| `prereg.sha256` | SHA-256 of `prereg.json`'s canonical JSON (sorted keys, no whitespace), the same rule as i-v1 |

## What it fixes

- **Task set:** the 47 `libreoffice_calc` ids of `osworld-office-v1` at OSWorld pin
  `0ad41bee`, listed in `taskSet.taskIds` and pinned by `taskIdsSha256`. The ids come from
  #741's branch (commit `a0bb77a9`, `tasks.jsonl` SHA-256 `ccb0ff27…`), which is not on main.
  The 46 feasible tasks are the bar's n. The 1 infeasible task, `2bd59342`, stands in for the
  invalid-target guardrail. k = 1.
- **Ground truth:** upstream `DesktopEnv.evaluate()`, read through #741's `r1-grade.ts`. A
  pass is a score of exactly 1.0. A **verified** task is a last action of `DONE` with a score
  of exactly 1.0.
- **Grade pins:** the OSWorld harness files at their #741 digests (`groundTruth.harness`).
  The C1 runner is #741's patched runner. The C1+I runner patch and the fleet image digest do
  not exist yet, so both are `PENDING`, and a `PENDING` pin refuses every pack.
- **Arms:** `C1` is #741's no-gate arm (OSWorld's `AnthropicAgent`, `observationType:
  "screenshot"`, `claude_computer_use`). `C1+I` is the same arm plus exactly the four
  `myco-state` tools (`state_list_sheets`, `state_read_range`, `state_document_status`,
  `state_ui_tree`). A pack records each arm's tool list. The analysis refuses it unless C1+I
  is C1's list plus exactly those four (`toolListParityProblems`). `hcu+shell+I` vs
  `hcu+shell` is a reported secondary, pending.
- **Bar:** capability spec §2 I as written (`capability-spec.md:230-238`), pinned by the
  section's SHA-256. (1) Exact one-sided McNemar, `C1+I` better than `C1` on verified, at
  least 5 discordant tasks, alpha 0.05. (2) Only then, the paired-bootstrap upper bound of
  steps per verified task, `C1+I`/`C1`, below 1.0 (10,000 resamples).
- **Power:** about 0.5 for a 15-point net gain at n of about 40 (spec §1.5 table: n 40,
  p10 0.20, p01 0.05, power 0.49). At n 46, "not shown" is not evidence of no effect.
- **Gate:** absent in both arms. **Retry budget** 0. **Model and step budget:** `null`
  until ruled.

## Lead ruling pending

1. The harness: OSWorld's own runner vs Ultra/Claude Code, and the $0-API rule.
2. The model and the budget.
3. n: add Writer through `state_text`, or WAA in phase 2.
4. How `myco-state` reaches the fleet's soffice: a UNO accept pipe, or an AT-SPI backend.
5. The asset licence (#682).

## Analysis

`npx tsx scripts/capability-i-v2-analysis.ts <pack.json>`, frozen by SHA-256 in
`analysis.files`. It runs the shared capability-analysis guard (#716) before any decision and
says "shown" only through `guardedVerdict`. It refuses, each with a code: any fc-v1 task id
(`FC_V1_TASK`); MOCK, smoke, plumbing or simulated rows (`MOCK_ROW`, `SIMULATED`); a harness
stamp whose digests differ from the pins, or a pin still `PENDING` (`GRADE_DIGEST_MISMATCH`,
`GRADE_PIN_PENDING`); a wrong grader version; a tool-list parity failure; a missing,
duplicated or foreign trial; steps outside the budget; a tool-output scan breach; more DONEs
on the infeasible task in C1+I than in C1; and a pack whose pre-registration hash is not this
one at its commit. While any ruling is pending or the status is not `frozen`, the status is
`LEAD_RULING_PENDING` (exit 3). Exit codes: 0 shown, 1 not shown, 2 could not run, 3 pending.

Tests: `test/state/i-v2-prereg.test.ts`, `test/state/i-v2-analysis.test.ts`; the freeze and
guard-adoption checks in `test/capability/`.

## Not done here (queued)

- A `myco-state` probe on the fleet needs a Linux fleet desktop (not the Windows VM), queued
  under the VM lock.
- Live trials also need GO, #741's (now #817's / #818's) parity check to pass, and the
  licence ruling. No live runs.
- Cross-checking `taskIds` against `osworld-office-v1`'s `tasks.jsonl` in a test waits for
  #818 to land on main.
