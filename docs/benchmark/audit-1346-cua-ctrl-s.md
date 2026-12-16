# Audit #1346: results that depended on a Cua Ctrl+S that never saved

Read-only audit for issue #1346 (ruling outer-20261213T2259Z-baseline-ctrls), 2026-12-14,
revised 2026-12-15 after #1357's round-1 findings (ruling outer-20261215T1813Z-resume) and
#1362's round-1 and round-2 findings. It uses
committed evidence, committed code, and the classification comments on #1224 and issue #1359
only. Code is cited at the commit a run used where that commit is pinned; where it is not, at the
commit that published the run, with the range over which the cited lines are unchanged. It made
no new run, VM session or model call. It contains codes, counts and paths only: no screen text,
typed text or task text.

Purpose: decide whether any recorded C1, baseline or R1 result counted a Save sent through Cua
(`press_key` with a Save chord) that never landed as an agent outcome (CLAUDE.md §6).

## What changed since #1346 was filed

These facts are taken as given (#1224 comments for r7, r8, r9 and r10; issue #1359):

- **C1 r7.** A foreground-escalated Ctrl+S was answered `delivered`, but Calc never saved. The
  run was recorded `AGENT_FAILED`. #1224 calls it "a Track V setup fault" and keeps the record
  (comment 7680740935).
- **C1 r8.** The same fault, on the same shape. #1348 turned it into `HARNESS_HALT`
  `guest-save-not-taken`. The guest read found a LibreOffice `python.exe` console window on
  screen over Calc (comment 7689334658).
- **C1 r9.** Halted `guest-foreground-unverified`, because the guest ran a stale myco-agent with no
  `foreground` op. #1351's raise-and-verify step never ran on the guest (comment 7697722240).
- **C1 r10.** `HARNESS_HALT` `guest-save-not-taken` again (comment 7715041177; #1359,
  "Evidence"). The Ctrl+S was refused in the background, escalated to the foreground and answered
  `delivered`. The foreground was **verified as Calc's own frame** at the chord and after
  (`verified: true`, `atChord` and `after` both `calc-frame`), and the Save was not taken
  (`saveTaken: false`).
- **The cause is open.** r8 named a wrong-window mechanism (H3: the chord went to the console
  over Calc) as "the leading hypothesis" only. It was never shown, and r10 rules it out (#1359,
  "What this rules out"), together with a stale agent, a Meta chord and an edit that never reached
  the cell. #1359's open hypotheses are H4 (the foreground path drops the Ctrl modifier) and H5
  (Calc ignores an injected Ctrl+S in cell-edit mode or before an idle tick). PR #1361 (open,
  under verification) adds a verify-or-halt check on the modifier and key-level evidence for r11.
  It decides neither yet.

So what the record shows is this: in r7, r8 and r10, a Cua foreground-escalated Ctrl+S was
answered `delivered` and Calc did not save. Why is not known.

## The baseline arm used the same Cua path

The shared exposure is the Cua foreground `key_combo` path itself. The C1 baseline sweep sent
every one of its Save chords down that path.

**r6's executed commit is not pinned.** Neither the extract nor its README records it: the
extract's `identity` has no commit field (`docs/research/experiments/c1-arm-003/r6/ledger-extract.json`,
`identity`), and `r6/README.md` names none.
r6 completed on 2026-11-24 (`docs/m1-scorecard.md:290`), and its extract was published in
`811dd5d` (2026-11-24T13:57:28Z). The code below is cited at `811dd5d`.

- **The escalation.** `src/baseline/c1.ts@811dd5d:264-271` repeats a refused background call with
  `delivery_mode: "foreground"` and returns it `escalated: true`. Background `key_combo` on Calc's
  `SALFRAME` is always refused (`docs/research/experiments/c1-press-key-probe/RESULT.md:12`), so
  **every** baseline Save chord that Cua accepted went through this foreground path. Nothing reads
  or raises the foreground first. That no longer matters to the conclusion: r10 shows the chord is
  answered `delivered` and not saved even with the foreground verified on Calc.
