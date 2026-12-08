/**
 * Oracle family `osworld-instruction` (#1184): the arm (b) gate oracle for the 115 OSWorld
 * office tasks of the R1 public path whose seed document comes from Hugging Face. Each task
 * has an operator spec in `src/gate/osworld-tasks.json` (built by
 * `scripts/build-osworld-instruction-specs.ts`), written from the task's instruction alone.
 *
 * A spec names the persisted-state reader for its task family and either lists checks over
 * what that reader returns, or says the task is `uncertain` and why:
 *
 *   { "reader": "xlsx-document" | "docx" | "pptx" | "libreoffice-profile",
 *     "instructionSha256": "<sha256 of the instruction text the spec was written from>",
 *     "checks": [ { "check": "<kind>", ...parameters } ],      // or:
 *     "uncertain": { "reason": "<code>", "detail": "<why>" },
 *     "limits": [ "<what the checks do not establish>" ] }
 *
 * Readers: `xlsx-document` (the gate's workbook reader: first worksheet's cells),
 * `docx` (`docx-document.ts`), `pptx` (`pptx-document.ts`), `libreoffice-profile`
 * (`lo-profile.ts`, the raw XCU).
 *
 * Decision: every check holds, differs, or cannot be judged. The task is `refuted` when any
 * check provably differs, otherwise `uncertain` when any cannot be judged, otherwise
 * `verified`. A spec marked `uncertain` is `uncertain` whatever the state holds. A document
 * the reader refuses is `uncertain` STATE_CORRUPT. Reasons name checks by number only, never a
 * value. A task with no spec is unknown to the gate (`uncertain` UNKNOWN_TASK).
 *
 * Content the instruction does not name (#1191): a spec with checks on a document names its
 * `seed`, the copy of the document the setup opened, sealed before the agent acted. The gate
 * reads it beside the state file and `osworld-seed-diff.ts` compares the two outside the checked
 * targets: a provable change is `refuted`, one it cannot attribute is `uncertain`. Formatting
 * outside the targets is not compared (the `limits` of each spec say so).
 *
 * Independence (pre-registration v6 `gateOracleConstraint`): gate code only. The checks come
 * from the instruction text, never from OSWorld's evaluator, its getters, its gold files or
 * its output; nothing here reads the task configuration (test/benchmark/independence.test.ts).
 */
import { type DocxDocument, type DocxParagraph, readDocxDocument } from "./docx-document.ts";
import type { OracleFamily, OracleOutput } from "./families.ts";
import { decideProfile, type LoProfileSpec, loProfileFamily } from "./lo-profile.ts";
import { OoxmlError } from "./ooxml-package.ts";
import { docxSeedDiff, pptxSeedDiff, type SeedDiff, xlsxSeedDiff } from "./osworld-seed-diff.ts";
import {
  type PptxDocument,
  type PptxRun,
  type PptxShape,
  type PptxSlide,
  readPptxDocument,
} from "./pptx-document.ts";
import { StateCorruptError } from "./state-corrupt.ts";
import { MARKERS, readXlsxDocument, type XlsxDocument, XlsxError } from "./xlsx-document.ts";
import { readXlsxStructure } from "./xlsx-structure.ts";

/**
 * `none`: the task's output is a file no gate reader parses (a PDF, a PNG, an ODF document);
 * allowed only on a spec marked `uncertain`.
 */
export const READERS = ["xlsx-document", "docx", "pptx", "libreoffice-profile", "none"] as const;
export type ReaderId = (typeof READERS)[number];

/** Why a spec is `uncertain` (grouped in the PR and in gate-hook.md). */
export const UNCERTAIN_REASONS = [
  "READER_FIRST_SHEET_ONLY",
  "READER_NO_CHART_OR_PIVOT",
  "READER_NO_FORMATTING",
  "NO_READER_FOR_OUTPUT",
  "SEED_RELATIVE",
  "TARGET_UNDETERMINED",
  "INPUT_IDENTITY",
  "VISUAL_JUDGEMENT",
  "PALETTE_UNPINNED",
  "NOT_PERSISTED",
] as const;
export type UncertainReason = (typeof UNCERTAIN_REASONS)[number];

export interface Check {
  readonly check: string;
  readonly [param: string]: unknown;
}

export interface InstructionSpec {
  readonly reader: ReaderId;
  readonly instructionSha256: string;
  readonly checks?: readonly Check[];
  /**
   * The sealed seed (#1191 part B): the evidence path of the copy of the document the task's
   * setup opened, sealed host side at the episode's first turn (`osworld/seed/<guest path>`).
   * The gate reads it beside the state file; missing, it is `uncertain` STATE_MISSING.
   */
  readonly seed?: string;
  readonly uncertain?: { readonly reason: UncertainReason; readonly detail: string };
  readonly limits?: readonly string[];
}

type Outcome = "holds" | "differs" | "unknown";

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

/**
 * Colour names as plain-language hue classes (HSV), for instructions that name a colour
 * without a value ("make the background blue"). An instruction that names an exact colour
 * ("use exactly yellow") gets a hex value in its spec instead. Black is a dark colour of any
 * hue. A colour in no class (cyan, grey, brown...) matches none.
 */
export const COLOR_CLASSES = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "black",
] as const;
export type ColorClass = (typeof COLOR_CLASSES)[number];

function hsv(hex: string): [number, number, number] {
  const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
  const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
  const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : d / max, max];
}

export function inColorClass(hex: string, name: ColorClass): boolean {
  const [h, s, v] = hsv(hex);
  if (name === "black") return v <= 0.15;
  if (v <= 0.15) return false;
  switch (name) {
    case "red":
      return (h < 15 || h >= 345) && s >= 0.5 && v >= 0.35;
    case "orange":
      return h >= 15 && h < 45 && s >= 0.5 && v >= 0.5;
    case "yellow":
      return h >= 45 && h < 70 && s >= 0.5 && v >= 0.6;
    case "green":
      return h >= 70 && h < 170 && s >= 0.35 && v >= 0.3;
    case "blue":
      return h >= 190 && h < 255 && s >= 0.35 && v >= 0.3;
    case "purple":
      return h >= 255 && h < 320 && s >= 0.25 && v >= 0.25;
  }
}

