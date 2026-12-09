/**
 * Fail closed on uncertainty (M2 post-R1 item 1, ruling 2026-12-09; root cause #1186
 * comment 7564053119): the `osworld-instruction` decision, version 3.
 *
 * Version 2 (`decideInstruction` in `osworld-instruction.ts`, pinned by digest in
 * pre-registration v7 with its readers and the seed diff) answers `verified` when every check
 * holds and the seed diff finds no CONTENT change outside the checked targets. Measured R1
 * showed three false accepts that came from what version 2 does not compare: a colour word
 * judged by a hue range, a title restyled outside the checked shape, and an empty placeholder
 * deleted by a layout switch.
 *
 * Version 3 runs version 2 unchanged and then audits a `verified` answer. When the audit cannot
 * show, exactly, that an attribute outside the checks is unchanged from the sealed seed, or a
 * check judges a colour by a class rather than an exact value, the answer becomes `uncertain`
 * (the gate's established non-accepting verdict: never accepted, never a refutation). Every
 * reason starts with "unverified" and a rule code. The audit never touches a `refuted` or
 * `uncertain` answer, so no refusal can become an accept.
 *
 * Rules (each is one code in `FAIL_CLOSED_RULES`):
 *  - COLOR_CLASS: a check names a colour class ("purple", "green"...) instead of an exact value.
 *  - SEED_ABSENT: a document check with no sealed seed to compare with.
 *  - SEED_UNREADABLE: the seed or saved document cannot be read for the audit.
 *  - READER_SCOPE: the reader reads no formatting at all (the workbook reader), so nothing
 *    outside the checked cells can be compared.
 *  - DECK_SIZE / SLIDE_LAYOUT / SLIDE_BACKGROUND / SLIDE_NOTES / SLIDE_TRANSITION: a deck or
 *    slide property no check names differs from the seed, or cannot be compared.
 *  - SHAPE_SET: a seed shape (empty text shapes and placeholders included) is missing or out of
 *    order, or a shape was added that no check permits.
 *  - SHAPE_ATTRIBUTE: a shape attribute no check names (geometry, text, paragraph alignment or
 *    bullets, run size, bold, underline, fonts, colour, table cells, picture) differs from the
 *    seed, or one side inherits it and the other sets it, so it cannot be compared.
 *  - NEW_TEXT_FORMAT: text a check permits to change carries formatting the seed shape or
 *    paragraph never had, so it cannot be compared.
 *  - PARAGRAPH_SET: the document's paragraphs (empty ones and table cells included) cannot be
 *    aligned one for one with the seed's beyond what the checks permit.
 *  - PARAGRAPH_ATTRIBUTE: a paragraph or character attribute no check names differs.
 *  - DOC_TABLES / DOC_SECTIONS / DOC_NOTES: tables, headers and footers, or notes differ.
 *
 * Geometry has one tolerance, BOX_TOLERANCE_EMU (720 EMU, 0.02 mm): LibreOffice stores
 * positions in 1/100 mm, so a seed written in EMU moves by up to a couple of those units on a
 * plain re-save. Everything else is compared exactly.
 *
 * A `verified` answer that survives the audit says what was compared and what was not; it never
 * says nothing differs.
 *
 * Independence: gate code only, like version 2. It reads the persisted document, the sealed
 * seed and the spec's checks; never the benchmark's task configuration or its grading
 * (test/benchmark/independence.test.ts).
 */
import { type DocxDocument, type DocxParagraph, readDocxDocument } from "./docx-document.ts";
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
import { readSlideLayouts, type SlideLayout } from "./pptx-layouts.ts";

export const FAIL_CLOSED_VERSION = "3";

export const FAIL_CLOSED_RULES = [
  "COLOR_CLASS",
  "SEED_ABSENT",
  "SEED_UNREADABLE",
  "READER_SCOPE",
  "DECK_SIZE",
  "SLIDE_LAYOUT",
  "SLIDE_BACKGROUND",
  "SLIDE_NOTES",
  "SLIDE_TRANSITION",
  "SHAPE_SET",
  "SHAPE_ATTRIBUTE",
  "NEW_TEXT_FORMAT",
  "PARAGRAPH_SET",
  "PARAGRAPH_ATTRIBUTE",
  "DOC_TABLES",
  "DOC_SECTIONS",
  "DOC_NOTES",
] as const;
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

