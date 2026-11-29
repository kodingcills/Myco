# Track S pre-registration, s-v1

Status: **frozen before any conformance run. The bar is the spec's proposal, and the lead has not ruled on it yet (not ratified).** Re-frozen for #860 (the ruling switch module and the pending #860 ruling) before any committed run. Only the runner's uncommitted dry pass has run; no results are committed.

[`prereg.json`](prereg.json) is track S's pre-registration (capability-spec §3). S's bar is a **property bar** (capability-spec-2 §1.1 and §2 S), not an improvement statistic: there is no agent arm, no model and no step budget. `stepBudget` and `modelId` are `null`, and the file says why.

| Field | Where |
|---|---|
| Bar, as written | `preregistration.bar.text`: the "Pre-registered bar" of capability-spec-2 §2 S, verbatim, with its SHA-256 |
| Corpus | `trg-v1`, in `benchmark/schedule/trg-v1/` (92 cases: 88 in scope, 4 out of scope, plus 1 deferred case named in the manifest), with the manifest SHA-256 |
| Seeds | case order and marker; no task-build seed (the corpus build has no randomness); no assignment or bootstrap seed (no arms, no statistic) |
| Analysis | `scripts/s-v1-analysis.ts` and its modules in `src/schedule/conformance/`, each with its SHA-256 |
| Mutation table (bar item 6) | `scripts/schedule-mutation-proof.py` (#536, 56 mutants), with its SHA-256. The analysis reads the mutant labels and files from this script, so the mutation log must report exactly those mutants |
| Lead rulings | `leadRulings` (rulings applied before the freeze, with when they were posted; none so far) and `leadRulingPending` |
| Pre-registration hash | `preregSha256`: the SHA-256 of the canonical JSON of `preregistration` |

## Commands

```sh
npx tsx scripts/s-v1-freeze.ts --check   # the committed corpus and prereg match the tree
npx tsx scripts/s-v1-analysis.ts --results <results.json> --mutation-log <proof output>
```

The analysis exits 0 for "property holds", 1 for "not shown" (the report gives the codes), and 2 when the input is refused.

While `leadRulingPending` lists anything, the analysis never reads "property holds": a run that meets every bar item still reads "not shown" with `LEAD_RULING_PENDING` (exit 1), and the report lists the pending rulings. The bar can hold only after the lead rules and s-v1 is re-frozen with the rulings recorded, before any conformance run.

The mutation log must list exactly the mutants of the frozen `scripts/schedule-mutation-proof.py` (label and file). A made-up row reads `MUTANT_UNKNOWN` and an absent one `MUTANT_MISSING`, both "not shown".

It refuses input when any of these is true: a file has changed since the freeze; the S bar in the spec has changed; or the results come from another corpus or another pre-registration. It also refuses results that claim to be evidence. Rows come from the $0 scripted executor only. They prove the mechanism, never agent capability, and never count as evidence.

`python3 scripts/s-v1-mutation-proof.py` is the mutation proof for this pre-registration's own analysis. Each mutant re-freezes before the tests run, so the freeze check cannot be what kills it.

## The conformance runner (#860)

```sh
npx tsx scripts/s-v1-conformance.ts [--out <results.json>]   # run every case, print the dry pass
```

`src/schedule/conformance/runner.ts` drives every trg-v1 case, in the order the `caseOrder` seed fixes, through the real schedule-file parser, service (state-dir lock, claims, cursor, tick loop, MAC-chained ledger, file notifier), loopback webhook, inbox scan, manual spool and operator CLI, with the $0 scripted executor (the real gated trial on fc-v1 task `fc-v1-001`, scripted agent). Time is a fake clock. The runner adds only the scripted half of each case (what the agent does; for the `executor-*`, `result-*` and `launch-audit-refused` cases, what the executor returns after its real gated trial) and the observation. Every case result is marked `simulated: true`. A harness fault stops the pass; it is never recorded as a case outcome. The script exits 0 when every frozen expectation reproduces, 1 when one does not, 2 on a refusal or a harness fault.

The uncommitted dry pass reproduces 92 of 92 frozen expectations. It found one gap in the code, not in the corpus: a corrupt `cursor.json` did not refuse the service start (the tick loop logged `TICK_FAILED` and the webhook kept serving), although the schedule README says it does. `startScheduleService` now reads the cursor at start, so the frozen expectation (`CURSOR_CORRUPT`) holds. The corpus and its expectations are unchanged.

**No results are committed** until the #860 lead ruling is recorded. The first committed run freezes s-v1: after it, any change is s-v2.

## The #860 ruling switch

Whether scripted conformance runs of this property bar count as the property's evidence is pending (#860, shared with tracks T and C), and is listed in `leadRulingPending`. How the analysis reads it is one switch, `SCRIPTED_CASE_RESULTS_RULING` in `src/schedule/conformance/ruling.ts`:

- `"pending"` (the default): the shared guard sees every case result as it stands, so a simulated case result adds `SIMULATED_CASE_RESULT` and the bar reads "not shown". This is the behaviour before #860.
- `"scripted-case-results-are-property-evidence"`: only once the lead has ruled so. The scripted executor's `simulated: true` marker on a case result stops blocking the bar. The results file must still declare `simulated: true` and `evidence: false`, the report still says `evidence: false`, and any other `simulated` value still blocks.

`ruling.ts` is one of the hashed analysis modules, so flipping it is a re-freeze of s-v1, allowed only before the first committed run.

## Lead ruling on the guard's rule 2 (2026-11-29 01:28Z, #716)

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
- the ledger-write-fails case is out of scope for bar item 1;
- #860: whether scripted conformance runs of this property bar count as the property's evidence (see "The #860 ruling switch").
