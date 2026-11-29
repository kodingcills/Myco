# arm-003c annotation (TIF-167, 2026-11-23)

**This file annotates an existing record without editing it.** `c1-arm-003-run-plan.md`
and the surviving arm-003c notes are unchanged: recorded evidence does not get
rewritten because a later finding changes how it should be read. The correction
lives here, next to the record.

## What the record says, and what it means

arm-003c's surviving note reports that its save attempt returned
`cua-action-refused`.

**That was a ROUTING refusal, not a model failure.** The distinction was invisible
at the time because `C1.execute` returned a single `refused` boolean built from
`result.isError === true || effect === "refused"`, which collapsed the delivery
layer declining an input with the model failing at the task.

The probe run on a live guest on 2026-11-23 settled which it was:

- **Background `key_combo` on a LibreOffice `SALFRAME` window is refused by Cua's
  delivery layer** with `code=background_unavailable`, before the application is
  reached at all.
- **It is not about the key.** `Ctrl+F12`, which has no save meaning anywhere, is
  refused identically (same `code`, `effect`, `event_kind`, `target_class`).
- **Foreground delivery is accepted** and the key genuinely arrives — after the
  retry a Save As dialog appeared.

Evidence: `docs/research/experiments/c1-press-key-probe/RESULT.md`.

## Consequences

**The save never failed, because it was never attempted.** No `press_key` could
have been delivered in background mode, which also explains why arm-002 recorded
zero `press_key` calls across 422 actions — that was never a planner that forgot
to save.

**A reader must not carry away "C1 failed to save" from arm-003c.** The refusal
was infrastructure answering, and the same refusal would have hit every
`press_key` the planner ever sent.

**Nothing is re-scored.** The two rows arm-003c produced were lost with `/tmp`, and
the run is already classified as an infrastructure abort. There is no score to
correct; the point is only that the remaining artifact not be misread.

**arm-002 is unaffected.** Its rows are `refuted/modified` on their own terms, and
no `press_key` is among them.

## The run condition this sets for arm-003d

`key_combo` actions are attempted in background mode first and escalate **once** to
`delivery_mode: "foreground"` when Cua answers with a background refusal. Every
action's delivery mode is recorded in the transcript (`Transcript.deliveries`), and
arm-003d declares escalation as a run condition rather than hiding it — a row
produced with foreground delivery is not the same measurement as one produced
entirely in background.

Only a genuine save failure counts against the model; a routing refusal, a
delivered action, and a stalled confirmation do not.

### Run condition, stated for the record (arm-003d)

**A `Transcript.deliveries` entry is written for EVERY action, save steps
included**, carrying `step`, `mode`, `escalated`, and `outcome`. This is the arm
condition, not incidental telemetry: a row produced with foreground delivery is
not the same measurement as one produced entirely in background, and the
difference is invisible unless it is recorded per action.

**Escalation is declared, not hidden.** `key_combo` attempts background first and
escalates **once** to `delivery_mode: "foreground"` on a background refusal. Any
row where a save escalated is therefore labelled as such.

**Read a save's success from the judge, never from the transport.** `delivered`
means the input landed and says nothing about whether the document changed, which
is why `save-failed` is a reserved name that `classify` cannot produce. The model
outcome is the judge's `modified`, per row.

**The comparison axis is arm-002's 16 `modified` rows**, each already carrying
"Document left open, unsaved (`c1-judge.ts:32`)". arm-003d's save rows must stay
comparable to those, which is why the vocabulary is not being changed to fuse the
transport and document layers.

## Note for the arm-003d operator (TIF-169)

**Check duplicate stalls BY HAND in any arm-003d trial run on the round-3-frozen
harness.** That harness (#327) was frozen before TIF-169, so nothing in its rows
names a duplicate send. A `Ctrl+S` that stalls and is then sent again by the
planner shows up only by comparing the `deliveries` list against the action list.
A `deliveries` entry carries `step`, `mode`, `escalated` and `outcome`, not the
key, so match each entry to `Transcript.actions` by step.

**The duplicate condition is not "two consecutive stalls".** An action counts as a
duplicate when its signature matches an earlier action whose most recent outcome
was `delivered-stalled`, so that earlier action's effect is still unconfirmed. Three
details matter when checking by hand:

- **The two sends need not be adjacent.** `save` stalls, `click` stalls, `save` is
  sent again: the second `save` is a duplicate, because the first save's effect was
  never confirmed.
- **The repeat's own outcome does not matter, unless it was refused.** A stalled
  `save` followed by a `save` that is `delivered` without a stall is still a
  duplicate: the app may have been asked to save twice. The one exception is a
  repeat that is `routing-refused`: that send never reached the app, and the trial
  stops there, so it is not a duplicate and the harness does not flag it.
- **A non-stall outcome for a signature clears it.** Once a send of that signature
  has an outcome other than `delivered-stalled`, its effect is known, and a later
  send of it is not a duplicate. A stall or clear on one signature says nothing
  about any other signature.

This is the rule `src/baseline/c1-trial.ts` implements with its `unconfirmed` set.

**TIF-169 (#330, `28a90419`) adds `cua-action-N-resent-after-stall`** to flag exactly
that case automatically. It is now merged on `main`, but it landed after the
round-3 freeze, so the frozen harness does not emit it. The flag does not change
what the arm measures, only how loudly a duplicate is reported. A run without the
flag is not invalid; it needs the manual check. A trial run on a build that
includes `28a90419` carries the flag, and the manual check remains a valid
cross-check of it.

**What the arm does NOT need to worry about:** TIF-169's other change makes
`verified` always a boolean. Before it, a `delivered` action could report no
verification flag at all. This changes how a row is *read*, not how a save is
scored: a save's success comes from the judge, never from `verified`.

**The transcript does not keep the raw response.** `Transcript` holds only
`{ actions, claims, deliveries }`. The verification flag is recorded in the row's
`deviations` as `cua-action-N-verified:<bool>`, and only when the response carried
one. On the pre-TIF-169 harness, a step whose response omitted `verified` left no
`cua-action-N-verified:` entry at all. Read a missing entry as "not reported",
never as `false`; that step's delivery outcome is still in `deliveries`.
