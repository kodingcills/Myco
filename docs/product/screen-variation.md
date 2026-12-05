# Screen variation: resolution, DPI scaling, theme, language (#903)

Status: spec for the first PR (non-VM, $0). Desktop-agent gap 3 of 6.

## Why

Every trial today runs on one screen: one resolution, one DPI, one theme, one language. Real
machines differ on all four, and an agent's result on one screen may not hold on another.
Nothing measured that. This spec defines the variation, binds it into the plan hash and every
row, and drafts the measurement. It runs nothing.

## The axes and levels

Level 0 of every axis is the **default**. It is the screen the Linux fleet runs today: Xvfb
`1280x800x24` (`src/parallel/linux-backend.ts`, the fleet's first numbers in
`docs/research/experiments/fleet-first-numbers-2026-11-27/`), 96 dpi, the stock light theme
and `en-US`.

| axis | levels (level 0 first) |
|---|---|
| resolution | `1280x800`, `1366x768`, `1920x1080`, `2560x1440` |
| DPI scaling (%) | `100`, `125`, `150`, `200` |
| theme | `light`, `dark`, `high-contrast` |
| language | `en-US`, `de-DE`, `ja-JP`, `ar-SA` |

Why these levels:
- resolution: a small laptop panel (1366x768), the commonest desktop panel (1920x1080) and a
  large panel (2560x1440), next to today's default;
- DPI scaling: the four Windows scaling steps the issue names;
- theme: light, dark, and high contrast, the accessibility theme that changes the most pixels;
- language: a Latin language with a different decimal separator (`de-DE`), a CJK language
  (`ja-JP`) and a right-to-left language (`ar-SA`).

Code: `src/desktops/screen-variation.ts` (`SCREEN_AXES`, `DEFAULT_SCREEN_VARIANT`).

## Which combinations run: a covering design

The full product is 4 x 4 x 3 x 4 = 192 variants. We run 16: a strength-2 covering array in
which every pair of levels of every two axes appears in at least one variant. One axis alone,
or two axes together, then always has a variant that shows its effect. Three-way effects are
not covered, and the design says so.

Construction: the orthogonal array OA(16, 4, 4, 2) over GF(4). Rows are (a, b) for a, b in
GF(4). The columns are a (resolution), b (DPI scaling), a + b (theme) and a + 2b (language).
The theme axis has 3 levels, so its level 3 is folded onto level 0 (folding keeps every pair
covered). Row (0, 0) is the default. The design is `pairwise-oa16-gf4` (`coveringDesign()`).
Resolution and DPI scaling pair exactly once each, so no row can be dropped.

| row | variant id | resolution | DPI % | theme | language |
|---|---|---|---|---|---|
| 0 | `r1280x800-s100-light-en-US` | 1280x800 | 100 | light | en-US |
| 1 | `r1280x800-s125-dark-ja-JP` | 1280x800 | 125 | dark | ja-JP |
| 2 | `r1280x800-s150-high-contrast-ar-SA` | 1280x800 | 150 | high-contrast | ar-SA |
| 3 | `r1280x800-s200-light-de-DE` | 1280x800 | 200 | light | de-DE |
| 4 | `r1366x768-s100-dark-de-DE` | 1366x768 | 100 | dark | de-DE |
| 5 | `r1366x768-s125-light-ar-SA` | 1366x768 | 125 | light | ar-SA |
| 6 | `r1366x768-s150-light-ja-JP` | 1366x768 | 150 | light | ja-JP |
| 7 | `r1366x768-s200-high-contrast-en-US` | 1366x768 | 200 | high-contrast | en-US |
| 8 | `r1920x1080-s100-high-contrast-ja-JP` | 1920x1080 | 100 | high-contrast | ja-JP |
| 9 | `r1920x1080-s125-light-en-US` | 1920x1080 | 125 | light | en-US |
| 10 | `r1920x1080-s150-light-de-DE` | 1920x1080 | 150 | light | de-DE |
| 11 | `r1920x1080-s200-dark-ar-SA` | 1920x1080 | 200 | dark | ar-SA |
| 12 | `r2560x1440-s100-light-ar-SA` | 2560x1440 | 100 | light | ar-SA |
| 13 | `r2560x1440-s125-high-contrast-de-DE` | 2560x1440 | 125 | high-contrast | de-DE |
| 14 | `r2560x1440-s150-dark-en-US` | 2560x1440 | 150 | dark | en-US |
| 15 | `r2560x1440-s200-light-ja-JP` | 2560x1440 | 200 | light | ja-JP |

`test/desktops/screen-variation.test.ts` regenerates this table from the code and checks it.

## Harness parameters per axis (Linux)

`linuxScreenParams(variant)` gives what a display-capable Linux desktop sets:

