/**
 * Clip export (spec #589 §2.6, build PR B5): the mock preview. A GIF of a chosen frame span of
 * one run, with the verdict band and the MOCK watermark burned into every frame, and no
 * sidecar or digest: a mock preview is never evidence, and `myco clip verify` refuses it
 * (CLIP_NO_SIDECAR).
 *
 * The watermark is not optional: this function has no parameter that turns it off. A real,
 * verified run is exported by the evidence path (build PR B6, receipt-bound), never here.
 *
 * Inputs are already read-only: frames come from a `FrameSource` and pass the watch view's
 * redaction (`servableFrame`: a PNG is rebuilt from its pixels and scanned; an SVG is served
 * only when this process drew it) before they are decoded, and a frame this process did not
 * draw must then pass the OCR backstop (`OcrBackstop`; none in B5, so it is refused: NB9, #839).
 * Pins come from the replay join only.
 * The band shows exactly what the scrubber shows: a decision is drawn from the frame it is
 * pinned to, and a line after the last capture (pinned to the last frame, which no later
 * capture's `logAfter` closes) is never drawn (verdict #721, notes for B2). Pure; renders in
 * memory and writes nothing.
 */
import type { IdentityGuard } from "../../proof/identity.ts";
import type { Frame } from "../frames.ts";
import { servableFrame } from "../sanitize-frame.ts";
import type { JoinedDecision, TimelineJoin } from "../timeline.ts";
import {
  BAND_H,
  type BandFields,
  bandIds,
  composeFrame,
  endCard,
  MIN_CONTENT_H,
  MIN_FRAME_WIDTH,
  PALETTE,
  quantizeScaled,
  watermarkMask,
} from "./band.ts";
import { GifWriter } from "./gif.ts";
import { decodeSanitizedPng, type Rgba } from "./png-decode.ts";
import { rasterizeRenderedSvg } from "./svg-raster.ts";

/** The closed clip codes (§1.1). A code used here is a member of exactly this enum. */
export const CLIP_CODES = [
  "CLIP_NO_SIDECAR",
  "CLIP_SCHEMA",
  "CLIP_DIGEST",
  "CLIP_FILE",
  "CLIP_FRAMES",
  "CLIP_BAND",
  "CLIP_LOG_LINE",
  "CLIP_LOG_PREFIX",
  "CLIP_LOG_BINDING",
  "CLIP_DECISION",
  "CLIP_LOG_ONLY",
  "CLIP_SEAL",
  "CLIP_MOCK",
  "CLIP_EVIDENCE",
  "CLIP_TIMELINE",
  "CLIP_CLAIM",
  "CLIP_RUN_RECORD",
  "CLIP_RECOMPUTE",
  "CLIP_SOURCE",
  "CLIP_OCR_HIT",
  "CLIP_OCR_UNAVAILABLE",
  "CLIP_BUDGET",
  "CLIP_FRAME_REFUSED",
] as const;
export type ClipCode = (typeof CLIP_CODES)[number];

/**
 * The postable budget (§2.9): at most 125 span frames plus the end card (<= 150 frames), at
 * least 10 cs a frame (<= 10 fps), at most 15 s in all with a 2.5 s end card, 720 px wide by
 * default and 960 px at most, and at most 5 MiB of GIF. The least width and content height are
 * the band's and the end card's (`MIN_FRAME_WIDTH`, 462 px; `MIN_CONTENT_H`, 58 px): below
 * them a fixed line would not fit whole, so the clip is refused rather than cut.
 */
export const CLIP_BUDGET = {
  maxBytes: 5 * 1024 * 1024,
  maxSpanFrames: 125,
  maxTotalCs: 1500,
  endCardCs: 250,
  minDelayCs: 10,
  maxDelayCs: 50,
  defaultWidth: 720,
  minWidth: MIN_FRAME_WIDTH,
  maxWidth: 960,
  minContentHeight: MIN_CONTENT_H,
  maxContentHeight: 1080,
} as const;

