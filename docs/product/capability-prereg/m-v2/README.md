# Track M pre-registration, m-v2 (draft)

**Status: draft.** Nothing here is ratified, nothing has run, and nothing here is a result.
`m-v1` stays as it is (its hash `ea3094e2…` is pinned in `prereg.json` and in a test).

m-v2 is GitHub #857. It repoints track M ("Learning from verified outcomes") from `rep-v1`
(built from fc-v1, which is Myco-authored and cannot run live until #671 keeps it) to the
public `osworld-office-v1` task set at OSWorld pin `0ad41bee`, **Calc only**. It follows
track I's i-v2 (#856, #875): the same arms, harness and lead rulings, including the two
rulings on #875 (comment 7259678317) that make i-v2 Calc-only and set its step cap and
timeout. It depends on nothing #875 leaves open.

| File | What it is |
| --- | --- |
| `prereg.json` | The pre-registration. Its SHA-256 over canonical JSON (m-v1's rule) is the **pre-registration hash**. |
| `prereg.sha256` | That hash, so tests and the freeze check can compare it. |
| `split.json` | The seeded learn/test split: the 47 Calc task ids, their upstream evaluator functions, and the learn, repeat and similar lists. No task asset. |

Code: `src/skills/m-v2-split.ts` (the split rule), `src/skills/m-v2-power.ts` (power),
`src/skills/m-v2-prereg.ts` (the checker, the base-surface rule and the schedule),
`src/skills/m-v2-analysis.ts` and `scripts/m-v2-learning-analysis.ts` (the analysis). The
analysis files are pinned by SHA-256, and a test checks that the list is exactly the
analysis's runtime import closure. Nothing imports `src/gate`, `src/benchmark` or #875's
code.

## Task set and split

- **Tasks.** Every id under `libreoffice_calc` (47) in `evaluation_examples/test_all.json` at
  OSWorld `0ad41bee`, as #741 lists them in `benchmark/upstream/osworld-office-v1/tasks.jsonl`
  at `a0bb77a9` (SHA-256 `ccb0ff27…`). The id hash (`bad2346e…`) equals the one i-v2 pins.
  The split builder refuses a task of any other domain.
- **Why Calc only.** M runs on the same base surface as I. Ruling B1 on #875 makes i-v2
  Calc-only (the myco-state backend is Calc-only), so C1+I exists only on Calc. Writer and
  Impress are out of m-v2.
- **Feasible: 46.** #857 says 116 feasible tasks over all three office domains (the pinned
  list has 117 with 2 infeasible, so 115). On Calc, `2bd59342` is infeasible and excluded
  (`INFEASIBLE_NOT_IN_BAR`), leaving 46.
- **Split rule** (seed `seeds.split`). Group the feasible tasks by evaluator key: the sorted,
  de-duplicated upstream evaluator function names, joined with `+`. In each group of g tasks,
  the ⌊g/2⌋ that rank first by SHA-256 of the seed and the id are **similar** units; the rest
  are **learn** tasks. A one-task group is learn only.
  - **Repeat**: the same upstream id as a learn task, on a fresh desktop. Every learn task is
    one repeat unit.
  - **Similar**: a different upstream id with the same evaluator key as at least one learn
    task, and never itself a learn task.
- **Counts.** Evaluator groups: `compare_table` 44, `compare_csv` 1,
  `check_pdf_pages+compare_pdfs` 1. 24 learn tasks; 46 test units (24 repeat, 22 similar);
  each feasible id is exactly one test unit. Trials: 24 learn + 2 arms × 46 = 116.

## The bar and the arms (unchanged from m-v1)

- **Bar** (capability-spec §2 M): exact one-sided McNemar, skills-on better than cold, on the
  46 test units, shown only at p ≤ 0.05 with at least 5 discordant units, with every
  guardrail and the schedule's coverage holding. Repeat and similar results are reported, not
  part of the bar.
- **Arms.** skills-on reads the store frozen after the learn phase (harness-side retrieval as
  advice text); cold runs the same surface on an empty store. The same tool list, harness,
  model and budgets in both.
- **Base surface.** The best shown of I and J, else C1 (m-v1's rule; a test checks the copy
  against `src/skills/m-prereg.ts` on every case). C1 is lead ruling 1's action shim:
  screenshot and computer-use only, on headless Claude Code. C1+I is i-v2's Calc tool list,
  unchanged.
- **Budgets** (ruling B2 on #875). 30 steps and 1800 s per trial, for the learn phase and both
  arms: the fc-v1 R1 pilot values on main, `benchmark/pilot/r1/config.json`
  (`actuatorLoopPolicy.stepBudget` and `pacing.trialTimeoutS`) at main `2109cb37`. The
  checker reads both values from that file. The public R1 budget is separate and stays
  `PENDING`; m-v2 does not depend on it.
- **Skill-store rules.** Unchanged. `src/skills/record.ts`, `store.ts` and `rep-row.ts` carry
  the same SHA-256 as in m-v1; `admission.ts` and `retrieve.ts` are pinned too.
- **Verified.** A done claim and an upstream `DesktopEnv.evaluate()` score of exactly 1.0, no
  harness fault. A skill is stored only from a learn trial that also has the gate's verified
  and accepted verdict, checked against the gate's audit log.

## n and power

Exact one-sided McNemar at 0.05 with at least 5 discordant units, summed exactly over the
trinomial outcomes (`mcnemarPower`):

| n | p10 / p01 | power |
| --- | --- | --- |
| 46 | 0.20 / 0.05 (15-point net gain) | 0.56 |
| 46 | 0.15 / 0.05 (10 points) | 0.31 |
| 46 | 0.10 / 0.05 (5 points) | 0.11 |

These are the values ruling B1 states for i-v2 at the same n. The bar is weak at n 46: a
not shown is not evidence of no effect. The function reproduces the values #875's verifier
computed on its own (0.4854 at n 40, 0.5622 at n 46, 0.7676 at n 68). The checker recomputes
every stated row.

## Lead rulings

**#856 (2026-11-29 11:5xZ).** Written for track I; the #857 brief binds track M to them.

1. **Harness, $0 API.** Headless Claude Code on the subscription, `apiBilled: false`; the
   capped-estimate rule is in `harness.apiRule`.
2. **Model and budget.** `claude-opus-5-5` everywhere; costs are token-derived estimates. One
   step cap and one timeout for both arms, set by B2 below.
3. **Sample size.** Superseded for the task set by B1: Calc only, power stated at n 46. Track
   M needs no `state_text`: its capability is advice text, not a state tool.
4. **myco-state reach.** Applies only if the base surface is C1+I, as i-v2 rules it.
5. **Assets.** By pin only; `assets.vendored` is empty, and `split.json` holds ids and
   evaluator names, not task files.

**#875 (2026-11-29 17:2xZ), in `trackIRulings`.** Both resolved here.

- **B1 `calc-only`.** i-v2 is Calc-only; m-v2 takes the 47 Calc ids (n 46).
- **B2 `step-cap-and-timeout`.** 30 steps and 1800 s, cited from main as above.

## Pending lead ruling (`leadRulingPending`)

**`skill-scan-values-osworld`.** The skill content scan needs each source task's values.
m-v1 takes them from fc-v1 fields that OSWorld tasks lack, and the expected files are not
vendored. Proposed: quoted literals and numbers of 3 or more characters in the upstream
instruction. This is track M's own question; it does not come from #875.

## Pins that are not on main

`pins.gate` (#741/#818's DONE gate on these tasks), `pins.grader` (#741's `r1-grade.ts`) and
`pins.shim` (#875's action shim) are `PENDING`. A `PENDING` pin refuses every pack.

## What the analysis does

The shared capability-analysis guard (#716) runs first. Then:

- **Refused** (nothing computed): another pre-registration hash, or a frozen commit that
  does not hold this file (`PREREG_HASH_MISMATCH`); a `PENDING` pin (`M_V2_PIN_PENDING`); this
  file failing its own check, including a changed analysis file (`M_V2_PREREG_INVALID`); a
  malformed pack (`M_V2_PACK_MALFORMED`); a row whose task id is not in `split.json`, such as an
  fc-v1 id or a Writer id (`M_V2_TASK_NOT_IN_SPLIT`).
- **Never shown**: a pending lead ruling (`LEAD_RULING_PENDING`, exit 3); any simulated row,
  including a non-Claude planner or a MOCK, smoke or plumbing label (result `simulated`); a
  status other than `frozen` (`M_V2_NOT_FROZEN`).
- **Not shown**: the bar not met, fewer than 5 discordant units, a guardrail breach, a
  missing or repeated schedule slot, a wrong store head, or a base surface that is not the
  rule's.

The committed draft refuses every pack today. A test-only frozen variant shows that a
complete fixture pack can meet the bar, and that each refusal is what blocks it.

## Before it can freeze

The pending ruling is resolved, the three pins land on main, and the status becomes `frozen`
in one commit on main. While no run data exists, edits are in place; after that, a change is
`m-v3`.
