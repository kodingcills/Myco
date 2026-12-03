# c-v1: track C pre-registration (agent-written checks), draft

[`prereg.json`](prereg.json) is track C's pre-registration (capability-spec §3), status **draft** (#863). Track C has no section in the capability specs, so its bar is **proposed here**, in the shape of a capability-spec-2 §1.1 property bar: a frozen conformance corpus, 100% of in-scope cases, a mutation table, and out-of-scope cases stated and tested. There is no agent arm, no model and no step budget; `stepBudget` and `modelId` are `null`, and the file says why.

An agent-written check is never the grader, and its signal is never evidence. This bar proves the refusal mechanism of `proposeAgentCheck` (`src/agent-checks/check.ts`), never agent capability. No existing file in `src/agent-checks/` or `src/plugins/` changes: the c-v1 code under `src/agent-checks/c-v1/` is analysis tooling that `check.ts` never imports.

| What | Where |
|---|---|
| Bar, as proposed | `preregistration.bar.text`, with its SHA-256 (items 1 to 4) |
| Frozen corpus | `benchmark/agent-checks/pc-v1/cases.jsonl` (49 cases) and `manifest.json`, both pinned by SHA-256 |
| Corpus builder and freeze test | `test/agent-checks/pc-v1-corpus.ts`, `test/agent-checks/pc-v1-freeze.test.ts` |
| Conformance (the frozen file through `proposeAgentCheck`) | `test/agent-checks/pc-v1-shard-{1,2,3}.test.ts`, via `pc-v1-run.ts` |
| Mutation table and proof | `src/agent-checks/c-v1/mutation-table.ts` (40 mutants, 12 guards), `scripts/c-v1-mutation-proof.ts` |
| Analysis (through the shared guard, #716) | `scripts/c-v1-analysis.ts`, `src/agent-checks/c-v1/analysis.ts` |
| Hashes | `npx tsx scripts/c-v1-freeze.ts --check` (or `--write` while a draft with no run data) |

## The corpus

pc-v1 is the planted bad checks of `test/agent-checks/`, each with the outcome its test expects:

- **In scope (48):** 47 planted bad checks, each refused with its `AGENT_CHECK_*` code (some only after R5 passed, as recorded), and the control (the honest check), accepted only after R5 passed for every claim. A check passes R5 before anything relies on it.
- **Out of scope (1):** the known limit (#610 item 2), `known-limit-three-errors`: a check that lies only on documents unlike anything R5 draws is accepted and tells its recorded lie (`verified`, `LGTM`) on its recorded document. Its signal stays advisory and is refused as evidence. The limit is tested, not hidden.

A changed planted check is a new corpus version (pc-v2), never an edit of pc-v1.

The results pack records `frozenCommit` as the full Git commit ID. The CLI validates the preregistration and verifies the SHA-256 of every pinned file at that commit. It requires the pack's preregistration hash to match and analyses the verified corpus bytes from the commit. A missing or changed pinned blob causes `PREREG_HASH_MISMATCH` (exit 2). Both accepted rows record `documentSha256` over the exact CSV bytes sent to the check and `selftestByClaim` with `runs` and `caught` counts for exactly the claims in the frozen manifest.

## Simulated rows never count (lead ruling 2026-11-29 11:3xZ, resolved)

The ruling in the banner atop #863 is recorded under `leadRulings` as **resolved**: C is measured from scripted conformance runs, simulated results never count, and `SIMULATED_CASE_RESULT` rows are labelled diagnostics excluded from pass/fail.

The c-v1 analysis applies it on its own, independently of the shared guard's default (#936, PR #939):

- a row or mutation result counts only when the results file **and** the row each carry `provenance: "scripted"` and `simulated: false` as own members;
- the file-level marker is read: a file that is not positively scripted makes every row a diagnostic;
- a missing, `true`, malformed, `false`-but-unscripted or disagreeing marker makes the row a diagnostic;
- there is no switch: `analyzeCV1` takes no options and reads no environment, the CLI takes exactly `--results <path>`, a results file with a member outside its schema is refused, and a row with one is never counted.

`test/agent-checks/c-v1-analysis.test.ts` proves each point, and the provenance mutants in the mutation table are each killed by one of those tests.

## Pending

- Ratification of C's proposed bar (no spec section exists for C).
- The conformance runner that writes a c-v1 results file. Until it exists nothing is measured, and while anything is pending the verdict is "not shown" (`LEAD_RULING_PENDING`).

Nothing has been run under c-v1. After the first committed run, any change is c-v2.
