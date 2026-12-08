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
import type { DocxDocument, DocxNoteToken, DocxParagraph } from "./docx-document.ts";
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
    // in either is not provably collateral, but never accepted. If either side's formula text
    // is missing (an unresolvable shared formula), fail closed (#1197).
    if (av !== bv) return "unknown";
    if (a.ft === undefined || b.ft === undefined || a.ft !== b.ft) return "unknown";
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
    if (sheet.state !== other.state) return changed("a sheet was hidden or unhidden");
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
  /**
   * Resolve each paragraph's note references to note-part ordinals and within-paragraph
   * position (`text(r.before)`), so moves across or within a paragraph, swaps and id-swaps
   * all differ (#1197, B3).
   */
  const noteKey = (doc: DocxDocument) => {
    const indexByKind = {
      footnote: new Map(doc.notes.footnotes.map((n, i) => [n.id, i])),
      endnote: new Map(doc.notes.endnotes.map((n, i) => [n.id, i])),
      comment: new Map(doc.notes.comments.map((n, i) => [n.id, i])),
    } as const;
    return (p: DocxParagraph) =>
      p.noteRefs.map((r) => {
        const idx = indexByKind[r.kind].get(r.id);
        const key = idx === undefined ? `${r.kind}:id:${r.id}` : `${r.kind}:${idx}`;
        return { key, before: text(r.before) };
      });
  };
  const imagesOf = (p: DocxParagraph) =>
    p.imagesAt.map((img) => ({ sha256: img.sha256, before: text(img.before) }));
  const prints = (
    doc: DocxDocument,
    others: (p: DocxParagraph) => RegExp[],
    includeRefs: boolean,
  ) => {
    const refsOf = noteKey(doc);
    return doc.paragraphs
      .map((p) => ({
        text: text(p.textOutsideFields),
        fields: p.fields.filter((f) => !others(p).some((re) => re.test(f))).map(instr),
        ...(includeRefs ? { refs: refsOf(p) } : {}),
      }))
      .filter(
        (x) => x.text !== "" || x.fields.length > 0 || (includeRefs && (x.refs?.length ?? 0) > 0),
      )
      .map((x) => JSON.stringify(x));
  };
  const seedAllowed = allowed(seed);
  const savedAllowed = allowed(saved);
  const aText = prints(seed, (p) => seedAllowed.get(p) ?? [], false);
  const bText = prints(saved, (p) => savedAllowed.get(p) ?? [], false);
  if (JSON.stringify(aText) !== JSON.stringify(bText)) {
    return aText.length !== bText.length
      ? changed("paragraphs were added or removed outside the checked targets")
      : changed("paragraph text outside the checked targets differs from the sealed seed");
  }
  const pageNumber = of(checks, "docx.footerPageNumber").length > 0;
  const parts = (doc: DocxDocument, kind: "headers" | "footers") => {
    const refsOf = noteKey(doc);
    return doc.sections.map((s) =>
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
                refs: refsOf(p),
                images: imagesOf(p),
              }))
              .filter(
                (x) =>
                  x.text !== "" || x.fields.length > 0 || x.refs.length > 0 || x.images.length > 0,
              ),
          ),
        ]),
      ),
    );
  };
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
  // Footnotes, endnotes and comments (#1191 round 3 B4, #1197 B2/B4): no check adds or removes
  // them, so each note's exact per-paragraph token stream (whitespace and structural elements
  // exact, no target-text stripping; case folded only when a `docx.case` check is present) and
  // reference placement must match the seed's.
  const noteToken = (tok: DocxNoteToken) =>
    typeof tok === "string" ? (fold ? tok.toLowerCase() : tok) : tok;
  const notes = (d: DocxDocument, kind: "footnotes" | "endnotes" | "comments") =>
    JSON.stringify(d.notes[kind].map((n) => n.paragraphs.map((p) => p.map(noteToken))));
  for (const kind of ["footnotes", "endnotes", "comments"] as const)
    if (notes(seed, kind) !== notes(saved, kind))
      return changed(`${kind} differ from the sealed seed`);
  const aPlaced = prints(seed, (p) => seedAllowed.get(p) ?? [], true);
  const bPlaced = prints(saved, (p) => savedAllowed.get(p) ?? [], true);
  if (
    JSON.stringify(aPlaced) !== JSON.stringify(bPlaced) ||
    JSON.stringify(seed.notes.refs) !== JSON.stringify(saved.notes.refs)
  )
    return changed("references to footnotes, endnotes or comments differ from the sealed seed");
  const tables = (d: DocxDocument) =>
    d.tables
      .map((t) => t.rows.map((r) => r.map(text)))
      .filter((rows) => rows.some((r) => r.some((c) => c !== "")))
      .map((rows) => JSON.stringify(rows));
  if (JSON.stringify(tables(seed)) !== JSON.stringify(tables(saved)))
    return changed("a table outside the checked targets differs from the sealed seed");
  const placedImages = (d: DocxDocument) =>
    d.paragraphs
      .map((p) => ({ text: text(p.textOutsideFields), images: imagesOf(p) }))
      .filter((x) => x.text !== "" || x.images.length > 0);
  if (JSON.stringify(placedImages(seed)) !== JSON.stringify(placedImages(saved)))
    return changed("a picture outside the checked targets was added, removed or replaced");
  return SAME;
}

// ---------------------------------------------------------------------------
// Impress decks
// ---------------------------------------------------------------------------

