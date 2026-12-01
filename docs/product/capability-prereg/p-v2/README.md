# Track P pre-registration p-v2 (Cross-app workflows) — DRAFT

Draft pre-registration for capability track P (GitHub #858). It moves track P off the
Myco-authored task set `xa-v2` onto a public one: the OSWorld `multi_apps` tasks that involve
LibreOffice, at OSWorld pin `0ad41bee`. **Status: draft.** It is not frozen and not ratified.
Nothing has run under it, and no result is claimed. `p-v1` (`../p-v1/`) is kept unchanged.

## Files

- `prereg.json`: the bar, the task set, the arms and grading, placement, assets, the required
  checkpoint oracles, the analysis files and their SHA-256, and `leadRulingPending`.
- `prereg.sha256`: SHA-256 over the canonical JSON (keys sorted, no whitespace) of
  `prereg.json` (p-v1's rule).
- `upstream-snapshot.json`: facts read from OSWorld at the pin for all 101 `multi_apps` ids in
  `evaluation_examples/test_all.json` order: each task config's path and SHA-256, raw
  `related_apps`, config step types, launched programs, URL sources, evaluator getters and
  functions. It records the SHA-256 of `test_all.json` and of `LICENSE`. The committed file is
  schema `/2` (every http(s) URL in any string of the task config), re-extracted from an
  OSWorld checkout at the pin.
- `tasks.json`: the selected tasks, built from the snapshot by
  `src/benchmark/p-v2-select.ts`. Never edit it by hand: `check` rebuilds it and refuses drift.

```
npx tsx scripts/p-v2.ts snapshot <osworld-checkout>   # refuses a checkout not at the pin
npx tsx scripts/p-v2.ts manifest
npx tsx scripts/p-v2.ts check
npx tsx scripts/p-v2.ts digests
npx tsx scripts/p-v2.ts analyze <pack.json>
```

## Selection rule (n = 56)

Every `multi_apps` id at the pin whose `related_apps`, trimmed, lower-cased and mapped through
the alias table (`libreoffice_calc`/`calc`, `libreoffice_writer`/`writer`,
`libreoffice_impress`/`impress`, `libreoffice` = unspecified), names at least one LibreOffice
app. Nothing else is looked at, and the exclusion list is empty. Of 101 `multi_apps` ids, 56 are
selected: calc 31, writer 27, impress 8, unspecified 1; 9 name two or more LibreOffice apps; 1
is infeasible (`6d72aad6`). The narrower reading ("two or more LibreOffice apps", n = 9) is
listed as a pending ruling: it cannot reach 5 discordant tasks with useful power.

## Placement and assets (per task, in `tasks.json`)

- **Placement** is `fleet` only when every app, config step, launched program and evaluator
  getter is on #741's fleet image (LibreOffice only; no terminal, file manager, browser or mail
  client). Anything else, or anything unknown, is `vm` with one reason code per cause. 4 tasks
  are `fleet`, 52 are `vm`. Fleet placement is eligibility only: #741's parity check has not run.
- **Licence.** Task configs are Apache-2.0 (OSWorld's LICENSE at the pin). The snapshot
  records every http(s) URL in each task config, so every task's source list is complete
  (`sourcesComplete: true` for 56 of 56).
  - Gold files: 42 tasks have a `cloud_file` getter, whose `path` is "the url to download
    from" (`desktop_env/evaluators/getters/file.py:55` at the pin). All 49 such URLs are on
    `huggingface.co/datasets/xlangai/ubuntu_osworld_file_cache`.
  - A `cache_file` getter (`e1fc0df3`, `415ef462`) names no URL. Its `path` is a "relative path
    in cache dir" (`file.py:235`), the stdout file a command step writes there
    (`desktop_env/controllers/setup.py:679-680`).
  - 53 of 56 tasks name the huggingface.co file cache (config downloads, a Drive upload, gold
    files). One task (`5990457f`) is graded against a live web page (`scholar.google.com`).
  - The other web pages listed are not files: a task's `source` field (14 tasks), browser tabs
    a setup step opens (9 tasks) and a page an instruction names (2 tasks). `6d72aad6`
    (infeasible) names only web pages.
  - `2373b66a` and `e1fc0df3` name no URL and are recorded `none` (`2373b66a` installs a system
    package with apt, a package install, not a task file).
  - No per-file licence is stated at the pin, so every task with a source is recorded
    `UNVERIFIED`, under #741's pending `asset-license` ruling. No asset was downloaded.

## Arms, grading and the bar

`B` (C1: one end-state gate check, no checkpoints, no retry) and `B+P` (per-step gate
checkpoints plus one retry from the last verified checkpoint). **Both are graded on the end
state by OSWorld's own evaluator** (`DesktopEnv.evaluate()` at the pin); a pass is a score of
exactly 1.0. The pack carries that score as `upstreamScore`. Turning upstream's `result.txt` into
it is the run harness's job, through `src/benchmark/upstream/r1-grade.ts` (on main since #818).
The p-v2 modules do not import it and read no `result.txt` themselves.

The bar is `capability-spec-2.md` §P lines 326-331, as written: (1) exact one-sided McNemar on
verified, p ≤ 0.05 with at least 5 discordant tasks; (2) only if 1 is shown, steps per verified
task, paired-bootstrap one-sided 95% upper bound of `B+P`/`B` below 1.0. Guardrail: zero gate
false-verifieds over `B+P` trials (the gate's end verdict or final checkpoint `verified` while
the upstream score is not 1.0).

## Required work: per-step checkpoint oracles

None is built. `tasks.json` lists 10 oracle families (one per app a task touches:
`lo-calc-saved-state`, `lo-writer-saved-state`, `lo-impress-saved-state`, `fs-state`,
`chrome-state`, `thunderbird-state`, `image-file-state`, `pdf-file-state`, `vlc-state`,
`vscode-state`) and which tasks need each. **Each must pass the R5 oracle-mutation self-test on
its claimed classes before any `B+P` trial uses it.** OSWorld tasks define no steps, so each
task also needs a pre-declared step split.

## Analysis (through the shared guard, #716)

`src/benchmark/p-v2-analysis.ts`, in order: the shared guard
(`src/capability/analysis-guard.ts`) first, on the pack's recorded hash and the hash of the
pre-registration committed at its `preregCommit` (refused: nothing computed); structural
refusals; simulated rows refused (a planner other than the pre-registered id, or a `simulated`
marker that is not exactly `false`); **harness faults are never agent outcomes**: any
`harnessFault` row leaves the pack undecided (`harness-fault-rerun`) until re-run; design
(each task once per arm, ordinals in schedule); pending rulings (`lead-ruling-pending`, exit 3,
nothing computed); then the bar, with `shown` only through the guard's `guardedVerdict`. The
statistics are p-v1's, imported unchanged and pinned.

While `leadRulingPending` is not empty, no pack is decided. Rows are experiment rows, never R1
evidence; simulated, MOCK, smoke and plumbing rows never count. No live run: own-authored
content (step splits, checkpoint oracles) does not run live before a #671 keep verdict, and no
run starts before the lead's GO for track P.
