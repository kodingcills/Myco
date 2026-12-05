# Pre-registration draft: does an agent's result hold across screens? (#903)

**Status: DRAFT. Not frozen, not hashed, no data.** Nothing here may run until every gate in
"Before any run" holds. The live-run rule applies: live trials go only to the public OSWorld /
WindowsAgentArena subsets (#675), never to Myco-authored task sets.

Spec: `docs/product/screen-variation.md`. Arithmetic: `src/desktops/screen-power.ts`, whose
numbers below are pinned by `test/desktops/screen-power.test.ts`.

## Question

On the same public tasks, does an agent's success rate under a non-default screen variant
differ from its success rate under the default screen?

## Tasks

- The tasks of the imported public subset (#675) that run on the Linux fleet: the OSWorld
  LibreOffice subset, with OSWorld's own task definitions and evaluator scripts, unchanged.
- Selection rule: every task of that subset the import marks Linux-runnable, by task id. No
  task is dropped after any variant has run.
- N is fixed by the import, before any data. It is not known today. The power table below
  shows what each N buys.

## Arms

- The 16 variants of the covering design `pairwise-oa16-gf4`: the default (row 0) and 15
  non-default variants (rows 1 to 15).
- Every task runs once under every variant: 16N trials. The default also runs a second time
  (a replicate) to measure run-to-run disagreement with nothing varied: 17N trials in all.
- The variation plan (`screenVariationPlan`) binds the tasks, the design and the parameters;
  its `screenPlanSha256` goes into the frozen pre-registration and every run header.
- Model, agent harness and step budget: the public-subset R1 configuration, identical in every
  arm; only the screen differs.

## Metric

- Outcome per trial: success as OSWorld's own evaluator scores the saved document. Myco's
  grader reads the document, never the screen.
- Harness faults are not outcomes. A trial that ends in a harness fault is re-run within the
  attempt budget; a cell that exhausts it is reported as missing, per arm, and never counted
  as a failure.
- A row with `screenApplied: false` is not data for this experiment.

## Primary analysis

For each of the 15 non-default variants: McNemar's test on the paired outcomes (same task,
default vs variant), two-sided, Bonferroni-corrected over the 15 comparisons (family-wise
alpha 0.05, so 0.05 / 15 per comparison, critical z 2.935). The estimate is the difference in
success rate, default minus variant, with its paired confidence interval.

## Power

Connor's normal approximation for McNemar, with an assumed discordant-pair share psi = 0.25
(to be replaced by the default replicate's measured discordance plus the expected effect,
before freezing), power 0.80:

| difference in success rate (delta) | paired tasks needed per comparison |
|---|---|
| 0.10 | 354 |
| 0.15 | 156 |
| 0.20 | 86 |

Power per comparison by N (rows) and delta (columns):

| N | delta 0.10 | delta 0.15 | delta 0.20 |
|---|---|---|---|
| 50 | 0.060 | 0.197 | 0.454 |
| 100 | 0.170 | 0.527 | 0.877 |
| 117 | 0.215 | 0.627 | 0.936 |
| 150 | 0.310 | 0.781 | 0.984 |
| 200 | 0.457 | 0.915 | 0.999 |

Reading: a subset of about 100 to 150 Linux-runnable tasks detects a 20-point drop per variant
with good power, a 15-point drop only near N = 156, and a 10-point drop not at all. The frozen
version states N and the smallest delta it is powered for, and claims nothing below it.

## Secondary analyses (exploratory, labelled so)

- Main effects per axis level: a logistic model of success on the four axes, task as a random
  effect, over all 16N trials. Each non-default level appears in 4 variants (theme `light` in
  8), so these effects use more data than any one variant.
- The default replicate: the discordance between the default's two runs is the noise floor.
  A variant whose discordance with the default is not above it is reported as "no detectable
  effect", not as "robust".
- Language and formatting are varied together (`de-DE` uses a comma decimal separator). A
  task whose evaluator checks a number the agent typed may fail under `de-DE` for that reason;
  such failures are reported separately, not hidden.

## Before any run (all must hold)

1. The public subset import (#675) has landed and fixed N.
2. A fleet backend applies all four axes (`appliesScreen: true`) and its rows say so.
3. This draft is frozen as a pre-registration with its hash, under the capability
   pre-registration rules (a change after any data is a new `-v2` file).
4. The lead approves the live run under the live-run rule.

## Windows

Windows variants are queued VM jobs (`docs/product/screen-variation.md`, "Queued VM jobs").
They are not part of this draft's runs.
