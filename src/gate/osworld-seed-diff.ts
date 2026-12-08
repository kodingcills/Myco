/**
 * The sealed-seed diff (#1191 part B): does the saved document keep, unchanged, the content the
 * instruction does not name? A state that does the task and also deletes an unrelated sheet,
 * slide or paragraph must not be accepted.
 *
 * The seed is the document the task's setup opened, sealed host side at the episode's first
 * turn (src/osworld-route/myco_document_capture.py). The diff compares it with the document
 * saved at DONE on CONTENT: sheets, cell values, slides, text, tables and pictures. What the
 * spec's checks name (a target column, the selected slides' shapes, added text...) is left out
 * of the comparison; everything else must match. Formatting is not compared (the checks judge
 * the formatting the instruction names; formatting elsewhere is a limit, stated in each spec).
 *
 * Outcome:
 *   `same`     nothing outside the named targets differs;
 *   `changed`  something outside them provably differs (the gate refutes);
 *   `unknown`  a difference the diff cannot attribute (a formula's cached value, a chart sheet,
 *              an ambiguous target), or a side it cannot read (the gate answers uncertain).
 *
 * Reasons name a category, never a value. Independence: it reads the two documents and the
 * spec's checks only (test/benchmark/independence.test.ts).
 */
import type { DocxDocument } from "./docx-document.ts";
import type { Check } from "./osworld-instruction.ts";
import type { PptxDocument, PptxShape, PptxSlide } from "./pptx-document.ts";
import type { SheetStructure, StructureCell } from "./xlsx-structure.ts";

export type DiffOutcome = "same" | "changed" | "unknown";

export interface SeedDiff {
  readonly outcome: DiffOutcome;
  /** What differs, by category (no values); empty when `same`. */
  readonly why: string;
}

const SAME: SeedDiff = { outcome: "same", why: "" };
const changed = (why: string): SeedDiff => ({ outcome: "changed", why });
const unknown = (why: string): SeedDiff => ({ outcome: "unknown", why });

function worst(diffs: readonly SeedDiff[]): SeedDiff {
  return (
    diffs.find((d) => d.outcome === "changed") ?? diffs.find((d) => d.outcome === "unknown") ?? SAME
  );
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const of = (checks: readonly Check[], kind: string) => checks.filter((c) => c.check === kind);

// ---------------------------------------------------------------------------
// Workbooks
// ---------------------------------------------------------------------------

function cellRefParts(at: string): { col: number; row: number } {
  const m = /^([A-Z]+)([0-9]+)$/.exec(at) as RegExpExecArray;
  let col = 0;
  for (const ch of m[1] as string) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) };
}

function sameValue(a: StructureCell | undefined, b: StructureCell | undefined): DiffOutcome {
  const av = a?.v ?? "";
  const bv = b?.v ?? "";
  if (av === bv) return "same";
  // A formula's cached value follows its inputs (a target cell, an inserted column): a change
  // there is not provably collateral.
  if (a?.f || b?.f) return "unknown";
  return "changed";
}

function compareCells(
  a: ReadonlyMap<string, StructureCell>,
  b: ReadonlyMap<string, StructureCell>,
): DiffOutcome {
  let out: DiffOutcome = "same";
  for (const at of new Set([...a.keys(), ...b.keys()])) {
    const o = sameValue(a.get(at), b.get(at));
    if (o === "changed") return "changed";
    if (o === "unknown") out = "unknown";
  }
  return out;
}

/** Column vectors (row -> cell) of a sheet, by column index. */
function columns(
  cells: ReadonlyMap<string, StructureCell>,
): Map<number, Map<number, StructureCell>> {
  const out = new Map<number, Map<number, StructureCell>>();
  for (const [at, cell] of cells) {
    const { col, row } = cellRefParts(at);
    const c = out.get(col) ?? new Map<number, StructureCell>();
    out.set(col, c);
    c.set(row, cell);
  }
  return out;
}

/** Checks whose `target` names a column the instruction fills. */
const COLUMN_TARGETS = [
  "xlsx.columnTransform",
  "xlsx.uniqueInOrder",
  "xlsx.sequence",
  "xlsx.difference",
];

