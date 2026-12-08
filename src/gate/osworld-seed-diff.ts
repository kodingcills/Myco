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
import type { DocxDocument, DocxParagraph } from "./docx-document.ts";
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
  // A formula replaced by a value (its result pasted over it), or a value by a formula: the cell
  // no longer computes what the seed's did, whatever it shows (#1191 round 2, B1.5).
  if ((a?.f ?? false) !== (b?.f ?? false)) return "changed";
  if (a?.f && b?.f) {
    // A formula's cached value follows its inputs (a target cell, an inserted column), and its
    // text may be rewritten by a column insertion or by another producer's spelling: a change
    // in either is not provably collateral, but never accepted.
    if (av !== bv) return "unknown";
    if (a.ft !== undefined && b.ft !== undefined && a.ft !== b.ft) return "unknown";
    return "same";
  }
  return av === bv ? "same" : "changed";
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
    if (sheet.drawings !== other.drawings || sheet.pictures !== other.pictures) {
      out.push(
        changed("drawings or pictures outside the checked targets differ from the sealed seed"),
      );
    }
    if (i === 0) {
      out.push(firstSheetDiff(sheet.cells, other.cells, checks));
      continue;
    }
    const o = compareCells(sheet.cells, other.cells);
    if (o === "changed") out.push(changed("a sheet the instruction does not name differs"));
    if (o === "unknown") out.push(unknown("a formula's result or text on another sheet differs"));
  }
  return worst(out);
}

// ---------------------------------------------------------------------------
// Writer documents
// ---------------------------------------------------------------------------

/** Paragraphs a docx selector names (as the checks select them: body paragraphs with text). */
function selectedParagraphs(doc: DocxDocument, sel: unknown): Set<DocxParagraph> {
  const body = doc.paragraphs.filter((p) => !p.inTable && p.text.replace(/[\f\s]/g, "") !== "");
  if (sel === "all" || sel === "body") return new Set(body);
  const s = sel as { first?: number; last?: number; nth?: number };
  if (s.nth !== undefined) return new Set(body.slice(s.nth - 1, s.nth));
  if (s.first !== undefined) return new Set(body.slice(0, s.first));
  if (s.last !== undefined) return new Set(body.slice(Math.max(0, body.length - s.last)));
  return new Set();
}

