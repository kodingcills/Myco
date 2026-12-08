/**
 * The gate's own `.docx` reader (#1184): the persisted-state reader for Writer tasks of the
 * R1 public path. It turns a saved WordprocessingML package into paragraphs of runs with
 * their EFFECTIVE properties (direct formatting, then the character style, then the paragraph
 * style chain, then the document defaults), plus tables and page footers. The instruction
 * specs (`osworld-instruction.ts`) judge that model.
 *
 * Fail closed. The reader refuses (an `OoxmlError`, code only; the family answers `uncertain`
 * STATE_CORRUPT) anything whose text or formatting it would otherwise read wrong:
 *  - tracked changes (`w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`, deleted text);
 *  - text boxes and shapes holding text (`w:txbxContent`), sub-documents, `w:sym`;
 *  - hidden text (effective `w:vanish`);
 *  - any `w:t` in the main part that the walk did not read (a safety net: text in a place
 *    the reader does not model is never silently skipped).
 * A property set through the theme (`w:asciiTheme`) is unknown, never a value.
 *
 * Independence: gate code only. It reads the persisted document and nothing else.
 */
import { createHash } from "node:crypto";
import {
  childElements,
  descendants,
  kid,
  kids,
  nsAttr,
  type OoxmlPackage,
  ooxmlFail,
  openPackage,
  ownText,
  REL_NS,
  type Relationship,
} from "./ooxml-package.ts";
import type { XmlElement } from "./xlsx-document.ts";

export const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";

const DOCX_MAIN_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
]);

/** Effective run properties. `null` = set through something the gate does not resolve. */
export interface RunProps {
  readonly font: string | null | undefined;
  /** Half-points (`w:sz`). */
  readonly size: number | undefined;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly caps: boolean;
  readonly vertAlign: string | undefined;
  /** Upper-case hex (`FF0000`), `auto`, or undefined when unset everywhere. */
  readonly color: string | undefined;
  readonly highlight: string | undefined;
}

export interface DocxRun {
  readonly text: string;
  readonly props: RunProps;
}

/** One reference to a footnote, endnote or comment inside a paragraph (#1197, B3). */
export interface DocxNoteRef {
  readonly kind: "footnote" | "endnote" | "comment";
  readonly id: string;
  /** Paragraph text outside fields preceding this reference. */
  readonly before: string;
}

/** One embedded picture inside a paragraph, with its content digest and position (#1197). */
export interface DocxImageRef {
  readonly sha256: string;
  /** Paragraph text outside fields preceding this picture. */
  readonly before: string;
}

export interface DocxParagraph {
  readonly runs: readonly DocxRun[];
  /** The paragraph's text: run text, `\t` for a tab, `\n` for a line break, `\f` for a page break. */
  readonly text: string;
  /** `text` without the displayed results of the paragraph's fields (#1191 seed comparison). */
  readonly textOutsideFields: string;
  /** Effective alignment, normalized: left, center, right, both (`left` when unset everywhere). */
  readonly align: string;
  /** Effective line spacing (`w:spacing` `line`/`lineRule`), undefined when unset everywhere. */
  readonly line: number | undefined;
  readonly lineRule: string | undefined;
  /** Effective tab stops (style chain then direct; a `clear` removes one). */
  readonly tabs: readonly { readonly val: string; readonly pos: number }[];
  /** Field instructions in the paragraph (`w:fldSimple`, `w:instrText`). */
  readonly fields: readonly string[];
  /**
   * Each field of `fields`, in the same order, with the paragraph text that precedes it (so a
   * check can tell a field tabbed away from the paragraph start from one at the start).
   */
  readonly fieldsAt: readonly { readonly instr: string; readonly before: string }[];
  /** Footnote, endnote and comment references in document order, with preceding text (#1197). */
  readonly noteRefs: readonly DocxNoteRef[];
  /** Embedded pictures in document order, with SHA-256 hex digest ("" when unlinked) and preceding text (#1197). */
  readonly imagesAt: readonly DocxImageRef[];
  readonly images: number;
  readonly inTable: boolean;
}

export interface DocxTable {
  /** Cell texts by row (paragraph texts joined with `\n`). */
  readonly rows: readonly (readonly string[])[];
}

