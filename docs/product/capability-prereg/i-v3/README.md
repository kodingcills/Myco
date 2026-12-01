# Track I, pre-registration i-v3 (draft)

**Status: draft.** No trial has run under this file. No live run is authorised by it: live
trials need the lead's GO, the PENDING pins filled, and the rules in CLAUDE.md section 7.

Issue: #942. It comes from the lead's #875 B1 ruling
([#875 comment 7259678317](https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317)):
i-v2 stays Calc-only because the `myco-state` backend could not act on Writer, and "a Writer
UNO backend plus `state_text` as a fifth tool" lands as its own pre-registration, i-v3, in
phase 2 alongside WAA.

The machine-checked file is `prereg.json`. Its canonical-JSON SHA-256 is in `prereg.sha256`.
The checker is `src/state/i-v3-prereg.ts` (`loadIV3Prereg`), and its tests are
`test/state/i-v3-prereg.test.ts`.

## Why i-v3

i-v2 (Calc only, n 46) has power 0.56 for a 15-point net gain and 0.31 for a 10-point gain.
Lead ruling 3 of #856 called power near 0.5 too weak and asked for Writer through
`state_text`. i-v3 adds the 23 OSWorld Writer tasks with a tool that can act on them.

## What changes against i-v2

| | i-v2 | i-v3 |
|---|---|---|
| Tasks | 47 Calc (46 feasible) | 47 Calc + 23 Writer (68 feasible) |
| C1+I adds | 4 `myco-state` tools | 5: the four plus `state_text` |
| `myco-state` toolset | `sheets` (default) | `sheets+text` |
| Readers on the pipe | `calc_state.py` | `calc_state.py`, `writer_state.py` |
| Power, 15-point gain | 0.56 | 0.77 |
| Power, 10-point gain | 0.31 | 0.49 |

i-v2 is not changed. A `myco-state` server without `MYCO_STATE_TOOLSET` serves the four
tools exactly as before, with the same tool list and instructions.

## The arms

Both arms run in one harness: headless Claude Code on the Ultra subscription, $0 API (lead
ruling 1 of #856). The launches are built and audited by `src/state/i-v3-shim.ts`.

- **C1:** exactly `mcp__myco-osworld__screenshot` and `mcp__myco-osworld__computer`.
- **C1+I:** C1 plus exactly `state_list_sheets`, `state_read_range`, `state_document_status`,
  `state_ui_tree` and `state_text`, all served by `myco-state` on the `sheets+text` toolset.

The parity test (`iV3ShimParityProblems`) proves the five tools are the only difference.
Both arms carry `--setting-sources ""` exactly once, so no Claude Code settings file can
add tools, hooks or servers (the gap #941 names for the shared audit).

The tools that act on each domain:

- **Calc:** the four sheet reads. `state_text` refuses (`DOCUMENT_UNAVAILABLE`).
- **Writer:** `state_text`. The four sheet reads refuse (`DOCUMENT_UNAVAILABLE`).

## `state_text`

`state_text` is a read-only read of the open Writer document's body. It returns paragraphs
(style, heading level, alignment, text) and tables (cell text), at most 60 blocks per call.
The reference is `docs/state/tools.md`.

It reads through the same read-only UNO accept pipe the host harness opens for Calc (lead
ruling 4 of #856), and only the one document whose RuntimeUID the harness bound.

## Verdict integrity: the agent cannot reach the grader's inputs

The row is `uno-pipe-grader-isolation`. A launch that fails any part is refused before the
trial starts.

- The pipe name reaches only the `myco-state` server, never the agent's argv or the shim.
- The withheld list covers the trial's dir and every dir the OSWorld grader reads.
- A gold file opened beside the trial's document, or in its place, is refused.
- `state_text` is withheld while the document links another file in (a linked or DDE
  section, a DDE or database field).
- `state_text` is withheld while a field shows the document's own location or runs code (a
  file-name, template-name, macro or script field).

Tests: `test/state/i-v3-shim.test.ts` (hermetic) and `test/linux/writer-state-e2e.test.ts`
(a real headless Writer with a planted gold file; it runs in the `linux path` CI job).

## Power

Recomputed by `mcnemarExactPower` in `src/state/i-v3-prereg.ts`. The same method
reproduces every row of the spec's power table and i-v2's figures.

| Scenario | Power |
|---|---|
| n 68, p10 0.20 / p01 0.05 (15-point gain everywhere) | 0.77 |
| n 68, p10 0.15 / p01 0.05 (10-point gain everywhere) | 0.49 |
| Calc gains 15 points, Writer null (p10 = p01 = 0.05) | 0.50 |

The gain is not assumed to be uniform. If `state_text` adds nothing on Writer, power is
0.50, which is below Calc alone. A "not shown" is not evidence of no effect.

## Open for the lead before freezing: the overlap with i-v2

The 47 Calc tasks are in both i-v2 and i-v3. If both are run, the Calc effect gets two
chances at a bar. This draft does not decide how the two results relate (for example: only
one of them is run, one is primary and the other confirmatory, or the alpha is split). That
needs a lead ruling, and the ruling goes into `prereg.json` before it is frozen
(PR #994 round-1 verifier, N1).

## Simulated rows never count

This follows the S/T/C ruling and #936. A row counts only with provenance `live-trial` and
`simulated` exactly `false`, in a pack declared `simulated: false`. Anything else is a
labelled diagnostic. It is never counted, and the bar is not shown. No option changes this.

## Pins and phase 2

- **Ground truth:** upstream `DesktopEnv.evaluate()` at OSWorld `0ad41bee`. A pass is
  exactly 1.0.
- **Step cap and timeout:** 30 steps and 1800 s, the fc-v1 R1 pilot values in
  `benchmark/pilot/r1/config.json` at main `0b9ebd0f` (ruling B2). They are not #741's R1
  budget, which stays PENDING.
- **PENDING pins:** the shim bridge's digest and the fleet image digest. A PENDING pin
  refuses every pack.
- **WAA:** phase 2. It is listed, not pinned, and not part of the bar until #682 imports the
  WAA subset with its own evaluator.
- **Assets:** tasks are referenced by pin. Nothing is vendored (#682).
