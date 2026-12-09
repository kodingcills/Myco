/**
 * Fail closed on uncertainty (M2 post-R1 item 1, ruling 2026-12-09, narrowed by the outer-loop
 * ruling of 22:4xZ; root cause #1186 comment 7564053119): the `osworld-instruction` decision,
 * version 3.
 *
 * Version 2 (`decideInstruction` in `osworld-instruction.ts`, pinned by digest in
 * pre-registration v7 with its readers and the seed diff) answers `verified` when every check
 * holds and the seed diff finds no CONTENT change outside the checked targets. Measured R1 showed
 * three false accepts that came from what version 2 does not compare: a colour word judged by a
 * hue range, a title restyled outside the checked shape, and an empty placeholder deleted by a
 * layout switch.
 *
 * Version 3 runs version 2 unchanged and then audits a `verified` answer. The answer becomes
 * `uncertain` (the gate's established non-accepting verdict: never accepted, never a refutation)
 * for exactly three reasons, each a rule code at the head of the reason ("unverified (<RULE>)"):
 *
 *  - COLOR_CLASS: a check names a colour class ("purple", "green"...) instead of an exact value,
 *    so the colour it accepts is a hue range, not a value the instruction states.
 *  - SHAPE_SET: on an Impress deck, a shape of the sealed seed (empty text shapes and placeholders
 *    included) is missing or out of z-order, a shape was added that no check permits, or slides
 *    were added or removed beyond what the checks name.
 *  - ATTRIBUTE_DIFFERS: on an Impress deck, outside what the checks name, an attribute that the
 *    sealed seed AND the saved file both set explicitly has a different value: the slide size, a
 *    slide's background, a shape's position or size, a paragraph's alignment or bullet, a run's
 *    size, bold, underline, latin or East Asian font, or colour.
 *
 * Not differences (the ruling, and round 1 B1 on #1256): a value inherited on one side and set
 * on the other; a theme colour or theme font reference on one side and a literal on the other; a
 * layout's name; what a LibreOffice save writes on its own: an inherited property made explicit,
 * positions moved by its 1/100 mm storage unit (one tolerance, BOX_TOLERANCE_EMU, 720 EMU), the
 * height of a text shape or table frame (re-measured autofit, the rows' sum), and the alignment
 * or bullet of a paragraph with no visible text (`a:buNone` written on an empty paragraph). The Writer
 * reader resolves formatting through styles and defaults, so it cannot tell an explicit value
 * from an inherited one; Writer documents get COLOR_CLASS only. Resolving inheritance (layout,
 * master, style chain) is a follow-up reader; the v7-pinned readers stay as they are.
 *
 * The audit never touches a `refuted` or `uncertain` answer, so no refusal can become an accept.
 * A `verified` answer that survives says what was compared and what was not; it never says
 * nothing differs.
 *
 * Independence: gate code only, like version 2. It reads the persisted document, the sealed seed
 * and the spec's checks; never the benchmark's task configuration or its grading
 * (test/benchmark/independence.test.ts).
 */
import type { OracleFamily, OracleOutput } from "./families.ts";
import {
  type Check,
  COLOR_CLASSES,
  decideInstruction,
  type InstructionSpec,
  osworldInstructionFamily,
  SEED_PREFIX,
  type SealedSeed,
} from "./osworld-instruction.ts";
import {
  type PptxDocument,
  type PptxParagraph,
  type PptxRun,
  type PptxShape,
  type PptxSlide,
  readPptxDocument,
} from "./pptx-document.ts";

export const FAIL_CLOSED_VERSION = "3";

export const FAIL_CLOSED_RULES = ["COLOR_CLASS", "SHAPE_SET", "ATTRIBUTE_DIFFERS"] as const;
export type FailClosedRule = (typeof FAIL_CLOSED_RULES)[number];

/** One reason the audit cannot confirm the answer: a rule code and a value-free explanation. */
export interface Finding {
  readonly rule: FailClosedRule;
  readonly why: string;
}

/** LibreOffice stores positions in 1/100 mm (360 EMU): two of those units. */
export const BOX_TOLERANCE_EMU = 720;

/** Check parameters that hold a colour (an exact hex, `A|B` alternatives, or a class name). */
export const COLOR_PARAMS: readonly string[] = ["color", "colors", "vowel", "consonant"];

