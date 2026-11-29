# Track M pre-registration, m-v2 (draft)

**Status: draft.** Nothing here is ratified, nothing has run, and nothing here is a result.
`m-v1` stays as it is (its hash `ea3094e2…` is pinned in `prereg.json` and in a test).

m-v2 is GitHub #857. It repoints track M ("Learning from verified outcomes") from `rep-v1`
(built from fc-v1, which is Myco-authored and cannot run live until #671 keeps it) to the
public `osworld-office-v1` task set at OSWorld pin `0ad41bee`. It follows track I's i-v2
(#856, #875): the same arms, harness and lead rulings. It depends on nothing #875 leaves
open; those items are pending here instead.

| File | What it is |
| --- | --- |
| `prereg.json` | The pre-registration. Its SHA-256 over canonical JSON (m-v1's rule) is the **pre-registration hash**. |
| `prereg.sha256` | That hash, so tests and the freeze check can compare it. |
| `split.json` | The seeded learn/test split: the 117 task ids, their domains and upstream evaluator functions, and the learn, repeat and similar lists. No task asset. |

Code: `src/skills/m-v2-split.ts` (the split rule), `src/skills/m-v2-power.ts` (power),
`src/skills/m-v2-prereg.ts` (the checker, the base-surface rule and the schedule),
`src/skills/m-v2-analysis.ts` and `scripts/m-v2-learning-analysis.ts` (the analysis). The
analysis files are pinned by SHA-256, and a test checks that the list is exactly the
analysis's runtime import closure. Nothing imports `src/gate`, `src/benchmark` or #875's
code.

## Task set and split

- **Tasks.** Every id under `libreoffice_calc` (47), `libreoffice_writer` (23) and
  `libreoffice_impress` (47) in `evaluation_examples/test_all.json` at OSWorld `0ad41bee`, as
  #741 lists them in `benchmark/upstream/osworld-office-v1/tasks.jsonl` at `a0bb77a9`
  (SHA-256 `ccb0ff27…`). The Calc and Writer id hashes equal the ones i-v2 pins.
- **Feasible: 115, not 116.** #857 says 116. The list has 2 infeasible tasks (`2bd59342`,
  Calc; `bb8ccc78`, Writer), as #741's manifest counts them, so 115 are feasible. Both
  infeasible tasks are excluded (`INFEASIBLE_NOT_IN_BAR`).
- **Split rule** (seed `seeds.split`). Group the feasible tasks by evaluator key: the sorted,
  de-duplicated upstream evaluator function names, joined with `+`. In each group of g tasks,
  the ⌊g/2⌋ that rank first by SHA-256 of the seed and the id are **similar** units; the rest
  are **learn** tasks. A one-task group is learn only.
  - **Repeat**: the same upstream id as a learn task, on a fresh desktop. Every learn task is
    one repeat unit.
  - **Similar**: a different upstream id with the same evaluator key as at least one learn
    task, and never itself a learn task.
- **Counts.** 72 learn tasks; 115 test units (72 repeat, 43 similar); each feasible id is
  exactly one test unit. Trials: 72 learn + 2 arms × 115 = 302.

## The bar and the arms (unchanged from m-v1)

- **Bar** (capability-spec §2 M): exact one-sided McNemar, skills-on better than cold, on the
  115 test units, shown only at p ≤ 0.05 with at least 5 discordant units, with every
  guardrail and the schedule's coverage holding. Repeat, similar and per-domain results are
  reported, not part of the bar.
- **Arms.** skills-on reads the store frozen after the learn phase (harness-side retrieval as
  advice text); cold runs the same surface on an empty store. The same tool list, harness,
  model and budgets in both.
- **Base surface.** The best shown of I and J, else C1 (m-v1's rule; a test checks the copy
  against `src/skills/m-prereg.ts` on every case). C1 is lead ruling 1's action shim:
  screenshot and computer-use only, on headless Claude Code.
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
| 115 | 0.20 / 0.05 (15-point net gain) | 0.94 |
| 115 | 0.15 / 0.05 (10 points) | 0.74 |
| 115 | 0.10 / 0.05 (5 points) | 0.32 |
| 46 | 0.20 / 0.05 (Calc only; "too weak", lead ruling 3) | 0.56 |

The function reproduces the values #875's verifier computed on its own (0.4854 at n 40,
0.5622 at n 46, 0.7676 at n 68). The checker recomputes every stated row.

## Lead rulings (#856, 2026-11-29 11:5xZ)

The five rulings are written for track I. The #857 brief binds track M to them.

1. **Harness, $0 API.** Headless Claude Code on the subscription, `apiBilled: false`; the
   capped-estimate rule is in `harness.apiRule`.
2. **Model and budget.** `claude-opus-5-5` everywhere; costs are token-derived estimates. The
   step cap and timeout are **pending** (below).
3. **Sample size.** n 115 over all three domains, power stated. Track M needs no
   `state_text`: its capability is advice text, not a state tool.
4. **myco-state reach.** Applies only if the base surface is C1+I, as i-v2 rules it.
5. **Assets.** By pin only; `assets.vendored` is empty, and `split.json` holds ids and
   evaluator names, not task files.

## Pending lead rulings (`leadRulingPending`)

1. **`step-cap-and-timeout`.** Ruling 2 names #741 R1's step cap and timeout, but #741's
   public R1 budget is still `PENDING`, and #875 (round 2, B2) leaves it open. `stepBudget`
   and `wallClockBudgetS` are `null` until the lead rules.
2. **`base-surface-c1-plus-i`.** If I is shown, M runs on C1+I, whose Writer and Impress tool
   list is open on #875 (round 2, B1). On C1, nothing here depends on #875.
3. **`skill-scan-values-osworld`.** The skill content scan needs each source task's values.
   m-v1 takes them from fc-v1 fields that OSWorld tasks lack, and the expected files are not
   vendored. Proposed: quoted literals and numbers of 3 or more characters in the upstream
   instruction.

## Pins that are not on main

`pins.gate` (#741/#818's DONE gate on these tasks), `pins.grader` (#741's `r1-grade.ts`) and
`pins.shim` (#875's action shim) are `PENDING`. A `PENDING` pin refuses every pack.

## What the analysis does

The shared capability-analysis guard (#716) runs first. Then:

- **Refused** (nothing computed): another pre-registration hash, or a frozen commit that
  does not hold this file (`PREREG_HASH_MISMATCH`); a `PENDING` pin (`M_V2_PIN_PENDING`); this
  file failing its own check, including a changed analysis file (`M_V2_PREREG_INVALID`); a
  malformed pack (`M_V2_PACK_MALFORMED`); a row whose task id is not in `split.json`, such as an
  fc-v1 id (`M_V2_TASK_NOT_IN_SPLIT`).
- **Never shown**: a pending lead ruling (`LEAD_RULING_PENDING`, exit 3); any simulated row,
  including a non-Claude planner or a MOCK, smoke or plumbing label (result `simulated`); a
  status other than `frozen` (`M_V2_NOT_FROZEN`).
- **Not shown**: the bar not met, fewer than 5 discordant units, a guardrail breach, a
  missing or repeated schedule slot, a wrong store head, or a base surface that is not the
  rule's.

The committed draft refuses every pack today. A test-only frozen variant shows that a
complete fixture pack can meet the bar, and that each refusal is what blocks it.

## Before it can freeze

The three pending rulings are resolved, the three pins land on main, `stepBudget` and
`wallClockBudgetS` are set, and the status becomes `frozen` in one commit on main. While no
run data exists, edits are in place; after that, a change is `m-v3`.
