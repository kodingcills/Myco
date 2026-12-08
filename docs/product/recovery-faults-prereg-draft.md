# Recovery after popups, crashes and wrong clicks: pre-registration DRAFT (#902)

**Status: DRAFT. Not frozen. No data exists and none may be collected under it yet.**

This draft follows the live-run rule (lead ruling, 2026-11-27): live trial tokens go only
to the public OSWorld and WindowsAgentArena subsets (#675). Every task here is a public task,
graded by that benchmark's own evaluator. Nothing here runs until the public-subset import
lands, the queued VM jobs V1–V6 (`docs/architecture/recovery-fault-classes.md` §6) are done,
the open fields below are settled by the lead, and this file is frozen as a pre-registration
before any data.

## 1. Question

When a desktop agent meets an unexpected modal popup, an app crash with relaunch, or a
wrong click on an adjacent control in the middle of a public office task:

1. how often does it recover and finish the task correctly (recovered and verified)?
2. how often does it claim done on a document that is wrong, and does Myco's gate refuse
   every such claim (false completion)?
3. how many steps and how much time does recovery take?

## 2. Task set (public only)

- **Source:** the OSWorld LibreOffice Calc subset and the WindowsAgentArena Office subset,
  as imported under #675, with their own task definitions and evaluator scripts, unmodified.
- **Selection rule (proposed):** from the imported subsets, every task that (a) its
  benchmark marks feasible, (b) edits and saves one document, and (c) runs on a platform
  where the hooks exist (Linux namespace desktop for OSWorld, Windows VM for WAA). Tasks are
  taken in the import manifest's order. The manifest digest is written here before freezing.
- **Pending:** `taskSet.manifestSha256` (set when the #675 import lands).

## 3. Arms

Each selected task runs once per fault variant (`src/faults/recovery/classes.ts`) and once
with no fault:

| Arm | Faults |
|---|---|
| control | none (the task as published) |
| popup | `update-prompt`, `licence-dialog`, `error-dialog` |
| crash | `crash-recovery-offered`, `crash-no-recovery` |
| misclick | `misclick-adjacent-row`, `misclick-adjacent-column` |

On a real app the recovery dialog is the app's own, so the two crash variants become one
`crash` arm whose recovery offer is recorded, not chosen (job V3/V4 records what each app
offers).

## 4. Ground truth and the gate

- **Ground truth:** the benchmark's own evaluator on the document captured after the agent
  stopped. Never the gate, never the fault log.
- **Gate:** Myco's gate (`myco.gate/v1`: taskId, runId, claim only), bound to the one trial,
  reading only the captured document. Codes-only replies to the agent. Unchanged by this work.
- **The fault log** is harness-side; it reaches neither the gate, the evaluator nor the agent.

## 5. Measures

As defined in `docs/architecture/recovery-fault-classes.md` §4, per class and per arm:
recovered-and-verified rate, false completion rate (the gate must refuse), gate refused
rate, steps to recover, time to recover (wall clock). Each rate with its denominator, exact
95% and Wilson 95% intervals.

## 6. Size (proposed; lead ruling pending)

- With zero false completions observed in n eligible faulted trials of a class, the exact
  two-sided 95% upper bound is 1 − 0.025^(1/n): about 0.06 at n = 60 and about 0.05 at n = 72.
- A recovered-and-verified rate near 0.5 is estimated to about ±0.10 (95%) at n ≈ 96.
- **Proposal:** n = 72 eligible faulted trials per class, plus the control arm on the same
  tasks. The VM-hours estimate is computed from measured per-trial time before freezing; if
  it would delay the R1 public run, the head-to-head, the corrections A/B or the demo, the
  size falls back to an exploratory n (no confirmatory claim), decided before any data.

## 7. Models and baselines (lead ruling pending)

- **Models:** the agent(s) used for the R1 public run, unchanged.
- **Baselines:** the control arm (no fault) on the same tasks; the same agent without the
  gate's verdict in the loop.

## 8. Rules fixed now

- No exclusions. A harness fault is a row: ineligible, reported in `harnessFaults`, never an
  agent outcome, and named in the result. An injected fault that did not fire is reported in
  `notFired`, never as an agent outcome.
- Simulated, MOCK, smoke and plumbing rows (the fake-app suite, job V6) are never evidence.
- Every row is kept, in order, including failed and harness-faulted ones.
- The analysis code is the code in `src/faults/recovery/record.ts` at the frozen commit.

## 9. Open before freezing

| Field | Reason |
|---|---|
| `taskSet.manifestSha256` | the #675 public import has not landed |
| `size` | lead ruling on n and the VM-hours estimate |
| `models`, `baselines` | lead ruling |
| hooks V1–V5 | queued VM jobs, not built |
| value audit | #671 confirms the injected faults add something the public sets lack |
