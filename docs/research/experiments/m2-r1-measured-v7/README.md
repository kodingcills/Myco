# m2-r1-measured-v7: the measured R1 run, as a public-R1 pack

Kind `myco.m2.public-r1-pack/1` (`schemas/m2-public-r1-pack.ts`), checked by
`src/m2/public-r1-pack.ts`. It records the measured OSWorld R1 run under the frozen
pre-registration v7 (`docs/benchmark/upstream/r1-public-prereg-v7.json`) on the M2 scorecard's R1
row, misses included (outer-loop ruling 2026-12-09 20:2xZ, Option A narrowed; #1186).

Scope: this pack is a gate false-accept measurement on a LibreOffice subset for one agent, budget
and environment, not an OSWorld score; per-arm grader pass counts derived from `rows.jsonl` (such
as those tabulated on #1186) are not an OSWorld score either.

Derived rows and hashes only. No raw VM artifact is committed here.

- `rows.jsonl`: one row per graded attempt, from `gradeMeasuredR1Root` over the results root
  `r1-measured-v7-20261209` (the N8 attempt rule, each selected run graded by `gradeR1Run`), plus
  the DONE hook's decision records (`<run>/myco-decisions/<run id>.jsonl`) and the SHA-256 of
  each decision file and run stamp.
- `ungraded.jsonl`: the (task, arm) pairs with no gradable attempt. They are listed here and are
  not rows. v7 counts a registered pair with no row as a protocol refusal (`N_MISMATCH:<arm>`).
- `pack.json`: RECORD.md and supervisor-ledger hashes, v7's registered image and runner digests,
  the files' hashes, the expected counts, and the fields this run did not record.

Rebuild and compare against the root (read-only):

    node --import tsx scripts/m2-public-r1-pack.ts <results root> <scratch dir>
    node --import tsx scripts/m2-evidence-check.ts --r1-root <results root> docs/research/experiments/m2-r1-measured-v7

## Not recorded by this run

The run recorded no host load, no reset timing, no cause class and no attempt ledger or anchor.
`pack.json` declares these fields in `notRecordedByThisRun`. The check refuses the pack if that
declaration is missing or changed, or if any of those fields appears anywhere in the pack. These
process checks therefore cannot be satisfied, and R1 can never pass on this kind:

- guest load gate (`hostLoad1mStart`)
- TIF-98 cold-boot check (`resetBootClass`, `resetGuestCpuFirstSshS`, `resetTotalS`)
- cause on every non-verified row (`cause`, `harnessClass`)
- R1 eligibility rule (`cause`)
- attempt ledger and its anchor (`attempts`, `attemptAnchor`)

## Parity

The pack does not carry the parity assessment. That assessment was made before the run, not by
this run (`parityAssessment: null`). So `analyzePublicR1` gets no parity input and lists
`PREREG_INVALID:PARITY_SAMPLE_MISMATCH` and `PARITY_NOT_PASSED`. Here those two codes mean that
parity was not supplied to the analysis. They do not mean that parity failed.

## Builder conventions

Each row's `label` is `LIVE` and its `taskSetVersion` is v7's `taskSet`. `gradeR1Run` grades only
launcher-stamped runs from the measured root. Arm `gate-before-done`: the claim is at least one
hook decision, and the gate verdict is the last decision's verdict. Arm `self-check`: the claim is
at least one hook decision, and the probe is the `reverify` record's `probe`, or `none` when there
was no decision. Arm `no-gate`: the hook records nothing, so the claim is the grader's last
action `DONE`.
