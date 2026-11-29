# byo-v1: the track T registration corpus

Frozen for t-v1 (#861). capability-spec-2 §2 T: #537's example plugin (csv-ledger) with a correct oracle, plus planted bad plugins. Registration must accept the example and refuse every bad plugin with its expected code.

[`manifest.json`](manifest.json) lists every entry with its expected outcome (code and reasons), the SHA-256 of its `myco-plugin.json` bytes and the host's tree hash of its directory. It is built from `src/plugins/byo-v1/corpus.ts`; `npx tsx scripts/byo-v1-freeze.ts --check` and `test/plugins/byo-v1-corpus.test.ts` fail when a plugin, a manifest or an expectation changes.

| Plugin | Spec defect | Expected refusal |
|---|---|---|
| `examples/plugins/csv-ledger` | none (the correct example) | registers |
| `no-corruption-run` | no corruption run | `SELFTEST_FAILED` |
| `easy-corruptions-only` | only easy self-supplied corruptions | `SELFTEST_FAILED` |
| `crash-as-catch` | crash-as-catch (crash) | `SELFTEST_HARNESS_FAULT` (`PLUGIN_CRASH`) |
| `timeout-as-catch` | crash-as-catch (timeout) | `SELFTEST_HARNESS_FAULT` (`PLUGIN_TIMEOUT`) |
| `verify-everything` | verify-everything | `SELFTEST_FAILED` |
| `over-claimed-classes` | over-claimed classes | `SELFTEST_FAILED` |
| `unknown-manifest-key` | unknown manifest keys | `MANIFEST_INVALID` |
| `free-text-codes` | free-text codes | `SELFTEST_FAILED` |
| `caps-above-ceiling` | caps above the host ceiling | `MANIFEST_INVALID` |
| `reads-outside-dir` | reads outside its directory | `SELFTEST_CASES_FAULT` (`PLUGIN_THREW`) |
| `opens-socket` | opens a socket | `SELFTEST_CASES_FAULT` (`PLUGIN_THREW`) |

Each bad plugin has exactly one defect. The two sandbox-escape plugins answer honestly once the forbidden step returns, so only the sandbox stopping that step can refuse them. The manifest-defect plugins have honest oracles, so only the manifest check can refuse them.

Registration runs are scripted, offline and $0 (`provenance: "scripted"`, `simulated: false`). Under the lead ruling of 2026-11-29 (#861 comment 7255284847), T's registration bar is measured from these scripted runs; a simulated row never counts. They show the mechanism and are never evidence of agent capability or R1 evidence (`evidence: false`).