/**
 * Writer documents. Every paragraph's text is compared OUTSIDE its fields (a field's displayed
 * result is recomputed on every save: a page count, a date), together with the list of its
 * field instructions; paragraphs must match one for one, so text added inside an unrelated
 * paragraph, or a paragraph added anywhere, differs (#1191 round 2, B1.4). A `docx.field`
 * check lets its selected paragraphs gain exactly that field, nothing else. Headers and footers
 * are compared the same way (B1.3); a `docx.footerPageNumber` check lets footers gain a PAGE
 * field.
 */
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
  const instr = (s: string) => norm(s).toUpperCase();
  const fieldChecks = of(checks, "docx.field");
  /** Field instructions a paragraph may gain: those of the field checks that select it. */
  const allowed = (doc: DocxDocument) => {
    const out = new Map<DocxParagraph, RegExp[]>();
    for (const c of fieldChecks)
      for (const p of selectedParagraphs(doc, c.paragraphs))
        out.set(p, [...(out.get(p) ?? []), new RegExp(`^\\s*${String(c.instr)}\\b`, "i")]);
    return out;
  };
  const prints = (doc: DocxDocument, others: (p: DocxParagraph) => RegExp[]) =>
    doc.paragraphs
      .map((p) => ({
        text: text(p.textOutsideFields),
        fields: p.fields.filter((f) => !others(p).some((re) => re.test(f))).map(instr),
      }))
      .filter((x) => x.text !== "" || x.fields.length > 0)
      .map((x) => JSON.stringify(x));
  const seedAllowed = allowed(seed);
  const savedAllowed = allowed(saved);
  const a = prints(seed, (p) => seedAllowed.get(p) ?? []);
  const b = prints(saved, (p) => savedAllowed.get(p) ?? []);
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    return a.length !== b.length
      ? changed("paragraphs were added or removed outside the checked targets")
      : changed("paragraph text outside the checked targets differs from the sealed seed");
  }
  const pageNumber = of(checks, "docx.footerPageNumber").length > 0;
  const parts = (doc: DocxDocument, kind: "headers" | "footers") =>
    doc.sections.map((s) =>
      Object.fromEntries(
        s[kind].map((f) => [
          f.type,
          JSON.stringify(
            f.paragraphs
              .map((p) => ({
                text: text(p.textOutsideFields),
                fields: p.fields
                  .filter((x) => !(kind === "footers" && pageNumber && /^\s*PAGE\b/i.test(x)))
                  .map(instr),
              }))
              .filter((x) => x.text !== "" || x.fields.length > 0),
          ),
        ]),
      ),
    );
  if (seed.sections.length !== saved.sections.length)
    return changed("a section was added or removed");
  const EMPTY = "[]";
  for (const kind of ["headers", "footers"] as const) {
    const sa = parts(seed, kind);
    const sb = parts(saved, kind);
    for (const [i, before] of sa.entries()) {
      const after = sb[i] as Record<string, string>;
      for (const type of new Set([...Object.keys(before), ...Object.keys(after)])) {
        // A header or footer the instruction creates (a page number's footer) holds nothing
        // else; one present on either side must otherwise match.
        if ((before[type] ?? EMPTY) === (after[type] ?? EMPTY)) continue;
        // Placing a page number can bring words with it ("Page 1"): a footer that differs
        // under a page-number check is not provably collateral, but never accepted.
        if (kind === "footers" && pageNumber)
          return unknown("a footer differs from the sealed seed beyond the page number");
        return changed(
          `${kind === "headers" ? "a header" : "a footer"} differs from the sealed seed`,
        );
      }
    }
  }
  // Footnotes, endnotes and comments (#1191 round 3, B4): no check names them, so each note's
  // text and the body's references to each kind must match the seed's.
  const notes = (d: DocxDocument, kind: "footnotes" | "endnotes" | "comments") =>
    JSON.stringify(d.notes[kind].map(text));
  for (const kind of ["footnotes", "endnotes", "comments"] as const)
    if (notes(seed, kind) !== notes(saved, kind))
      return changed(`${kind} differ from the sealed seed`);
  if (JSON.stringify(seed.notes.refs) !== JSON.stringify(saved.notes.refs))
    return changed("references to footnotes, endnotes or comments differ from the sealed seed");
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
  /** A `pptx.notes` check names this slide's speaker notes. */
  notes: boolean;
}

/**
 * What a slide holds outside the shapes the checks name: its text, tables, pictures (counted
 * on every slide: #1191 round 2, B1.1), other shapes and, unless a check names them, its
 * speaker notes (B1.2). Media is compared apart (`mediaOf`).
 */
function slidePrint(slide: PptxSlide, rule: SlideRule | undefined): string {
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
    pictures: count("picture"),
    other: count("other"),
    notes: rule?.notes ? null : norm(slide.notes ?? ""),
  });
}

/** A slide's media: media shapes and media relationships. */
const mediaOf = (slide: PptxSlide) =>
  slide.shapes.filter((s) => s.kind === "media").length + slide.media.length;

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
    const r = rules.get(i) ?? { text: [], tables: false, notes: false };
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
  for (const c of of(checks, "pptx.notes"))
    for (const i of slidesOf(c.slides, n)) rule(i).notes = true;
  // The instruction adds audio or video to a slide it does not name: media may be added (on any
  // slide), never removed. Without a media check, media is compared as it is.
  const mediaNamed = of(checks, "pptx.media").length > 0;
  for (let i = 0; i < n; i++) {
    const r = rules.get(i);
    const before = seed.slides[i] as PptxSlide;
    const after = saved.slides[i] as PptxSlide;
    if (slidePrint(before, r) !== slidePrint(after, r))
      return changed(
        "a slide's text, tables, pictures or notes outside the checked targets differ from the sealed seed",
      );
    const m0 = mediaOf(before);
    const m1 = mediaOf(after);
    if (mediaNamed ? m1 < m0 : m1 !== m0)
      return changed(
        "a slide's media differs from the sealed seed beyond what the instruction adds",
      );
  }
  return SAME;
}
