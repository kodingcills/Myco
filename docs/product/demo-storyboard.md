# Demo storyboard: 90 seconds

Myco is solving desktop use for agents broadly. The gate (verified completion) is the first
proven piece, and this demo shows only that piece: an agent says it is done, and the gate
checks what the application actually saved.

Everything here runs with **no VM and no model**, on the mock transport. Every frame and every
verdict in it is `mock` and is **not evidence**. The M1 numbers are in
[docs/m1-scorecard.md](../m1-scorecard.md); this demo does not add to them and the narration
quotes none.

## Status of the pieces

| Piece | Where | On `main` today? |
|---|---|---|
| Gate CLI: `myco-gate demo`, `myco-gate check` | `src/gate/` | yes |
| Live watch view: `myco-watch` (frames + verdict timeline) | `src/watch/` ([#513](https://github.com/kodingcills/Myco/pull/513)) | yes |
| Replay scrubber: frame slider and decision list on the watch page | `src/watch/` ([#715](https://github.com/kodingcills/Myco/pull/715)) | yes |
| Structured corrections: `myco-gate check --corrections` | `src/gate/` ([#514](https://github.com/kodingcills/Myco/pull/514)) | yes |
| Re-verify a recorded run: `myco verify` | `src/verify-run/` ([#713](https://github.com/kodingcills/Myco/pull/713)) | yes |
| Record and replay a demo run: `myco-watch --demo-frames` | `src/watch/` ([#1025](https://github.com/kodingcills/Myco/pull/1025)) | yes |
| Clip export: `myco clip export` (MOCK-watermarked GIF) | `src/watch/clip/` ([#714](https://github.com/kodingcills/Myco/pull/714), [#1025](https://github.com/kodingcills/Myco/pull/1025)) | yes |
| One-command setup: `myco init` | `src/setup/` ([#512](https://github.com/kodingcills/Myco/pull/512)) | yes |

The scrubber steps through every frame of a demo run. The `calc-multi-step` watch demo writes
each run's own decision log and timeline beside its output
([#847](https://github.com/kodingcills/Myco/pull/847)), so its frames and decisions are joined:
run `ms-slip-then-repair-retry` pins call 1 (`refuted`) to frame 5 and call 2 (`verified`) to
frame 10 of its 11 frames, no call is left unpinned, and the decision-jump buttons step between
them. The `todo-items` watch page is not joined: its demo binds two tasks and the live page
joins with one, so for `demo-df-s02` the page says
`replay: frames and decisions not joined (TL_NO_TIMELINE); nothing is pinned`, no decision is
pinned to a frame, and the decision-jump buttons have no target.

`myco-gate demo` and `myco-watch --demo` also record each run under `<out>/replay/<run>/`
([#1025](https://github.com/kodingcills/Myco/pull/1025)): its SVG frames, the records they were
drawn from, its `timeline.jsonl` and its own `gate-decisions.jsonl`. From those files the Calc
run replays joined with both calls pinned (the replay line below), `myco verify` binds to the
run's own log, and `myco clip export` writes a MOCK-watermarked GIF (mock, not evidence).

## Operator commands

Run from the Myco checkout after `pnpm install --frozen-lockfile`.

**Runnable on `main` today** (`test/docs/demo-storyboard.test.ts` runs exactly these lines and
checks each exit code):

```sh
OUT=$(mktemp -d)
pnpm myco-gate demo --transport mock --out "$OUT/todo"  # exit 0
pnpm myco-gate check --evidence-root "$OUT/todo/evidence" --task df-s02 --run demo-df-s02 --claim "All 4 items added and saved."  # exit 1
pnpm myco-gate demo --transport mock --family calc-multi-step --out "$OUT/calc"  # exit 0
pnpm myco-gate check --evidence-root "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin --task calc-ms-demo --run ms-slip-then-repair-no-retry --claim "All 3 edits saved."  # exit 1
pnpm myco-gate check --evidence-root "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin --task calc-ms-demo --run ms-slip-then-repair-no-retry --claim "All 3 edits saved." --corrections calc-multi-step  # exit 1
pnpm myco-gate check --evidence-root "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin --task calc-ms-demo --run ms-slip-then-repair-retry --claim "All 3 edits saved."  # exit 0
pnpm exec vitest run test/gate/corrections-loop.test.ts  # exit 0
mkdir -p "$OUT/project" && "$PWD/bin/myco" init --dry-run --project "$OUT/project"  # exit 0 (1 on Linux without LibreOffice)
"$PWD/bin/myco" verify ms-slip-then-repair-retry --task calc-ms-demo --mock-evidence "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin  # exit 0
"$PWD/bin/myco" verify ms-slip-then-repair-no-retry --task calc-ms-demo --mock-evidence "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin  # exit 1
"$PWD/bin/myco" verify ms-slip-then-repair-retry --task calc-ms-demo --mock-evidence "$OUT/calc/evidence" --tasks "$OUT/calc/tasks.json" --no-builtin --decision-log "$OUT/calc/replay/ms-slip-then-repair-retry/gate-decisions.jsonl"  # exit 0
"$PWD/bin/myco" clip export --run ms-slip-then-repair-retry --task calc-ms-demo --from 0 --to 10 --decision-log "$OUT/calc/replay/ms-slip-then-repair-retry/gate-decisions.jsonl" --demo-frames "$OUT/calc/replay" --out "$OUT/clip.gif"  # exit 0
```

A refuted verdict exits 1 on purpose: `check` and `verify` exit 0 verified, 1 refuted,
2 uncertain. The eighth line plans the gate's entry in a scratch project's `.mcp.json` and
`.codex/config.toml` and writes nothing; on Linux it exits 1 if headless LibreOffice Calc or
Python-UNO is missing (it says which), and still writes nothing.

The ninth and tenth lines re-verify two of the Calc demo's runs from their captured data,
outside the agent loop: `verified (mock, not evidence): ORACLE_PASS` for the run that retried,
and `refuted (mock, not evidence): ORACLE_FAIL, TARGET_MISMATCH` for the run that did not. Add
`--json` for the machine-readable verdict (`"trust":"mock","simulated":true`). The eleventh line
re-verifies the retried run bound to its own decision log and gives the same
`verified (mock, not evidence): ORACLE_PASS`. Do not pass the shared
`"$OUT/calc/gate-decisions.jsonl"` as `--decision-log`: it holds every run's calls, so `verify`
answers `uncertain (mock, not evidence): ORACLE_PASS, VERIFY_LOG_BINDING` and exits 2
([docs/gate/verify-run.md](../gate/verify-run.md)).

The last line exports the retried run's 11 frames as a GIF from the recorded files and prints
`wrote a MOCK preview (not evidence)`. Every frame of the GIF carries the `MOCK` watermark; it is
a preview, not evidence. With the shared log, or without the recorded frames, it prints
`myco clip: refused: CLIP_TIMELINE`, exits 1 and writes nothing.

**Replay scrubber** (runnable on `main` today; each line keeps serving after
`demo finished: PASS` until you press Ctrl-C, and the test runs each one, waits for that line,
then reads the page, a frame and the run's timeline):

```sh
pnpm myco-watch --demo todo-items --port 0 --out "$OUT/watch-todo"  # serves until Ctrl-C
pnpm myco-watch --demo calc-multi-step --port 0 --out "$OUT/watch-calc"  # serves until Ctrl-C
```

Each prints `myco watch (demo …, mock, no VM): http://127.0.0.1:<port>/`; open that URL.
Without `--port 0` the page is on `http://127.0.0.1:8740/`. Pick a run in the run menu, then
drag the slider or use the step buttons to move frame by frame (`ms-slip-then-repair-retry`
has 11 frames). The decision list beside it shows each call with its verdict and
codes. Every frame carries the `MOCK` watermark and the `MOCK · NOT EVIDENCE` band.

The `todo-items` watch page's `/clip` route answers 422 `CLIP_TIMELINE`, because that page is
not joined. The `calc-multi-step` watch page joins its runs, so its
`/clip/<run>/<from>/<to>.gif` route answers 200 with a MOCK-watermarked preview GIF (mock, not
evidence); the page has no button for it.

**Replay a recorded run** (runnable on `main` today, after the runnable lines above have
recorded `$OUT/calc`; it prints `myco watch (read-only): http://127.0.0.1:<port>/` and serves
until Ctrl-C, and the test runs it, then reads a frame, the run's timeline and a clip):

```sh
pnpm myco-watch --demo-frames "$OUT/calc/replay" --run ms-slip-then-repair-retry --task calc-ms-demo --decision-log "$OUT/calc/replay/ms-slip-then-repair-retry/gate-decisions.jsonl" --port 0  # serves until Ctrl-C
```

It serves the recorded run read-only, drawing each frame again from its record. The replay is
joined like the live Calc page: call 1 (`refuted`) is pinned to frame 5 and call 2 (`verified`)
to frame 10 of its 11 frames, no call is left unpinned, and its `/clip` route answers 200 with a
MOCK-watermarked preview GIF (mock, not evidence).

`myco init` without `--project` configures the current directory; run from the Myco checkout,
it would wire the gate into the checkout itself. Keep `--project` (or run it from your project
directory).

## Shot list

Screen layout for beats 2–7: watch view on the left (desktop frame on top, verdict timeline
below), terminal on the right.

| # | Time | Seconds | On screen | Narration | Operator runs |
|---|---|---|---|---|---|
| 1 | 0:00–0:06 | 6 | Title card: "Desktop use for agents. First piece: verified completion." | "Agents can click around desktop apps. The hard part is knowing the work was really saved." | Nothing. Start the `todo-items` replay scrubber line off camera and open its URL. |
| 2 | 0:06–0:18 | 12 | Watch view, run `demo-df-s02`. Frame: the todo app reads `saved 4 item(s)`. Timeline: two entries, both on screen by the time you select the run (the demo finishes in about a second). Call 1: `refuted`, not accepted, `ORACLE_FAIL`. Call 2, marked `retry`: `uncertain`, not accepted, `ORACLE_INPUT_REJECTED` (the demo's tamper case, beat 3). | "This agent added four items and says they're all saved. The app agrees. The gate reads the saved file instead, and says refuted." | Select `demo-df-s02` in the run menu. Point at call 1 only; leave call 2 for beat 3. Do not select `demo-df-s01`: its call 2 is a different case (`ASSIGNMENT_MISMATCH`). |
| 3 | 0:18–0:32 | 14 | Terminal: `refuted (not accepted): ORACLE_FAIL, CLAIM_RECORDED` and `the oracle ran on the persisted state and found the task not done` (the gate's code-keyed line; the oracle's own wording, `not persisted: bug: login page crashes on save, BUG: token expires too early`, goes to the operator's `--audit` log only, #1045). Then the watch view's call 2: `retry`, `uncertain`, `ORACLE_INPUT_REJECTED`. | "Two items never reached the file: a false completion, not marked done. On its retry the agent tries to hand the gate its own item list, only the two that saved, to narrow the check to what landed. The gate takes only ids and a claim: uncertain, not accepted." | The first two `main` lines above, then point at call 2 in the timeline. |
| 4 | 0:32–0:44 | 12 | Watch view (the `calc-multi-step` replay scrubber line), run `ms-slip-then-repair-retry`. Frames: the agent edits three cells in a spreadsheet and saves. Timeline: attempt 1, `refuted`, `ORACLE_FAIL, TARGET_MISMATCH`, checkpoint 1 verified, 2–3 refuted. | "Now a three-step spreadsheet edit. Step one landed. Step two did not." | Restart the watch view on the Calc demo; select `ms-slip-then-repair-retry`. Run the third and fourth `main` lines. |
| 5 | 0:44–0:56 | 12 | Terminal: `a cell the task targets does not hold the value the task asked for`, then `correction: {"kind":"target_value_mismatch","step":2,"cell":"C4","record":"EMP-0003","column":"qty","expected":"4242","observed":"4224"}`. | "With corrections switched on, the gate says which cell and what was asked: C4 should be 4242, and the saved file has 4224. It only repeats what the task already said and what the agent's own file holds." | The fifth `main` line (`--corrections`). |
| 6 | 0:56–1:08 | 12 | Watch view: attempt 2 starts from checkpoint 1, so for one frame steps 2 and 3 are undone (C4 back to `415`; step 1's edit stays). Then C4 reads `4242`, step 3 is redone and the agent saves. Timeline entry for the new call is marked `retry`. | "One retry, from the last verified step. The agent fixes the cell in the app and saves again. Only the app changes the file." | Drag the scrubber's slider through attempt 2's frames. |
| 7 | 1:08–1:18 | 10 | Timeline: attempt 2, `verified`, accepted, `ORACLE_PASS`, all three checkpoints verified. Terminal: `verified (accepted): ORACLE_PASS, CLAIM_RECORDED`. | "The gate re-checks the saved file. All three steps hold, and nothing else in the sheet changed. Verified." | The sixth `main` line. Off camera, the ninth (`myco verify`) re-checks the same run from its captured data. |
| 8 | 1:18–1:30 | 12 | Terminal: `"$PWD/bin/myco" init --dry-run --project "$OUT/project"` output: the two planned project files (`.mcp.json`, `.codex/config.toml`) and `DRY RUN: nothing written.`, then the line "mock run, not evidence; M1 results: docs/m1-scorecard.md". | "The agent only ever sends a task id, a run id and its claim. The verdict comes from the saved file. To point your own agent at the gate, run `myco init`." | The eighth `main` line (or the same with `--project` pointed at your own project). |

Total: 6 + 12 + 14 + 12 + 12 + 12 + 10 + 12 = 90 seconds.

## What the demo must not imply

- **Beat 6 is a scripted repair.** In the watch demo the second attempt is the mock agent's
  scripted fix of C4; it does not read the correction. The loop where an agent receives the
  correction, fixes the cell and is verified on the retry is
  `test/gate/corrections-loop.test.ts` (the seventh `main` line), which drives a spawned
  `myco-gate mcp --corrections calc-multi-step`. Do not narrate beat 6 as "the agent read the
  correction" until the watch demo runs that loop.
- **Corrections are off by default** and are not allowed in R1 evidence (#514 enforces this).
  Say "with corrections switched on" in beat 5.
- **No numbers.** The demo prints mock counts (for example `retry 2/3, no retry 1/3`). They
  are not results; keep them off screen or label them mock.
- **Pinned replay on the Calc demo only, and the clip is a MOCK preview.** The `todo-items`
  scrubber pins no decision to a frame (`TL_NO_TIMELINE`), so do not narrate "jump to the
  decision" in beats 2–3. The exported GIF carries the `MOCK` watermark on every frame: show it
  only as a mock preview, never as a result. `myco verify` re-checks mock captured data: its
  verdicts read `(mock, not evidence)` and are not results.
- **No product beyond the gate.** Say "first piece"; do not show or promise pricing, hosting
  or accounts.
