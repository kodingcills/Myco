# Myco

Make existing desktop software reliably executable by AI agents: **verified operations, recoverable execution, reusable procedural knowledge.**

Agents can already touch desktop software. The unsolved problem is *trust* — knowing whether a click actually changed the application, and being able to undo it when it did not. Myco's answer is to treat the desktop as a program: read authoritative app state, drive it through guarded steps, and decide success **only** from persisted state that the agent cannot write.

**Where this is going:** Myco is solving desktop use for agents broadly: letting AI agents operate real desktop software reliably, recoverably and at scale. Verified completion, the gate that checks whether a task really persisted, is the first proven piece, not the whole product. See the roadmap in [docs/product/vision.md](docs/product/vision.md).

**Status: Milestone 2 in progress.** M1 (verified, recoverable `calc-record-edit` execution on real LibreOffice Calc in Windows 11 ARM64) was signed off on 2026-11-25; [docs/m1-scorecard.md](docs/m1-scorecard.md) is its record. M2 is building a planner on top of the gate: a goal becomes a plan, and each step of the plan is checked on a desktop. None of M2's eight acceptance rows is DONE yet. [docs/m2-scorecard.md](docs/m2-scorecard.md) is the status of record, not this page. What runs today, and what does not run yet, is in [What runs today](#what-runs-today).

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
- **`myco-linux --demo`** is the real proof, on Linux. A real headless LibreOffice Calc edits a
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
- **`myco init`** wires the gate into your project's `.mcp.json` and `.codex/config.toml`, and
  touches nothing outside the project. Run again, it changes nothing. On Linux it also checks
  for LibreOffice Calc and Python-UNO, and exits 1 if either is missing (the configs are still
  written). Details: [docs/product/setup.md](docs/product/setup.md).

CI's `newcomer path (ubuntu-latest)` job clones the repo and runs the block above, verbatim,
on a clean runner (`test/init/newcomer-path.test.ts`).

To see the gate demo in a local page (frame slider and verdict timeline):

```sh
pnpm myco-watch --demo calc-multi-step --port 0   # serves until Ctrl-C: the same, in a local page (frame slider + verdict timeline)
```

It prints its local URL and keeps serving until you press Ctrl-C. A 90-second walkthrough with
the exact commands is in [docs/product/demo-storyboard.md](docs/product/demo-storyboard.md): it
also re-verifies demo runs with `myco verify`, replays a recorded run, and exports it with
`myco clip export` as a MOCK-watermarked GIF (mock, not evidence).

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
| 7. Baseline | Myco 29/30 verified vs the screenshot baseline 0/30, on the same 30 tasks paired by index; p = 3.73e-9 |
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
| **Planner** (`myco plan run`, `myco plan propose`, [docs/planner/plan-run.md](docs/planner/plan-run.md)) | A plan from a file, or from a **recorded** model reply to a goal, goes through operator approval of every done-check, then runs step by step against the real gate | `myco plan propose` is one metered live call that writes a `myco.planner.recording/1` file for `myco plan run --recorded`; it needs a key and a spend cap and **has not been called live yet**, so the runnable path stays the recorded one |
| **Agents** (`src/planner/agents.ts`, `src/planner/real-agent.ts`, `src/planner/live-agent.ts`) | A scripted agent (fixture state per step), or a **replayed** real-agent trace. `--live` drives the live model on the C1 Windows guest, Calc steps only, every action policed ([docs/planner/plan-run.md](docs/planner/plan-run.md#the-guest-connection)) | `--live` needs the Windows VM, a key and a spend cap, and **has not been run on a real guest yet**; tests cover it with fakes only |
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
| **Viewer** (`viewer/`) | Static UI over recorded runs and evidence. The `#/plan` route shows the recorded milk / eggs / bread planner example as a DAG, each step with its done-check; no model call | No |
| **Dogfood** (`dogfood/`) | `myco-todo`, a small app with a seeded persistence bug, for end-to-end checks | Partly |

Core invariant: **`ActResult` never claims goal success, and the runner never decides task success.** Only the verifier, reading persisted state, produces a `verified` verdict — and the eval harness independently recomputes ground truth to catch a verifier that rubber-stamps.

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

That is the check that matters: the claim in the scorecard can be regenerated from committed data in one command. **Observed 2026-11-25: exit 0, `29/30 verified, MEETS NUMERIC THRESHOLD`, Wilson 95% 0.83–0.99 — the scorecard's headline number, regenerated from the committed `trials.jsonl` with no VM.**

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

Read [AGENTS.md](AGENTS.md) and [docs/coordination/CONTRIBUTING-agents.md](docs/coordination/CONTRIBUTING-agents.md) before opening a PR. They carry the rules that came out of M1 the hard way — verification tiers, git sync, targeted testing, and the requirement that a PR carries a TIF issue id.

Two rules worth stating on the front page because they are the ones that cost the most:

- **Never claim success from an agent's report.** A verdict comes from persisted state, and a `refuted` row is a result, not a failure of the harness.
- **Never record a simulated or unaudited run as evidence.** If a number cannot be re-derived from committed data, it does not go in the scorecard.