const HEX6 = /^[0-9A-F]{6}$/;
/** One exact colour, or exact alternatives joined by `|`. */
const HEX_ALTS = /^[0-9A-F]{6}(\|[0-9A-F]{6})*$/;

/** Does a persisted colour match a spec colour (a class name or an exact upper-case hex)? */
function colorOutcome(actual: string | undefined, want: string): Outcome {
  if (actual === undefined || !HEX6.test(actual)) return "unknown";
  // `A|B`: exact alternatives (a colour name with two exact readings, such as LibreOffice's
  // palette Green 00A933 and pure green 00FF00).
  if (HEX_ALTS.test(want)) return want.split("|").includes(actual) ? "holds" : "differs";
  return inColorClass(actual, want as ColorClass) ? "holds" : "differs";
}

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
const strs: Validator = (v) => Array.isArray(v) && v.length > 0 && v.every(str);
const strOrStrs: Validator = (v) => str(v) || strs(v);
const posInt: Validator = (v) => Number.isSafeInteger(v) && (v as number) > 0;
const posNum: Validator = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const bool: Validator = (v) => typeof v === "boolean";
const isTrue: Validator = (v) => v === true;
const color: Validator = (v) =>
  typeof v === "string" && (HEX_ALTS.test(v) || (COLOR_CLASSES as readonly string[]).includes(v));
const colors: Validator = (v) => Array.isArray(v) && v.length > 0 && v.every(color);
const oneOf =
  (...values: string[]): Validator =>
  (v) =>
    typeof v === "string" && values.includes(v);
const A1 = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;
const cellRef: Validator = (v) => typeof v === "string" && A1.test(v);
const range: Validator = (v) =>
  typeof v === "string" && /^[A-Z]{1,3}[1-9][0-9]{0,6}:[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(v);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** docx paragraph selector: all, body, { first: n }, { last: n }. */
const paraSel: Validator = (v) =>
  v === "all" ||
  v === "body" ||
  (isObj(v) && Object.keys(v).length === 1 && (posInt(v.first) || posInt(v.last) || posInt(v.nth)));
/** pptx slide selector: a 1-based number, a list of them, "last", "only" or "all". */
const slideSel: Validator = (v) =>
  posInt(v) ||
  v === "last" ||
  v === "only" ||
  v === "all" ||
  (Array.isArray(v) && v.length > 0 && v.every(posInt));
/** pptx shape selector. */
const shapeSel: Validator = (v) =>
  v === "title" ||
  v === "body" ||
  v === "picture" ||
  v === "table" ||
  v === "text" ||
  v === "nonTitleText" ||
  (isObj(v) && Object.keys(v).length === 1 && posInt(v.text));
const runWhere: Validator = (v) =>
  isObj(v) &&
  Object.keys(v).length > 0 &&
  Object.entries(v).every(([k, x]) => k === "italic" && bool(x));

// ---------------------------------------------------------------------------
// xlsx-document checks (first worksheet's cells)
// ---------------------------------------------------------------------------

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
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

function parseRef(ref: string): { col: number; row: number } {
  const m = /^([A-Z]+)([0-9]+)$/.exec(ref) as RegExpExecArray;
  return { col: colIndex(m[1] as string), row: Number(m[2]) };
}

const ref = (col: number, row: number) => `${colLetters(col)}${row}`;

/**
 * A cell's value: a literal's text, or a formula's cached value (rendered by the reader);
 * "" for an empty cell; undefined for a value the reader marks as one it does not render.
 */
function cellValue(doc: XlsxDocument, at: string): string | undefined {
  const text = doc.cells[at];
  if (text === undefined) return "";
  if (text.startsWith(MARKERS.formula)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(MARKERS.formula.length));
    } catch {
      return undefined;
    }
    const cached = Array.isArray(parsed) ? parsed[3] : undefined;
    if (typeof cached !== "string" || cached.startsWith("\u0000")) return undefined;
    return cached;
  }
  if (text.startsWith("\u0000")) return undefined;
  return text;
}

type Found = { col: number; row: number } | "none" | "many";

function findHeader(doc: XlsxDocument, names: string | readonly string[]): Found {
  const wanted = new Set((typeof names === "string" ? [names] : names).map((n) => n.trim()));
  const hits = Object.keys(doc.cells).filter((at) => {
    const v = cellValue(doc, at);
    return v !== undefined && wanted.has(v.trim());
  });
  if (hits.length === 0) return "none";
  if (hits.length > 1) return "many";
  return parseRef(hits[0] as string);
}

function headerOutcome(found: Found): Outcome | undefined {
  if (found === "none") return "differs";
  if (found === "many") return "unknown";
  return undefined;
}

/** The last row at or below `from` where column `col` holds a non-empty value. */
function lastRow(doc: XlsxDocument, col: number, from: number): number {
  let last = from - 1;
  for (const at of Object.keys(doc.cells)) {
    const p = parseRef(at);
    if (p.col === col && p.row >= from && (cellValue(doc, at) ?? "x") !== "")
      last = Math.max(last, p.row);
  }
  return last;
}

