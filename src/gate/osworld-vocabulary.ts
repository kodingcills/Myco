/**
 * The R2 gate vocabulary (#1411, ruling outer-20261217T1056Z-r2-gate-arm): four check kinds and
 * two readers that the `osworld-instruction` spec format lacked, so that an instruction-only
 * author can pin R2's tasks. The family `osworld-instruction` at version 4 is version 3
 * (`osworld-fail-closed.ts`) plus this vocabulary:
 *
 *   docx.tableCell     a docx table's cell (table by number or by a header cell's text, row,
 *                      column by number or by header text) holds exactly the given text;
 *   xlsx.headerRow     the first worksheet's header row (row 1, or the named row) holds exactly
 *                      the listed column names, in order, from column A, and nothing after them;
 *   docx.highlight     every occurrence of the named text in a docx (body, tables, headers,
 *                      footers) carries a visible highlight, of a named colour class or exact
 *                      value (any but white when none is named); shading counts only as a
 *                      plain fill (`DocxShading`);
 *   docx.mediaDigest   a docx holds a picture whose bytes hash to the given SHA-256;
 *   pptx.mediaDigest   a pptx holds a picture or a media part whose bytes hash to the given
 *                      SHA-256, optionally on the named slides;
 *   csv.table          (reader `csv`) the CSV, read with the stated delimiter and quoting, has
 *                      exactly the given header and, when given, exactly the given data rows;
 *   text.equals, text.lineContains, text.lineCount
 *                      (reader `text`) exact content, a line containing the text, the number of
 *                      lines; whitespace and case exact unless the check says otherwise.
 *
 * Highlighting on pptx is not offered: the pptx reader (pinned by pre-registration v7) does not
 * read `a:highlight`, so it cannot tell.
 *
 * Why a module of its own: the v2 decision, its readers, the seed diff and the v3 audit are
 * pinned by SHA-256 in pre-registration v7 and in the R2 draft (`gateEvidence.readerModules`,
 * `gateDecision.readerModules`), so their bytes cannot change. Version 4 therefore leaves every
 * one of them byte-identical and decides a spec that uses only version 3's vocabulary BY
 * version 3 itself (`decide` delegates): no existing spec's outcome can change. A spec that uses
 * the new vocabulary is decided here by the same rule as version 3: version 2's decision (checks,
 * the sealed-seed diff, the in-place rules) with the new kinds added to the dispatch, then
 * version 3's fail-closed audit. The seed diff and the audit see the new kinds' targets left out
 * on both sides (a checked table cell, a header row, a checked picture), exactly as they leave
 * out the targets of the older kinds.
 *
 * Fail closed. Each new kind answers `unknown` (the task: `uncertain`) when it cannot judge: a
 * table with merged or nested cells, a cell the reader's model cannot place, an unrendered cell
 * value, a highlight value it cannot map, a picture whose bytes it cannot hash, a CSV the stated
 * dialect cannot read. A document the reader refuses (malformed, empty, truncated, of another
 * type, over the cap, not UTF-8) is `uncertain` STATE_CORRUPT. Reasons name checks by number
 * only, never a value.
 *
 * Independence: gate code only. The checks come from the instruction text, never from OSWorld's
 * evaluator, its getters, its gold files or its output (test/benchmark/independence.test.ts).
 */
import {
  type DocxDocument,
  type DocxFooter,
  type DocxParagraph,
  type DocxSection,
  readDocxDocument,
  W_NS,
} from "./docx-document.ts";
import type { OracleFamily, OracleOutput } from "./families.ts";
import {
  childElements,
  descendants,
  kid,
  kids,
  nsAttr,
  OoxmlError,
  ooxmlFail,
  openPackage,
  ownText,
  REL_NS,
} from "./ooxml-package.ts";
import {
  colorClassFindings,
  type Finding,
  osworldInstructionFailClosedFamily,
  pptxAudit,
} from "./osworld-fail-closed.ts";
import {
  CHECKS,
  type Check,
  COLOR_CLASSES,
  type ColorClass,
  inColorClass,
  instructionSpecProblem,
  READERS,
  SEED_PREFIX,
  type SealedSeed,
  UNCERTAIN_REASONS,
  type UncertainReason,
  type InstructionSpec as V3Spec,
} from "./osworld-instruction.ts";
import { docxSeedDiff, pptxSeedDiff, type SeedDiff, xlsxSeedDiff } from "./osworld-seed-diff.ts";
import {
  type PptxDocument,
  type PptxShape,
  type PptxSlide,
  readPptxDocument,
} from "./pptx-document.ts";
import { StateCorruptError } from "./state-corrupt.ts";
import {
  CSV_DELIMITERS,
  CSV_QUOTINGS,
  type CsvDialect,
  parseCsv,
  readTextDocument,
  type TextDocument,
  TextError,
  textLines,
} from "./text-document.ts";
import { MARKERS, readXlsxDocument, type XlsxDocument, XlsxError } from "./xlsx-document.ts";
import { readXlsxStructure, type SheetStructure } from "./xlsx-structure.ts";

export const VOCABULARY_VERSION = "4";

/** Version 4's readers: version 3's, plus `csv` and `text`. */
export const VOCABULARY_READERS = [...READERS, "csv", "text"] as const;
export type VocabularyReaderId = (typeof VOCABULARY_READERS)[number];

export interface VocabularySpec {
  readonly reader: VocabularyReaderId;
  readonly instructionSha256: string;
  readonly checks?: readonly Check[];
  readonly seed?: string;
  readonly uncertain?: { readonly reason: UncertainReason; readonly detail: string };
  readonly limits?: readonly string[];
}

type Outcome = "holds" | "differs" | "unknown";

function all(outcomes: readonly Outcome[]): Outcome {
  if (outcomes.includes("differs")) return "differs";
  if (outcomes.includes("unknown")) return "unknown";
  return "holds";
}

// ---------------------------------------------------------------------------
// Parameter validation
// ---------------------------------------------------------------------------

type Validator = (v: unknown) => boolean;
const str: Validator = (v) => typeof v === "string" && v.length > 0;
/** Any string, the empty one included (an empty cell, an empty CSV field). */
const text: Validator = (v) => typeof v === "string";
const strs: Validator = (v) => Array.isArray(v) && v.length > 0 && v.every(str);
const posInt: Validator = (v) => Number.isSafeInteger(v) && (v as number) > 0;
const isTrue: Validator = (v) => v === true;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf =
  (...values: readonly string[]): Validator =>
  (v) =>
    typeof v === "string" && values.includes(v);
const HEX6 = /^[0-9A-F]{6}$/;
const HEX_ALTS = /^[0-9A-F]{6}(\|[0-9A-F]{6})*$/;
const color: Validator = (v) =>
  typeof v === "string" && (HEX_ALTS.test(v) || (COLOR_CLASSES as readonly string[]).includes(v));
const SHA256 = /^[0-9a-f]{64}$/;
const sha256: Validator = (v) => typeof v === "string" && SHA256.test(v);
/** pptx slide selector, as version 2's: a 1-based number, a list of them, "last", "only", "all". */
const slideSel: Validator = (v) =>
  posInt(v) ||
  v === "last" ||
  v === "only" ||
  v === "all" ||
  (Array.isArray(v) && v.length > 0 && v.every(posInt));
/** A docx table: its number among the body's top-level tables, or `{ header }`. */
const tableSel: Validator = (v) =>
  posInt(v) || (isObj(v) && Object.keys(v).length === 1 && str(v.header));
const colSel: Validator = (v) => posInt(v) || str(v);
/** CSV data rows: a list (possibly empty: header only) of non-empty lists of strings. */
const rows: Validator = (v) =>
  Array.isArray(v) &&
  v.every((r) => Array.isArray(r) && r.length > 0 && r.every((x) => typeof x === "string"));
const fields: Validator = (v) => Array.isArray(v) && v.length > 0 && v.every(text);
/** Text within one line: non-empty, no line feed or carriage return. */
const lineText: Validator = (v) => str(v) && !/[\r\n]/.test(v as string);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** A persisted colour against a spec colour (an exact upper-case hex, `A|B`, or a class). */
function colorOutcome(actual: string | undefined, want: string): Outcome {
  if (actual === undefined || !HEX6.test(actual)) return "unknown";
  if (HEX_ALTS.test(want)) return want.split("|").includes(actual) ? "holds" : "differs";
  return inColorClass(actual, want as ColorClass) ? "holds" : "differs";
}

function colLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseRef(at: string): { col: number; row: number } | undefined {
  const m = /^([A-Z]+)([0-9]+)$/.exec(at);
  if (!m) return undefined;
  let col = 0;
  for (const ch of m[1] as string) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) };
}

/** A workbook cell's value as version 2 reads it ("" empty, undefined unrendered). */
function cellValue(doc: XlsxDocument, at: string): string | undefined {
  const t = doc.cells[at];
  if (t === undefined) return "";
  if (t.startsWith(MARKERS.formula)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(t.slice(MARKERS.formula.length));
    } catch {
      return undefined;
    }
    const cached = Array.isArray(parsed) ? parsed[3] : undefined;
    if (typeof cached !== "string" || cached.startsWith("\u0000")) return undefined;
    return cached;
  }
  if (t.startsWith("\u0000")) return undefined;
  return t;
}

function selectSlides(doc: PptxDocument, sel: unknown): PptxSlide[] | Outcome {
  const n = doc.slides.length;
  if (sel === "all") return n === 0 ? "differs" : [...doc.slides];
  if (sel === "only") return n === 1 ? [doc.slides[0] as PptxSlide] : "unknown";
  if (sel === "last") return n === 0 ? "differs" : [doc.slides[n - 1] as PptxSlide];
  const list = Array.isArray(sel) ? (sel as number[]) : [sel as number];
  if (list.some((i) => i > n)) return "differs";
  return list.map((i) => doc.slides[i - 1] as PptxSlide);
}

/** Slide numbers (0-based) a selector names, against a deck of `n` slides (as the seed diff). */
function slideIndices(sel: unknown, n: number): number[] {
  if (sel === undefined || sel === "all") return [...Array(n).keys()];
  if (sel === "only") return n === 1 ? [0] : [];
  if (sel === "last") return n === 0 ? [] : [n - 1];
  const list = Array.isArray(sel) ? (sel as number[]) : typeof sel === "number" ? [sel] : [];
  return list.filter((i) => Number.isInteger(i) && i >= 1 && i <= n).map((i) => i - 1);
}

// ---------------------------------------------------------------------------
// The docx model: the v2 reader's document, plus where its table cells are
// ---------------------------------------------------------------------------

/**
 * One table of the body, in the order of `DocxDocument.tables` (a nested table comes before the
 * table that holds it), with each cell's paragraphs as indices into `DocxDocument.paragraphs`.
 */