/**
 * The OCR backstop (§2.7): "every exported frame whose source provenance is `file` is OCR'd at
 * export time", and the export refuses when it recognises a configured identity string or a
 * generic identity shape. The engine is build PR B6's (spec open question 1). B5 has none, and
 * neither `myco clip export` nor the watch server passes one, so a recorded screenshot is
 * refused (CLIP_OCR_UNAVAILABLE), never exported unscanned (verdict #714 NB9, confirmed by the
 * lead; the unlock is #839). Only a frame this process drew (the demo's rendered SVG) needs no
 * scan. Anything but "clean" refuses (CLIP_OCR_HIT).
 */
export type OcrBackstop = (pixels: Rgba) => "clean" | "hit";

export interface MockPreviewInput {
  readonly runId: string;
  readonly taskId: string;
  /** Inclusive frame ordinals of the span. */
  readonly from: number;
  readonly to: number;
  /** The run's replay join (spec §2.2). An invalid join refuses the clip. */
  readonly join: TimelineJoin;
  /** Raw frame `index` from the run's frame source. */
  readonly frame: (index: number) => Frame | null;
  /** The watch view's host needles for the frame backstop (`hostNeedles()`). */
  readonly needles: readonly string[];
  /** The identity guard ids are checked with (`guardWithHost`). */
  readonly guard: IdentityGuard;
  /** The OCR engine every frame not drawn by this process must pass; absent in B5 (above). */
  readonly ocr?: OcrBackstop;
  readonly width?: number;
  /**
   * True once the render must stop (the watch server's 30 s render cap, §2.8). Checked before
   * every frame; a render that runs out refuses with CLIP_BUDGET and returns nothing.
   */
  readonly expired?: () => boolean;
}

export type MockPreview =
  | {
      readonly ok: true;
      readonly gif: Buffer;
      /** Machine mark: a mock preview is always mock. */
      readonly mock: true;
      readonly frames: number;
      readonly width: number;
      readonly height: number;
      readonly delaysCs: readonly number[];
    }
  | { readonly ok: false; readonly code: ClipCode };

const refuse = (code: ClipCode): MockPreview => ({ ok: false, code });

/** The latest decision pinned at or before frame `f`, among the anchored ones. */
function decisionAt(decisions: readonly JoinedDecision[], f: number): JoinedDecision | null {
  let latest: JoinedDecision | null = null;
  for (const d of decisions) if (d.frame !== null && d.frame <= f) latest = d;
  return latest;
}

/**
 * One frame's pixels after the watch view's redaction and, for a frame this process did not
 * draw, the OCR backstop; or the code that refuses it.
 */
function decodeFrame(
  raw: Frame | null,
  needles: readonly string[],
  ocr: OcrBackstop | undefined,
): Rgba | ClipCode {
  if (raw === null) return "CLIP_FRAME_REFUSED";
  const served = servableFrame(raw, needles);
  if (served === null) return "CLIP_FRAME_REFUSED";
  const drawnHere = served.contentType === "image/svg+xml" && served.provenance === "rendered";
  let rgba: Rgba | null = null;
  if (served.contentType === "image/png") rgba = decodeSanitizedPng(served.bytes);
  else if (drawnHere) rgba = rasterizeRenderedSvg(served.bytes);
  if (rgba === null) return "CLIP_FRAME_REFUSED";
  // §2.7: a frame this process did not draw (a recorded screenshot, provenance `file`) is
  // exported only after the OCR backstop finds nothing; with no engine it is refused.
  if (!drawnHere) {
    if (ocr === undefined) return "CLIP_OCR_UNAVAILABLE";
    if (ocr(rgba) !== "clean") return "CLIP_OCR_HIT";
  }
  return rgba;
}

/**
 * The render, one output frame per step: each step decodes, composes and encodes one frame, so
 * at most one source frame and one output frame are held, and the writer stops at the first
 * frame over the byte cap. The generator's return value is the result.
 */
