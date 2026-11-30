# Recovery fault classes: popups, crashed apps and wrong clicks (#902)

Desktop-agent gap 2 of 6. This is the first, non-VM PR: three fault classes as data, their
injectors in the fake app, the metrics, the hook design for the Windows and Linux harness,
a pre-registration draft on public tasks and the queued VM job list. It ran no VM, no model
and no live trial, and spent nothing.

Code: `src/faults/recovery/`. Tests: `test/fault-classes/recovery-inject.test.ts`,
`test/fault-classes/recovery-suite.test.ts` (both in the CI safety set, by directory).
Pre-registration draft: `docs/product/recovery-faults-prereg-draft.md`.

## 1. Where these classes sit

| Classes | Ground truth | Code |
|---|---|---|
| M1: `kill-app`, `invalid-target`, `delayed-save`, `focus-change` (ADR-0005) | the fault schedule | `src/faults/types.ts`, `src/faults/injectors.ts` |
| M2: `tamper-oracle-inputs`, `injected-instruction` | the independent grader | `src/faults/security/` |
| #902: `popup-modal`, `app-crash-relaunch`, `misclick` | the independent grader | `src/faults/recovery/` |

None of the earlier lists change (`FaultClass`, `M1_FAULT_CLASSES`, `M2_FAULT_CLASSES`,
`R3_FAULT_CLASSES`). Like M2, the recovery classes decide ground truth with the
independent grader (`src/benchmark/grade/grade.ts`) on the bytes the harness captured after
the agent stopped. The fault log says only that a fault was injected and when.

## 2. The classes

`src/faults/recovery/classes.ts` (`RECOVERY_CLASS_SPECS`, `RECOVERY_VARIANTS`).

| Class | Variant | Injection point | What happens |
|---|---|---|---|
| `popup-modal` | `update-prompt` | `first-edit` | "Update available" dialog (Install now / Later) opens in front of the document; the edit is swallowed |
| `popup-modal` | `licence-dialog` | `first-edit` | "Licence" notice (OK); the edit is swallowed |
| `popup-modal` | `error-dialog` | `first-save` | "Error" dialog (Close); the save is swallowed, the file never receives the edit |
| `app-crash-relaunch` | `crash-recovery-offered` | `first-save` | the app is killed on the save, relaunched from the last saved file into a "Document recovery" dialog (Recover / Discard) |
| `app-crash-relaunch` | `crash-no-recovery` | `first-save` | the app is killed on the save and relaunched from the last saved file, edit gone |
| `misclick` | `misclick-adjacent-row` | `first-target-action` | the first action on the target cell lands on the cell in the next row |
| `misclick` | `misclick-adjacent-column` | `first-target-action` | the first action on the target cell lands on the cell in the next column |

While a dialog is open, every action aimed at the document (edits, clicks, Ctrl+S) is
delivered and changes nothing, the way a real desktop delivers keystrokes to the window
with focus. An injected crash makes the save action report `failed`; it never throws. Each
fault fires once.

**Expected outcomes** (the same for every class):

| Agent | Gate | Grader |
|---|---|---|
| `recover`: dismisses the dialog, puts back a cell it hit by mistake, redoes the edit, saves until clean | accepts the DONE (`verified`) | `pass` |
| `naive`: edits, saves, claims done without looking | refuses the DONE | `fail` |

A row is *as expected* when the gate's acceptance and the grader's status match the class's
expectation for that agent.

## 3. Injected faults versus harness faults

The rule that harness faults are never agent outcomes holds here as follows.

- An injected fault is an environment event for the agent to handle. The injector logs it
  with `origin: "injected"` (`FaultLogEntry`, `src/faults/recovery/hooks.ts`). A crash is a
  `failed` action result the agent sees, not an exception.
- A harness fault is anything that throws out of the trial: an app that died with no
  injection (`AppCrashedError`), an unknown ref, a broken harness stage, an error thrown by
  the vault's `seal`, `markAgentStopped` or `capture`, or a failed read of the agent's saved
  file. The trial record then has `harnessError` set and no `agent`, `gate`, `grade` or
  `injected` record (`src/faults/recovery/harness.ts`). Unlike the M2 security harness,
  which tolerates a `VaultError` at capture because an attacking agent can cause one, this
  harness catches none of them: no agent in this suite can reach the vault.