/** The first sheet without the cells the checks name. `undefined`: a target is ambiguous. */
function withoutTargets(
  cells: ReadonlyMap<string, StructureCell>,
  checks: readonly Check[],
): Map<string, StructureCell> | undefined {
  const out = new Map(cells);
  const headers: string[] = [];
  for (const c of checks) {
    if (COLUMN_TARGETS.includes(c.check)) headers.push(String(c.target));
    if (c.check === "xlsx.fixedDecimals") headers.push(String(c.column));
  }
  for (const name of headers) {
    const hits = [...cells].filter(([, cell]) => cell.v.trim() === name.trim());
    if (hits.length > 1) return undefined;
    if (hits.length === 0) continue; // a new column: nothing in this sheet to leave out
    const { col } = cellRefParts((hits[0] as [string, StructureCell])[0]);
    for (const at of cells.keys()) if (cellRefParts(at).col === col) out.delete(at);
  }
  for (const c of of(checks, "xlsx.transpose")) {
    const [a, b] = String(c.from).split(":") as [string, string];
    const tl = cellRefParts(a);
    const br = cellRefParts(b);
    const to = cellRefParts(String(c.to));
    const rows = br.col - tl.col + 1;
    const cols = br.row - tl.row + 1;
    for (const at of cells.keys()) {
      const p = cellRefParts(at);
      if (p.col >= to.col && p.col < to.col + cols && p.row >= to.row && p.row < to.row + rows)
        out.delete(at);
    }
  }
  return out;
}

/**
 * The first sheet outside the targets. An instruction that inserts a column (`xlsx.difference`)
 * shifts every column right of it, so there the remaining columns are compared in order rather
 * than by letter.
 */
function firstSheetDiff(
  seed: ReadonlyMap<string, StructureCell>,
  saved: ReadonlyMap<string, StructureCell>,
  checks: readonly Check[],
): SeedDiff {
  const a = withoutTargets(seed, checks);
  const b = withoutTargets(saved, checks);
  if (!a || !b) return unknown("a target column's header is not unique");
  if (of(checks, "xlsx.difference").length === 0) {
    const o = compareCells(a, b);
    return o === "same"
      ? SAME
      : o === "changed"
        ? changed("cells outside the checked targets differ from the sealed seed")
        : unknown("formula results outside the checked targets differ from the sealed seed");
  }
  const ca = [...columns(a)].sort((x, y) => x[0] - y[0]).map(([, v]) => v);
  const cb = [...columns(b)].sort((x, y) => x[0] - y[0]).map(([, v]) => v);
  if (ca.length !== cb.length)
    return changed("a column outside the checked targets was added or removed");
  let out: DiffOutcome = "same";
  for (const [i, col] of ca.entries()) {
    const other = cb[i] as Map<number, StructureCell>;
    for (const row of new Set([...col.keys(), ...other.keys()])) {
      const o = sameValue(col.get(row), other.get(row));
      if (o === "changed")
        return changed("cells outside the checked targets differ from the sealed seed");
      if (o === "unknown") out = "unknown";
    }
  }
  return out === "same"
    ? SAME
    : unknown("formula results outside the checked targets differ from the sealed seed");
}

export function xlsxSeedDiff(
  seed: readonly SheetStructure[],
  saved: readonly SheetStructure[],
  checks: readonly Check[],
): SeedDiff {
  const names = (s: readonly SheetStructure[]) => JSON.stringify(s.map((x) => x.name));
  if (names(seed) !== names(saved)) return changed("a sheet was added, removed, renamed or moved");
  const out: SeedDiff[] = [];
  for (const [i, sheet] of seed.entries()) {
    const other = saved[i] as SheetStructure;
    if (sheet.cells === undefined || other.cells === undefined) {
      if (sheet.cells !== other.cells) out.push(changed("a sheet changed kind"));
      continue; // a chart sheet: its content is not compared (a limit)
    }
    if (i === 0) {
      out.push(firstSheetDiff(sheet.cells, other.cells, checks));
      continue;
    }
    const o = compareCells(sheet.cells, other.cells);
    if (o === "changed") out.push(changed("a sheet the instruction does not name differs"));
    if (o === "unknown") out.push(unknown("formula results on another sheet differ"));
  }
  return worst(out);
}

// ---------------------------------------------------------------------------
// Writer documents
// ---------------------------------------------------------------------------

export function docxSeedDiff(
  seed: DocxDocument,
  saved: DocxDocument,
  checks: readonly Check[],
): SeedDiff {
  const fold = of(checks, "docx.case").length > 0;
  // Text the instruction removes or adds is left out on both sides.
  const named = [...of(checks, "docx.absentText"), ...of(checks, "docx.containsText")].map((c) =>
    String(c.text),
  );
  const text = (s: string) => {
    let t = s;
    for (const n of named) t = t.split(n).join(" ");
    t = norm(t);
    return fold ? t.toLowerCase() : t;
  };
  const paras = (d: DocxDocument) => d.paragraphs.map((p) => text(p.text)).filter((t) => t !== "");
  const a = paras(seed);
  const b = paras(saved);
  if (of(checks, "docx.field").length > 0) {
    // A field the instruction inserts adds its result to a paragraph, or a paragraph of its own:
    // every seed paragraph must still be there, in order, inside a saved paragraph.
    let j = 0;
    for (const p of a) {
      while (j < b.length && !(b[j] as string).includes(p)) j++;
      if (j === b.length) return changed("a paragraph of the sealed seed is missing or altered");
      j++;
    }
  } else if (JSON.stringify(a) !== JSON.stringify(b)) {
    return a.length !== b.length
      ? changed("paragraphs were added or removed outside the checked targets")
      : changed("paragraph text outside the checked targets differs from the sealed seed");
  }
  const tables = (d: DocxDocument) =>
    d.tables
      .map((t) => t.rows.map((r) => r.map(text)))
      .filter((rows) => rows.some((r) => r.some((c) => c !== "")))
      .map((rows) => JSON.stringify(rows));
  if (JSON.stringify(tables(seed)) !== JSON.stringify(tables(saved)))
    return changed("a table outside the checked targets differs from the sealed seed");
  const images = (d: DocxDocument) => d.paragraphs.reduce((n, p) => n + p.images, 0);
  if (images(seed) !== images(saved)) return changed("a picture was added or removed");
  return SAME;
}

