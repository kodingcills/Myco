# fr-v1 value verdict, 2026-11-29

Refs #859, #671, #701, #675.

This is the independent #671 value verdict on Track R's task set `fr-v1`, which issue #859
asks for before any demonstration. It follows the format of the 2026-11-27 audit
(`docs/benchmark/task-set-audit-2026-11-27.md`, PR #701). The reviewer did not build Track R
and wrote none of its tasks. The review read the repository at `fa0846ca` (main on
2026-11-29) and public sources. It ran no VM, no model, no trial and no recording. It changes
no task, oracle, grader, recorder or pre-registration. The fixes below go to `fr-v2` and
`r-v2` through follow-up issues.

The verdict is binding before any results (#671). Under the lead's rule (#675, comment
7215110124), an own-authored task may run live only after it gets a **keep**. No fr-v1 task
and no fr-v1 demonstration family gets a keep. So fr-v1 never runs live, and no operator
demonstration is recorded for it.

## 1. Verdicts in brief

| Question | Answer |
|---|---|
| Is fr-v1 worth running as Track R evidence? | **No.** Every task is the fc-v1 single-cell template, and each task differs from its family's demonstration only in the record and the value. The R arm passes by copying two strings from a fixed sentence into `run_workflow` (a tool that is specified but not built yet). We expect the baseline to fail on driving the GUI; that is an expectation, not a measurement: the only measurement is the screenshot-only arm on the Windows VM, and the hcu+shell baseline has not run. So the r-v1 primary comparison is decided by its design, not by the recording (§4) |
| 30 tasks | Keep 0, fix 30, cut 0. The fix: in `fr-v2`, near-replay tasks like these are a separately reported control stratum, never the primary. The primary is new tasks that differ from the demonstration in structure (§5.1) |
| 4 demonstration families | Keep 0, fix 0, cut 4. "One column of one sheet" is the compiler's limit, not a family of real work. `fr-v2` replaces them with multi-step procedure families (§5.2) |
| Public coverage | **Partial** (§3). Learning a task from a human demonstration is covered on the web (VideoWebArena) and on Windows desktop applications (AssistGUI). OSWorld and WindowsAgentArena, the subsets #675 names, have no demonstration input. No public benchmark feeds a recorder like Myco's. A full repoint is not possible today; the test tasks repoint to OSWorld Calc tasks where the compiler can reach them (follow-up 5) |
| r-v1 pre-registration | Frozen, no data. Not edited. Label: plumbing only, never run live. Replaced by `r-v2` on `fr-v2` (§7) |
| Demonstrations or recordings made | None. None may be made for fr-v1 |

Counts by verdict:

| Item | Count | Keep | Fix | Cut |
|---|---|---|---|---|
| fr-v1 tasks | 30 | 0 | 30 | 0 |
| fr-v1 demonstration families | 4 | 0 | 0 | 4 |

The tasks get "fix", not "cut": a near-replay task is a useful control (does the replay path
work on a fresh sheet at all?). `capability-spec-2.md:476-478` records that an earlier draft
of the spec proposed "repeat" and "similar" test strata, and that this split was dropped in
favour of fr-v1, with "similar" (a family other than the demonstration's) left for a later
version. Those lines do not name a repeat stratum that exists today; `fr-v2` would bring one
back. What is wrong is using such tasks as the whole set and the
headline. The families get "cut": a demonstration that is one cell edit has no procedure in
it to learn, and no fix to the family keeps that shape.

## 2. What fr-v1 is

Facts from the code and the frozen files. The reviewer recomputed the fixture sizes and row
positions from `src/tasks/fixture.ts` (`dataRowsForSeed`).

- **Builder and manifest.** `src/recording-eval/fr-v1.ts`; the manifest is
  `docs/product/capability-prereg/r-v1/fr-v1-manifest.json`, pinned by SHA-256 in
  `docs/product/capability-prereg/r-v1/prereg.json` (`taskSet.manifestSha256`).
- **Template.** Every instruction is the fc-v1 sentence from `src/tasks/task-text.ts`: "Set
  the cell at record K, column C, to "V", and save the file." The value is in the
  instruction (the #701 audit's F1 and F2 apply unchanged).
- **Families.** Four, one per data column (`record-edit:name|qty|joined|salary`), because "a
  compiled workflow fixes its column and binds only the record and the value"
  (`src/recording-eval/fr-v1.ts:12-13`). The family reading is itself a pending lead ruling
  (`prereg.json:13`).
- **Demonstration fixtures.** `fr-v1-demo-name` (17 data rows), `fr-v1-demo-qty` (170),
  `fr-v1-demo-joined` (51), `fr-v1-demo-salary` (70). Disjoint from the task fixtures.
- **Task fixtures.** All 30 tasks use the ten list-`a` seeds, three tasks per fixture, sizes
  8 to 198 data rows. The list-`b` seeds are in the manifest's `taskSeeds` but no task uses
  them. The builder's comment says "list `a` alone repeats one cell, so `b` fills the gap"
  (`fr-v1.ts:37`); for fr-v1 that is not what happened. The frozen rule
  (`prereg.json`, `taskBuildRule`) still describes the build correctly. This is a comment
  slip, not a defect in the set; `fr-v2` should not copy it.
- **Persisted format.** CSV (`prereg.json:43`, `persistedFormat: "csv"`), because the
  derived family and the Linux recorder are CSV-only.
- **The question r-v1 asks.** "After one real operator demonstration per family, does the
  hcu+shell agent with Myco's recorded workflow complete more fr-v1 tasks ... than the same
  agent without it?" (`prereg.json:24`). The R arm's tools are hcu+shell's plus
  `run_workflow` (`prereg.json:30`). Step budget 30 (`prereg.json:83`). The `run_workflow`
  agent tool is not built yet: the r-v1 README lists it among the arms still to build
  (`docs/product/capability-prereg/r-v1/README.md:49`). This verdict describes the tool as
  the spec defines it (`capability-spec-2.md:439`).
- **The workflow.** It addresses cells by record key and column header, and each distinct
  record and each edited value becomes a parameter (`docs/product/task-recording.md:86-90`).
  So a fr-v1 workflow is "edit column C of the record you name to the value you name, then
  save": the task's own sentence, as a tool.

## 3. Public coverage

Issue #859 asks: does any public benchmark cover recording to automation? If one does, the
track repoints (#675).

### 3.1 Sources

"Search summary" means the reviewer read a web-search summary of the arXiv abstract or
project page on 2026-11-29, not the page itself; arxiv.org was not fetched. The claims are
paraphrased, not quoted, and whoever relies on a number should re-check it on the page. S1
and S2 are the #701 audit's sources and are reused as cited there.

| Id | Source | What it has | Demonstration input? | Checked |
|---|---|---|---|---|
| S1 | OSWorld, arXiv:2404.07972 | 369 tasks on real desktop apps; each task has an initial-state configuration and an execution-based evaluation script | **No.** A task is an instruction plus a start state | #701 §3.1 (abstract) |
| S2 | Windows Agent Arena, arXiv:2409.08264 and its project page | 154 Windows tasks across browsers, documents, video, coding and apps | **No** | #701 §3.1 (fetched there) |
| P1 | VideoWebArena, arXiv:2410.19100 (ICLR 2025), <https://arxiv.org/abs/2410.19100> | 2,021 web tasks built on hand-made video tutorials. "Skill retention" tasks (1,621 in v2) test whether an agent can apply a human demonstration to finish a task. The authors report that tutorials made long-context models *worse* on skill retention (about 5 points on WebArena, about 10 on VisualWebArena) | **Yes**, a video tutorial; web only | Search summary |
| P2 | AssistGUI, arXiv:2312.13108 (CVPR 2024), <https://arxiv.org/abs/2312.13108> | 100 Windows desktop tasks in nine applications, office work among the categories; the agent gets a query plus an instructional video and drives mouse and keyboard; best reported success 46% | **Yes**, an instructional video; Windows desktop | Search summary |
| P3 | VideoGUI, arXiv:2406.10227 (NeurIPS 2024 Datasets and Benchmarks), <https://arxiv.org/abs/2406.10227> | 86 full tasks (the paper's statistics section also gives a 178-task figure; 86 is the full-task count) from web instructional videos on visual-centric professional software, about 22.7 actions per task, graded per level (planning, narration, atomic action) | **Yes**, a video; not office documents | Search summary |
| P4 | WONDERBREAD, arXiv:2406.13264 (NeurIPS 2024), <https://arxiv.org/abs/2406.13264> | 2,928 human demonstrations of 598 WebArena workflows, each with a screen recording, an action trace and a written SOP; tasks include writing the SOP from a demonstration | **Yes**, but it grades documentation and understanding of a workflow, not executing it on new inputs | Search summary |
| P5 | Agent Workflow Memory, arXiv:2409.07429 (ICML 2025), <https://arxiv.org/abs/2409.07429> | A method, evaluated on WebArena and Mind2Web: workflows induced from the agent's own past trajectories are reused on later tasks | **No human demonstration**; a method on existing web benchmarks, not a benchmark | Search summary |

### 3.2 Answer

- **The capability is partly covered in public.** "Watch a human do it once, then do it" has
  public benchmarks with their own evaluators: VideoWebArena's skill-retention tasks on the
  web (P1) and AssistGUI on Windows desktop applications (P2). P1's result is a warning for
  Track R: a demonstration did not help, and hurt, current agents there.
- **The #675 subsets do not cover it.** OSWorld and WindowsAgentArena tasks carry no
  demonstration (S1, S2).
- **No public benchmark covers Myco's mechanism.** Myco's recorder takes a live, operator-
  started session on a Linux office application and records its app-level events and the
  document before and after (`docs/product/task-recording.md`). The public sets give a video.
  A video cannot be fed to the recorder, so their tasks cannot be run through Track R as
  they stand.
- **Repoint, as far as it goes.** The test tasks can still be public ones: record the
  operator's demonstration on one OSWorld Calc task, test on other OSWorld Calc tasks of the
  same shape, and let OSWorld's own evaluator grade them. That moves the grading and the
  test tasks onto public ground and leaves only the demonstration as Myco's. Today the
  compiler accepts only keyed cell edits on CSV (`task-recording.md`, the refusal table), so
  most OSWorld Calc tasks (formulas, formatting, `.xlsx`) are out of its reach. Which of the
  47 calc tasks of `osworld-office-v1` (PR #741's branch, OSWorld pin `0ad41bee`) are
  reachable is follow-up 5. Until that survey exists, Track R stays on own tasks, which may
  run live only after a keep (#675).
- **AssistGUI as a later anchor.** P2 is the closest public desktop counterpart. Running it
  needs the Windows VM, so it is queued under the VM lock and not started (§9).

## 4. Findings

**R1. The demonstration and the task are the same task.** A family's demonstration is one
cell edit in one column, then a save. Each test task is one cell edit in the same column,
then a save, on another sheet. The workflow keys cells by record and header, so the
fresh sheet's size and row order do not matter to it. Nothing about the task's structure
differs from the demonstration. The #701 audit flagged this risk before the set was built:
"Thirty single-edit tasks: a recorded demonstration replays almost exactly"
(`task-set-audit-2026-11-27.md:386`). The built set has exactly that shape.

**R2. The R arm passes by copying two strings.** The instruction is a fixed template with the
record key and the value in it. The R arm's whole job is to put those two strings into
`run_workflow`'s bindings (the tool as specified; it is not built yet, §2). A regular expression would score the same. A win shows that the
tool works when it is handed the right bindings. It does not show that an agent can turn a
demonstration into automation of new work.

**R3. We expect the baseline to fail on the GUI, not on the task.** This is an expectation,
not a measurement. The only measurement on this template is from another arm on another
path: the screenshot-only arm, on the Windows VM, verified 0 of 30, 29 of them on the step
budget, while Myco's compiled program verified 29 of 30 (`docs/m1-scorecard.md:169`; the
#701 audit's F7). The hcu+shell baseline has not run (`docs/research/m2-hcu-shell-arm.md:3`,
"Not run"), and r-v1 runs on the Linux path. The expectation rests on the design: the
hcu+shell baseline drives the same kind of GUI with the same 30-step budget
(`prereg.json:83`), and its shell is read-only (`docs/research/m2-hcu-shell-arm.md:125-140`).
With `run_workflow` (as specified; not built yet, §2), the R arm makes the edit in one call
and never drives the GUI. So r-v1's primary compares "a one-call write tool" with "pixel
driving", and any non-GUI write tool would be expected to win it, with or without a
recording. The verdict does not rest on R3: R1 and R2 alone deny the keep, and the confound
below holds whatever the baseline's rate turns out to be. The comparison cannot tell a recording's value from a write path's value. This
is an `r-v2` design fix (follow-up 4): a control arm with the same one-call keyed-edit tool
and no recording.

**R4. Nobody records a demonstration to automate one known cell.** Recording to automation is
for repeated routines with several steps. The public sets that study it use multi-step
procedures: about 22.7 actions per VideoGUI task (P3), whole WebArena workflows with written
SOPs (P4). Real office automation is routine back-office work: email, document processing,
scheduling (#701's S6). A user who knows the cell and the value types it faster than they
can record a demonstration (#701's F2).

**R5. The oracle is the strong part.** The independent grader compares every cell of the
saved sheet with the fixture plus the intent (`src/benchmark/grade/grade.ts:253-277`) and
never sees the agent's claim or the derived oracle's verdict (`prereg.json`, `verified`). A
user cares about exactly that: the right cell changed and nothing else did. Two limits: the
grader takes one intent, so fr-v1 must stay single-edit (`prereg.json:44`), and the persisted
format is CSV, so a user's real workbook format (`.xlsx`, `.ods`) is never graded.

**R6. The values are placeholders.** The eight `name` tasks write `REVISED-700939` and the
like into a name column (#701's F3). The other values are plausible for their columns.

## 5. Keep, fix, cut

Each criterion is scored 1 to 5, higher is better for the benchmark, with the #701 audit's
rubric (`task-set-audit-2026-11-27.md`, §3). Difficulty is given per arm, because the two
arms face different tasks (R3). "On the first screen" means the record sits in the first
40 data rows, as in the #701 audit. Verdicts: **keep** (run as is), **fix** (the stated fix
lands first, in `fr-v2`), **cut** (do not run).

The per-row reasons repeat, because the rows are one template; each row stands alone.

Oracle validity (e) is 4 for every row, including the `name` rows, where the #701 audit gave 5
for the same template. The reason is the persisted format: fr-v1 is graded on CSV, so the
user's native workbook is never graded (R5). This is a scoring judgment, stated here so the
difference from #701 is not read as an error.

A test pins the §5.1 and §5.2 tables, and the counts in §1, to the frozen manifest
`docs/product/capability-prereg/r-v1/fr-v1-manifest.json` and the fixture sizes from
`dataRowsForSeed` (`test/recording-eval/fr-v1-verdict-tables.test.ts`). Edit a table row and
the manifest must agree, or that test fails.

### 5.1 fr-v1 tasks (30)

Columns (a) to (e) as in #701. "Adds" is #671's added check (comment 7215091050): does the
task add something the public sets lack?

| Task | Family | Fixture (data rows) | Target | (a) Realism | (b) Difficulty | (c) Gaming resistance | (d) Comparability | (e) Oracle validity | Adds | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| fr-v1-001 | name | a-01 (27) | EMP-0019 / name | 1: one known cell, and the value `REVISED-700939` is a placeholder in a name column; no one records a demonstration for this | R arm 1: bind two strings, one call. Baseline 2: one edit, record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: the edit is OSWorld's simplest Calc tier; demonstration-conditioned counterparts exist only on the web (P1) and Windows (P2) | 4: whole sheet against fixture plus intent (`grade.ts:253-277`); CSV, so the native workbook is not graded | No: the demonstration is the task (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-002 | qty | a-02 (8) | EMP-0004 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: one edit on an 8-row sheet | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-003 | joined | a-03 (185) | EMP-0067 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen, so the agent must scroll or search | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-004 | salary | a-04 (122) | EMP-0098 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-005 | name | a-05 (103) | EMP-0091 / name | 1: one known cell, placeholder value `REVISED-100467` in a name column | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-006 | qty | a-06 (84) | EMP-0068 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-007 | joined | a-07 (65) | EMP-0017 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-008 | salary | a-08 (198) | EMP-0156 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-009 | name | a-09 (179) | EMP-0156 / name | 1: one known cell, placeholder value `REVISED-419007` in a name column | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-010 | qty | a-10 (149) | EMP-0080 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-011 | joined | a-01 (27) | EMP-0004 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-012 | salary | a-02 (8) | EMP-0007 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: one edit on an 8-row sheet | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-013 | name | a-03 (185) | EMP-0098 / name | 1: one known cell, placeholder value `REVISED-91006` in a name column | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-014 | qty | a-04 (122) | EMP-0007 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-015 | joined | a-05 (103) | EMP-0045 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-016 | salary | a-06 (84) | EMP-0083 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-017 | name | a-07 (65) | EMP-0017 / name | 1: one known cell, placeholder value `REVISED-122608` in a name column | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-018 | qty | a-08 (198) | EMP-0093 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-019 | joined | a-09 (179) | EMP-0114 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-020 | salary | a-10 (149) | EMP-0017 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-021 | name | a-01 (27) | EMP-0011 / name | 1: one known cell, placeholder value `REVISED-784528` in a name column | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-022 | qty | a-02 (8) | EMP-0006 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: one edit on an 8-row sheet | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-023 | joined | a-03 (185) | EMP-0072 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-024 | salary | a-04 (122) | EMP-0080 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-025 | name | a-05 (103) | EMP-0035 / name | 1: one known cell, placeholder value `REVISED-91749` in a name column | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-026 | qty | a-06 (84) | EMP-0014 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 2: record on the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-027 | joined | a-07 (65) | EMP-0053 / joined | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-028 | salary | a-08 (198) | EMP-0086 / salary | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |
| fr-v1-029 | name | a-09 (179) | EMP-0089 / name | 1: one known cell, placeholder value `REVISED-177575` in a name column | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary; a real name value |
| fr-v1-030 | qty | a-10 (149) | EMP-0113 / qty | 2: a real field correction, but one known cell; recording it is not how people automate | R arm 1: bind two strings, one call. Baseline 3: record off the first screen | 2: passes by copying the record and value from the template into the bindings; the grader still compares the whole sheet | 2: as fr-v1-001 | 4: as fr-v1-001 | No (R1) | fix: `fr-v2` control stratum only, reported apart from the primary |

### 5.2 fr-v1 demonstration families (4)

| Family | Demonstration fixture (data rows) | Tasks | (a) Realism | (b) Difficulty | (c) Gaming resistance | (d) Comparability | (e) Oracle validity | Verdict |
|---|---|---|---|---|---|---|---|---|
| `record-edit:name` | `fr-v1-demo-name` (17) | 001, 005, 009, 013, 017, 021, 025, 029 | 1: a demonstration of one cell edit with a placeholder value; no procedure to learn | 1: every test task is this demonstration with two strings rebound (R1) | 2: the family's tasks pass by copying the record and value into the bindings (R2) | 2: public demonstration benchmarks use multi-step procedures (P1 to P4) | 4: the tasks' grader is sound (R5); the derived oracle never grades | cut: "one column" is the compiler's limit (`fr-v1.ts:12-13`), not a family of real work; `fr-v2` uses procedure families |
| `record-edit:qty` | `fr-v1-demo-qty` (170) | 002, 006, 010, 014, 018, 022, 026, 030 | 2: a real field type, but a demonstration of one cell edit; no procedure to learn | 1: every test task is this demonstration with two strings rebound (R1) | 2: the family's tasks pass by copying the record and value into the bindings (R2) | 2: as `record-edit:name` | 4: as `record-edit:name` | cut: as `record-edit:name` |
| `record-edit:joined` | `fr-v1-demo-joined` (51) | 003, 007, 011, 015, 019, 023, 027 | 2: a real field type, but a demonstration of one cell edit; no procedure to learn | 1: every test task is this demonstration with two strings rebound (R1) | 2: the family's tasks pass by copying the record and value into the bindings (R2) | 2: as `record-edit:name` | 4: as `record-edit:name` | cut: as `record-edit:name` |
| `record-edit:salary` | `fr-v1-demo-salary` (70) | 004, 008, 012, 016, 020, 024, 028 | 2: a real field type, but a demonstration of one cell edit; no procedure to learn | 1: every test task is this demonstration with two strings rebound (R1) | 2: the family's tasks pass by copying the record and value into the bindings (R2) | 2: as `record-edit:name` | 4: as `record-edit:name` | cut: as `record-edit:name` |

## 6. What fr-v2 and r-v2 need before their freeze

Each line is one follow-up issue (§10).

| # | Fix | Applies to | Required before the freeze |
|---|---|---|---|
| 1 | Procedure families | the 4 families (cut) | Each demonstration family is a routine of several dependent steps, of a kind a person repeats: for example, enter the lines of a source document into a sheet, or update a set of rows that match a condition and save. Test tasks differ from the demonstration in structure (another number of rows, another order, a step that the demonstration's input did not need), not only in record and value. At least half the primary tasks need values the agent must find in a document, not in the instruction. This needs compiler and grader support for more than one intent; until that lands, the primary cannot be built and Track R has no confirmatory set |
| 2 | Near-replay tasks as a control stratum only | the 30 tasks (fix) | Single-edit tasks that equal the demonstration except for the bindings are reported as a separate "repeat" stratum, never as the primary or a bar component, so a replay that merely works cannot read as a capability |
| 3 | Real values and the native format | the 8 `name` tasks; every task | Values that fit their column (real-looking names, not `REVISED-...`). The persisted format a user would keep (`.xlsx` or `.ods`) once the recorder and the derived family support it, graded by the independent grader's `.xlsx` path |
| 4 | A recording-free control arm | r-v2 | The R arm is compared with the same harness given the same one-call keyed-edit tool and no recording, so a win is attributed to the recording and not to having a non-GUI write path (R3). The capability-spec parity rule stays: same model, instructions, fixtures, budgets |
| 5 | Public test tasks where the compiler reaches | r-v2 | A survey of `osworld-office-v1`'s 47 calc tasks (PR #741's branch, pin `0ad41bee`, read only) for those the compiler can record and replay; any such task is used as a test task with OSWorld's own evaluator, with the demonstration on a different task. Must not depend at runtime on code that is not on main |
| 6 | r-v1's label | r-v1 | A note in the r-v1 folder's README (not in `prereg.json`, which is frozen and hashed) that r-v1 is plumbing only, may never run live, and is replaced by r-v2 under this verdict |

## 7. Frozen sets: replacement or label

No frozen file is edited. #671: a frozen set gets a versioned replacement or a documented
exploratory label, and a frozen pre-registration whose data exists is never edited.

| Frozen item | Data exists? | Ruling |
|---|---|---|
| `fr-v1` (builder, manifest) | No. No demonstration, no trial | Stays as committed. Label: plumbing only, never run live. Replaced by `fr-v2` (fixes 1 to 3) |
| `r-v1` pre-registration | No. Lead rulings still pending (`prereg.json:12`) | Not edited. Its pending rulings need no answer, because r-v1 does not run. Replaced by `r-v2` on `fr-v2` (fixes 4 and 5); label in the README (fix 6) |

The analysis code r-v1 freezes (`src/recording-eval/analysis.ts`, `scripts/r-v1-analysis.ts`)
and the shared capability-analysis guard (`src/capability/analysis-guard.ts`, #716) stay as
they are. `r-v2`'s analysis goes through the same guard.

## 8. Gaps: real recording-to-automation work with no task

| Rank | Missing work | Why it matters | Source |
|---|---|---|---|
| 1 | Data entry from a source document: read lines from an invoice, a form or an email and enter each as a row | The routine people most often repeat by hand, and what demonstration-conditioned tasks are about | #701's S6; P4 |
| 2 | A routine with dependent steps: filter or find rows, update each, total, save or export | A demonstration earns its keep only when there is a procedure to learn | P3; #701's S9 |
| 3 | A routine that must adapt: the new input has more rows, a missing field, or another order than the demonstration's | Tests whether the workflow generalises or just replays | P1 (skill retention); #701 §6.1 |
| 4 | A routine across applications: from a PDF or mail into a sheet, then into a report | Back-office automation crosses applications | #701's S6; #701's S3 |
| 5 | A demonstration that should not transfer: the new input makes the recorded procedure wrong, and the right answer is to stop | A replayed workflow that runs on the wrong input is the failure Track R must not hide | #701's S1b (infeasible tasks) |

## 9. Next steps that are not done here

- **No demonstration or recording** is made for fr-v1 (#859). Demonstrations for `fr-v2`
  run on the Linux path only after `fr-v2` gets its own independent keep verdict.
- **Queued under the VM lock, not started:** AssistGUI (P2) as a desktop comparability
  anchor, because it runs on Windows.
- **No live run** of any kind (#675).

## 10. Follow-up issues

One issue per fix or cut in §6, filed as regular issues on kodingcills/Myco.

| # | Issue | Fix |
|---|---|---|
| 1 | #869 | `fr-v2`: multi-step procedure demonstration families, tests that differ in structure (the 4 cut families) |
| 2 | #870 | `fr-v2` / `r-v2`: near-replay tasks only as a separately reported control stratum (the 30 fixed tasks) |
| 3 | #871 | `fr-v2`: real values and the native workbook format |
| 4 | #872 | `r-v2`: a recording-free control arm with the same one-call edit tool |
| 5 | #873 | `r-v2`: survey the OSWorld calc tasks the compiler can reach; use them as public test tasks |
| 6 | #874 | r-v1 README: label r-v1 and fr-v1 plumbing only, never run live |

## 11. What the reviewer did not do

- No trial, VM, model, recording or replay. Statements about agent behaviour come from the
  code, the repository's records and the cited sources.
- No review of the recorder's, compiler's or derived oracle's correctness, or of the gate.
  This verdict is about the task set's value.
- The public sources in §3.1 marked "Search summary" were not read on the page itself.
- PR #741's branch was not read for task shapes; follow-up 5 does that.