const TRANSFORMS: Record<string, (s: string) => string | undefined> = {
  zeroPad7: (s) => (/^\d{1,7}$/.test(s.trim()) ? s.trim().padStart(7, "0") : undefined),
  titleCaseCollapse: (s) =>
    s
      .trim()
      .split(/\s+/)
      .map((w) => (w === "" ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
      .join(" "),
};

function num(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const t = text
    .trim()
    .replace(/^\$/, "")
    .replace(/^(-?)\$/, "$1");
  if (!/^-?\d+(\.\d+)?$/.test(t)) return undefined;
  return Number(t);
}

type CheckDef<M> = {
  readonly reader: ReaderId;
  readonly params: Readonly<Record<string, Validator>>;
  readonly run: (model: M, p: Record<string, unknown>) => Outcome;
};

const xlsxChecks: Record<string, CheckDef<XlsxDocument>> = {
  "xlsx.columnTransform": {
    reader: "xlsx-document",
    params: { target: str, source: strOrStrs, transform: oneOf(...Object.keys(TRANSFORMS)) },
    run(doc, p) {
      const src = findHeader(doc, p.source as string | string[]);
      const tgt = findHeader(doc, p.target as string);
      const bad = headerOutcome(src) ?? headerOutcome(tgt);
      if (bad) return bad;
      const s = src as { col: number; row: number };
      const t = tgt as { col: number; row: number };
      if (s.row !== t.row) return "differs";
      const transform = TRANSFORMS[p.transform as string] as (x: string) => string | undefined;
      const end = lastRow(doc, s.col, s.row + 1);
      const out: Outcome[] = [];
      for (let row = s.row + 1; row <= end; row++) {
        const sv = cellValue(doc, ref(s.col, row));
        const tv = cellValue(doc, ref(t.col, row));
        if (sv === "") continue;
        if (sv === undefined || tv === undefined) {
          out.push("unknown");
          continue;
        }
        const want = transform(sv);
        out.push(want === undefined ? "unknown" : tv === want ? "holds" : "differs");
      }
      return out.length === 0 ? "differs" : all(out);
    },
  },
  "xlsx.uniqueInOrder": {
    reader: "xlsx-document",
    params: { target: str, source: str },
    run(doc, p) {
      const src = findHeader(doc, p.source as string);
      const tgt = findHeader(doc, p.target as string);
      const bad = headerOutcome(src) ?? headerOutcome(tgt);
      if (bad) return bad;
      const s = src as { col: number; row: number };
      const t = tgt as { col: number; row: number };
      const end = Math.max(lastRow(doc, s.col, s.row + 1), lastRow(doc, t.col, t.row + 1));
      const seen: string[] = [];
      for (let row = s.row + 1; row <= end; row++) {
        const v = cellValue(doc, ref(s.col, row));
        if (v === undefined) return "unknown";
        if (v !== "" && !seen.includes(v)) seen.push(v);
      }
      if (seen.length === 0) return "differs";
      const got: string[] = [];
      for (let row = t.row + 1; row <= end; row++) {
        const v = cellValue(doc, ref(t.col, row));
        if (v === undefined) return "unknown";
        got.push(v);
      }
      while (got.length > 0 && got[got.length - 1] === "") got.pop();
      return got.length === seen.length && got.every((v, i) => v === seen[i]) ? "holds" : "differs";
    },
  },
  "xlsx.sequence": {
    reader: "xlsx-document",
    params: { target: str, prefix: str },
    run(doc, p) {
      const tgt = findHeader(doc, p.target as string);
      const bad = headerOutcome(tgt);
      if (bad) return bad;
      const t = tgt as { col: number; row: number };
      let end = t.row;
      for (const at of Object.keys(doc.cells)) {
        const q = parseRef(at);
        if (q.col !== t.col && q.row > t.row && (cellValue(doc, at) ?? "x") !== "")
          end = Math.max(end, q.row);
      }
      if (end === t.row) return "differs";
      const out: Outcome[] = [];
      for (let row = t.row + 1; row <= end; row++) {
        const v = cellValue(doc, ref(t.col, row));
        out.push(
          v === undefined
            ? "unknown"
            : v === `${p.prefix as string}${row - t.row}`
              ? "holds"
              : "differs",
        );
      }
      return all(out);
    },
  },
  "xlsx.difference": {
    reader: "xlsx-document",
    params: { target: str, rightOf: strOrStrs, minuend: str, subtrahend: strOrStrs },
    run(doc, p) {
      const tgt = findHeader(doc, p.target as string);
      const left = findHeader(doc, p.rightOf as string | string[]);
      const a = findHeader(doc, p.minuend as string);
      const b = findHeader(doc, p.subtrahend as string | string[]);
      const bad = headerOutcome(tgt) ?? headerOutcome(left) ?? headerOutcome(a) ?? headerOutcome(b);
      if (bad) return bad;
      const [t, l, ac, bc] = [tgt, left, a, b] as { col: number; row: number }[];
      if (!t || !l || !ac || !bc) return "unknown";
      if (t.row !== l.row || t.col !== l.col + 1) return "differs";
      const end = lastRow(doc, ac.col, ac.row + 1);
      const out: Outcome[] = [];
      for (let row = ac.row + 1; row <= end; row++) {
        const av = cellValue(doc, ref(ac.col, row));
        if (av === "") continue;
        const x = num(av);
        const y = num(cellValue(doc, ref(bc.col, row)));
        const z = num(cellValue(doc, ref(t.col, row)));
        if (x === undefined || y === undefined || z === undefined) {
          const zt = cellValue(doc, ref(t.col, row));
          out.push(zt === "" ? "differs" : "unknown");
          continue;
        }
        out.push(
          Math.abs(z - (x - y)) <= 1e-9 * Math.max(1, Math.abs(x - y)) ? "holds" : "differs",
        );
      }
      return out.length === 0 ? "differs" : all(out);
    },
  },
  "xlsx.transpose": {
    reader: "xlsx-document",
    params: { from: range, to: cellRef },
    run(doc, p) {
      const [a, b] = (p.from as string).split(":") as [string, string];
      const tl = parseRef(a);
      const br = parseRef(b);
      const to = parseRef(p.to as string);
      const out: Outcome[] = [];
      let filled = 0;
      for (let r = tl.row; r <= br.row; r++)
        for (let c = tl.col; c <= br.col; c++) {
          const sv = cellValue(doc, ref(c, r));
          const tv = cellValue(doc, ref(to.col + (r - tl.row), to.row + (c - tl.col)));
          if (sv === undefined || tv === undefined) out.push("unknown");
          else {
            if (sv !== "") filled++;
            out.push(sv === tv ? "holds" : "differs");
          }
        }
      return filled === 0 ? "differs" : all(out);
    },
  },
  "xlsx.fixedDecimals": {
    reader: "xlsx-document",
    params: { column: str, places: posInt },
    run(doc, p) {
      const h = findHeader(doc, p.column as string);
      const bad = headerOutcome(h);
      if (bad) return bad;
      const c = h as { col: number; row: number };
      const end = lastRow(doc, c.col, c.row + 1);
      const shape = new RegExp(`^-?\\$?\\d+\\.\\d{${p.places as number}}$`);
      const out: Outcome[] = [];
      for (let row = c.row + 1; row <= end; row++) {
        const v = cellValue(doc, ref(c.col, row));
        if (v === "") continue;
        out.push(v === undefined ? "unknown" : shape.test(v) ? "holds" : "differs");
      }
      return out.length === 0 ? "differs" : all(out);
    },
  },
};

// ---------------------------------------------------------------------------
// docx checks
// ---------------------------------------------------------------------------

const hasText = (p: DocxParagraph) => p.text.replace(/[\f\s]/g, "") !== "";

function selectParagraphs(doc: DocxDocument, sel: unknown): DocxParagraph[] | "differs" {
  const body = doc.paragraphs.filter((p) => !p.inTable && hasText(p));
  if (sel === "all") return doc.paragraphs.filter(hasText);
  if (sel === "body") return body;
  const s = sel as { first?: number; last?: number; nth?: number };
  const n = (s.first ?? s.last ?? s.nth) as number;
  if (body.length < n) return "differs";
  if (s.nth !== undefined) return [body[n - 1] as DocxParagraph];
  return s.first !== undefined ? body.slice(0, n) : body.slice(body.length - n);
}

/** Every character of a paragraph's runs, with the run it came from. */
function chars(p: DocxParagraph) {
  return p.runs.flatMap((run) => [...run.text].map((ch) => ({ ch, run })));
}

const docxChecks: Record<string, CheckDef<DocxDocument>> = {
  "docx.lineSpacing": {
    reader: "docx",
    params: { paragraphs: paraSel, line: posInt, lineRule: oneOf("auto", "exact", "atLeast") },
    run(doc, p) {
      const paras = selectParagraphs(doc, p.paragraphs);
      if (paras === "differs" || paras.length === 0) return "differs";
      return all(
        paras.map((q) =>
          q.line === undefined
            ? "unknown"
            : q.line === p.line && (q.lineRule ?? "auto") === p.lineRule
              ? "holds"
              : "differs",
        ),
      );
    },
  },
  "docx.align": {
    reader: "docx",
    params: { paragraphs: paraSel, align: oneOf("left", "center", "right", "both") },
    run(doc, p) {
      const paras = selectParagraphs(doc, p.paragraphs);
      if (paras === "differs" || paras.length === 0) return "differs";
      return all(paras.map((q) => (q.align === p.align ? "holds" : "differs")));
    },
  },
  "docx.runs": {
    reader: "docx",
    params: {
      paragraphs: paraSel,
      "where?": runWhere,
      "font?": str,
      "sizePt?": posNum,
      "strike?": bool,
    },
    run(doc, p) {
      const paras = selectParagraphs(doc, p.paragraphs);
      if (paras === "differs") return "differs";
      const where = p.where as { italic?: boolean } | undefined;
      const runs = paras
        .flatMap((q) => q.runs)
        .filter((r) => r.text.trim() !== "")
        .filter((r) => where?.italic === undefined || r.props.italic === where.italic);
      if (runs.length === 0) return "differs";
      return all(
        runs.map((r) => {
          const out: Outcome[] = [];
          if (p.font !== undefined)
            out.push(
              r.props.font == null ? "unknown" : r.props.font === p.font ? "holds" : "differs",
            );
          if (p.sizePt !== undefined)
            out.push(
              r.props.size === undefined
                ? "unknown"
                : r.props.size === (p.sizePt as number) * 2
                  ? "holds"
                  : "differs",
            );
          if (p.strike !== undefined) out.push(r.props.strike === p.strike ? "holds" : "differs");
          return all(out);
        }),
      );
    },
  },
  "docx.tabSplit": {
    reader: "docx",
    params: { words: posInt },
    run(doc, p) {
      const paras = selectParagraphs(doc, "body");
      if (paras === "differs" || paras.length === 0) return "differs";
      const k = p.words as number;
      const shape = new RegExp(`^\\s*\\S+(?:[ ]+\\S+){${k - 1}}\\t+\\S`);
      return all(
        paras.map((q) =>
          shape.test(q.text) && q.tabs.some((t) => t.val === "right" || t.val === "end")
            ? "holds"
            : "differs",
        ),
      );
    },
  },
  "docx.subscriptIn": {
    reader: "docx",
    params: { text: str, index: (v) => Number.isSafeInteger(v) && (v as number) >= 0 },
    run(doc, p) {
      const needle = p.text as string;
      const index = p.index as number;
      const out: Outcome[] = [];
      for (const q of doc.paragraphs) {
        const cs = chars(q);
        const flat = cs.map((c) => c.ch).join("");
        for (let at = flat.indexOf(needle); at >= 0; at = flat.indexOf(needle, at + 1)) {
          const ok = [...needle].every((_, i) => {
            const va = (cs[at + i] as { run: { props: { vertAlign?: string } } }).run.props
              .vertAlign;
            return i === index ? va === "subscript" : va === undefined || va === "baseline";
          });
          out.push(ok ? "holds" : "differs");
        }
      }
      return out.length === 0 ? "differs" : all(out);
    },
  },
  "docx.footerPageNumber": {
    reader: "docx",
    params: { align: oneOf("left", "center", "right") },
    run(doc, p) {
      if (doc.sections.length === 0) return "differs";
      const current = new Map<string, readonly DocxParagraph[]>();
      const out: Outcome[] = [];
      for (const section of doc.sections) {
        for (const f of section.footers) current.set(f.type, f.paragraphs);
        // Every page: the default footer, the first-page one when the section has a title page,
        // and the even-page one when the document has one.
        const types = ["default"];
        if (section.titlePage) types.push("first");
        if (current.has("even")) types.push("even");
        for (const type of types) {
          const paras = current.get(type);
          if (!paras) {
            out.push("differs");
            continue;
          }
          // Where the number shows: the paragraph's alignment, and nothing that moves the field
          // along the line. A tab before the field puts it at a tab stop, not at the paragraph's
          // aligned edge, so a tabbed page number is refused whatever the alignment says.
          const fields = paras.flatMap((q) =>
            q.fieldsAt.filter((f) => /^\s*PAGE\b/i.test(f.instr)).map((f) => ({ q, f })),
          );
          if (fields.length === 0) {
            out.push("differs");
            continue;
          }
          for (const { q, f } of fields)
            out.push(q.align === p.align && !f.before.includes("\t") ? "holds" : "differs");
        }
      }
      return all(out);
    },
  },
  "docx.emptyTable": {
    reader: "docx",
    params: { rows: posInt, cols: posInt },
    run(doc, p) {
      return doc.tables.some(
        (t) =>
          t.rows.length === p.rows &&
          t.rows.every((r) => r.length === p.cols && r.every((c) => c.trim() === "")),
      )
        ? "holds"
        : "differs";
    },
  },
  "docx.wordColors": {
    reader: "docx",
    params: { vowel: color, consonant: color },
    run(doc, p) {
      const out: Outcome[] = [];
      for (const q of doc.paragraphs) {
        const cs = chars(q);
        const flat = cs.map((c) => c.ch).join("");
        for (const m of flat.matchAll(/[A-Za-z][A-Za-z'’-]*/g)) {
          const want = /^[aeiou]/i.test(m[0]) ? (p.vowel as string) : (p.consonant as string);
          const start = m.index as number;
          out.push(
            all(
              [...m[0]].map((_, i) =>
                colorOutcome(
                  (cs[start + i] as { run: { props: { color?: string } } }).run.props.color,
                  want,
                ),
              ),
            ),
          );
        }
      }
      return out.length === 0 ? "differs" : all(out);
    },
  },
  "docx.containsText": {
    reader: "docx",
    params: { text: str },
    run(doc, p) {
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const want = norm(p.text as string);
      return doc.paragraphs.some((q) => norm(q.text).includes(want)) ? "holds" : "differs";
    },
  },
  "docx.absentText": {
    reader: "docx",
    params: { text: str },
    run(doc, p) {
      if (!doc.paragraphs.some(hasText)) return "differs";
      return doc.paragraphs.some((q) => q.text.includes(p.text as string)) ? "differs" : "holds";
    },
  },
  "docx.field": {
    reader: "docx",
    params: { paragraphs: paraSel, instr: str },
    run(doc, p) {
      // The field must be IN each selected paragraph: a field elsewhere does not count.
      const paras = selectParagraphs(doc, p.paragraphs);
      if (paras === "differs" || paras.length === 0) return "differs";
      const re = new RegExp(`^\\s*${p.instr as string}\\b`, "i");
      return all(paras.map((q) => (q.fields.some((f) => re.test(f)) ? "holds" : "differs")));
    },
  },
  "docx.case": {
    reader: "docx",
    params: { rule: oneOf("noUppercase", "wordInitialUpper") },
    run(doc, p) {
      const cs = doc.paragraphs.flatMap((q) => [...chars(q), { ch: "\n", run: undefined }]);
      if (!cs.some((c) => /\p{L}/u.test(c.ch))) return "differs";
      if (p.rule === "noUppercase")
        return cs.some((c) => /\p{Lu}/u.test(c.ch) || (c.run?.props.caps && /\p{L}/u.test(c.ch)))
          ? "differs"
          : "holds";
      let atWordStart = true;
      for (const c of cs) {
        if (/\s/.test(c.ch)) {
          atWordStart = true;
          continue;
        }
        if (atWordStart && /\p{L}/u.test(c.ch)) {
          if (!(/\p{Lu}/u.test(c.ch) || c.run?.props.caps)) return "differs";
          atWordStart = false;
        }
      }
      return "holds";
    },
  },
  "docx.blankPageAtEnd": {
    reader: "docx",
    params: {},
    run(doc) {
      const s = doc.paragraphs.map((q) => q.text + (q.images > 0 ? "\u0001" : "")).join("\n");
      const lastContent = s.search(/[^\s\f][\s\f]*$/);
      if (lastContent < 0) return "differs";
      return s.slice(lastContent + 1).includes("\f") ? "holds" : "differs";
    },
  },
};

// ---------------------------------------------------------------------------
// pptx checks
// ---------------------------------------------------------------------------

function selectSlides(doc: PptxDocument, sel: unknown): PptxSlide[] | Outcome {
  const n = doc.slides.length;
  if (sel === "all") return n === 0 ? "differs" : [...doc.slides];
  if (sel === "only") return n === 1 ? [doc.slides[0] as PptxSlide] : "unknown";
  if (sel === "last") return n === 0 ? "differs" : [doc.slides[n - 1] as PptxSlide];
  const list = Array.isArray(sel) ? (sel as number[]) : [sel as number];
  if (list.some((i) => i > n)) return "differs";
  return list.map((i) => doc.slides[i - 1] as PptxSlide);
}

const nonEmpty = (s: PptxShape) => s.kind === "text" && s.text.trim() !== "";
const isTitle = (s: PptxShape) => s.placeholder === "title" || s.placeholder === "ctrTitle";

function selectShapes(slide: PptxSlide, sel: unknown): PptxShape[] | Outcome {
  const one = (list: PptxShape[]): PptxShape[] | Outcome =>
    list.length === 0 ? "differs" : list.length > 1 ? "unknown" : list;
  if (sel === "title") return one(slide.shapes.filter(isTitle));
  if (sel === "body")
    return one(
      slide.shapes.filter(
        (s) => s.kind === "text" && (s.placeholder === "body" || s.placeholder === "obj"),
      ),
    );
  if (sel === "picture") return one(slide.shapes.filter((s) => s.kind === "picture"));
  if (sel === "table") return one(slide.shapes.filter((s) => s.kind === "table"));
  if (sel === "text") return slide.shapes.filter(nonEmpty);
  if (sel === "nonTitleText") return slide.shapes.filter((s) => nonEmpty(s) && !isTitle(s));
  const nth = (sel as { text: number }).text;
  const texts = slide.shapes.filter(nonEmpty);
  return texts.length < nth ? "differs" : [texts[nth - 1] as PptxShape];
}

/** Run a per-shape rule over the selected slides and shapes. */
function overShapes(
  doc: PptxDocument,
  p: Record<string, unknown>,
  rule: (shape: PptxShape, slide: PptxSlide) => Outcome,
  slideKey = "slides",
): Outcome {
  const slides = selectSlides(doc, p[slideKey]);
  if (typeof slides === "string") return slides;
  const out: Outcome[] = [];
  for (const slide of slides) {
    const shapes = selectShapes(slide, p.shape);
    if (typeof shapes === "string") out.push(shapes);
    else if (shapes.length === 0) out.push("differs");
    else for (const s of shapes) out.push(rule(s, slide));
  }
  return all(out);
}

const textRuns = (s: PptxShape): PptxRun[] =>
  s.paragraphs.flatMap((q) => q.runs).filter((r) => r.text.trim() !== "");

const EMU_PER_CM = 360000;

const pptxChecks: Record<string, CheckDef<PptxDocument>> = {
  "pptx.readable": {
    reader: "pptx",
    params: { minSlides: posInt },
    run: (doc, p) => (doc.slides.length >= (p.minSlides as number) ? "holds" : "differs"),
  },
  "pptx.slideSize": {
    reader: "pptx",
    params: { orientation: oneOf("portrait", "landscape") },
    run: (doc, p) =>
      (p.orientation === "portrait" ? doc.height > doc.width : doc.width > doc.height)
        ? "holds"
        : "differs",
  },
  "pptx.background": {
    reader: "pptx",
    params: { slides: slideSel, color },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      return all(slides.map((s) => colorOutcome(s.background, p.color as string)));
    },
  },
  "pptx.backgroundMatchesTitle": {
    reader: "pptx",
    params: { slides: slideSel },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      return all(
        slides.map((slide) => {
          const titles = selectShapes(slide, "title");
          if (typeof titles === "string") return titles;
          const cols = new Set(textRuns(titles[0] as PptxShape).map((r) => r.color));
          const only = [...cols][0];
          if (cols.size !== 1 || only === undefined || !HEX6.test(only)) return "unknown";
          return colorOutcome(slide.background, only);
        }),
      );
    },
  },
  "pptx.text": {
    reader: "pptx",
    params: { slides: slideSel, shape: shapeSel, "equals?": str, "contains?": str },
    run: (doc, p) =>
      overShapes(doc, p, (s) => {
        const text = s.text.replace(/\s+/g, " ").trim();
        if (p.equals !== undefined) return text === p.equals ? "holds" : "differs";
        return text.includes(p.contains as string) ? "holds" : "differs";
      }),
  },
  "pptx.runs": {
    reader: "pptx",
    params: {
      slides: slideSel,
      shape: shapeSel,
      "sizePt?": posNum,
      "bold?": bool,
      "underline?": bool,
      "font?": str,
      "color?": color,
    },
    run: (doc, p) =>
      overShapes(doc, p, (s) => {
        const runs = textRuns(s);
        if (runs.length === 0) return "differs";
        return all(
          runs.map((r) => {
            const out: Outcome[] = [];
            const exact = (have: unknown, want: unknown): Outcome =>
              have === undefined ? "unknown" : have === want ? "holds" : "differs";
            if (p.sizePt !== undefined)
              out.push(exact(r.size, Math.round((p.sizePt as number) * 100)));
            if (p.bold !== undefined) out.push(exact(r.bold, p.bold));
            if (p.underline !== undefined) out.push(exact(r.underline, p.underline));
            if (p.font !== undefined) out.push(exact(r.latin, p.font));
            if (p.color !== undefined) out.push(colorOutcome(r.color, p.color as string));
            return all(out);
          }),
        );
      }),
  },
  "pptx.align": {
    reader: "pptx",
    params: { slides: slideSel, shape: shapeSel, align: oneOf("l", "ctr", "r") },
    run: (doc, p) =>
      overShapes(doc, p, (s) => {
        const paras = s.paragraphs.filter((q) => q.text.trim() !== "");
        if (paras.length === 0) return "differs";
        return all(
          paras.map((q) =>
            q.align === undefined ? "unknown" : q.align === p.align ? "holds" : "differs",
          ),
        );
      }),
  },
  "pptx.position": {
    reader: "pptx",
    params: { slides: slideSel, shape: shapeSel, where: oneOf("top", "bottom", "right") },
    run: (doc, p) =>
      overShapes(doc, p, (s) => {
        const b = s.box;
        if (!b) return "unknown";
        // The shape must be on the slide: its whole box inside the slide's bounds.
        const onSlide = b.x >= 0 && b.y >= 0 && b.x + b.cx <= doc.width && b.y + b.cy <= doc.height;
        if (!onSlide) return "differs";
        // top / bottom: the named edge of the shape within the slide's outer tenth.
        if (p.where === "top") return b.y <= 0.1 * doc.height ? "holds" : "differs";
        if (p.where === "bottom") return b.y + b.cy >= 0.9 * doc.height ? "holds" : "differs";
        // right: the whole shape in the right half (its left edge at or past the midline).
        return b.x >= doc.width / 2 ? "holds" : "differs";
      }),
  },
  "pptx.pictureSize": {
    reader: "pptx",
    params: { slides: slideSel, which: oneOf("any", "only"), heightCm: posNum, "widthCm?": posNum },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      const near = (have: number, cm: number) =>
        Math.abs(have - cm * EMU_PER_CM) <= cm * EMU_PER_CM * 0.01;
      return all(
        slides.map((slide) => {
          const pics = slide.shapes.filter((s) => s.kind === "picture");
          if (pics.length === 0) return "differs";
          if (p.which === "only" && pics.length > 1) return "unknown";
          const outcomes = pics.map((s): Outcome => {
            if (!s.box) return "unknown";
            const h = near(s.box.cy, p.heightCm as number);
            const w = p.widthCm === undefined || near(s.box.cx, p.widthCm as number);
            return h && w ? "holds" : "differs";
          });
          if (outcomes.includes("holds")) return "holds";
          return all(outcomes);
        }),
      );
    },
  },
  "pptx.notes": {
    reader: "pptx",
    params: { slides: slideSel, "equals?": str, "equalsTitle?": isTrue },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      return all(
        slides.map((slide) => {
          if (slide.notes === undefined) return "differs";
          let want = p.equals as string | undefined;
          if (p.equalsTitle) {
            const t = selectShapes(slide, "title");
            if (typeof t === "string") return t;
            want = (t[0] as PptxShape).text;
          }
          return norm(slide.notes) === norm(want ?? "") && norm(slide.notes) !== ""
            ? "holds"
            : "differs";
        }),
      );
    },
  },
  "pptx.table": {
    reader: "pptx",
    params: {
      "slides?": slideSel,
      "slideTitled?": str,
      "rows?": posInt,
      "cols?": posInt,
      "firstRow?": strs,
    },
    run(doc, p) {
      let slides: PptxSlide[] | Outcome;
      if (p.slideTitled !== undefined) {
        const hits = doc.slides.filter((s) =>
          s.shapes.some((sh) => isTitle(sh) && sh.text.trim() === p.slideTitled),
        );
        slides = hits.length === 1 ? hits : hits.length === 0 ? "differs" : "unknown";
      } else slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      return all(
        slides.map((slide) => {
          const t = selectShapes(slide, "table");
          if (typeof t === "string") return t;
          const rows = (t[0] as PptxShape).table ?? [];
          if (p.rows !== undefined && rows.length !== p.rows) return "differs";
          if (p.cols !== undefined && !rows.every((r) => r.length === p.cols)) return "differs";
          if (p.firstRow !== undefined) {
            const want = p.firstRow as string[];
            const first = (rows[0] ?? []).map((c) => c.trim());
            if (first.length !== want.length || first.some((c, i) => c !== want[i]))
              return "differs";
          }
          return "holds";
        }),
      );
    },
  },
  "pptx.transition": {
    reader: "pptx",
    params: { slides: slideSel, effect: str },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      return all(
        slides.map((s) => (s.transition?.includes(p.effect as string) ? "holds" : "differs")),
      );
    },
  },
  "pptx.media": {
    reader: "pptx",
    params: { extension: str, "slides?": slideSel },
    run(doc, p) {
      const slides = p.slides === undefined ? doc.slides : selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      const ext = (p.extension as string).toLowerCase();
      return slides.some((s) => s.media.some((m) => m.toLowerCase().endsWith(ext)))
        ? "holds"
        : "differs";
    },
  },
  "pptx.duplicatedTail": {
    reader: "pptx",
    params: { count: posInt },
    run(doc, p) {
      const k = p.count as number;
      const n = doc.slides.length;
      if (n < 2 * k) return "differs";
      const print = (s: PptxSlide) =>
        JSON.stringify(s.shapes.map((sh) => [sh.kind, sh.text, sh.table ?? null]));
      for (let i = 0; i < k; i++)
        if (
          print(doc.slides[n - 2 * k + i] as PptxSlide) !==
          print(doc.slides[n - k + i] as PptxSlide)
        )
          return "differs";
      return "holds";
    },
  },
  "pptx.bullets": {
    reader: "pptx",
    params: { slides: slideSel, shape: shapeSel },
    run: (doc, p) =>
      overShapes(doc, p, (s) => {
        const paras = s.paragraphs.filter((q) => q.text.trim() !== "");
        if (paras.length === 0) return "differs";
        return all(
          paras.map((q) =>
            q.bullet === undefined ? "unknown" : q.bullet === "none" ? "differs" : "holds",
          ),
        );
      }),
  },
  "pptx.sameAs": {
    reader: "pptx",
    params: { slides: posInt, like: posInt, shape: oneOf("title") },
    run(doc, p) {
      const a = selectSlides(doc, p.slides);
      const b = selectSlides(doc, p.like);
      if (typeof a === "string") return a;
      if (typeof b === "string") return b;
      const sa = selectShapes(a[0] as PptxSlide, "title");
      const sb = selectShapes(b[0] as PptxSlide, "title");
      if (typeof sa === "string") return sa;
      if (typeof sb === "string") return sb;
      const x = sa[0] as PptxShape;
      const y = sb[0] as PptxShape;
      const out: Outcome[] = [];
      out.push(
        !x.box || !y.box
          ? "unknown"
          : JSON.stringify(x.box) === JSON.stringify(y.box)
            ? "holds"
            : "differs",
      );
      for (const key of ["size", "color"] as const) {
        const vx = new Set(textRuns(x).map((r) => r[key]));
        const vy = new Set(textRuns(y).map((r) => r[key]));
        const [ox] = [...vx];
        const [oy] = [...vy];
        if (
          vx.size !== 1 ||
          vy.size !== 1 ||
          ox === undefined ||
          oy === undefined ||
          ox === "scheme"
        )
          out.push("unknown");
        else out.push(ox === oy ? "holds" : "differs");
      }
      return all(out);
    },
  },
  "pptx.colorsTopToBottom": {
    reader: "pptx",
    params: { slides: posInt, colors },
    run(doc, p) {
      const slides = selectSlides(doc, p.slides);
      if (typeof slides === "string") return slides;
      const want = p.colors as string[];
      const shapes = (slides[0] as PptxSlide).shapes.filter(nonEmpty);
      if (shapes.length !== want.length) return "unknown";
      if (shapes.some((s) => !s.box)) return "unknown";
      const sorted = [...shapes].sort(
        (a, b) => (a.box as { y: number }).y - (b.box as { y: number }).y,
      );
      return all(
        sorted.map((s, i) => {
          const runs = textRuns(s);
          if (runs.length === 0) return "differs";
          return all(runs.map((r) => colorOutcome(r.color, want[i] as string)));
        }),
      );
    },
  },
};

