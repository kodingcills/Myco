# Myco

Make existing desktop software reliably executable by AI agents: **verified operations, recoverable execution, reusable procedural knowledge.**

Agents can already touch desktop software. The open problem Myco works on is *trust*: knowing whether a click changed the application, and being able to undo it when it did not ([docs/product/vision.md](docs/product/vision.md)). Myco treats the desktop as a program: it reads app state, drives the app through guarded steps, and decides success from the saved state, not from the agent's report. That the agent cannot write the state the verdict reads is M2 row R4, which is still PENDING.

**The aim** ([docs/product/vision.md](docs/product/vision.md)) is desktop use for agents in general: AI agents operating real desktop software reliably and recoverably. Verified completion, the gate that checks whether a task's result was saved, is the first piece with a measured record (M1), not the whole product.

**Status: Milestone 2 in progress.** M1 (verified, recoverable `calc-record-edit` execution on real LibreOffice Calc in Windows 11 ARM64) was signed off on 2026-11-25; [docs/m1-scorecard.md](docs/m1-scorecard.md) is its record. M2 is building a planner on top of the gate: a goal becomes a plan, and each step of the plan is checked on a desktop. None of M2's eight acceptance rows is DONE yet. [docs/m2-scorecard.md](docs/m2-scorecard.md) is the status of record, not this page. The first measured row, R1, **missed its pre-registered bar**, and one real live plan run on the Windows guest has passed **once**, on the subscription route, with no repeat, no pass on the API arm and no scorecard row: see [M2 status](#m2-status) and [Not working or not verified yet](#not-working-or-not-verified-yet). What runs today is in [What runs today](#what-runs-today).

---

## Getting started

