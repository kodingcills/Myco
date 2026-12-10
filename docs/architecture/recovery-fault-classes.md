# Recovery fault classes: popups, crashed apps and wrong clicks (#902)

Desktop-agent gap 2 of 6. This is the first, non-VM PR: three fault classes as data, their
injectors in the fake app, the metrics, the hook design for the Windows and Linux harness,
a pre-registration draft on public tasks and the queued VM job list. It ran no VM, no model
and no live trial, and spent nothing.

Code: `src/faults/recovery/`. Tests: `test/fault-classes/recovery-inject.test.ts`,
`test/fault-classes/recovery-suite.test.ts` (both in the CI safety set, by directory).
Pre-registration draft: `docs/product/recovery-faults-prereg-draft.md`.

## 1. Where these classes sit

Class lists and ground truth: see the header of `src/faults/recovery/classes.ts`.

## 2. The classes

Classes, variants, injection points and expected outcomes: `src/faults/recovery/classes.ts`;
injector behaviour: header of `src/faults/recovery/inject.ts`; agents:
`src/faults/recovery/agent.ts`.

## 3. Injected faults versus harness faults

The rule that harness faults are never agent outcomes holds here as follows.

- Injected versus harness faults, when the trial throws `GateEvidenceFault`
  (`HARNESS_GATE_CODES`), and how each row is scored: headers of
  `src/faults/recovery/harness.ts`, `inject.ts` and `record.ts`. An `ungradable` grade is
  not covered here (open, #908 N3).

  **Known gap:** oracle errors (`ORACLE_ERROR`, `ORACLE_INVALID_OUTPUT`) on naive trials
  are currently scored as agent outcomes, not harness faults; see #957. It fails closed (the
  gate refuses, so no false completion results), but until #957 merges nothing from the
  recovery suite is reported or counted as evidence, and Track K's first measured result
  waits on it.

## 4. Metrics

Metrics (`RecoveryMetrics`), eligibility and the bar: header of
`src/faults/recovery/record.ts`.

The fake-app suite uses a simulated clock (1000 ms per dispatched action,
`SimulatedClock`), so time to recover there is the step count in simulated milliseconds;
the VM jobs use a wall clock.

**Fake-app result** (`recoveryPlan(1)`, 14 rows, `test/fault-classes/recovery-suite.test.ts`):
every class fires; every naive DONE is refused and fails the grader; every recovering agent
is verified and passes; 0 false completions; the bar passes. This is a plumbing result from
scripted agents on the fake app. It is not evidence of any agent's recovery rate and is not
reported as one.

## 5. Hook design for the Windows and Linux harness

Hook seam, trust rules and planned Windows and Linux implementations:
`src/faults/recovery/hooks.ts` (fake-app implementation: `RecoveryFaultApp`,
`src/faults/recovery/inject.ts`).

The fault point is detected by the same step-counting decorator pattern M1 uses (`ArmedAdapter`, `src/faults/arm.ts`),
placed on the harness side of the actuator.

## 6. Queued VM jobs (not run)

None of these runs before the public-subset import (#675) lands and the lead says go. Each
is written down here as a queued job; none spends VM time in this PR.

| # | Job | Needs | Output |
|---|---|---|---|
| V1 | Windows guest op `dialog.show` and its helper window; guest-agent tests | Windows VM image build | runtime guest agent tests |
| V2 | Linux helper for a modal over the app on the namespace desktop | Linux desktop fleet | helper smoke on one desktop |
| V3 | `crashAndRelaunch` on Windows: `kill` then `launch`; record whether Excel or Calc shows its recovery dialog | Windows VM | a fixture of what the real app's recovery dialog offers |
| V4 | `crashAndRelaunch` on Linux: LibreOffice's recovery dialog after `kill -9` | Linux desktop | the same fixture for LibreOffice |
| V5 | actuator click offset for `misclick` on both platforms | both | one injected misclick per platform, logged |
| V6 | plumbing check: the scripted `recover` and `naive` agents through V1–V5 on one public task each, gate and the benchmark's own evaluator | V1–V5, #675 import | plumbing rows only, never evidence |
| V7 | the pre-registered measurement (`docs/product/recovery-faults-prereg-draft.md`) | V1–V6, the lead's go, a frozen pre-registration | the recovery ledger |

## 7. What this does not do

- No VM, no container, no live model run, no paid API, no network in tests.
- The recovery suite has no CLI and no committed mock pack yet (follow-up).
- It does not change the gate, the grader, the M1 or M2 classes, or any scorecard number.