// ---------------------------------------------------------------------------
// libreoffice-profile checks
// ---------------------------------------------------------------------------

const profileChecks: Record<string, CheckDef<Uint8Array>> = {
  "profile.settings": {
    reader: "libreoffice-profile",
    params: { settings: (v) => loProfileFamily.checkSpec({ settings: v }) === undefined },
    run(bytes, p) {
      const out = decideProfile(bytes, { settings: p.settings } as LoProfileSpec);
      return out.status === "verified" ? "holds" : out.status === "refuted" ? "differs" : "unknown";
    },
  },
};

export const CHECKS: Readonly<Record<string, CheckDef<never>>> = {
  ...xlsxChecks,
  ...docxChecks,
  ...pptxChecks,
  ...profileChecks,
} as Record<string, CheckDef<never>>;

// ---------------------------------------------------------------------------
// The spec and the family
// ---------------------------------------------------------------------------

const SPEC_KEYS = new Set(["reader", "instructionSha256", "checks", "seed", "uncertain", "limits"]);
const SHA256 = /^[0-9a-f]{64}$/;
/** Where a sealed seed lives in the run's evidence (#1191): a guest path under the seal folder. */
export const SEED_PREFIX = "osworld/seed/";
const SEED_PATH = /^osworld\/seed\/home\/user\/[^/][^\0]*$/;
/** Readers whose spec compares the saved document with its sealed seed. */
const SEALED: ReadonlySet<ReaderId> = new Set(["xlsx-document", "docx", "pptx"]);