- **When it was in place.** `c1.ts` last changed before `811dd5d` in `28a90419` (#330,
  2026-11-23T19:23Z), and is unchanged from there through `6e0e483`. The foreground escalation
  itself dates from `859ef740` (#327). The ledger's `acceptances[].fromTrial`, which the extract
  carries, is written only by sweep code from `1fdbcd2f` (2026-11-24T06:15Z) on. From `1fdbcd2f`
  through `6e0e483`, `c1.ts` and `c1-trial.ts` are unchanged, and `scripts/c1-sweep.ts` changes
  only in argument parsing and key loading.
- **The console, for completeness.** The sweep also started `python.exe -m myco_agent` in Session 1
  through `run-interactive.ps1` for every trial, before Calc was launched
  (`scripts/c1-sweep.ts@811dd5d:143-148`; Calc at `:215-216`). This is the same command the plan
  run uses (`src/baseline/c1-guest.ts:166-170` today). It is not the shared cause: r10 had that
  console on screen with the foreground verified on Calc, and the Save still was not taken.

The sweep's escalation is still unverified today: `src/baseline/c1-trial.ts:72` calls `connectC1`
with no foreground probe. #1351's PR body says so ("the C1 sweep, c1-trial … byte-for-byte
unchanged").

**What the record cannot show.** Whether a given baseline Ctrl+S was taken by Calc is not
recoverable from committed evidence:

- r6's committed extract "leaves out transcripts" (`docs/research/experiments/c1-arm-003/r6/README.md:5`),
  so it has no per-action delivery records and no frames (`ledger-extract.json`, `rows[]` keys;
  `SAVE-DIALOG-LOOP.md:98`).
- On a row that ran out of steps, `c1-trial.ts` replaces the file read with `step-budget`
  (`src/baseline/c1-trial.ts@811dd5d:145`, and today `src/baseline/c1-trial.ts:159-160`). So 29
  of r6's 30 rows record no saved or unsaved state at all.
- The Keep Current Format prompt was live on that guest image. The r6 rows saved `.xlsx`
  (`SAVE-DIALOG-LOOP.md`), and the `WarnAlienFormat=false` profile only arrived with #1338 on
  2026-12-13, after r6. A Ctrl+S that reached Calc and was then cancelled by Escape fits the
  record equally well.

## Q1. Which recorded results needed a Save to land through Cua?

| Result | Where recorded | Rows that sent a Save chord through Cua | Needed it to verify? |
|---|---|---|---|
| C1 baseline arm-001 (spike) | `docs/research/experiments/c1-arm-001/spike-trial-0.json` | 0 (`press_key` count 0) | yes, but never sent |
| C1 baseline arm-002 | `docs/research/experiments/c1-arm-002/FINAL.md:42` | 0 of 30 (`press_key calls` 0) | yes, but never sent |
| C1 baseline arm-003d r2 (VOID) | `docs/research/experiments/c1-arm-003/r2-void/2.json` (`transcript.deliveries`) | 1 of 5 (trial 2) | yes |
| **C1 baseline arm-003 r6** (M1 row 7) | `docs/research/experiments/c1-arm-003/r6/ledger-extract.json`, `rows[].ctrlS` | **27 of 30** (indexes 0–12, 14–20, 22, 24–29; 204 Ctrl+S in all) | **yes** |
| C1 plan run c1-live-001-r3 | #1224 comment 7667091885; committed text in the Q3 list | Save chords counted by the policy (2 sent, the 3rd denied); Meta+S not ruled out | yes |
| **C1 plan run c1-live-001-r5** | #1224 comments 7669925927, 7670470668; committed text in the Q3 list | the same shape as r3; Meta+S not ruled out | **yes** |
| **C1 plan run c1-live-001-r6** | #1224 comment 7674994517; committed text in the Q3 list | the same shape; Meta+S not ruled out | **yes** |
| **C1 plan run c1-live-001-r7** | #1224 comment 7680740935; committed text in the Q3 list | **actionSeq 5 and 8**, Ctrl+S, foreground, escalated | **yes** |
| C1 plan runs r8, r9, r10 | #1224 comments 7689334658, 7697722240, 7715041177 | r8: 1; r9: 0 sent (guard); r10: 1 (foreground verified on Calc) | already `HARNESS_HALT` |
| C1 plan runs r1, r2, r4 | #1224 comments 7662724646, 7669394732 | none (void before or without a Save) | n/a |
| R1, `m2-r1-measured-v7` | `docs/research/experiments/m2-r1-measured-v7/rows.jsonl` | 0: no Cua anywhere (Q4) | no |
| `hcu+shell` arm, HCU R1 pilot | `docs/research/m2-hcu-shell-arm.md:3`, `docs/benchmark/pilot-runbook.md:3` | no recorded rows ("Not run"; "wired, not launched") | n/a |

The r6 rows that sent no Save are 13 and 21 (no typed value, no key) and 23 (`modified` after 3
actions, `pressKey` 0) (`ledger-extract.json`, rows at lines 441, 689 and 753).

r3, r5 and r6 all ran before #1341 mapped the Meta modifier to Ctrl, so a Meta+S sent as a
Windows-key chord is possible in each (`src/planner/c1-desktop.ts:53`, "#1224 runs
c1-live-001-r3, r5, r6"). r7 and r10 rule it out only for those runs.

## Q2. How did they end, and did the save land?

**Not verified, with the save not landing (or not observable):**

- **arm-003 r6: 27 rows**, all `refuted / step-budget`. The file state is unrecorded (see above).
  There are 204 Ctrl+S and 204 Escape across them (`rows[].ctrlS`, `rows[].escape`). Thirteen
  rows have more Ctrl+S than Escape (indexes 2, 4, 6, 7, 12, 15, 16, 18, 19, 20, 22, 27, 28), so
  in those rows at least one Ctrl+S was not followed by an Escape.
- **arm-003d r2 trial 2**: Ctrl+S at step 3 answered `delivered`, `foreground`, `escalated: true`
  (`r2-void/2.json`, `transcript.deliveries[2]`). The row is `refuted / modified`: Calc still
  flagged the document unsaved (`c1-arm-003d/RESULTS-5-ROWS.md:23-27`). That is the answer class
  of r7, r8 and r10. The probe's Ctrl+S, which reached Calc and opened Save As, was answered
  differently: a 2000 ms stall, `tool_invocation_failed` (`c1-press-key-probe/RESULT.md:35-50`;
  `src/baseline/c1.ts:166-168` calls it "the only foreground Ctrl+S ever seen to reach Calc").
- **C1 r7**: `AGENT_FAILED`. Two Ctrl+S `delivered`, `documentModified` true after each, copy
  byte-identical to the seed (sha256 `9c3d1dd5…`), no dialog. The run ended when the policy
  denied a third Save (`POLICY_DESTRUCTIVE_LIMIT`).
- **C1 r5 and r6**: `AGENT_FAILED`, also on a third Save denied, with the copy byte-identical to
  the seed and the staging mtime. #1224 ruled **both setup faults** and kept both records:
  - r5: "case (a), no Save ever landed" (ruling outer-20261213T1018Z-r5-copy, comment
    7670470668); `docs/planner/plan-run.md:1294-1296`: "The outer loop ruled that a set-up
    defect".
  - r6: "case 3, a setup fault" (ruling outer-20261213T1518Z-r6-result, comment 7674994517),
    which also says "r3, r5 and r6 stand as recorded".
- **C1 r3**: `AGENT_FAILED` on a third Save denied, with no guest read. It was first ruled "case
  (b) … a valid AGENT_FAILED" (comment 7667125284). The next ruling found the third Save "can't
  be classified from the recorded traces" (ruling outer-20261213T1001Z-c1-r6, comment
  7670190979). It has no setup-fault ruling.
- r3, r5 and r6 ran before #1341, whose guest log is the plan run's per-action delivery record
  (`docs/planner/plan-run.md:657`); r7 is the first run with it.

**Verified:** none. Of the rows in Q1, none reached `verified` through a Cua Save.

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
| Myco-only 29 vs baseline-only 0, p = 3.73e-9 (the row 7 check line) | `docs/m1-scorecard.md:29` |
| r6 is the run row 7 compares with Myco's arm | `docs/m1-scorecard.md:281` |
| "The baseline agent's dominant failure … failing to commit the save" | `docs/m1-scorecard.md:296-318` |
| "Verdict: genuine agent failure on the save dialog. The 9 rows stand." | `docs/research/experiments/c1-arm-003d/SAVE-DIALOG-LOOP.md:94` |
| The extract's fields "carry the save-dialog split in row 7" | `docs/research/experiments/c1-arm-003/r6/README.md:8` (beside `NOTE-1346.md`) |
| Myco 29/30 vs baseline 0/30, p = 3.73e-9 | `README.md:182` |
| The same figures | `CHANGELOG.md:113` (historical release note) |

Not affected:

- **The M2 scorecard.** R1 cites only `m2-r1-measured-v7`, an OSWorld Linux run with no Cua
  (`docs/m2-scorecard.md:16`). R2 to R8 are PENDING.
- **`scripts/m2-hcu-shell-cost.ts`, per call.** It uses r6 as a cost base (`:59-66`). The
  per-call cost does not depend on whether a Save landed. Its per-trial and 30-trial figures do in
  part: they use r6's calls per trial (874 planner calls over 30 trials, counted as steps plus one
  per row that ended on a claim or `planner-no-action`, `:59-63`; not the extract's `actions`
  sum, which is 873), which the 29 step-budget rows drive (`docs/research/m2-hcu-shell-arm.md:228-232`). Those figures are a cost estimate, not a
  result, and if anything they err high.