export interface DocxFooter {
  readonly type: string;
  readonly paragraphs: readonly DocxParagraph[];
}

export interface DocxSection {
  readonly titlePage: boolean;
  readonly footers: readonly DocxFooter[];
  /** The section's headers, in the same shape as its footers (#1191). */
  readonly headers: readonly DocxFooter[];
}

/**
 * One token in a note paragraph (#1197 B4): either literal `w:t` text (adjacent runs merged)
 * or a distinct structural element marker (`tab`, `ptab`, `br`, `pageBreak`, `cr`,
 * `noBreakHyphen`, `softHyphen`) that cannot collide with literal characters in `w:t`.
 */
export type DocxNoteToken = string | { readonly el: string };

/** One footnote, endnote or comment: its XML id and exact per-paragraph token streams (#1197). */
export interface DocxNote {
  readonly id: string;
  readonly paragraphs: readonly (readonly DocxNoteToken[])[];
}

/**
 * Footnotes, endnotes and comments (#1191 round 3, #1197, for the seed comparison only): each
 * note's id and exact per-paragraph texts (separator notes left out), in part order, and how
 * many references to each kind the body holds.
 */
export interface DocxNotes {
  readonly footnotes: readonly DocxNote[];
  readonly endnotes: readonly DocxNote[];
  readonly comments: readonly DocxNote[];
  readonly refs: {
    readonly footnote: number;
    readonly endnote: number;
    readonly comment: number;
  };
}

