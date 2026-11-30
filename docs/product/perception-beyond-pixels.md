# Perception beyond pixels and accessibility

**Status: design, plus wiring.** Nothing here has run with a model. No measured row exists.
Refs #909. Builds on Track I (#856, i-v2 in PR #875, `capability-spec.md` §I) and on the
arm-parity fix #910.

This is the first PR of #909. It holds:

- this design;
- the three pb-v1 arms in code, with exact tool grants and parity tests
  (`src/state/pb-arms.ts`, `test/state/pb-arms.test.ts`);
- a pb-v1 pre-registration **draft** (`capability-prereg/pb-v1/prereg.draft.json`,
  `src/state/pb-prereg.ts`, `test/state/pb-prereg.test.ts`).

Everything that needs a VM, a new server or a live run is a queued follow-up (end of this
page).

## 1. Why

On main at fa0846ca, no LLM agent in a measured trial gets an accessibility tree or an
app-state API (the audit in #909):

- The R1 agent gets `screenshot`, `click`, `type_text` and `press_key` through `myco-hcu`.
- C1's planner gets the screenshot only.
- Every accessibility and app-state reader serves the harness, the gate, the grader or a
  scripted runner, never the agent. That covers UIA and UNO on Windows, `myco-state` and
  AT-SPI on Linux, and the UNO event listeners.

Track I asks whether app state helps (C1 vs C1+I). #909 asks a wider question: does the
app's own state, its saved file, its processes and windows, and its events, fused with the
screenshot, beat pixels alone and beat an accessibility tree?

## 2. Sources and the fallback chain

A **source** is one way to perceive the agent's own app. The chain ranks sources per app,
best first. Every value in an observation says which source produced it. If a source is
missing or stale, the chain falls back to the next source and records the fallback.

| Rank | Source | What it gives | Why this rank |
|---|---|---|---|
| 1 | `app-api` | The app's own model through its automation API: cell values and formulas, sheets, selection, dialog text, the document's save state | Exact, typed, the app's own truth. No layout guessing |
| 2 | `accessibility` | The accessibility tree: roles, names, states, element boxes | Covers any app and any dialog, but is lossy (names, not values) and bounded |
| 3 | `file` | The saved document, read-only, parsed into the same shapes as `app-api` | Tells what is saved, not what is on screen. Shows unsaved changes when compared with rank 1 |
| 4 | `process-window` | Top-level windows, dialogs, app processes, focus | Finds modal dialogs, crashes and wrong windows that the app API cannot see |
| 5 | `os-events` | A change feed: file writes, window open and close, process start and exit, dialog shown | Tells what changed since the last step, so the agent does not re-read everything |
| 6 | `pixels` | The screenshot | Always there. The last resort and the ground floor of every arm |

The order is `PERCEPTION_SOURCES` in `src/state/pb-arms.ts`. The pre-registration draft
records the same order, and its checker refuses any drift (`PB_DRAFT_SOURCES_DRIFT`).

### Readers per app and platform

| App and platform | `app-api` | `accessibility` | `file` | `process-window`, `os-events` | Exists today |
|---|---|---|---|---|---|
| LibreOffice, Linux (OSWorld fleet) | UNO over a read-only accept pipe opened by the host harness (`myco-state`, #856 ruling 4) | UNO `XAccessible` (`state_ui_tree`). AT-SPI is the documented fallback | Parse the saved `.xlsx`/`.ods`/`.docx` with a parser that shares no code with the gate or grader | `/proc`, X11 or Wayland window list, inotify | `myco-state` readers (never run with a model). The rest is new |
| LibreOffice, Windows (WAA, R1 VM) | UNO over a read-only pipe in the guest. **This is the first new backend** (`src/state/backend.ts` has no Windows backend) | UIA (`myco-agent` has `uia_tree`) | Same parser, guest-side read | Win32 window list, `ReadDirectoryChangesW`, WMI process events | UIA and `uno_eval` readers serve the harness only |
| Browsers | DOM over CDP | The browser's accessibility tree over CDP | Downloads, read-only | Process and window list | None |
| macOS apps (#904) | AppleScript and the app's scripting dictionary | AX | Same parser | `NSWorkspace` notifications, FSEvents | None |

pb-v1 uses only the first row, and only Calc (OSWorld Calc on the Linux fleet; Writer is out
under PR #875 lead ruling B1, because the `myco-state` backend is Calc-only). The other rows
are written down so a later pack can reuse the same arms and the same fusion format.

### Missing and stale

- **Missing:** the reader is not available for this app or platform, or it refused (for
  example `UI_TREE_UNAVAILABLE`, `DOCUMENT_UNAVAILABLE`). The chain moves to the next source.
- **Stale:** the reading is older than the agent's last action, or the event feed shows a
  change after it. A stale reading is never served as fresh. The chain re-reads once, then
  falls back.
- Every fallback is recorded in the observation as `{field, from, to, reason}`. The reason
  is a code, never raw error text.
- A reader failure is a perception fallback or, if the server dies, a harness fault. It is
  never an agent outcome.

## 3. The fused observation

One tool call (`perceive_observe`) returns one observation. The schema will be
`myco.perceive.observation/1`. Its shape:

```json
{
  "api": "myco.perceive.observation/1",
  "notice": "Live app state, read-only. Not proof of completion: only the completion gate, which reads the saved file, decides whether the task is done.",
  "screenshot": { "image": "<png>", "width": 1280, "height": 800, "takenAt": 12 },
  "app": "libreoffice_calc",
  "fields": {
    "selection": { "value": "Sheet1.C2:C9", "source": "app-api" },
    "cells": { "value": [["A1", "Total", "=SUM(B2:B9)"]], "source": "app-api", "truncated": false },
    "dialog": { "value": { "title": "Save As", "text": "Keep current format?" }, "source": "accessibility" },
    "elements": { "value": [{ "role": "push button", "name": "Use Excel 2007-365!", "box": [612, 480, 160, 28] }], "source": "accessibility" },
    "saved": { "value": { "format": "xlsx", "unsavedChanges": true }, "source": "file" },
    "windows": { "value": [{ "title": "Save As", "modal": true }], "source": "process-window" },
    "events": { "value": [{ "seq": 41, "kind": "dialog-shown" }], "source": "os-events" }
  },
  "fallbacks": [{ "field": "dialog", "from": "app-api", "to": "accessibility", "reason": "SOURCE_MISSING" }],
  "budget": { "maxBytes": 65536, "usedBytes": 18211, "truncated": [] }
}
```

Rules:

- **Fixed budget.** The same caps as `myco-state` (`STATE_CAPS`: cells, tree nodes, text
  length, 64 KiB per reply) plus the screenshot. Over budget, a field is cut and named in
  `budget.truncated`. A request is never silently widened.
- **Boxes are aligned to the image.** Element boxes are in the screenshot's pixel
  coordinates, the same space as `click` takes, so the agent can act on a box directly.
- **Every field names its source.** An unattributed field voids the trial (a pb-v1
  guardrail).
- **Codes-only refusals.** A refusal is a code from a closed list, as `myco-state`'s
  (`STATE_CODES`). Never an error message, a path or a stack trace.
- **Not proof of completion.** Every reply carries the live-state notice, as `myco-state`'s
  does.

The other three `myco-perceive` tools give one source each: `perceive_document_file`
(`file`), `perceive_windows` (`process-window`) and `perceive_events` (`os-events`, since a
cursor).

## 4. Integrity rows

| Row | Rule | Where it is enforced |
|---|---|---|
| Grader inputs are unreachable | No perception reply may contain a grader input: the OSWorld evaluator config, an expected or gold file, `result.txt`, the gate's capture, the vault, or any host path. The host opens the UNO pipe read-only. The file reader gets the document's path from the app itself, so it takes no path argument. Each server gets a withheld list that must cover the trial's own dir | Now: `auditPbArmPlan` (`PB_WITHHELD_UNCOVERED`, `PB_PERCEIVE_BINDING`: env is exactly the run id and the withheld list). Follow-up: the fused-observation PR adds the reply scan test, as Track I's `state-host-paths.test.ts` |
| Gate and grader independence | No `src/state/` module reaches `src/gate/`, `src/benchmark/grade/` or ground-truth code. The file reader shares no parser with the gate. The gate's request stays `taskId`/`runId`/`claim` | `test/state/state-independence.test.ts`: `pb-arms.ts` and `pb-prereg.ts` join its harness layer |
| Only a perception difference | The three arms use one harness argv, one model, one instruction and the same three action tools. They differ only in perception tools, and they nest | `pbArmParityProblems`, `auditPbArmPlan` (`PB_ARGV_NOT_HARNESS`, `PB_TOOLS_NOT_EXACT`, `PB_SERVERS_NOT_EXACT`) |
| No tree in pixels, no app state in a11y | Each perception tool is classified by the sources it can carry, and an arm may hold only tools within its tier (#910's rule, for these arms) | `PB_SOURCE_OUTSIDE_ARM`. A new `myco-state` tool does not typecheck until it is classified (`STATE_TOOL_SOURCE`) |
| No hidden tools | An arm granted only some of a server's tools would still see the rest listed. That is refused until the server can filter what it lists | `PB_SERVER_OVEREXPOSES`. The a11y arm is refused today. It launches only after the `myco-state` exposure filter lands |
| No gate in any arm | Gate-less, as C1 and C1+I (§1.3). A gated replicate is a pending ruling | `PB_ARM_SERVERS`, the parity tests, the draft (`PB_DRAFT_GATE`) |
| $0 API | Headless Claude Code on the Ultra subscription, no API run without the owner's decision (#856 ruling 1) | The draft (`PB_DRAFT_HARNESS`: `apiSpendUsd` 0) |
| Not evidence | Rows are capability measurements, never R1 evidence. Simulated, MOCK, smoke and plumbing rows are never evidence | The pb-v1 analysis follow-up goes through the shared guard (#716) |
| Harness faults are not agent outcomes | A reader failure is a recorded fallback. A dead server is a harness fault | The fused-observation and comparison-run follow-ups |
| No live runs | No live trials on Myco-authored tasks. pb-v1 uses only public OSWorld tasks, by pin, with no assets vendored (#682) | The draft (`liveRuns: forbidden`; `pbFreezeBlockers`) |

## 5. The three arms

All three run on Track I's Ultra harness (`src/state/c1-ultra.ts`, `ultraArgv`), the
harness the $0-API ruling chose for C1 and C1+I.

| Arm | Sources | Tools added to the actions |
|---|---|---|
| `pixels` | pixels | `myco-c1` `screenshot`. This is exactly C1's grant |
| `a11y` | + accessibility | + `myco-state` `state_ui_tree` |
| `fused` | all six | + `state_list_sheets`, `state_read_range`, `state_document_status`, + `myco-perceive` `perceive_observe`, `perceive_document_file`, `perceive_windows`, `perceive_events` |

The action tools in every arm are `myco-c1` `click`, `type_text` and `press_key`. `fused`
holds every C1+I tool. No arm gets a `state_text` tool: #856 ruling 1 fixes Track I's state
tools at four, and PR #875 lead ruling B1 takes Writer out of i-v2 and adds no `state_text`
(a Writer backend with `state_text` is a separate i-v3, phase 2). A test pins this.

**Track I's harness has moved.** i-v2 (PR #875, not on main) now runs C1 and C1+I through
its own shim (`src/state/i-v2-shim.ts`, harness id
`headless-claude-code-ultra/myco-osworld-shim`, tools `screenshot` and `computer`). This PR
cannot build on code that is not on main, so pb-v1's arms stay on main's Ultra harness
(`PB_HARNESS_ID`, `headless-claude-code-ultra/myco-c1`). Ruling 1 wants one harness for
every Track I arm, so pb-v1 cannot freeze while the two ids differ
(`HARNESS_DIFFERS_FROM_I_V2`). Moving the arms onto i-v2's shim is a queued follow-up.

**Why `state_ui_tree` is the a11y arm's tree.** It is LibreOffice's own `XAccessible` tree,
the same tree its AT-SPI bridge exports, read through the same host-opened UNO pipe as the
app-state tools. So `a11y` and `fused` share one reader and one bound. An AT-SPI reader is
the documented fallback (#856 ruling 4). An accessibility tree can carry visible cell text
in node names. That is what an accessibility-only agent sees, and the tree's caps bound it.

**Why not `src/state/arms.ts`.** Its arms use the `myco-rt` surface, and #910 is rewriting
them in parallel. The $0-API ruling put the measured arms on the Ultra harness, so pb-v1
extends `c1-ultra.ts` and cross-checks it (`pixels` equals C1, `fused` contains C1+I). The
exposure rule above would also flag the `myco-rt` arms, whose server lists `launch_process`
to the screenshot-only arm. That belongs to #910.

## 6. pb-v1 (draft)

`capability-prereg/pb-v1/prereg.draft.json`. It is a draft, and its file name keeps the
freeze and guard-adoption checks from treating it as a pre-registration.

- **Track I lead rulings** (#856, comment 7255383482, as amended for i-v2 by PR #875
  comment 7259678317) are applied in the draft's `leadRulings`, as i-v2 applies them:
  1. Harness: $0 API, one harness, a parity test. Applied, with the harness move above as a
     freeze blocker. B3: the audit compares the whole argv to the harness's flag for flag, so
     a second `--allowedTools`, a `--tools` value or a `--disallowedTools` flag is refused.
     The four verifier cases are tests.
  2. Model and budget: `claude-opus-5-5`. B2: 30 steps and 1800 s, cited as the fc-v1 R1
     pilot values on main at 2109cb37 (`benchmark/pilot/r1/config.json`). A test reads that
     file. The public OSWorld R1 budget stays pending and separate.
  3. Sample size, replaced by B1: Calc only, n 46. Writer is excluded because the
     `myco-state` backend is Calc-only (recorded as resolved). `state_text` is not granted.
  4. `myco-state` reach: the host's read-only UNO pipe. The a11y tree is `state_ui_tree`
     over that pipe. AT-SPI is the fallback only.
  5. Assets: by pin, nothing vendored.

  Two items stay pending: three-arm pacing (138 trials at n 46, against i-v2's 92) and a
  gated replicate.
- **Task set:** inherited from i-v2 by path and by i-v2's `taskIdsSha256`. No task id is
  copied. Today that is i-v2's 47 Calc ids (46 feasible) at OSWorld pin 0ad41bee, the
  `libreoffice_calc` hash i-v2 records at PR #875 head 071b89b9. If i-v2's set moves again
  before it freezes, the hash moves with it.
- **Ground truth:** i-v2's: upstream `DesktopEnv.evaluate()`, pass at exactly 1.0. Never
  the gate, never a perception source.
- **Hypotheses:** fixed-sequence testing at alpha 0.05 each. H1 is `fused` > `pixels`. Only
  if H1 is shown, H2 is `fused` > `a11y`. Both use exact one-sided McNemar with at least 5
  discordant tasks. `a11y` vs `pixels` is reported, never claimed.
- **Power:** computed by `mcnemarPower` (its n 40 row gives the spec's 0.49). At the
  planning n of 46 (Calc only), H1 has power 0.56 for a 15-point net gain (p10 0.20, p01
  0.05) and 0.31 for a 10-point gain (p10 0.15). H2 has power 0.31 for 10 points and 0.11
  for 5 points. pb-v1 can detect only a large effect. A not-shown H1 or H2 is not evidence
  that the extra perception adds nothing.
- **Metrics:** verified rate; false completion (DONE claimed with a score below 1.0); steps;
  wall time; token-derived cost estimate; fallback counts in `fused`.
- **Freeze blockers** (`pbFreezeBlockers`, read from the repo): the draft status, the
  pending rulings, i-v2 not on main or not frozen or with another task hash or another
  harness id, no analysis, no `myco-perceive` server, no `myco-state` exposure filter, and
  no pinned step budget and timeout.

## 7. Follow-up PRs (queued)

1. **Windows `myco-state` backend.** UNO over a read-only pipe in the Windows guest, with
   the same contract and caps. VM-dependent: a queued job under the VM lock.
2. **`myco-state` exposure filter.** The server lists and serves only the tools the arm
   grants. This unblocks the `a11y` arm (`PB_FILTERING_SERVERS`).
3. **The fused observation** (`myco-perceive`, `scripts/myco-perceive.ts`): the four tools,
   the fallback chain, the budget, the source tags and the reply scan test.
4. **The event feed.** inotify, window and process events on Linux, as a cursor-based
   change feed.
5. **Move the arms onto i-v2's shim** once PR #875 lands, so `pixels` is exactly i-v2's C1
   and `fused` contains its C1+I. This clears `HARNESS_DIFFERS_FROM_I_V2`.
6. **The comparison run.** The pb-v1 analysis through the shared guard, freezing
   `prereg.json`, and then the three-arm run on the public OSWorld subset. It needs GO, a
   frozen i-v2, the pacing ruling and the #682 asset ruling.
