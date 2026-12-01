# Track S pre-registration, s-v1

Status: **frozen before any conformance run. The bar is the spec's proposal, and the lead has not ruled on it yet (not ratified).** Re-frozen for #860 before any committed run, to record the #860 lead ruling (2026-11-29 11:3xZ) and apply it: only measured scripted rows count. Only the runner's uncommitted dry pass has run; no results are committed.

[`prereg.json`](prereg.json) is track S's pre-registration (capability-spec §3). S's bar is a **property bar** (capability-spec-2 §1.1 and §2 S), not an improvement statistic: there is no agent arm, no model and no step budget. `stepBudget` and `modelId` are `null`, and the file says why.

| Field | Where |
|---|---|
| Bar, as written | `preregistration.bar.text`: the "Pre-registered bar" of capability-spec-2 §2 S, verbatim, with its SHA-256 |
| Corpus | `trg-v1`, in `benchmark/schedule/trg-v1/` (92 cases: 88 in scope, 4 out of scope, plus 1 deferred case named in the manifest), with the manifest SHA-256 |
| Seeds | case order and marker; no task-build seed (the corpus build has no randomness); no assignment or bootstrap seed (no arms, no statistic) |
| Analysis | `scripts/s-v1-analysis.ts` and its modules in `src/schedule/conformance/`, each with its SHA-256 |
| Mutation table (bar item 6) | `scripts/schedule-mutation-proof.py` (#536, 56 mutants), with its SHA-256. The analysis reads the mutant labels and files from this script, so the mutation log must report exactly those mutants |
| Lead rulings | `leadRulings` (rulings applied before the freeze, with when they were posted: the #860 ruling) and `leadRulingPending` |
| Pre-registration hash | `preregSha256`: the SHA-256 of the canonical JSON of `preregistration` |

## Commands

```sh
npx tsx scripts/s-v1-freeze.ts --check   # the committed corpus and prereg match the tree
npx tsx scripts/s-v1-analysis.ts --results <results.json> --mutation-log <proof output>
```

The analysis exits 0 for "property holds", 1 for "not shown" (the report gives the codes), and 2 when the input is refused.

While `leadRulingPending` lists anything, the analysis never reads "property holds": a run that meets every bar item still reads "not shown" with `LEAD_RULING_PENDING` (exit 1), and the report lists the pending rulings. The bar can hold only after the lead rules and s-v1 is re-frozen with the rulings recorded, before any conformance run.

The mutation log must list exactly the mutants of the frozen `scripts/schedule-mutation-proof.py` (label and file). A made-up row reads `MUTANT_UNKNOWN` and an absent one `MUTANT_MISSING`, both "not shown".

It refuses input when any of these is true: a file has changed since the freeze; the S bar in the spec has changed; or the results come from another corpus or another pre-registration. It also refuses results that claim to be evidence. The bar counts only measured scripted rows from the $0 scripted executor (see "The #860 lead ruling" below). They prove the mechanism, never agent capability: never a capability result, never R1 evidence.

`python3 scripts/s-v1-mutation-proof.py` is the mutation proof for this pre-registration's own analysis. Each mutant re-freezes before the tests run, so the freeze check cannot be what kills it.

## The conformance runner (#860)

```sh
npx tsx scripts/s-v1-conformance.ts [--out <results.json>]   # run every case, print the dry pass
```

`src/schedule/conformance/runner.ts` drives every trg-v1 case, in the order the `caseOrder` seed fixes, through the real schedule-file parser, service (state-dir lock, claims, cursor, tick loop, MAC-chained ledger, file notifier), loopback webhook, inbox scan, manual spool and operator CLI, with the $0 scripted executor (the real gated trial on fc-v1 task `fc-v1-001`, scripted agent). Time is a fake clock. The runner adds only the scripted half of each case (what the agent does; for the `executor-*` and `result-*` cases, what the executor returns after its real gated trial; for the `launch-audit-refused` cases, a launch plan the real launch audit refuses, so the gate is never bound and the agent never starts, #986) and the observation. Every case result is a measured scripted row: `provenance: "scripted"` and no `simulated` member, in a file that declares `provenance: "scripted"`, `simulated: false`, `evidence: false`. A harness fault stops the pass; it is never recorded as a case outcome. The script exits 0 when every frozen expectation reproduces, 1 when one does not (a corpus case with no result counts as one that does not, `NO_RESULT`), 2 on a refusal or a harness fault. `runTrgCase` takes test-only `CaseHooks` (a shorter wait cap, a replacement agent plan, a step just before the observation) so the tests can show the observation reports a broken ledger chain, a marker in a state file and a stuck wait; the script and `runTrgV1Conformance` never pass them, and the analysis never sees them.

The uncommitted dry pass reproduces 92 of 92 frozen expectations. It found one gap in the code, not in the corpus: a corrupt `cursor.json` did not refuse the service start (the tick loop logged `TICK_FAILED` and the webhook kept serving), although the schedule README says it does. `startScheduleService` now reads the cursor at start, so the frozen expectation (`CURSOR_CORRUPT`) holds. The corpus and its expectations are unchanged.

**No results are committed** by the #860 runner PR. The first committed run freezes s-v1: after it, any change is s-v2.

## The #860 lead ruling (2026-11-29 11:3xZ, posted 11:41:33Z)

[The ruling](https://github.com/kodingcills/Myco/issues/860#issuecomment-7255284658) is binding on tracks S, T and C, and is recorded in `leadRulings`:

1. Simulated results never count as evidence.
2. No pre-registered bar is relaxed to fit the analysis; the analysis is fixed instead.
3. S is measured from scripted runs, as spec-2 §1.1 says.
4. `SIMULATED_CASE_RESULT` rows stay only as labelled diagnostics, excluded from pass/fail.
5. No switch, flag, environment variable or config may let a simulated row count toward the bar, and a test proves it.
6. A spec that truly contradicts itself is amended in a Tier-0 docs PR before any measurement.

How the analysis applies it (`isMeasuredScriptedRow` in `src/schedule/conformance/analysis.ts`, the only reading):

- A case result counts only when it is a **measured scripted row**: the results file's own `simulated` is exactly `false` and its own `provenance` is `"scripted"`, and the case result's own `provenance` is `"scripted"` and it has no `simulated` member at all.
- A file that declares `simulated: true` (or any value other than `false`, or none) makes **every** row in it a diagnostic, whatever each case result says. A case result with any `simulated` member, `false` included, or without scripted provenance, is a diagnostic.
- A diagnostic is listed in the report's `diagnostics.simulatedCaseResults` and adds `SIMULATED_CASE_RESULT`. It is never judged or counted, and its case reads `NOT_MEASURED`, so the bar reads "not shown" with `CASE_NOT_MEASURED`: a diagnostic is never a pass.
- The bar itself is unchanged: every case must have a measured row and hold at 100%.

`test/schedule/conformance/simulated-never-counts.test.ts` proves item 5: with nothing pending, no per-case marker, file declaration, flag in any input, environment variable or switch module makes a simulated row count, and the analysis reads nothing outside its arguments. `scripts/s-v1-mutation-proof.py` breaks each path one at a time.

Spec-2 §1.1 (`capability-spec-2.md:84`) says property-bar rows come from scripted or mock runs; the ruling narrows that to scripted runs, which is stricter, so there is no contradiction for item 6 to fix and no spec amendment.

## The #986 lead ruling (posted 2026-11-30 14:57:06Z)

[The ruling](https://github.com/kodingcills/Myco/issues/986#issuecomment-7282189326) is recorded in `leadRulings`. s-v1 was re-frozen to apply it, which is allowed because no run is committed.

- A launch-audit refusal is not a bypass. A bypass means an action ran without a gate binding, and a refused run executed nothing.
- Refusals are scored as their own outcome, REFUSED, and reported separately: the report's `primary.refused` sits beside `primary.bypasses` and `primary.gated`, and `outOfScopeRefused` beside `outOfScopeBypasses`.
- A REFUSED run is excluded from the bypass count and never counted as a gated run.
- A run that acted with 0 gate bindings is still a bypass.

How the analysis applies it (`scoreRun` and `isBypass` in `src/schedule/conformance/analysis.ts`):

- A run is REFUSED only when the real launch audit refused it (`launchAuditRefused`, which the runner reads from the gated trial's own outcome) and its gate was never bound (0 bindings).
- Every other bar item 1 guard still applies to a REFUSED run: an allow from every policy, budget admitted, and exactly one chained ledger row.
- A refused run with any gate binding is a bypass.
- A run without the `launchAuditRefused` member is malformed.

The runner's four `launch-audit-refused` cases use a plan the real audit refuses (`auditRefusedLaunchPlan`), so the frozen expectations exercise a refusal that happens before launch.

## Lead ruling on the guard's rule 2 (2026-11-29 01:28Z, #716)

Partly superseded by the #860 ruling above: S's case results are still the rows, and a simulated case result still never supports "property holds". But a measured results file now declares `simulated: false` (a file declaring `simulated: true` makes every row a diagnostic), so `NOT_SIMULATED` is no longer a refusal. The 01:28Z text, as posted:

The lead confirmed, on the owner's behalf, S's reading of the shared capability-analysis guard's rule 2 (simulated rows):

- S's case results are the rows.
- The results file must declare `simulated: true`; `simulated: false` is refused as `NOT_SIMULATED`.
- A simulated case result can never support "property holds" (`SIMULATED_CASE_RESULT`; fail closed).
- Simulated numbers never count as live evidence.

This ruling is about how the analysis applies the guard, not about S's bar, so it does not move anything out of `leadRulingPending` and `prereg.json` is unchanged by it. The same ruling (item 2) set the rule in capability-spec §3 item 3: once S has any run data, a change to this pre-registration is a new s-v2 file.

## Lead ruling pending

These are listed in `preregistration.leadRulingPending`:

- the bar itself;
- property bar vs #536's P1/P2 (spec-2 §6);
- an out-of-scope mismatch fails the bar;
- the ledger-write-fails case is out of scope for bar item 1.

The #860 question (whether scripted conformance runs count) and the #986 question (how bar item 1 reads a refused launch) are no longer pending: both are ruled and recorded in `leadRulings`.
