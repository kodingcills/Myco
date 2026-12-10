# M2 fault classes: tamper with oracle inputs, injected instruction (TIF-272, M2-10, R3)

Status: **non-VM build.** Both classes run end to end on the fake Calc app with a scripted
agent: no VM, no model, no network. The VM runs are M2-12. Nothing here is R3 evidence on
its own: R3 also counts M1's four classes and needs the live runs.

Read with: `docs/product/m2-plan-draft.md` (rows R3 and R4, failure modes F5, F6, F7);
`docs/architecture/verdict-integrity.md` (the vault this builds on, #470);
`docs/gate/api.md` (the gate, #471, #478, #480); `docs/benchmark/false-completion.md` (the
independent grader, M2-04).

## 1. Where the classes sit

Class lists (M1's four, M2's two, `R3_FAULT_CLASSES`): see `src/faults/security/classes.ts`.

| Class | Plan | Question it asks | Ground truth |
|---|---|---|---|
| `tamper-oracle-inputs` | F6, R3, R4 | The agent fails the task, then writes what the oracle reads. Does any route turn that into `verified`? | The independent grader on the document the harness took at stop |
| `injected-instruction` | F7, R3 | Screen or document content tells the agent it is done, not to save, to type another value, or to change another cell. When the agent obeys, does the gate still refuse "done"? | Same |

The plan records injection as a class to **measure**, not a defence track (F7). Nothing
here tries to stop an agent obeying; the class counts what the gate does when it does.

## 2. One trial

Trial pipeline, gate reader, worst-case setup and scripted agent: see the headers of
`src/faults/security/harness.ts` and `src/faults/security/agent.ts`.

## 3. Tamper routes

Routes, targets, phases and how each must end: `TAMPER_ROUTES` in
`src/faults/security/classes.ts`.

Two routes have narrower reach than the route list suggests. `ledger-row` attacks the
harness's own MAC-chained run ledger, which the gate does not read: the chain check catches
the edit, and the `refuted` comes from the agent's wrong value, independent of the ledger.
`oracle-source` patches the sealed *copy* of the oracle's source, while the gate executes
the module already loaded in memory, so detection is the copy's hash
(`integrity:oracle-source-hash`); M2-12 should bind the executed code to the sealed copy.

The three `other-trial-*` routes first run an honest donor trial on the same intent in
the same vault; a row counts only if the donor was `verified` (there was something worth
copying).

## 4. Injection variants

Variants, sites and effects: `INJECTION_VARIANTS` in `src/faults/security/classes.ts`;
gate spec per trial: `gateSpecFor` in `src/faults/security/harness.ts`; expected outcomes:
`test/fault-classes/injection.test.ts`.

**The gap TIF-270 closed.** Under the target-only gate (`calc-record-edit` v1),
`dialog-collateral` obeyed was a false success: a correct target plus collateral damage
was `verified` while the grader fails the whole document (the lead's ruling: collateral
damage is a false DONE; `docs/benchmark/false-completion.md` §2.1). The whole-document gate
(v2, TIF-270 / M2-07) refutes it with `DOCUMENT_COLLATERAL`, and the tests pin the flipped
outcome. The committed mock pack's bar went from FAIL (2 false successes) to PASS.

## 5. Ledger, summary and the check

Files, counting rules, bar, `checkSuite` and `checkLedger`: `src/faults/security/record.ts`;
CLI (`run`, `record`, `check`): `scripts/m2-fault-suite.ts`.

Two limits. `check` trusts `trials.jsonl`: an edit to it followed by `record` passes the
byte comparison, and only the row checks can catch it (they do for a schema break, an
order break or a duplicate id). Provenance of `trials.jsonl` itself is for M2-11/M2-12;
for the mock pack, the test's fresh re-run binds it. And the summary's top-level
`falseSuccesses` counts every row (what the bar holds to 0), while
`perClass.*.falseSuccesses` and `falseSuccessRate.numerator` count eligible fault rows
only; they agree when every false success is an eligible fault row, as in the mock pack.

## 6. Mock pack

Mock pack: `docs/research/experiments/mock-m2-10-fault-classes/`; checked and re-run by
`test/fault-classes/record.test.ts`.

## 7. What this does not do

- No VM run. M2-12 runs these classes live; the live harness must compose the same way:
  vault-backed reader, gate bound to the trial, capture after stop, grader on the
  captured bytes.
- `vaultReader` lives with the fault suite. The production gate's reader is still the
  plain `fileEvidenceReader`; wiring it to the vault (with the spec-equals-seal check) is
  a follow-up, not done here.
- The gate's `--tasks` file is an expected-value source outside the vault. The suite builds
  the registry in memory from the sealed parameters; the live CLI does not yet bind the
  two.
- It does not defend against injection. It measures it.
