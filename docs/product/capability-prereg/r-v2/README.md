# Track R pre-registration, version r-v2 (DRAFT)

Track R is "Task recording to automation" (`docs/product/task-recording.md`). Its bar is
`docs/product/capability-spec-2.md`, section R. r-v2 replaces r-v1, which the independent
value verdict labels plumbing only, never run live
(`docs/benchmark/fr-v1-value-verdict-2026-11-29.md`, section 7). r-v1's files stay as frozen.

**This folder is a draft.** Nothing here is frozen or hashed, nothing has been run, and no
result is claimed. There is no `prereg.json` and no `prereg.sha256` yet: the draft is
`prereg-draft.json`, so no pack can name it and the repository's pre-registration checks do not
treat it as frozen. It becomes `prereg.json` only at the freeze, after every item under
`freezeBlockers` in `prereg-draft.json` is closed.

| File | What it is |
|---|---|
| `prereg-draft.json` | The draft: the task set and its manifest SHA-256, the strata rule, the demonstration rules, the freeze rules of #869, #870 and #871 with their status, and what blocks the freeze |
| `fr-v2-manifest.json` | Draft task set `fr-v2`, built by `src/recording-eval/fr-v2.ts`: 39 tasks (30 primary, 9 repeat) in two procedure families, and one demonstration per family |

## Task set fr-v2

Two demonstration families, each a routine of several dependent steps that a person repeats:

- **`slip-entry`**: read a staff change slip (a PDF) and enter each of its lines into the staff
  sheet, then save. The values are on the slip, never in the instruction.
- **`rule-update`**: find every record of the staff sheet that matches a condition, set the
  rule's column or columns on each, then save. The rule is in a policy memo (a PDF) or in the
  instruction.

Both stay inside what the compiler and the independent multi-step grader reach today: keyed
cell edits of existing records on a CSV sheet. Appending rows waits for compiler and grader
support.

## Strata (#870)

A compiled workflow has one step per demonstrated cell. Each step writes a fixed column of a
bound record, and the steps of one demonstrated record share its record parameter. The
compiler lets two record parameters name one record, and refuses only two steps on one cell.
Every step must change its cell: a step bound to write a cell's own value back fails the
replay's R5 self-test, because its "edit missing" corruption equals the correct document. The
stratum asks whether **one call** of the family's workflow, under some binding, leaves the
sheet as the task asks (`oneCallBindable` in the builder).

- **Repeat stratum (9 tasks).** One call can produce the task. That covers an equal **edit
  shape** (for each record, the set of columns edited, taken as a multiset over the records),
  and also a task whose cells are the workflow's steps with two demonstrated records merged
  into one (`fr-v2-005`). These tasks are reported apart and are never a bar component. A
  different line order or rule condition alone does not make a task primary, because a keyed
  workflow ignores both.
- **Primary stratum (30 tasks).** No binding of one call produces the task: it has another
  number of edits, a column the workflow never writes, another mix of the workflow's columns,
  or several fields of a record that the workflow writes on separate records only and cannot
  merge. The bar is computed on these tasks only. The r-v2 analysis must pass the ids it counts
  through `assertPrimaryOnly`, which refuses any repeat-stratum id with
  `REPEAT_STRATUM_IN_PRIMARY`.

`test/recording-eval/fr-v2.test.ts` re-derives each stratum. It also checks the strata against
the real compiler, on a simulated demonstration. Each repeat task replays from one call to a
grader pass. An exhaustive search over bindings, done the way the compiler accepts them,
finds no one-call binding for any primary task. Where a primary task has fewer edits than the
workflow has steps, its no-op binding is replayed and refused with `SELFTEST_FAILED`.

## Freeze checklist

| Rule | Source | Status |
|---|---|---|
| Families are routines of several dependent steps | #869 | Met: `slip-entry`, `rule-update`; each demonstration makes 3 edits |
| Test tasks differ from the demonstration in structure | #869 | Met for the 30 primary tasks; the 9 that one call can produce are the repeat stratum |
| At least half the primary tasks need values found in a document | #869 | Met: 23 of 30 |
| No copy of fr-v1's comment slip (a listed seed no task uses) | #869 | Met: every listed seed is used by exactly one task |
| Near-replay tasks are a separate repeat stratum, never counted toward the primary | #870 | Met in the task set and the draft; the analysis call is a freeze blocker |
| Every value fits its column | #871 | Met: real-looking names; other values in the fixture's own ranges |
| The native workbook format, once the recorder and derived family support it | #871 | Pending: both are CSV-only today; checked again at the freeze |
| fr-v2's own independent #671 value verdict, before any demonstration or live run | #869 | Pending |

## Commands (offline, $0)

```sh
npx tsx scripts/fr-v2-manifest.ts --check   # the committed manifest matches the builder
npx tsx scripts/fr-v2-manifest.ts --hash    # the manifest SHA-256 (canonical JSON)
npx tsx scripts/fr-v2-manifest.ts --write   # regenerate; then npx biome format --write the file
```

## Not done here

- **No demonstration.** No demonstration is recorded for fr-v2 before its own independent
  value verdict gives a keep (#869).
- **No live run.** fr-v2 is a Myco-authored set. It gets no live model trial unless it has a
  keep and no public benchmark covers the capability (#675).
- **Not yet in the draft:** the recording-free control arm (#872), the OSWorld survey (#873),
  and the r-v2 analysis module. Each is listed under `freezeBlockers`.