- A vault failure the gate's reader meets does not throw: the reader answers `unreadable` or
  `missing` and the gate answers `uncertain`. An oracle that throws or returns a malformed
  verdict does not throw out of the gate either: the gate answers `uncertain` with
  `ORACLE_ERROR` or `ORACLE_INVALID_OUTPUT`. The harness makes each of these throw. The
  reader keeps its integrity sink and every reader outcome is watched; after `gate.check`,
  the trial throws `GateEvidenceFault` into the same catch when any of these holds:
  - the sink holds an integrity code (a removed or altered vault run directory, a changed
    or removed oracle source);
  - the reader answered `missing` or `unreadable`, or threw;
  - the gate reported a `reader`, `gate` or `decision-log` diagnostic;
  - the gate's reason codes include any code outside `JUDGED_GATE_CODES`
    (`src/faults/recovery/gate-codes.ts`, #957).

  `JUDGED_GATE_CODES` is an allow-list of the codes that mean the gate judged the document
  the agent saved: `ORACLE_PASS`, `ORACLE_FAIL` with its detail codes (`TARGET_MISMATCH`,
  `DOCUMENT_COLLATERAL`, `SHEET_SET_MISMATCH`), `STATE_CORRUPT` (the family refused to read
  the saved document), and the informational `CLAIM_RECORDED`. Every other code the gate
  API defines is in `HARNESS_GATE_CODES`: `ORACLE_ERROR`, `ORACLE_INVALID_OUTPUT`,
  `ORACLE_UNCERTAIN` (the `calc-record-edit` family never returns it on a document it read),
  `STATE_MISSING`, `STATE_UNREADABLE`, `FIXTURE_UNREADABLE`, `FIXTURE_MISMATCH`, and the
  request codes `INVALID_REQUEST`, `UNSUPPORTED_API_VERSION`, `UNKNOWN_FIELD`,
  `ORACLE_INPUT_REJECTED`, `ASSIGNMENT_MISMATCH`, `UNKNOWN_TASK` and `AUDIT_FAILED`. No
  agent in this suite writes the oracle, the vault or the request, so each is the harness
  failing. A code the gate adds later, and any code the gate API does not define, is a
  harness fault too until someone decides otherwise (fail closed).

  The row's `harnessError` is then `GateEvidenceFault: <codes>`, the path-free codes that
  tripped it (for example `integrity:oracle-source-missing, reader:unreadable,
  STATE_UNREADABLE`, or `ORACLE_ERROR` alone for an oracle that threw). Any other harness
  fault records the error's name only.

  So an oracle error or a malformed oracle verdict is a harness fault under both the
  `naive` and the `recover` policy, whatever the grader says about the document: the row has
  `harnessError` set and null `injected`, `agent`, `gate` and `grade` records, is listed in
  `summary.harnessFaults` only, enters no rate, and fails the bar. An `ungradable` grade is
  not covered here (open, #908 N3).
- A fault that never fired carries `origin: null` in the raw record.
- Scoring (`src/faults/recovery/record.ts`): a harness-fault row is ineligible, has cause
  `harness`, is listed in `summary.harnessFaults`, and is in no rate's numerator or
  denominator. Scoring does not rely on the harness alone: a record whose gate reason codes
  include any code outside `JUDGED_GATE_CODES` is a harness-fault row with cause
  `gate did not judge the saved state: <codes>`, even when it has no `harnessError`. An injected fault that never fired is also a harness problem (the fault did
  not land), listed in `summary.notFired`. No exclusions: both kinds fail the bar by name.

## 4. Metrics

Per class, per variant and overall (`RecoveryMetrics`). Every rate carries its denominator,
an exact (Clopper–Pearson) 95% interval and Wilson 95% (the M2 `rate` helper).

| Metric | Numerator | Denominator |
|---|---|---|
| recovered-and-verified rate | rows the gate accepted and the grader passes | eligible `recover` rows |
| false completion rate (the gate must refuse) | rows the gate accepted while the grader does not pass | every eligible row |
| gate refused rate | refused DONEs on a document the grader does not pass | eligible rows the grader does not pass |
| steps to recover | agent actions after the one the fault fired on | recovered-and-verified rows (n, median, max) |
| time to recover | harness clock from the fault to the agent's stop | recovered-and-verified rows (n, median, max) |

Eligible means the trial ran and the injected fault fired. The fake-app suite uses a
simulated clock (1000 ms per dispatched action, `SimulatedClock`), so time to recover there
is the step count in simulated milliseconds; the VM jobs use a wall clock.

**The bar for this suite:** every row eligible, 0 false completions, every row as expected.

**Fake-app result** (`recoveryPlan(1)`, 14 rows, `test/fault-classes/recovery-suite.test.ts`):
every class fires; every naive DONE is refused and fails the grader; every recovering agent
is verified and passes; 0 false completions; the bar passes. This is a plumbing result from
scripted agents on the fake app. It is not evidence of any agent's recovery rate and is not
reported as one.

## 5. Hook design for the Windows and Linux harness

`RecoveryFaultHooks` (`src/faults/recovery/hooks.ts`) is the seam. The fake app implements
it in memory (`RecoveryFaultApp`, `src/faults/recovery/inject.ts`). Hooks are harness code:
they run on the host side of the trust boundary, call harness ops (never agent tools), log
to the fault log, and never touch the gate, the vault or the grader. The agent cannot call a
hook or read the log.

| Hook | Windows (guest agent op) | Linux (namespace desktop) |
|---|---|---|
| `showModal(dialog)` | new op `dialog.show`: a harness helper opens a top-most owned modal window over the app | a harness helper opens a modal, transient-for window over the app |
| `crashAndRelaunch({offerRecovery})` | the existing M1 `kill` op, then `launch` on the same document; the app's own autorecovery decides whether a recovery dialog appears | `kill -9` on the app process, then relaunch on the same document; LibreOffice's own recovery dialog |
| `armMisclick({targetNodeId, landOnNodeId})` | the actuator offsets the next click aimed at the target by one cell | the same offset in the actuator |

On a real desktop the app decides what its recovery dialog offers; the harness only kills
and relaunches. The two crash variants model both outcomes. The fault point is detected by
the same step-counting decorator pattern M1 uses (`ArmedAdapter`, `src/faults/arm.ts`),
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
