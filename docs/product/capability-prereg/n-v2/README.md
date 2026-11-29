# Track N, version 2: the byte-diff fixed-it rule (#829)

**Status: registered, not adopted.** n-v2 is the N version that selects
`fixedItRule: "pre-fix-snapshot-byte-diff"` (#653, #654; wired inert by #808). No lead ruling
adopts it: `N_LEAD_RULINGS` (`src/handoff/bar.ts`) still holds only the 06:21Z ruling "keep #528's
rule now". Until the lead records a ruling with id `fixed-it-rule-byte-diff-adopted`, a run under
the rule is `lead-ruling-pending`, never `shown`. No trial has been run.

| File | What it is |
|---|---|
| `fixed-it-comparison.json` | The pre-registered comparison of the byte-diff rule against #528's rule on the existing track N fixtures, frozen before either rule's result on them was computed |
| `fixed-it-comparison.sha256` | SHA-256 of `fixed-it-comparison.json`'s bytes |

## Why there is no `prereg.json` yet

A track's `prereg.json` pins its task set's manifest SHA-256 and every task's kind (capability
spec §3 item 1). N's task set, `ho-v1`, does not exist yet (#620), so neither `n-v1/prereg.json`
nor `n-v2/prereg.json` can be frozen. Writing one with a made-up manifest would be a fake
registration. When `ho-v1` exists, `n-v2/prereg.json` is written with `version: "n-v2"`,
`fixedItRule: "pre-fix-snapshot-byte-diff"` and `leadRulings` equal to `N_LEAD_RULINGS` at that
time, and it is added to the freeze check (`test/capability/prereg-freeze.test.ts`).

## The comparison

`fixed-it-comparison.json` lists 41 fixtures, one per trial shape in
`test/handoff/fixed-it-byte-diff.test.ts` and the fixed-it shapes in `test/handoff/bar.test.ts`
(at commit `516613f7`), each with its expected outcome under both rules. It also gives the
metric (agreement, 15 of 41 expected, and every disagreement with its reason), an exhaustive
enumeration over a small domain, and the results that block adoption. It was committed on its
own, before the code that computes either rule's result on these fixtures.

It is never edited. A changed comparison is a new file, `fixed-it-comparison-v2.json`.

## Answers to the open questions (#808 round-1 verdict, Non-blocking items 2-4)

The full text is in `fixed-it-comparison.json` under `answers`. In short:

- **Condition 3 counts from the last human change.** The agent must have acted after the last
  `fixed-it` and after the last human change. When a byte change under a later `approve` or
  `reject` is the last human change, the row must carry `agentActionsAfterLastHumanChange > 0`,
  or the trial is `no-agent-action`.
- **Undeclared byte changes under an `approve`** (an autosave, an agent action still landing) are
  human changes (strict choice 2, 07:1xZ), so they count against the agent, never for it. The
  pre-fix capture is taken when the handoff opens, before the operator is notified, without
  waiting for a quiet desktop.
- **Unsaved human work.** The snapshotter reads the saved trial document, the file the grader
  grades. The scripted human saves its fix before it answers `fixed-it`. A passing fix left
  unsaved, then saved by the agent, can still be credited to the agent; #528's rule credits it
  too, so the byte-diff rule is never looser there.
- **Trial key.** `fixSnapshots` also carries the row's `trialKey`, and the row writer refuses a
  broker or snapshotter bound to another trial.

## The strict choices (lead ruling 07:1xZ)

Both stay as ruled, so the rule can only withhold an agent-credited result, never grant one:

1. a `fixed-it` whose post-fix snapshot passes is human-completed, even when the pre-fix bytes
   already passed;
2. a byte change under an `approve` or a `reject` counts as a human change.