- **arm-002.** It is not counted as row 7 evidence (`docs/m1-scorecard.md:162-165`).
- **arm-003d r2.** Its 5 rows are VOID and counted nowhere (`r2-void/README.md`).
- **The C1 plan runs r3 to r10.** Their outcomes are recorded in #1224's comments, and committed
  text states several of them (the list below). None of the listed lines is a scorecard row, a
  demo or result page, or a published number.

**Committed text that records a C1 plan-run outcome or Save fact (r3 to r10).** Found with the
repo-wide search below, over `docs`, `src`, `test`, `scripts` and the root `*.md` files, this
audit excluded, each hit then read in context:

```
git grep -n -E 'c1-live-001-r[0-9]+|\br(3|5|6|7|8|9|10)\b.*(AGENT_FAILED|Save|save)' -- docs src test scripts ':!docs/benchmark/audit-1346-cua-ctrl-s.md'
git grep -n -E '\b(r3|r5|r6|r7|r8|r9|r10)\b.*(AGENT_FAILED|HARNESS_HALT|ALL_VERIFIED|ended|denied|set-?up (fault|defect)|guest-save-not-taken|guest-foreground-unverified|halted)|(AGENT_FAILED|HARNESS_HALT).*\b(r3|r5|r6|r7|r8|r9|r10)\b' -- docs src test scripts '*.md' ':!docs/benchmark/audit-1346-cua-ctrl-s.md'
git grep -n 'c1-live-001' -- ':!docs' ':!src' ':!test' ':!scripts'
```

