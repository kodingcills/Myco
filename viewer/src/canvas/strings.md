# Canvas UI string inventory (`#/canvas`)

Every visible string in the S3 Run canvas prototype, audited for directness, sentence case, and zero all-caps / monospace jargon.

## App bar
- `myco`
- `Collect Q3 prices from 12 supplier sheets` / `Collect Q3 prices from 96 supplier sheets`
- `Running` / `Verified` / `Assisted`
- Quiet menu (`Run menu` popover): `Follow active run`, `Command menu`, `Fit graph in view`, `Replay timeline`, `Shortcuts`

## Needs-you strip (one line, one primary action)
- `1 needs you` / `2 need you` / `14 need you`
- `<node name>` + reason (`wants to overwrite q3-summary.xlsx`, `failed at cp2`, `asks about merged cells in row 2`, `asks about duplicate item column`)
- Primary action: `Approve` | `Fork from cp1` | `Answer` | `Hand back`
- Overflow link: `+<N> more`

## Unified card & chips
- States: `Running`, `Hold`, `Asks`, `You`, `Failed`, `Verified`, `Queued`
- Retired failure chip: `Failed, replaced by globex·2` / `Failed, replaced by umbrella·f1`
- Queued chip subtitle: `waits for inventory` / `waits for extract` / `waits for merge`
- Sensing badges: `app-api ✓`, `a11y ✓`, `file ✓`, `ocr ~`, `pixels ~`
- Sentence-case failure causes (no all-caps error codes on cards):
  - `Worksheet was locked during cp1`
  - `Mapped “Category” instead of “Item #”`
  - `Mapped “Notes” instead of “Price”`
- Denied action marker on card: `⊘ deny`
- Hold prompt: `Overwrite` / `~/outbox/q3-summary.xlsx` — actions: `Approve`, `Reject`, `I'll do it`
- Hold after Reject: `Rejected by you` — actions: `Undo`, `Approve instead`
- Asks prompt: `Merged cells in row 2. Use row 2 or row 3 as header?` — actions: `Answer`, `Take over`
- Takeover: `You have control`, `ho-3`, `4 keys, 2 clicks` — action: `Hand back`
- Empty states: `No pinned fields`, `No actions yet`
- Concise verb + target actions: `open acme.xlsx`, `open old-prices.xlsx`, `read A3..E12`, `set C9 = 2.75`, `save workbook`, `map col B Category`, `restore cp1`, `fork from cp1`

## Focus view
- Mock desktop badge on every simulated frame (Focus & compact thumbnails): `Mock · Not evidence`
- Toolbar: `Pause` / `Resume`, `Take over ⌘⇧T` / `Hand back`, `Fork from cp1`, `Pixel`
- Pixel caption: `resolved B3 'Category' via ocr ~ 0.61, expected A3 'Item #'`
- Failure code detail (quiet small muted text inside Focus only): `Code: STALE_CELL_REF` / `Code: TARGET_MISMATCH`
- Right rail sections: `Fields`, `Actions`, `Your actions`, `Element tree`
- Input placeholder: `Inject action` + `Run`

## Bottom status bar & Demo popover
- Visible status bar: play/pause button, scrubber, `0:00 / 1:00`, `100%`, `Demo`
- Inside `Demo` popover: `Example data`, `<N> nodes · <M> live · <K> need you`, `Scenario` (`Run 1` / `Scale 100`), `Dataset` (`Demo data` / `Worst case`), `Live previews` (`On` / `Off`), `Layout: auto` / `Layout: <N> pinned`, `Reset`, `Replay`, `J / K move · Enter open · Esc back · ⌘K commands`

## Changes from round 1 & round 2 review
- Removed all-caps error codes (`STALE_CELL_REF`, `TARGET_MISMATCH`, `ORACLE_PASS`, `SKU-1042`) from cards and chrome; converted mock label to sentence case (`Mock · Not evidence`).
- Removed the `Ledger | Lane` floating picker and replaced two card variants with one unified card.
- Moved `Follow`, `Cmd+K`, and `?` out of the top bar into one quiet right menu, and reduced the needs-you strip to one line with one primary action.
- Moved `Example data`, node counts, scenario toggles, `Previews`, `Demo data / Worst case`, and keyboard hints out of the bottom bar into one quiet `Demo` popover so the bottom bar shows only playback, zoom, and `Demo`.
- Replaced `keyPress ctrl+s` and long paths in card action rows with concise verb + target labels (`save workbook`, `open acme.xlsx`, `open old-prices.xlsx` with `⊘ deny`).

## Desktop streams

- Focus and previews: `Live`, `Reconnecting`, `No desktop connected`
- Focus controls: `Take over`, `Hand back`
- In control (after `Take over`, until `Hand back`, a drop, or the grant expires): header state `You` with the hand glyph, pill `You have control`, and a still 1px focus ring on the frame
- Quick action for a live desktop: `Focus desktop`
- Demo frames: `Mock · Not evidence`

## Agent narration in Focus

- Saved runs open via `Open in Focus` and return via `Back to run`.
- The rail says `Agent narration`, followed by `The agent’s own account. Separate from run evidence.` or `Simulated agent account. Separate from run evidence.`
- Each entry shows `Step <number>`, the recorded time (or `Time unrecorded`), and any visible text. Label explicit, user-visible provider summaries `Reasoning summary`. Withhold raw thinking blocks.
- Show the recorded time as local wall-clock time without milliseconds (`7:00:02 AM`), never UTC or a log-style stamp. Keep the ISO value in the `time` element's `dateTime` and `title`.
- When a finished or saved run has no visible narration at all, show only `This agent shared no reasoning for this run.` instead of a list of steps. While the node is still running (not verified or failed), show `Nothing shared yet.` instead; never the past-tense run-level line. Otherwise show `Nothing shared for this step.` only under a step with no visible text, never under a message. Before live playback produces a step, show `Waiting for the first step.`
- Show `Back to live` after the reader scrolls away or seeks an earlier step.
