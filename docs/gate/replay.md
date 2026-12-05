# Replay: the frame and decision timeline

The replay features (spec [demo-replay-and-verify-any-agent.md](../product/demo-replay-and-verify-any-agent.md),
issue #666) step through a recorded run frame by frame, with each gate decision pinned to the
frame it was made on. This page covers the join they all share, `src/watch/timeline.ts`
(build PR B1), and the mock demo's per-trial records. The scrubber, the clip export and
`myco verify` build on it in later PRs.

## The timeline manifest

The trusted harness that captures frames also writes one `myco.watch-timeline/1` line per
frame to `timeline.jsonl`, next to the frames:

```json
{"schema":"myco.watch-timeline/1","runId":"run-42","frame":7,"frameSha256":"…",
 "logBefore":{"lines":3,"prefixSha256":"…"},"logAfter":{"lines":3,"prefixSha256":"…"}}
```

`logBefore` and `logAfter` describe the run's own decision log just before and just after the
capture. `lines` is how many complete, non-blank lines it had. `prefixSha256` is the sha256 of
its bytes up to and including the newline of that last line. The recorder and the joiner
compute both with the same function (`currentAnchor`, `logAnchors`). `frameSha256` is the
sha256 of the frame exactly as the frame source serves it.

## The join rule

A decision is pinned to the last frame whose capture finished before its line was in the log:

> pinned(d) = the largest `frame` with `logAfter.lines < d`

There is no clock. `checkedAt`, file names, mtimes and the host clock are never join keys.

- A frame captured while a line landed (it straddles the line) is never "before" it. The
  decision pins to the frame before, and the frame lists the line in `straddles`.
- A decision with no frame before it is unpinned (`frame: null`, the `TL_NO_FRAME_BEFORE`
  slot).
- A decision after the last frame pins to the last frame.
- Two byte-identical lines are two calls, with two ordinals and two `call` numbers. Two
  frames with the same `frameSha256` are two captures of an unchanged screen.

## Attribution

The log is the audit log of the one gate bound to the trial. Every line is that trial's call,
never attributed by the agent's `request.runId`. The binding is checked (`bindingHolds`): every
evidence ref must name the bound run, and a line naming another trial must have the exact shape
of a rejection the gate made before reading evidence. Such a line is pinned on the bound
trial's timeline with `namedAnotherTrial: true`. A log shared by several gates fails this
check.

## Fail closed

`joinTimeline` returns `{ joined: true, frames, decisions }`, or `{ joined: false, code }` with
no frame and no decision, so nothing pinned reaches a caller. The caller shows frames and
decisions unjoined, and export is refused.

With no manifest (a missing file, a symlink, or anything other than a regular file, never
followed) the result is `TL_NO_TIMELINE`. That is not an error for today's runs, which have no
manifest. Otherwise the checks run in this order and the first failing code is reported:

| Code | Fails when |
|---|---|
| `TL_SCHEMA` | a record has an unknown field, a missing field, a value outside its type, or a line over 4 KiB |
| `TL_RUN` | a record names an unlisted run, or a run other than the bound trial's |
| `TL_GAP` | the frame ordinals are not exactly `0..n-1`, or `n` is not the frame source's count |
| `TL_DUPLICATE` | two records share one frame ordinal |
| `TL_FRAME_DIGEST` | a frame's sha256 is not its record's `frameSha256` |
| `TL_ORDER` | a capture's `logBefore` is past its `logAfter`, or the next capture started before this one ended |
| `TL_LOG_AHEAD` | a record names more lines than the log now has |
| `TL_LOG_PREFIX` | a `logBefore` or `logAfter` hash is not the hash of the log's current prefix |
| `TL_LOG_BINDING` | a line breaks the binding check |
| `TL_MALFORMED` | a malformed line sits at or below the last pinned decision |
| `TL_CLOCK_SKEW` | `checkedAt` goes backwards between two consecutive decisions. Pins never use the clock, but a log whose clock runs backwards is not self-consistent |

The module is read-only. It hashes with `node:crypto`'s `createHash` (no key, no HMAC, no
random) and reads files `O_RDONLY | O_NOFOLLOW`. It has no write call, no process spawn, no
network call and no vault or key import. A test scans its source for all of this.

## The mock demo

`pnpm myco-gate demo --transport mock` runs one gate process per call, each bound to one
trial, and all of them append to one shared `gate-decisions.jsonl`. That shared log fails the
binding check given as either run's log, by design: the other run's verdict line breaks it.

