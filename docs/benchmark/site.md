# Benchmark site (false-completion results)

Track G, #667. This page says how the static false-completion site is built, what it may
show, and what it refuses. The code is `src/benchmark/site/`; the CLI is
`scripts/benchmark-site.ts`.

The site is one static page, built from the repository locally and in CI. There is no deploy,
no hosting and no publish step: nothing is published before the M2-end announcement. There is
no leaderboard and no third-party row.

## Build it

```sh
TSX_DISABLE_CACHE=1 pnpm exec tsx scripts/benchmark-site.ts --out <new dir> [--ref <git ref>] [--identity-file <file>]
```

`TSX_DISABLE_CACHE=1` is required: without it the CLI refuses, because tsx would otherwise read
transformed code from its cache in the temp directory, and a cached entry can stand in for any
source file.

It writes `index.html`, `results.json` and `SHA256SUMS` into `--out` (absent, or an empty
directory; put it outside the checkout, or the next build sees it as an untracked file), each
with mode 0644. Exit 0 prints a JSON summary. Exit 1 means the build was refused: every finding
is listed and nothing is written. Exit 2 is a usage error. One failure is not a listed finding:
if `scripts/benchmark-site.ts` itself no longer parses, Node prints the syntax error and exits 1,
and nothing is written.

## Same commit, same bytes

The site is a pure function of one commit. The data (packs, task set, grader code, public
pages) is read from the commit. The rules are code, and they run from the checkout: the result
rule, the admission allowlist (`ADMITTED_TASK_SETS`), the planner allowlist
(`EVIDENCE_PLANNERS`), the grader version (`GRADER_VERSION`), the task-set pin
(`PUBLISHED_TASK_SETS`), the M2 evidence check, and the task-set binding (which reads
`tasks.jsonl` from the checkout). So the build runs **only from a clean checkout of the commit it
builds** (`src/benchmark/site/checkout.ts`), and refuses, with every finding listed, unless:

- `--ref` names the checked-out commit (`HEAD`);
- the **raw bytes** of every file in HEAD's tree, read from disk, are the commit's. The checker
  computes git's blob id of each file's bytes itself (what `git hash-object --no-filters`
  computes) and compares it with the id HEAD's tree names. git runs with replace objects off
  (`--no-replace-objects`, `GIT_NO_REPLACE_OBJECTS=1`), and no filter, attribute, line-end
  conversion, stat setting or index flag takes part. So each of these is a listed finding,
  though `git status` calls the checkout clean: a `git replace` ref with a hard reset, a
  smudge/clean filter, and a same-size edit under `core.trustctime=false` and
  `core.checkStat=minimal`. Files that differ only by CRLF line ends (a checkout with
  `core.autocrlf=true`) are one finding that names the fix: clone with
  `git clone -c core.autocrlf=false`;
- `git status` lists no change, staged or not, and no untracked file, anywhere in the
  repository;
- no tracked file is marked assume-unchanged or skip-worktree (git cannot see an edit to one).

The CLI also sets `GIT_NO_REPLACE_OBJECTS=1` for every git it starts, so the commit reader reads
the objects the commit names: a replace ref cannot swap the data of the stamped commit for
another's. Then the code that runs and every file the build reads are that commit's. To build
another commit, check it out and build there (for example `git worktree add <dir> <ref>`); that
build runs that commit's rules and values. The CLI loads the checker inside a try and runs it
before it loads any of the site's code, so a dirty file (an edited allowlist, an edited
`tasks.jsonl`, a file that no longer parses, a checker that no longer parses) is a listed
finding. The one exception is the CLI file itself (above).

**The trust base, stated.** This check cannot vouch for what it runs inside, or what runs before
it:

- **The checker and the CLI as they are on disk** (`src/benchmark/site/checkout.ts`,
  `scripts/benchmark-site.ts`). They run before they can check anything, so an edit to either
  can make it report nothing. No local check can catch that, and the same operator could edit
  `index.html` anyway. The CI job builds from a fresh clone of the commit, and **CI is the
  publication path**.
- **`node_modules`**, tsx and esbuild among them (installed from the committed lockfile; CI
  installs with `--frozen-lockfile`), and any `node_modules` directory Node's module resolution
  reaches.