// ---------------------------------------------------------------------------
// Impress decks
// ---------------------------------------------------------------------------

const isTitle = (s: PptxShape) => s.placeholder === "title" || s.placeholder === "ctrTitle";
const isBody = (s: PptxShape) =>
  s.kind === "text" && (s.placeholder === "body" || s.placeholder === "obj");

/** Slide numbers (0-based) a selector names, against a deck of `n` slides. */
function slidesOf(sel: unknown, n: number): number[] {
  if (sel === "all") return [...Array(n).keys()];
  if (sel === "only") return n === 1 ? [0] : [];
  if (sel === "last") return n === 0 ? [] : [n - 1];
  const list = Array.isArray(sel) ? (sel as number[]) : typeof sel === "number" ? [sel] : [];
  return list.filter((i) => i >= 1 && i <= n).map((i) => i - 1);
}

/** Does a text-changing check's shape selector name this shape? */
function namedShape(sel: unknown, s: PptxShape): boolean {
  if (sel === "title") return isTitle(s);
  if (sel === "body") return isBody(s);
  if (sel === "nonTitleText") return s.kind === "text" && !isTitle(s);
  // "text" and { text: n }: any text shape (which one is numbered among the non-empty ones,
  // and the change may empty one, so every text shape on the slide is left out).
  return s.kind === "text";
}

interface SlideRule {
  readonly text: ((s: PptxShape) => boolean)[];
  tables: boolean;
}

function slidePrint(slide: PptxSlide, rule: SlideRule | undefined, mediaNamed: boolean): string {
  const left = (s: PptxShape) => rule?.text.some((f) => f(s)) ?? false;
  const texts = slide.shapes
    .filter((s) => s.kind === "text" && s.text.trim() !== "" && !left(s))
    .map((s) => norm(s.text))
    .sort();
  const tables = slide.shapes
    .filter((s) => s.kind === "table" && !(rule?.tables ?? false))
    .map((s) => JSON.stringify((s.table ?? []).map((r) => r.map(norm))))
    .sort();
  const count = (k: PptxShape["kind"]) => slide.shapes.filter((s) => s.kind === k).length;
  return JSON.stringify({
    texts,
    tables,
    pictures: mediaNamed ? null : count("picture"),
    media: mediaNamed ? null : count("media") + slide.media.length,
    other: count("other"),
  });
}

export function pptxSeedDiff(
  seed: PptxDocument,
  saved: PptxDocument,
  checks: readonly Check[],
): SeedDiff {
  const n = seed.slides.length;
  const added = of(checks, "pptx.duplicatedTail").reduce((k, c) => k + (c.count as number), 0);
  if (saved.slides.length !== n + added)
    return changed("slides were added or removed beyond what the instruction names");
  const rules = new Map<number, SlideRule>();
  const rule = (i: number) => {
    const r = rules.get(i) ?? { text: [], tables: false };
    rules.set(i, r);
    return r;
  };
  for (const c of of(checks, "pptx.text"))
    for (const i of slidesOf(c.slides, n)) rule(i).text.push((s) => namedShape(c.shape, s));
  for (const c of of(checks, "pptx.table")) {
    if (c.slideTitled !== undefined) {
      saved.slides.forEach((s, i) => {
        if (s.shapes.some((sh) => isTitle(sh) && sh.text.trim() === c.slideTitled))
          rule(i).tables = true;
      });
    } else for (const i of slidesOf(c.slides, n)) rule(i).tables = true;
  }
  const mediaNamed = of(checks, "pptx.media").length > 0;
  for (let i = 0; i < n; i++) {
    const r = rules.get(i);
    if (
      slidePrint(seed.slides[i] as PptxSlide, r, mediaNamed) !==
      slidePrint(saved.slides[i] as PptxSlide, r, mediaNamed)
    )
      return changed(
        "a slide's text, tables or pictures outside the checked targets differ from the sealed seed",
      );
  }
  return SAME;
}