const isClass = (v: unknown): boolean =>
  typeof v === "string" && (COLOR_CLASSES as readonly string[]).includes(v);

/** COLOR_CLASS: checks that judge a colour by a hue range, by number. */
export function colorClassFindings(checks: readonly Check[]): Finding[] {
  const hits: number[] = [];
  checks.forEach((c, i) => {
    for (const key of COLOR_PARAMS) {
      const v = c[key];
      if (isClass(v) || (Array.isArray(v) && v.some(isClass))) {
        hits.push(i + 1);
        return;
      }
    }
  });
  if (hits.length === 0) return [];
  return [
    {
      rule: "COLOR_CLASS",
      why: `check(s) ${hits.join(", ")} judge a colour word by a hue range; the instruction gives no exact value to check it against`,
    },
  ];
}

function dedupe(list: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  return list.filter((f) => {
    const k = `${f.rule}\u0000${f.why}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Impress decks
// ---------------------------------------------------------------------------

/** Attributes a check frees on a shape. `text` frees its text and everything about its runs. */
type ShapeAttr =
  | "box"
  | "text"
  | "align"
  | "bullet"
  | "size"
  | "bold"
  | "underline"
  | "latin"
  | "color";
const RUN_ATTRS = ["size", "bold", "underline", "latin", "eastAsian", "color"] as const;

const isTitle = (s: PptxShape) => s.placeholder === "title" || s.placeholder === "ctrTitle";
const isBody = (s: PptxShape) =>
  s.kind === "text" && (s.placeholder === "body" || s.placeholder === "obj");
/** Role class, as the seed diff normalises it (#1197 B1: ctrTitle is written as title, obj as body). */
const role = (s: PptxShape) => (isTitle(s) ? "title" : isBody(s) ? "body" : "other");
const shapeKey = (s: PptxShape) => `${s.kind}/${role(s)}`;
const nonEmpty = (s: PptxShape) => s.kind === "text" && s.text.trim() !== "";

/** Does a check's shape selector name this (saved) shape? */
function selects(sel: unknown, s: PptxShape): boolean {
  if (sel === "title") return isTitle(s);
  if (sel === "body") return isBody(s);
  if (sel === "picture") return s.kind === "picture";
  if (sel === "table") return s.kind === "table";
  if (sel === "nonTitleText") return nonEmpty(s) && !isTitle(s);
  return nonEmpty(s); // "text" and { text: n }
}

function slidesOf(sel: unknown, n: number): number[] {
  if (sel === "all") return [...Array(n).keys()];
  if (sel === "only") return n === 1 ? [0] : [];
  if (sel === "last") return n === 0 ? [] : [n - 1];
  const list = Array.isArray(sel) ? (sel as number[]) : typeof sel === "number" ? [sel] : [];
  return list.filter((i) => Number.isInteger(i) && i >= 1 && i <= n).map((i) => i - 1);
}

interface SlideFrees {
  readonly shapes: { readonly sel: (s: PptxShape) => boolean; readonly attrs: ShapeAttr[] }[];
  background: boolean;
  /** Shape kinds a check permits adding on this slide, one entry per permitted shape. */
  readonly addable: string[];
}

interface DeckFrees {
  readonly slides: Map<number, SlideFrees>;
  /** `pptx.slideSize`: the slide size, and with it every shape's position and size. */
  size: boolean;
  /** Media a `pptx.media` check without `slides` permits adding on some one slide. */
  unplacedMedia: number;
  addedSlides: number;
}

function deckFrees(checks: readonly Check[], saved: PptxDocument, n: number): DeckFrees {
  const frees: DeckFrees = { slides: new Map(), size: false, unplacedMedia: 0, addedSlides: 0 };
  const at = (i: number): SlideFrees => {
    let f = frees.slides.get(i);
    if (!f) {
      f = { shapes: [], background: false, addable: [] };
      frees.slides.set(i, f);
    }
    return f;
  };
  const shapes = (c: Check, sel: unknown, attrs: ShapeAttr[]) => {
    for (const i of slidesOf(c.slides, n))
      at(i).shapes.push({ sel: (s) => selects(sel, s), attrs });
  };
  for (const c of checks) {
    switch (c.check) {
      case "pptx.slideSize":
        frees.size = true;
        break;
      case "pptx.background":
      case "pptx.backgroundMatchesTitle":
        for (const i of slidesOf(c.slides, n)) at(i).background = true;
        break;
      case "pptx.text":
        shapes(c, c.shape, ["text"]);
        // A text check may need a text shape the slide lacks (an empty one it fills is matched).
        for (const i of slidesOf(c.slides, n)) at(i).addable.push("text");
        break;
      case "pptx.runs": {
        const attrs: ShapeAttr[] = [];
        if (c.sizePt !== undefined) attrs.push("size");
        if (c.bold !== undefined) attrs.push("bold");
        if (c.underline !== undefined) attrs.push("underline");
        if (c.font !== undefined) attrs.push("latin");
        if (c.color !== undefined) attrs.push("color");
        shapes(c, c.shape, attrs);
        break;
      }
      case "pptx.align":
        shapes(c, c.shape, ["align"]);
        break;
      case "pptx.bullets":
        shapes(c, c.shape, ["bullet"]);
        break;
      case "pptx.position":
        shapes(c, c.shape, ["box"]);
        break;
      case "pptx.pictureSize":
        shapes(c, "picture", ["box"]);
        for (const i of slidesOf(c.slides, n)) at(i).addable.push("picture");
        break;
      case "pptx.sameAs":
        shapes(c, "title", ["box", "size", "color"]);
        break;
      case "pptx.colorsTopToBottom":
        shapes(c, "text", ["color"]);
        break;
      case "pptx.table": {
        const idx =
          c.slideTitled !== undefined
            ? saved.slides.flatMap((s, i) =>
                i < n && s.shapes.some((sh) => isTitle(sh) && sh.text.trim() === c.slideTitled)
                  ? [i]
                  : [],
              )
            : slidesOf(c.slides, n);
        for (const i of idx) at(i).addable.push("table");
        break;
      }
      case "pptx.media":
        if (c.slides === undefined) frees.unplacedMedia++;
        else for (const i of slidesOf(c.slides, n)) at(i).addable.push("media");
        break;
      case "pptx.duplicatedTail":
        frees.addedSlides += c.count as number;
        break;
      default:
        break;
    }
  }
  return frees;
}

/**
 * A value the file sets as a literal of its own. Not one: undefined (inherited from the layout or
 * master), `scheme` (the reader's mark for a theme or other non-RGB colour, `a:schemeClr`), and a
 * theme font reference (`+mj-lt`, `+mn-ea`...). A save may write any of those as the literal it
 * resolves to, so a reference on one side and a literal on the other is not compared.
 */
export const isLiteral = (v: unknown): boolean =>
  v !== undefined && v !== "scheme" && !(typeof v === "string" && v.startsWith("+"));

/** Both sides set it as a literal, and the literals differ (the 22:4xZ ruling). */
const bothSetDiffer = (a: unknown, b: unknown) => isLiteral(a) && isLiteral(b) && a !== b;

/**
 * Box edges compared on a shape of this kind. A text shape's height follows its text (an autofit
 * box is re-measured when LibreOffice saves) and a table frame's height is its rows' sum (the save
 * rewrites it), so for those kinds the height is not a value the file states on its own: their
 * position and width are compared, not their height. Pictures, media and other shapes keep all four.
 */
export const boxEdges = (kind: PptxShape["kind"]): readonly ("x" | "y" | "cx" | "cy")[] =>
  kind === "text" || kind === "table" ? ["x", "y", "cx"] : ["x", "y", "cx", "cy"];

/** A paragraph's characters, each with the run it came from. */
const chars = (p: PptxParagraph) => p.runs.flatMap((r) => [...r.text].map(() => r));

/** ATTRIBUTE_DIFFERS on one matched shape pair, outside what its checks free. */
function shapeFindings(a: PptxShape, b: PptxShape, free: ReadonlySet<ShapeAttr>): Finding[] {
  const out: string[] = [];
  if (!free.has("box") && a.box && b.box)
    for (const k of boxEdges(b.kind))
      if (Math.abs(a.box[k] - b.box[k]) > BOX_TOLERANCE_EMU) {
        out.push("a shape's position or size differs from the sealed seed");
        break;
      }
  // Formatting is compared where the text is the same paragraph for paragraph; a run split
  // differently by a save is mapped character by character. Text a check changes is left out.
  const sameText =
    !free.has("text") &&
    a.paragraphs.length === b.paragraphs.length &&
    a.paragraphs.every((p, i) => p.text === b.paragraphs[i]?.text);
  if (sameText) {
    a.paragraphs.forEach((p, i) => {
      const q = b.paragraphs[i] as PptxParagraph;
      // A paragraph with no visible text shows neither its alignment nor its bullet, and a save
      // writes its own setting there (`a:buNone` on an empty paragraph): not compared.
      const visible = p.text.trim() !== "";
      if (visible && !free.has("align") && bothSetDiffer(p.align, q.align))
        out.push("a paragraph's alignment differs from the sealed seed");
      if (visible && !free.has("bullet") && bothSetDiffer(p.bullet, q.bullet))
        out.push("a paragraph's bullet differs from the sealed seed");
      const ca = chars(p);
      const cb = chars(q);
      if (ca.length !== cb.length) return;
      ca.forEach((ra: PptxRun, j) => {
        const rb = cb[j] as PptxRun;
        for (const k of RUN_ATTRS)
          if (!free.has(k as ShapeAttr) && bothSetDiffer(ra[k], rb[k]))
            out.push(`a run's ${k} differs from the sealed seed`);
      });
    });
  }
  return [...new Set(out)].map((why) => ({ rule: "ATTRIBUTE_DIFFERS", why }));
}