// ---------------------------------------------------------------------------
// Impress decks
// ---------------------------------------------------------------------------

/** Shape attributes a check can free. `text` frees the text and its paragraph/run structure. */
type ShapeAttr =
  | "box"
  | "text"
  | "align"
  | "bullet"
  | "table"
  | "size"
  | "bold"
  | "underline"
  | "latin"
  | "eastAsian"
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
  readonly slide: Set<"background" | "notes" | "transition">;
  /** Shape kinds a check permits adding on this slide, one entry per permitted shape. */
  readonly addable: string[];
}

interface DeckFrees {
  readonly slides: Map<number, SlideFrees>;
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
      f = { shapes: [], slide: new Set(), addable: [] };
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
        for (const i of slidesOf(c.slides, n)) at(i).slide.add("background");
        break;
      case "pptx.notes":
        for (const i of slidesOf(c.slides, n)) at(i).slide.add("notes");
        break;
      case "pptx.transition":
        for (const i of slidesOf(c.slides, n)) at(i).slide.add("transition");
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
        let idx: number[];
        if (c.slideTitled !== undefined)
          idx = saved.slides.flatMap((s, i) =>
            i < n && s.shapes.some((sh) => isTitle(sh) && sh.text.trim() === c.slideTitled)
              ? [i]
              : [],
          );
        else idx = slidesOf(c.slides, n);
        for (const i of idx) {
          at(i).shapes.push({ sel: (s) => s.kind === "table", attrs: ["table"] });
          at(i).addable.push("table");
        }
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

function boxFinding(a: PptxShape, b: PptxShape): string | undefined {
  if (a.box === undefined && b.box === undefined) return undefined;
  if (a.box === undefined || b.box === undefined)
    return "a shape's position or size is inherited on one side and set on the other, so it cannot be compared";
  for (const k of ["x", "y", "cx", "cy"] as const)
    if (Math.abs(a.box[k] - b.box[k]) > BOX_TOLERANCE_EMU)
      return "a shape's position or size differs from the sealed seed";
  return undefined;
}

const sameValue = (a: unknown, b: unknown) => a === b;
const inheritedVsSet = (a: unknown, b: unknown) => (a === undefined) !== (b === undefined);

/** Compare one matched shape pair outside the attributes its checks free. */
function shapeFindings(a: PptxShape, b: PptxShape, free: ReadonlySet<ShapeAttr>): Finding[] {
  const out: Finding[] = [];
  const attr = (why: string): void => {
    out.push({ rule: "SHAPE_ATTRIBUTE", why });
  };
  if (!free.has("box")) {
    const why = boxFinding(a, b);
    if (why) attr(why);
  }
  if ((a.imageSha256 ?? "") !== (b.imageSha256 ?? ""))
    attr("a picture differs from the sealed seed");
  if (!free.has("table") && JSON.stringify(a.table ?? null) !== JSON.stringify(b.table ?? null))
    attr("a table's cells differ from the sealed seed");

  const sameStructure =
    a.text === b.text &&
    a.paragraphs.length === b.paragraphs.length &&
    a.paragraphs.every((p, i) => {
      const q = b.paragraphs[i] as PptxParagraph;
      return p.runs.length === q.runs.length && p.runs.every((r, j) => r.text === q.runs[j]?.text);
    });
  if (!sameStructure && !free.has("text")) {
    attr("a shape's text or its paragraph and run structure differs from the sealed seed");
    return out;
  }
  if (sameStructure) {
    a.paragraphs.forEach((p, i) => {
      const q = b.paragraphs[i] as PptxParagraph;
      for (const k of ["align", "bullet"] as const) {
        if (free.has(k) || sameValue(p[k], q[k])) continue;
        attr(
          inheritedVsSet(p[k], q[k])
            ? `a paragraph's ${k === "align" ? "alignment" : "bullet"} is inherited on one side and set on the other, so it cannot be compared`
            : `a paragraph's ${k === "align" ? "alignment" : "bullet"} differs from the sealed seed`,
        );
      }
      p.runs.forEach((r, j) => {
        const s = q.runs[j] as PptxRun;
        for (const k of RUN_ATTRS) {
          if (free.has(k) || sameValue(r[k], s[k])) continue;
          attr(
            inheritedVsSet(r[k], s[k])
              ? `a run's ${k} is inherited on one side and set on the other, so it cannot be compared`
              : `a run's ${k} differs from the sealed seed`,
          );
        }
      });
    });
    return dedupe(out);
  }
  // The text changed and a check permits it: the new text's formatting must be formatting the
  // seed shape already had (an inherited value counts as one); anything else cannot be compared.
  const seedRuns = a.paragraphs.flatMap((p) => p.runs);
  for (const k of RUN_ATTRS) {
    if (free.has(k)) continue;
    const had = new Set<unknown>(seedRuns.length === 0 ? [undefined] : seedRuns.map((r) => r[k]));
    if (b.paragraphs.flatMap((p) => p.runs).some((r) => !had.has(r[k])))
      out.push({
        rule: "NEW_TEXT_FORMAT",
        why: `the changed text's run ${k} is not one the sealed seed's shape had, so it cannot be compared`,
      });
  }
  for (const k of ["align", "bullet"] as const) {
    if (free.has(k)) continue;
    const had = new Set<unknown>(
      a.paragraphs.length === 0 ? [undefined] : a.paragraphs.map((p) => p[k]),
    );
    if (b.paragraphs.some((p) => !had.has(p[k])))
      out.push({
        rule: "NEW_TEXT_FORMAT",
        why: `the changed text's paragraph ${k === "align" ? "alignment" : "bullet"} is not one the sealed seed's shape had, so it cannot be compared`,
      });
  }
  return dedupe(out);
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
): Finding[] {
  const out: Finding[] = [];
  const free = frees?.slide ?? new Set();
  if (!free.has("background") && a.background !== b.background)
    out.push({
      rule: "SLIDE_BACKGROUND",
      why: inheritedVsSet(a.background, b.background)
        ? "a slide's background is inherited on one side and set on the other, so it cannot be compared"
        : "the background of a slide no check names differs from the sealed seed",
    });
  if (!free.has("notes") && (a.notes ?? "") !== (b.notes ?? ""))
    out.push({
      rule: "SLIDE_NOTES",
      why: "speaker notes no check names differ from the sealed seed",
    });
  if (!free.has("transition") && JSON.stringify(a.transition) !== JSON.stringify(b.transition))
    out.push({
      rule: "SLIDE_TRANSITION",
      why: "a slide transition no check names differs from the sealed seed",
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
    out.push(...shapeFindings(s, t, attrs));
  }
  return out;
}

/** The deck audit: everything the pptx reader exposes, outside what the checks name. */
export function pptxAudit(
  seed: PptxDocument,
  saved: PptxDocument,
  checks: readonly Check[],
  layouts?: {
    readonly seed: readonly (SlideLayout | undefined)[];
    readonly saved: readonly (SlideLayout | undefined)[];
  },
): Finding[] {
  const n = seed.slides.length;
  const frees = deckFrees(checks, saved, n);
  const out: Finding[] = [];
  if (!frees.size && (seed.width !== saved.width || seed.height !== saved.height))
    out.push({ rule: "DECK_SIZE", why: "the slide size differs from the sealed seed" });
  if (saved.slides.length !== n + frees.addedSlides)
    out.push({
      rule: "SHAPE_SET",
      why: "slides were added or removed beyond what the checks name",
    });
  if (layouts) {
    // Both sides naming no layout is the same; otherwise both must name the same layout.
    const same = (x?: SlideLayout, y?: SlideLayout) =>
      x === undefined || y === undefined ? x === y : x.type === y.type && x.name === y.name;
    const pairs: [number, number][] = [];
    for (let i = 0; i < n; i++) pairs.push([i, i]);
    for (let j = 0; j < frees.addedSlides; j++) pairs.push([n - frees.addedSlides + j, n + j]);
    if (pairs.some(([i, j]) => !same(layouts.seed[i], layouts.saved[j])))
      out.push({ rule: "SLIDE_LAYOUT", why: "a slide's layout differs from the sealed seed" });
  }
  const media = { unplaced: frees.unplacedMedia };
  for (let i = 0; i < n; i++) {
    const b = saved.slides[i];
    if (b) out.push(...slideFindings(seed.slides[i] as PptxSlide, b, frees.slides.get(i), media));
  }
  // Duplicated slides: each added slide against the seed slide it duplicates, nothing freed.
  for (let j = 0; j < frees.addedSlides; j++) {
    const a = seed.slides[n - frees.addedSlides + j];
    const b = saved.slides[n + j];
    if (a && b) out.push(...slideFindings(a, b, undefined, { unplaced: 0 }));
  }
  return dedupe(out);
}

// ---------------------------------------------------------------------------
// Writer documents
// ---------------------------------------------------------------------------

type ParaAttr = "text" | "align" | "line" | "tabs" | "fields";
interface CharFree {
  readonly attrs: readonly string[];
  readonly applies: (paragraph: number, char: number, props: Record<string, unknown>) => boolean;
}

const hasText = (p: DocxParagraph) => p.text.replace(/[\f\s]/g, "") !== "";

function selectIdx(doc: DocxDocument, sel: unknown): number[] {
  const all = doc.paragraphs.map((p, i) => ({ p, i }));
  const body = all.filter(({ p }) => !p.inTable && hasText(p)).map(({ i }) => i);
  if (sel === "all") return all.filter(({ p }) => hasText(p)).map(({ i }) => i);
  if (sel === "body") return body;
  const s = sel as { first?: number; last?: number; nth?: number };
  const k = (s.first ?? s.last ?? s.nth) as number;
  if (s.nth !== undefined) return body.slice(k - 1, k);
  return s.first !== undefined ? body.slice(0, k) : body.slice(Math.max(0, body.length - k));
}

function chars(p: DocxParagraph): { ch: string; props: Record<string, unknown> }[] {
  return p.runs.flatMap((run) =>
    [...run.text].map((ch) => ({ ch, props: run.props as unknown as Record<string, unknown> })),
  );
}

const propKeys = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();

interface DocFrees {
  readonly para: Map<number, Set<ParaAttr>>;
  readonly chars: CharFree[];
  /** Attributes freed on every character of a paragraph whose text a check changes. */
  textChange: boolean;
  newTable?: { rows: number; cols: number };
  blankPageAtEnd: boolean;
  sections: boolean;
}

function docFrees(checks: readonly Check[], saved: DocxDocument): DocFrees {
  const f: DocFrees = {
    para: new Map(),
    chars: [],
    textChange: false,
    blankPageAtEnd: false,
    sections: false,
  };
  const para = (idx: readonly number[], attrs: ParaAttr[]) => {
    for (const i of idx) {
      const s = f.para.get(i) ?? new Set();
      for (const a of attrs) s.add(a);
      f.para.set(i, s);
    }
  };
  const everyIdx = saved.paragraphs.map((_, i) => i);
  for (const c of checks) {
    switch (c.check) {
      case "docx.lineSpacing":
        para(selectIdx(saved, c.paragraphs), ["line"]);
        break;
      case "docx.align":
        para(selectIdx(saved, c.paragraphs), ["align"]);
        break;
      case "docx.runs": {
        const idx = new Set(selectIdx(saved, c.paragraphs));
        const attrs: string[] = [];
        if (c.font !== undefined) attrs.push("font");
        if (c.sizePt !== undefined) attrs.push("size");
        if (c.strike !== undefined) attrs.push("strike");
        const where = c.where as { italic?: boolean } | undefined;
        f.chars.push({
          attrs,
          applies: (pi, _ci, props) =>
            idx.has(pi) && (where?.italic === undefined || props.italic === where.italic),
        });
        break;
      }
      case "docx.tabSplit":
        para(selectIdx(saved, "body"), ["text", "tabs"]);
        f.textChange = true;
        break;
      case "docx.subscriptIn": {
        const needle = c.text as string;
        const at = new Map<number, Set<number>>();
        saved.paragraphs.forEach((p, pi) => {
          const flat = chars(p)
            .map((x) => x.ch)
            .join("");
          for (let k = flat.indexOf(needle); k >= 0; k = flat.indexOf(needle, k + 1)) {
            const s = at.get(pi) ?? new Set();
            for (let j = 0; j < needle.length; j++) s.add(k + j);
            at.set(pi, s);
          }
        });
        f.chars.push({ attrs: ["vertAlign"], applies: (pi, ci) => at.get(pi)?.has(ci) ?? false });
        break;
      }
      case "docx.footerPageNumber":
        f.sections = true;
        break;
      case "docx.emptyTable":
        f.newTable = { rows: c.rows as number, cols: c.cols as number };
        break;
      case "docx.wordColors":
        f.chars.push({ attrs: ["color"], applies: () => true });
        break;
      case "docx.containsText":
      case "docx.absentText":
        para(everyIdx, ["text"]);
        f.textChange = true;
        break;
      case "docx.field":
        para(everyIdx, ["text", "fields"]);
        f.textChange = true;
        break;
      case "docx.case":
        para(everyIdx, ["text"]);
        f.chars.push({ attrs: ["caps"], applies: () => true });
        f.textChange = true;
        break;
      case "docx.blankPageAtEnd":
        f.blankPageAtEnd = true;
        break;
      default:
        break;
    }
  }
  return f;
}

/**
 * Align saved paragraphs with the seed's, one for one. A new empty table (emptyTable) may add
 * one window of rows x cols empty table-cell paragraphs; a blank page at the end may add blank
 * trailing paragraphs. Returns the saved index for each seed index, or undefined.
 */
function alignParagraphs(
  seed: DocxDocument,
  saved: DocxDocument,
  f: DocFrees,
): number[] | undefined {
  const a = seed.paragraphs;
  const b = saved.paragraphs;
  const textOf = (p: DocxParagraph) => (f.blankPageAtEnd ? p.text.replace(/\f/g, "") : p.text);
  const sameTexts = (idx: number[]) =>
    f.textChange ||
    idx.every((j, i) => textOf(b[j] as DocxParagraph) === textOf(a[i] as DocxParagraph));
  const identity = (skipFrom: number, skip: number) =>
    a.map((_, i) => (i < skipFrom ? i : i + skip));
  if (f.newTable) {
    const w = f.newTable.rows * f.newTable.cols;
    if (b.length !== a.length + w) return undefined;
    for (let s = 0; s + w <= b.length; s++) {
      const window = b.slice(s, s + w);
      if (!window.every((p) => p.inTable && !hasText(p) && p.images === 0)) continue;
      const idx = identity(s, w);
      if (
        idx.every((j, i) => (b[j] as DocxParagraph).inTable === (a[i] as DocxParagraph).inTable) &&
        sameTexts(idx)
      )
        return idx;
    }
    return undefined;
  }
  if (b.length === a.length) return identity(a.length, 0);
  if (f.blankPageAtEnd && b.length > a.length) {
    const extra = b.slice(a.length);
    if (extra.every((p) => /^[\s\f]*$/.test(p.text) && p.images === 0 && !p.inTable))
      return identity(a.length, 0);
  }
  return undefined;
}

function paragraphFindings(
  a: DocxParagraph,
  b: DocxParagraph,
  bi: number,
  f: DocFrees,
  breaksAllowed: boolean,
): Finding[] {
  const out: Finding[] = [];
  const attr = (why: string) => out.push({ rule: "PARAGRAPH_ATTRIBUTE", why });
  const free = f.para.get(bi) ?? new Set<ParaAttr>();
  if (!free.has("align") && a.align !== b.align)
    attr("a paragraph's alignment differs from the sealed seed");
  if (!free.has("line") && (a.line !== b.line || a.lineRule !== b.lineRule))
    attr("a paragraph's line spacing differs from the sealed seed");
  if (!free.has("tabs") && JSON.stringify(a.tabs) !== JSON.stringify(b.tabs))
    attr("a paragraph's tab stops differ from the sealed seed");
  if (!free.has("fields") && JSON.stringify(a.fields) !== JSON.stringify(b.fields))
    attr("a paragraph's fields differ from the sealed seed");
  if (a.inTable !== b.inTable) attr("a paragraph moved into or out of a table");
  if (a.images !== b.images || JSON.stringify(a.imagesAt) !== JSON.stringify(b.imagesAt))
    attr("a paragraph's images differ from the sealed seed");
  if (
    JSON.stringify(a.noteRefs.map((r) => r.kind)) !== JSON.stringify(b.noteRefs.map((r) => r.kind))
  )
    attr("a paragraph's note references differ from the sealed seed");

  const strip = (xs: ReturnType<typeof chars>) =>
    f.blankPageAtEnd ? xs.filter((x) => x.ch !== "\f") : xs;
  const ca = strip(chars(a));
  const cb = strip(chars(b));
  const fa = f.blankPageAtEnd ? a.text.replace(/\f/g, "") : a.text;
  const fb = f.blankPageAtEnd ? b.text.replace(/\f/g, "") : b.text;
  if (f.blankPageAtEnd) {
    const n = (s: string) => (s.match(/\f/g) ?? []).length;
    if (n(b.text) < n(a.text) || (n(b.text) > n(a.text) && !breaksAllowed))
      attr("page breaks differ from the sealed seed outside the end of the document");
  }
  const freedAt = (ci: number, props: Record<string, unknown>) =>
    new Set(f.chars.filter((c) => c.applies(bi, ci, props)).flatMap((c) => c.attrs));
  const sameText = fa === fb && ca.length === cb.length && ca.every((x, i) => x.ch === cb[i]?.ch);
  if (!sameText && !free.has("text")) {
    attr("a paragraph's text differs from the sealed seed");
    return out;
  }
  if (ca.length === cb.length) {
    // Same length (unchanged text, or a case change): character by character.
    for (let i = 0; i < ca.length; i++) {
      const pa = (ca[i] as (typeof ca)[number]).props;
      const pb = (cb[i] as (typeof cb)[number]).props;
      const freed = freedAt(i, pb);
      for (const k of propKeys(pa, pb)) {
        if (freed.has(k) || pa[k] === pb[k]) continue;
        attr(`a character's ${k} differs from the sealed seed`);
      }
    }
    return dedupe(out);
  }
  // Changed text of another length: its formatting must be formatting the paragraph had.
  const had = new Set(ca.map((x) => JSON.stringify(x.props)));
  if (
    cb.some((x, i) => {
      const freed = freedAt(i, x.props);
      const key = (p: Record<string, unknown>) =>
        JSON.stringify(Object.fromEntries(Object.entries(p).filter(([k]) => !freed.has(k))));
      const hadFree = new Set(ca.map((y) => key(y.props)));
      return !had.has(JSON.stringify(x.props)) && !hadFree.has(key(x.props));
    })
  )
    out.push({
      rule: "NEW_TEXT_FORMAT",
      why: "the changed text's character formatting is not formatting the paragraph had in the sealed seed, so it cannot be compared",
    });
  return dedupe(out);
}

/** The document audit: everything the docx reader exposes, outside what the checks name. */
export function docxAudit(
  seed: DocxDocument,
  saved: DocxDocument,
  checks: readonly Check[],
): Finding[] {
  const f = docFrees(checks, saved);
  const out: Finding[] = [];
  const idx = alignParagraphs(seed, saved, f);
  if (!idx) {
    out.push({
      rule: "PARAGRAPH_SET",
      why: "the paragraphs (empty ones and table cells included) cannot be aligned one for one with the sealed seed's beyond what the checks permit",
    });
  } else {
    const lastContent = seed.paragraphs.reduce(
      (m, p, i) => (hasText(p) || p.images > 0 ? i : m),
      -1,
    );
    seed.paragraphs.forEach((p, i) => {
      const j = idx[i] as number;
      out.push(
        ...paragraphFindings(p, saved.paragraphs[j] as DocxParagraph, j, f, i >= lastContent),
      );
    });
  }
  // Tables: the seed's, unchanged and in order; emptyTable permits one new all-empty table.
  const tables = (d: DocxDocument) => d.tables.map((t) => JSON.stringify(t.rows));
  const ta = tables(seed);
  const tb = tables(saved);
  let tablesOk = JSON.stringify(ta) === JSON.stringify(tb);
  if (!tablesOk && f.newTable && tb.length === ta.length + 1) {
    const { rows, cols } = f.newTable;
    tablesOk = saved.tables.some((t, k) => {
      if (
        t.rows.length !== rows ||
        !t.rows.every((r) => r.length === cols && r.every((c) => c.trim() === ""))
      )
        return false;
      const rest = tb.filter((_, m) => m !== k);
      return JSON.stringify(rest) === JSON.stringify(ta);
    });
  }
  if (!tablesOk)
    out.push({
      rule: "DOC_TABLES",
      why: "the tables differ from the sealed seed beyond what the checks name",
    });
  const sec = (d: DocxDocument) =>
    JSON.stringify(f.sections ? d.sections.map((s) => s.headers) : d.sections);
  if (sec(seed) !== sec(saved))
    out.push({
      rule: "DOC_SECTIONS",
      why: "sections, headers or footers no check names differ from the sealed seed",
    });
  if (JSON.stringify(seed.notes) !== JSON.stringify(saved.notes))
    out.push({
      rule: "DOC_NOTES",
      why: "footnotes, endnotes or comments differ from the sealed seed",
    });
  return dedupe(out);
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

const COMPARED: Record<"pptx" | "docx", { compared: string; not: string }> = {
  pptx: {
    compared:
      "slide count, slide size, layouts, backgrounds, notes, transitions, shape count and order (empty shapes included), geometry, text, paragraph alignment and bullets, run size, bold, underline, fonts and colour, table cells and pictures",
    not: "italic, strikethrough, character spacing, table-cell formatting, effects and anything else the pptx reader does not read",
  },
  docx: {
    compared:
      "paragraph count (empty paragraphs and table cells included), text, alignment, line spacing, tab stops, fields, images, character formatting the docx reader resolves, tables, sections and notes",
    not: "underline, indentation, paragraph spacing, table and cell formatting, and anything else the docx reader does not read",
  },
};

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
  let summary: string | undefined;
  if (spec.reader === "pptx" || spec.reader === "docx") {
    if (seal === undefined) {
      findings.push({
        rule: "SEED_ABSENT",
        why: "there is no sealed seed to compare the formatting outside the checks with",
      });
    } else {
      try {
        if (spec.reader === "pptx") {
          let layouts:
            | { seed: (SlideLayout | undefined)[]; saved: (SlideLayout | undefined)[] }
            | undefined;
          try {
            layouts = { seed: readSlideLayouts(seal.bytes), saved: readSlideLayouts(bytes) };
          } catch {
            findings.push({
              rule: "SLIDE_LAYOUT",
              why: "the slide layouts cannot be read, so they cannot be compared",
            });
          }
          findings.push(
            ...pptxAudit(readPptxDocument(seal.bytes), readPptxDocument(bytes), checks, layouts),
          );
        } else {
          findings.push(
            ...docxAudit(readDocxDocument(seal.bytes), readDocxDocument(bytes), checks),
          );
        }
      } catch {
        findings.push({
          rule: "SEED_UNREADABLE",
          why: "the sealed seed or the saved document cannot be read for the comparison",
        });
      }
      const c = COMPARED[spec.reader];
      summary = `outside the checks, compared with the sealed seed: ${c.compared}; not compared: ${c.not}`;
    }
  } else if (spec.reader === "xlsx-document") {
    findings.push({
      rule: "READER_SCOPE",
      why: "the workbook reader reads cell values only, so formatting outside the checked cells cannot be compared",
    });
  }
  const total = checks.length;
  if (findings.length > 0)
    return {
      status: "uncertain",
      reasons: dedupe(findings).map((x) => `unverified (${x.rule}): ${x.why}`),
    };
  return {
    status: "verified",
    reasons: [
      `all ${total} check(s) hold in the persisted ${spec.reader} state${summary ? `; ${summary}` : ""}`,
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