The third returns nothing.

Design text (`docs/planner/plan-run.md`):
- `:1294-1296`: r3 and r5 "ended `AGENT_FAILED` on a third Save chord"; r5's copy the seed; the
  ruling that it was a set-up defect (outer-20261213T1018Z-r5-copy). It does not say that r5's
  `AGENT_FAILED` is void as an agent sample, and it puts r3 beside r5 with no ruling of r3's own.
- `:733-736`: r7's Ctrl+S `delivered`, and Calc never saved (the reason for the save check). It
  does not state r7's end.
- `:696-698`: r8's Save "reported delivered, and Calc never saw it", with the console over Calc
  (Facts for the coordinator, item 3).
- `:1151-1152`: r9 halted `guest-foreground-unverified`.

Code comments:
- `src/planner/c1-guest.ts:106-109`: r3 and r5; r5's copy the seed after three Save chords; the
  ruling.
- `src/planner/c1-desktop.ts:89-91`: r7's foreground Ctrl+S delivered, and Calc never saved.
  `:99-100`: r8's foreground Ctrl+S went to the console.
- `src/baseline/c1.ts:165-166`: r7's foreground Ctrl+S `delivered` and did not save. `:479-481`:
  r8's Save went to a console over Calc, and Calc never saw it.
- `src/baseline/agent-manifest.ts:4-6`: r9 ran the snapshot's stale myco-agent.

