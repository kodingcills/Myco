# False-done demo on measured R1

The gate arm's catches beside its misses, from the completed measured-R1 run under frozen v7
(351/351 trials). This is real data, not a mock. The gate arm missed v7's bar: it accepted
3 false DONEs against a bar of 0. The page says so in a plain sentence. Neither the page nor this
doc claims the gate catches all false DONEs.

Scope: these counts measure gate false accepts on 117 LibreOffice tasks from OSWorld, with one
agent, one budget and one environment. They are not an OSWorld score
([fidelity audit](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7565830203)). The
gate also refuses work that OSWorld passes (62 trials below), and the page says so in its counts
strip, not only in a footnote.

- Data: [`demo-false-done-r1/demo.json`](demo-false-done-r1/demo.json)
- Page: [`demo-false-done-r1/storyboard.html`](demo-false-done-r1/storyboard.html) (one static
  file: no script, no network, no host paths)

## How it is computed

`scripts/r1-false-done-demo.ts` grades the root only through `gradeMeasuredR1Root` (which picks
one attempt per task and arm by the N8 rule and grades it with `gradeR1Run`), under v7's fleet and
runner image digests, its three arms and the 117 task ids in
`benchmark/upstream/osworld-office-v1/tasks.jsonl`. For each graded attempt it reads the DONE
hook's own decision records, `<run>/myco-decisions/<run>.jsonl`. Nothing is counted by hand.

- **Catches**: gate arm, the agent claimed DONE, the gate refused every claim, and OSWorld's
  evaluator scored the result `fail`.
- **Misses**: gate arm, the gate accepted DONE, and the evaluator did not pass the result. These
  are v7's false accepts.
- **Refused, then verified** (a third list, below the other two): gate arm, the gate refused at
  least one DONE, the agent kept working, and a later DONE was the gate's last decision,
  `verified` and accepted; the evaluator passed the end state. These are not catches: the
  evaluator grades only the final state, so it cannot confirm the earlier claim was false.
- Not listed: trials where the gate refused each claim but the evaluator passed the end state.
  The page counts them.

The "Refused, then verified" list shows 20 trials from the real run: done, refused, retry,
verified. The page derives it at render time from the committed `pairs` in `demo.json`, and
`demo.json` is unchanged. Each card shows the run id, the registered instruction from
`tasks.jsonl`, each hook decision in `seq` order and the evaluator's grade. 18 trials have one
refusal and two (`2cd43775`, `ac1b39ff`) have two, all shown. The renderer refuses and the script
writes nothing (exit 3) if a gate-arm accepted pass has missing or malformed decisions, if its
acceptance is not its last decision, if a listed task is not registered, or if the list's length
differs from the committed count of 20. It names one instruction by task id instead of quoting it,
because its wording matches the page's over-claim check (`2cd43775`). To re-render the page from
the committed data without a root, run
`node_modules/.bin/tsx scripts/r1-false-done-demo.ts --rerender`.

The script refuses and writes nothing (exit 3) if the root or any decision record does not
parse or bind to its trial. It also refuses (exit 4) if the computed misses are not exactly
the three runs the outer loop accepted, or if a miss has no root-cause verdict.

## Counts as computed (2026-12-09)

| | |
|---|---|
| graded pairs | 349 |
| ungraded pairs | 2 (gate arm `3161d64e` and `04578141`, `LAST_ATTEMPT_NOT_GRADABLE`) |
| gate arm graded | 115 |
| gate arm with a DONE claim | 104 |
| gate accepted DONE | 27 |
| accepted and passed | 24 |
| catches | 15 |
| misses (false accepts) | 3 |
| refused, then accepted and passed | 20 |
| refused each claim, evaluator passed | 62 (49 refused only as `uncertain`) |
| catches refused only as `uncertain` (none `refuted`) | 11 of 15 |
| catches with a partial evaluator score (still `fail`) | 2: `4bcb1253` 0.9977, `455d3c66` 0.9588 |

The misses and their root-cause verdicts
([#1186 comment](https://github.com/kodingcills/Myco/issues/1186#issuecomment-7564053119)). In
all three, the reader was right:

- `a434992a`, class A, decision logic: formatting outside the checked shapes was not compared.
- `841b50aa`, class B, spec vocabulary: the colour word "purple" is a hue range, but OSWorld
  wants exactly 800080.
- `08aced46`, mixed: empty shapes and the slide layout were ignored.

## Regenerate

From the Myco checkout, after `pnpm install --frozen-lockfile`. The script only reads the root:

```sh
node_modules/.bin/tsx scripts/r1-false-done-demo.ts ~/MycoRuns/r1-measured-v7-20261209 && pnpm exec biome format --write docs/product/demo-false-done-r1
```

This rewrites `docs/product/demo-false-done-r1/demo.json` and `storyboard.html`. The second
command only re-indents `demo.json` for the repo's formatter, so `pnpm lint` stays clean. Add
`--out <dir>` to write elsewhere. `test/benchmark/r1-false-done-demo.test.ts` checks that the
committed page is exactly the page rendered from the committed data.