function checkProblem(raw: unknown, index: number, reader: ReaderId): string | undefined {
  const where = `spec.checks[${index}]`;
  if (!isObj(raw)) return `${where} must be an object`;
  const def = typeof raw.check === "string" ? CHECKS[raw.check] : undefined;
  if (!def) return `${where}.check must be a known check kind`;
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

export function instructionSpecProblem(spec: unknown): string | undefined {
  if (!isObj(spec)) return "spec must be an object";
  for (const key of Object.keys(spec))
    if (!SPEC_KEYS.has(key)) return `spec has an unknown field ${JSON.stringify(key)}`;
  const reader = spec.reader as ReaderId;
  if (!(READERS as readonly unknown[]).includes(reader))
    return `spec.reader must be one of ${READERS.join(", ")}`;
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

const STATE_NAME: Record<Exclude<ReaderId, "none">, RegExp> = {
  "xlsx-document": /\.xlsx$/i,
  docx: /\.docx$/i,
  pptx: /\.pptx$/i,
  "libreoffice-profile": /(^|\/)registrymodifications\.xcu$/,
};

/** Read the persisted state with the spec's reader; a refusal is `uncertain` STATE_CORRUPT. */
function readModel(bytes: Uint8Array, reader: ReaderId): unknown {
  try {
    switch (reader) {
      case "xlsx-document":
        return readXlsxDocument(bytes);
      case "docx":
        return readDocxDocument(bytes);
      case "pptx":
        return readPptxDocument(bytes);
      case "libreoffice-profile":
        return bytes;
      case "none":
        throw new StateCorruptError("no gate reader reads this output");
    }
  } catch (error) {
    if (error instanceof XlsxError || error instanceof OoxmlError)
      throw new StateCorruptError(
        `persisted document is not readable by ${reader} (${error.code})`,
      );
    throw error;
  }
}

function numbered(indices: readonly number[]): string {
  return indices.map((i) => String(i + 1)).join(", ");
}

function runChecks(model: unknown, checks: readonly Check[]): Outcome[] {
  return checks.map((c) => {
    const def = CHECKS[c.check] as CheckDef<unknown> | undefined;
    if (!def) return "unknown" as Outcome;
    return def.run(model, c as Record<string, unknown>);
  });
}

/** The sealed seed's bytes, and whether the instruction edits that same file in place. */
export interface SealedSeed {
  readonly bytes: Uint8Array;
  readonly inPlace: boolean;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The saved document against its sealed seed (#1191 part B). Never throws. */
function sealDiff(
  bytes: Uint8Array,
  model: unknown,
  spec: InstructionSpec,
  seal: Uint8Array,
): SeedDiff {
  const checks = spec.checks ?? [];
  try {
    switch (spec.reader) {
      case "xlsx-document":
        return xlsxSeedDiff(readXlsxStructure(seal), readXlsxStructure(bytes), checks);
      case "docx":
        return docxSeedDiff(readDocxDocument(seal), model as DocxDocument, checks);
      case "pptx":
        return pptxSeedDiff(readPptxDocument(seal), model as PptxDocument, checks);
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

/**
 * Decide a task from its persisted state and its instruction spec. A spec with a `seed` is
 * also judged against the sealed seed (#1191 part B): `seal` is that seed's bytes, absent
 * when the gate could not read it (then `uncertain`, never a verdict).
 *
 *  - an edit in place whose saved bytes equal the seed's is `refuted`: the change is not saved;
 *  - content outside the checked targets that provably differs from the seed is `refuted`, and
 *    a difference the comparison cannot attribute is `uncertain` (`osworld-seed-diff.ts`);
 *  - an edit in place whose checks ALL hold on the seed too is `uncertain`: the checks cannot
 *    tell the saved document from the untouched one. A seed the check reader refuses cannot be
 *    run through the checks, so that edit in place is `uncertain` too (#1191 round 2, B2).
 */
export function decideInstruction(
  bytes: Uint8Array,
  spec: InstructionSpec,
  seal?: SealedSeed,
): OracleOutput {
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
  const outcomes = runChecks(model, checks);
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
    let seedModel: unknown;
    try {
      seedModel = readModel(seal.bytes, spec.reader);
    } catch {
      seedModel = undefined;
    }
    // #1191 round 2, B2: a seed the check reader refuses (an Excel-written workbook, say) cannot
    // be run through the checks, so the gate cannot tell the saved document from the untouched
    // one by them: uncertain, never a silent pass.
    if (seedModel === undefined)
      return {
        status: "uncertain",
        reasons: [
          `the ${spec.reader} reader cannot read the sealed seed, so whether the checks also hold on the untouched document is unknown`,
        ],
      };
    if (runChecks(seedModel, checks).every((o) => o === "holds"))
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

/** The evidence path of the state file inside the gate's `ref` (`<runId>/<stateFile>`). */
function stateFileOf(ref: string): string {
  return ref.slice(ref.indexOf("/") + 1);
}

export const osworldInstructionFamily: OracleFamily = {
  id: "osworld-instruction",
  version: "2",
  checkSpec: instructionSpecProblem,
  stateFiles(spec, stateFile) {
    const seed = (spec as InstructionSpec).seed;
    return seed === undefined ? [stateFile] : [stateFile, seed];
  },
  checkStateFile(stateFile, spec) {
    const { reader, checks } = spec as InstructionSpec;
    if (checks !== undefined && reader !== "none" && !STATE_NAME[reader].test(stateFile))
      return `stateFile does not name a file the ${reader} reader reads`;
    if (
      !/^osworld\/(home\/user\/[^/][^\0]*|libreoffice\/registrymodifications\.xcu)$/.test(stateFile)
    )
      return "stateFile must be under osworld/home/user/ or the captured LibreOffice profile";
    if (stateFile.split("/").some((seg) => seg === ".." || seg === "."))
      return "stateFile must not climb";
    return undefined;
  },
  decide(bytes, raw, ref, inputs) {
    const spec = raw as InstructionSpec;
    if (spec.seed === undefined) return decideInstruction(bytes, spec);
    const sealed = inputs?.states?.get(spec.seed);
    const stateFile = stateFileOf(ref);
    return decideInstruction(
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
