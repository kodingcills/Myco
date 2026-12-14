# Audit #1346: results that depended on a Cua Ctrl+S that never saved

Read-only audit for issue #1346 (ruling outer-20261213T2259Z-baseline-ctrls), 2026-12-14. It
uses committed evidence, committed code at the commit a run used, and the classification
comments on #1224 only. It made no new run, VM session or model call. It contains codes, counts
and paths only: no screen text, typed text or task text.

Purpose: decide whether any recorded C1, baseline or R1 result counted a Save sent through Cua
(`press_key` with a Save chord) that never landed as an agent outcome (CLAUDE.md §6).

## What changed since #1346 was filed

These facts are taken as given (#1224 comments for r7, r8 and r9):

- **C1 r7.** A foreground-escalated Ctrl+S was answered `delivered`, but Calc never saved. The
  run was recorded `AGENT_FAILED`.
- **C1 r8.** The same fault, on the same shape. #1348 turned it into `HARNESS_HALT`
  `guest-save-not-taken`. The guest read found the myco-agent `python.exe` console on screen over
  Calc.
- **C1 r9.** Halted `guest-foreground-unverified`, because the guest ran a stale myco-agent with no
  `foreground` op. #1351's raise-and-verify step never ran on the guest.
- **The mechanism.** Before #1351, a foreground escalation was sent with no check of which window
  held the foreground. A console started by the harness sat over Calc. A Save chord could
  therefore reach the console and not Calc, and still be answered `delivered`
  (#1351's diagnosis, points 3 and 4).

## The baseline arm ran under the same exposure

The r8 mechanism needs two things, and the C1 baseline sweep had both when it ran
arm-003 r6 (2026-11-24, code at `6e0e483`):

1. **The myco-agent console.** `scripts/c1-sweep.ts@6e0e483:144-149` starts
   `python.exe -m myco_agent` in Session 1 through `run-interactive.ps1` for every trial, before
   Calc is launched (`:216`). This is the same command the plan run uses
   (`src/baseline/c1-guest.ts:166-170` today).
2. **Unverified foreground escalation.** `src/baseline/c1.ts@6e0e483:264-271` repeats a refused
   background call with `delivery_mode: "foreground"` and classifies the answer. Nothing reads or
   raises the foreground first. Background `key_combo` on Calc's `SALFRAME` is always refused
   (`docs/research/experiments/c1-press-key-probe/RESULT.md:12`), so **every** baseline Save
   chord took this path.

The sweep's escalation is still unverified today: `src/baseline/c1-trial.ts:72` calls `connectC1`
with no foreground probe. #1351's PR body says so ("the C1 sweep, c1-trial … byte-for-byte
unchanged").

**What the record cannot show.** Whether a given baseline Ctrl+S reached Calc is not
recoverable from committed evidence:

- r6's committed extract has no per-action delivery records and no frames
  (`docs/research/experiments/c1-arm-003/r6/README.md`; `SAVE-DIALOG-LOOP.md:98`).
- On a row that ran out of steps, `c1-trial.ts` replaces the file read with `step-budget`
  (`c1-trial.ts@6e0e483` and today `src/baseline/c1-trial.ts:159-160`). So 29 of r6's 30 rows
  record no saved or unsaved state at all.
- The Keep Current Format prompt was live on that guest image. The r6 rows saved `.xlsx`
  (`SAVE-DIALOG-LOOP.md`), and the `WarnAlienFormat=false` profile only arrived with #1338 on
  2026-12-13, after r6. A Ctrl+S that reached Calc and was
  then cancelled by Escape fits the record equally well.

## Q1. Which recorded results needed a Save to land through Cua?

| Result | Where recorded | Rows that sent a Save chord through Cua | Needed it to verify? |
|---|---|---|---|
| C1 baseline arm-001 (spike) | `docs/research/experiments/c1-arm-001/spike-trial-0.json` | 0 (`press_key` count 0) | yes, but never sent |
| C1 baseline arm-002 | `docs/research/experiments/c1-arm-002/FINAL.md:42` | 0 of 30 (`press_key calls` 0) | yes, but never sent |
| C1 baseline arm-003d r2 (VOID) | `docs/research/experiments/c1-arm-003/r2-void/2.json` (`transcript.deliveries`) | 1 of 5 (trial 2) | yes |
| **C1 baseline arm-003 r6** (M1 row 7) | `docs/research/experiments/c1-arm-003/r6/ledger-extract.json`, `rows[].ctrlS` | **27 of 30** (indexes 0–12, 14–20, 22, 24–29; 204 Ctrl+S in all) | **yes** |
| C1 plan run c1-live-001-r3 | #1224 comment 7667091885 | Save chords counted by the policy (2 sent, the 3rd denied) | yes |
| C1 plan run c1-live-001-r5 | #1224 comment 7669925927 | the same shape as r3 | yes |
| C1 plan run c1-live-001-r6 | #1224 comment 7674994517 | the same shape; Meta+S not ruled out | yes |
| **C1 plan run c1-live-001-r7** | #1224 comment 7680740935 | **actionSeq 5 and 8**, Ctrl+S, foreground, escalated | **yes** |
| C1 plan runs r8, r9 | #1224 comments 7689334658, 7697722240 | r8: 1; r9: 0 sent (guard) | already `HARNESS_HALT` |
| C1 plan runs r1, r2, r4 | #1224 comments 7662724646, 7669394732 | none (void before or without a Save) | n/a |
| R1, `m2-r1-measured-v7` | `docs/research/experiments/m2-r1-measured-v7/rows.jsonl` | 0: no Cua anywhere (Q4) | no |
| `hcu+shell` arm, HCU R1 pilot | `docs/research/m2-hcu-shell-arm.md:3`, `docs/benchmark/pilot-runbook.md:3` | no recorded rows ("Not run"; "wired, not launched") | n/a |

The r6 rows that sent no Save are 13 and 21 (no typed value, no key) and 23 (`modified` after 3
actions, `pressKey` 0) (`ledger-extract.json`, rows at lines 441, 689 and 753).

## Q2. How did they end, and did the save land?

**Not verified, with the save not landing (or not observable):**

- **arm-003 r6: 27 rows**, all `refuted / step-budget`. The file state is unrecorded (see above).
  There are 204 Ctrl+S and 204 Escape across them (`rows[].ctrlS`, `rows[].escape`). Thirteen
  rows have more Ctrl+S than Escape (indexes 2, 4, 6, 7, 12, 15, 16, 18, 19, 20, 22, 27, 28), so
  in those rows at least one Ctrl+S was not followed by an Escape.
- **arm-003d r2 trial 2**: Ctrl+S at step 3 answered `delivered`, `foreground`, `escalated: true`
  (`r2-void/2.json`, `transcript.deliveries[2]`). The row is `refuted / modified`: Calc still
  flagged the document unsaved (`c1-arm-003d/RESULTS-5-ROWS.md:23-27`). That is r7's exact answer
  class. The only Ctrl+S known to have reached Calc (the probe) was answered differently: a
  2000 ms stall, `tool_invocation_failed` (`c1-press-key-probe/RESULT.md:35-50`).
- **C1 r7**: `AGENT_FAILED`. Two Ctrl+S `delivered`, `documentModified` true after each, copy
  byte-identical to the seed (sha256 `9c3d1dd5…`), no dialog. The run ended when the policy
  denied a third Save (`POLICY_DESTRUCTIVE_LIMIT`).
- **C1 r3, r5, r6**: `AGENT_FAILED`, also on a third Save denied. r5 and r6 had the copy
  byte-identical to the seed with the staging mtime. r3 had no guest read. None has a per-action
  delivery record (#1341's guest log arrived at r7).

**Verified:** none. No recorded C1 or baseline row reached `verified` through a Cua Save.

- The Myco arm that row 7 pairs with (`m1-013-sweep-v3`) is not a Cua path. Its Save is a guest
  helper that raises Calc by handle, checks the raise, then sends the chord and answers the format
  prompt (`src/win/calc-adapter.ts:225-240`, today's code; v3's executed commit is not pinned,
  `docs/research/experiments/m1-013-sweep-v3/COMMIT`). Its 29 `verified` rows were graded on an
  independent persisted read (`trials.jsonl`, `status`).
- On R1, the file is written by OSWorld's own postconfig on 107 of 117 tasks (Q4).

## Q3. Did a published number count such rows?

Yes: M1 row 7 counts all 27 r6 Save rows as baseline failures.

| Claim | Location |
|---|---|
| Baseline 0/30 verified; b = 29, c = 0, p = 3.7e-9; the 27 rows' cause given as the save-dialog loop | `docs/m1-scorecard.md:17` (row 7), `:169-170` (row 7 slots) |
| "The baseline agent's dominant failure … failing to commit the save" | `docs/m1-scorecard.md:296-318` |
| "Verdict: genuine agent failure on the save dialog. The 9 rows stand." | `docs/research/experiments/c1-arm-003d/SAVE-DIALOG-LOOP.md:94` |
| Myco 29/30 vs baseline 0/30, p = 3.73e-9 | `README.md:182` |
| The same figures | `CHANGELOG.md:113` (historical release note) |

Not affected:

- **The M2 scorecard.** R1 cites only `m2-r1-measured-v7`, an OSWorld Linux run with no Cua
  (`docs/m2-scorecard.md:16`). R2 to R8 are PENDING.
- **`scripts/m2-hcu-shell-cost.ts`.** It uses r6 as a per-call cost base (`:59-66`), which does
  not depend on whether a Save landed.
- **arm-002.** It is not counted as row 7 evidence (`docs/m1-scorecard.md:162-165`).
- **arm-003d r2.** Its 5 rows are VOID and counted nowhere (`r2-void/README.md`).
- **The C1 plan runs r3 to r9.** No scorecard row or demo page counts them; they are recorded only
  in #1224's comments.

## Q4. Is R1's path different and unaffected?

**Yes, and it is not HCU.** The recorded R1 result (`m2-r1-measured-v7`, 349 rows, all
`osworld-office-v1`) ran on OSWorld's Linux desktop.

- **The action layer.** `claude_computer_use` actions become `pyautogui` code run by OSWorld's
  `PythonController` (`docs/benchmark/upstream/r1-public-prereg-v7.json:221-223`). A key chord
  is `pyautogui.hotkey(...)` (`src/osworld-route/myco_claude_code_agent.py:253`) on Xvfb.
  There is no Cua, no Windows guest, no foreground escalation and no myco-agent console.
- **The save the grader reads.** On 107 of 117 tasks OSWorld's own postconfig saves the open
  document after the episode (`r1-public-prereg-v7.json:291`;
  `docs/benchmark/upstream/requirements.md:26`: activate the window, Ctrl+S, sleep). The other
  10 have no document to save. So an R1 grade never hinges on the agent's Save landing.
- **The format prompt is off.** The fleet profile sets `WarnAlienFormat=false`
  (`src/benchmark/upstream/fleet/registrymodifications.xcu:2-8`), copied into the image
  (`src/benchmark/upstream/fleet/Dockerfile:141`).

The HCU path (the `hcu+shell` arm and the fc-v1 R1 pilot) sends a chord as one HCU keypress
with no escalation (`src/baseline/hcu-shell/hcu-gui.ts:158-160`). It has **no recorded result**,
so nothing in the record depends on it. Whether an HCU chord can be lost in the same way is
unmeasured. The pilot deploys the myco-agent and its scheduled task after every reset
(`pilot-runbook.md:21-24`), so the same console may be on screen, and nothing verifies the
foreground at the chord. That is a risk to check before the first HCU run, not a defect in any
recorded result.

## Q5. Classification and proposed corrections

| # | Claim | Class | Why | Smallest correction |
|---|---|---|---|---|
| A | **C1 r7 `AGENT_FAILED`** (#1224 comment 7680740935) | **wrong** | Its record is r8's halt shape exactly: Ctrl+S `delivered` in the foreground, `documentModified` still true, copy the seed. #1348's rule halts r7's replayed record as a harness fault at actionSeq 5 (`test/planner/c1-guest.test.ts:2244`). The `AGENT_FAILED` end (third Save denied) follows from two Saves the harness lost. §6: a harness fault is never an agent outcome. | **Proposal only (rule A):** the coordinator posts a reclassification note on #1224: r7 is `HARNESS` (a lost foreground Save, #1350), void as an agent sample. No file in this repo records r7, so nothing here is edited. |
| B | **M1 row 7: baseline 0/30, b = 29, p = 3.7e-9, the 27 Save rows' cause given as agent failure** (`docs/m1-scorecard.md:17`, `:169-170`, `:296-318`; `README.md:182`; `SAVE-DIALOG-LOOP.md:94`) | **under-explained** | The 27 rows ran under the r8 exposure (above), but the record cannot show a Save was lost. The format prompt was live, 61 of 76 Ctrl+S in the 9 diagnosed rows were followed at once by Escape (`docs/m1-scorecard.md:314`), and step-budget rows keep no file state. Not shown wrong. But the "genuine agent failure" verdict rested on the edit landing and on key sequences. That reasoning cannot tell a Ctrl+S cancelled at a prompt from one that never reached Calc. | **Note made in this PR:** `docs/research/experiments/c1-arm-003/r6/NOTE-1346.md`. **Proposed for the coordinator** (a recorded-claim edit, so not made here): one line in row 7's Limits cell pointing to that note. **Sensitivity:** if the 27 rows were harness faults and omitted, 3 pairs remain (indexes 13, 21 and 23; Myco verified on all three, `m1-013-sweep-v3/trials.jsonl`): b = 3, c = 0, two-sided p = 0.25, far short of the row's 30-trial design. |
| C | C1 r3, r5, r6 `AGENT_FAILED` (#1224) | under-explained | Same exposure, and saves never landed (r5, r6: copy the seed). But there is no per-action delivery record, the format prompt was live in r3 and r5, and r6 may have sent Meta+S. | **Proposal only:** a note on #1224 that r3, r5 and r6 are unconfirmed as agent outcomes, the r7 to r9 mechanism being a candidate cause. |
| D | arm-003d r2 trial 2 `refuted / modified` | under-explained | r7's exact answer class. Already VOID for an unrelated cause (#340 truncation). | None needed. This audit records the second cause. |
| E | arm-001, arm-002, R1 v7, `m2-hcu-shell-cost.ts` | not affected | No Cua Save was sent, or not a Cua path, or the figure does not depend on a Save. | none |

No pre-registration is edited. No result is reclassified in a committed file.

## Facts for the coordinator (code, not fixed here)

1. **The baseline sweep still escalates blind.** `src/baseline/c1-trial.ts:72` calls `connectC1`
   with no foreground probe. The sweep's prepare still starts the myco-agent console
   (`scripts/c1-sweep-prepare.ts:111`). #1348's save check lives only in the plan run
   (`src/planner/c1-desktop.ts`). So a new C1 baseline arm would repeat r6's exposure, and a lost
   Save would again score `refuted`.
2. **A budget row discards the file read.** `src/baseline/c1-trial.ts:159-160` replaces the judge's
   observation with `step-budget`. A row that saved, or that never saved, records the same thing,
   so a lost-Save fault on a budget row is invisible.

## Follow-up that would settle B without a run

r6's full ledger (`~/Projects/myco-runs/c1-r6/accounting.json`, sha256 `50f337ce…3d63d0`, on the
coordinator Mac) holds each row's transcript with `deliveries`, as `r2-void/2.json` shows for
r2. A read-only tally of the 204 Ctrl+S by answer class would separate the two cases.
`delivered-stalled`, the probe's class when the key reached Calc, would support the dialog
reading. `delivered`, r7's and r8's class when the key was lost, would support a harness fault.