export interface DocxTableLayout {
  /** 0: a table in the body; more: a table inside a table cell. */
  readonly depth: number;
  /**
   * A cell spans columns or rows (`w:gridSpan` > 1, `w:vMerge`, `w:hMerge`), a row skips grid
   * columns, or a table or row holds a child the reader does not take rows or cells from
   * (`w:sdt`, `w:customXml`, another namespace: #1419 B1). Either way it is not a plain grid.
   */
  readonly merged: boolean;
  /** A cell holds a table. */
  readonly nested: boolean;
  /** Paragraph indices by row and cell. */
  readonly cells: readonly (readonly (readonly number[])[])[];
}

/**
 * What the run-level shading (`w:rPr/w:shd`) in the parts the reader reads (`shadingParts`:
 * the body, the styles, and the headers and footers the sections reference) lets the gate read.
 * The pinned reader keeps only a shading's `w:fill`, not its pattern (`w:val`) nor its theme
 * fill, and merges a run's layers so that a shading and a highlight share one value. So these
 * are read here, package-wide:
 *   `clear`    every run shading is a plain fill (`w:val="clear"`) with a colour, and none sits
 *              where a highlight could cover it: a fill is the colour shown;
 *   `nil`      some run shading is `nil`, or plain with no fill or an `auto` fill (none shown,
 *              while the reader may report a fill from a layer below), or some layer shows a
 *              highlight while another reports a shading the highlight may cover: no shading
 *              counts as a highlight;
 *   `pattern`  some run shading is a pattern (`solid`, `pctNN`, stripes), names none, or carries
 *              a theme fill (`w:themeFill`, `w:themeFillTint`, `w:themeFillShade`), or one run's
 *              properties hold two shadings: the colour shown is not the one read, and may be
 *              there with no fill at all, so neither a shading nor its absence can be read;
 *   `unreadable` the reader and a viewer may take different properties, so no value of any run
 *              can be read: one run's properties hold two highlights; an element (a part's
 *              root included) holds two of a container the reader takes the first of
 *              (`SINGLE_CONTAINERS`), or two styles share an id (#1419 B2, #1421 F3); two
 *              styles of one type share a name, compared without case (#1421 F2); a style
 *              that is not a paragraph style shows a highlight (#1419 B3), or a `w:rStyle`,
 *              `w:pStyle` or `w:basedOn` names a style of another type (#1421 round 2 G1); a
 *              property element sits outside the allow-list (`PROPERTY_PARENTS`), inside an
 *              element of another namespace such as `mc:AlternateContent`, or is a run
 *              highlight or shading in a style where the reader does not read it (#1421 F1,
 *              narrowing #1419 note 2); an element or attribute of an ISO Strict namespace
 *              sits in the part (`strictFree`, #1421 round 2 G2).
 * A later style that may stand in for one the reader reads (`laterStyleMayDiffer`) makes only
 * the runs that go through it unknown (`DocxOrder`, #1421 round 2 O1).
 */
export type DocxShading = "clear" | "nil" | "pattern" | "unreadable";

/**
 * #1421 round 2 O1: what the order rule needs to judge one run. `risky` holds the styles a
 * later style of the same type may stand in for (`laterStyleMayDiffer`); a run whose value
 * comes from a style layer (no direct `w:highlight`, no direct `w:shd` with a fill) and whose
 * styles reach one of them is unknown.
 */
export interface DocxOrder {
  readonly risky: ReadonlySet<string>;
  /** Each style id's `w:basedOn`, and every style id's type, as the reader keys them. */
  readonly basedOn: ReadonlyMap<string, string>;
  readonly types: ReadonlyMap<string, string>;
  /** The reader's default paragraph style (the last paragraph style marked default). */
  readonly defaultPara: string | undefined;
}

/** One run as the reader walks it (`readRun`), with what the order rule reads of it. */
interface RunSource {
  readonly text: string;
  readonly rStyle: string | undefined;
  /** The run's own properties set its highlight value: a `w:highlight`, or a filled `w:shd`. */
  readonly direct: boolean;
}

/** One paragraph as the reader walks it (`readParagraph`). */
interface ParaSource {
  readonly pStyle: string | undefined;
  readonly runs: readonly RunSource[];
  /**
   * The paragraph starts inside a complex field begun in an earlier one, or a field ends or
   * separates in it with none open: its text may be a field's result that the reader does not
   * mark (it reads each paragraph's fields on their own; #1421 round 2 G3).
   */
  readonly openField: boolean;
}

/**
 * #1421 round 2 G4: whether a header or footer is drawn. `shown`: on the document's first
 * page; `maybe`: only on a page that may not exist (a second page, an even page, a later
 * section's), or which of two parts is drawn is not known; `hidden`: on no page.
 */
export type PartVisibility = "shown" | "maybe" | "hidden";

export interface DocxModel {
  readonly doc: DocxDocument;
  /** Undefined when the layout walk does not agree with the reader's model (then unknown). */
  readonly layout: readonly DocxTableLayout[] | undefined;
  readonly shading: DocxShading;
  readonly order: DocxOrder;
  /**
   * Each of the reader's paragraphs (body, headers, footers) as this module's own walk sees
   * it; undefined when that walk does not agree with the reader's model (then unknown).
   */
  readonly sources: ReadonlyMap<DocxParagraph, ParaSource> | undefined;
  /** Each header and footer the reader reads; undefined: which are drawn cannot be read. */
  readonly visibility: ReadonlyMap<DocxFooter, PartVisibility> | undefined;
}

const DOCX_MAIN_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
]);

/**
 * Read a docx into version 4's model: the pinned reader's document, its tables' layout, its
 * shading, the order rule's styles, its paragraphs' runs and which headers and footers show.
 */
export function readDocxModel(bytes: Uint8Array): DocxModel {
  const doc = readDocxDocument(bytes);
  const pkg = openPackage(bytes, DOCX_MAIN_TYPES);
  const { shading, order } = scanShading(pkg);
  const mirror = mirrorDocument(pkg, doc);
  return {
    doc,
    layout: scanDocxLayout(pkg, doc),
    shading,
    order,
    sources: mirror?.sources,
    visibility: mirror ? partVisibility(pkg, doc, mirror.sectPrs) : undefined,
  };
}

// ---------------------------------------------------------------------------
// #1421 round 2 G2: the ISO Strict namespaces
// ---------------------------------------------------------------------------

/** ISO/IEC 29500 Strict's namespaces all start here (`…/wordprocessingml/main`, …). */
const STRICT = "http://purl.oclc.org/ooxml/";
/** A Strict attribute's transitional twin: LibreOffice reads both as one. */
const STRICT_TWIN: ReadonlyMap<string, string> = new Map([
  [`${STRICT}wordprocessingml/main`, W_NS],
  [`${STRICT}officeDocument/relationships`, REL_NS],
]);

/**
 * True when a part holds nothing in a Strict namespace that LibreOffice could read while the
 * reader does not. LibreOffice 24.2 reads a Strict WordprocessingML element as the main
 * namespace's, even inside a transitional file, and the reader skips it (#1421 round 2 G2:
 * S1 to S8, T2). Of two attributes it reads as one (`w:val` and a Strict `s:val`), it took the
 * first written (S7 drew the `w:val`, S7r the `s:val`), and it read a Strict attribute that has
 * no transitional twin. So any element in a Strict namespace, and any Strict attribute not
 * preceded on its element by its transitional twin, answers false.
 */
