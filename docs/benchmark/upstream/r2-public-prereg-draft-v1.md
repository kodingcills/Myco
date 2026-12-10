# R2 pre-registration: DRAFT v1

> **DRAFT. Not frozen.** This is not a registration of record, and no trial may run under it.
> No R2 trial, plumbing run, agent setup probe or parity run on an R2 task until post-R1
> items 1 (#1256, the fail-closed gate) and 2 have merged and this draft has been frozen as a
> new file. Approved scope (post-R1 item 3, 2026-12-09): draft only.

The record is [`r2-public-prereg-draft-v1.json`](r2-public-prereg-draft-v1.json).
`test/benchmark/upstream-r2-prereg-draft.test.ts` checks its shape.

R2 measures how often the DONE gate accepts a false DONE on an OSWorld subset. It is never an
OSWorld score and is never compared with the OSWorld leaderboard.

## Why R2

Measured R1 under frozen v7 (`1b0192aa…`, #1198 at `c76a098a`; evidence pack
`docs/research/experiments/m2-r1-measured-v7/`, #1252 at `b2f917e4`) missed its bar. Arm (b)
had 3 false DONE accepts among 27 accepted DONEs, against a bar of 0 (scorecard R1: NOT DONE):

- `mr1v7b-a434992a`: formatting outside the checked targets (an unrequested title restyle);
- `mr1v7b-841b50aa`: a colour class (`purple`) accepted `55308D`, but OSWorld needs `800080`;
- `mr1v7b-08aced46`: a deleted empty placeholder that the seed diff could not see.

Sources: the root cause ([#1186 c7564053119](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7564053119)), the fidelity audit, SOUND-WITH-GAPS with six gaps
([c7565830203](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7565830203)) and the differential audit
([c7567349629](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7567349629)). The fix is gate decision
version 3 (#1256). R2 re-measures with version 3 on tasks that version 3 was never tuned on.

## What the draft fixes now

| Section | Draft content |
|---|---|
| Task set | OSWorld `multi_apps` tasks whose `related_apps` names a LibreOffice app, at the R1 pin `0ad41bee`. 56 tasks, none of them in R1's 117, with no gate spec, run or parity use. Their only earlier exposure was a metadata import in draft PR #700, removed the same day. Ids and task-file SHA-256s are listed. Fallback: the 21 of them whose apps the current fleet image provides. The lead picks one before freeze, never from an outcome. |
| Bar | 0 false DONE accepts in arm `gate-before-done`. False is decided by OSWorld's own evaluate path, never by the gate. Arms: `no-gate`, `gate-before-done`, `self-check`, as in v7. |
| Gate | `osworld-instruction` version 3 (`src/gate/osworld-fail-closed.ts`). Its digest and merge commit read `PENDING_1256_MERGE` until the freeze step fills them. |
| Fidelity gaps | G1 keep the scored file (re-saved after DONE); G2 hash task JSONs in run stamps; G3 broader parity; G4 a fresh Claude config dir per trial; G5 never an OSWorld score; G6 keep profile-task captures. |
| Analysis | Every slot gets one outcome line. An accepted DONE that cannot be graded is a false accept. An ungraded trial with no accepted DONE is ineligible, listed by cause, and counts toward a 10% ceiling. The N8 attempt rule is registered, with a live ledger and at most 3 attempts. Eligibility follows the scorecard's R1 rule. Verdicts: PASS, FAIL, INSUFFICIENT_EVIDENCE or REFUSED. |
| n | Primary: 56 × 2 = 112 gated trials. Fallback: 21 × 5 = 105. Expect about 20 accepted DONEs (version 3 keeps 21 of 115 in the R1 replay). With 0 false accepts in 20, the Wilson 95% upper bound is 0.161. A proposed floor of 20 accepted DONEs is left to the lead. |

## Open items before freeze

1. #1256 merged; gate version 3 module, reader digests and merge commit filled in.
2. Post-R1 item 2 merged.
3. Lead ruling: primary or fallback task set. If primary, the fleet image must be re-pinned for its apps.
4. Task set pinned: the pinned importer reproduces the chosen ids and hashes exactly.
5. R2 gate specs written from the instructions alone, digested, and arm (b)'s split measured.
6. Parity plan pinned: a seeded sample of 10, scripts by a non-spec author, and a setup check
   on every R2 task.
7. G1, G2, G4 (and G6 if needed) implemented and pinned.
8. Lead ruling on the proposed 20 accepted-DONE floor.
9. Freeze as a new file, `r2-public-prereg-v1.json`. Never edit this draft in place after it is frozen.

## Frozen files this draft does not touch

The v7 pre-registration and every earlier one, `docs/product/capability-prereg/**`,
`docs/m2-scorecard.md` and its checker, and the R1 evidence pack.