function* renderSteps(input: MockPreviewInput): Generator<void, MockPreview, void> {
  try {
    const { join, from, to } = input;
    if (!join.joined) return refuse("CLIP_TIMELINE");
    // A decision before the first frame has no frame to stand on: refuse rather than guess.
    if (join.decisions.some((d) => d.frame === null)) return refuse("CLIP_TIMELINE");
    const total = join.frames.length;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from)
      return refuse("CLIP_FRAMES");
    if (to >= total) return refuse("CLIP_FRAMES");
    const span = to - from + 1;
    const width = input.width ?? CLIP_BUDGET.defaultWidth;
    if (
      span > CLIP_BUDGET.maxSpanFrames ||
      !Number.isSafeInteger(width) ||
      width < CLIP_BUDGET.minWidth ||
      width > CLIP_BUDGET.maxWidth
    )
      return refuse("CLIP_BUDGET");
    // Band line 1 must fit whole on every frame (a long id is drawn in its H- form), or refuse.
    const ids = bandIds(input.runId, input.taskId, total, width, input.guard);
    if (ids === null) return refuse("CLIP_BUDGET");
    // Lines after the last capture are not anchored by any frame: never drawn (see header).
    const lastFrame = join.frames.at(-1)?.frame ?? null;
    const anchored = join.decisions.filter((d) => d.frame !== lastFrame);
    const expired = input.expired ?? (() => false);
    if (expired()) return refuse("CLIP_BUDGET");
    const first = decodeFrame(input.frame(from), input.needles, input.ocr);
    if (typeof first === "string") return refuse(first);
    const contentH = Math.max(1, Math.round((width * first.height) / first.width));
    if (contentH < CLIP_BUDGET.minContentHeight || contentH > CLIP_BUDGET.maxContentHeight)
      return refuse("CLIP_BUDGET");
    const delay = Math.max(
      CLIP_BUDGET.minDelayCs,
      Math.min(
        CLIP_BUDGET.maxDelayCs,
        Math.floor((CLIP_BUDGET.maxTotalCs - CLIP_BUDGET.endCardCs) / span),
      ),
    );
    if (span * delay + CLIP_BUDGET.endCardCs > CLIP_BUDGET.maxTotalCs) return refuse("CLIP_BUDGET");
    const { run, task } = ids;
    const mask = watermarkMask(width, contentH);
    const height = contentH + BAND_H;
    const writer = new GifWriter(width, height, PALETTE, CLIP_BUDGET.maxBytes);
    const delaysCs: number[] = [];
    let last: BandFields | null = null;
    for (let f = from; f <= to; f += 1) {
      if (f > from) {
        yield;
        if (expired()) return refuse("CLIP_BUDGET");
      }
      const rgba = f === from ? first : decodeFrame(input.frame(f), input.needles, input.ocr);
      if (typeof rgba === "string") return refuse(rgba);
      const d = decisionAt(anchored, f);
      const fields: BandFields = {
        run,
        task,
        frame: f,
        frames: total,
        decision:
          d === null ? null : { call: d.call, verdict: d.verdict, reasonCodes: [...d.reasonCodes] },
      };
      last = fields;
      const pixels = composeFrame(
        quantizeScaled(rgba, width, contentH),
        width,
        contentH,
        mask,
        fields,
      );
      if (!writer.add({ pixels, delayCs: delay })) return refuse("CLIP_BUDGET");
      delaysCs.push(delay);
    }
    if (last === null) return refuse("CLIP_FRAMES");
    yield;
    if (expired()) return refuse("CLIP_BUDGET");
    const card = endCard(width, contentH, mask, last);
    if (!writer.add({ pixels: card, delayCs: CLIP_BUDGET.endCardCs })) return refuse("CLIP_BUDGET");
    delaysCs.push(CLIP_BUDGET.endCardCs);
    const gif = writer.finish();
    return { ok: true, gif, mock: true, frames: delaysCs.length, width, height, delaysCs };
  } catch {
    // A character outside the band font (RenderRefused) or any render failure: refuse.
    return refuse("CLIP_FRAME_REFUSED");
  }
}

/** Render the mock preview in one go, or refuse with a code. Total: never throws. */
export function exportMockPreview(input: MockPreviewInput): MockPreview {
  const steps = renderSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * The same render, yielding to the event loop between frames, so the watch server keeps
 * answering (and refusing a second clip with 503) while one renders. Same bytes as
 * `exportMockPreview` for the same input. Total: never rejects.
 */
export async function exportMockPreviewAsync(input: MockPreviewInput): Promise<MockPreview> {
  const steps = renderSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