/**
 * Match a slide's saved shapes to the seed's in order (z-order kept), by kind and role class.
 * Returns the matched pairs and the saved shapes left over (added), or `undefined` when a seed
 * shape has no match (deleted, or moved in the z-order).
 */
function matchShapes(
  seed: readonly PptxShape[],
  saved: readonly PptxShape[],
): { pairs: [PptxShape, PptxShape][]; added: PptxShape[] } | undefined {
  const pairs: [PptxShape, PptxShape][] = [];
  const added: PptxShape[] = [];
  let i = 0;
  for (const t of saved) {
    const s = seed[i];
    if (s !== undefined && shapeKey(s) === shapeKey(t)) {
      pairs.push([s, t]);
      i++;
    } else added.push(t);
  }
  return i === seed.length ? { pairs, added } : undefined;
}

function slideFindings(
  a: PptxSlide,
  b: PptxSlide,
  frees: SlideFrees | undefined,
  media: { unplaced: number },
  boxFree: boolean,
): Finding[] {
  const out: Finding[] = [];
  if (!frees?.background && bothSetDiffer(a.background, b.background))
    out.push({
      rule: "ATTRIBUTE_DIFFERS",
      why: "the background of a slide no check names differs from the sealed seed",
    });
  const matched = matchShapes(a.shapes, b.shapes);
  if (!matched) {
    out.push({
      rule: "SHAPE_SET",
      why: "a shape of the sealed seed (empty text shapes and placeholders included) is missing or out of order",
    });
    return out;
  }
  const addable = [...(frees?.addable ?? [])];
  for (const t of matched.added) {
    const k = addable.indexOf(t.kind);
    if (k >= 0) addable.splice(k, 1);
    else if (t.kind === "media" && media.unplaced > 0) media.unplaced--;
    else {
      out.push({ rule: "SHAPE_SET", why: "a shape was added that no check permits" });
      break;
    }
  }
  for (const [s, t] of matched.pairs) {
    const attrs = new Set<ShapeAttr>(
      (frees?.shapes ?? []).filter((f) => f.sel(t)).flatMap((f) => f.attrs),
    );
    if (boxFree) attrs.add("box");
    out.push(...shapeFindings(s, t, attrs));
  }
  return out;
}

