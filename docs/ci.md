# CI

Myco's CI is GitHub Actions, in `.github/workflows/`. It is built so a pull request
from a fork runs the same checks as a maintainer's branch, with no secrets and a
read-only token (TIF-241).

## What runs on a pull request (including forks)

Every workflow that runs on a pull request is triggered by `pull_request`, never by
`pull_request_target` or `workflow_run`. `macos-post-merge.yml` has no pull-request
trigger at all: it runs on pushes to `main` and nightly ([macOS jobs on PRs](#macos-jobs-on-prs)). On a fork PR GitHub runs the fork's code with a read-only
`GITHUB_TOKEN` and passes no repository secrets. No job here reads a secret, so
nothing is skipped or fails for lack of one.

| Workflow | Job (check name) | Runs on fork PRs | Required on `main` |
| --- | --- | --- | --- |
| `ci.yml` | `ci plan (path classes)` | yes | no |
| `ci.yml` | `secret scan (gitleaks)` | yes | yes |
| `ci.yml` | `ci hygiene (workflows)` | yes | no |
| `ci.yml` | `check (ubuntu-latest)`, `check (macos-latest)` | yes (every run except a draft's `affected` run); report their shards' result ([Check shards](#check-shards)) | yes |
| `ci.yml` | `check shard 1/2 (ubuntu-latest)`, `check shard 2/2 (ubuntu-latest)` | yes (same condition as `check`); `check (ubuntu-latest)` reports their result ([Check shards](#check-shards)) | no, by name |
| `ci.yml` | `check shard 1/2 (macos-latest)`, `check shard 2/2 (macos-latest)` | yes (same condition as `check`); `check (macos-latest)` reports their result ([Check shards](#check-shards)) | no, by name |
| `ci.yml` | `check affected (ubuntu-latest)` | only a draft PR's `affected` run ([Draft PRs](#draft-prs-affected-mode)) | no, by design |
| `ci.yml` | `myco-agent tests (ubuntu-latest)` | yes | yes |
| `ci.yml` | `runtime guest agent tests (ubuntu-latest)` | yes | yes |
| `ci.yml` | `linux path (ubuntu-latest)` | yes, when the plan says so | no |
| `ci.yml` | `newcomer path (ubuntu-latest)` | yes, when the plan says so (same condition as `linux path`) | no |
| `ci.yml` | `safe parallelism (ubuntu-latest)` | yes (every PR; not gated by the plan) | no |
| `ci.yml` | `m2 evidence and scorecard` | yes, when the plan says so | no |
| `ci.yml` | `strict isolation (ubuntu-latest)` | yes | no |
| `ci.yml` | `benchmark release (bundle alone)` | yes (every PR; not gated by the plan) | no |
| `ci.yml` | `upstream evaluators (osworld, waa)` | yes, unless the plan is docs-only | no |
| `ci.yml` | `fleet image (build, controller answers)` | yes, unless the plan is docs-only | no |
| `ci.yml` | `viewer verdict budget (macos-latest)`, `viewer verdict budget (ubuntu-latest)` | only with the `perf` label | no |
| `attribution-guard.yml` | `attribution guard` | yes | yes (not listed in `scripts/ci-required-checks.json`) |
| `tif-170-race-diagnostics.yml` | `race x1` | only when the PR touches its paths | no |
| `macos-post-merge.yml` | `myco-agent tests (macos-latest)`, `newcomer path (macos-latest)` | never (pushes to `main` and nightly only) | no |

- **Check: a browser for the replay page check.** Both ubuntu and macOS check shards and
  `check affected` install
  Chromium (headless shell) before any test step, in every mode, with the same cache and
  install as the viewer verdict budget job: `test/watch/scrubber-e2e.test.ts` (RS-04,
  #715) drives the replay page in a real browser under vitest. Without a browser that file
  fails, never skips (`test/watch/scrubber-e2e-browser.test.ts` runs it with none and
  checks). `test/ci-hygiene/test_ci_plan.py` pins the steps.
- **Secret scan.** gitleaks 8.30.1, downloaded and checked against a pinned SHA-256
  (it matches upstream's `gitleaks_8.30.1_checksums.txt`). It scans only the commits
  the PR adds, with findings redacted in the log. Enable the same check locally with
  `git config core.hooksPath .githooks`.
- **Linux path.** Installs LibreOffice Calc and Python-UNO from Ubuntu's archive, runs
  `test/linux` with `MYCO_LINUX_PATH_REQUIRED=1` (a missing prerequisite fails the suite
  instead of skipping it), then `pnpm myco-linux --demo`, which exits non-zero unless
  every scenario gets its expected verdict. See `docs/product/linux-path.md` (TIF-269).
- **Safe parallelism.** Track L. Installs LibreOffice Calc, Python-UNO and Xvfb, runs
  `test/parallel` with `MYCO_PARALLEL_REQUIRED=1` (the Xvfb and real-Calc suites fail
  instead of skipping), then a $0 throughput run at N = 1, 2, 4 with scripted agents on
  the unprivileged `linux-plain` backend (`--allow-weak-isolation`; nothing is counted as
  verified there). Strict namespace isolation is not in this job. See
  `docs/product/safe-parallelism.md`.
- **M2 evidence and scorecard.** `scripts/m2-evidence-check.ts --all` checks every
  committed `docs/research/experiments/m2-*` pack (schemas, the shared benchmark ledger,
  a cause on every non-verified row, the guest load gate record), then
  `scripts/m2-scorecard-check.py` recomputes every number in `docs/m2-scorecard.md`
  (TIF-273). The same tests also run in `check` through `pnpm test`.
- **Strict isolation.** Lifts Ubuntu 24.04's AppArmor restriction on unprivileged user
  namespaces, then runs `test/isolation` as the runner user with
  `MYCO_STRICT_NS_REQUIRED=1`, so a host that cannot start the strict backend fails the
  suite instead of skipping it. See `docs/product/strict-isolation.md` (track L2).
- **Benchmark release.** Track G (#613). Builds the public false-completion release
  twice with `scripts/benchmark-release-package.ts` and requires byte-identical archives,
  then `scripts/benchmark-release-repro.sh` reads the archive's raw tar headers (refusing pax,
  GNU and every other non-regular entry, owners, modes, and entries `SHA256SUMS` does not
  list), unpacks it into an empty directory (no clone,
  no `node_modules`) and runs `sha256sum -c`, the bundled task-set verifier and the bundled
  grader with plain Node; the regraded rows must equal the bundle's expected rows. See
  `docs/benchmark/release.md`.
- **Viewer verdict budget.** A timing gate that is noisy on shared runners, so it runs
  on pushes to `main` and on PRs a maintainer labels `perf`. Only people with triage
  access or above can add labels, and a labelled fork PR still runs under
  `pull_request`: same read-only token, no secrets.

## Targeted CI (test audit, TIF-265 follow-up)

The `ci plan (path classes)` job runs `scripts/ci-plan.py` on the PR's changed files,
labels, title, body and draft state, and every other job reads its decision. It picks one
of four modes (`affected` is for draft PRs only; see
[Draft PRs: affected mode](#draft-prs-affected-mode)).

| Mode | When | `check` runs | agent, runtime jobs |
| --- | --- | --- | --- |
| `full` | Pushes to `main`; any Tier 2 signal (below); any changed path in a Tier 2 or tooling class; **any change under `src/` or `viewer/src/`**; TypeScript outside `test/` and `viewer/test/`; a test file a script can reach or a source names outside an import (below); any other file kind (yaml, json, py, sh, html, css, fixtures); a doc that a non-test source names; a diff it cannot compute, or over 300 files; no readable test sources | typecheck, lint, `pnpm test`, build: exactly what it ran before the planner existed | run |
| `targeted` | Only `.md` docs and TypeScript under `test/` or `viewer/test/` | typecheck, lint, `vitest run --changed <PR base>` (the changed test files and every test importing them), the forked s0 launcher test, the core smoke set, **every directory-scanning test**, the doc tests, `pnpm schema-validate`, build | steps skipped, job green |
| `docs` | Only `.md` docs, none of them named by a non-test source (and `check` confirms the diff itself; below) | the forked s0 launcher test, the core smoke set, **every directory-scanning test**, and the test files that name a changed doc | steps skipped, job green |
| `affected` | A **draft** PR, any tier, unless it changes a tooling path (below), carries `full-ci`, or its diff is unknown or over 300 files | `check` is skipped; `check affected (ubuntu-latest)` runs typecheck, lint, `vitest run --changed <PR base>`, the related tests, the forked s0 launcher test, the core smoke set, the direct directory-scanning tests, `pnpm schema-validate`, build; past 150 related test files, `pnpm test` instead | run in full |

Every narrow mode also runs the **safety set** (below): the gate-integrity, oracle-mutation
(R5), fault-injection and security tests.

**Only test-only and docs-only changes are narrowed.** Every change under `src/` or
`viewer/src/` runs the full suite. The reason (verifier round 2, D7): guard tests such as
`test/baseline/hcu-shell/import-boundary.test.ts` (the hcu+shell arm never reaches grader
code) and `test/foundry/split.test.ts` (nothing outside the hidden roots imports the
oracles) read a source directory with `readdirSync` or `globSync`; they never import the
module they guard, so `vitest run --changed` cannot find them, and a grader-independence
violation in `src/baseline/hcu-shell/ledger.ts` passed targeted CI. Narrowable TypeScript is
therefore just `test/` and `viewer/test/`, minus every Tier 2 path. Even there,
`vitest run --changed` only sees imports, so the planner forces `full` for a changed file
that any `scripts/**/*.ts` reaches through imports, that a file named outside an import
reaches, or whose file name any source mentions outside an import (a spawned helper such
as `test/gate/fifo-child.ts`).

**Directory-scanning tests always run.** A guard can scan `test/` or `docs/` too
(`test/no-home-paths.test.ts`, `test/baseline/probe-directory.test.ts`), so targeted and
docs mode run every test file that lists or walks a directory, found mechanically by
`scanning_tests()` in `scripts/ci-plan.py`: the test itself, a helper it imports (any
depth), or a `scripts/` or `schemas/` file it spawns calls `readdir`, `readdirSync`,
`opendir`, `glob`, `globSync`, `readDirectory`, Python's `os.walk`/`listdir`/`scandir`/
`glob`/`rglob`/`iterdir`, `git ls-files`/`ls-tree`, or runs `find`, `rg` or `grep`. A new
scanning test joins with no list edit. On 2026-11-27 that was 196 of 318 test files (the
walk follows imports into product modules that list run directories), about 4 minutes
locally on 4 cores. The plan job exports them as `scanners`; if a narrow plan lists none, `check`
runs the full suite. The test file pins every known repo guard (grader independence, the
hidden split, required instructions, the probe directory, home paths, claim isolation,
secret hygiene) into that set, and checks it against an independent detector.

**The secret scan always runs.** It does not depend on the plan.

**The safety set always runs** (CI speed, #678; the approved audit: gate-integrity,
oracle-mutation, fault-injection and security tests are never dropped). Every narrow mode
runs it; `full` runs it inside `pnpm test`. It is `safety_tests()` in
`scripts/ci-plan.py`: every test file under `test/gate/`, `test/integrity/`,
`test/oracle-selftest/`, `test/agent-checks/` (R5 for agent-written checks),
`test/fault-classes/` and `test/export-guard/`; the files `test/faults.test.ts`,
`test/claim-isolation.test.ts`, `test/no-home-paths.test.ts`,
`test/baseline/secret-file.test.ts`, `test/plugins/sandbox.test.ts`,
`test/plugins/sandbox-os.test.ts`, `test/policy/guard.test.ts`,
`test/watch/server-security.test.ts`, `test/pilot/launch-guard.test.ts` and
`test/guest-egress.test.ts`; and any test whose file name says what it guards (`secur`,
`secret`, `sandbox`, `fault`, `mutat`, `tamper`, `egress`, `guard`, `forg`, `leak`), so a
new one joins without a list edit. The plan job exports it as `safety`; a narrow plan that
lists none runs the full suite. About 40 files; R5 for agent-written checks is most of
their time (`test/agent-checks/propose.test.ts` alone is about 150 s on ubuntu).

**Required checks never hang.** The five required checks keep their names. Their jobs are
never skipped at the job level, with one deliberate exception: `check` and `check-macos` in
a draft's `affected` run (below). A skipped matrix job reports as `check (${{ matrix.os }})`,
not as `check (macos-latest)`, which leaves the required check unreported for that commit. In
`affected` mode that is the point (the draft cannot merge on that run, and marking it ready
starts a run that reports it); anywhere else it would leave the check pending forever.
Each required job starts, reads the plan in its first step, and skips only its own later
steps. If the plan job fails, is skipped or cancelled, or its mode is empty or anything
but `full`, `targeted` or `docs`, every required job runs in full (`check` skips only on a
successful plan whose mode is exactly `affected`); the agent and runtime jobs skip their
steps only on a successful plan whose mode is exactly `targeted` or `docs`. `test/ci-hygiene/test_ci_plan.py` (run by `ci hygiene (workflows)`) executes each
job's `CI plan` step with every combination of plan result and mode (including empty,
garbage and multi-line modes), evaluates every step's `if:` and the side jobs' job-level
`if:`, and fails if a required name changes, a required job gains a job-level condition
(beyond `check`'s `affected` skip, evaluated for every plan result and mode), a fallback
does not reach full, or a mode runs the wrong steps.

**The plan job is pinned, and `check` re-checks docs mode itself (#837).** Docs mode skips
typecheck, lint, the test suite and build in both `check` jobs, so a plan that names `docs`
for a code change would turn them green without running anything. Two guards:

- *The plan job is pinned verbatim.* `PLAN_JOB` in `test/ci-hygiene/test_ci_plan.py`
  holds every key of the `ci plan (path classes)` job: its outputs, its checkout, the
  `Plan` step's `env` and its `run` text. An added `if:`, `env`, `defaults`, `shell`,
  `container` or extra step fails the pin too, and a test shows that a step forced to print
  `mode=docs` fails it. The step runs `python3 -I scripts/ci-plan.py`. Isolated mode keeps
  `scripts/` off `sys.path`, so a committed `scripts/json.py` (or any file named like a
  standard module) cannot run inside the planner and print its own mode. It also ignores
  every `PYTHON*` variable. The planner imports the standard library only. The class-hunt
  test runs the step both ways on a code change with such a file: with `-I` the mode is
  `full`, without it `docs`.
- *`check` refuses a docs mode the diff does not support.* In docs mode, the step
  `Docs mode only for a docs-only diff` runs right after checkout, which then fetches full
  history. It runs in `check` and on each macOS shard. It reads no plan output and no file
  from the repo: it runs `git diff --name-only --no-renames <PR base> HEAD` itself. Docs
  mode stands only when every changed path is a `.md` file outside `.github/`,
  `.githooks/`, `src/`, `viewer/src/`, `scripts/`, `schemas/`, `agent/` and `runtime/`.
  Any other path switches every later step to full mode, with a warning. So do a deleted
  or moved code file (`--no-renames` lists the old path), a path git quotes (a newline,
  quote or non-ASCII byte), an empty diff, a base that is not a bare hex SHA, and a diff
  git cannot compute. The honest planner never names docs mode for any path the step
  refuses, so the step changes nothing unless the plan is wrong. The tests execute it
  against real git repos.

Not covered: Tier 2 and tooling `.md` files outside the eight code roots (scorecards,
`docs/research/`, `foundry/`, `benchmark/`, `test/gate/`, `test/setup/`,
`test/ci-hygiene/`) and docs named by a non-test source are not refused by the shell guard;
a plan forced to `targeted` for a source change still narrows `check` to
`vitest run --changed`; and a plan that names a narrow mode still skips the agent and
runtime jobs' steps. Only the pin and review guard those.

**Tier 2 always gets the full suite before merge.** Outside a draft, any one of these forces
`full` (in a draft, only tooling paths and `full-ci` do, and the draft's `affected` run cannot
satisfy the required checks; see [Draft PRs](#draft-prs-affected-mode)):

- the `tier-2` label (or `full-ci`);
- a PR title or a body line that states the tier as 2 (`Tier: 2`, `**Tier 2.**`, `Tier 2 (locks)`),
  as `.github/PULL_REQUEST_TEMPLATE.md` asks every PR to;
- a changed path in a Tier 2 class: `schemas/`, `src/{core,verify,gate,integrity,win,integration,faults,m2,benchmark,oracle-selftest}/`,
  `src/foundry/{grader,oracles,hidden-split}/`, `src/foundry/guard.ts`,
  `src/baseline/secret-file.ts`, `src/baseline/sweep.ts` (the run lock and the
  spend-ceiling enforcement), all of `scripts/`, `agent/`, `runtime/`, `foundry/`,
  `benchmark/`, `docs/research/`, the scorecards, and the guard tests
  (`test/{gate,integrity,oracle-selftest,fault-classes,m2,benchmark}/`,
  `test/baseline/{run-lock,spend-ceiling,secret-file}.test.ts`, the directory-scanning
  guards `test/baseline/{hcu-shell/import-boundary,import-graph,instruction-required,probe-directory}.test.ts`,
  `test/foundry/{split,hidden-split}.test.ts`, no-home-paths, claim isolation, evidence,
  faults, VM-lock, scorecard). The test file checks that every tracked file under `src/{gate,integrity,benchmark,m2,core}/`,
  `schemas/`, `scripts/`, `.github/`, `agent/` and `runtime/` forces `full`, and that every
  listed prefix matches a tracked file;
- a changed tooling path: `.github/`, `.githooks/`, `package.json`, the lockfile,
  `pnpm-workspace.yaml`, `tsconfig*`, `vitest.config.ts`, `biome.json`, `test/setup/`,
  `test/ci-hygiene/`, `viewer/package.json`, `viewer/vite*`, `viewer/tsconfig*`.

The workflow also runs on `labeled` and `unlabeled`. Adding `tier-2` after a targeted run
starts a new run, which cancels the old one, so the required checks go back to pending
until the full suite passes. A body edit alone does not start a run; the stated tier takes
effect at the next push, or add the label. **When unsure, add `tier-2`.** A reviewer who
raises a PR's tier adds the label.

**Core smoke set** (about 5 s, `SMOKE` in `scripts/ci-plan.py`; the test file pins this list and the code to each other): `test/claim-isolation.test.ts`, `test/eval.test.ts`, `test/evidence.test.ts`, `test/faults.test.ts`, `test/no-home-paths.test.ts`, `test/recovery.test.ts`, `test/runner.test.ts`, `test/verify.test.ts`, `test/baseline/import-graph.test.ts`, `test/gate/gate.test.ts`, `test/integrity/isolation.test.ts`, `test/oracle-selftest/selftest.test.ts`.

The `linux path`, `newcomer path` and `m2 evidence and scorecard` jobs are not required. They run unless
a successful plan names a narrow mode and says their paths are untouched (`test/{linux,init}/`;
`test/m2/`). Their other paths (`src/`, `scripts/`) always run everything. `viewer-perf` is unchanged.

The `upstream evaluators (osworld, waa)` job (#682) is not required either and skips only for a
docs-only plan. It clones OSWorld and WindowsAgentArena at their pinned commits, installs the
evaluators' Python dependencies from `scripts/upstream-evaluator-requirements.txt` (hash
pinned), checks the committed `benchmark/upstream/` manifests against the clones, and runs
`test/benchmark/upstream-evaluator.test.ts` with `MYCO_UPSTREAM_REQUIRED=1`, so it fails
instead of skipping when an input is missing. It then runs the public-R1 harness tests
(`upstream-r1-grade.test.ts`, `osworld-gate-hook.test.ts`) against the OSWorld clone: the
pinned harness file hashes, the `DesktopEnv.evaluate()` path in `run_single_example`, the
documented runner patch, and the DONE gate hook through upstream's real loop with fakes. No VM
or container is started. The same step runs `osworld-fleet.test.ts` (#741): the Myco fleet
provider on upstream's real `Provider`/`VMManager` base classes, and the provider registration
patch applied to upstream's own `desktop_env/providers/__init__.py`; the step also checks that
patch leaves `DesktopEnv.evaluate` byte-identical. No image is built or pulled. Like the
`check` jobs, it first lifts Ubuntu's AppArmor restriction on unprivileged user namespaces: the
DONE gate hook's self-check probe runs in user, mount and network namespaces (#817), and its
tests must not skip.

The `fleet image (build, controller answers)` job (#1090) is not required either and skips only
for a docs-only plan. It builds the fleet desktop image from `src/benchmark/upstream/fleet` as
the coordinator does, starts one container as the `myco-fleet` provider starts it (ports on
127.0.0.1 only), and runs `test/benchmark/osworld-fleet-image.test.ts` with
`MYCO_FLEET_SMOKE_REQUIRED=1`. OSWorld's controller must answer `GET /screenshot` (a 1920x1080
PNG) and `GET /accessibility` (an AT-SPI tree) within 90 s of `docker run`, the image must ship
`~/.Xauthority` empty and owned by `user`, and the X server must refuse a client without the
container's cookie. A container that exits fails the test at once, with its log. No model, task
or OSWorld VM image is involved. Locally the test skips unless `MYCO_FLEET_SMOKE_IMAGE` names an
image.

The same job then runs `test/benchmark/osworld-fleet-apps.test.ts` (#1315) against that image:
for every program the R2 primary set needs (the draft's `related_apps`, setup programs and
setup-opened file types, mapped to probes in `test/benchmark/fleet-apps-check.ts`), a fresh
container starts it through OSWorld's own `/setup` routes and must show a window of that app,
with a live process, within the probe's bound. LibreOffice Calc, Writer and Impress are probes
too, so an R1 regression fails here. The `shell-*` probes send every `execute` and `command`
step of those tasks' setup configs and postconfigs in the task's own form (for example
`tar -xJvf`, `unzip -q … -d`, `killall gnome-terminal-server`), fail on any non-zero
`returncode` even when the route answers HTTP 200, and then check the files the steps made.

See what the planner would do for your branch:

```sh
python3 scripts/ci-plan.py --event pull_request --files $(git diff --name-only origin/main...HEAD)
# add --draft true to see what a draft would run
```

## Draft PRs: affected mode

CI speed, #678. While a PR is a draft, CI runs only what the change can affect, on ubuntu
only, whatever the tier. Three things still run the full jobs in a draft:

- a tooling path (`.github/`, `.githooks/`, `package.json`, the lockfile,
  `pnpm-workspace.yaml`, `tsconfig*`, `vitest.config.ts`, `biome.json`, `test/setup/`,
  `test/ci-hygiene/`, `viewer/package.json`, `viewer/vite*`, `viewer/tsconfig*`), because
  those change CI itself;
- the `full-ci` label;
- a diff the planner cannot read, or one over 300 files.

Ready PRs and pushes to `main` are unchanged. Tier 2 narrows in a draft because an
`affected` run can never satisfy the required checks (below): the full suite is still
required before any Tier 2 PR merges, and the safety set still runs on every push.

**What runs.** `check affected (ubuntu-latest)` runs typecheck, lint, build and
`pnpm schema-validate`, plus these tests:

- `vitest run --changed <PR base>`, vitest's own import graph;
- the related tests, from `related_tests()` in `scripts/ci-plan.py`: every test that
  reaches a changed file through relative imports, or through a test, test helper or
  script naming its file outside an import (a spawned `tsx scripts/x.ts`, a child-process
  helper);
- the safety set, the core smoke set and the forked s0 launcher test;
- the direct directory-scanning tests: tests that list a directory themselves, through a
  test helper, or through a spawned script.

The required-check modes (`targeted`, `docs`) instead keep the full scanning set, which
also follows product modules. With more than 150 related test files, narrowing would save
little, so the job runs `pnpm test` instead (`affected_all`), still on ubuntu and still under
the non-required name. The myco-agent and runtime jobs run in full. No macOS runner is
taken.

Replayed over the last 40 merged PRs' file lists (2026-11-27), a draft push would have been
`affected` for 33 of them (32 narrowed, 1 whole suite, all without macOS). The other 7
touched tooling.

**Why a PR can never merge on it.** Branch protection requires `check (macos-latest)` and
`check (ubuntu-latest)` for the PR's head commit. Neither is ever reported by an
`affected` run:

1. In that mode `check` is skipped at the job level. A skipped matrix job reports under
   its unexpanded name, `check (${{ matrix.os }})`. The job that runs instead is named
   `check affected (ubuntu-latest)`. Neither name is required, so the commit's required
   checks stay "expected" and the merge button stays blocked.
2. GitHub never merges a draft.
3. Marking the PR ready (`ready_for_review`, a trigger of this workflow) starts a new run
   on the same commit. That run is never `affected` (a ready PR is not a draft), so it is
   `full`, unless the change is docs-only or test-only. It reports the required names on
   the PR's merge commit with `main`. Every later push to the ready PR runs `full` too.
   Converting back to draft does not erase those results, and a new push to the draft
   starts again at step 1.

Together with "Require branches to be up to date before merging", the run that satisfies
the required checks is the full suite on the merge result. Without that setting it is the
full suite on the PR's merge with `main` as of its last push, and the full run on `main`
after the merge is the backstop, as it was before this change.

**Why not a merge queue.** GitHub's merge queue is available only to repositories owned by
an organization. `kodingcills/Myco` is owned by a user account. The workflow does not
listen for `merge_group`; add it (the planner already runs `full` on every non-PR event) if
the repository moves to an organization.

**Seeing it.** The plan job's summary says `affected (draft)`, lists the related tests,
and says "mark ready for the full suite". The PR's checks list shows
`check (${{ matrix.os }})` as skipped and `check affected (ubuntu-latest)` with the
result.

## macOS jobs on PRs

macOS runners are the merge bottleneck: about 3 run at once, and 39 jobs were seen queued.
From PR #642's run (45970632580), a typical run spent 19.5 min waiting for a macOS runner
for `myco-agent tests (macos-latest)` (17 s of tests), and that wait was the run's wall
time. So no non-required macOS job runs on a pull request (#678, lead decision
tcb-outer-20261129T1347Z):

| Job (check name) | Before | Now |
| --- | --- | --- |
| `myco-agent tests (macos-latest)` | `ci.yml`: pushes to `main`; PRs that change `agent/` or `.github/`, or whose plan did not succeed | `macos-post-merge.yml`: pushes to `main` and nightly (06:17 UTC); never a PR |
| `newcomer path (macos-latest)` | `ci.yml`: pushes to `main`; PRs, on the same plan condition as `linux path` | `macos-post-merge.yml`: pushes to `main` and nightly (06:17 UTC); never a PR |

A PR therefore takes two macOS jobs (the two `check` shards behind the required
`check (macos-latest)`, below), or none while it is an `affected` draft.
`viewer verdict budget (…)` was already off the PR path (pushes to `main` and the `perf`
label), and its samples are in each `main` run's job summary and artifacts.

**Why a separate workflow.** Adding `schedule` to `ci.yml` would re-run every required
check nightly on `main`'s head commit, and a red nightly re-run would show on that commit
as a red required check. `macos-post-merge.yml` holds no required check, and `ci.yml` and
`attribution-guard.yml` keep their triggers and job conditions exactly, so nothing the
nightly run does can change a required-check result. A failure is still visible: the run
shows red under `macOS post-merge` in the Actions tab (GitHub also notifies on a failed
scheduled run), and the jobs keep their check names on each `main` commit. A red
non-required job on `main` does not block the R1 pilot launch gate,
`scripts/ci-required-green.sh` (see `docs/benchmark/pilot-runbook.md`), which reads only
`ci.yml`'s push run. GitHub switches off a public repository's scheduled workflows after
60 days without repository activity; if that happens, the Actions tab shows the workflow as
disabled and it must be re-enabled there for the nightly run to resume.

**Pins.** `test/ci-hygiene/test_ci_plan.py` (`MacosPostMerge`, run by
`ci hygiene (workflows)`): the post-merge workflow's triggers are exactly a `main` push and
one daily `schedule`; the two jobs exist only there, with no `if`, `needs` or
`continue-on-error`, and no step `if` except the artifact upload's `always()`, so no step
can skip a test and leave the job green. A workflow counts as off the pull-request path
only when its triggers are an allow-list: a `push` limited to `main`, and `schedule`
(any other event, `workflow_run` and `workflow_dispatch` included, counts as reachable from
a PR). Neither name is defined in a workflow reachable from a PR. In every such workflow
the only macOS jobs are the `check` shards and the `perf`-gated viewer budget; runners are
resolved through `runs-on` literals, label lists and every `matrix` key and `include`
entry, and a `runs-on` that cannot be resolved to literal labels fails the test.
The post-merge workflow holds no required check; and each required check's
workflow triggers and job `if` are pinned verbatim, so no required check gains a trigger
condition. The required `myco-agent tests (ubuntu-latest)` job keeps its name and a
static `ubuntu-latest` runner.

## Security posture

`scripts/ci-hygiene-check.py` enforces the least-privilege, pinned-actions,
hosted-runner and one-source-per-required-check rules below, plus no
`pull_request_target` trigger, no write permission in a `workflow_run` workflow, no
secret read, no persisted credentials and no event data interpolated in `run:` or
`shell:`. It reads each workflow, and each local action (`action.yml` or `action.yaml`)
anywhere in the repo outside `.git/` and `node_modules/`, through a YAML parser (PyYAML,
hash pinned). The required `check` job and its macOS shards run it in every mode, docs
mode included, in the step `Workflow security rules (parser, every mode)` (#1280, #1285),
so a workflow change that breaks one of these rules in a form PyYAML reads fails a
required check. The secret rule reads every key and value before the document is built,
so a YAML 1.1 key collision (`yes` and `on`) or a `<<` merge cannot hide one. Where the
step rules cannot be sure of their reading they fail closed: a local `uses: ./...` naming
an action the checker did not read, an explicit tag, a duplicate or merge key, or a plain
scalar YAML 1.1 and 1.2 read differently (other than the top-level `on`). Not covered:
`github.token`, a matrix whose values come from an expression, inputs that an action
interpolates itself (`actions/github-script`'s `script:`), and any difference between
GitHub's YAML reader and PyYAML's that no verifier has found. That step also runs the checker's tests
and `test/ci-hygiene/test_ci_hygiene_probes.py`, which feeds it every evasion the #1280
verifiers found (escapes, explicit `?` keys, anchors and tags, bare CR, U+00A0, flow
collections over two lines, comment-wrapped expressions), so deleting a rule fails it too.
A missing PyYAML or a workflow it cannot read or parse fails the step. `ci hygiene
(workflows)` runs the same checker and the whole Python suite, and actionlint 1.7.7
(checksum pinned; shellcheck and pyflakes off); it is not a required check.
`test/ci-workflow-guard.test.ts` runs the four security rules a second time, from the
workflow text without a parser. It is defence in depth only: it catches ordinary
spellings, and the #1280 verifiers found forms it misses. It also refuses some ordinary
text, such as a backslash in a double-quoted scalar (a Windows path, a regex); write
such a value in single quotes. Rule list and rationale:
[docs/security/public-release-safety.md](security/public-release-safety.md) (M2-14).

- **Least privilege.** Each workflow sets `permissions: contents: read` at the top
  level and no job widens it. Caching and artifact upload use the runner's Actions
  runtime token, not `GITHUB_TOKEN` scopes.
- **Pinned actions.** Every third-party action is pinned to a full commit SHA with
  its version in a comment. To update one, resolve the new tag's commit
  (`git ls-remote https://github.com/OWNER/REPO 'refs/tags/vX.Y.Z^{}' 'refs/tags/vX.Y.Z'`;
  use the `^{}` line when present) and update the SHA and the comment together.
  `dtolnay/rust-toolchain` has no release tags; pin a commit on its `master` branch
  and keep `toolchain: stable`.
- **No untrusted interpolation.** Event data (`github.base_ref`,
  `github.event.before`, dispatch inputs) reaches scripts through `env:`, not
  `${{ }}` inside `run:`.
- **GitHub-hosted runners only.** No self-hosted runner is used, so fork code never
  runs on maintainer hardware.
- **One source per required check (#836).** Branch protection matches required checks
  by name, so each required name (`scripts/ci-required-checks.json` plus `attribution
  guard`) must be reported by exactly one job, in one workflow file under
  `.github/workflows/`, in one matrix combination. A second job or workflow that
  reports a required name, even a trivially green one, fails the check. Matrix values,
  `include`, `exclude` and `${{ matrix.<key> }}` name templates are expanded, with the
  key read in any letter case as GitHub reads it. Wherever the check cannot render a name
  exactly it fails closed: any other expression in a job name, a matrix key the
  combination does not hold, an expression whose end is not certain (one holding a quoted
  string runs to the last `}}` in the name), and a matrix that is not literal (an
  expression anywhere in its values, `include` or `exclude`, an `exclude` entry that names
  no axis, keys that differ only in letter case, a key that is not text, a value that is a
  mapping or a list, or values a comparison could confuse, such as `1` and `true`) count
  as matching any text, so a job whose name could render to a required name fails too. A values
  suffix holding an empty or null value matches any text after the name, since how
  GitHub renders it is not certain. A job GitHub skips reports one check run named before its
  matrix is applied (#1008), so a matrix job or a reusable-workflow call also counts for
  its skipped name: a name with no expression bare, a name made only of
  `${{ matrix.<key> }}` references as the raw template or with empty values, and any other
  expression as any text. Job ids, names and matrices are read so that a plain scalar
  YAML 1.1 and YAML 1.2 read differently (`on`, `yes`, `010`, `1_000`, `1e3`), a float, a
  number that may not render as written, or a node with any explicit tag (`!` and `!!`
  alike) is never trusted, and neither is a mapping with a duplicate key: such a name, job
  id or key under `jobs:` matches any text and such a matrix is not literal. Quote a value
  to keep it text. A workflow holding a character only YAML 1.1 reads as a line break
  (U+0085, U+2028, U+2029) could report any name. Workflow files are found by extension
  in any letter case.
  A job whose `name` is missing, null or blank is named by its job id. Names compare
  case-insensitively. Like the other rules here it runs in `ci hygiene (workflows)`,
  which is not a required check: a reviewer must not merge past it red.

## Concurrency

A newer push to a PR cancels that PR's superseded run (`cancel-in-progress` is true
only for `pull_request`). Each push to `main` gets its own
group keyed on `github.run_id`, so a `main` run is never cancelled or displaced by a
later one. A cancelled PR run shows as "cancelled", not failed; the newest run is
the one that counts.

## Job timeouts

Each ubuntu check shard has `timeout-minutes: 35`, each macOS check shard has 35,
`check (ubuntu-latest)` and `check (macos-latest)` (which only read their shards' result)
each have 5, and
`myco-agent tests` has 10. By 2026-11-27 the unsharded macOS `check` took 11-14 min on
plain `main` and was cancelled at the 15-min limit (once on `main`, twice on #711); #747 step 1 (#758) raised it to 25
as a stopgap, and step 2 (#757) split it into shards, each back under the original 15.
On 2026-11-30 contended macOS runners pushed shards past 15 min: both shards of #972
(run 46440708155) ran about 15 min and were cancelled at the limit, failing the
required `check (macos-latest)` on a verified PR. #1000 raised each shard to
25, the value #747 step 1 used, so a shard running 16-24 min no longer fails the check.
This covers shard run time only: no test is retried or skipped.
The same day #1029 raised `check (ubuntu-latest)` from 15 to 25 (lead ruling, option 1):
the pc-v1 R5 shards (#881) push it past 15, and they stay under this required check, so a
shard failure still blocks the merge. Its name and branch protection are unchanged.
On 2026-12-09 the macOS shards were unbalanced: on `main` shard 1 ran 13-15 min and
shard 2 22-25 min, and shard 2 timed out at 25 (as did docs-only PRs). #1238 part 1
raised each shard to 35 until part 2 rebalances them by measured duration. Part 2 (the
duration split under "Check shards" below) keeps 35 as headroom; lowering it is a
separate decision, once main's shards have shown their new times.
On 2026-12-10 `check (ubuntu-latest)` on `main` ran 1169-1481 s against its 1500 s
(25 min) limit, and PRs whose tests all passed (#1261, #1262) were cancelled at 25.
#1268 (#1269) raised it to 35 (outer-loop ruling). By 2026-12-16 `check (ubuntu-latest)`
on `main` ran 1168-1608 s (26m48s; 9 of 10 runs over 20 min) and PRs reached 1746 s
(29m06s), so #1268 part 2 splits ubuntu across two duration-balanced shards (`check-ubuntu-shard`,
35 min headroom) while `check` reports the unchanged `check (ubuntu-latest)` (5 min).
Its name and branch protection are unchanged; no test is retried or skipped.

From 2026-11-23 to 11-25, macOS `myco-agent tests` took at most 0.9 min. A hang ends
as "timed out" in the step that hung, not as an unexplained cancel. `viewer-perf` keeps
20. A timeout counts from when a runner starts the job, so it never covers queue time.

## Check shards

**Why.** On one macOS runner (3 CPUs, so 2 vitest workers) the whole `check` took 13.4 min
on `main` (run 46108755963; `pnpm test` alone 12.5 min) and up to 17 min after #758, with
the slowest test files no slower than on ubuntu. The time is the suite's size over two
workers, not a few slow macOS tests, so #757 splits the work instead of moving suites off
macOS. No test leaves macOS. By 2026-12-16 the unsharded ubuntu `check` had grown to
1168-1608 s on `main` (median vitest file sum 3215 s across 578 files) and up to 1746 s on
PRs, so #1268 part 2 splits ubuntu the same way (`check-ubuntu-shard` + `check`). No test
leaves ubuntu either.

**How.** `check-ubuntu-shard` (`check shard 1/2 (ubuntu-latest)`, `check shard 2/2
(ubuntu-latest)`) and `check-macos-shard` (`check shard 1/2 (macos-latest)`, `check shard
2/2 (macos-latest)`) run the exact same steps verbatim, with the full-suite `Test` step
split by `vitest run --shard k/2` (a partition: each file runs in exactly one shard), and
shard 1 also runs the rest of `pnpm test` (the forked s0 launcher test and `pnpm
schema-validate`, under half a minute together). Narrow modes run their small sets in
full on both shards. `check` and `check-macos` report the unchanged required
`check (ubuntu-latest)` and `check (macos-latest)` on ubuntu runners: each passes only
when its shard job's `result` is exactly `success`, which GitHub sets only when every
shard succeeded, so a failed, cancelled, timed-out or skipped shard fails it. Both are
matrix jobs with the same condition as the shards, so in a draft's `affected` run they
are skipped under non-required names and the required names stay unreported.

**Which files each shard runs (#1238, #1268).** vitest's own `--shard` cuts the files by
path hash into equal counts, which on `main` gave macOS shard 2 2407 s of test time and
shard 1 1256 s (medians of 4 runs each, 2026-12-09), so shard 2 ran 22-25 min against
shard 1's 13-16. `vitest.config.ts` therefore sets `test/setup/duration-sequencer.ts`,
which replaces only the split (`shard()`; run order is vitest's own and nothing changes
without `--shard`): files listed in the platform's timings file
(`test/setup/ubuntu-shard-timings.json` on Linux, `test/setup/macos-shard-timings.json`
otherwise; median per-file times from `main`'s CI logs) go longest first to the shard
with the least time so far, and files not listed there (new since the timings were taken)
are split among themselves by vitest's hash rule. With no readable timings file it is
vitest's split, file for file. With the committed timings each macOS shard has about
1823 s and each ubuntu shard about 1603 s. `test/ci-shard-partition.test.ts` asks vitest
for the file list the shards' command sees and checks that the configured sequencer's
shards are exactly that list with no overlap, for 2 shards and others, plus both
fallbacks and the balance of both timings files. Refresh the timings when the shards
drift apart: save the logs of a few full runs on `main` with `gh run view --job <id> --log`
and run `python3 scripts/macos-shard-timings.py <logs>` (or `--platform ubuntu <logs>`).

**Pinned by** `test/ci-check-timeout.test.ts` (names, matrices, timeouts, both shard counts)
and `test/ci-hygiene/test_ci_plan.py` (ubuntu and macOS shards' steps are identical and
pinned verbatim; the `Test` step, run with a stub `pnpm` for each shard, adds up to
exactly `pnpm test`; both report jobs fail on every result but `success`). Both shard
jobs, both report jobs, the shards' `Test` step and each report step have an exact key
set. Every key and every `run` text of the shards, of the reports and of the plan job
they read (#837) is pinned verbatim, so a pipe, `|| true` or a new `if:` on any of their
steps fails the hygiene tests. Each executed step runs under the shell the runner would
use: with no `shell:` declared that is `bash -e {0}`, which has no `pipefail` (`cmd |
tee log` passes when `cmd` fails); only an explicit `shell: bash` adds it. Every `run`
step of each shard is executed once per command it calls (stub `pnpm`, `npm`, `sudo`),
with only that command failing, and must fail every time. A `${{ }}` in a `run` text (the
Chromium install's `runner.os` switch) is first replaced by the fixed value GitHub gives
it on that job's runner (`--with-deps` on ubuntu, nothing on macOS), and the tests assert
that rendering; an expression with no listed rendering fails them. No required job, no
job it needs and none of their steps may carry `continue-on-error` or a `shell` override,
nor may a job or workflow `defaults` set a shell (the same for the `attribution guard`
workflow): either could turn a failure green. The workflow loader refuses a repeated key,
so a second `if:` cannot hide from these pins. That GitHub sets `success` only when every
shard succeeded is GitHub's documented behaviour, not something these tests can execute;
on run 46199769827 both shards failed and the report failed. These pins run in `ci hygiene
(workflows)`, which is not one of the six required checks: a PR that breaks one turns
that job red, and a reviewer must not merge past it.

**Files written at install time (#835).** The pins check the `package.json` scripts the
steps call, their `pre`/`post` hooks and that no `.npmrc` is committed. They also cover
code that runs inside the pinned `pnpm install` step, which could otherwise write an
`.npmrc` with `script-shell` after those checks looked, so that a failing `pnpm typecheck`,
`lint`, `test` or `build` exits 0 (round-3 verifier D1 of #768, measured). In the root
`package.json` and in each `pnpm-workspace.yaml` package's, no script may be named
`preinstall`, `install`, `postinstall`, `preprepare`, `prepare`, `postprepare`,
`prepublish`, `prepublishOnly`, `prepack`, `postpack`, `dependencies` or
`pnpm:devPreinstall` (the names pnpm 10, which CI installs, runs for a workspace project
during an install, plus those #835 names). There is no allowlist: an install-time need
becomes an explicit, pinned CI step. No `.pnpmfile.cjs` or `.pnpmfile.mjs` may exist in
any letter case (a symlink or an empty file counts), and no `pnpmfile`, `globalPnpmfile` or
`configDependencies` setting may appear in `pnpm-workspace.yaml` or an `.npmrc`. Neither
`package.json` may have a `packageManager` field: with one, the pinned pnpm 10 hands the
install over to the version it names, and pnpm 9 runs the install scripts of a local
dependency (#958 round-1 verifier D2, measured with pnpm 10.34.9 and 9.15.9). Neither
`package.json` may have a `pnpm` or a `dependenciesMeta` field: pnpm 10 reads its
build-allow settings (`neverBuiltDependencies`, `onlyBuiltDependencies`,
`onlyBuiltDependenciesFile`, `allowBuilds`) and `configDependencies`, whose plugins'
`pnpmfile.cjs` it loads, from the root's `pnpm` field, and `dependenciesMeta` injects a
local dependency (#958 round-2 verifier B1 and B2). With a non-empty
`neverBuiltDependencies` there, pnpm 10 ran all three install scripts of a local dependency
written as a bare `tools/x/localdep.tgz`, or as a bare `tools/x/localdep` with
`dependenciesMeta` injected (measured with pnpm 10.34.9); without a `pnpm` field it ran
none, even from a lockfile hand-edited to resolve a `1.0.0` spec to that tarball. The
dependency allowlist refuses by default (#1066). In either `package.json`, each of
`dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `overrides`
and `resolutions` must be a map when present: an array, a string, a number, `true`,
`false` or `null` there is refused. Inside those maps, and inside the `overrides`,
`packageExtensions`, `catalog` and `catalogs` of `pnpm-workspace.yaml`, a map is walked,
`true`, `false` and `null` pass, and a string must be a registry version, range or tag,
`workspace:` with one, or `npm:<name>@` one. Every other value is refused: any other string,
any list (even an empty one or one of registry ranges) and any number. Other strings are
refused because pnpm reads many forms as a directory or tarball of the checkout (`file:`,
`link:`, a bare path, `.tgz`, `.\x`, `C:x`) or as a git or URL source; arrays because pnpm
10.34.9 installs `"dependencies": ["file:tools/x/localdep"]` (or a `.tgz` path, also in
`devDependencies` and `optionalDependencies`, in either manifest) as dependency `0`
(#958 round-3 verifier B5, measured). A `__proto__` key is refused anywhere in either
`package.json`, at any depth and whatever it holds: pnpm 10.34.9 installs the specs of a
top-level `"__proto__": {"dependencies": {...}}` (measured). A workspace package that is not
a plain directory name fails the check, and the class-hunt test pins `pnpm-workspace.yaml`
to `packages` alone.
`InstallTimeCode` in `test/ci-hygiene/test_ci_plan.py` runs the class-hunt test against a
copy of the repo with each probe added and each must fail it: a `prepare` script writing
`script-shell`, a bare `install` script, the viewer's `prepare`, a root pnpmfile, a
`packageManager` field, a local `file:` dependency, the verifier's P1 and P4 projects, a
`pnpm.configDependencies` entry, an array in each dependency field and a `__proto__` key. With no `packageManager` field, no `pnpm` field, no
committed `.npmrc` and the workspace file pinned, no package file can allow a build, so
pnpm 10 runs no dependency's build script, a third party's included; today it reports
"Ignored build scripts: esbuild". Not covered here: code that a pinned command itself runs
(such as `scripts/generate-theme.mjs` inside `Lint`), and pnpm settings that come from the
environment rather than a package file (the workflow pins above cover the install step's
own text; the runner's global pnpm configuration is not checked).

**Cost.** A PR now takes two macOS runners instead of one, so it is exposed twice to a
no-runner cancellation (below). Re-run the cancelled shard; `check (macos-latest)` re-runs
with it.

## macOS runner cancellations (TIF-256)

**Symptom.** A `macos-latest` job shows "cancelled" after 15-30 min, with an empty
step list and no log. The check run's annotations say *"The job was not acquired
by Runner of type hosted even after multiple attempts"*, plus GitHub's notice
*"Due to capacity constraints, jobs targeting macOS arm64 runners may experience
longer queue times"*. The API shows `runner_id: 0` and zero steps.

**Cause.** GitHub had no macOS arm64 runner free and gave up on the queued job.
No step of ours ran, so it is not a test hang (pty, launcher, or otherwise), not
`timeout-minutes`, and not the PR concurrency group. Concurrency cancels the
whole superseded run, whose conclusion is then `cancelled`. Here the run's
conclusion is `failure`. From 2026-11-23 to 11-25 this happened to 63 of 1,723
macOS jobs (about 1 in 25, from 1,000 CI runs), each after 15.0 to 29.6 min in
the queue. In the same window, macOS jobs that did get a runner waited up to 10
min at p95 and about 23 min at the worst.

**Recognise one.** On the run page the job has no steps and no log. From the
command line:

```sh
gh api repos/kodingcills/Myco/actions/jobs/<job-id> --jq '{conclusion, runner_id, steps: (.steps | length)}'
# cancelled, runner_id 0, steps 0
gh api repos/kodingcills/Myco/check-runs/<job-id>/annotations --jq '.[].message'
# includes "The job was not acquired by Runner of type hosted even after multiple attempts"
```

The run itself ends as `failure`. A run that ends as `cancelled` was superseded
by a newer push to the PR (see [Concurrency](#concurrency)), and you do not need
to re-run it.

**Re-run it by hand.** The job ran nothing, so a re-run repeats no side effect.
Maintainers (write access) can re-run it:

```sh
gh run rerun <run-id> --failed
```

Or use "Re-run failed jobs" on the run page. Contributors can push a new commit
instead. Before re-running a PR run, check that it is still the PR's newest run.
A re-run rejoins the PR's concurrency group, so re-running an older run cancels
the newer one.

An automatic retry is deferred to TIF-264. Until then, a no-runner cancellation
costs one manual re-run.

## vitest "Timeout calling onTaskUpdate"

**Symptom.** `check (macos-latest)` fails with every test passed and
`Errors 1 error`: `Error: [vitest-worker]: Timeout calling "onTaskUpdate"`.

**Cause.** A vitest worker's progress RPC to the main process has a fixed 60 s
reply timeout, and the worker only reads the reply when its event loop gets a
turn. vitest moves between tests without one, so a file of synchronous tests
(`spawnSync` and friends) starves the loop for the whole file. On macOS runners
`test/guest-egress.test.ts` took 61-80 s in every failing run.

**Fix in place.** `vitest.config.ts` loads `test/setup/yield-to-event-loop.ts`,
which yields one event-loop iteration before and after every test, so only a
single synchronous test over 60 s can trigger it. If it comes back, find that
test and make its child processes async (`spawn`), as
`test/df005-contract-gates.test.ts` does. Do not re-run it away and do not set
`dangerouslyIgnoreUnhandledErrors`.

## What needs a maintainer

- **First-time contributors.** Depending on the repository's Actions setting, a fork
  PR from a first-time contributor waits for a maintainer to click "Approve and run".
  Which setting to choose: [public-release-safety.md](security/public-release-safety.md#admin-action-for-tiffany-first-time-contributor-approval).
- **`perf` label.** Add it to run the viewer verdict budget on a PR.
- **TIF-170 race diagnostics.** Manual runs (`workflow_dispatch`, with `runs`,
  `rounds`, `launcher` inputs) need write access.

## Rerunning

- Contributors: push a new commit to the PR branch.
- Maintainers (write access): "Re-run jobs" or "Re-run failed jobs" on the run page.
  A macOS job cancelled with no steps is a no-runner cancellation; see
  [macOS runner cancellations](#macos-runner-cancellations-tif-256).
- Locally, the targeted `check` job is `pnpm exec vitest run --changed origin/main` plus
  the smoke set `scripts/ci-plan.py` prints; per-area commands are in
  [CONTRIBUTING.md](../CONTRIBUTING.md#targeted-tests-per-area).
- Locally, the full `check` job is: `pnpm install --frozen-lockfile && pnpm typecheck &&
  pnpm lint && pnpm test && pnpm build`. The agent job: `cd agent && pip install -e .
  pytest && pytest -v`. The runtime job: `cd runtime && cargo test -p myco-rt-agent`
  (its confinement tests run only on Linux). The Linux path job, after installing
  `libreoffice-calc python3-uno`: `MYCO_LINUX_PATH_REQUIRED=1 pnpm exec vitest run test/linux
  && pnpm myco-linux --demo`. The safe-parallelism job, after also installing `xvfb`:
  `MYCO_PARALLEL_REQUIRED=1 pnpm exec vitest run test/parallel`.
- Lint workflows with [actionlint](https://github.com/rhysd/actionlint) before
  pushing a workflow change, e.g. `go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.7`
  and then `actionlint` from the repo root. With shellcheck on `PATH` it also checks `run:`
  scripts. Its SC2016 info on `viewer-perf`'s "Report samples" step is expected:
  that step is a single-quoted `node -e` program.