const isTitle = (s: PptxShape) => s.placeholder === "title" || s.placeholder === "ctrTitle";
const isBody = (s: PptxShape) =>
  s.kind === "text" && (s.placeholder === "body" || s.placeholder === "obj");
/**
 * Normalized placeholder role class (#1197 B1): LibreOffice's PPTX exporter writes `ctrTitle`
 * as `title` and typeless content placeholders (`obj`) as `body`. Comparing role classes avoids
 * false refusals on PowerPoint-written seeds re-saved by Impress while still catching a swap
 * between title and body.
 */
const shapeRole = (s: PptxShape) => (isTitle(s) ? "title" : isBody(s) ? "body" : "other");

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
  /** Extensions a `pptx.media` check with an explicit `slides` target permits adding on this slide (#1197). */
  readonly mediaExts: string[];
}

/**
 * What a slide holds outside the shapes the checks name: its text (with placeholder role),
 * tables, pictures (by content SHA-256 hash on every slide: #1191 B1.1, #1197), other shapes
 * and, unless a check names them, its speaker notes (B1.2). Media is compared apart.
 */
function slidePrint(slide: PptxSlide, rule: SlideRule | undefined): string {
  const left = (s: PptxShape) => rule?.text.some((f) => f(s)) ?? false;
  const texts = slide.shapes
    .filter((s) => s.kind === "text" && s.text.trim() !== "" && !left(s))
    .map((s) => `${shapeRole(s)}\u0000${norm(s.text)}`)
    .sort();
  const tables = slide.shapes
    .filter((s) => s.kind === "table" && !(rule?.tables ?? false))
    .map((s) => JSON.stringify((s.table ?? []).map((r) => r.map(norm))))
    .sort();
  const pictures = slide.shapes
    .filter((s) => s.kind === "picture")
    .map((s) => s.imageSha256 ?? "")
    .sort();
  const count = (k: PptxShape["kind"]) => slide.shapes.filter((s) => s.kind === k).length;
  return JSON.stringify({
    texts,
    tables,
    pictures,
    other: count("other"),
    notes: rule?.notes ? null : (slide.notes ?? ""),
  });
}

const mediaShapeCount = (slide: PptxSlide) => slide.shapes.filter((s) => s.kind === "media").length;

/**
 * Compare one slide's media parts against the seed's (#1197): every seed media digest must
 * remain present (never removed or replaced); returns the newly added media parts, or `null`
 * if any seed media was removed or replaced.
 */
function addedSlideMedia(
  before: PptxSlide,
  after: PptxSlide,
): readonly { readonly target: string; readonly sha256: string }[] | null {
  if (mediaShapeCount(after) < mediaShapeCount(before)) return null;
  const remaining = new Map<string, number>();
  for (const m of before.mediaParts) remaining.set(m.sha256, (remaining.get(m.sha256) ?? 0) + 1);
  const added: { target: string; sha256: string }[] = [];
  for (const m of after.mediaParts) {
    const left = remaining.get(m.sha256) ?? 0;
    if (left > 0) remaining.set(m.sha256, left - 1);
    else added.push(m);
  }
  for (const left of remaining.values()) if (left > 0) return null;
  return added;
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
    const r = rules.get(i) ?? { text: [], tables: false, notes: false, mediaExts: [] };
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
  // Media (#1197): a `pptx.media` check with `slides` restricts additions to those slides; one
  // without `slides` permits adding matching-extension media on at most one slide per check.
  // Existing seed media is never removed or replaced.
  const unnamedMediaExts: string[] = [];
  for (const c of of(checks, "pptx.media")) {
    const ext = String(c.extension).toLowerCase();
    if (c.slides !== undefined) {
      for (const i of slidesOf(c.slides, n)) rule(i).mediaExts.push(ext);
    } else {
      unnamedMediaExts.push(ext);
    }
  }
  let unnamedAddedSlides = 0;
  for (let i = 0; i < n; i++) {
    const r = rules.get(i);
    const before = seed.slides[i] as PptxSlide;
    const after = saved.slides[i] as PptxSlide;
    if (slidePrint(before, r) !== slidePrint(after, r))
      return changed(
        "a slide's text, tables, pictures or notes outside the checked targets differ from the sealed seed",
      );
    const addedMedia = addedSlideMedia(before, after);
    if (addedMedia === null)
      return changed(
        "a slide's media differs from the sealed seed beyond what the instruction adds",
      );
    const shapeGained = mediaShapeCount(after) > mediaShapeCount(before);
    if (addedMedia.length === 0 && !shapeGained) continue;
    const targetExts = r?.mediaExts ?? [];
    if (targetExts.length > 0) {
      if (!addedMedia.every((m) => targetExts.some((e) => m.target.toLowerCase().endsWith(e))))
        return changed(
          "a slide's media differs from the sealed seed beyond what the instruction adds",
        );
      continue;
    }
    if (unnamedMediaExts.length === 0)
      return changed(
        "a slide's media differs from the sealed seed beyond what the instruction adds",
      );
    if (!addedMedia.every((m) => unnamedMediaExts.some((e) => m.target.toLowerCase().endsWith(e))))
      return changed(
        "a slide's media differs from the sealed seed beyond what the instruction adds",
      );
    unnamedAddedSlides++;
  }
  if (unnamedAddedSlides > unnamedMediaExts.length)
    return unknown("media was added on more slides than the instruction names");
  return SAME;
}
