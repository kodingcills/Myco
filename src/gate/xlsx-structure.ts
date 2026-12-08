/**
 * A workbook's structure for the sealed-seed diff (#1191 part B): every sheet's name, in order,
 * and every sheet's cell values as stored (shared and inline strings resolved, numbers
 * normalized, formulas flagged), with no rendering.
 *
 * The gate's workbook reader (`xlsx-document.ts`) reads the FIRST worksheet only and pins every
 * part to LibreOffice's own trees, so it refuses a seed written by another producer. The diff
 * needs both sides in one model that either producer's file reaches, so it reads both the seed
 * and the saved document through this module, over the shared OOXML package reader (zip and
 * XML caps, macro and embedded-object refusal, relationship targets that cannot climb).
 *
 * It decides nothing: `osworld-seed-diff.ts` compares two of these. A refusal throws
 * `OoxmlError` (a code only).
 */
import {
  childElements,
  descendants,
  kid,
  kids,
  nsAttr,
  OoxmlError,
  type OoxmlPackage,
  ooxmlFail,
  openPackage,
  ownText,
  REL_NS,
  requirePart,
} from "./ooxml-package.ts";
import type { XmlElement } from "./xlsx-document.ts";

const S_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const MAIN_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
]);
const WORKSHEET_REL = `${REL_NS}/worksheet`;
const SHARED_REL = `${REL_NS}/sharedStrings`;
const DRAWING_REL = `${REL_NS}/drawing`;
const XDR_NS = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const DRAWING_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.drawing+xml";
/** More cells than this in one workbook is refused (a decompression-bomb guard for the model). */
const MAX_CELLS = 1_000_000;

export interface StructureCell {
  /** The stored value: text, a normalized number, TRUE/FALSE or an error literal. */
  readonly v: string;
  /** The cell holds a formula (its value is a cached result). */
  readonly f: boolean;
  /**
   * The formula's text, normalized (no leading `=`, no whitespace, no `_xlfn.`/`_xlws.`
   * prefixes, upper case); undefined when the cell carries no text of its own (a shared
   * formula's dependent cell) or holds no formula.
   */
  readonly ft?: string;
}

function normalizeFormula(raw: string): string | undefined {
  const t = raw
    .replace(/^\s*=/, "")
    .replace(/_xl(fn|ws)\./gi, "")
    .replace(/\s+/g, "")
    .toUpperCase();
  return t === "" ? undefined : t;
}

function formulaText(f: XmlElement | undefined): string | undefined {
  return f ? normalizeFormula(ownText(f)) : undefined;
}

const MAX_COL = 16_384;
const MAX_ROW = 1_048_576;

