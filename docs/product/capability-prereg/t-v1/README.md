# Track T pre-registration, t-v1 (draft)

Status: **draft** (#861). The byo-v1 corpus and the mutation table are frozen. The bar is the spec's proposal and is not ratified. The property-vs-simulated question is resolved by the lead ruling of 2026-11-29 (see below). Nothing has been run under t-v1.

[`prereg.json`](prereg.json) pre-registers track T's **registration property**, the acceptance bar of capability-spec-2 §2 T. It is a property bar, so there is no agent arm, no model and no step budget (`stepBudget` and `modelId` are `null`, and the file says why).

| Field | Where |
|---|---|
| Bar, as written | `preregistration.bar.text`: the registration items 1 to 5 of spec-2 §2 T, verbatim, with their SHA-256 |
| Corpus | `byo-v1` in [`benchmark/plugins/byo-v1/`](../../../../benchmark/plugins/byo-v1/README.md): 11 planted bad plugins and the correct example (csv-ledger), with the manifest SHA-256 |
| Mutation table (bar item 5) | `src/plugins/byo-v1/mutation-table.ts` (16 mutants over the six guards item 5 names) and its proof `scripts/byo-v1-mutation-proof.ts`, each with its SHA-256 |
| Analysis | `scripts/t-v1-analysis.ts` and its modules, including the shared capability-analysis guard (`src/capability/analysis-guard.ts`), each with its SHA-256 |
| Seeds | none: registration has no randomness (fixed host corruption offsets, corpus order) |
| Lead rulings | `leadRulings` (the property-vs-simulated ruling of 2026-11-29) and `leadRulingPending` |
| Pre-registration hash | `preregSha256`: the SHA-256 of the canonical JSON (sorted keys, no whitespace) of `preregistration` |

## Commands

```sh
npx tsx scripts/t-v1-freeze.ts --check            # prereg.json matches the tree
npx tsx scripts/byo-v1-freeze.ts --check          # the corpus manifest matches the tree
npx tsx scripts/byo-v1-mutation-proof.ts          # bar item 5: every mutant killed by its named test
npx tsx scripts/t-v1-analysis.ts --results <t-v1-results.json>
```

The analysis exits 0 for "property holds", 1 for "not shown" (the report gives the codes) and 2 when the input is refused. It refuses a pack whose pre-registration hash is not this file's, or whose commit does not hold this file (the shared guard), results from another corpus, and results that claim to be evidence. It recomputes every row against the frozen expectations; a row's own `matches` is never trusted.

While `leadRulingPending` or `pending` lists anything, the analysis never reads "property holds" (`LEAD_RULING_PENDING`).

The analysis fails closed on simulation, on its own and whatever the shared guard does with an absent marker. A row (or a mutation result) counts toward any bar item, item 1 included, only when the results file and the row each carry `provenance: "scripted"` and `simulated: false` as own members. Anything else makes it a `SIMULATED_CASE_RESULT` diagnostic: the report lists it with its reason (`SIMULATED`, `SIMULATED_MARKER_MISSING`, `SIMULATED_MARKER_MALFORMED`, `PROVENANCE_MISSING`, `PROVENANCE_NOT_SCRIPTED`, or `FILE_NOT_SCRIPTED` when the file itself is not a scripted run), it adds to no count, and the verdict reads "not shown". A file that is not a scripted run also reads `RESULTS_NOT_SCRIPTED`. There is no switch: the analysis takes no option and reads no environment variable, the command takes only `--results <path>`, and a results file with a member outside its schema is refused.

## Lead ruling (resolved)

**Property bar vs simulated rows**, shared with tracks S (#860) and C (#863), ruled on 2026-11-29 at 11:41Z ([#861 comment 7255284847](https://github.com/kodingcills/Myco/issues/861#issuecomment-7255284847), the banner atop #861). Simulated results never count as evidence; no bar is relaxed; T is measured from scripted runs (spec-2 §1.1); `SIMULATED_CASE_RESULT` rows are labelled diagnostics, excluded from pass/fail; no switch, flag, environment variable or config may let a simulated row count, and a test proves it (`test/plugins/t-v1-prereg.test.ts`). It is recorded in `leadRulings`. No spec contradiction was found for T, so no amendment is needed.

## Lead ruling pending

- Ratification of T's registration bar itself.
- Proposed here: crash-as-catch is planted twice (a crash and a timeout), so the bad-plugin count is 11.

## Not built yet

The **conformance runner**: it registers byo-v1, runs the item 2 independent check, the item 3 edit and the item 4 sandbox probes, and writes the results file with the mutation proof's outcomes. Until it records items 2 to 4, the analysis reads `ITEM_2_ORACLE_CHECK_NOT_RECORDED`, `ITEM_3_NOT_RECORDED` and `ITEM_4_NOT_RECORDED`. The same properties are already tested in CI (`test/plugins/byo-v1-corpus.test.ts`, `test/plugins/sandbox.test.ts`, `test/plugins/csv-ledger-e2e.test.ts`). While no run data references t-v1, it may be re-hashed in place; after the first committed run, any change is t-v2.

## Not pre-registered here

The reader experiment (`C1+T` vs `C1`) is not pre-registered and is not run. Its tasks are Myco-authored (#701, #671), and its public analog (WindowsAgentArena Notepad) needs the Windows VM.
