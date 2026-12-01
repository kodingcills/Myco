# S3 Run canvas UI strings

Complete inventory of user-visible strings rendered in `#/canvas` (DOM chrome, Focus view, Command menu, Quick actions, Picker, Canvas 2D `fillText`, and mock desktop frames), audited with `unslop`.

## App bar (`CanvasApp.tsx`)

- `myco`
- `Collect Q3 prices from 12 supplier sheets` (W1 run title)
- `Collect Q3 prices from 96 supplier sheets` (Scale run title)
- `Running`
- `Verified`
- `Assisted`
- `Follow`
- `Cmd+K`
- `?` (aria-label: `Canvas shortcuts`)
- `Shortcuts` (popover title)
- Shortcut descriptions: `Open command menu`, `Move between nodes`, `Open selected node`, `Return to canvas`, `Follow active run`, `Fit graph in view`, `Pin selected node or group`, `Take over or hand back`, `Switch Ledger or Lane card`, `Replay demo timeline`, `Zoom in or out`, `Show shortcuts`

## Needs-you line (`CanvasApp.tsx`, `w1-timeline.ts`)

- Count (via `Intl.PluralRules`): `1 needs you`, `2 need you`, `14 need you`
- Reasons (word for word):
  - `wants to overwrite q3-summary.xlsx`
  - `asks about merged cells in row 2`
  - `failed at cp2`
- Buttons: `Approve`, `Reject`, `I'll do it`, `Answer`, `Take over`, `Retry from cp1`, `Fork from cp1`

## Status bar (`CanvasApp.tsx`)

- `Example data`
- `<N> node` / `<N> nodes` (via `Intl.PluralRules`)
- `<N> live`
- `<N> needs you` / `<N> need you` (via `Intl.PluralRules`)
- `<N>%`
- `Layout: auto` / `Layout: <N> pinned`, `Reset`
- `Demo`, `Pause demo` / `Play demo`, `0:41 / 1:00`
- `W1`, `Scale 100`, `Previews`, `Demo data`, `Worst case`
- Key hints: `J` `K` `move`, `↵` `open`, `esc` `back`, `⌘K` `commands`

## Canvas 2D renderer (`canvas-renderer.ts`)

- Stage header: `extract`, `×12` / `×96`, `Live`, `You <N>`
- Node state words: `Queued`, `Running`, `Hold`, `Asks`, `You`, `Failed`, `Verified`
- Source badges: `app-api ✓`, `a11y ✓`, `file ✓`, `ocr ~`, `pixels ~`
- Queued chip subtitles: `waits for inventory`, `waits for extract`, `waits for merge`
- Card bodies:
  - Hold: `Overwrite`, `~/outbox/`, `q3-summary.xlsx`
  - Takeover: `You have control`, `ho-3`, `<N> key` / `<N> keys`, `<N> click` / `<N> clicks` (via `Intl.PluralRules`)
  - Lane empty state: `No actions yet`
  - Edge hover labels: `12 price rows`, `q3-summary.xlsx`
  - Recovery edge labels: `retry@cp1`, `fork@cp1`
  - Checkpoint labels: `cp1`, `cp2`

## Quick-action toolbar (`CanvasQuickToolbar.tsx`)

- Tooltips / aria-labels: `Pause` / `Resume`, `Take over` / `Hand back`, `Inject action`, `Element tree`, `Pin` / `Unpin`, `Fork from cp1`

## Focus view (`CanvasFocusView.tsx`)

- Header buttons: `Pause` / `Resume`, `Take over` `⌘⇧T`, `Hand back` (tooltip: `You fixed this step. The run will show as Assisted.`), `Fork from cp1`, `Pixel`
- Pixel caption: `resolved B3 'Category' via ocr ~ 0.61, expected A3 'Item #'`
- Rail section headings (sentence case): `Fields`, `Actions`, `Your actions`, `Element tree`
- Inline pending rows: `Set <field> to <value>?`, `Run <action>?`, `Confirm`, `Cancel`
- Empty states: `No fields yet`, `No actions yet`
- Action controls: `Inject action`, `Run`, `you`, `allow`, `hold`, `deny`, `Pin`, `Pinned`

## Command menu (`CanvasCommandMenu.tsx`)

- Placeholder: `Jump to node, zoom, or toggle view`
- Empty state: `No matching commands`
- Commands: `Zoom to Card level`, `Zoom to Group level`, `Fit all nodes in view`, `Follow run` / `Stop following run`, `Show live previews` / `Hide live previews`, `Allow moving nodes` / `Use automatic layout`, `Reset pinned positions`, `Switch to Scale 100` / `Switch to W1 (12 suppliers)`, `Switch to worst case data` / `Switch to demo data`, `Expand <group>` / `Collapse <group>`, `Open Pixel mode on extract umbrella` / `Exit Pixel mode on extract umbrella`, `Fork extract umbrella from cp1`, `Approve merge overwrite`, `Reject merge overwrite`, `Select <node>`, `Focus <node>`
- Node subtitles: `<State>, <desktopId>` (for example `Verified, d2`)

## Mock desktop frames (`mock-streams.ts`)

- Frame provenance label (all frames, detailed and thumbnail): `MOCK · NOT EVIDENCE`
- Spreadsheet headers: `A  Item #`, `B  Category`, `C  UnitPrice`, `D  AvgPrice`, `E  OverList`

## Card variant picker (`CanvasPicker.tsx`)

- `Ledger`, `Lane`, `↻` (aria-label: `Replay animation (R)`)

## Unslop changes made from PR #1088 round 1

1. Deleted `"Gate verdicts cannot be overridden. Choose a next action:"` (spec prose in chrome; unslop rule 27).
2. Deleted `"Hand back resolves as fixed-it (assisted)"` and moved explanation into `"Hand back"` button tooltip `"You fixed this step. The run will show as Assisted."` (unslop rules 27, 33).
3. Replaced `"YOU · ho-3 (agent cursor hidden)"` with `"You have control"` followed by `ho-3` (unslop rule 33).
4. Replaced `"RECORDED HUMAN ACTS (NEVER A GATE INPUT)"` with `"Your actions"` (unslop rules 17, 27).
5. Deleted `"CONTROL: AGENT · PASSIVE STREAM (1-STREAM FOCUS)"`, `"PIXEL INSPECTION · PAUSED FRAME + TARGET BOX"`, `"SEMANTIC ACTION LOG"`, and `"STEER FIELD:"` (unslop rules 17, 27, 33).
6. Replaced `"Fleet batch: 96 supplier sheets (100 nodes / 12 streams)"` with `"Collect Q3 prices from 96 supplier sheets"` (unslop rule 33).
7. Deleted Cmd+K implementation subtitles (`"280×168 structured cards"`, `"Persists moved/pinned coordinates in localStorage"`) and replaced node subtitles with `"<State>, <desktopId>"` (unslop rule 27).
8. Deleted `"class: overwrite"`, `"Next: Retry cp1 · Fork cp1 · Take over"`, `"Hold: Approve · Reject · I'll do it"`, and every middot chain (`" · "`) in status bar, card rows, and log rows (unslop rule 33).
9. Replaced raw counts with `Intl.PluralRules` (`"1 needs you"` / `"2 need you"`, `"1 key, 1 click"` / `"4 keys, 2 clicks"`, `"17 nodes"`).