| axis | parameter |
|---|---|
| resolution | Xvfb `-screen 0 <W>x<H>x24` |
| DPI scaling | Xvfb `-dpi <D>` and the `Xft.dpi: <D>` resource, D = 96 x scale / 100 (96, 120, 144, 192) |
| theme | `GTK_THEME` = `Adwaita`, `Adwaita:dark` or `HighContrast` |
| language | `LANG`, `LC_ALL` = `<ll>_<CC>.UTF-8`, `LANGUAGE` = `<ll>_<CC>` (UI language and formatting locale together, as on a real machine) |

A backend that applies a variant applies all four. A backend that cannot says so.

## Rules

1. **Every desktop states its screen.** `DesktopSpec.screen` is required. A spec without a
   valid variant is refused (`BAD_SPEC`).
2. **No row claims a screen it did not run under.** A backend declares `appliesScreen`. The
   local-process backend has no display, so `appliesScreen` is false: it accepts only the
   default and refuses any other variant (`SCREEN_UNSUPPORTED`). The fleet refuses such a
   batch before any desktop starts.
3. **Every row records it.** `FleetOutcome.screen` is the trial's variant and
   `FleetOutcome.screenApplied` says whether the backend configured it, on every row, ran or
   not. A row with `screenApplied: false` is never evidence about screen variation.
4. **The plan binds it**, the way the pilot plan binds the trial snapshot (#770 / #777).
   `screenVariationPlan(image, taskIds)` holds the design, every variant and each variant's
   Linux parameters. `screenPlanSha256` is its sha256 over canonical JSON, so changing a level,
   the design, a parameter or the task list re-pins the hash. `fleetTrialsFromPlan` sets each
   trial's screen from the plan after the caller builds the rest, so a caller cannot choose
   the screen of a planned trial.
5. **Resume refuses a mismatch.** `checkRowsAgainstPlan` refuses, with a code only, a run
   header recorded under another plan hash (`PLAN_HASH_MISMATCH`), a row with no or an invalid
   variant (`ROW_SCREEN_MISSING`), a row whose task or variant the plan does not hold
   (`ROW_TASK_NOT_IN_PLAN`, `ROW_VARIANT_NOT_IN_PLAN`) and a cell recorded twice
   (`ROW_CELL_DUPLICATE`).
6. **Grader independence is unaffected.** The grader reads the saved document, never the
   screen. The variation modules import no gate, grader or task code, and no gate or grader
   module imports them (`test/desktops/import-boundary.test.ts`,
   `test/desktops/screen-variation.test.ts`).
7. **Harness faults stay harness faults.** A refused variant is a desktop error code on the
   row (`error`), never an agent outcome.

## What this does not do

- It does not change the R1 pilot plan, the corrections A/B plan or any Windows trial path.
  Their hashes are unchanged. The Windows VM runs one screen, and a Windows variant is a new
  trial base: queued below, not built.
- It does not build a display-capable fleet backend. Today no fleet backend applies a
  variant, so every row records `screenApplied: false` and only the default can run. That
  backend is a follow-up.
- It runs nothing live. The pre-registration draft is
  `docs/benchmark/screen-variation-prereg-draft.md`; the live-run rule applies.

## Queued VM jobs (Windows; not run, not built)

Windows variants are new trial-base variants: each needs the VM, a cold boot and disk. They
are written down here and queued. None is run in this PR. Disk figures are **estimates, not
measurements**: the repository commits no measured trial-base snapshot size (the #777
follow-up on a trial-base manifest digest applies here too). Job W0 measures before anything
is built.

| job | what | VM time (estimate) | disk (estimate) |
|---|---|---|---|
| W0 | Measure: `qemu-img info` on the trial disk, free host disk, and the delta of one throwaway settings-only snapshot on top of `trial-base-v4` (set 1920x1080, then delete it) | ~10 min (one cold reset + boot) | ~0 kept (the throwaway snapshot is deleted) |
| W1 | Language bases: install the Windows language pack and the LibreOffice UI language for `de-DE`, `ja-JP` and `ar-SA`, one snapshot each on top of `trial-base-v4` | ~45 min each, 3 jobs | 1-2 GB each, 3-6 GB total |
| W2 | The 15 non-default variants of the design as trial-base variants: set resolution, scaling (needs a sign-out), theme, on the matching language base, one snapshot each, each verified from a cold boot like `trial-base-v4` (runbook section 3.5) | ~20 min each, 15 jobs, ~5 h | 0.5-1.5 GB each (settings and boot churn), 8-23 GB total |
| W3 | Bind each variant snapshot into a plan the way #777 binds `trial-base-v4`, and record per-snapshot disk use measured in W2 | none (code) | none |

Total disk estimate for W1 and W2: about 11-29 GB on the host, against the trial disk's own
size, which W0 measures first. If W0 shows less free disk than the top of that range, W2 is
cut to the variants the Linux results flag, decided by a ruling, not here.

## Follow-ups

- A display-capable Linux fleet backend that applies `linuxScreenParams` (`appliesScreen:
  true`), with the image's locales, fonts (CJK, Arabic), themes and LibreOffice language packs.
- Repoint the draft at the imported public subset (#675) once it lands, then freeze it as a
  pre-registration.
- The Windows jobs above, in order, after W0.
