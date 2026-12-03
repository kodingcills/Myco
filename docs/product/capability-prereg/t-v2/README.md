# Track T pre-registration, t-v2 (draft)

Status: **draft** (#861). t-v2 supersedes [t-v1](../t-v1/) for new runs. Round-one runs remain bound to the original t-v1 freeze. The byo-v1 corpus and mutation table remain frozen. Ratification of the proposed registration bar is pending. The lead resolved the property-vs-simulated question on 2026-11-29.

The round-one runner and its pinned sources are at commit `bcc7bb59`. Use `npx tsx scripts/t-v1-freeze.ts --check` to verify the historical pre-registration files against the byte digests taken from that commit. Both versions use the same results schema. The results file's `preregSha256` identifies the freeze used by the runner.

[`prereg.json`](prereg.json) pre-registers track T's **registration property**, the acceptance bar of capability-spec-2 §2 T. It is a property bar, so there is no agent arm, no model and no step budget (`stepBudget` and `modelId` are `null`, and the file says why).

| Field | Where |
|---|---|
| Bar, as written | `preregistration.bar.text`: the registration items 1 to 5 of spec-2 §2 T, verbatim, with their SHA-256 |
| Corpus | `byo-v1` in [`benchmark/plugins/byo-v1/`](../../../../benchmark/plugins/byo-v1/README.md): 11 planted bad plugins and the correct example (csv-ledger), with the manifest SHA-256 |
| Mutation table (bar item 5) | `src/plugins/byo-v1/mutation-table.ts` (16 mutants over the six guards item 5 names) and its proof `scripts/byo-v1-mutation-proof.ts`, each with its SHA-256 |
| Analysis | `scripts/t-v2-analysis.ts` and its modules, including the shared capability-analysis guard (`src/capability/analysis-guard.ts`), each with its SHA-256 |
| Conformance runner (#1044) | `scripts/t-v2-conformance.ts` and its modules (the runner, its frozen cases, the independent check, the probe plugin, the mutation proof), each with its SHA-256 |
| Seeds | none: registration has no randomness (fixed host corruption offsets, corpus order) |
| Lead rulings | `leadRulings` (the property-vs-simulated ruling of 2026-11-29) and `leadRulingPending` |
| Pre-registration hash | `preregSha256`: the SHA-256 of the canonical JSON (sorted keys, no whitespace) of `preregistration` |

## Commands

```sh
npx tsx scripts/t-v2-freeze.ts --check            # prereg.json matches the tree
npx tsx scripts/byo-v1-freeze.ts --check          # the corpus manifest matches the tree
npx tsx scripts/byo-v1-mutation-proof.ts          # bar item 5: every mutant killed by its named test
npx tsx scripts/t-v2-conformance.ts --out <t-v2-results.json>    # one full pass, items 1 to 5
npx tsx scripts/t-v2-conformance.ts --check <t-v2-results.json>  # a fresh pass reproduces the file?
npx tsx scripts/t-v2-analysis.ts --results <t-v2-results.json>
```

The conformance runner is the one writer of results files. It registers byo-v1 through the unchanged `registerPlugin` (item 1), runs the correct example end to end on the mock path over the frozen trials (item 2: the analysis grades each captured save again with an independent check that imports nothing from the plugin), edits a registered copy of the example (item 3), runs the sandbox probes through a registered probe plugin against a loopback listener, a file outside the plugin, a repo file and the environment, each with a control that shows it can bite (item 4), and runs the mutation proof (item 5). Every row is a step it executed, stamped `provenance: "scripted"`, `simulated: false`. A failure of the runner itself is a harness fault that stops the pass and is never an outcome; a refused registration never reads as a pass. The mutation proof counts a kill only when the named test passed on the clean tree and under a null mutant (bytes changed, behaviour unchanged), so a setup refusal or a hash pin is never a kill. The output holds no time, path, port or host name, so a fresh pass reproduces it byte for byte. The runner runs the mutation proof, which edits `src/plugins` in place: run it on a quiet tree.

The analysis exits 0 for "property holds", 1 for "not shown" (the report gives the codes) and 2 when the input is refused. It refuses a pack whose pre-registration hash is not this file's, or whose commit does not hold this file (the shared guard), results from another corpus, and results that claim to be evidence. It recomputes every row against the frozen expectations; a row's own `matches` is never trusted.

While `leadRulingPending` or `pending` lists anything, the analysis never reads "property holds" (`LEAD_RULING_PENDING`). Items 2 to 4 are read from the rows the runner records; a missing, duplicated, unknown or failing row fails its item (`ITEM_2_*`, `ITEM_3_*`, `ITEM_4_*`). Before the CLI reports "property holds", it runs a fresh conformance pass and refuses the file with `RESULTS_NOT_REPRODUCED` unless the bytes are identical: the scripted markers are labels inside the file, so a hand-written file with the same labels can never be cited.

The analysis fails closed on simulation, on its own and whatever the shared guard does with an absent marker. A row (or a mutation result) counts toward any bar item, item 1 included, only when the results file and the row each carry `provenance: "scripted"` and `simulated: false` as own members. Anything else makes it a `SIMULATED_CASE_RESULT` diagnostic: the report lists it with its reason (`SIMULATED`, `SIMULATED_MARKER_MISSING`, `SIMULATED_MARKER_MALFORMED`, `PROVENANCE_MISSING`, `PROVENANCE_NOT_SCRIPTED`, or `FILE_NOT_SCRIPTED` when the file itself is not a scripted run), it adds to no count, and the verdict reads "not shown". A file that is not a scripted run also reads `RESULTS_NOT_SCRIPTED`. There is no switch: the analysis takes no option and reads no environment variable, the command takes only `--results <path>`, and a results file with a member outside its schema is refused.

## Lead ruling (resolved)

**Property bar vs simulated rows.** Track T is measured from scripted runs under spec-2 §1.1. The analysis always excludes simulated rows from the verdict and reports them as `SIMULATED_CASE_RESULT` diagnostics. The pre-registration records the ruling in `leadRulings`, and `test/plugins/t-v1-prereg.test.ts` covers it. The ruling also applies to tracks S (#860) and C (#863). [#861 comment 7255284847](https://github.com/kodingcills/Myco/issues/861#issuecomment-7255284847)

## Lead ruling pending

- Ratification of T's registration bar itself.
- Proposed here: crash-as-catch is planted twice (a crash and a timeout), so the bad-plugin count is 11.

## No results file yet

Results files may be committed after the lead ratifies T's bar and that ruling is recorded in a pre-registration (#876). Once any run data exists, including scratch results, every change requires a new version.

## Not pre-registered here

The reader experiment (`C1+T` vs `C1`) is not pre-registered and is not run. Its tasks are Myco-authored (#701, #671), and its public analog (WindowsAgentArena Notepad) needs the Windows VM.
