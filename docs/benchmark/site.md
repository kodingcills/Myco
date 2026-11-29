# Benchmark site (false-completion results)

Track G, #667. This page says how the static false-completion site is built, what it may
show, and what it refuses. The code is `src/benchmark/site/`; the CLI is
`scripts/benchmark-site.ts`.

The site is one static page, built from the repository locally and in CI. There is no deploy,
no hosting and no publish step: nothing is published before the M2-end announcement. There is
no leaderboard and no third-party row.

## Build it

```sh
pnpm exec tsx scripts/benchmark-site.ts --out <new dir> [--ref <git ref>] [--identity-file <file>]
```

It reads from the commit `--ref` names (default `HEAD`), never from the working tree, and
writes `index.html`, `results.json` and `SHA256SUMS` into `--out` (absent, or an empty
directory). Exit 0 prints a JSON summary. Exit 1 means the build was refused: every finding is
listed and nothing is written. Exit 2 is a usage error. The same commit gives the same bytes.

## What the page shows

| Section | Source, read from the commit |
|---|---|
| Results | Committed M2 evidence packs under `docs/research/experiments/m2-*`, rechecked at build time (below). With none, it says **No verified results yet** and shows no number |
| Task set | fc-v1's `tasks.jsonl`, checked against its published SHA-256 pin (`src/benchmark/published-tasks.ts`) before it is read |
| Grader | `false-completion-grader/1`, with the SHA-256 of every module of `scripts/benchmark-grade.ts` and its imports (the release's own import walk) |
| Methodology | The release's public pages, rendered from `docs/benchmark/public/`: `README.md`, `task-set-card.md`, `grading-protocol.md` |

`reproduce-linux.md` is left out, as the release bundle leaves it out: its shell examples hold
a temp-directory path the leak scan refuses. Links to it keep their label only.

## The result rule

A result line states its task set, n, model, baseline, grader, and live or mock (REAL-NUMBERS
rule 6 on #667). A number appears only when all of these hold:

1. **It comes from a committed pack.** A pack file that is untracked or modified in the
   working tree refuses the build.
2. **The pack passes the M2 evidence check, recomputed now.** `readPack` and `checkPack`
   (`src/m2/evidence.ts`: schemas, the attempt ledger's pinned head against its host-side
   anchor, the task-set binding, every R number) and the provenance check
   (`src/m2/provenance.ts`), exactly as `scripts/m2-evidence-check.ts` runs them. Every row is
   recomputed from the pack; the site types no number.
3. **The run was live.** Every trial ran a Claude model id (`EVIDENCE_PLANNERS`). A MOCK,
   simulated, smoke, plumbing, experiment, dry-run or test-fixture number is refused: by its
   marker file (`SIMULATED`, `EXPERIMENT`, `MOCK`, `SMOKE`, `PLUMBING`, `DRY_RUN`, `FIXTURE`), by
   its rows (`plumbing`, `experiment`, a `simulated:` planner), by a corrections A/B manifest,
   or by a non-result label anywhere in the line, the pack's directory name included.
4. **One task set, one model, the committed grader.** Grade rows from any other grader version
   are refused.
5. **The task set is admitted.** `ADMITTED_TASK_SETS` in `src/benchmark/site/results.ts` is an
   allowlist, and it is **empty**. The site-specific ruling on #667: results come from the
   public OSWorld and WindowsAgentArena subsets graded by their own evaluators (#675, not
   imported yet), and a Myco-authored set appears only where the value audit (#671) keeps it.
   That audit (`docs/benchmark/task-set-audit-2026-11-27.md`) is binding before results, and
   fc-v1's 35 "fix" tasks are not fixed yet. Admitting a set is a reviewed Tier 2 change to that
   allowlist, with the reason.

Any refused row or pack refuses the whole build. A refused number is never left out quietly.

The output is leak-scanned with the release's scan before anything is written: host paths,
this machine's user and host names, the strings in `--identity-file`, and secret-shaped
strings.

**Limit, stated.** The planner field is a declared string, as `src/benchmark/check.ts` says. A
pack that copies real task rows under a Claude planner id passes the checks above. The
admission allowlist and review guard against that, not the code.

## CI

Job `benchmark site (verified results only)` (`docs/ci.md`) runs on every PR. It builds the
site twice from the checked-out commit, requires the two outputs to be byte-identical, and
checks `SHA256SUMS`. It fails on any refused row or pack. It is not required, and it uploads
nothing.

Tests: `test/benchmark/site.test.ts` feeds each non-result kind (MOCK, SIMULATED, a scripted
planner, smoke, plumbing, experiment, a corrections A/B pack, a test-fixture task set, another
grader, a broken ledger pin, an uncommitted file) and checks that each refuses the build and
writes nothing. A live, checked fc-v1 pack under a test-only admission is the positive
control.
