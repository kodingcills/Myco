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
| Fallback | The 3 tasks R1's fleet image (`cdba5103…`, the image `fallbackRule` calls "the current pinned fleet image") can really run: LibreOffice apps only, no os or terminal task, no setup that launches a program (51f5801c, bc2b57f3, eb303e01), 5 trials each. Round 1 listed 21. |
| Bar | 0 false DONE accepts in arm `gate-before-done`. False is decided by OSWorld's own evaluate path, never by the gate. Arms: `no-gate`, `gate-before-done`, `self-check`, as in v7. |
| Gate | `osworld-instruction` version 3 (`src/gate/osworld-fail-closed.ts`), merged by #1256 as `22e3265ae256bdeecf62b184dcf9409fbe5e630e` (2026-12-10). Module SHA-256 `7769e61d901870c0cf87bb7e7aa798143f7b9dc28d4e9ae574febc47d21af368`. The 12 reader digests (v7's 11, unchanged, plus the version 3 module) are in `gateDecision.readerModules`. |
| Fidelity gaps | G1 keeps what OSWorld scored: the file for a `vm_file` getter, and for every other getter type its returned value and SHA-256. `SCORED_FILE_NOT_KEPT` applies only when a `vm_file` was read. G2 hash task JSONs; G3 broader parity; G4 a fresh Claude config dir per trial holding only the login file, copied back to the master if it changed, and a read-only results root; G5 never an OSWorld score; G6 keep profile-task captures. |
| Analysis | Every slot gets one outcome line. An accepted DONE that cannot be graded is a false accept, in any attempt. k counts accepted DONEs on eligible trials only. The N8 attempt rule is registered, with a live ledger and at most 3 attempts. Verdicts: PASS, FAIL, INSUFFICIENT_EVIDENCE or REFUSED. |
| n | Drafted: primary 35 × 2 = 70 gated trials, fallback 3 × 5 = 15. Ruled (items 3 and 8): primary, 35 × 4 = 140 gated trials. |

## What to expect

At version 3's R1 replay rate (21 accepted DONEs in 115 graded gate trials), the proposed floor of
20 accepted DONEs is reached with probability (exact binomial, independent trials):

| Set | Gated trials | Expected k | P(k ≥ 20) |
|---|---|---|---|
| Primary as drafted in round 1 (56 × 2) | 112 | 20.5 | 0.58 |
| Fallback as drafted in round 1 (21 × 5) | 105 | 19.2 | 0.46 |
| Primary after round 2 (35 × 2) | 70 | 12.8 | 0.023 |
| Fallback after round 2 (3 × 5) | 15 | 2.7 | 0 |
| Primary as ruled (35 × 4) | 140 | 25.6 | 0.91 |

So INSUFFICIENT_EVIDENCE was already an even-odds outcome, and after the round-2 corrections it is
the expected outcome on either set. The fallback cannot reach the floor at all. No top-up is
registered.

The lead ruled on this table (request id `outer-20261211T1935Z-r2-rulings`, open items 3 and 8):
the primary set, the floor of 20 kept, and 4 trials per task. 4 is the smallest count with
P(k ≥ 20) ≥ 0.8 under the same model: 3 per task (105 gated trials) gives 0.457, 4 per task (140)
gives 0.911. The shape test recomputes both.

## Open items before freeze

> **Open item 2 is still open: 19 of 22 follow-up items have neither a merged PR nor a lead
> ruling.** R2 cannot be frozen or run until each is merged or ruled on.

The record is the `openItems` list in the JSON.

1. **Done.** #1256 merged; gate version 3 module, reader digests and merge commit filled in (merge
   commit `22e3265a`, see the Gate row).
2. **Open.** The differential audit's follow-up list merged, or each item ruled on. Status below.
3. **Ruled: primary set** (35 tasks). Fleet-image re-pin approved, as one VM job under the VM lock.
   Lead ruling `outer-20261211T1935Z-r2-rulings`, relayed in #1308. The re-pinned image is now
   registered; see "Fleet image" below. The item stays ruled, and the pin does not meet item 6.