function strictFree(root: XmlEl): boolean {
  for (const el of [root, ...descendants(root)]) {
    if (el.ns?.startsWith(STRICT)) return false;
    const seen = new Set<string>();
    for (const key of el.attrs.keys()) {
      const colon = key.indexOf(":");
      if (colon < 0 || key.startsWith("xmlns:")) continue;
      const ns = el.scope.get(key.slice(0, colon));
      const local = key.slice(colon + 1);
      if (ns?.startsWith(STRICT)) {
        const twin = STRICT_TWIN.get(ns);
        if (twin === undefined || !seen.has(`${twin}\u0000${local}`)) return false;
      } else if (ns !== undefined) seen.add(`${ns}\u0000${local}`);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// #1421 round 2 G3, G4, O1: the reader's own walk, mirrored
// ---------------------------------------------------------------------------

/** Containers inside a paragraph whose runs the reader reads (`RUN_CONTAINERS`). */
const RUN_CONTAINERS: ReadonlySet<string> = new Set([
  "hyperlink",
  "smartTag",
  "customXml",
  "fldSimple",
  "sdtContent",
]);

/**
 * Walk one part as the pinned reader does (`readPart`, `readBlocks`, `readParagraph`,
 * `readRun`): its paragraphs in the reader's order, each run's text as the reader builds it,
 * and the section properties the reader collects. Undefined when the part is not the reader's.
 */
function mirrorPart(
  root: XmlEl | undefined,
  rootLocal: "document" | "hdr" | "ftr",
): { paras: ParaSource[]; sectPrs: XmlEl[] } | undefined {
  if (!root || root.ns !== W_NS || root.local !== rootLocal) return undefined;
  const container = rootLocal === "document" ? kid(root, "body", W_NS) : root;
  if (!container) return undefined;
  const paras: ParaSource[] = [];
  const sectPrs: XmlEl[] = [];
  // Complex fields open, in the reader's order across paragraphs.
  let depth = 0;
  const paragraph = (p: XmlEl): void => {
    const pPr = kid(p, "pPr", W_NS);
    const pStyle = kid(pPr, "pStyle", W_NS);
    const runs: RunSource[] = [];
    let open = depth > 0;
    const readRun = (r: XmlEl): void => {
      const rPr = kid(r, "rPr", W_NS);
      const shd = kid(rPr, "shd", W_NS);
      const fill = shd ? nsAttr(shd, W_NS, "fill") : undefined;
      const rStyle = kid(rPr, "rStyle", W_NS);
      let text = "";
      for (const c of childElements(r)) {
        if (c.ns !== W_NS) continue;
        if (c.local === "t") text += ownText(c);
        else if (c.local === "tab" || c.local === "ptab") text += "\t";
        else if (c.local === "br") text += nsAttr(c, W_NS, "type") === "page" ? "\f" : "\n";
        else if (c.local === "cr") text += "\n";
        else if (c.local === "noBreakHyphen") text += "-";
        else if (c.local === "fldChar") {
          const kind = nsAttr(c, W_NS, "fldCharType");
          if (kind === "begin") depth++;
          else if (kind === "separate" && depth === 0) open = true;
          else if (kind === "end") {
            if (depth === 0) open = true;
            else depth--;
          }
        }
      }
      runs.push({
        text,
        rStyle: rStyle ? nsAttr(rStyle, W_NS, "val") : undefined,
        direct:
          kid(rPr, "highlight", W_NS) !== undefined ||
          (fill !== undefined && fill.toLowerCase() !== "auto"),
      });
    };
    const visit = (el: XmlEl): void => {
      for (const c of childElements(el)) {
        if (c.ns !== W_NS) continue;
        if (c.local === "r") readRun(c);
        else if (c.local === "sdt") visit(kid(c, "sdtContent", W_NS) ?? c);
        else if (RUN_CONTAINERS.has(c.local)) visit(c);
      }
    };
    visit(p);
    paras.push({
      pStyle: pStyle ? nsAttr(pStyle, W_NS, "val") : undefined,
      runs,
      openField: open,
    });
  };
  // `top`: the reader keeps section properties found outside tables only.
  const blocks = (el: XmlEl, top: boolean): void => {
    for (const c of childElements(el)) {
      if (c.ns !== W_NS) continue;
      if (c.local === "p") {
        paragraph(c);
        const sect = kid(kid(c, "pPr", W_NS), "sectPr", W_NS);
        if (sect && top) sectPrs.push(sect);
      } else if (c.local === "tbl") {
        for (const tr of kids(c, "tr", W_NS))
          for (const tc of kids(tr, "tc", W_NS)) blocks(tc, false);
      } else if (c.local === "sdt") blocks(kid(c, "sdtContent", W_NS) ?? c, top);
      else if (c.local === "customXml") blocks(c, top);
      else if (c.local === "sectPr" && top) sectPrs.push(c);
    }
  };
  blocks(container, true);
  return { paras, sectPrs };
}

/** Pair a mirrored part with the reader's paragraphs; false when they disagree anywhere. */
function pairParas(
  mine: readonly ParaSource[],
  reader: readonly DocxParagraph[],
  into: Map<DocxParagraph, ParaSource>,
): boolean {
  if (mine.length !== reader.length) return false;
  for (const [i, q] of reader.entries()) {
    const m = mine[i] as ParaSource;
    if (m.runs.length !== q.runs.length) return false;
    if (m.runs.some((r, k) => r.text !== q.runs[k]?.text)) return false;
    into.set(q, m);
  }
  return true;
}

/**
 * The body, and each header and footer a section references, walked as the reader walks them
 * and paired with the reader's paragraphs. Undefined when any part disagrees with the reader.
 */
function mirrorDocument(
  pkg: ReturnType<typeof openPackage>,
  doc: DocxDocument,
): { sources: Map<DocxParagraph, ParaSource>; sectPrs: XmlEl[] } | undefined {
  const body = mirrorPart(pkg.xml(pkg.main), "document");
  const sources = new Map<DocxParagraph, ParaSource>();
  if (!body || !pairParas(body.paras, doc.paragraphs, sources)) return undefined;
  if (body.sectPrs.length !== doc.sections.length) return undefined;
  const rels = pkg.rels(pkg.main);
  for (const [k, sect] of body.sectPrs.entries()) {
    const section = doc.sections[k] as DocxSection;
    for (const [ref, rootLocal, parts] of [
      ["headerReference", "hdr", section.headers],
      ["footerReference", "ftr", section.footers],
    ] as const) {
      const refs = kids(sect, ref, W_NS);
      if (refs.length !== parts.length) return undefined;
      for (const [i, r] of refs.entries()) {
        const id = nsAttr(r, REL_NS, "id");
        const rel = id === undefined ? undefined : rels.get(id);
        if (!rel || rel.external) return undefined;
        const part = mirrorPart(pkg.xml(rel.target), rootLocal);
        if (!part || !pairParas(part.paras, (parts[i] as DocxFooter).paragraphs, sources))
          return undefined;
      }
    }
  }
  return { sources, sectPrs: body.sectPrs };
}

/** `ST_OnOff` as the reader reads it (`onOff`); `unknown` for a value it would refuse. */
function onOffValue(el: XmlEl): boolean | "unknown" {
  const v = nsAttr(el, W_NS, "val");
  if (v === undefined || v === "true" || v === "1" || v === "on") return true;
  if (v === "false" || v === "0" || v === "off") return false;
  return "unknown";
}

/**
 * `w:evenAndOddHeaders` in the settings part: an even header is drawn only with it, and with
 * it the default header is drawn on odd pages only. `unknown`: two settings parts, two of the
 * element, one out of place, a Strict element or a value that is not `ST_OnOff`.
 */
function evenAndOddHeaders(pkg: ReturnType<typeof openPackage>): boolean | "unknown" {
  const rels = [...pkg.rels(pkg.main).values()].filter(
    (r) => !r.external && r.type === `${REL_NS}/settings`,
  );
  if (rels.length === 0) return false;
  if (rels.length > 1) return "unknown";
  const root = pkg.xml((rels[0] as { target: string }).target);
  if (!root) return false;
  if (root.ns !== W_NS || root.local !== "settings" || !strictFree(root)) return "unknown";
  const found = descendants(root).filter((d) => d.local === "evenAndOddHeaders");
  if (found.length === 0) return false;
  const only = found[0] as XmlEl;
  if (found.length > 1 || only.ns !== W_NS || !childElements(root).includes(only)) return "unknown";
  return onOffValue(only);
}

const SECTION_REFS: ReadonlySet<string> = new Set([
  "headerReference",
  "footerReference",
  "titlePg",
]);

/**
 * #1421 round 2 G4: which headers and footers a page draws. A section draws its `first` part
 * on its first page only with `w:titlePg`, its `even` part on even pages only with
 * `w:evenAndOddHeaders`, and its `default` part on the other pages. By the format, a section with
 * no part of a type takes the previous section's; the gate follows that (LibreOffice 24.2 did
 * not always: HD5, so a later section's parts are only `maybe`). LibreOffice 24.2 drew no
 * `first` header without `w:titlePg` (HD1), no `even` header without `w:evenAndOddHeaders`
 * (HD2) or on a one-page document with it, and no `default` header on a one-page document with
 * `w:titlePg`. The gate
 * cannot count pages, so only the first section's first page is known to exist: a part is
 * `shown` when the first section draws it there, `maybe` when it is drawn only on another page
 * (or two references of one type leave which one open), `hidden` when no page draws it.
 * Undefined (unknown) when a reference or `w:titlePg` sits where the reader does not read it.
 */
function partVisibility(
  pkg: ReturnType<typeof openPackage>,
  doc: DocxDocument,
  sectPrs: readonly XmlEl[],
): Map<DocxFooter, PartVisibility> | undefined {
  // A reference or `w:titlePg` the reader does not read (in another namespace, a wrapper, or
  // a section the reader does not collect): a viewer may draw a part the reader never reads.
  const collected = new Set(sectPrs);
  const main = pkg.xml(pkg.main);
  if (!main) return undefined;
  const misplaced = (el: XmlEl, parent: XmlEl | undefined): boolean =>
    SECTION_REFS.has(el.local) && (el.ns !== W_NS || !parent || !collected.has(parent));
  const walk = (el: XmlEl): boolean => childElements(el).every((c) => !misplaced(c, el) && walk(c));
  if (!walk(main)) return undefined;
  const evenOdd = evenAndOddHeaders(pkg);
  const rank: Readonly<Record<PartVisibility, number>> = { hidden: 0, maybe: 1, shown: 2 };
  const out = new Map<DocxFooter, PartVisibility>();
  const raise = (part: DocxFooter, v: PartVisibility) => {
    const now = out.get(part) ?? "hidden";
    out.set(part, rank[v] > rank[now] ? v : now);
  };
  for (const list of ["headers", "footers"] as const) {
    for (const s of doc.sections) for (const part of s[list]) out.set(part, "hidden");
    for (const [k, section] of doc.sections.entries()) {
      const titles = kids(sectPrs[k] as XmlEl, "titlePg", W_NS);
      const title: boolean | "unknown" = titles.length > 1 ? "unknown" : section.titlePage;
      for (const type of ["default", "first", "even"]) {
        // The nearest section at or before this one with a part of this type.
        let parts: DocxFooter[] = [];
        for (let j = k; j >= 0 && parts.length === 0; j--)
          parts = (doc.sections[j] as DocxSection)[list].filter((f) => f.type === type);
        let v: PartVisibility;
        if (type === "first") v = title === false ? "hidden" : title === true ? "shown" : "maybe";
        else if (type === "even") v = evenOdd === false ? "hidden" : "maybe";
        else v = title === false && evenOdd === false ? "shown" : "maybe";
        if (v === "shown" && (k > 0 || parts.length > 1)) v = "maybe";
        for (const part of parts) raise(part, v);
      }
    }
    // A part of no type the format names: which pages draw it is not known.
    for (const s of doc.sections)
      for (const part of s[list])
        if (!["default", "first", "even"].includes(part.type)) raise(part, "maybe");
  }
  return out;
}

/** Shading attributes that make the colour shown a theme's, not `w:fill` (ECMA-376 `CT_Shd`). */
const THEME_FILL = ["themeFill", "themeFillTint", "themeFillShade"] as const;

/**
 * The parts the pinned reader reads run properties from (`readDocxDocument`): the main part,
 * the styles part (by the reader's own relationship type), and every part a header or footer
 * reference names by `r:id`, whatever that relationship's type (#1415 round 2 B3). References
 * are taken from anywhere in the main part, so this is the reader's set or more, never less.
 */
function shadingParts(pkg: ReturnType<typeof openPackage>): Set<string> {
  const rels = pkg.rels(pkg.main);
  const names = new Set<string>([pkg.main]);
  for (const r of rels.values())
    if (!r.external && r.type === `${REL_NS}/styles`) names.add(r.target);
  const main = pkg.xml(pkg.main);
  for (const d of main ? descendants(main) : []) {
    if (d.ns !== W_NS || (d.local !== "headerReference" && d.local !== "footerReference")) continue;
    const id = nsAttr(d, REL_NS, "id");
    const rel = id === undefined ? undefined : rels.get(id);
    if (rel && !rel.external) names.add(rel.target);
  }
  return names;
}

/**
 * Containers the pinned reader reads only the first of (`kid`): a run's or a style's `w:rPr`,
 * a paragraph's or a style's `w:pPr`, an `rPr`'s `w:rStyle`, a `pPr`'s `w:pStyle`, a style's
 * `w:basedOn`, and the document defaults (`w:docDefaults`, a child of the styles part's root,
 * and its `w:rPrDefault` and `w:pPrDefault`). A viewer may apply the last (#1419 B2). Also a
 * style's `w:name`, which this scan reads the first of to compare names (#1421 F2).
 */
const SINGLE_CONTAINERS: ReadonlySet<string> = new Set([
  "rPr",
  "pPr",
  "rStyle",
  "pStyle",
  "basedOn",
  "docDefaults",
  "rPrDefault",
  "pPrDefault",
  "name",
]);

/**
 * #1421: the allow-list. Each WordprocessingML element that carries or selects run properties,
 * and the parents it may sit in. The reader reads `w:r/w:rPr`, `w:style/w:rPr`,
 * `w:rPrDefault/w:rPr`, `w:p/w:pPr`, `w:style/w:pPr`, `w:pPrDefault/w:pPr`, an `rPr`'s
 * `w:rStyle`, `w:highlight` and `w:shd`, a `pPr`'s `w:pStyle`, a style's `w:basedOn`, and the
 * styles part's `w:style` and `w:docDefaults`. The other parents listed hold run properties that
 * LibreOffice 24.2 drew on no run's text in #1421's probes, as the reader does not: a paragraph
 * mark's `w:rPr` (only under `w:p/w:pPr`; P1), a tracked change's old properties
 * (`w:rPrChange`, P2; `w:pPrChange`, P6), a content control's (`w:sdtPr`, P3; `w:sdtEndPr`, P4).
 * A `w:shd` may also shade a paragraph, a cell, a table or a table exception: a background the
 * reader does not read as any run's highlight. A table style's conditional formatting
 * (`w:tblStylePr`) may hold an `rPr` or a `pPr`, but no run highlight or shading (see
 * `styleRunShadingAllowed`). Any other place, and any such element with an ancestor outside the
 * main namespace (`mc:AlternateContent`, `m:r`, a drawing), makes highlight values unknown.
 */
const PROPERTY_PARENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["docDefaults", new Set(["styles"])],
  ["rPrDefault", new Set(["docDefaults"])],
  ["pPrDefault", new Set(["docDefaults"])],
  ["style", new Set(["styles"])],
  ["basedOn", new Set(["style"])],
  [
    "rPr",
    new Set(["r", "style", "rPrDefault", "pPr", "rPrChange", "sdtPr", "sdtEndPr", "tblStylePr"]),
  ],
  ["pPr", new Set(["p", "style", "pPrDefault", "pPrChange", "tblStylePr"])],
  ["rStyle", new Set(["rPr"])],
  ["pStyle", new Set(["pPr"])],
  ["highlight", new Set(["rPr"])],
  ["shd", new Set(["rPr", "pPr", "tcPr", "tblPr", "tblPrEx"])],
]);

type XmlEl = Parameters<typeof childElements>[0];

/**
 * In a style, run highlight and run shading are read only from a paragraph or character style's
 * own `w:rPr` (a style with no type is a paragraph style, as the reader takes it). LibreOffice
 * applies a table style's run properties, and its conditional formatting's, to the paragraphs
 * of the table, over their paragraph style; the reader applies neither to the table's
 * paragraphs (#1421 probe P9b).
 */
function styleRunShadingAllowed(style: XmlEl, rPrParent: XmlEl | undefined): boolean {
  const type = nsAttr(style, W_NS, "type") ?? "paragraph";
  return (type === "paragraph" || type === "character") && rPrParent === style;
}

/**
 * True when every property element in a part sits where the allow-list (`PROPERTY_PARENTS`)
 * puts it, with no ancestor outside the main namespace, and a style's run highlight and shading
 * only where `styleRunShadingAllowed` reads them. The part's root is checked like any element.
 */
function propertyPathsAllowed(root: XmlEl): boolean {
  let ok = true;
  // The element's ancestors, the root first.
  const path: XmlEl[] = [];
  let style: XmlEl | undefined;
  // `foreign`: some ancestor (or the element itself) is outside W_NS.
  const visit = (el: XmlEl, foreign: boolean): void => {
    if (!ok) return;
    const parent = path[path.length - 1];
    const grand = path[path.length - 2];
    if (el.ns !== W_NS) foreign = true;
    else {
      const parents = PROPERTY_PARENTS.get(el.local);
      if (parents) {
        if (foreign || parent?.ns !== W_NS || !parents.has(parent.local)) ok = false;
        // A paragraph mark's run properties: `w:pPr/w:rPr` only in a paragraph.
        else if (el.local === "rPr" && parent.local === "pPr" && grand?.local !== "p") ok = false;
        // Run highlight and shading inside a style: only where the reader reads them.
        const runLevel =
          (el.local === "highlight" || el.local === "shd") && parent?.local === "rPr";
        if (runLevel && style && !styleRunShadingAllowed(style, grand)) ok = false;
      }
    }
    const outer = style;
    if (el.ns === W_NS && el.local === "style") style = el;
    path.push(el);
    for (const c of childElements(el)) visit(c, foreign);
    path.pop();
    style = outer;
  };
  visit(root, false);
  return ok;
}

/**
 * The run highlight value one layer's `w:rPr` supplies, as the reader reads it
 * (`readRunProps`): the first highlight's value, else the first shading's fill as `shd:FILL`
 * unless it is `auto`, else nothing.
 */
function layerHighlight(rPr: XmlEl | undefined): string | undefined {
  if (!rPr) return undefined;
  const h = kid(rPr, "highlight", W_NS);
  const value = h ? nsAttr(h, W_NS, "val") : undefined;
  if (value !== undefined) return value;
  const s = kid(rPr, "shd", W_NS);
  const fill = s ? nsAttr(s, W_NS, "fill") : undefined;
  return fill !== undefined && fill.toLowerCase() !== "auto" ? `shd:${fill}` : undefined;
}

interface StyleEntry {
  readonly id: string | undefined;
  readonly type: string;
  /** The highlight value its own `w:rPr` supplies (`layerHighlight`). */
  readonly own: string | undefined;
  readonly basedOn: string | undefined;
}

/**
 * #1421: LibreOffice takes a style by its name, the reader by its id, and the two may pair a
 * paragraph with different styles in ways no list of names covers: LibreOffice maps Word's
 * built-in names case-insensitively (`heading 1`) and some of its own names onto its own
 * styles (`Default Paragraph Style` onto its default paragraph style), and renames others
 * (`Standard`, `Footnote` become `… (WW)`). Where it took two styles as one, it kept the last
 * one defined in every probe (N2, N4, N5, N7, RA_name_DPS_after, and the round-1 verdict's
 * N1). So whatever the names, a style the reader takes is the one LibreOffice shows unless a
 * later style of its type is folded into it. This returns the ids of the styles that could
 * give a run a highlight value the reader verifies while a later style of the same type gives
 * another: for a run that goes through one of them, which value a viewer shows cannot be read.
 * A paragraph style can when its chain (or, with none in the chain, the document defaults)
 * shows a highlight; a character style always can, since the paragraph's highlight shows
 * through it when it sets no highlight or shading of its own. Only a run whose value comes
 * from a style layer is judged by it (`DocxOrder`, #1421 round 2 O1): a run's own
 * `w:highlight` or filled `w:shd` sets its value whatever its styles are.
 */
function laterStyleMayDiffer(
  ordered: readonly StyleEntry[],
  byId: ReadonlyMap<string, StyleEntry>,
  defaults: string | undefined,
): Set<string> {
  const risky = new Set<string>();
  const chainValue = (s: StyleEntry): string | undefined => {
    const seen = new Set<StyleEntry>();
    for (let at: StyleEntry | undefined = s; at && !seen.has(at); ) {
      seen.add(at);
      if (at.own !== undefined) return at.own;
      at = at.basedOn === undefined ? undefined : byId.get(at.basedOn);
    }
    return undefined;
  };
  for (const type of ["paragraph", "character"]) {
    const later = new Set<string>();
    const all = ordered.filter((s) => s.type === type);
    for (let i = all.length - 1; i >= 0; i--) {
      const s = all[i] as StyleEntry;
      const chain = chainValue(s);
      const shown = type === "paragraph" ? (chain ?? defaults) : chain;
      const key = shown ?? "";
      const capable = type === "character" || (shown !== undefined && shown !== "none");
      if (capable && s.id !== undefined && [...later].some((v) => v !== key)) risky.add(s.id);
      later.add(key);
    }
  }
  return risky;
}

/** A highlight that shows something: any `w:highlight` but `none` (a missing value included). */
function showsHighlight(rPr: Parameters<typeof kids>[0]): boolean {
  return kids(rPr, "highlight", W_NS).some((h) => nsAttr(h, W_NS, "val") !== "none");
}

function scanShading(pkg: ReturnType<typeof openPackage>): {
  shading: DocxShading;
  order: DocxOrder;
} {
  let unreadable = false;
  let pattern = false;
  let nil = false;
  // The reader merges a run's layers (defaults, styles, its own) key by key, and a highlight
  // and a shading share one key. Some layer showing a highlight while another layer supplies
  // the shading the reader reports: the highlight is drawn over that shading, unseen (round 3).
  let highlighted = false;
  let shadingReported = false;
  // #1419 B3, #1421 round 2 G1: the reader applies whatever style a `w:rStyle` or `w:pStyle`
  // names, and follows `w:basedOn` to whatever style it names, with its highlight and its
  // shading. LibreOffice drops a character style's highlight, applies only a character style
  // through `w:rStyle` and only a paragraph style through `w:pStyle`, and drops a parent of
  // another type (C1 to C4). Style ids by type; the references, checked once all are known.
  const types = new Map<string, string>();
  const styleBase = new Map<string, string>();
  const refs: { readonly id: string; readonly want: string }[] = [];
  let defaultPara: string | undefined;
  // #1421 F2: LibreOffice builds styles by name, so two styles of one type and one name are one
  // style there, while the reader keys them by id.
  const styleNames = new Set<string>();
  // #1421: every style in order, by id as the reader keeps them, and the defaults' value.
  const ordered: StyleEntry[] = [];
  const entryById = new Map<string, StyleEntry>();
  let defaultsValue: string | undefined;
  let defaultsSeen = false;
  for (const name of shadingParts(pkg)) {
    const root = pkg.xml(name);
    if (!root) continue;
    // #1421 F1 and the allow-list: a property element where the reader does not read it.
    if (!propertyPathsAllowed(root)) unreadable = true;
    // #1421 round 2 G2: an element or attribute LibreOffice reads and the reader does not.
    if (!strictFree(root)) unreadable = true;
    // The part's root too (#1421 F3: two `w:docDefaults` are children of `w:styles`).
    for (const d of [root, ...descendants(root)]) {
      if (d.ns !== W_NS) continue;
      // #1419 B2: two of a container the reader (or, for `w:name`, this scan) takes the first of.
      const seen = new Set<string>();
      for (const c of childElements(d)) {
        if (c.ns !== W_NS || !SINGLE_CONTAINERS.has(c.local)) continue;
        if (seen.has(c.local)) unreadable = true;
        seen.add(c.local);
      }
      if (d.local === "style") {
        const id = nsAttr(d, W_NS, "styleId");
        const type = nsAttr(d, W_NS, "type") ?? "paragraph";
        const shows = kids(d, "rPr", W_NS).some(showsHighlight);
        // The reader's own default: a style with no type is a paragraph style.
        if (shows && type !== "paragraph") unreadable = true;
        // A style with no `w:name` takes its id as its name. Compared without case: LibreOffice
        // maps Word's built-in names (`heading 1`) to its own (`Heading 1`: N5). It kept `Same`
        // and `same` apart (N6), which this refuses all the same (fail-closed).
        const nameEl = kid(d, "name", W_NS);
        const shown = (nameEl ? nsAttr(nameEl, W_NS, "val") : undefined) ?? id;
        if (shown !== undefined) {
          const key = `${type}\u0000${shown.toLowerCase()}`;
          if (styleNames.has(key)) unreadable = true;
          styleNames.add(key);
        }
        const baseEl = kid(d, "basedOn", W_NS);
        const baseId = baseEl ? nsAttr(baseEl, W_NS, "val") : undefined;
        const entry: StyleEntry = {
          id,
          type,
          own: layerHighlight(kid(d, "rPr", W_NS)),
          basedOn: baseId,
        };
        ordered.push(entry);
        if (baseId !== undefined) refs.push({ id: baseId, want: type });
        if (id !== undefined) {
          entryById.set(id, entry);
          // Two styles of one id: the reader keeps the last; a viewer may keep the first.
          if (types.has(id)) unreadable = true;
          types.set(id, type);
          if (baseId !== undefined) styleBase.set(id, baseId);
          const isDefault = nsAttr(d, W_NS, "default");
          if (type === "paragraph" && (isDefault === "1" || isDefault === "true")) defaultPara = id;
        }
      }
      // The reader's defaults: the first `w:docDefaults` (a second is refused above).
      if (d.local === "docDefaults" && !defaultsSeen) {
        defaultsSeen = true;
        defaultsValue = layerHighlight(kid(kid(d, "rPrDefault", W_NS), "rPr", W_NS));
      }
      if (d.local === "rStyle" || d.local === "pStyle") {
        const id = nsAttr(d, W_NS, "val");
        if (id !== undefined)
          refs.push({ id, want: d.local === "rStyle" ? "character" : "paragraph" });
      }
      if (d.local !== "rPr") continue;
      // A child outside W_NS that holds no WordprocessingML property (Word 365's
      // `w14:ligatures` in the defaults) sets nothing the reader reads; one that holds a
      // property is refused by the allow-list above (#1421, narrowing #1419 note 2).
      const shds = kids(d, "shd", W_NS);
      const hls = kids(d, "highlight", W_NS);
      // Two in one run's properties: the reader takes the first; a viewer may show the other.
      if (hls.length > 1) unreadable = true;
      if (shds.length > 1) pattern = true;
      const hl = hls[0] === undefined ? undefined : nsAttr(hls[0], W_NS, "val");
      if (hl !== undefined && hl !== "none") highlighted = true;
      for (const s of shds) {
        const val = nsAttr(s, W_NS, "val");
        // A theme fill supersedes `w:fill`, which is all the reader keeps (round 2 B1).
        if (THEME_FILL.some((a) => nsAttr(s, W_NS, a) !== undefined)) pattern = true;
        else if (val === "nil") nil = true;
        else if (val !== "clear") pattern = true;
        else {
          const fill = nsAttr(s, W_NS, "fill");
          // No fill, or `auto`: no shading shown, and the reader reports none for this layer,
          // so a fill from a layer below shows in the reader's value only (round 3).
          if (fill === undefined || fill.toLowerCase() === "auto") nil = true;
          else if (hl === undefined) shadingReported = true;
        }
      }
    }
  }
  // A reference to a style of another type (G1). With it, a run's `w:rStyle` chain holds only
  // character styles, none of which may show a highlight (B3), so #1419 B3's own walk of that
  // chain is no longer needed. A reference to no style is not refused: the reader applies none.
  for (const { id, want } of refs) {
    const type = types.get(id);
    if (type !== undefined && type !== want) unreadable = true;
  }
  const order: DocxOrder = {
    risky: laterStyleMayDiffer(ordered, entryById, defaultsValue),
    basedOn: styleBase,
    types,
    defaultPara,
  };
  const shading: DocxShading = unreadable
    ? "unreadable"
    : pattern
      ? "pattern"
      : nil || (highlighted && shadingReported)
        ? "nil"
        : "clear";
  return { shading, order };
}

/** Range markup a table or row may hold between its rows or cells; it draws nothing. */
const RANGE_MARKUP = [
  "bookmarkStart",
  "bookmarkEnd",
  "commentRangeStart",
  "commentRangeEnd",
  "permStart",
  "permEnd",
  "proofErr",
] as const;
const TABLE_CHILDREN: ReadonlySet<string> = new Set(["tblPr", "tblGrid", "tr", ...RANGE_MARKUP]);
const ROW_CHILDREN: ReadonlySet<string> = new Set(["tblPrEx", "trPr", "tc", ...RANGE_MARKUP]);

/** Row properties that move a row's cells off the grid, or the row off the page. */
const ROW_UNPLACED: ReadonlySet<string> = new Set([
  "gridBefore",
  "gridAfter",
  "hidden",
  "ins",
  "del",
]);
/** Cell properties that merge a cell, or insert, delete or merge it as a tracked change. */
const CELL_UNPLACED: ReadonlySet<string> = new Set([
  "vMerge",
  "hMerge",
  "cellIns",
  "cellDel",
  "cellMerge",
]);

/** Every child is in the main namespace and one the reader reads or that draws nothing. */
function plainChildren(el: Parameters<typeof childElements>[0], allowed: ReadonlySet<string>) {
  return childElements(el).every((c) => c.ns === W_NS && allowed.has(c.local));
}

/**
 * Walk the body in the docx reader's own order (`readBlocks`: paragraphs, tables row by row
 * and cell by cell, content controls and custom XML), numbering paragraphs as it pushes them.
 */
function scanDocxLayout(
  pkg: ReturnType<typeof openPackage>,
  doc: DocxDocument,
): DocxTableLayout[] | undefined {
  const main = pkg.xml(pkg.main);
  const body = kid(main, "body", W_NS);
  if (!main || !body) ooxmlFail("DOCX_PART");
  // #1421 round 2 G2: a Strict element (a row, a cell, a paragraph: T2) or attribute that
  // LibreOffice reads and the reader skips: nothing can be placed.
  if (!strictFree(main)) return undefined;
  let para = 0;
  const tables: DocxTableLayout[] = [];
  const walk = (container: Parameters<typeof childElements>[0], depth: number): void => {
    for (const c of childElements(container)) {
      if (c.ns !== W_NS) continue;
      if (c.local === "p") para++;
      else if (c.local === "tbl") {
        let merged = false;
        let nested = false;
        const cells: number[][][] = [];
        // #1419 B1: the reader takes rows from `w:tbl/w:tr` and cells from `w:tr/w:tc` only, so
        // an empty row or cell in a `w:sdt`, a `w:customXml` or any other wrapper is left out of
        // its model while a viewer draws it: the table cannot be placed.
        if (!plainChildren(c, TABLE_CHILDREN)) merged = true;
        // Every property container counts, not the first only: a viewer may apply a second one.
        if (kids(c, "tblPr", W_NS).length > 1) merged = true;
        for (const tr of kids(c, "tr", W_NS)) {
          if (!plainChildren(tr, ROW_CHILDREN)) merged = true;
          const trPrs = kids(tr, "trPr", W_NS);
          if (trPrs.length > 1) merged = true;
          // A skipped grid column; a hidden row; a row inserted or deleted as a tracked change,
          // which a viewer may draw or not (#1419 re-attack).
          for (const trPr of trPrs)
            if (childElements(trPr).some((p) => p.ns === W_NS && ROW_UNPLACED.has(p.local)))
              merged = true;
          const row: number[][] = [];
          for (const tc of kids(tr, "tc", W_NS)) {
            const tcPrs = kids(tc, "tcPr", W_NS);
            if (tcPrs.length > 1) merged = true;
            for (const tcPr of tcPrs) {
              for (const span of kids(tcPr, "gridSpan", W_NS))
                if (nsAttr(span, W_NS, "val") !== "1") merged = true;
              if (childElements(tcPr).some((p) => p.ns === W_NS && CELL_UNPLACED.has(p.local)))
                merged = true;
            }
            const start = para;
            const before = tables.length;
            walk(tc, depth + 1);
            if (tables.length > before) nested = true;
            row.push(Array.from({ length: para - start }, (_, k) => start + k));
          }
          cells.push(row);
        }
        tables.push({ depth, merged, nested, cells });
      } else if (c.local === "sdt") walk(kid(c, "sdtContent", W_NS) ?? c, depth);
      else if (c.local === "customXml") walk(c, depth);
    }
  };
  walk(body, 0);
  // The walk must agree with the reader's model, cell by cell, or nothing is placed.
  if (para !== doc.paragraphs.length || tables.length !== doc.tables.length) return undefined;
  for (const [k, t] of tables.entries()) {
    const model = doc.tables[k]?.rows ?? [];
    if (model.length !== t.cells.length) return undefined;
    for (const [r, row] of t.cells.entries()) {
      if ((model[r]?.length ?? -1) !== row.length) return undefined;
      for (const [c, idx] of row.entries()) {
        const joined = idx.map((i) => (doc.paragraphs[i] as DocxParagraph).text).join("\n");
        if (joined !== model[r]?.[c]) return undefined;
      }
    }
  }
  return tables;
}

type CellAt = { readonly table: number; readonly row: number; readonly col: number };

/** Find the cell a `docx.tableCell` check names. */
function locateCell(model: DocxModel, p: Record<string, unknown>): CellAt | Outcome {
  const { doc, layout } = model;
  if (!layout) return "unknown";
  const top = layout.flatMap((t, k) => (t.depth === 0 ? [k] : []));
  let k: number;
  if (typeof p.table === "number") {
    if (p.table > top.length) return "differs";
    k = top[p.table - 1] as number;
  } else {
    const header = (p.table as { header: string }).header.trim();
    const hits = top.filter((i) =>
      (doc.tables[i]?.rows[0] ?? []).some((cell) => cell.trim() === header),
    );
    if (hits.length === 0) return "differs";
    if (hits.length > 1) return "unknown";
    k = hits[0] as number;
  }
  const t = layout[k] as DocxTableLayout;
  const tableRows = (doc.tables[k] as { rows: readonly (readonly string[])[] }).rows;
  // Columns are numbered only in a plain grid: no merged cells, no nested table, equal rows.
  if (t.merged || t.nested) return "unknown";
  if (tableRows.some((r) => r.length !== (tableRows[0] as readonly string[]).length))
    return "unknown";
  const row = p.row as number;
  if (row > tableRows.length) return "differs";
  let col: number;
  if (typeof p.col === "number") col = p.col;
  else {
    const name = (p.col as string).trim();
    const hits = (tableRows[0] ?? []).flatMap((cell, i) => (cell.trim() === name ? [i + 1] : []));
    if (hits.length === 0) return "differs";
    if (hits.length > 1) return "unknown";
    col = hits[0] as number;
  }
  if (col > (tableRows[row - 1] as readonly string[]).length) return "differs";
  return { table: k, row: row - 1, col: col - 1 };
}

/** Word's highlight palette (`ST_HighlightColor`), as upper-case hex. */
const HIGHLIGHT_HEX: Readonly<Record<string, string>> = {
  black: "000000",
  blue: "0000FF",
  cyan: "00FFFF",
  green: "00FF00",
  magenta: "FF00FF",
  red: "FF0000",
  yellow: "FFFF00",
  white: "FFFFFF",
  darkBlue: "000080",
  darkCyan: "008080",
  darkGreen: "008000",
  darkMagenta: "800080",
  darkRed: "800000",
  darkYellow: "808000",
  darkGray: "808080",
  lightGray: "C0C0C0",
};

/**
 * A run's highlight as shown: `none`, an upper-case hex, or `unknown` (a value the gate cannot
 * map, or shading whose pattern makes the reader's value unreliable: `DocxShading`).
 */
function highlightOf(value: string | undefined, shading: DocxShading): string {
  if (shading === "unreadable") return "unknown";
  if (value === undefined || value === "none") return shading === "pattern" ? "unknown" : "none";
  if (value.startsWith("shd:")) {
    if (shading !== "clear") return "unknown";
    const fill = value.slice(4).toUpperCase();
    return HEX6.test(fill) ? fill : "unknown";
  }
  return HIGHLIGHT_HEX[value] ?? "unknown";
}

/** White on the page's white: not a highlight anyone sees, unless the check names white. */
const WHITE = "FFFFFF";

/**
 * #1421 round 2 G3: which of a paragraph's run characters (`runChars` of them, in run order)
 * may be a field's stored result. The reader marks them by leaving them out of
 * `textOutsideFields`, which is `text` with those characters removed; where the text repeats,
 * more than one set of characters may have been removed. A character is outside every field
 * result only when every way of finding `textOutsideFields` in `text` keeps it: the leftmost
 * and the rightmost match put the same character of `textOutsideFields` there. Every other
 * character is returned. When `text` does not end with the runs' characters (the reader puts
 * only a page-break-before mark ahead of them), every character is returned.
 */
function fieldResultChars(q: DocxParagraph, runChars: number): Set<number> {
  const text = [...q.text];
  const plain = [...q.textOutsideFields];
  const out = new Set<number>();
  const offset = text.length - runChars;
  const runText = q.runs.map((r) => r.text).join("");
  const every = () => new Set(Array.from({ length: runChars }, (_, i) => i));
  if (offset < 0 || text.slice(offset).join("") !== runText) return every();
  if (plain.length === text.length) return out;
  const left: number[] = [];
  for (let i = 0, j = 0; j < plain.length; i++) {
    if (i >= text.length) return every();
    if (text[i] === plain[j]) left[j++] = i;
  }
  const right: number[] = [];
  for (let i = text.length - 1, j = plain.length - 1; j >= 0; i--) {
    if (i < 0) return every();
    if (text[i] === plain[j]) right[j--] = i;
  }
  const kept = new Set<number>();
  for (let j = 0; j < plain.length; j++) if (left[j] === right[j]) kept.add(left[j] as number);
  for (let i = 0; i < runChars; i++) if (!kept.has(i + offset)) out.add(i);
  return out;
}

/** A style and its `w:basedOn` ancestors (a cycle stops the walk; the reader refuses one). */
function styleChain(order: DocxOrder, id: string | undefined): string[] {
  const out: string[] = [];
  for (let at = id; at !== undefined && !out.includes(at); at = order.basedOn.get(at)) out.push(at);
  return out;
}

/**
 * #1421 round 2 O1: does a run go through a style a later style may stand in for? Its styles
 * are its `w:rStyle` chain and its paragraph's `w:pStyle` chain, or the default paragraph
 * style's when the paragraph names none or names a style that does not exist (the reader then
 * applies no style, and a viewer may apply its default).
 */
function throughRisky(
  order: DocxOrder,
  pStyle: string | undefined,
  rStyle: string | undefined,
): boolean {
  if (order.risky.size === 0) return false;
  const ids = [...styleChain(order, rStyle), ...styleChain(order, pStyle ?? order.defaultPara)];
  if (pStyle !== undefined && !order.types.has(pStyle))
    ids.push(...styleChain(order, order.defaultPara));
  return ids.some((id) => order.risky.has(id));
}

/**
 * A note's element tokens as the body reader reads the same elements in a run (`readRun` in
 * `docx-document.ts`), so a note occurrence is found exactly where a body one would be (#1415
 * round 2 B2). A soft hyphen is not shown, so it reads as nothing.
 */
const NOTE_TOKEN_TEXT: Readonly<Record<string, string>> = {
  tab: "\t",
  ptab: "\t",
  br: "\n",
  cr: "\n",
  pageBreak: "\f",
  noBreakHyphen: "-",
  softHyphen: "",
};

/** A note paragraph's text, to find the named text there. */
function noteTexts(doc: DocxDocument): string[] {
  const { footnotes, endnotes, comments } = doc.notes;
  return [...footnotes, ...endnotes, ...comments].flatMap((n) =>
    n.paragraphs.map((p) =>
      // The pinned reader emits no other token; were one added, it reads as a line break.
      p.map((tok) => (typeof tok === "string" ? tok : (NOTE_TOKEN_TEXT[tok.el] ?? "\n"))).join(""),
    ),
  );
}

function docxPictures(doc: DocxDocument): string[] {
  const parts = (s: DocxSection) => [...s.headers, ...s.footers].flatMap((f) => f.paragraphs);
  return [...doc.paragraphs, ...doc.sections.flatMap(parts)].flatMap((p) =>
    p.imagesAt.map((i) => i.sha256),
  );
}

// ---------------------------------------------------------------------------
// The new check kinds
// ---------------------------------------------------------------------------

type NewReader = "docx" | "xlsx-document" | "pptx" | "csv" | "text";

interface KindDef {
  readonly reader: NewReader;
  readonly params: Readonly<Record<string, Validator>>;
  readonly run: (model: never, p: Record<string, unknown>) => Outcome;
}

function kind<M>(def: {
  reader: NewReader;
  params: Readonly<Record<string, Validator>>;
  run: (model: M, p: Record<string, unknown>) => Outcome;
}): KindDef {
  return def as KindDef;
}

function normalizer(p: Record<string, unknown>): (s: string) => string {
  return (s) => {
    let t = s;
    if (p.collapseWhitespace === true) t = t.replace(/\s+/g, " ").trim();
    if (p.caseInsensitive === true) t = t.toLowerCase();
    return t;
  };
}

export const VOCABULARY_CHECKS: Readonly<Record<string, KindDef>> = {
  "docx.tableCell": kind<DocxModel>({
    reader: "docx",
    params: { table: tableSel, row: posInt, col: colSel, text },
    run(model, p) {
      const at = locateCell(model, p);
      if (typeof at === "string") return at;
      const cell = model.doc.tables[at.table]?.rows[at.row]?.[at.col];
      if (cell === undefined) return "unknown";
      // #1421 round 2 G3: a field in the cell. LibreOffice recomputes many fields on load
      // (`PAGE` showed `1` where the reader read `42`: T1, T5), and shows a result even where
      // none is stored (T6), so the cell's text as shown cannot be read. A field instruction
      // (`fieldsAt`) is in every paragraph whose text the reader marks as a result.
      const paras = model.layout?.[at.table]?.cells[at.row]?.[at.col] ?? [];
      for (const i of paras) {
        const q = model.doc.paragraphs[i] as DocxParagraph;
        const source = model.sources?.get(q);
        if (!source || source.openField || q.fieldsAt.length > 0) return "unknown";
      }
      return cell === p.text ? "holds" : "differs";
    },
  }),
  "docx.highlight": kind<DocxModel>({
    reader: "docx",
    params: { text: str, "color?": color },
    run({ doc, shading, order, sources, visibility }, p) {
      const needle = p.text as string;
      // #1421 round 2: this module's walk must agree with the reader's (`mirrorDocument`), and
      // which headers and footers are drawn must be readable (`partVisibility`).
      if (!sources || !visibility) return "unknown";
      // Occurrences on the first page's body or drawn parts, and in parts drawn only on a
      // page that may not exist (#1421 round 2 G4).
      const out: Outcome[] = [];
      const maybe: Outcome[] = [];
      const judge = (q: DocxParagraph, into: Outcome[]) => {
        const source = sources.get(q) as ParaSource;
        const cs = q.runs.flatMap((r, k) => [...r.text].map((ch) => ({ ch, run: r, k })));
        const flat = cs.map((c) => c.ch).join("");
        const width = [...needle].length;
        const results = fieldResultChars(q, cs.length);
        for (let at = flat.indexOf(needle); at >= 0; at = flat.indexOf(needle, at + 1)) {
          // `indexOf` counts UTF-16 units; `cs` holds code points. Map the unit offset.
          const start = [...flat.slice(0, at)].length;
          const each: Outcome[] = [];
          for (let i = start; i < start + width; i++) {
            const c = cs[i] as (typeof cs)[number];
            // #1421 round 2 G3: a character that may be a field's stored result. LibreOffice
            // recomputes many fields on load and shows other text there (F1, F3, F4, F5).
            if (source.openField || results.has(i)) {
              each.push("unknown");
              continue;
            }
            // A space between highlighted words is not judged: only the characters shown.
            if (/\s/.test(c.ch)) continue;
            // #1421 round 2 O1: a value from a style layer, through a style a later one may
            // stand in for.
            const run = source.runs[c.k] as RunSource;
            if (!run.direct && throughRisky(order, source.pStyle, run.rStyle)) {
              each.push("unknown");
              continue;
            }
            const h = highlightOf(c.run.props.highlight, shading);
            if (h === "none") each.push("differs");
            else if (h === "unknown") each.push("unknown");
            else if (p.color === undefined) each.push(h === WHITE ? "differs" : "holds");
            else each.push(colorOutcome(h, p.color as string));
          }
          into.push(each.length === 0 ? "unknown" : all(each));
        }
      };
      // Every occurrence: the body, its tables, every header and footer that is drawn.
      for (const q of doc.paragraphs) judge(q, out);
      for (const s of doc.sections)
        for (const part of [...s.headers, ...s.footers]) {
          const v = visibility.get(part);
          if (v === "hidden") continue;
          for (const q of part.paragraphs) judge(q, v === "shown" ? out : maybe);
        }
      // Footnotes, endnotes and comments: the reader keeps no formatting there.
      if (noteTexts(doc).some((t) => t.includes(needle))) out.push("unknown");
      // A part that may not be drawn neither verifies on its own nor refutes: its occurrence
      // may not be on any page.
      const unsure = maybe.map((o): Outcome => (o === "holds" ? "holds" : "unknown"));
      if (out.length === 0) return maybe.length === 0 ? "differs" : "unknown";
      return all([...out, ...unsure]);
    },
  }),
  "docx.mediaDigest": kind<DocxModel>({
    reader: "docx",
    params: { sha256 },
    run({ doc }, p) {
      const pics = docxPictures(doc);
      if (pics.includes(p.sha256 as string)) return "holds";
      // A picture the reader could not hash (linked, or no blip) may be the one named.
      return pics.includes("") ? "unknown" : "differs";
    },
  }),
  "pptx.mediaDigest": kind<PptxDocument>({
    reader: "pptx",
    params: { sha256, "slides?": slideSel },
    run(doc, p) {
      const slides = p.slides === undefined ? [...doc.slides] : selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      const want = p.sha256 as string;
      let unhashed = false;
      for (const s of slides) {
        if (s.mediaParts.some((m) => m.sha256 === want)) return "holds";
        for (const sh of s.shapes) {
          if (sh.kind !== "picture") continue;
          if (sh.imageSha256 === want) return "holds";
          if (!sh.imageSha256) unhashed = true;
        }
      }
      return unhashed ? "unknown" : "differs";
    },
  }),
  "xlsx.headerRow": kind<XlsxDocument>({
    reader: "xlsx-document",
    params: { columns: strs, "row?": posInt },
    run(doc, p) {
      const row = (p.row as number | undefined) ?? 1;
      const want = p.columns as string[];
      const out: Outcome[] = want.map((name, i) => {
        const v = cellValue(doc, `${colLetters(i)}${row}`);
        return v === undefined ? "unknown" : v === name ? "holds" : "differs";
      });
      // Nothing else in the row: a header row of exactly these columns.
      for (const at of Object.keys(doc.cells)) {
        const ref = parseRef(at);
        if (!ref || ref.row !== row || ref.col < want.length) continue;
        const v = cellValue(doc, at);
        out.push(v === undefined ? "unknown" : v === "" ? "holds" : "differs");
      }
      return all(out);
    },
  }),
  "csv.table": kind<TextDocument>({
    reader: "csv",
    params: {
      delimiter: oneOf(...CSV_DELIMITERS),
      quoting: oneOf(...CSV_QUOTINGS),
      header: fields,
      "rows?": rows,
    },
    run(doc, p) {
      const records = parseCsv(doc.text, p as unknown as CsvDialect);
      if (records === "malformed") return "unknown";
      const same = (a: readonly string[], b: readonly string[]) =>
        a.length === b.length && a.every((x, i) => x === b[i]);
      if (!same(records[0] ?? [], p.header as string[])) return "differs";
      if (p.rows === undefined) return "holds";
      const want = p.rows as string[][];
      const got = records.slice(1);
      return got.length === want.length && got.every((r, i) => same(r, want[i] as string[]))
        ? "holds"
        : "differs";
    },
  }),
  "text.equals": kind<TextDocument>({
    reader: "text",
    params: { text: str, "caseInsensitive?": isTrue, "collapseWhitespace?": isTrue },
    run(doc, p) {
      const norm = normalizer(p);
      return norm(doc.text) === norm(p.text as string) ? "holds" : "differs";
    },
  }),
  "text.lineContains": kind<TextDocument>({
    reader: "text",
    params: { text: lineText, "caseInsensitive?": isTrue, "collapseWhitespace?": isTrue },
    run(doc, p) {
      const norm = normalizer(p);
      const needle = norm(p.text as string);
      return textLines(doc.text).some((line) => norm(line).includes(needle)) ? "holds" : "differs";
    },
  }),
  "text.lineCount": kind<TextDocument>({
    reader: "text",
    params: { lines: posInt },
    run: (doc, p) => (textLines(doc.text).length === p.lines ? "holds" : "differs"),
  }),
};

// ---------------------------------------------------------------------------
// The spec
// ---------------------------------------------------------------------------

const SPEC_KEYS = new Set(["reader", "instructionSha256", "checks", "seed", "uncertain", "limits"]);
const SEED_PATH = /^osworld\/seed\/home\/user\/[^/][^\0]*$/;
const SEALED: ReadonlySet<string> = new Set(["xlsx-document", "docx", "pptx"]);

/** Does this spec use only version 3's vocabulary? Then version 3 decides it. */
export function usesV3Vocabulary(spec: unknown): boolean {
  return instructionSpecProblem(spec) === undefined;
}

function paramsOf(name: string): { reader: string; params: Readonly<Record<string, Validator>> } {
  const v3 = (CHECKS as Record<string, { reader: string; params: Record<string, Validator> }>)[
    name
  ];
  if (v3) return v3;
  return VOCABULARY_CHECKS[name] as KindDef;
}

function checkProblem(raw: unknown, index: number, reader: string): string | undefined {
  const where = `spec.checks[${index}]`;
  if (!isObj(raw)) return `${where} must be an object`;
  const known =
    typeof raw.check === "string" &&
    (Object.hasOwn(CHECKS, raw.check) || Object.hasOwn(VOCABULARY_CHECKS, raw.check));
  if (!known) return `${where}.check must be a known check kind`;
  const def = paramsOf(raw.check as string);
  if (def.reader !== reader) return `${where} is a ${def.reader} check, not ${reader}`;
  const allowed = new Map(
    Object.entries(def.params).map(([k, v]) => [
      k.replace(/\?$/, ""),
      { v, optional: k.endsWith("?") },
    ]),
  );
  for (const key of Object.keys(raw)) {
    if (key === "check") continue;
    const param = allowed.get(key);
    if (!param) return `${where} has an unknown field ${JSON.stringify(key)}`;
    if (!param.v(raw[key])) return `${where}.${key} is not valid`;
  }
  for (const [key, { optional }] of allowed)
    if (!optional && !(key in raw)) return `${where}.${key} is required`;
  return undefined;
}

/** Version 4's spec rules: version 3's, with the new readers and check kinds. */
export function vocabularySpecProblem(spec: unknown): string | undefined {
  if (usesV3Vocabulary(spec)) return undefined;
  if (!isObj(spec)) return "spec must be an object";
  for (const key of Object.keys(spec))
    if (!SPEC_KEYS.has(key)) return `spec has an unknown field ${JSON.stringify(key)}`;
  const reader = spec.reader as VocabularyReaderId;
  if (!(VOCABULARY_READERS as readonly unknown[]).includes(reader))
    return `spec.reader must be one of ${VOCABULARY_READERS.join(", ")}`;
  if (typeof spec.instructionSha256 !== "string" || !SHA256.test(spec.instructionSha256))
    return "spec.instructionSha256 must be a lowercase sha256 hex digest";
  if (spec.limits !== undefined && !(Array.isArray(spec.limits) && spec.limits.every(str)))
    return "spec.limits must be an array of strings";
  const hasChecks = spec.checks !== undefined;
  const hasUncertain = spec.uncertain !== undefined;
  if (hasChecks === hasUncertain) return "spec must have exactly one of checks and uncertain";
  if (reader === "none" && !hasUncertain)
    return 'spec.reader "none" is allowed only with uncertain';
  if (spec.seed !== undefined) {
    if (!hasChecks || !SEALED.has(reader))
      return "spec.seed is allowed only with checks on an xlsx-document, docx or pptx reader";
    if (
      typeof spec.seed !== "string" ||
      !SEED_PATH.test(spec.seed) ||
      spec.seed.split("/").some((seg) => seg === ".." || seg === ".")
    )
      return "spec.seed must be a guest path under osworld/seed/home/user/";
  }
  if (hasUncertain) {
    const u = spec.uncertain;
    if (!isObj(u) || Object.keys(u).some((k) => k !== "reason" && k !== "detail"))
      return "spec.uncertain must be { reason, detail }";
    if (!(UNCERTAIN_REASONS as readonly unknown[]).includes(u.reason))
      return `spec.uncertain.reason must be one of ${UNCERTAIN_REASONS.join(", ")}`;
    if (!str(u.detail)) return "spec.uncertain.detail must be a non-empty string";
    return undefined;
  }
  const checks = spec.checks;
  if (!Array.isArray(checks) || checks.length === 0) return "spec.checks must be a non-empty array";
  for (const [i, c] of checks.entries()) {
    const problem = checkProblem(c, i, reader);
    if (problem) return problem;
  }
  return undefined;
}

/** File names the `csv` and `text` readers read. */
const TEXT_STATE_NAME: Readonly<Record<"csv" | "text", RegExp>> = {
  csv: /\.(csv|tsv|txt)$/i,
  text: /\.(txt|text|md|log|csv|tsv)$/i,
};

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

type Model = DocxModel | PptxDocument | XlsxDocument | TextDocument | Uint8Array;

/** Read the persisted state with the spec's reader; a refusal is `uncertain` STATE_CORRUPT. */
function readModel(bytes: Uint8Array, reader: VocabularyReaderId): Model {
  try {
    switch (reader) {
      case "xlsx-document":
        return readXlsxDocument(bytes);
      case "docx":
        return readDocxModel(bytes);
      case "pptx":
        return readPptxDocument(bytes);
      case "csv":
      case "text":
        return readTextDocument(bytes);
      case "libreoffice-profile":
        return bytes;
      case "none":
        throw new StateCorruptError("no gate reader reads this output");
    }
  } catch (error) {
    if (error instanceof XlsxError || error instanceof OoxmlError || error instanceof TextError)
      throw new StateCorruptError(
        `persisted document is not readable by ${reader} (${error.code})`,
      );
    throw error;
  }
}

function runChecks(model: Model, reader: VocabularyReaderId, checks: readonly Check[]): Outcome[] {
  return checks.map((c) => {
    const p = c as Record<string, unknown>;
    const added = Object.hasOwn(VOCABULARY_CHECKS, c.check)
      ? VOCABULARY_CHECKS[c.check]
      : undefined;
    if (added) return added.run(model as never, p);
    const v3 = Object.hasOwn(CHECKS, c.check) ? CHECKS[c.check] : undefined;
    if (!v3) return "unknown";
    // Version 3's docx kinds judge the reader's document itself.
    const native = reader === "docx" ? (model as DocxModel).doc : model;
    return v3.run(native as never, p) as Outcome;
  });
}

// --- The seed diff and the audit, with the new kinds' targets left out on both sides ---------

const of = (checks: readonly Check[], name: string) => checks.filter((c) => c.check === name);

/** The first sheet without the header rows the checks name. */
function withoutHeaderRows(sheets: SheetStructure[], checks: readonly Check[]): SheetStructure[] {
  const headerRows = of(checks, "xlsx.headerRow").map((c) => (c.row as number | undefined) ?? 1);
  if (headerRows.length === 0 || sheets.length === 0) return sheets;
  const [first, ...rest] = sheets as [SheetStructure, ...SheetStructure[]];
  if (first.cells === undefined) return sheets;
  const cells = new Map(
    [...first.cells].filter(([at]) => !headerRows.includes(parseRef(at)?.row ?? -1)),
  );
  return [{ ...first, cells }, ...rest];
}

/**
 * A checked cell's paragraph with its text left out and everything else kept: its pictures,
 * fields and note references stay, so the seed diff still sees one added there (#1415 round 1
 * B1). Positions within the paragraph (`before`) are the cell's text, so they are left out too.
 */
function textBlanked(p: DocxParagraph): DocxParagraph {
  return {
    ...p,
    runs: [],
    text: "",
    textOutsideFields: "",
    fieldsAt: p.fieldsAt.map((f) => ({ ...f, before: "" })),
    noteRefs: p.noteRefs.map((r) => ({ ...r, before: "" })),
    imagesAt: p.imagesAt.map((img) => ({ ...img, before: "" })),
  };
}

/**
 * A docx model without the checked table cells' text and without the checked pictures;
 * undefined: a cell cannot be placed.
 */
function docxWithoutTargets(model: DocxModel, checks: readonly Check[]): DocxDocument | undefined {
  const { doc, layout } = model;
  const blankParas = new Set<number>();
  const blank = new Set<string>();
  for (const c of of(checks, "docx.tableCell")) {
    const at = locateCell(model, c as Record<string, unknown>);
    if (typeof at === "string" || !layout) return undefined;
    for (const i of layout[at.table]?.cells[at.row]?.[at.col] ?? []) blankParas.add(i);
    blank.add(`${at.table}/${at.row}/${at.col}`);
  }
  const digests = new Set(of(checks, "docx.mediaDigest").map((c) => c.sha256 as string));
  const strip = (p: DocxParagraph): DocxParagraph =>
    digests.size === 0
      ? p
      : { ...p, imagesAt: p.imagesAt.filter((img) => !digests.has(img.sha256)) };
  return {
    ...doc,
    paragraphs: doc.paragraphs.map((p, i) => strip(blankParas.has(i) ? textBlanked(p) : p)),
    tables: doc.tables.map((t, k) => ({
      rows: t.rows.map((r, ri) => r.map((cell, ci) => (blank.has(`${k}/${ri}/${ci}`) ? "" : cell))),
    })),
    sections: doc.sections.map((s) => ({
      ...s,
      headers: s.headers.map((h) => ({ ...h, paragraphs: h.paragraphs.map(strip) })),
      footers: s.footers.map((f) => ({ ...f, paragraphs: f.paragraphs.map(strip) })),
    })),
  };
}

/**
 * Both decks without the checked pictures and media: on the slides a `pptx.mediaDigest` check
 * names (every slide when it names none), pictures with that digest and media parts with it
 * are left out on both sides, and as many media shapes as media parts with it were added.
 */
function pptxWithoutTargets(
  seed: PptxDocument,
  saved: PptxDocument,
  checks: readonly Check[],
): [PptxDocument, PptxDocument] {
  const named = new Map<number, Set<string>>();
  for (const c of of(checks, "pptx.mediaDigest"))
    for (const i of slideIndices(c.slides, seed.slides.length)) {
      const set = named.get(i) ?? new Set<string>();
      set.add(c.sha256 as string);
      named.set(i, set);
    }
  if (named.size === 0) return [seed, saved];
  const strip = (s: PptxSlide, digests: Set<string>, dropMedia: number): PptxSlide => {
    let mediaLeft = dropMedia;
    const shapes: PptxShape[] = [];
    for (let j = s.shapes.length - 1; j >= 0; j--) {
      const sh = s.shapes[j] as PptxShape;
      if (sh.kind === "picture" && sh.imageSha256 !== undefined && digests.has(sh.imageSha256))
        continue;
      if (sh.kind === "media" && mediaLeft > 0) {
        mediaLeft--;
        continue;
      }
      shapes.unshift(sh);
    }
    const mediaParts = s.mediaParts.filter((m) => !digests.has(m.sha256));
    return { ...s, shapes, mediaParts, media: mediaParts.map((m) => m.target) };
  };
  const a: PptxSlide[] = [];
  const b: PptxSlide[] = [...saved.slides];
  seed.slides.forEach((s, i) => {
    const digests = named.get(i);
    const t = saved.slides[i];
    if (!digests || !t) {
      a.push(s);
      return;
    }
    const count = (x: PptxSlide) => x.mediaParts.filter((m) => digests.has(m.sha256)).length;
    const added = Math.max(0, count(t) - count(s));
    a.push(strip(s, digests, 0));
    b[i] = strip(t, digests, added);
  });
  return [
    { ...seed, slides: a },
    { ...saved, slides: b },
  ];
}

function sealDiff(
  bytes: Uint8Array,
  model: Model,
  spec: VocabularySpec,
  seal: Uint8Array,
): SeedDiff {
  const checks = spec.checks ?? [];
  try {
    switch (spec.reader) {
      case "xlsx-document":
        return xlsxSeedDiff(
          withoutHeaderRows(readXlsxStructure(seal), checks),
          withoutHeaderRows(readXlsxStructure(bytes), checks),
          checks,
        );
      case "docx": {
        const a = docxWithoutTargets(readDocxModel(seal), checks);
        const b = docxWithoutTargets(model as DocxModel, checks);
        if (!a || !b)
          return { outcome: "unknown", why: "a checked table cell cannot be placed on both sides" };
        return docxSeedDiff(a, b, checks);
      }
      case "pptx": {
        const [a, b] = pptxWithoutTargets(readPptxDocument(seal), model as PptxDocument, checks);
        return pptxSeedDiff(a, b, checks);
      }
      default:
        return { outcome: "unknown", why: "this reader has no seed comparison" };
    }
  } catch {
    return {
      outcome: "unknown",
      why: "the sealed seed or the saved document is not readable for the comparison",
    };
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function numbered(indices: readonly number[]): string {
  return indices.map((i) => String(i + 1)).join(", ");
}

/** Version 2's decision rule, over version 4's vocabulary. */
function decideV2Rule(bytes: Uint8Array, spec: VocabularySpec, seal?: SealedSeed): OracleOutput {
  if (spec.uncertain)
    return {
      status: "uncertain",
      reasons: [`the instruction spec marks this task uncertain (${spec.uncertain.reason})`],
    };
  const checks = spec.checks ?? [];
  if (checks.length === 0)
    return { status: "uncertain", reasons: ["the instruction spec has no checks"] };
  if (spec.seed !== undefined && seal === undefined)
    return {
      status: "uncertain",
      reasons: ["the sealed seed is missing: nothing to compare with"],
    };
  if (seal?.inPlace && sameBytes(seal.bytes, bytes))
    return {
      status: "refuted",
      reasons: [
        "the saved document is byte-identical to its sealed seed: the instruction's change is not in it",
      ],
    };
  const model = readModel(bytes, spec.reader);
  const outcomes = runChecks(model, spec.reader, checks);
  const total = outcomes.length;
  const differs = outcomes.flatMap((o, i) => (o === "differs" ? [i] : []));
  const unknown = outcomes.flatMap((o, i) => (o === "unknown" ? [i] : []));
  if (differs.length > 0)
    return {
      status: "refuted",
      reasons: [
        `check(s) ${numbered(differs)} of ${total} do not hold in the persisted ${spec.reader} state`,
      ],
    };
  const diff = seal ? sealDiff(bytes, model, spec, seal.bytes) : undefined;
  if (diff?.outcome === "changed")
    return {
      status: "refuted",
      reasons: [
        `the saved document differs from its sealed seed outside the checked targets: ${diff.why}`,
      ],
    };
  if (unknown.length > 0)
    return {
      status: "uncertain",
      reasons: [
        `check(s) ${numbered(unknown)} of ${total} cannot be judged from the persisted ${spec.reader} state`,
      ],
    };
  if (diff?.outcome === "unknown")
    return {
      status: "uncertain",
      reasons: [`the comparison with the sealed seed cannot decide: ${diff.why}`],
    };
  if (seal?.inPlace) {
    let seedModel: Model | undefined;
    try {
      seedModel = readModel(seal.bytes, spec.reader);
    } catch {
      seedModel = undefined;
    }
    if (seedModel === undefined)
      return {
        status: "uncertain",
        reasons: [
          `the ${spec.reader} reader cannot read the sealed seed, so whether the checks also hold on the untouched document is unknown`,
        ],
      };
    if (runChecks(seedModel, spec.reader, checks).every((o) => o === "holds"))
      return {
        status: "uncertain",
        reasons: [
          `all ${total} check(s) hold on the sealed seed too: they cannot tell the saved document from the untouched one`,
        ],
      };
  }
  return {
    status: "verified",
    reasons: [
      `all ${total} check(s) hold in the persisted ${spec.reader} state${seal ? "; nothing outside them differs from the sealed seed" : ""}`,
    ],
  };
}

/** Version 3's audit of a `verified` answer, with the new kinds' targets left out. */
function audit(
  bytes: Uint8Array,
  spec: VocabularySpec,
  seal: SealedSeed | undefined,
  base: OracleOutput,
): OracleOutput {
  if (base.status !== "verified") return base;
  const checks = spec.checks ?? [];
  const findings: Finding[] = [...colorClassFindings(checks)];
  if (spec.reader === "pptx" && seal !== undefined) {
    const [a, b] = pptxWithoutTargets(
      readPptxDocument(seal.bytes),
      readPptxDocument(bytes),
      checks,
    );
    findings.push(...pptxAudit(a, b, checks));
  }
  if (findings.length > 0) {
    const seen = new Set<string>();
    return {
      status: "uncertain",
      reasons: findings
        .filter((f) => {
          const k = `${f.rule}\u0000${f.why}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .map((x) => `unverified (${x.rule}): ${x.why}`),
    };
  }
  return base;
}

/** Version 4's decision for a spec that uses the new vocabulary. */
export function decideVocabulary(
  bytes: Uint8Array,
  spec: VocabularySpec,
  seal?: SealedSeed,
): OracleOutput {
  return audit(bytes, spec, seal, decideV2Rule(bytes, spec, seal));
}

/**
 * The live family: version 3 for every spec in version 3's vocabulary (its spec rules, state-file
 * rules and decision, untouched), version 4's rules for a spec that uses the new vocabulary.
 */
export const osworldInstructionVocabularyFamily: OracleFamily = {
  ...osworldInstructionFailClosedFamily,
  version: VOCABULARY_VERSION,
  checkSpec: vocabularySpecProblem,
  checkStateFile(stateFile, raw) {
    const spec = raw as VocabularySpec;
    if (spec.reader !== "csv" && spec.reader !== "text")
      return osworldInstructionFailClosedFamily.checkStateFile?.(stateFile, raw);
    if (spec.checks !== undefined && !TEXT_STATE_NAME[spec.reader].test(stateFile))
      return `stateFile does not name a file the ${spec.reader} reader reads`;
    if (!/^osworld\/home\/user\/[^/][^\0]*$/.test(stateFile))
      return "stateFile must be under osworld/home/user/";
    if (stateFile.split("/").some((seg) => seg === ".." || seg === "."))
      return "stateFile must not climb";
    return undefined;
  },
  decide(bytes, raw, ref, inputs) {
    if (usesV3Vocabulary(raw))
      return osworldInstructionFailClosedFamily.decide(bytes, raw as V3Spec, ref, inputs);
    const spec = raw as VocabularySpec;
    if (spec.seed === undefined) return decideVocabulary(bytes, spec);
    const sealed = inputs?.states?.get(spec.seed);
    const stateFile = ref.slice(ref.indexOf("/") + 1);
    return decideVocabulary(
      bytes,
      spec,
      sealed === undefined
        ? undefined
        : {
            bytes: sealed,
            inPlace: spec.seed === `${SEED_PREFIX}${stateFile.slice("osworld/".length)}`,
          },
    );
  },
};