Test rationale:
- `test/planner/c1-guest.test.ts:1482-1489`: r3 and r5; r5's copy the seed after three Save
  chords; the ruling, "case (a), a set-up defect". `:1625` replays r5 (the third Save denied).
  `:1776` calls the unanswered prompt "r5's fault" and halts it as a set-up fault.
- `test/planner/c1-guest.test.ts:1903-1909`: "r3, r5 and r6 each ended with the third Save chord
  denied by the save budget", the copy never written, and in r6 no Keep Current Format prompt on
  screen. `:1940`: "The record r3, r5 and r6 share: every action allowed, then the third Save
  denied." `:1936` replays r6 (the third Save denied). `:1943`: "Unlike r6 (and main) … the
  copy is written."
- `test/planner/c1-guest.test.ts:2239-2240`: r7's per-action record, ending on a third Save the
  budget denied. `:2244`: r7 replayed halts `HARNESS_HALT` `guest-save-not-taken` ("main: it goes
  on to AGENT_FAILED, as r7").
- `test/planner/c1-guest.test.ts:228-230`: r8's guest read (the console over Calc). `:2524`: r8
  replayed ("main: HARNESS_HALT guest-save-not-taken"). `:2548`: r8's window list at the Save.
- `test/planner/fake-c1-calc.ts:13-14`: r5's copy, byte-identical to the seed after three Save
  chords.

The two searches return 88 distinct lines. Each of the rest was read, and falls in one of three
groups:
- **A run named only as the reason for a change or a test's set-up, with no outcome:**
  `src/planner/c1-guest.ts:24`, `:154`, `:249`, `:439`, `:464`; `src/planner/c1-desktop.ts:53`,
  `:485`, `:489`, `:823`; `src/baseline/c1.ts:256`; `test/planner/c1-guest.test.ts:220`, `:260`,
  `:323`, `:778-779`, `:1321`, `:1498`, `:1591`, `:1605`, `:2228`, `:2516`, `:2675`, `:2678`,
  `:2701`; `test/planner/c1-desktop.test.ts:2557`, `:3139`; `test/planner/fake-c1-calc.ts:3`;
  `test/planner/preflight.test.ts:339`; `test/baseline/c1-launch-argv.test.ts:85`, `:88`, `:108`.
- **Plan run r2, which sent no Save (Q1):** `docs/planner/plan-run.md:1193`, `:1217`, `:1363`;
  `src/baseline/c1-guest.ts:221`; `src/planner/c1-desktop.ts:42`; `src/planner/c1-guest.ts:451`;
  `test/baseline/c1-launch-argv.test.ts:2`, `:18`; `test/planner/c1-desktop.test.ts:925`, `:1289`,
  `:1357`; `test/planner/c1-guest.test.ts:477`, `:719`, `:1132`, `:1202`, `:1207`;
  `test/planner/preflight.test.ts:264`, `:272`; `test/planner/run.test.ts:289`;
  `test/planner/subscription-agent.test.ts:2107`, `:2134`.
- **Not a C1 plan run:** the baseline arm's r6 in `docs/m1-scorecard.md:17`, this PR's
  `NOTE-1346.md:1` and `:18`, `test/baseline/c1-live.test.ts:526`,
  `test/baseline/output-ceiling.test.ts:130`, `test/baseline/probe-directory.test.ts:5` and
  `docs/research/experiments/m1-row8/NEXT-RUN.md:100`; the baseline sweep's r3 and r5 in
  `docs/research/experiments/c1-arm-003d/R6-BUDGET-WALL.md:66`; a variable named `r3` in
  `test/pilot/ab-stage0-cases.ts:1508`.

**Q3's answer for these lines.** None is a counted result: none is in a scorecard, `README.md`,
`CHANGELOG.md`, a demo page or a result table, and none counts a number. All are design text,
code comments or test rationale that state the runs' ends as facts.
- `plan-run.md:1294-1296` gets the proposal-only note in rows C and D, because it states r3's and
  r5's `AGENT_FAILED` in the plan run's user-facing design text and says neither that r5's is void
  nor that r3's is unconfirmed.
- The code comments and test rationale need no note. They count nothing and claim no run was a
  valid agent sample. `c1-guest.test.ts:2244` already treats r7's shape as a harness halt, and
  `c1-guest.test.ts:1488`, `:1776` and `src/planner/c1-guest.ts:106-109` already call r5's fault a
  set-up defect.
- The r8 lines that read as the wrong-window cause are in item 3 of the facts for the coordinator.

No classification in Q5 changes because of this list.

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
so nothing in the record depends on it. Whether an HCU chord can fail to save in the same way is
unmeasured: the cause of the Cua failure is open (#1359), so it is not known whether it is
specific to Cua's foreground path. The pilot deploys the myco-agent and its scheduled task after
every reset (`pilot-runbook.md:21-24`), and the save check (`saveTaken`) is only in the plan
run's desktop (`git grep -n saveTaken -- src scripts agent` matches `src/planner/c1-desktop.ts`
alone). That is a risk
to check before the first HCU run, not a defect in any recorded result.

## Q5. Classification and proposed corrections

| # | Claim | Class | Why | Smallest correction |
|---|---|---|---|---|
| A | **C1 r7 `AGENT_FAILED`** (#1224 comment 7680740935) | **wrong** | Its record has r8's and r10's halt shape: Ctrl+S `delivered` in the foreground, `documentModified` still true, copy the seed. #1348's rule halts r7's replayed record as a harness fault at actionSeq 5 (`test/planner/c1-guest.test.ts:2244`; `docs/planner/plan-run.md:740-741`, "a delivery fault, never the agent's"). #1224 itself calls r7 "a Track V setup fault". The `AGENT_FAILED` end (third Save denied) follows from two Saves the harness did not land. §6: a harness fault is never an agent outcome. | **Proposal only (rule A):** the coordinator posts a reclassification note on #1224: r7 is `HARNESS` (a foreground Save not taken, #1350, #1359), void as an agent sample. Committed text records r7's end only as test rationale that already treats its shape as a harness halt (`test/planner/c1-guest.test.ts:2244`, "main: it goes on to AGENT_FAILED, as r7"), and `docs/planner/plan-run.md:733-736` describes r7's Save not taken without its end (Q3 list). Neither counts r7 as a result, so nothing here is edited. |
| B | **M1 row 7: baseline 0/30, b = 29, p = 3.7e-9, the 27 Save rows' cause given as agent failure** (`docs/m1-scorecard.md:17`, `:29`, `:169-170`, `:281`, `:296-318`; `README.md:182`; `SAVE-DIALOG-LOOP.md:94`) | **under-explained** | Every one of the 27 rows' Save chords went through the Cua foreground `key_combo` path (`src/baseline/c1.ts@811dd5d:264-271`), the path on which r7, r8 and r10 had a `delivered` Ctrl+S that Calc did not save. But the record cannot show a Save was lost. The format prompt was live, 61 of 76 Ctrl+S in the 9 diagnosed rows were followed at once by Escape (`docs/m1-scorecard.md:314`), and step-budget rows keep no file state. Not shown wrong. But the "genuine agent failure" verdict rested on the edit landing and on key sequences. That reasoning cannot tell a Ctrl+S cancelled at a prompt from one Calc never acted on. A prompt left live counts against the baseline agent by the baseline's own design ("A save-dialog or overwrite prompt left on screen is a *baseline* failure, not a harness error", `docs/baseline/screenshot-agent.md:741`), so the prompt reading is a valid agent explanation here. In the plan run the same prompt was ruled a set-up defect (row C), because there the harness owns the Calc profile (`docs/planner/plan-run.md:1296-1298`). | **Note made in this PR:** `docs/research/experiments/c1-arm-003/r6/NOTE-1346.md`. **Proposed for the coordinator** (a recorded-claim edit, so not made here): one line in row 7's Limits cell pointing to that note. **Sensitivity:** if the 27 rows were harness faults and omitted, 3 pairs remain (indexes 13, 21 and 23; Myco verified on all three, `m1-013-sweep-v3/trials.jsonl`): b = 3, c = 0, two-sided p = 0.25, far short of the row's 30-trial design. |
| C | **C1 r5 and r6 `AGENT_FAILED`** (#1224 comments 7669925927, 7670470668, 7674994517) | **wrong** | #1224 already ruled both setup faults: r5 "case (a)" (ruling outer-20261213T1018Z-r5-copy; `docs/planner/plan-run.md:1294-1296`, "a set-up defect") and r6 "case 3, a setup fault" (ruling outer-20261213T1518Z-r6-result). It kept both as recorded `AGENT_FAILED`. A setup fault is a harness fault, and §6 says a harness fault is never an agent outcome. Neither ruling gives a reason the ruled fault spared the agent sample: in both runs no Save ever wrote the copy (copy the seed, staging mtime), and the run ended on the third Save the fault left unsaved. The same holds for r7, classified wrong in row A. The mechanisms the rulings named are **not** ruled out for r5 or r6 themselves. In r5 the format prompt was live, and neither its trace nor its copy read recorded a screen (comment 7670470668: "The trace records no screen, so that last step is inferred, not observed"); #1338 removed the prompt only from r6 on. r6 ran on `ee004a50`, before #1341's Meta→Ctrl mapping, so a Meta+S is possible (Q1). r7 and r10 rule those mechanisms out only for r7 and r10. Either way, both rulings name a set-up fault, and that is what makes `AGENT_FAILED` wrong here, whatever the fault's mechanism. Committed text states r5's and r6's ends as design text or test rationale, and counts neither (Q3 list: `docs/planner/plan-run.md:1294-1296` for r5; `test/planner/c1-guest.test.ts:1903-1909` and `:1940` for both; `:1482-1489` and `src/planner/c1-guest.ts:106-109` for r5's facts and ruling). | **Proposal only:** the coordinator posts one reclassification note on #1224, the same as rule A: r5 and r6 are `HARNESS` (ruled setup faults), void as agent samples. **Proposed note in `plan-run.md`** (for the coordinator; not made here, and labelled as a note): one line after `:1296`, "Note (#1346): r5's `AGENT_FAILED` is a ruled set-up fault, void as an agent sample; r3's is unconfirmed as an agent outcome (`docs/benchmark/audit-1346-cua-ctrl-s.md`, Q5 rows C and D)." Why propose it: a reader of the plan run's design text meets r3's and r5's `AGENT_FAILED` there, and it says neither that r5's is void nor that r3's is unconfirmed. The code comments and test rationale in the Q3 list need no note (Q3). No pre-registration is involved. |
| D | C1 r3 `AGENT_FAILED` (#1224 comment 7667091885; `docs/planner/plan-run.md:1294-1296`) | under-explained | The same Cua path and the same end. Its first ruling kept it as a valid `AGENT_FAILED` (comment 7667125284), and a later one found the third Save "can't be classified" from the trace (comment 7670190979). It has no setup-fault ruling, no guest read and no per-action delivery record, the format prompt was live, and it ran before #1341, so Meta+S is possible (Q1). `plan-run.md:1294-1296` states its `AGENT_FAILED` beside r5's ruled set-up defect with no ruling of its own, and `test/planner/c1-guest.test.ts:1907` and `:1940` state its end (the third Save denied) as test rationale (Q3 list). | **Proposal only:** a note on #1224 that r3 is unconfirmed as an agent outcome, with the r5–r10 Save fault a candidate cause, and the `plan-run.md` note proposed in row C. |
| E | arm-003d r2 trial 2 `refuted / modified` | under-explained | The answer class of r7, r8 and r10. Already VOID for an unrelated cause (#340 truncation). | None needed. This audit records the second cause. |
| F | arm-001, arm-002, R1 v7, `m2-hcu-shell-cost.ts` (per-call base) | not affected | No Cua Save was sent, or not a Cua path, or the figure does not depend on a Save (Q3 for the per-trial caveat). | none |

No pre-registration is edited. No result is reclassified in a committed file.

## Facts for the coordinator (code and text, not fixed here)

1. **The baseline sweep still escalates blind, and a verified foreground would not be enough.**
   `src/baseline/c1-trial.ts:72` calls `connectC1` with no foreground probe, and the sweep's
   prepare still starts the myco-agent console (`scripts/c1-sweep-prepare.ts:111`). r10 shows that
   even #1351's foreground verification does not make a Cua foreground Ctrl+S save. #1348's save
   check, which turns such a Save into a harness halt, is in the plan run's desktop
   (`src/planner/c1-desktop.ts`), and `git grep -n saveTaken -- src scripts agent` matches no other
   file. So a new C1 baseline arm would send its Saves down the same path,
   and a Save not taken would again score `refuted`.
2. **A budget row discards the file read.** `src/baseline/c1-trial.ts:159-160` replaces the judge's
   observation with `step-budget`. A row that saved, or that never saved, records the same thing,
   so a Save not taken on a budget row is invisible.
3. **Committed text that r10 now contradicts.** `docs/planner/plan-run.md:696-698` says that in r8
   the console "sat over Calc, the Save was reported delivered, and Calc never saw it", as the
   reason for the foreground raise. It reads as the wrong-window cause (H3), which r10 ruled out.
   It is not a result, so this audit does not edit it. The code comments
   `src/planner/c1-desktop.ts:99-100` and `src/baseline/c1.ts:479-481` give r8 the same reading.

## Follow-up that would settle B without a run

r6's full ledger (`~/Projects/myco-runs/c1-r6/accounting.json`, sha256 `50f337ce…3d63d0`, on the
coordinator Mac) holds each row's transcript with `deliveries`, as `r2-void/2.json` shows for
r2. A read-only tally of the 204 Ctrl+S by answer class would separate the two cases.
`delivered-stalled`, the probe's class when the key reached Calc and opened Save As, would support
the dialog reading. A clean `delivered`, the class of r7, r8 and r10, where Calc did not save,
would support the same harness fault. After r10, a `delivered` no longer implies the key went to
another window; it implies only the r7–r10 answer whose cause #1359 has open.