function colToIndex(letters: string): number {
  let col = 0;
  for (const ch of letters.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return col - 1;
}

function indexToCol(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseA1(ref: string): { col: number; row: number } | undefined {
  const m = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  if (!m) return undefined;
  const col = colToIndex(m[1] as string);
  const row = Number(m[2]);
  if (col < 0 || col >= MAX_COL || row < 1 || row > MAX_ROW) return undefined;
  return { col, row };
}

function parseRefRange(
  ref: string,
): { c0: number; r0: number; c1: number; r1: number } | undefined {
  const parts = ref.split(":");
  if (parts.length !== 1 && parts.length !== 2) return undefined;
  const a = parseA1(parts[0] as string);
  const b = parseA1((parts[1] ?? parts[0]) as string);
  if (!a || !b || a.col > b.col || a.row > b.row) return undefined;
  return { c0: a.col, r0: a.row, c1: b.col, r1: b.row };
}

/**
 * Shift relative A1 references in an Excel shared formula master by `(dCol, dRow)` (#1197).
 * Returns `undefined` (fail closed) if any shifted coordinate leaves the Excel grid.
 */
function shiftSharedFormula(raw: string, dCol: number, dRow: number): string | undefined {
  let out = "";
  let i = 0;
  const n = raw.length;
  const isIdentPrev = (pos: number) => pos > 0 && /[A-Za-z0-9_.$]/.test(raw[pos - 1] as string);
  const isIdentNext = (pos: number) => pos < n && /[A-Za-z0-9_(!.]/.test(raw[pos] as string);
  while (i < n) {
    const ch = raw[i] as string;
    if (ch === "[" && (raw[i + 1] === "[" || isIdentPrev(i))) return undefined;
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (raw[j] === '"') {
          if (raw[j + 1] === '"') j += 2;
          else {
            j++;
            break;
          }
        } else j++;
      }
      out += raw.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (raw[j] === "'") {
          if (raw[j + 1] === "'") j += 2;
          else {
            j++;
            break;
          }
        } else j++;
      }
      if (raw[j] === "!") j++;
      out += raw.slice(i, j);
      i = j;
      continue;
    }
    if (!isIdentPrev(i)) {
      const sheetPrefix = /^[A-Za-z0-9_.]+(?::[A-Za-z0-9_.]+)?!/.exec(raw.slice(i));
      if (sheetPrefix) {
        out += sheetPrefix[0];
        i += sheetPrefix[0].length;
        continue;
      }
      const cellMatch = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]{0,6})/.exec(raw.slice(i));
      if (cellMatch && !isIdentNext(i + cellMatch[0].length)) {
        const col = colToIndex(cellMatch[2] as string);
        const row = Number(cellMatch[4]);
        if (col < MAX_COL && row <= MAX_ROW) {
          const nc = cellMatch[1] ? col : col + dCol;
          const nr = cellMatch[3] ? row : row + dRow;
          if (nc < 0 || nc >= MAX_COL || nr < 1 || nr > MAX_ROW) return undefined;
          out += `${cellMatch[1]}${indexToCol(nc)}${cellMatch[3]}${nr}`;
          i += cellMatch[0].length;
          continue;
        }
      }
      const colRange = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/.exec(raw.slice(i));
      if (colRange && !isIdentNext(i + colRange[0].length)) {
        const c1 = colToIndex(colRange[2] as string);
        const c2 = colToIndex(colRange[4] as string);
        if (c1 < MAX_COL && c2 < MAX_COL) {
          const nc1 = colRange[1] ? c1 : c1 + dCol;
          const nc2 = colRange[3] ? c2 : c2 + dCol;
          if (nc1 < 0 || nc1 >= MAX_COL || nc2 < 0 || nc2 >= MAX_COL) return undefined;
          out += `${colRange[1]}${indexToCol(nc1)}:${colRange[3]}${indexToCol(nc2)}`;
          i += colRange[0].length;
          continue;
        }
      }
      const rowRange = /^(\$?)([1-9][0-9]{0,6}):(\$?)([1-9][0-9]{0,6})/.exec(raw.slice(i));
      if (rowRange && !isIdentNext(i + rowRange[0].length)) {
        const r1 = Number(rowRange[2]);
        const r2 = Number(rowRange[4]);
        if (r1 <= MAX_ROW && r2 <= MAX_ROW) {
          const nr1 = rowRange[1] ? r1 : r1 + dRow;
          const nr2 = rowRange[3] ? r2 : r2 + dRow;
          if (nr1 < 1 || nr1 > MAX_ROW || nr2 < 1 || nr2 > MAX_ROW) return undefined;
          out += `${rowRange[1]}${nr1}:${rowRange[3]}${nr2}`;
          i += rowRange[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export type SheetState = "visible" | "hidden" | "veryHidden";

export interface SheetStructure {
  readonly name: string;
  /** Sheet visibility from `workbook/sheets/sheet/@state` (`visible` when omitted) (#1197). */
  readonly state: SheetState;
  /** Cells with a value, by A1 ref; undefined for a sheet that is not a worksheet (a chart sheet). */
  readonly cells: ReadonlyMap<string, StructureCell> | undefined;
  /** Drawing anchor/object count across the sheet's drawing parts (#1199 collateral diff). */
  readonly drawings: number;
  /** Picture (`xdr:pic` / `a:blip`) count across the sheet's drawing parts (#1199 picture diff). */
  readonly pictures: number;
}

/** All text of a string item: its runs' `t` elements, phonetic runs (`rPh`) excluded. */
function itemText(si: XmlElement): string {
  let out = "";
  const walk = (el: XmlElement) => {
    for (const c of el.children) {
      if (typeof c === "string") continue;
      if (c.local === "rPh") continue;
      if (c.local === "t") out += ownText(c);
      else walk(c);
    }
  };
  walk(si);
  return out;
}

function normNumber(raw: string): string {
  const t = raw.trim();
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return t;
  const n = Number(t);
  return Number.isFinite(n) ? String(n) : t;
}

interface SharedMaster {
  readonly col: number;
  readonly row: number;
  readonly range: { c0: number; r0: number; c1: number; r1: number };
  readonly raw: string;
}

function sheetCells(root: XmlElement, shared: readonly string[]): Map<string, StructureCell> {
  const out = new Map<string, StructureCell>();
  const masters = new Map<string, SharedMaster | null>();
  const dependents: { at: string; si: string; v: string }[] = [];
  const data = kid(root, "sheetData", S_NS);
  for (const row of kids(data, "row", S_NS)) {
    for (const c of kids(row, "c", S_NS)) {
      const at = c.attrs.get("r");
      if (at === undefined || !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(at)) ooxmlFail("XLSX_CELL_REF");
      const type = c.attrs.get("t") ?? "n";
      const fEl = kid(c, "f", S_NS);
      const f = fEl !== undefined;
      const vEl = kid(c, "v", S_NS);
      const raw = vEl ? ownText(vEl) : undefined;
      let v: string | undefined;
      if (type === "inlineStr") {
        const is = kid(c, "is", S_NS);
        v = is ? itemText(is) : undefined;
      } else if (raw === undefined) v = undefined;
      else if (type === "s") {
        const i = Number(raw);
        if (!Number.isSafeInteger(i) || i < 0 || i >= shared.length) ooxmlFail("XLSX_SHARED_INDEX");
        v = shared[i];
      } else if (type === "b") v = raw.trim() === "1" ? "TRUE" : "FALSE";
      else if (type === "n") v = normNumber(raw);
      else v = raw;
      if ((v === undefined || v === "") && !f) continue;
      const ft = formulaText(fEl);
      if (fEl && fEl.attrs.get("t") === "shared") {
        const si = fEl.attrs.get("si");
        const refAttr = fEl.attrs.get("ref");
        if (si !== undefined) {
          if (refAttr !== undefined && ft !== undefined) {
            const pos = parseA1(at);
            const range = parseRefRange(refAttr);
            masters.set(
              si,
              !masters.has(si) && pos && range
                ? { col: pos.col, row: pos.row, range, raw: ownText(fEl) }
                : null,
            );
          } else if (ft === undefined) {
            dependents.push({ at, si, v: v ?? "" });
          }
        }
      }
      out.set(at, { v: v ?? "", f, ...(ft === undefined ? {} : { ft }) });
      if (out.size > MAX_CELLS) ooxmlFail("XLSX_TOO_MANY_CELLS");
    }
  }
  for (const dep of dependents) {
    const master = masters.get(dep.si);
    const pos = parseA1(dep.at);
    if (!master || !pos) continue;
    const { c0, r0, c1, r1 } = master.range;
    if (pos.col < c0 || pos.col > c1 || pos.row < r0 || pos.row > r1) continue;
    const shifted = shiftSharedFormula(master.raw, pos.col - master.col, pos.row - master.row);
    const ft = shifted === undefined ? undefined : normalizeFormula(shifted);
    if (ft !== undefined) out.set(dep.at, { v: dep.v, f: true, ft });
  }
  return out;
}

/** Count drawing objects and pictures attached to a worksheet via its drawing relationships (#1199). */
function sheetDrawings(
  pkg: OoxmlPackage,
  sheetTarget: string,
  sheetRoot: XmlElement,
): { drawings: number; pictures: number } {
  const sheetRels = pkg.rels(sheetTarget);
  const targets = new Set<string>();
  for (const dr of kids(sheetRoot, "drawing", S_NS)) {
    const id = nsAttr(dr, REL_NS, "id");
    const rel = id === undefined ? undefined : sheetRels.get(id);
    if (!rel || rel.external || rel.type !== DRAWING_REL) ooxmlFail("XLSX_DRAWING");
    targets.add(rel.target);
  }
  for (const rel of sheetRels.values()) {
    if (rel.type !== DRAWING_REL) continue;
    if (rel.external) ooxmlFail("OOXML_EXTERNAL_LINK");
    targets.add(rel.target);
  }
  let drawings = 0;
  let pictures = 0;
  for (const target of targets) {
    if (pkg.overrideType(target) !== DRAWING_CONTENT_TYPE) ooxmlFail("OOXML_CONTENT_TYPE");
    const root = requirePart(pkg, target, XDR_NS, "wsDr");
    // Validate the drawing's own relationships so an external link inside drawingN.xml.rels is refused.
    for (const r of pkg.rels(target).values()) {
      if (r.external) ooxmlFail("OOXML_EXTERNAL_LINK");
    }
    const anchors = childElements(root);
    drawings += anchors.length;
    for (const anchor of anchors) {
      const desc = descendants(anchor);
      const pics = desc.filter((d) => d.ns === XDR_NS && d.local === "pic").length;
      if (pics > 0) pictures += pics;
      else if (desc.some((d) => d.ns === A_NS && d.local === "blip")) pictures += 1;
    }
  }
  return { drawings, pictures };
}

/** Read a workbook's sheets and their stored cells. Throws `OoxmlError` on anything else. */
export function readXlsxStructure(bytes: Uint8Array): SheetStructure[] {
  const pkg = openPackage(bytes, MAIN_TYPES);
  const workbook = requirePart(pkg, pkg.main, S_NS, "workbook");
  const rels = pkg.rels(pkg.main);
  const sharedRel = [...rels.values()].filter((r) => r.type === SHARED_REL);
  if (sharedRel.length > 1) ooxmlFail("XLSX_NOT_WORKBOOK");
  const sst = sharedRel[0] ? requirePart(pkg, sharedRel[0].target, S_NS, "sst") : undefined;
  const shared = sst ? kids(sst, "si", S_NS).map(itemText) : [];
  const sheets = kids(kid(workbook, "sheets", S_NS), "sheet", S_NS);
  if (sheets.length === 0) ooxmlFail("XLSX_NOT_WORKBOOK");
  // No sheet may hide elsewhere in the workbook part (an mc:AlternateContent branch).
  if (descendants(workbook).filter((e) => e.local === "sheet").length !== sheets.length)
    ooxmlFail("XLSX_XML_UNSUPPORTED");
  let total = 0;
  return sheets.map((s) => {
    const name = s.attrs.get("name");
    const rawState = s.attrs.get("state");
    if (
      rawState !== undefined &&
      rawState !== "visible" &&
      rawState !== "hidden" &&
      rawState !== "veryHidden"
    )
      ooxmlFail("XLSX_NOT_WORKBOOK");
    const state: SheetState = rawState ?? "visible";
    const id = nsAttr(s, REL_NS, "id");
    const rel = id === undefined ? undefined : rels.get(id);
    if (name === undefined || !rel || rel.external) ooxmlFail("XLSX_NOT_WORKBOOK");
    if (rel.type !== WORKSHEET_REL)
      return { name, state, cells: undefined, drawings: 0, pictures: 0 };
    const ws = requirePart(pkg, rel.target, S_NS, "worksheet");
    const cells = sheetCells(ws, shared);
    total += cells.size;
    if (total > MAX_CELLS) ooxmlFail("XLSX_TOO_MANY_CELLS");
    const { drawings, pictures } = sheetDrawings(pkg, rel.target, ws);
    return { name, state, cells, drawings, pictures };
  });
}

export { OoxmlError };