Needs Node ≥ 24 and pnpm 10 (details in [Setup](#setup)), and on Linux, LibreOffice Calc with
Python-UNO for the third line ([docs/product/linux-path.md §1](docs/product/linux-path.md#1-prerequisites)).
No VM, no model and no API key for any step here. From a clone, in the Myco checkout:

<!-- newcomer-path: readme-getting-started -->
```sh
pnpm install --frozen-lockfile
pnpm myco-gate demo --transport mock    # an agent claims "saved"; the gate checks the saved file (mock)
pnpm myco-linux --demo    # Linux: real headless Calc edits and saves; the gate reads the saved file
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approvals examples/planner/approvals.json --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
pnpm myco plan run --recorded examples/planner/recorded-goal.json --goal "Put milk, eggs and bread on the shopping list, milk first." --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run example --trace "$(mktemp -d)/trace.json" > /dev/null
/path/to/Myco/bin/myco init --dry-run --project /path/to/your/project    # every check and planned change; writes nothing
/path/to/Myco/bin/myco init --project /path/to/your/project    # the same, then writes the gate's entry into your project
```

What each line shows:

- **The gate demo.** The demo exits 0 and prints `DEMO: PASS`. Its verdicts are mock, not
  evidence.
- **`myco-linux --demo`** runs on a real app, on Linux. A real headless LibreOffice Calc edits a
  spreadsheet, and Myco's oracle reads the saved file. An agent that says it saved but did not
  gets `REFUTED`. It exits 0 when every scenario gets its expected verdict. It needs Linux with
  LibreOffice Calc and Python-UNO; [linux-path.md](docs/product/linux-path.md) has the install
  lines and the expected output.
- **The three `myco plan run` lines** each print `myco plan run: ALL_VERIFIED (exit 0)`. A
  three-step plan ([examples/planner/plan.json](examples/planner/plan.json): milk first, then
  eggs and bread) goes to operator approval. The first line approves every done-check
  (`--approve-all`). The second approves each one by name ([approvals.json](examples/planner/approvals.json)).
  The third gets the same plan from a recorded model reply to the goal it names (no live
  model). Then a scripted agent writes fixture state for each step, and the real gate checks
  each step's saved file before the next step runs. Nothing is driven on a desktop here. Drop
  `> /dev/null` to see the run trace, which is JSON. The walkthrough is in
  [docs/planner/plan-run.md](docs/planner/plan-run.md#try-it).
- **`myco init`** wires the gate into your project's `.mcp.json` and `.codex/config.toml`. It
  writes nothing outside the project unless you ask for that twice. A second run reports both
  files `unchanged` and writes nothing. On Linux it also checks for LibreOffice Calc and
  Python-UNO, and exits 1 if either is missing (the configs are still written). Details:
  [docs/product/setup.md](docs/product/setup.md).

CI's `newcomer path (ubuntu-latest)` job clones the repo and runs the block above, verbatim,
on a clean runner (`test/init/newcomer-path.test.ts`). It is not a required check: it runs on
a pull request that changes this README, the planner example, or a Linux-path or init file
(`scripts/ci-plan.py`).

To see the gate demo in a local page (frame slider and verdict timeline):

```sh
pnpm myco-watch --demo calc-multi-step --port 0   # serves until Ctrl-C: the same, in a local page (frame slider + verdict timeline)
```

It prints its local URL and keeps serving until you press Ctrl-C. A 90-second walkthrough with
the exact commands is in [docs/product/demo-storyboard.md](docs/product/demo-storyboard.md): it
also re-verifies demo runs with `myco verify`, replays a recorded run, and exports it with
`myco clip export` as a MOCK-watermarked GIF (mock, not evidence).

---

## The M2 planner path: plan, then run

The planner has two subcommands on main, `myco plan propose` and `myco plan run`. A plan is a
JSON file of steps, and each step names a done-check: the saved state the gate must find before
the step counts as done. The order is: get a plan, approve its done-checks, run it.

**1. Get a plan.** Three ways, and the first two need no model:

- Write or reuse a plan file. [examples/planner/plan.json](examples/planner/plan.json) is the
  three-step milk / eggs / bread plan the quickstart runs.
- Use a recording of a model's reply to a goal
  ([examples/planner/recorded-goal.json](examples/planner/recorded-goal.json)).
- Ask the live model with `myco plan propose`. It makes **one metered call**, needs a key file
  and a spend cap, and writes a recording for `myco plan run --recorded`. It is not part of the
  quickstart, and no scorecard row cites a live call of it. Its usage, which makes no call:

```sh
pnpm myco plan propose --help    # prints the usage and exits 3; no model call
```

**2. Run it.** `myco plan run` puts every done-check in front of the operator (`--approve-all`,
or `--approvals <file>` to approve each one by name), then runs the plan step by step against
the real gate. This line is the quickstart's first plan run, but it keeps the trace where you
can find it:

```sh
TRACE="$(mktemp -d)/trace.json"
pnpm myco plan run --plan examples/planner/plan.json --agent scripted:examples/planner/agent.json --approve-all --evidence-root "$(mktemp -d)" --run my-run --trace "$TRACE" > /dev/null
echo "$TRACE"
```

It prints `myco plan run: ALL_VERIFIED (exit 0)`, then the path of the trace. No VM, no model,
no key and no network: a scripted agent writes fixture state, and the gate reads each step's
saved file. It is a rehearsal, not evidence. Every flag, exit code and the trace format are in
[docs/planner/plan-run.md](docs/planner/plan-run.md).

**3. Look at it.** Build the viewer and open its `#/plan` screen:

```sh
pnpm --filter viewer build    # writes viewer/dist/myco-viewer.html, one offline file
```

Open `viewer/dist/myco-viewer.html#/plan` in a browser. Today the screen shows:

- the recorded example plan as a graph, one node per step with its done-check, when you type
  the recorded goal (`Put milk, eggs and bread on the shopping list, milk first.`);
- each step's verdict from a recorded run of that plan;
- your own run: **Open plan** takes a plan file (`examples/planner/plan.json`) and **Open
  run trace** takes the trace from step 2.

The viewer calls no model and has no planner of its own. It reads files.

**Follow a run as it happens.** `myco plan run --events <file>` appends one JSON line per run
event (`myco.planner.run-events/1`) while the run goes; without it the trace is unchanged
([docs/planner/plan-run.md, The events file](docs/planner/plan-run.md#the-events-file)).

**Check the guest first.** `myco plan preflight --guest-vm <dir> --evidence-root <dir>` checks
the Windows guest end of `--live` on its own, with no key, no plan and no model call
([docs/planner/plan-run.md, Checking the guest first](docs/planner/plan-run.md#checking-the-guest-first)).
It needs the Windows VM.

**On Linux.** Everything above runs on Linux as written. Linux also runs the verify loop against
a real headless LibreOffice Calc (`pnpm myco-linux --demo`, in the quickstart), with no VM and
no model. CI's `linux path (ubuntu-latest)` job runs it; it is not a required check. When the
CI plan narrows the run (targeted, docs or affected mode), the job runs if the pull request
changes a path in `LINUX_PATH`: the Linux-path and init sources, scripts and tests, this
README, or the planner example. A plan that does not narrow runs it too
(`.github/workflows/ci.yml`, job `linux-path`; `scripts/ci-plan.py`).
[docs/product/linux-path.md](docs/product/linux-path.md) has the install lines and the expected
output. Driving a desktop from a plan (`myco plan run --live`) is Windows-guest only today. It
needs the Windows VM, and either a key file and a spend cap (the API route) or the operator's
Claude subscription (`--model-route subscription`, which reads no key)
([docs/planner/plan-run.md, The subscription route](docs/planner/plan-run.md#the-subscription-route)).
It has been run on the real C1 guest, and one run has passed, once, on the subscription route:
see [Not working or not verified yet](#not-working-or-not-verified-yet).

---

## M2 status

[docs/m2-scorecard.md](docs/m2-scorecard.md) is the record: 0 of 8 rows DONE, 7 PENDING, 1 NOT
DONE. The numbers below are copied from it.

**R1, the false-done gate, missed its pre-registered bar.** The bar was 0 false DONE accepted.
The measured run on the public OSWorld subset, under the frozen pre-registration v7, went like
this in the `gate-before-done` arm:

| | |
|---|---|
| Graded trials | 115 of 117 registered (2 ungraded) |
| Claimed DONE | 104 |
| DONE accepted by the gate | 27 |
| **False DONE accepted** | **3, against a bar of 0** |
| False-accept rate | 3/27 (Wilson 95% 0.039–0.281) |
| False DONE caught | 15 of 18 |

The row is **NOT DONE**. The v7 analysis also refused the pack (parity was not supplied to it,
and two registered trials have no row), and the run did not record the fields that five process
checks need, so R1 could not pass on this pack whatever the count. The evidence pack, with its
own account of what was not recorded, is
[docs/research/experiments/m2-r1-measured-v7/](docs/research/experiments/m2-r1-measured-v7/README.md).

**The re-measurement is a draft: not frozen and not run.** A second pre-registration for the
false-done gate (called R2 in its own file; it is not the scorecard's row R2, the head-to-head)
is a draft:
[docs/benchmark/upstream/r2-public-prereg-draft-v1.md](docs/benchmark/upstream/r2-public-prereg-draft-v1.md).
Its header says no trial may run under it until it is frozen as a new file. Of its nine items
before a freeze, two are done (1 and 4), two are ruled (3 and 8), three are open (2, 6 and 7),
and two are not started (5, and 9, the freeze itself). As ruled, it plans 35 tasks × 4 trials,
140 gated trials, and its own model gives P(at least 20 accepted DONEs) = 0.91 at that size.
That is a planning estimate, not a result.

Rows R2 to R8 are PENDING with no evidence. The quickstart and the planner path above are
rehearsals against fixture state, never M2 evidence.

---

## Not working or not verified yet

- **One real C1 live plan run has passed, once; it is not repeated and not scored.**
  `myco plan run --live` on the real C1 Windows guest ended `ALL_VERIFIED` once, in
  [`c1-live-001-r18`](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7865288548)
  (main `f95fb13e`, 2026-12-19). Both plan steps, `name-edit` and `two-edits`, were verified by
  the real gate; each made one taken Save and claimed `done`. It ran on the subscription route
  (`subscription-headless-claude-code`, claude-sonnet-5-5, 13 calls), so it is not like-for-like
  with the C1 API arm, as the run itself says. Not shown yet: a repeat of that pass, a pass on
  the API arm, and a scorecard row. The work is open in
  [#1224](https://github.com/kodingcills/Myco/issues/1224), whose comments record the runs
  cited here. Some of the earlier runs:
  - `c1-live-001-r2` and `r5` ended `AGENT_FAILED` on faults later treated as a harness fault
    (r2) and a set-up defect (r5) ([docs/planner/plan-run.md](docs/planner/plan-run.md), "Harness
    faults on the C1 guest" and "Saving a `.csv`").
  - `r3` ended `AGENT_FAILED` and stands as recorded. #1224 ruled it a valid `AGENT_FAILED`
    ([comment](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7667125284)), and
    the #1346 audit calls it unconfirmed as an agent outcome
    ([docs/benchmark/audit-1346-cua-ctrl-s.md](docs/benchmark/audit-1346-cua-ctrl-s.md#q5-classification-and-proposed-corrections),
    Q5 row D).
  - In `r7` to `r11` no Save took effect
    ([r7](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7680740935) ended
    `AGENT_FAILED`, which #1224 calls a Track V setup fault). `r8` to `r11` halted with a
    harness code, exit 11 `HARNESS_HALT`, which is never an agent outcome:
    [r8](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7689334658),
    [r9](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7697722240),
    [r10](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7715041177) and
    [r11](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7754438122). `r11` ran on
    `58b72108`, which has #1361, and halted `guest-foreground-unverified`: the foreground at the
    Save chord was a console window, not Calc, so no chord was sent.
  - That halt was tracked in [#1365](https://github.com/kodingcills/Myco/issues/1365), now
    closed: the myco-agent's own console window held the foreground.
  - `r15` to `r17` failed, and r18's comment names the fix each led to: Calc's CSV re-save
    (#1426), the agent's decision trace (#1431), and a planner prompt without "close" plus
    `SAVE_TAKEN` after a taken Save (#1437). r18 also ran with #1432 (guest screenshots).
- **R1 missed its bar** (above), and **R2 to R8 have no evidence** (PENDING). That includes R4,
  verdict integrity (the agent cannot write the oracle, fixtures, ground truth or run
  artifacts), and R8, reach (a Linux path in public CI, the published benchmark and a
  90-second demo). Parts of R8 exist in the tree, such as the Linux path and its CI job, but
  the row is not scored.
- **The R2 re-measurement draft is not frozen and has not run** (above).
- **`myco plan propose`** makes a live model call, and no scorecard row cites one.

---

## M1 results

M1 was signed off on 2026-11-25 ([#444](https://github.com/kodingcills/Myco/pull/444)). All 8
acceptance rows are DONE; row 8 (reproducibility) is DONE **given the VM bundle**, because the ISO,
payloads and `clean-base` snapshots live outside the repo. The numbers below are taken from
[docs/m1-scorecard.md](docs/m1-scorecard.md), which is the record:

| Row | Result |
|---|---|
| 3. Reliability | 29/30 verified |
| 4. Failure detection | 0 false successes |
| 7. Baseline | Myco 29/30 verified vs the screenshot baseline 0/30, on the same 30 tasks paired by index; p = 3.73e-9. The #1346 audit calls the cause recorded for the baseline's 27 Save rows under-explained, not shown wrong ([NOTE-1346](docs/research/experiments/c1-arm-003/r6/NOTE-1346.md); [audit, Q5 row B](docs/benchmark/audit-1346-cua-ctrl-s.md#q5-classification-and-proposed-corrections)) |
| 8. Reproducibility | a fresh operator's sweep: 28/30 verified; the corrupted suite: 18/18 recorded and eligible, 0 false successes |

Recompute every number from committed artifacts, with no VM:

```sh
python3 scripts/scorecard-check.py
```

---

## What runs today

The M2 pieces first, including what is not live yet. [docs/m2-scorecard.md](docs/m2-scorecard.md)
is the status of record. Nothing below is an M2 result.

| Surface | Runs today | Not live yet |
|---|---|---|
| **Gate** (`myco-gate`, `src/gate/`) | Decides `verified` / `refuted` / `uncertain` from the saved file alone, as an MCP server your agent calls; mock demo and the Linux Calc path above | — |
| **Planner** (`myco plan run`, `myco plan propose`, `myco plan preflight`, [docs/planner/plan-run.md](docs/planner/plan-run.md)) | A plan from a file, or from a **recorded** model reply to a goal, goes through operator approval of every done-check, then runs step by step against the real gate. `--events <file>` writes the run's events as it goes | `myco plan propose` is one metered live call that writes a `myco.planner.recording/1` file for `myco plan run --recorded`; it needs a key and a spend cap, and no scorecard row cites a live call, so the quickstart uses the recorded path. `myco plan preflight` checks the Windows guest and needs the VM |
| **Agents** (`src/planner/agents.ts`, `src/planner/real-agent.ts`, `src/planner/live-agent.ts`, `src/planner/subscription-agent.ts`) | A scripted agent (fixture state per step), or a **replayed** real-agent trace. `--live` drives the live model on the C1 Windows guest, Calc steps only, every action policed ([docs/planner/plan-run.md](docs/planner/plan-run.md#the-guest-connection)), through the API route or the subscription route | `--live` needs the Windows VM. It has been run on the real C1 guest and **one run has passed, once** (`c1-live-001-r18`, subscription route, not like-for-like with the API arm; not repeated and not scored: [#1224](https://github.com/kodingcills/Myco/issues/1224#issuecomment-7865288548)); tests cover it with fakes only |
| **Live desktops** | The Docker fleet (one Linux desktop per container, [host requirements](docs/benchmark/upstream/host-requirements.md)) or the Windows 11 VM ([docs/product/quickstart.md](docs/product/quickstart.md)) | Needs the Docker fleet or the Windows VM; not on a bare checkout |
| **Canvas / live view** (`viewer/`, [viewer/desktop-streams.md](viewer/desktop-streams.md)) | The built viewer streams a running fleet desktop on loopback, view-only until the operator takes over | Needs a running fleet desktop; its scenario names and timeline are example data |
| **Watch and verify** (`myco-watch`, `myco verify`, `myco clip`) | A local page over mock or recorded runs; read-only re-verification of a recorded run | — |

The rest of the tree, from M1 on:

| Surface | What it does | Needs a VM? |
|---|---|---|
| **Core runtime** (`src/core/`) | Typed state model, guarded action programs, independent verifier, trace and evidence schema, eval harness with fault injection | No |
| **Fake app** (`src/fake/`) | In-memory spreadsheet with scripted failure modes (crash, stale refs, delayed saves, focus steal) | No |
| **Runtime** (`runtime/`, Rust) | Guest agent, MCP stdio server, process control, file grants, VM backend | Partly |
| **Guest agent** (`agent/`, Python) | Runs inside the Windows guest in the interactive session; token-authenticated NDJSON over loopback | Needs VM to run; tests are host-side |
| **Foundry** (`foundry/`, `src/foundry/`) | Independent grading oracle, blind scoring, hidden-commitment fixtures | No |
| **Baselines** (`src/baseline/`, `scripts/c1-*.ts`) | Screenshot-agent arm (`c1`) on the same tasks and fixtures | Needs VM |
| **Viewer** (`viewer/`) | Static UI over recorded runs and evidence. The `#/plan` route shows the recorded milk / eggs / bread planner example as a DAG, each step with its done-check; each step's verdict from a recorded run of it; and your own plan file and run trace, opened with the file pickers. No model call | No |
| **Dogfood** (`dogfood/`) | `myco-todo`, a small app with a seeded persistence bug, for end-to-end checks | Partly |

Core design rule: **an action's result is not a task verdict.** `ActResult` has three outcomes, `delivered_verified`, `delivered_unverified` and `failed`, and none of them is goal success (`src/core/adapter.ts`). A `verified` verdict comes from the verifier reading persisted state, and the eval harness recomputes ground truth on its own to catch a verifier that rubber-stamps.

---

## Setup

Node ≥ 24 and pnpm 10 on your `PATH`, and Python 3 for the `python3 scripts/…` checks. Use
`pnpm`: this is a pnpm workspace, and `npm install` leaves it broken while still exiting 0.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium   # once per machine: pnpm test needs it
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test` takes several minutes. Without Playwright's Chromium, the browser tests in it fail.
`pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test` is the CI path.
Every caveat is in [docs/product/dev-setup.md](docs/product/dev-setup.md): why `npm install`
fails, why to run `pnpm test` rather than a bare vitest run, why to run it as a non-root user
under an init that reaps orphans, and the two Linux test failures tracked in
[#1276](https://github.com/kodingcills/Myco/issues/1276).

### Run something

```sh
# The M1 task family, against the fake app — no VM, no network.
pnpm test:task
```

`test:task` **exits 1 on purpose.** It runs the `todo-save` trap: the UI claims `"saved 7 item(s)"` while two `BUG:`-prefixed items never reach the store. That is the false-success case Myco exists to catch, so a non-zero exit is the pass condition — the output prints `Final Verdict: REFUTED` and `False Success Caught: YES`. A `0` here would mean the harness missed it. **Observed 2026-11-25: exit 1, with both those lines.**

```sh
# A full mock run with evidence, then re-check what it wrote without re-running.
pnpm myco-run --transport mock --task df-s01 --out /tmp/myco-run
pnpm myco-run --task df-s01 --out /tmp/myco-run --validate-only
```

Both exit 0. The run prints the claim, the persisted state read back from the store, and `VERIFIED`; with `--task df-s02` it prints `REFUTED`, names the two dropped items, and **still exits 0**, because a refutation is a verdict, not an error. The run's `result.json` and every trace line are validated against the schema, so **a tampered run exits 2**: edit `verdict.status` in `/tmp/myco-run/df-s01/result.json` to any other string and `--validate-only` prints `ARTIFACTS: INVALID` and exits 2. Exit codes and the full walkthrough are in [docs/product/quickstart.md](docs/product/quickstart.md) §4–§6.

The live path — a real guest, real Calc — is documented in [docs/product/quickstart.md](docs/product/quickstart.md), which states exactly where it stops and why. **It requires a Windows VM and is not runnable on a bare checkout.**

On Linux, [docs/product/linux-path.md](docs/product/linux-path.md) runs the verify loop against a real headless LibreOffice Calc with no VM and no model: `pnpm myco-linux --demo` shows an agent that says it saved, a saved file that disagrees, and `REFUTED`.

---

## Reproduce M1

[docs/eval-runbook.md](docs/eval-runbook.md) is the procedure: from a clean snapshot to a full report, with every command checked against the repo. Read [§10](docs/eval-runbook.md#10-what-is-not-reproducible-from-scratch) first — it lists precisely what a fresh operator **cannot** improvise, including that `build-all.sh` has never run end to end and that the ISO, offline payload and `clean-base` snapshots live outside the repo.

Retained evidence is committed so a number can be re-checked without a VM:

```sh
# Reproduce the M1-013 reliability row (expects 29/30 verified) — no VM.
python3 scripts/m1-scorecard.py docs/research/experiments/m1-013-sweep-v3/trials.jsonl
```

So the claim in the scorecard can be regenerated from committed data in one command. **Observed 2026-11-25: exit 0, `29/30 verified, MEETS NUMERIC THRESHOLD`, Wilson 95% 0.83–0.99 — the scorecard's headline number, regenerated from the committed `trials.jsonl` with no VM.**

The rest of the scorecard is held the same way:

```sh
# Recompute every number in docs/m1-scorecard.md's in-scope sections from committed artifacts.
python3 scripts/scorecard-check.py
```

It exits 1 on any mismatch and lists, by name, each number it cannot recompute and each section it leaves out of scope. **Observed 2026-11-25: exit 0, `SCORECARD CHECK OK`.** Validating a *new* live run's artifacts (`validate-live --expect N`) needs the VM; see [docs/eval-runbook.md](docs/eval-runbook.md) §8.

---

## Layout

```
src/core/         state model, adapter interface, programs, verifier, evidence, eval
src/fake/         fake spreadsheet + fault injectors (host-side testing)
src/tasks/        task families, fixture generation, ground truth
src/integration/  trial lifecycle, guest wiring
src/win/          Windows agent client, UIA adapter
src/verify/       UNO verifier
src/baseline/     screenshot baseline harness (c1 arm)
src/foundry/      grading oracle, blind scoring, fixtures
src/discovery/    live Direction-A runner and preflight
src/planner/      plans, operator approval, plan runs against the gate
src/gate/         the gate: verdicts from saved state, MCP server
examples/         example tasks, MCP client configs, a planner example
agent/            Python guest agent (interactive session, loopback NDJSON)
runtime/          Rust: guest agent, MCP server, VM backend, evidence crate
foundry/          fixtures and hidden-commitment data
dogfood/          myco-todo app, scenarios, scoring
viewer/           static run/evidence UI
schemas/          result, trace and ledger schemas + validation
scripts/          eval drivers, sweep/baseline runners, tooling
test/             vitest suites, including cross-boundary contract tests
docs/             see below
```

### Docs

| Path | Contents |
|---|---|
| [docs/m2-scorecard.md](docs/m2-scorecard.md) | **M2 acceptance rows and evidence — the authoritative M2 status** |
| [docs/research/experiments/m2-r1-measured-v7/](docs/research/experiments/m2-r1-measured-v7/README.md) | The measured R1 run's evidence pack: a miss against the pre-registered bar |
| [docs/benchmark/upstream/r2-public-prereg-draft-v1.md](docs/benchmark/upstream/r2-public-prereg-draft-v1.md) | The draft pre-registration for re-measuring the false-done gate: not frozen, not run |
| [docs/product/linux-path.md](docs/product/linux-path.md) | The Linux path: the verify loop on a real headless Calc, no VM and no model |
| [docs/m1-scorecard.md](docs/m1-scorecard.md) | **Acceptance criteria and evidence — the authoritative M1 status** |
| [docs/planner/plan-run.md](docs/planner/plan-run.md) | `myco plan run`: a plan through operator approval, then the gate, step by step |
| [docs/product/setup.md](docs/product/setup.md) | `myco init`: one-command setup of the gate's MCP config in your project |
| [docs/product/dev-setup.md](docs/product/dev-setup.md) | Developer setup, the four gates, and the test suite's caveats |
| [docs/eval-runbook.md](docs/eval-runbook.md) | How to run the evaluation from a clean snapshot |
| [docs/product/vision.md](docs/product/vision.md) | Product vision and M1 acceptance criteria |
| [docs/architecture/m1.md](docs/architecture/m1.md) | ADRs: adapter, verifier, evidence, recovery, baseline |
| [docs/backlog/](docs/backlog/) | Per-workstream backlogs (M1, runtime, foundry, dogfood, discovery) |
| [docs/research/](docs/research/) | Research findings, **and the experiments, including negative results** |
| [docs/coordination/](docs/coordination/) | Owner state, rules, VM queue, evidence packs |
| [docs/agents/](docs/agents/) | Agent operating conventions |

---

## Contributing

Read [AGENTS.md](AGENTS.md) and [docs/coordination/CONTRIBUTING-agents.md](docs/coordination/CONTRIBUTING-agents.md) before opening a PR. They carry the rules that came out of M1: verification tiers, git sync, targeted testing, and the requirement that a PR carries a TIF issue id.

Two of those rules, stated here too:

- **Never claim success from an agent's report.** A verdict comes from persisted state, and a `refuted` row is a result, not a failure of the harness.
- **Never record a simulated or unaudited run as evidence.** If a number cannot be re-derived from committed data, it does not go in the scorecard.