4. **Done (#1320).** Task set pinned: the pinned importer reproduces the chosen ids, hashes and
   exclusions exactly. `src/benchmark/upstream/r2-taskset.ts` at `0ad41bee` derives the 56
   candidates, their 21 exclusions, the 35 primary tasks and the 3 fallback tasks. The JSON
   record's `basis` lists exactly what is compared, what is pinned and what is out of scope; in
   short:
   - Compared: `test/benchmark/upstream-r2-taskset.test.ts` compares the derived data with
     `taskSelection` and fails on a difference in the pin, the task list and each task's id,
     file, hash, related apps, exclusion reasons and set memberships, each exclusion's first
     reason, reasons and reason texts (clause by clause), `candidateRule.count`, the `count` and
     `countBeforeExclusion` of `primaryRule` and `fallbackRule`, every number in
     `exclusionRule.counts`, the numbers in `exclusionRule.counts.statement`'s
     primary and fallback sentences, the three fallback ids with their hashes in
     `fallbackRule.derivation`, and the count that `primaryRule.requires` (35), `provenance` (56)
     and `disjointFromR1` (56) each restate.
   - Pinned by exact text in the test, not derived: the statement's round-1 fallback history
     (21, 17, 1 and 5 tasks), the rest of `fallbackRule.derivation` (its round-1 part, and its
     last sentence on the three fallback tasks' setup steps, open types, download hosts and
     result getter), `fallbackRule.roundOneCount` (21) and the three parenthesised notes in the
     `NEEDS_LIVE_SITE` reason texts. Pinned by SHA-256: the rule wording.
   - Out of item 4's scope and not compared: every other field of `taskSelection`, the
     descriptive per-task fields `setupPrograms`, `setupOpens`, `resultGetters` and
     `expectedGetters`, the orders and the update wording the `basis` names.

   The test runs offline from a snapshot of OSWorld's git objects at the pin
   (`benchmark/upstream/r2-taskset/osworld-0ad41bee-r2-inputs.json.gz`, SHA-256 `541c14d9…`), each
   object verified by its git id back to the pinned commit.
5. R2 gate specs written from the instructions alone, by authors who did not read the #700 rows, digested, and arm (b)'s split measured.
6. **Open.** Parity plan pinned: a seeded sample, scripts by a non-spec author, and a setup check on
   every R2 task. The seeded sample and the setup-check script and record format are pinned; the
   sample's scripts and the live setup check are not. See "Parity plan (item 6)" below.
7. **Open.** G1 (every getter type in the chosen set), G2, G4 (and G6 if needed) implemented and
   pinned. G4 is done. G1 and G2 are implemented and pinned but not yet wired into the runner;
   G6 is vacuous until item 5. See "Fidelity gap tooling (item 7)" below.
8. **Ruled: keep the floor of 20 accepted DONEs, 4 trials per task, 140 gated trials.** Lead ruling
   `outer-20261211T1935Z-r2-rulings`, relayed in #1308. See "What to expect".
9. Freeze as a new file, `r2-public-prereg-v1.json`. Never edit this draft in place after it is frozen.

### Item 2: the #1186 follow-up list, item by item

Source: [#1186 c7567349629](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7567349629),
its G-loose target list by kind, then its two G-strict blockers. Recorded at main `76214369`.
Merged means a PR merged into main that closes the item. Ruled means a dated lead ruling on the
item itself. An item #1256 covers only in part stays open.

The outer-loop ruling of 2026-12-09 22:4xZ narrowed #1256 to three rules (option a) and deferred an
inheritance-resolving reader to #1257 (option b, still open). That deferral does not rule that R2
may freeze or run without those items, so they stay open here.

| # | Kind | Status | Basis |
|---|---|---|---|
| 1 | Colour class vs exact or tolerance-50 RGB | merged | #1256 at `22e3265a`: COLOR_CLASS |
| 2 | Background of slides no check names (L6) | open | ATTRIBUTE_DIFFERS covers literals on both sides only; rest deferred to #1257 (open) |
| 3 | Empty text shapes, placeholder count, layout (L1) | merged | #1256 at `22e3265a`: SHAPE_SET |
| 4 | Shape z-order (L8) | merged | #1256 at `22e3265a`: SHAPE_SET |
| 5 | Other deck structure (c82632a4) | open | not addressed by SHAPE_SET; no PR or ruling |
| 6 | Geometry of shapes no check names (L2) | open | ATTRIBUTE_DIFFERS covers literals on both sides only; rest deferred to #1257 (open) |
| 7 | Position thresholds and object geometry vs gold | open | no PR or ruling |
| 8 | Run formatting outside the checked attributes (L3) | open | ATTRIBUTE_DIFFERS covers literals on both sides only; rest deferred to #1257 (open) |
| 9 | Paragraph alignment, level, count, whitespace (L4) | open | alignment of literals on both sides only; rest deferred to #1257 (open) |
| 10 | Bullets on unnamed paragraphs (L5) | open | bullet of literals on both sides only; rest deferred to #1257 (open) |
| 11 | Table-cell formatting and structure (L7) | open | deferred to #1257 (open) |
| 12 | Other formatting (target attributes the spec leaves open) | open | no PR or ruling |
| 13 | Writer formatting through styles or docDefaults (L9) | open | Writer gets COLOR_CLASS only; deferred to #1257 (open) |
| 14 | Other direct-vs-effective reads | open | within #1257's scope (open) |
| 15 | Whitespace-only runs (L10) | open | no PR or ruling |
| 16 | Writer structure (page breaks, tables, empty paragraphs, index, runs, containers) | open | no PR or ruling |
| 17 | Text the gate leaves open | open | no PR or ruling |
| 18 | Letter case the gate leaves open | open | no PR or ruling |
| 19 | Table cell content | open | no PR or ruling |
| 20 | Media identity and slide | open | no PR or ruling |
| 21 | G-strict: c82632a4, the seed diff refutes every picture insert | open | version 3 never turns a refusal into an accept; no PR or ruling |
| 22 | G-strict: K1, the gate judges the DONE-time file, OSWorld saves first | open | no PR or ruling |

Totals: 3 merged, 0 ruled, 19 open.

## Parity plan (item 6)

The record is `parity.plan` in the JSON. Item 6 stays **open** until the live setup check has run
and the sample's scripts exist with their author record.

| Part | Status | Record |
|---|---|---|
| Seeded sample | Pinned | Seed `20261210`, 10 of the 35 primary tasks, by `parity.sampleRule`. `src/benchmark/upstream/r2-parity-sample.ts` reimplements Python's `random.Random(seed).sample`; `test/benchmark/upstream-r2-parity-plan.test.ts` derives the primary set from the pinned snapshot and re-draws the sample with it and with python3's own `random`. |
| Scripts by a non-spec author | Open | No sample scripts and no R2 gate spec exist yet, so the two author sets cannot be compared. `parity.plan.sampleScripts.requirement` states what must hold before freeze. The item-6 tooling's author is recorded in `parity.plan.toolingAuthor`; that session writes no R2 spec. |
| Setup check on every R2 task | Script pinned; run pending | `scripts/r2-setup-check.py` runs each primary task's setup on a fresh desktop on the pinned image, with no agent, and requires each path the setup downloads or opens to be of the kind the config's own steps leave there: a non-empty regular file; a directory where the config's own `mkdir`, `unzip -d` or `tar -C` made the folder it opens; absent where a later step `rm`s a downloaded archive (`parity.plan.setupCheck.procedure`). Fakes-only test: `test/benchmark/r2-setup-check.test.ts`. All 35 results are `pending-live-run`. |
| Reference environment | Not pinned here | As `parity.reference`. |

The coordinator runs the setup check on the R2 host (arm64 colima, containerd image store), under
the VM lock, with `OSWORLD` an OSWorld checkout at `0ad41bee` with the providers patch applied,
`OSWORLD_VENV` OSWorld's host-side venv and `MYCO` a Myco checkout at the main commit that holds
this plan:

```sh
mkdir -p "$HOME/Projects/myco-runs/r2-setup-check" && cd "$OSWORLD" && DOCKER_CONTEXT=colima MYCO_FLEET_IMAGE=myco-osworld-desktop@sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157 "$OSWORLD_VENV/bin/python" -I -B "$MYCO/scripts/r2-setup-check.py" --osworld . --out "$HOME/Projects/myco-runs/r2-setup-check/r2-setup-check.json"
```

It exits 0 only when all 35 tasks pass. A task that fails refuses the freeze and is never dropped
after it.

**Known blocker, from the fakes-only test (not a run):** 47f7c0ce and 881deb30 fetch their
Hugging Face assets at revisions `0e9ac70d…` and `249d2aa7…` of the pinned dataset, not the pinned
revision `e28460ae…`. `hf_asset_pin` refuses both (`HF_ASSET_REVISION_UNPINNED`). Per-task pins
in the setup layer resolve it (lead ruling `outer-20261214T1220Z-881deb30`; measured evidence #1308
issuecomment-7698068192): 47f7c0ce at `e28460ae…`, where its files are byte-identical to
`0e9ac70d…`, and 881deb30 at its own `249d2aa7…`, each of their 24 files pinned by SHA-256 and
size (`hf_task_pins.py`); a mismatch is refused, never scored. A trial runner that loads only
`hf_asset_pin` still refuses both. They are not dropped (`parity.plan.setupCheck.knownBlocker`). The check covers files only: Thunderbird's donation tab (issue 1330) is outside it. If
issue 1330's fix changes the image, the check runs again on the new pin.

## Fidelity gap tooling (item 7)

The record is `fidelityGapControls` and `openItems` item 7 in the JSON. Lead ruling
`outer-20261214T0300Z-fresh-g4` ([#1308 c7686136444](https://github.com/kodingcills/Myco/issues/1308#issuecomment-7686136444))
settled G4 and kept the narrow readings of G1 and G2. Item 7 stays **open** until G1 and G2 are
wired into the runner.

| Gap | Status | Record |
|---|---|---|
| G1 keep what OSWorld scored | Implemented and pinned; not wired | `src/benchmark/upstream/myco_r2_scored.py` (runner side, beside `hf_asset_pin.py`; never in the agent's route directory) keeps, for each getter the evaluator calls, the value `keptValueByGetter` names, under `<run>/osworld-scored/`, read-only. Its digests go in `<run>/osworld-scored/manifest.json`, which names the run stamp's `sha256`; the sealed stamp is untouched. Getter index: `result-<i>` / `expected-<i>`. All 10 getter types the primary set uses are covered, the inventory derived from the pinned snapshot. Test: `test/benchmark/r2-scored-keep.test.ts`. |
| G2 hash the task file | Implemented and pinned; not wired | Same module and manifest (`taskFile`). Before the rewrite: SHA-256 of the file's bytes, which must equal `taskFileSha256` (`TASK_FILE_NOT_PINNED`). After it: SHA-256 of the rewritten task's canonical JSON (sorted keys, no spaces, UTF-8). |
| G4 isolate the Claude config dir | Done | Reworded per the ruling (the defect: [#1308 c7685480063](https://github.com/kodingcills/Myco/issues/1308#issuecomment-7685480063), 02:22:47Z). R2 mode of `scripts/r1-evidence-drive.sh` with `scripts/r2-claude-config.sh`: a fresh dir per trial whose only entry at launch is the login file (`cp`, mode 600); a changed login copied back atomically over the master, an unchanged one left alone; the dir removed. The stamp, `drive-logs/<run id>/claude-config.json`, holds entry names and `removedAtEnd` only. The results root is mounted read-only except the run's own directory. `PAID_ROUTE_ENV` still refuses `CLAUDE_CODE_OAUTH_TOKEN`. |
| G6 profile captures | Vacuous for now | No R2 gate spec exists yet (item 5). |

**Not wired yet (G1, G2).** The runner calls the keeper only through a runner-patch hunk and the
staged route-module list. Both are R1 surfaces the R1 grader pins, so the wiring needs R2's own
route-module list and a grader read of the manifest. That is listed in `freezePreconditions`.

The 2-trial plumbing check on the R2 host (trial 2 must log in after trial 1) is the
coordinator's. It is never evidence.

## Fleet image

R2 runs on the image that passed #1316's post-merge steps 3 to 6 (#1316 comment 7665647158),
pinned by its local image ID the way R1's image is pinned. Outer-loop ruling
`outer-20261213T0442Z-r2-platform-disk`: R2 runs on the coordinator Mac's arm64 colima, as R1 did;
the image stays on the R2 host, with no registry; amd64 portability stays with #1329 and does not
block R2. The JSON record is `harness.provider`, and `src/benchmark/upstream/prereg.ts` holds the
same value as `R2_FLEET_IMAGE_DIGEST`.

| Field | Value |
|---|---|
| Image ID | `sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157` |
| Reference (`MYCO_FLEET_IMAGE`) | `myco-osworld-desktop@sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157` |
| Platform | linux/arm64, unpinned apt; rebuild is not byte-reproducible |
| Tarball | `myco-osworld-desktop-c9d4de84-linux-arm64.tar`, 737783808 bytes, SHA-256 `87662d882bbdac8ceacf79f6d9961cda6cefa046381bbf05550f0ae518a025dc`, kept on the R2 host |
| Build commit | `7b2a861731c0f3f5c4fd68d3ec9eaa15015f7c68` (#1316's merge), attributed from timing, inputs established; build context tree `5028c113` |
| Image store | containerd (`io.containerd.snapshotter.v1`); the R2 host must keep it |
| Restore drill | Passed on the R2 host, 2026-12-13 (#1332 comment 7669961112): the loaded ID equals the image ID, linux/arm64 |

The build's inputs are established: the build context's git tree is the same at 7b2a8617 and at
#1316's last four branch commits (318cb075, the merge e08e5baf, 3262f19e and 9723edb2), and the
files the image copied in match that tree. Which of those commits the build ran at is attributed
from timing, not proven: the coordinator's worktree moved to 7b2a8617 at 2026-12-12T05:34:40Z,
17 s after the merge, and the image's built layers completed between 2026-12-12T05:35:56Z and
2026-12-12T05:38:25Z; the image records no commit. No comment on #1316 reports the build or the
image tests (post-merge steps 1 and 2) for this image.

The tarball has been loaded back once, in a restore drill the coordinator ran on the R2 host
(#1332 comment 7669961112, 2026-12-13T09:42:34Z to 2026-12-13T09:43:08Z). `docker load` into a
scratch colima profile on the containerd image store (`io.containerd.snapshotter.v1`) gave the
loaded ID `sha256:c9d4de84517320cf9f13062349f2684075ec9cd7f839e5ba8c602346c8c20157`, equal to the
pin, linux/arm64. The image ID is a manifest digest, so a load reproduces it only on a containerd
image store; on the classic store the loaded ID would be the config digest. The R2 host must keep
the containerd image store. If issue 1330's fix changes the image, its ID changes, and this pin and
steps 3 to 6 must be redone.

## Frozen files this draft does not touch

The v7 pre-registration and every earlier one, `docs/product/capability-prereg/**`,
`docs/m2-scorecard.md` and its checker, and the R1 evidence pack.
