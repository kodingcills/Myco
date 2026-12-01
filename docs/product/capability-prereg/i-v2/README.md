# Track I pre-registration, version 2 (structured state access, OSWorld Calc)

**Status: draft.** The five lead rulings of 2026-11-29 11:5xZ
([#856 comment 7255383482](https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482))
and the two of 2026-11-29 17:2xZ
([#875 comment 7259678317](https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317),
mirrored on #856 as comment 7259678552) are applied, and no ruling is pending. No trial may
run under this file yet: its status is `draft` and two pins are `PENDING` (the shim bridge's
digest and the fleet image digest). Either alone makes the analysis report
`LEAD_RULING_PENDING` (exit 3) or refuse the pack. Nothing here is a result. Refs #856, #626,
#675, #682, #741, #671, #623.

**No run data exists.** No trial has run under this file or any earlier draft of it, so the
round-3 edits are in place. Once run data exists, a change is a new `-v2`-style file.

`i-v1` (`../i-v1/`, task set fc-v1) is left untouched. It has no run data, so an in-place edit
would have been allowed, but a new file keeps the fc-v1 record. fc-v1 is Myco-authored and
cannot run live until the #671 audit keeps it; #675 ruling 4 repoints capability
pre-registrations to public-subset tasks where they exist, so i-v2 moves track I to OSWorld.

| File | What it is |
|---|---|
| `prereg.json` | The draft pre-registration (capability spec §3 item 1) |
| `prereg.sha256` | SHA-256 of `prereg.json`'s canonical JSON (sorted keys, no whitespace), the same rule as i-v1 |

## The lead rulings, resolved

Each is recorded in `prereg.json` (`leadRulings.resolved`) as `RESOLVED`, citing the comment
that ruled it.

1. **Harness, $0 API: RESOLVED.** OSWorld's stock `AnthropicAgent` bills the API, so it is
   not used and not pinned. Both arms run on the Ultra subscription through headless Claude
   Code (a cloud session or the Linux fleet), built by the action shim
   `src/state/i-v2-shim.ts`. `C1` is granted exactly `mcp__myco-osworld__screenshot` and
   `mcp__myco-osworld__computer`; `C1+I` exactly those plus the four `myco-state` tools.
   Nothing else reaches either arm: the tree-returning `mcp__myco-rt__observe` (#910), any
   shell and any editor are refused by name. The mandatory parity test is
   `iV2ShimParityProblems` (`test/state/i-v2-shim.test.ts`): same harness, model, step budget,
   wall-clock budget, instruction, argv and shim launch; the tool lists differ by exactly the
   four tools. It reads each arm's effective tool surface from the whole argv, as the launch
   audit does: every `--allowedTools` value (repeated or variadic), `--tools` (must be `""`)
   and `--disallowedTools` (must be absent). If parity truly needs the API, the work stops and
   a capped cost estimate goes to the lead; there is no API run without Tiffany's decision
   (`harness.apiRule`).
2. **Model and budget: RESOLVED.** `claude-opus-5-5` in both arms, with one step cap and one
   timeout for both (which values: ruling B2 below). Pacing copies the fc-v1 R1 pilot's
   (concurrency 1, 90 s between trials, rate-limit backoff), leaving builder and verifier
   headroom. Every cost is labelled "token-derived estimate at frozen rates; not billed USD"
   (`costBasis`).
3. **Sample size: RESOLVED, superseded for Writer by B1.** WAA stays phase 2
   (`taskSet.phase2`). The power is recomputed and stated (below).
4. **myco-state to soffice: RESOLVED.** A read-only UNO accept pipe, opened by the host
   harness (`stateReach`). Verdict-integrity row `uno-pipe-grader-isolation`: the pipe name
   reaches only the `myco-state` server's environment (not the agent's argv, not the shim,
   not C1); the four tools are read-only app-state reads; the server's withheld list covers
   the trial's dir and every dir the upstream grader reads. `auditIV2ShimLaunch` refuses a
   launch that fails any of these; tested in `test/state/i-v2-shim.test.ts`. AT-SPI is a
   documented fallback only.
5. **Assets: RESOLVED.** OSWorld tasks are referenced by pin (ids at OSWorld `0ad41bee`,
   the `osworld-office-v1` `tasks.jsonl` digest on main at #818's merge commit `44ba230a`).
   Nothing is vendored (`assets.vendored` is empty) until #682
   rules.
6. **B1, Writer: RESOLVED.** Writer excluded from i-v2: the myco-state backend is Calc-only
   (`scripts/linux/calc_state.py` refuses every op on a Writer document). i-v2 pre-registers
   the 47 Calc ids (n 46 feasible). `state_text` is not added: `C1+I` stays exactly the four
   `myco-state` tools, and the checker and the parity test refuse a fifth. The 23 Writer ids
   are not in the task set; `taskSet.excluded` records why in one sentence and does not list
   them. A Writer UNO backend plus
   `state_text` as a fifth tool is its own issue, a separately pre-registered i-v3 (phase 2)
   alongside WAA.
7. **B2, step cap and timeout: RESOLVED.** Step cap 30 and timeout 1800 s are the fc-v1 R1
   pilot's values on main: `benchmark/pilot/r1/config.json`, `actuatorLoopPolicy.stepBudget`
   and `pacing.trialTimeoutS`, at main `2109cb379a02dd11ce181ae22ba5638b6009dc15`. A test pins
   them to that file. They are not #741's public R1 budget, which is still PENDING and
   separate.

## What it fixes

- **Task set:** the 47 `libreoffice_calc` ids of `osworld-office-v1` at OSWorld pin
  `0ad41bee`, pinned by SHA-256 in the JSON and in the checker. The ids are exactly the Calc
  rows of `benchmark/upstream/osworld-office-v1/tasks.jsonl` (SHA-256 `ccb0ff27…`) on main at
  #818's merge commit `44ba230ae6a1fa51c5dff8babd51af67a080f40e` (`taskSet.source`). The 46 feasible tasks are
  the bar's n. The infeasible task (`2bd59342`) stands in for the invalid-target guardrail.
  k = 1.
- **Ground truth:** upstream `DesktopEnv.evaluate()`, read through `src/benchmark/upstream/r1-grade.ts` on main at
  `44ba230a`. A
  pass is a score of exactly 1.0. A **verified** task is a last action of `DONE` with a score
  of exactly 1.0.
- **Grade pins:** the nine `desktop_env/` files at their digests in
  `src/benchmark/upstream/pins.ts` (`OSWORLD_HARNESS`) on main at #818's merge commit
  `44ba230a` (#987 ruling: #741's branch closes and is not cited). A test re-checks all nine
  against `OSWORLD_HARNESS` in `src/benchmark/upstream/pins.ts`. One shim bridge for
  both arms (`runnerSha256`, `PENDING`) and the fleet image (`PENDING`); a `PENDING` pin
  refuses every pack.
- **Bar:** capability spec §2 I as written (`capability-spec.md:230-238`), pinned by the
  section's SHA-256. (1) Exact one-sided McNemar, `C1+I` better than `C1` on verified, at
  least 5 discordant tasks, alpha 0.05. (2) Only then, the paired-bootstrap upper bound of
  steps per verified task, `C1+I`/`C1`, below 1.0 (10,000 resamples).
- **Gate:** absent in both arms. **Retry budget** 0.

## Power at n 46 (recomputed)

`mcnemarExactPower` in `src/state/i-v2-prereg.ts`, the spec's method: exact one-sided
McNemar, alpha 0.05, at least 5 discordant, each task independently `C1+I`-only verified with
probability p10 and `C1`-only with p01.

    power = sum over d = 5..n of  P(D = d) * P(X >= c(d) | d)
    D ~ Bin(n, p10 + p01)            the discordant count
    X ~ Bin(d, p10 / (p10 + p01))    the count favouring C1+I
    c(d) = least x with P(Bin(d, 1/2) >= x) <= 0.05

Worked step: at n 46, p10 0.20, p01 0.05, D has mean 46 x 0.25 = 11.5. At d = 12,
P(Bin(12, 1/2) >= 10) = (66 + 12 + 1) / 2^12 = 79 / 4096 = 0.0193 and
P(>= 9) = 299 / 4096 = 0.0730, so c(12) = 10. The sum over every d gives:

| n | p10 / p01 | net gain | power |
|---|---|---|---|
| 40 | 0.20 / 0.05 | 15 points | 0.49 (spec table, reproduced) |
| **46 (Calc)** | **0.20 / 0.05** | **15 points** | **0.56** |
| **46 (Calc)** | **0.15 / 0.05** | **10 points** | **0.31** |

The same function reproduces all seven rows of the spec's §1.5 table (a test checks each).
The design is underpowered for gains near 10 points: a "not shown" is not evidence of no
effect.

## Analysis

`npx tsx scripts/capability-i-v2-analysis.ts <pack.json>`, frozen by SHA-256 in
`analysis.files` (the shim included). It runs the shared capability-analysis guard (#716)
before any decision and says "shown" only through `guardedVerdict`. It refuses, each with a
code: any fc-v1 task id (`FC_V1_TASK`); MOCK, smoke, plumbing or simulated rows (`MOCK_ROW`,
`SIMULATED`); a harness stamp whose digests differ from the pins, or a pin still `PENDING`
(`GRADE_DIGEST_MISMATCH`, `GRADE_PIN_PENDING`); a wrong grader version; a tool list that is not
exactly the ruled one (`TOOL_LIST_PARITY`); a missing, duplicated or foreign trial (a Writer
row is `NOT_IN_TASK_SET`); steps outside the budget; a tool-output scan breach; more DONEs on
the infeasible task in C1+I than in C1; and a pack whose pre-registration hash is not this one
at its commit. A null step count leaves bar 2 "steps unmeasured", never read as 0. While the
status is not `frozen`, the status is `LEAD_RULING_PENDING` (exit 3). Exit codes: 0 shown, 1
not shown, 2 could not run, 3 pending.

Tests: `test/state/i-v2-prereg.test.ts` (a pre-ruling draft and round 2's draft fail the
checker), `test/state/i-v2-shim.test.ts`, `test/state/i-v2-analysis.test.ts`; the freeze and
guard-adoption checks in `test/capability/`.

## Not done here (queued)

- The shim bridge (the `myco-osworld` server's backend that drives `DesktopEnv` for both arms
  and calls `evaluate()`), and the fleet image. Both are `PENDING` pins.
- A `myco-state` probe on the fleet needs a Linux fleet desktop (not the Windows VM), queued
  under the VM lock.
- Writer: a Writer UNO backend plus `state_text`, as i-v3 (ruling B1).
- Live trials also need GO and #741's (now #817's / #818's) parity check to pass. No live
  runs.
- Cross-checking `taskIds` against `osworld-office-v1`'s `tasks.jsonl` in a test waits for
  #818 to land on main.