export interface DocxDocument {
  readonly notes: DocxNotes;
  /** Every paragraph of the body, in order, table cells included (`inTable`). */
  readonly paragraphs: readonly DocxParagraph[];
  readonly tables: readonly DocxTable[];
  readonly sections: readonly DocxSection[];
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

interface RawRun {
  font?: string | null;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  caps?: boolean;
  vanish?: boolean;
  vertAlign?: string;
  color?: string;
  highlight?: string;
}

interface RawPara {
  align?: string;
  line?: number;
  lineRule?: string;
  tabs?: { val: string; pos: number }[];
}

function wAttr(el: XmlElement | undefined, local: string): string | undefined {
  return el ? nsAttr(el, W_NS, local) : undefined;
}

function onOff(el: XmlElement | undefined): boolean | undefined {
  if (!el) return undefined;
  const v = wAttr(el, "val");
  if (v === undefined || v === "true" || v === "1" || v === "on") return true;
  if (v === "false" || v === "0" || v === "off") return false;
  ooxmlFail("DOCX_PROPERTY");
}

function intAttr(el: XmlElement | undefined, local: string): number | undefined {
  const v = wAttr(el, local);
  if (v === undefined) return undefined;
  if (!/^-?\d{1,9}$/.test(v)) ooxmlFail("DOCX_PROPERTY");
  return Number(v);
}

/**
 * Finite decimal number for `w:spacing/@w:line` (#1199): Google Docs `.docx` export writes
 * non-negative fractional line spacing (e.g. `406.9565217391305`) instead of rounding to an
 * integer. Refuses negative fractional values (integer negatives stay accepted as on main),
 * scientific notation, units, non-finite values, leading/trailing dots, or >16 fraction digits.
 */
function decimalAttr(el: XmlElement | undefined, local: string): number | undefined {
  const v = wAttr(el, local);
  if (v === undefined) return undefined;
  if (!/^(?:-\d{1,9}|\d{1,9}(?:\.\d{1,16})?)$/.test(v)) ooxmlFail("DOCX_PROPERTY");
  return Number(v);
}

function readRunProps(rPr: XmlElement | undefined): RawRun {
  const out: RawRun = {};
  if (!rPr) return out;
  const fonts = kid(rPr, "rFonts", W_NS);
  if (fonts) {
    if (wAttr(fonts, "asciiTheme") !== undefined || wAttr(fonts, "hAnsiTheme") !== undefined)
      out.font = null;
    else {
      const ascii = wAttr(fonts, "ascii");
      const hAnsi = wAttr(fonts, "hAnsi");
      if (ascii !== undefined && hAnsi !== undefined && ascii !== hAnsi) out.font = null;
      else if (ascii !== undefined || hAnsi !== undefined) out.font = ascii ?? hAnsi;
    }
  }
  const sz = intAttr(kid(rPr, "sz", W_NS), "val");
  if (sz !== undefined) out.size = sz;
  const flags: [keyof RawRun, string][] = [
    ["bold", "b"],
    ["italic", "i"],
    ["caps", "caps"],
    ["vanish", "vanish"],
  ];
  for (const [key, local] of flags) {
    const v = onOff(kid(rPr, local, W_NS));
    if (v !== undefined) (out as Record<string, unknown>)[key] = v;
  }
  const strike = onOff(kid(rPr, "strike", W_NS));
  const dstrike = onOff(kid(rPr, "dstrike", W_NS));
  if (strike !== undefined || dstrike !== undefined) out.strike = Boolean(strike || dstrike);
  const smallCaps = onOff(kid(rPr, "smallCaps", W_NS));
  if (smallCaps) out.caps = true;
  const va = wAttr(kid(rPr, "vertAlign", W_NS), "val");
  if (va !== undefined) out.vertAlign = va;
  const color = kid(rPr, "color", W_NS);
  if (color) {
    if (wAttr(color, "themeColor") !== undefined) out.color = "theme";
    else {
      const v = wAttr(color, "val");
      if (v !== undefined) out.color = v.toUpperCase() === "AUTO" ? "auto" : v.toUpperCase();
    }
  }
  const hl = wAttr(kid(rPr, "highlight", W_NS), "val");
  if (hl !== undefined) out.highlight = hl;
  if (kid(rPr, "shd", W_NS)) {
    const fill = wAttr(kid(rPr, "shd", W_NS), "fill");
    if (fill !== undefined && fill.toLowerCase() !== "auto") out.highlight ??= `shd:${fill}`;
  }
  return out;
}

const ALIGN: Record<string, string> = {
  left: "left",
  start: "left",
  center: "center",
  right: "right",
  end: "right",
  both: "both",
  distribute: "both",
};

function readParaProps(pPr: XmlElement | undefined): RawPara {
  const out: RawPara = {};
  if (!pPr) return out;
  const jc = wAttr(kid(pPr, "jc", W_NS), "val");
  if (jc !== undefined) out.align = ALIGN[jc] ?? jc;
  const spacing = kid(pPr, "spacing", W_NS);
  const line = decimalAttr(spacing, "line");
  if (line !== undefined) out.line = line;
  const rule = wAttr(spacing, "lineRule");
  if (rule !== undefined) out.lineRule = rule;
  const tabs = kid(pPr, "tabs", W_NS);
  if (tabs)
    out.tabs = kids(tabs, "tab", W_NS).map((t) => ({
      val: wAttr(t, "val") ?? "",
      pos: intAttr(t, "pos") ?? 0,
    }));
  return out;
}

interface Style {
  readonly type: string;
  readonly basedOn: string | undefined;
  readonly run: RawRun;
  readonly para: RawPara;
}

interface Styles {
  readonly byId: ReadonlyMap<string, Style>;
  readonly defaultPara: string | undefined;
  readonly defaultRun: RawRun;
  readonly defaultParaProps: RawPara;
}

function readStyles(root: XmlElement | undefined): Styles {
  const byId = new Map<string, Style>();
  let defaultPara: string | undefined;
  let defaultRun: RawRun = {};
  let defaultParaProps: RawPara = {};
  if (root) {
    const docDefaults = kid(root, "docDefaults", W_NS);
    defaultRun = readRunProps(kid(kid(docDefaults, "rPrDefault", W_NS), "rPr", W_NS));
    defaultParaProps = readParaProps(kid(kid(docDefaults, "pPrDefault", W_NS), "pPr", W_NS));
    for (const s of kids(root, "style", W_NS)) {
      const id = wAttr(s, "styleId");
      if (id === undefined) continue;
      const type = wAttr(s, "type") ?? "paragraph";
      byId.set(id, {
        type,
        basedOn: wAttr(kid(s, "basedOn", W_NS), "val"),
        run: readRunProps(kid(s, "rPr", W_NS)),
        para: readParaProps(kid(s, "pPr", W_NS)),
      });
      const isDefault = wAttr(s, "default");
      if (type === "paragraph" && (isDefault === "1" || isDefault === "true")) defaultPara = id;
    }
  }
  return { byId, defaultPara, defaultRun, defaultParaProps };
}

/** A style and its `basedOn` ancestors, most general first. A cycle is refused. */
function chain(styles: Styles, id: string | undefined): Style[] {
  const out: Style[] = [];
  const seen = new Set<string>();
  let at = id;
  while (at !== undefined) {
    if (seen.has(at)) ooxmlFail("DOCX_STYLE_CYCLE");
    seen.add(at);
    const s = styles.byId.get(at);
    if (!s) break;
    out.unshift(s);
    at = s.basedOn;
  }
  return out;
}

function mergeRun(layers: readonly RawRun[]): RawRun {
  const out: RawRun = {};
  for (const layer of layers)
    for (const [k, v] of Object.entries(layer))
      if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

function mergeTabs(layers: readonly RawPara[]): { val: string; pos: number }[] {
  const byPos = new Map<number, string>();
  for (const layer of layers)
    for (const t of layer.tabs ?? []) {
      if (t.val === "clear") byPos.delete(t.pos);
      else byPos.set(t.pos, t.val);
    }
  return [...byPos].map(([pos, val]) => ({ pos, val })).sort((a, b) => a.pos - b.pos);
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

const REFUSED: Record<string, string> = {
  ins: "DOCX_TRACKED_CHANGES",
  del: "DOCX_TRACKED_CHANGES",
  moveFrom: "DOCX_TRACKED_CHANGES",
  moveTo: "DOCX_TRACKED_CHANGES",
  delText: "DOCX_TRACKED_CHANGES",
  txbxContent: "DOCX_TEXT_BOX",
  subDoc: "DOCX_SUBDOCUMENT",
  altChunk: "DOCX_ALT_CHUNK",
  sym: "DOCX_SYMBOL",
};

/** Containers inside a paragraph whose runs belong to the paragraph. */
const RUN_CONTAINERS = new Set(["hyperlink", "smartTag", "customXml", "fldSimple", "sdtContent"]);

interface Walk {
  readonly pkg: OoxmlPackage;
  readonly rels: ReadonlyMap<string, Relationship>;
  readonly styles: Styles;
  /** Count of `w:t` elements read, for the unread-text safety net. */
  textNodes: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Hash every embedded image blip inside a drawing/pict/AlternateContent subtree (#1197). */
function readImageHashes(container: XmlElement, walk: Walk, fallbackEmpty: boolean): string[] {
  const hashes: string[] = [];
  for (const d of descendants(container)) {
    let rId: string | undefined;
    if (isBlip(d)) {
      rId = nsAttr(d, REL_NS, "embed") ?? nsAttr(d, REL_NS, "link");
      if (rId === undefined) {
        hashes.push("");
        continue;
      }
    } else if (d.local === "imagedata") {
      rId = nsAttr(d, REL_NS, "id") ?? d.attrs.get("r:id");
      if (rId === undefined) {
        hashes.push("");
        continue;
      }
    } else {
      continue;
    }
    const rel = walk.rels.get(rId);
    if (!rel || rel.external) ooxmlFail("DOCX_IMAGE");
    const bytes = walk.pkg.entries.get(rel.target);
    if (!bytes) ooxmlFail("DOCX_IMAGE");
    hashes.push(sha256Hex(bytes));
  }
  if (hashes.length === 0 && fallbackEmpty) hashes.push("");
  return hashes;
}

function readParagraph(p: XmlElement, walk: Walk, inTable: boolean): DocxParagraph {
  const { styles } = walk;
  const pPr = kid(p, "pPr", W_NS);
  const pStyleId = wAttr(kid(pPr, "pStyle", W_NS), "val") ?? styles.defaultPara;
  const pChain = chain(styles, pStyleId);
  const paraLayers = [styles.defaultParaProps, ...pChain.map((s) => s.para), readParaProps(pPr)];
  const para: RawPara = {};
  for (const layer of paraLayers) Object.assign(para, stripUndef(layer));
  const baseRun = [styles.defaultRun, ...pChain.map((s) => s.run)];
  const runs: DocxRun[] = [];
  const fieldsAt: { instr: string; before: string }[] = [];
  const noteRefs: DocxNoteRef[] = [];
  const imagesAt: DocxImageRef[] = [];
  let images = 0;
  let text = "";
  // #1191: the paragraph's text without the displayed results of its fields (a simple field's
  // content, or a complex field's runs between `separate` and `end`).
  let plain = "";
  let inSimple = 0;
  // A complex field's result is left out only when the field has an instruction: text behind
  // `separate` in a field with none is ordinary text (#1191 round 3).
  const complex: { state: "instr" | "result" | "plain"; hasInstr: boolean }[] = [];
  const inResult = () => inSimple > 0 || complex.some((f) => f.state === "result");
  if (onOff(kid(pPr, "pageBreakBefore", W_NS))) {
    text += "\f";
    plain += "\f";
  }

  const readRun = (r: XmlElement) => {
    const rPr = kid(r, "rPr", W_NS);
    const rStyle = wAttr(kid(rPr, "rStyle", W_NS), "val");
    const raw = mergeRun([
      ...baseRun,
      ...chain(styles, rStyle).map((s) => s.run),
      readRunProps(rPr),
    ]);
    if (raw.vanish) ooxmlFail("DOCX_HIDDEN_TEXT");
    let runText = "";
    const add = (s: string) => {
      runText += s;
      if (!inResult()) plain += s;
    };
    for (const c of childElements(r)) {
      if (c.ns !== W_NS) {
        if (c.local === "AlternateContent" && descendants(c).some(isBlip)) {
          images++;
          for (const sha256 of readImageHashes(c, walk, true))
            imagesAt.push({ sha256, before: plain });
        }
        continue;
      }
      const refused = REFUSED[c.local];
      if (refused) ooxmlFail(refused);
      switch (c.local) {
        case "t":
          walk.textNodes++;
          add(ownText(c));
          break;
        case "tab":
        // A positional tab (`w:ptab`) moves what follows along the line like a tab does
        // (#1191, the 0e47de2a seed item): read as a tab, so a page number pushed right by one
        // is not taken for one at the paragraph's aligned edge.
        case "ptab":
          add("\t");
          break;
        case "br":
          add(wAttr(c, "type") === "page" ? "\f" : "\n");
          break;
        case "cr":
          add("\n");
          break;
        case "noBreakHyphen":
          add("-");
          break;
        case "footnoteReference":
          noteRefs.push({ kind: "footnote", id: wAttr(c, "id") ?? "", before: plain });
          break;
        case "endnoteReference":
          noteRefs.push({ kind: "endnote", id: wAttr(c, "id") ?? "", before: plain });
          break;
        case "commentReference":
          noteRefs.push({ kind: "comment", id: wAttr(c, "id") ?? "", before: plain });
          break;
        case "fldChar": {
          const kind = wAttr(c, "fldCharType");
          const top = complex[complex.length - 1];
          if (kind === "begin") complex.push({ state: "instr", hasInstr: false });
          else if (kind === "separate" && top) top.state = top.hasInstr ? "result" : "plain";
          else if (kind === "end") complex.pop();
          break;
        }
        case "instrText":
          if (complex.length > 0 && ownText(c).trim() !== "")
            (complex[complex.length - 1] as { hasInstr: boolean }).hasInstr = true;
          fieldsAt.push({ instr: ownText(c), before: text + runText });
          break;
        case "drawing":
        case "pict":
        case "object":
          if (descendants(c).some((d) => d.local === "txbxContent")) ooxmlFail("DOCX_TEXT_BOX");
          if (descendants(c).some(isBlip) || c.local !== "drawing") {
            images++;
            for (const sha256 of readImageHashes(c, walk, true))
              imagesAt.push({ sha256, before: plain });
          }
          break;
        default:
          break;
      }
    }
    text += runText;
    runs.push({ text: runText, props: finalRun(raw) });
  };

  const visit = (el: XmlElement) => {
    for (const c of childElements(el)) {
      if (c.ns !== W_NS) continue;
      const refused = REFUSED[c.local];
      if (refused) ooxmlFail(refused);
      if (c.local === "r") readRun(c);
      else if (c.local === "fldSimple") {
        fieldsAt.push({ instr: wAttr(c, "instr") ?? "", before: text });
        inSimple++;
        visit(c);
        inSimple--;
      } else if (c.local === "sdt") visit(kid(c, "sdtContent", W_NS) ?? c);
      else if (RUN_CONTAINERS.has(c.local)) visit(c);
    }
  };
  visit(p);
  return {
    runs,
    text,
    textOutsideFields: plain,
    align: para.align ?? "left",
    line: para.line,
    lineRule: para.lineRule,
    tabs: mergeTabs(paraLayers),
    fields: fieldsAt.map((f) => f.instr),
    fieldsAt,
    noteRefs,
    imagesAt,
    images,
    inTable,
  };
}

function isBlip(el: XmlElement): boolean {
  return el.local === "blip" && el.ns === A_NS;
}

function stripUndef<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function finalRun(raw: RawRun): RunProps {
  return {
    font: raw.font,
    size: raw.size,
    bold: raw.bold ?? false,
    italic: raw.italic ?? false,
    strike: raw.strike ?? false,
    caps: raw.caps ?? false,
    vertAlign: raw.vertAlign,
    color: raw.color,
    highlight: raw.highlight,
  };
}

interface Block {
  paragraphs: DocxParagraph[];
  tables: DocxTable[];
  sectPrs: XmlElement[];
}

function readBlocks(container: XmlElement, walk: Walk, inTable: boolean, out: Block): void {
  for (const c of childElements(container)) {
    if (c.ns !== W_NS) {
      if (c.local === "AlternateContent") ooxmlFail("DOCX_ALTERNATE_CONTENT");
      continue;
    }
    const refused = REFUSED[c.local];
    if (refused) ooxmlFail(refused);
    if (c.local === "p") {
      out.paragraphs.push(readParagraph(c, walk, inTable));
      const sect = kid(kid(c, "pPr", W_NS), "sectPr", W_NS);
      if (sect) out.sectPrs.push(sect);
    } else if (c.local === "tbl") {
      const rows: string[][] = [];
      for (const tr of kids(c, "tr", W_NS)) {
        const cells: string[] = [];
        for (const tc of kids(tr, "tc", W_NS)) {
          const inner: Block = { paragraphs: [], tables: out.tables, sectPrs: [] };
          readBlocks(tc, walk, true, inner);
          out.paragraphs.push(...inner.paragraphs);
          cells.push(inner.paragraphs.map((p) => p.text).join("\n"));
        }
        rows.push(cells);
      }
      out.tables.push({ rows });
    } else if (c.local === "sdt") {
      readBlocks(kid(c, "sdtContent", W_NS) ?? c, walk, inTable, out);
    } else if (c.local === "customXml") {
      readBlocks(c, walk, inTable, out);
    } else if (c.local === "sectPr") {
      out.sectPrs.push(c);
    }
  }
}

function countText(root: XmlElement): number {
  return descendants(root).filter((d) => d.local === "t" && d.ns === W_NS).length;
}

function readPart(pkg: OoxmlPackage, name: string, styles: Styles, rootLocal: string): Block {
  const root = pkg.xml(name);
  if (!root || root.ns !== W_NS || root.local !== rootLocal) ooxmlFail("DOCX_PART");
  const walk: Walk = { pkg, rels: pkg.rels(name), styles, textNodes: 0 };
  const container = rootLocal === "document" ? kid(root, "body", W_NS) : root;
  if (!container) ooxmlFail("DOCX_PART");
  const out: Block = { paragraphs: [], tables: [], sectPrs: [] };
  readBlocks(container, walk, false, out);
  if (walk.textNodes !== countText(root)) ooxmlFail("DOCX_TEXT_UNREAD");
  return out;
}

/** Read a saved Writer document. Throws `OoxmlError` (a code only) on anything it refuses. */
export function readDocxDocument(bytes: Uint8Array): DocxDocument {
  const pkg = openPackage(bytes, DOCX_MAIN_TYPES);
  const rels = pkg.rels(pkg.main);
  const stylesRel = [...rels.values()].find((r) => r.type === `${REL_NS}/styles`);
  const styles = readStyles(stylesRel ? pkg.xml(stylesRel.target) : undefined);
  const body = readPart(pkg, pkg.main, styles, "document");
  const parts = (sect: XmlElement, ref: string, root: string, code: string) =>
    kids(sect, ref, W_NS).map((r) => {
      const id = nsAttr(r, REL_NS, "id");
      const rel = id === undefined ? undefined : rels.get(id);
      if (!rel || rel.external) ooxmlFail(code);
      return {
        type: wAttr(r, "type") ?? "default",
        paragraphs: readPart(pkg, rel.target, styles, root).paragraphs,
      };
    });
  const sections: DocxSection[] = body.sectPrs.map((sect) => ({
    titlePage: onOff(kid(sect, "titlePg", W_NS)) ?? false,
    footers: parts(sect, "footerReference", "ftr", "DOCX_FOOTER"),
    // #1191: headers are read too, so the seed comparison can see header text.
    headers: parts(sect, "headerReference", "hdr", "DOCX_HEADER"),
  }));
  return { paragraphs: body.paragraphs, tables: body.tables, sections, notes: readNotes(pkg) };
}

/**
 * Exact token stream of a paragraph inside a note part (#1197 B4): merges consecutive `w:t`
 * text runs while keeping `tab`, `ptab`, `br`, `cr`, `noBreakHyphen` and `softHyphen` as
 * distinct element tokens so they never collide with literal characters in `w:t`. Refuses
 * tracked changes, symbols and text boxes just like body paragraphs.
 */
function readNoteParagraph(p: XmlElement, counter: { t: number }): DocxNoteToken[] {
  const out: DocxNoteToken[] = [];
  const pushText = (s: string) => {
    if (s === "") return;
    const prev = out[out.length - 1];
    if (typeof prev === "string") out[out.length - 1] = prev + s;
    else out.push(s);
  };
  for (const d of descendants(p)) {
    if (d.ns !== W_NS) continue;
    const refused = REFUSED[d.local];
    if (refused) ooxmlFail(refused);
    switch (d.local) {
      case "t":
        counter.t++;
        pushText(ownText(d));
        break;
      case "tab":
        out.push({ el: "tab" });
        break;
      case "ptab":
        out.push({ el: "ptab" });
        break;
      case "br":
        out.push({ el: wAttr(d, "type") === "page" ? "pageBreak" : "br" });
        break;
      case "cr":
        out.push({ el: "cr" });
        break;
      case "noBreakHyphen":
        out.push({ el: "noBreakHyphen" });
        break;
      case "softHyphen":
        out.push({ el: "softHyphen" });
        break;
      default:
        break;
    }
  }
  return out;
}

/** Footnote, endnote and comment paragraphs, and the body's references to them (see `DocxNotes`). */
function readNotes(pkg: OoxmlPackage): DocxNotes {
  const rels = [...pkg.rels(pkg.main).values()];
  const items = (type: string, root: string, item: string): DocxNote[] => {
    const out: DocxNote[] = [];
    for (const rel of rels.filter((r) => r.type === `${REL_NS}/${type}` && !r.external)) {
      const part = pkg.xml(rel.target);
      if (!part || part.ns !== W_NS || part.local !== root) ooxmlFail("DOCX_NOTES");
      for (const note of kids(part, item, W_NS)) {
        const kind = wAttr(note, "type");
        if (
          kind === "separator" ||
          kind === "continuationSeparator" ||
          kind === "continuationNotice"
        )
          continue;
        const counter = { t: 0 };
        const paragraphs = descendants(note)
          .filter((d) => d.ns === W_NS && d.local === "p")
          .map((p) => readNoteParagraph(p, counter));
        if (counter.t !== countText(note)) ooxmlFail("DOCX_NOTES");
        out.push({ id: wAttr(note, "id") ?? "", paragraphs });
      }
    }
    return out;
  };
  const doc = pkg.xml(pkg.main);
  const count = (local: string) =>
    doc ? descendants(doc).filter((d) => d.ns === W_NS && d.local === local).length : 0;
  return {
    footnotes: items("footnotes", "footnotes", "footnote"),
    endnotes: items("endnotes", "endnotes", "endnote"),
    comments: items("comments", "comments", "comment"),
    refs: {
      footnote: count("footnoteReference"),
      endnote: count("endnoteReference"),
      comment: count("commentReference"),
    },
  };
}
