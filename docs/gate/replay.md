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

The fake agent acts first and calls the gate afterwards. So in each trial every decision pins
to the last frame, after the agent's done claim, and no frame straddles a call. A mid-run
"done, refuted, retry" timeline needs checkpointed capture (spec §1.4), which is not built yet.

Not evidence: a replay shows what the gate logged. It never computes a rate or an R1 number.
Every demo record is mock.