- **The environment** (`NODE_OPTIONS`, `GIT_*` and the like), **the git binary** with the object
  store it reads HEAD's tree from, and **the Node runtime**.

tsx's on-disk cache is closed rather than trusted: the CLI refuses unless `TSX_DISABLE_CACHE=1`
is set. The output bytes do not depend on the time zone, the locale, the umask or the clone
path.

Why not read the values from `--ref` while running the checked-out code: the rules are code, so
"the ref's rules" means running the ref's code, which is what checking the ref out does. A second
path that runs another commit's code implicitly would also need that commit's dependencies.

## What the page shows

| Section | Source, read from the commit |
|---|---|
| Results | Committed M2 evidence packs under `docs/research/experiments/m2-*`, rechecked at build time (below). With none, it says **No verified results yet** and shows no number |
| Task set | fc-v1's `tasks.jsonl`, checked against its published SHA-256 pin (`src/benchmark/published-tasks.ts`) before it is read |
| Grader | `false-completion-grader/1`, with the SHA-256 of every module of `scripts/benchmark-grade.ts` and its imports (the release's own import walk). Every module must be that CLI or lie in `src/benchmark/grade/` or `schemas/`, or the build is refused; with the independence test (`test/benchmark/independence.test.ts`) that is what lets the page say the grader shares no code with the gate |
| Methodology | The release's public pages, rendered from `docs/benchmark/public/`: `README.md`, `task-set-card.md`, `grading-protocol.md` |

`reproduce-linux.md` is left out, as the release bundle leaves it out: its shell examples hold
a temp-directory path the leak scan refuses. Links to it keep their label only.

## The result rule

A result line states its task set, n, model, baseline, grader, and live or mock (REAL-NUMBERS
rule 6 on #667). A number appears only when all of these hold:

1. **It comes from a committed, digest-verified pack.** The checkout is the commit (above), and
   every file of the pack, at any depth, and its attempt anchor are pinned by SHA-256 in the
   pack's committed digest manifest, `docs/research/experiments/pack-digests/<pack>.sha256`. A
   pack without one, or with any file missing, extra or changed, yields no number. The
   manifest's raw bytes must equal the canonical manifest's bytes exactly (no decoding comes
   first), and the digest shown for a pack is the SHA-256 of the committed manifest file, byte
   for byte. The R1 ledger pin (`checkPack`) counts in addition, never instead. See "Pinning a
   pack" below.
2. **The pack passes the M2 evidence check, recomputed now.** `readPack` and `checkPack`
   (`src/m2/evidence.ts`: schemas, the attempt ledger's pinned head against its host-side
   anchor, the task-set binding, every R number) and the provenance check
   (`src/m2/provenance.ts`), exactly as `scripts/m2-evidence-check.ts` runs them. Every row is
   recomputed from the pack; the site types no number.
3. **The run was live.** Every trial ran a Claude model id (`EVIDENCE_PLANNERS`). A MOCK,
   simulated, smoke, plumbing, experiment, dry-run or test-fixture number is refused:
   - by a marker (`SIMULATED`, `EXPERIMENT`, `MOCK`, `SMOKE`, `PLUMBING`, `DRY_RUN`, `FIXTURE`)
     ANYWHERE in the pack, at any depth, as a file or a directory name, in any case
     (`runs/SIMULATED`, `runs/0/SIMULATED`);
   - by its rows (`plumbing`, `experiment`, a `simulated:` planner), or a corrections A/B
     manifest;
   - by a non-result label. Identifiers are read for a label anywhere in them, glued to other
     letters or digits too: the pack's directory name, every path in the pack, the trial keys,
     and every field of the result line (`m2-mock2`, `m2-smoketest`, `SIMULATED_RUN`). The labels
     are `mock`, `simulat…`, `smoke`, `plumbing`, `experiment`, `dry-run`, `fixture`, `synth…`,
     `placeholder`, `test`, `fake`, `stub` and `demo`, and the whole words `sim` and `dry`
     (`m2-r1-sim`). `test` is skipped only where the whole word it sits in is a listed ordinary
     word (`ORDINARY_TEST_WORDS`: `latest`, `attestation`, `contest` and a few more), so
     `attestation.json` and `latest.json` are shown while `unittest`, `selfTest`, `testrun` and
     `latestTest` stay labels; any unlisted word that holds `test` is refused. Prose (the pack's `README.md`, cause details, grade reasons) is read for a
     label written as a label, in upper case (`MOCK`, `SIMULATED`, `DRY RUN`), the form
     REAL-NUMBERS rule 3 requires. Lower-case prose is not read as a label: the grader's own
     reasons say "differ from the fixture", and a live pack's README describes its fixtures.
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
Each of these is a listed finding too: a symlink anywhere under `docs/research/experiments/` in
the commit; a pack whose check cannot run; a pack path that is not printable ASCII, or that holds
a space or a backslash (so a look-alike name, such as a fullwidth or Cyrillic letter in
`SIMULATED`, cannot pass as an ordinary file); an attempt anchor or a digest manifest with no
pack; and any other file in `attempt-anchors/` or `pack-digests/`.

## Pinning a pack

A pack's digest manifest lists every file of the pack and its attempt anchor, one
`<sha256>  <path>` line each, paths relative to `docs/research/experiments`, sorted by path
(byte order). The canonical form, compared byte for byte: printable ASCII only, a lower-case
64-digit digest, two spaces, the path, and LF; no byte-order mark, no carriage return, no
trailing whitespace, no empty line, and a final newline. It is exactly what `sha256sum` prints
for those files in that order, so anyone can check a pack with coreutils alone:

```sh
cd docs/research/experiments
{ find m2-example -type f; ls attempt-anchors/m2-example.jsonl; } | LC_ALL=C sort | xargs sha256sum > pack-digests/m2-example.sha256
sha256sum -c pack-digests/m2-example.sha256
```

(Leave out the `ls` part for a pack without an anchor.) The manifest sits outside the pack
directory, so `scripts/m2-evidence-check.ts` and its layout check read the pack unchanged.
`npx tsx scripts/m2-pack-digests.ts write <pack dir>` writes it, last, once the pack is complete
(#814; `src/m2/pack-digests.ts`, the one place a manifest is written), and refuses a simulated,
experiment, halted or interrupted pack. The manifest is committed together with its pack; see
`docs/benchmark/pilot-runbook.md`, "Finalizing a pack". `scripts/m2-evidence-check.ts` checks
it with this page's own check, so the two agree.

The output is leak-scanned with the release's scan before anything is written: host paths,
this machine's user and host names, the strings in `--identity-file`, and secret-shaped
strings.

**Limit, stated.** The planner field is a declared string, as `src/benchmark/check.ts` says. A
pack that copies real task rows under a Claude planner id passes the checks above. The
admission allowlist and review guard against that, not the code.

## CI

Job `benchmark site (verified results only)` (`docs/ci.md`) runs on every PR. It builds the
site twice from a fresh clone of the commit, with `TSX_DISABLE_CACHE=1`, requires the two
outputs to be byte-identical, and checks `SHA256SUMS`. It fails on any refused row or pack. It is
not required, and it uploads nothing. A fresh clone is outside every local defeat above, which is
why CI, not a local build, is the publication path.

Tests: `test/benchmark/site.test.ts` feeds each non-result kind (MOCK, SIMULATED, a scripted
planner, smoke, plumbing, experiment, a corrections A/B pack, a test-fixture task set, another
grader, a broken ledger pin, a marker deep in `runs/`, a pack that is not pinned or was edited
after pinning, a manifest that is not byte-canonical, a non-ASCII pack path, an anchor or
manifest with no pack, a label in a name, path, trial key, cause, reason or README) and checks
that each refuses the build and writes nothing. A live, checked, pinned fc-v1 pack under a
test-only admission is the positive control. The CLI cases run the real CLI in a temp git
repository made from the checkout: an uncommitted allowlist edit, a dirty `tasks.jsonl`, a file
that no longer parses, untracked files and symlinks, `--ref` naming a commit with another
allowlist, planner list and grader version, a replace ref with a hard reset, a smudge/clean
filter, a same-size edit under relaxed stat settings, a CRLF checkout and a missing
`TSX_DISABLE_CACHE=1` are each refused with a listed finding.