So the demo also keeps one in-memory record per bound trial (`report.trials`, provenance
`mock`):

- **`log`**: the bytes that trial's own gate appended, in order. Gates run one at a time, so
  the bytes the shared log gains during a call are that call's gate's lines. Laid end to end in
  trial order, the per-trial logs are the shared log byte for byte.
- **`timeline`**: one `myco.watch-timeline/1` record per frame the harness captured for the
  trial, bracketed by the trial's own log. A frame is recorded only when the frame observer
  returns the bytes it drew. The live watch demo returns the SVG it serves, so each record
  hashes the served frame. Without an observer the timeline is empty.

In the todo demo the fake agent acts first and calls the gate afterwards. So in each trial
every decision lands after the last frame, after the agent's done claim, and no frame
straddles a call. The multi-step Calc demo (`--family calc-multi-step`) takes a capture after
each gate call (#805), so each of its decisions is pinned to a frame: done, `REFUTED`, retry,
`VERIFIED`.

Both demos also write each trial's record to disk, under `<out>/replay/<runId>/` (issue
#1019): its frames (`frame-000000.svg` and on, exactly the SVG the watch page serves), the
records they were drawn from (`frames.jsonl`, one `myco.demo-frame/1` line per frame), its
timeline manifest (`timeline.jsonl`) and its own decision log (`gate-decisions.jsonl`). The
next section replays, verifies and exports a run from these files.

Not evidence: a replay shows what the gate logged. It never computes a rate or an R1 number.
Every demo record is mock.

## Record, replay, verify and export a demo run

On a fresh clone, with no VM, no model and no network:

```sh
OUT=$(mktemp -d)/calc
RUN=ms-slip-then-repair-retry
LOG="$OUT/replay/$RUN/gate-decisions.jsonl"     # the run's own log

# 1. Record (exit 0, DEMO: PASS).
pnpm myco-gate demo --transport mock --family calc-multi-step --out "$OUT"

# 2. Replay: GET /timeline/$RUN is joined:true, call 1 REFUTED and call 2 VERIFIED each
#    pinned to a frame, nothing unanchored, mock:true.
pnpm myco-watch --demo-frames "$OUT/replay" --run "$RUN" --task calc-ms-demo \
  --decision-log "$LOG" --port 0

# 3. Verify with the run's own log (exit 0, verified (mock, not evidence), no verify code).
bin/myco verify "$RUN" --task calc-ms-demo --mock-evidence "$OUT/evidence" \
  --tasks "$OUT/tasks.json" --no-builtin --decision-log "$LOG"

# 4. Export the MOCK clip (exit 0): the frame count is the line count of frames.jsonl.
N=$(wc -l < "$OUT/replay/$RUN/frames.jsonl")
bin/myco clip export --run "$RUN" --task calc-ms-demo --from 0 --to $((N - 1)) \
  --decision-log "$LOG" --demo-frames "$OUT/replay" --out "$(mktemp -d)/clip.gif"
```

`pnpm myco-watch --demo calc-multi-step --out "$OUT"` records the same files while it shows the
run live. The todo demo records too; give one run and its task (`--run demo-df-s02 --task
df-s02`), since its two runs are bound to two tasks.

`--demo-frames` never serves or exports an SVG file as it is: an SVG file can carry anything.
Each frame is drawn again in this process from its `frames.jsonl` record by the demo's own
renderer (which escapes and clips every string), and it is used only when the drawn bytes equal
the recorded SVG file byte for byte. So every frame shown is one this process drew (always
MOCK), it still passes the view's redaction scan, and the join still checks it against the
manifest's digest. Each step fails closed:

| What is wrong | Replay (`/timeline`) | Clip export | Verify |
|---|---|---|---|
| no `timeline.jsonl` | `TL_NO_TIMELINE` | `CLIP_TIMELINE` | — |
| a manifest record missing or a digest changed | `TL_GAP` / `TL_FRAME_DIGEST` | `CLIP_TIMELINE` | — |
| a frame's SVG or its record edited, missing or a symlink | `TL_FRAME_DIGEST` (or `TL_GAP`), the frame 404 | `CLIP_TIMELINE` | — |
| the shared log, or another run's log | `TL_LOG_BINDING` / `TL_LOG_AHEAD` / `TL_LOG_PREFIX` | `CLIP_TIMELINE` | `VERIFY_LOG_BINDING` |

Nothing is written on a refusal. `--frames` on the same directory lists PNG only, so it shows no
frame of a demo run.

## The scrubber (`myco watch`, build PR B2)

```
myco watch --run <runId> --task <taskId> --decision-log <file> --frames <dir>
myco watch --run <a> --run <b> --task <taskId> \
           --decision-log <a>=<fileA> --decision-log <b>=<fileB> --frames <dir>
```

A recorded run directory holds the run's PNG frames and its `timeline.jsonl` in
`<dir>/<runId>/` (`--sealed-capture <vaultRoot>`: `captured/frames/` under the run). The
page's slider steps frame by frame, and the decision buttons jump to the previous or next
frame that holds a pinned decision. At each frame the page shows the latest decision pinned at
or before it, and marks a frame captured while a decision landed. The page takes every pin
from `GET /timeline/<runId>` and never guesses one. When the join is invalid, it shows the code
and pins nothing.

A run's own log is required: `--decision-log <runId>=<file>` per run, or a plain
`--decision-log` when exactly one run is listed (a run named twice with `--run` is listed
once). The task the run's gate was bound to is the one `--task` given. With no single task the
join is refused (`TL_LOG_BINDING`). A missing own log is read as empty, because the gate writes
its log at its first decision: before any call there is no file, and once a record counts a
line an empty log is `TL_LOG_AHEAD`. Anything else at the log path that is not a readable
regular file (a symlink, a FIFO, a directory, a file over 16 MiB) is never read as empty: the
join is refused with `TL_NO_TIMELINE`. With per-run logs, a run's live events come from its own
log only, even if a plain log is also passed to `startWatchServer` (the CLI refuses the mix).

`GET /timeline/<id>` serves only a listed run. The route checks the listing itself, because
the joiner's `TL_RUN` looks at manifest records only: an empty manifest with no frame would
join for any run. Any other id gets 404 with the body `{"code":"TL_RUN"}` and nothing else.

### Lines after the last frame are unanchored

The join pins a line written after the run's last capture to the last frame. No record's
prefix hash covers such a line, so the timeline vouches for neither its place nor its content:
removing or editing it still joins. The scrubber therefore never shows it as pinned. The
`TimelineView` lists it in `unanchored` with its ordinal and call number only (no frame, no
verdict, no reason code), the page lists it apart ("after the last frame, not anchored to any
capture"), and it is never a jump target. With no frame at all, every line is unanchored. A
line that lands while the last frame is captured is covered by that frame's `logAfter`, so it
stays pinned to the frame before. On a sealed run the post-capture verdict is such a line;
checking it is the sealed-run work of build PRs B4 and B6.

Everything stays read-only. `/timeline` is GET only, takes only a listed run id, and writes
nothing.

## MOCK watermark

Every frame of a mock run carries a diagonal `MOCK` and the band `MOCK · NOT EVIDENCE`, both
on the live page and in every frame the demo renders. It is machine-marked as well: `mock:
true` in `/timeline`, `X-Myco-Mock: 1` on every frame response, and the run is absent from the
state's `realRuns`. On the page the watermark comes off only when both marks say real: the
state names the run in `realRuns`, and that run's own `/timeline` has arrived saying `mock:
false`. Until then (the timeline still on its way, aborted, a non-2xx answer, or just after a
run switch) it stays on, whatever the state says. Mock is decided by where a run came from
(`src/watch/run-trust.ts`), never by a flag. Only a verified real-run record removes the watermark. Records are registered by
the module that issues them, and nothing in this stack issues one yet: it will be the
sealed-capture opener (build PR B6, receipt-bound). Until then every run is mock, and a
hand-built record of the same shape is refused.

## Clip export: a MOCK preview GIF (build PR B5)

```
myco clip export --run <runId> --task <taskId> --from <i> --to <j> \
                 --decision-log <file> \
                 (--frames <dir> | --sealed-capture <vaultRoot> | --demo-frames <replayDir>) \
                 --out <path.gif> [--width <px>] [--identity-file <file>] \
                 [--user-file <file>] [--json]
```

This exports frames `i..j` of a run as a GIF: the frames the mock demo draws (its SVG, read by a
strict reader of exactly the subset `render-frame.ts` writes; anything else in a frame refuses
it; a recorded demo run's frames through `--demo-frames`, drawn again as above) and, once the OCR backstop lands, the PNG frames of a recorded run (below). Every frame
passes the watch view's redaction first.

**Recorded screenshots wait for the OCR backstop.** Spec §2.7 OCRs "every exported frame whose
source provenance is `file`" and never exports one unscanned. The OCR engine is build PR B6's,
so until it lands every frame this process did not draw is refused with
`CLIP_OCR_UNAVAILABLE`: the PNG frames that `--frames` and `--sealed-capture` read, and `/clip`
on a `myco watch --frames` view. Nothing is written. Only the frames this process draws (the
mock demo's SVG) export. The lead confirmed this; the unlock is tracked in #839. The verdict band is burned into every frame: the run, the task, the frame number, the
latest decision pinned at or before that frame, and `GATE MYCO.GATE/V1  MOCK · NOT EVIDENCE`
(the spec's `myco.gate/v1`, upper-cased because the band font has no lower case). A sheared,
checkered `MOCK` watermark covers the content of every frame, and a 2.5 s end card shows the
verdict and `GATE VERDICT · NOT A GRADE`. The band is drawn in a fixed in-repo bitmap font from
closed fields only. An id that carries an identity string (the host's, or one from
`--identity-file` / `--user-file`) is shown as `H-` and 12 hex digits.

Every line of the band and the end card is drawn whole, or the clip is refused with
`CLIP_BUDGET`; text is never cut at an edge. So a clip narrower than 462 px (where the MOCK line
would not fit) is refused, and so is a content area under 58 px high (where the end card's two
lines would not fit). An id too long for line 1 is drawn as `H-` and 12 hex digits, so two long
ids that share a prefix still differ; a run whose line 1 does not fit even then is refused.

The band pins exactly what the scrubber pins. A line after the last capture is never drawn: no
later frame anchors it, so the scrubber lists it apart and the clip leaves it out. The todo
demo's calls all land after its last frame, so its clip shows `NO DECISION YET` on every frame.
The multi-step Calc demo captures a frame after each call (#805), so its clip shows each verdict
from its frame on: `NO DECISION YET`, then `REFUTED`, then `VERIFIED`.

The GIF is deterministic, carries no metadata (no comment or other extension, nothing after the
trailer), and fits the postable budget: at most 5 MiB, at most 15 s, at most 125 source frames
(at most 10 fps), 720 px wide by default, 462 at least and 960 at most. Over budget is refused
with `CLIP_BUDGET`, never downscaled or cut short.

The export writes one file, `--out`, and nothing else. `--out` is checked before anything is
read, with the same helpers as proof `--out` (#776): it must resolve to one target (no `..`
after a symlink or a missing directory), must not be a symlink (even a dangling one), and must
lie outside every input directory (the frames, the decision log's directory and each identity
file's), and nothing may exist there yet. The identity files are read next, before any frame
or log; one that cannot be read is refused. `--out` is then created exclusively, so a file that
appears in between is refused too, never overwritten. There is no sidecar. The summary it prints is machine-marked `"mock": true`. No flag turns the watermark
or the band's MOCK line off (a `--width` too narrow for that line is refused), and no flag marks
a run real.

The watch server serves the same preview at `GET /clip/<runId>/<from>/<to>.gif` (an attachment
marked `X-Myco-Mock: 1`), for mock runs only, rendered in memory: the server writes no file.
One clip renders at a time (the next gets 503), the view keeps answering while it renders, and
a render still running after 30 s is refused with `CLIP_BUDGET`. A client that goes away stops
its render at the next frame, and a render that fails answers 500 and frees the slot. On
`myco watch --demo calc-multi-step` and on `myco watch --demo-frames` the clip renders from the
joined timeline. `myco watch --demo todo-items` binds two tasks, so its live view is not joined
and its clip is refused (`TL_NO_TIMELINE`, `CLIP_TIMELINE`); replay that demo's runs with
`--demo-frames`, one run and its task at a time.

Refusals are codes only: `CLIP_TIMELINE` (the join is invalid, or a decision came before the
first frame), `CLIP_FRAMES`, `CLIP_FRAME_REFUSED` (a frame the watch view would not serve, or a
demo frame outside the renderer's subset), `CLIP_OCR_UNAVAILABLE` (a recorded frame, with no
OCR engine yet), and `CLIP_BUDGET`.

`myco clip verify <clip.gif> --sidecar <file> --decision-log <file>` refuses a mock preview
with `CLIP_NO_SIDECAR`, since it has no sidecar. It never exits 0 in this stack: the evidence
clip and its sidecar (build PR B6) wait on the sealed run record.