/** The deck audit: SHAPE_SET and ATTRIBUTE_DIFFERS outside what the checks name. */
export function pptxAudit(
  seed: PptxDocument,
  saved: PptxDocument,
  checks: readonly Check[],
): Finding[] {
  const n = seed.slides.length;
  const frees = deckFrees(checks, saved, n);
  const out: Finding[] = [];
  if (!frees.size && (seed.width !== saved.width || seed.height !== saved.height))
    out.push({ rule: "ATTRIBUTE_DIFFERS", why: "the slide size differs from the sealed seed" });
  if (saved.slides.length !== n + frees.addedSlides)
    out.push({
      rule: "SHAPE_SET",
      why: "slides were added or removed beyond what the checks name",
    });
  const media = { unplaced: frees.unplacedMedia };
  for (let i = 0; i < n; i++) {
    const b = saved.slides[i];
    if (b)
      out.push(
        ...slideFindings(seed.slides[i] as PptxSlide, b, frees.slides.get(i), media, frees.size),
      );
  }
  // Duplicated slides: each added slide against the seed slide it duplicates, nothing freed.
  for (let j = 0; j < frees.addedSlides; j++) {
    const a = seed.slides[n - frees.addedSlides + j];
    const b = saved.slides[n + j];
    if (a && b) out.push(...slideFindings(a, b, undefined, { unplaced: 0 }, frees.size));
  }
  return dedupe(out);
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

const pptxScope = (geometryFreed: boolean) =>
  `outside the checks, compared with the sealed seed: shape count and z-order (empty shapes and placeholders included), and the slide size, slide backgrounds, ${geometryFreed ? "" : "shape position and width (and height for pictures and other non-text shapes), "}paragraph alignment and bullets on paragraphs with text, and run size, bold, underline, fonts and colour where both files set them as literals; not compared: ${geometryFreed ? "shape geometry (the slide-size check rescales it), " : "text shape and table frame heights, "}values either file inherits or takes from the theme, layouts, transitions, italic, strikethrough, table-cell formatting and anything else the pptx reader does not read`;
const DOCX_SCOPE =
  "formatting outside the checks is not compared with the sealed seed (the docx reader resolves styles, so it cannot tell a set value from an inherited one)";

/** Audit a version 2 answer. Only a `verified` answer is ever changed, and only to `uncertain`. */
export function failClosed(
  bytes: Uint8Array,
  spec: InstructionSpec,
  seal: SealedSeed | undefined,
  base: OracleOutput,
): OracleOutput {
  if (base.status !== "verified") return base;
  const checks = spec.checks ?? [];
  const findings: Finding[] = [...colorClassFindings(checks)];
  let scope: string | undefined;
  if (spec.reader === "pptx" && seal !== undefined) {
    // Version 2 read both files with the same reader before answering verified; a throw here is
    // an oracle error, which the gate answers uncertain.
    findings.push(...pptxAudit(readPptxDocument(seal.bytes), readPptxDocument(bytes), checks));
    scope = pptxScope(checks.some((c) => c.check === "pptx.slideSize"));
  } else if (spec.reader === "docx" && seal !== undefined) {
    scope = DOCX_SCOPE;
  }
  if (findings.length > 0)
    return {
      status: "uncertain",
      reasons: dedupe(findings).map((x) => `unverified (${x.rule}): ${x.why}`),
    };
  return {
    status: "verified",
    reasons: [
      `all ${checks.length} check(s) hold in the persisted ${spec.reader} state${scope ? `; ${scope}` : ""}`,
    ],
  };
}

/** The version 3 decision: version 2, then the fail-closed audit of a `verified` answer. */
export function decideInstructionFailClosed(
  bytes: Uint8Array,
  spec: InstructionSpec,
  seal?: SealedSeed,
): OracleOutput {
  return failClosed(bytes, spec, seal, decideInstruction(bytes, spec, seal));
}

/**
 * The live family: version 2's spec and state-file rules, version 3's decision. Version 2's
 * `decide` builds the seal from the gate's inputs; the audit gets the same seal from them.
 */
export const osworldInstructionFailClosedFamily: OracleFamily = {
  ...osworldInstructionFamily,
  version: FAIL_CLOSED_VERSION,
  decide(bytes, raw, ref, inputs) {
    const spec = raw as InstructionSpec;
    const base = osworldInstructionFamily.decide(bytes, spec, ref, inputs);
    if (spec.seed === undefined) return failClosed(bytes, spec, undefined, base);
    const sealed = inputs?.states?.get(spec.seed);
    const stateFile = ref.slice(ref.indexOf("/") + 1);
    const seal: SealedSeed | undefined =
      sealed === undefined
        ? undefined
        : {
            bytes: sealed,
            inPlace: spec.seed === `${SEED_PREFIX}${stateFile.slice("osworld/".length)}`,
          };
    return failClosed(bytes, spec, seal, base);
  },
};
