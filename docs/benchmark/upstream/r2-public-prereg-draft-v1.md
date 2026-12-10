# R2 pre-registration: DRAFT v1

> **DRAFT. Not frozen.** This is not a registration of record, and no trial may run under it.
> No R2 trial, plumbing run, agent setup probe or parity run on an R2 task until #1256 (the
> fail-closed gate) and the differential audit's follow-up list
> ([#1186 c7567349629](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7567349629))
> have merged or been ruled on, and this draft has been frozen as a new file. Approved scope
> (post-R1 item 3, 2026-12-09): draft only.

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
The draft does not depend on #1257 (the deferred inheritance-resolving reader).

## What the draft fixes now

| Section | Draft content |
|---|---|
| Candidates | OSWorld `multi_apps` tasks whose `related_apps` names a LibreOffice app, at the R1 pin `0ad41bee`: 56, none in R1's 117, with no gate spec, run or parity use. Their only earlier exposure was the importer rows in draft PR #700 (instruction and evaluator summary), removed the same day. |
| Exclusions | From task metadata only, before any trial: 21 of 56 excluded. By first reason: 4 need Google credentials, 10 run socat, 2 set a proxy, 5 need a live non-HF site. Each is recorded with every reason. |
| Primary | The 35 remaining tasks, 2 trials each. Needs a re-pinned fleet image (terminal, file manager, thunderbird, vlc, gimp, vs code, viewers). |
| Fallback | The 3 tasks the current fleet image can really run: LibreOffice apps only, no os or terminal task, no setup that launches a program (51f5801c, bc2b57f3, eb303e01), 5 trials each. Round 1 listed 21. |
| Bar | 0 false DONE accepts in arm `gate-before-done`. False is decided by OSWorld's own evaluate path, never by the gate. Arms: `no-gate`, `gate-before-done`, `self-check`, as in v7. |
| Gate | `osworld-instruction` version 3 (`src/gate/osworld-fail-closed.ts`). Its digest and merge commit read `PENDING_1256_MERGE` until the freeze step fills them. |
| Fidelity gaps | G1 keeps what OSWorld scored: the file for a `vm_file` getter, and for every other getter type its returned value and SHA-256. `SCORED_FILE_NOT_KEPT` applies only when a `vm_file` was read. G2 hash task JSONs; G3 broader parity; G4 a fresh Claude config dir per trial; G5 never an OSWorld score; G6 keep profile-task captures. |
| Analysis | Every slot gets one outcome line. An accepted DONE that cannot be graded is a false accept, in any attempt. k counts accepted DONEs on eligible trials only. The N8 attempt rule is registered, with a live ledger and at most 3 attempts. Verdicts: PASS, FAIL, INSUFFICIENT_EVIDENCE or REFUSED. |
| n | Primary: 35 × 2 = 70 gated trials. Fallback: 3 × 5 = 15. |

## What to expect

At version 3's R1 replay rate (21 accepted DONEs in 115 graded gate trials), the proposed floor of
20 accepted DONEs is reached with probability (exact binomial, independent trials):

| Set | Gated trials | Expected k | P(k ≥ 20) |
|---|---|---|---|
| Primary as drafted in round 1 (56 × 2) | 112 | 20.5 | 0.58 |
| Fallback as drafted in round 1 (21 × 5) | 105 | 19.2 | 0.46 |
| Primary after round 2 (35 × 2) | 70 | 12.8 | 0.023 |
| Fallback after round 2 (3 × 5) | 15 | 2.7 | 0 |

So INSUFFICIENT_EVIDENCE was already an even-odds outcome, and after the round-2 corrections it is
the expected outcome on either set. The fallback cannot reach the floor at all. No top-up is
registered, and this draft does not change the floor or trials per task: that is the lead's
ruling before freeze.

## Open items before freeze

1. #1256 merged; gate version 3 module, reader digests and merge commit filled in.
2. The differential audit's follow-up list merged, or each item ruled on.
3. Lead ruling: primary or fallback task set. If primary, the fleet image must be re-pinned for its apps.
4. Task set pinned: the pinned importer reproduces the chosen ids, hashes and exclusions exactly.
5. R2 gate specs written from the instructions alone, by authors who did not read the #700 rows, digested, and arm (b)'s split measured.
6. Parity plan pinned: a seeded sample, scripts by a non-spec author, and a setup check on every R2 task.
7. G1 (every getter type in the chosen set), G2, G4 (and G6 if needed) implemented and pinned.
8. Lead ruling on the proposed 20 accepted-DONE floor and trials per task, given the table above.
9. Freeze as a new file, `r2-public-prereg-v1.json`. Never edit this draft in place after it is frozen.

## Frozen files this draft does not touch

The v7 pre-registration and every earlier one, `docs/product/capability-prereg/**`,
`docs/m2-scorecard.md` and its checker, and the R1 evidence pack.
