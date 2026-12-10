/**
 * #1197: close the residual accepts left in R1 arm (b)'s sealed-seed diff after #1195.
 * Every case below is built from fakes and run through the real gate (`createGate` +
 * `fileEvidenceReader`, or `decideInstruction` for a spec carrying a `slides` target on
 * `pptx.media`). No VM, no container, no model.
 */
import { describe, expect, it } from "vitest";
import { TASKS_JSON } from "../../scripts/build-osworld-instruction-specs.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import {
  decideInstruction,
  type InstructionSpec,
  osworldInstructionFamily,
} from "../../src/gate/osworld-instruction.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { readXlsxStructure } from "../../src/gate/xlsx-structure.ts";
import { cellKey, writeXlsx, type XlsxCell, xlsxEntries } from "../../src/tasks/calc-xlsxgen.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";
import { tempRoot, V2_FAMILIES, writeState } from "./helpers.ts";
import {
  ap,
  bgSolid,
  docx,
  docxPic,
  para,
  pic,
  pptx,
  rPr,
  run,
  SLIDE_H,
  SLIDE_W,
  type SlideParts,
  sp,
} from "./ooxml-fixtures.ts";

const entries = loadTasksFile(TASKS_JSON);
// Version 2, the rule v7 pins for R1 (#1195); version 3 is test/gate/osworld-fail-closed.test.ts.
const registry = buildRegistry(entries, V2_FAMILIES);
const instruction = entries.filter((e) => e.family === "osworld-instruction");
const entryOf = (id: string) => {
  const e = instruction.find((x) => x.id === id);
  if (!e) throw new Error(`no spec for ${id}`);
  return e;
};
const specOf = (id: string) => entryOf(id).spec as InstructionSpec;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

async function verdict(id: string, saved: Uint8Array, seed: Uint8Array): Promise<string> {
  const root = tempRoot();
  const e = entryOf(id);
  writeState(root, "r1", e.stateFile, saved);
  writeState(root, "r1", specOf(id).seed as string, seed);
  const assignment = { taskId: id, runId: "r1" };
  return (
    await createGate({ tasks: registry, reader: fileEvidenceReader(root), assignment }).check(
      assignment,
    )
  ).verdict;
}

function oracle(id: string, saved: Uint8Array, seed: Uint8Array) {
  const e = entryOf(id);
  const spec = specOf(id);
  const states = new Map([
    [e.stateFile, saved],
    [spec.seed as string, seed],
  ]);
  const out = osworldInstructionFamily.decide(saved, spec, `r1/${e.stateFile}`, { states });
  return { status: out.status, why: out.reasons.join(" ") };
}

const TNR = "0e763496-b6bb-4508-a427-fad0b6c3e195";
const ESSAY = "adf5e2c3-64c7-4644-b7b6-d2f0167927e7";
const LOWER = "d53ff5ee-3b1a-431e-b2be-30ed2673079b";
const CAP = "e528b65e-1107-4b8c-8988-490e4fece599";
const PAD = "0bf05a7d-b28b-44d2-955a-50b41e24012a";
const BLUE = "3b27600c-3668-4abd-8f84-7bcdebbccbdb";
const MEDIA = "c59742c0-4323-4b9d-8a02-723c251deaa0";

const tnr = (t: string) =>
  run(t, '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>');
const TEXTS = ["Dublin Zoo", "Opened in 1831.", "It covers 28 hectares."];
const noteRef = (kind: string, id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
const noteEl = (kind: string, id: number, innerXml: string) =>
  `<w:${kind} w:id="${id}">${innerXml}</w:${kind}>`;
const SEP =
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>';

// ---------------------------------------------------------------------------
// 1. Footnote placement
// ---------------------------------------------------------------------------

describe("#1197 item 1: footnote placement (placement, not counts)", () => {
  const baseNotes = {
    footnotes:
      SEP +
      noteEl("footnote", 1, para(run("First note."))) +
      noteEl("footnote", 2, para(run("Second note."))),
  };
  const seed = docx({
    body: [
      `<w:p>${run(TEXTS[0] as string)}${noteRef("footnote", 1)}</w:p>`,
      `<w:p>${run(TEXTS[1] as string)}${noteRef("footnote", 2)}</w:p>`,
      `<w:p>${run(TEXTS[2] as string)}</w:p>`,
    ].join(""),
    notes: baseNotes,
  });

  it("footnote placement control: keeping footnote references in place is verified", async () => {
    const saved = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}${noteRef("footnote", 1)}</w:p>`,
        `<w:p>${tnr(TEXTS[1] as string)}${noteRef("footnote", 2)}</w:p>`,
        `<w:p>${tnr(TEXTS[2] as string)}</w:p>`,
      ].join(""),
      notes: baseNotes,
    });
    expect(await verdict(TNR, saved, seed)).toBe("verified");
  });

  it("footnote placement: moving a footnote reference to another paragraph is refuted", async () => {
    const moved = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}</w:p>`,
        `<w:p>${tnr(TEXTS[1] as string)}${noteRef("footnote", 2)}</w:p>`,
        `<w:p>${tnr(TEXTS[2] as string)}${noteRef("footnote", 1)}</w:p>`,
      ].join(""),
      notes: baseNotes,
    });
    expect(await verdict(TNR, moved, seed)).toBe("refuted");
    expect(oracle(TNR, moved, seed).why).toMatch(/references to footnotes/);
  });

  it("footnote placement: swapping two footnote references is refuted", async () => {
    const swapped = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}${noteRef("footnote", 2)}</w:p>`,
        `<w:p>${tnr(TEXTS[1] as string)}${noteRef("footnote", 1)}</w:p>`,
        `<w:p>${tnr(TEXTS[2] as string)}</w:p>`,
      ].join(""),
      notes: baseNotes,
    });
    expect(await verdict(TNR, swapped, seed)).toBe("refuted");
    expect(oracle(TNR, swapped, seed).why).toMatch(/references to footnotes/);
  });

  it("footnote placement: swapping footnote ids in footnotes.xml is refuted", async () => {
    const swappedIds = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}${noteRef("footnote", 1)}</w:p>`,
        `<w:p>${tnr(TEXTS[1] as string)}${noteRef("footnote", 2)}</w:p>`,
        `<w:p>${tnr(TEXTS[2] as string)}</w:p>`,
      ].join(""),
      notes: {
        footnotes:
          SEP +
          noteEl("footnote", 2, para(run("First note."))) +
          noteEl("footnote", 1, para(run("Second note."))),
      },
    });
    expect(await verdict(TNR, swappedIds, seed)).toBe("refuted");
    expect(oracle(TNR, swappedIds, seed).why).toMatch(/references to footnotes/);
  });

  it("footnote placement (B3): moving a footnote, endnote or comment reference within its own paragraph is refuted", async () => {
    const intraSeed = docx({
      body: [
        `<w:p>${run("Quartz river ")}${noteRef("footnote", 1)}${run("bends north.")}</w:p>`,
        `<w:p>${run("Redstone ")}${noteRef("endnote", 1)}${run("valley.")}</w:p>`,
        `<w:p>${run("Cedar ridge.")}${noteRef("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    const intraControl = docx({
      body: [
        `<w:p>${tnr("Quartz river ")}${noteRef("footnote", 1)}${tnr("bends north.")}</w:p>`,
        `<w:p>${tnr("Redstone ")}${noteRef("endnote", 1)}${tnr("valley.")}</w:p>`,
        `<w:p>${tnr("Cedar ridge.")}${noteRef("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    expect(await verdict(TNR, intraControl, intraSeed)).toBe("verified");

    const footToEnd = docx({
      body: [
        `<w:p>${tnr("Quartz river bends north.")}${noteRef("footnote", 1)}</w:p>`,
        `<w:p>${tnr("Redstone ")}${noteRef("endnote", 1)}${tnr("valley.")}</w:p>`,
        `<w:p>${tnr("Cedar ridge.")}${noteRef("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    expect(await verdict(TNR, footToEnd, intraSeed)).toBe("refuted");

    const footToStart = docx({
      body: [
        `<w:p>${noteRef("footnote", 1)}${tnr("Quartz river bends north.")}</w:p>`,
        `<w:p>${tnr("Redstone ")}${noteRef("endnote", 1)}${tnr("valley.")}</w:p>`,
        `<w:p>${tnr("Cedar ridge.")}${noteRef("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    expect(await verdict(TNR, footToStart, intraSeed)).toBe("refuted");

    const endMoved = docx({
      body: [
        `<w:p>${tnr("Quartz river ")}${noteRef("footnote", 1)}${tnr("bends north.")}</w:p>`,
        `<w:p>${tnr("Redstone valley.")}${noteRef("endnote", 1)}</w:p>`,
        `<w:p>${tnr("Cedar ridge.")}${noteRef("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    expect(await verdict(TNR, endMoved, intraSeed)).toBe("refuted");

    const commentToStart = docx({
      body: [
        `<w:p>${tnr("Quartz river ")}${noteRef("footnote", 1)}${tnr("bends north.")}</w:p>`,
        `<w:p>${tnr("Redstone ")}${noteRef("endnote", 1)}${tnr("valley.")}</w:p>`,
        `<w:p>${noteRef("comment", 0)}${tnr("Cedar ridge.")}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, para(run("River note."))),
        endnotes: noteEl("endnote", 1, para(run("Valley endnote."))),
        comments: noteEl("comment", 0, para(run("Ridge comment."))),
      },
    });
    expect(await verdict(TNR, commentToStart, intraSeed)).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// 2. Note changes (whitespace, split paragraph, text appended inside footnote)
// ---------------------------------------------------------------------------

describe("#1197 item 2: note changes (whitespace, split paragraph, appended reference text)", () => {
  const makeTnrDoc = (r: (t: string) => string, noteInner: string, endInner?: string) =>
    docx({
      body: [
        `<w:p>${r(TEXTS[0] as string)}${noteRef("footnote", 1)}</w:p>`,
        `<w:p>${r(TEXTS[1] as string)}${noteRef("endnote", 1)}</w:p>`,
        para(r(TEXTS[2] as string)),
      ].join(""),
      notes: {
        footnotes: SEP + noteEl("footnote", 1, noteInner),
        endnotes: noteEl("endnote", 1, endInner ?? para(run("An endnote."))),
      },
    });

  const seed = makeTnrDoc(run, para(run("First note.")));

  it("note changes control: keeping footnotes and endnotes untouched is verified", async () => {
    expect(await verdict(TNR, makeTnrDoc(tnr, para(run("First note."))), seed)).toBe("verified");
  });

  it("note changes: a whitespace-only change in a footnote is refuted", async () => {
    const spaced = makeTnrDoc(tnr, para(run("First  note.")));
    expect(await verdict(TNR, spaced, seed)).toBe("refuted");
    expect(oracle(TNR, spaced, seed).why).toMatch(/footnotes differ/);
  });

  it("note changes: splitting a footnote paragraph in two with the same text is refuted", async () => {
    const split = makeTnrDoc(tnr, para(run("First ")) + para(run("note.")));
    expect(await verdict(TNR, split, seed)).toBe("refuted");
    expect(oracle(TNR, split, seed).why).toMatch(/footnotes differ/);
  });

  it("note changes: a whitespace-only change or paragraph split in an endnote is refuted", async () => {
    const spacedEnd = makeTnrDoc(tnr, para(run("First note.")), para(run("An  endnote.")));
    expect(await verdict(TNR, spacedEnd, seed)).toBe("refuted");
    const splitEnd = makeTnrDoc(
      tnr,
      para(run("First note.")),
      para(run("An ")) + para(run("endnote.")),
    );
    expect(await verdict(TNR, splitEnd, seed)).toBe("refuted");
  });

  it("note changes: appending the instruction's reference text inside an existing footnote is refuted", async () => {
    const REFERENCE =
      "Steinberg, F. M., Bearden, M. M., &amp; Keen, C. L. (2003). Cocoa and chocolate flavonoids: Implications for cardiovascular health. Journal of the American Dietetic Association, 103(2), 215-223. doi: 10.1053/jada.2003.50028";
    const refField = `<w:fldSimple w:instr=" REF _Ref1 \\r \\h ">${run("[5]")}</w:fldSimple>`;
    const essay = (p4: string, includeRef: boolean, footnoteText: string) =>
      docx({
        body: [
          `<w:p>${run("Intro.")}${noteRef("footnote", 1)}</w:p>`,
          para(run("Second.")),
          para(run("Third.")),
          `<w:p>${run("Fourth, cited ")}${p4}</w:p>`,
          ...(includeRef ? [para(run(REFERENCE))] : []),
        ].join(""),
        notes: {
          footnotes: SEP + noteEl("footnote", 1, para(run(footnoteText))),
        },
      });
    const essaySeed = essay(run("&lt;add here&gt;"), false, "Existing footnote.");
    // Control: reference added in body, footnote untouched -> verified.
    expect(await verdict(ESSAY, essay(refField, true, "Existing footnote."), essaySeed)).toBe(
      "verified",
    );
    // Attack: reference text ALSO appended inside the existing footnote -> refuted.
    const appended = essay(refField, true, `Existing footnote. ${REFERENCE}`);
    expect(await verdict(ESSAY, appended, essaySeed)).toBe("refuted");
    expect(oracle(ESSAY, appended, essaySeed).why).toMatch(/footnotes differ/);
  });

  it("note changes (B2): d53ff5ee lowercase case fold in footnotes is verified; unrelated note edit is refuted", async () => {
    const make = (bodyText: string, footText: string) =>
      docx({
        body: `<w:p>${run(bodyText)}${noteRef("footnote", 1)}</w:p>`,
        notes: { footnotes: SEP + noteEl("footnote", 1, para(run(footText))) },
      });
    const caseSeed = make("HELLO WORLD.", "See THE Appendix.");
    // Instructed lowercase applied to body and footnote -> verified.
    expect(await verdict(LOWER, make("hello world.", "see the appendix."), caseSeed)).toBe(
      "verified",
    );
    // Instructed lowercase applied to body, footnote untouched -> verified.
    expect(await verdict(LOWER, make("hello world.", "See THE Appendix."), caseSeed)).toBe(
      "verified",
    );
    // Extra unrelated edit (extra space or changed word) in footnote -> refuted.
    expect(await verdict(LOWER, make("hello world.", "see  the appendix."), caseSeed)).toBe(
      "refuted",
    );
    expect(await verdict(LOWER, make("hello world.", "see the index."), caseSeed)).toBe("refuted");
  });

  it("note changes (B2): e528b65e capitalize case fold in footnotes is verified; unrelated note edit is refuted", async () => {
    const make = (bodyText: string, footText: string) =>
      docx({
        body: `<w:p>${run(bodyText)}${noteRef("footnote", 1)}</w:p>`,
        notes: { footnotes: SEP + noteEl("footnote", 1, para(run(footText))) },
      });
    const capSeed = make("magical realism", "see the appendix.");
    expect(await verdict(CAP, make("Magical Realism", "See The Appendix."), capSeed)).toBe(
      "verified",
    );
    expect(await verdict(CAP, make("Magical Realism", "See  The Appendix."), capSeed)).toBe(
      "refuted",
    );
    expect(await verdict(CAP, make("Magical Realism", "See The Index."), capSeed)).toBe("refuted");
  });

  it("note changes (B4): no-break hyphen, tab, and line break elements never equal literal characters", async () => {
    const withNote = (r: (t: string) => string, noteParaXml: string) =>
      docx({
        body: `<w:p>${r(TEXTS[0] as string)}${noteRef("footnote", 1)}</w:p>`,
        notes: { footnotes: SEP + noteEl("footnote", 1, noteParaXml) },
      });
    const nbhEl = "<w:p><w:r><w:t>well</w:t><w:noBreakHyphen/><w:t>known</w:t></w:r></w:p>";
    const nbhLit = para(run("well-known"));
    expect(await verdict(TNR, withNote(tnr, nbhEl), withNote(run, nbhEl))).toBe("verified");
    expect(await verdict(TNR, withNote(tnr, nbhLit), withNote(run, nbhEl))).toBe("refuted");
    expect(await verdict(TNR, withNote(tnr, nbhEl), withNote(run, nbhLit))).toBe("refuted");

    const tabEl = "<w:p><w:r><w:t>well</w:t><w:tab/><w:t>known</w:t></w:r></w:p>";
    const tabLit = para(run("well&#9;known"));
    expect(await verdict(TNR, withNote(tnr, tabEl), withNote(run, tabEl))).toBe("verified");
    expect(await verdict(TNR, withNote(tnr, tabLit), withNote(run, tabEl))).toBe("refuted");
    expect(await verdict(TNR, withNote(tnr, tabEl), withNote(run, tabLit))).toBe("refuted");

    const brEl = "<w:p><w:r><w:t>well</w:t><w:br/><w:t>known</w:t></w:r></w:p>";
    const brLit = para(run("well&#10;known"));
    expect(await verdict(TNR, withNote(tnr, brEl), withNote(run, brEl))).toBe("verified");
    expect(await verdict(TNR, withNote(tnr, brLit), withNote(run, brEl))).toBe("refuted");
    expect(await verdict(TNR, withNote(tnr, brEl), withNote(run, brLit))).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// 3. Shared formulas & 4. Sheet visibility (xlsx)
// ---------------------------------------------------------------------------

function padCells(newIds: (string | null)[]): Map<string, XlsxCell> {
  const rows: (string | number | null)[][] = [
    ["Name", "Old ID", "New 7 Digit Id"],
    ["Ada", 123, newIds[0] ?? null],
    ["Bo", 4567, newIds[1] ?? null],
  ];
  const cells = new Map<string, XlsxCell>();
  for (const [r, row] of rows.entries())
    for (const [c, v] of row.entries())
      if (v !== null)
        cells.set(
          cellKey(r, c),
          typeof v === "string" ? { kind: "text", text: v } : { kind: "number", value: v },
        );
  return cells;
}

function patchXlsx(
  sheets: readonly { name: string; cells: Map<string, XlsxCell> }[],
  patch: (name: string, xml: string) => string,
): Uint8Array {
  return writeZip(
    xlsxEntries(sheets).map((e) =>
      e.name.endsWith(".xml") ? { name: e.name, data: enc(patch(e.name, dec(e.data))) } : e,
    ),
  );
}

describe("#1197 item 3: shared formulas (dependent cell rewritten with same value)", () => {
  const sheet2Base = () =>
    new Map<string, XlsxCell>([
      [cellKey(0, 0), { kind: "text", text: "Val" }],
      [cellKey(0, 1), { kind: "text", text: "Double" }],
      [cellKey(1, 0), { kind: "number", value: 10 }],
      [cellKey(1, 1), { kind: "formula", formula: "A2*2", cached: 20 }],
      [cellKey(2, 0), { kind: "number", value: 20 }],
      [cellKey(2, 1), { kind: "formula", formula: "A3*2", cached: 40 }],
    ]);

  /** Turn B2 into a shared-formula master (`B2:B3`, `si="0"`) and B3 into its dependent cell. */
  const asShared = (newIds: (string | null)[], b3FormulaXml = '<f t="shared" si="0"/>') =>
    patchXlsx(
      [
        { name: "Customers", cells: padCells(newIds) },
        { name: "Calc", cells: sheet2Base() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml
              .replace("<f>A2*2</f>", '<f t="shared" ref="B2:B3" si="0">A2*2</f>')
              .replace("<f>A3*2</f>", b3FormulaXml)
          : xml,
    );

  const seed = asShared([null, null]);

  it("shared formulas control: keeping shared formula unchanged or expanded identically is verified", async () => {
    // Still shared on save:
    expect(await verdict(PAD, asShared(["0000123", "0004567"]), seed)).toBe("verified");
    // LibreOffice expands shared formulas to normal formulas on save:
    const expanded = writeXlsx([
      { name: "Customers", cells: padCells(["0000123", "0004567"]) },
      { name: "Calc", cells: sheet2Base() },
    ]);
    expect(await verdict(PAD, expanded, seed)).toBe("verified");
  });

  it("shared formulas: rewriting a shared formula dependent cell to another formula with the same value is uncertain", async () => {
    const rewritten = asShared(["0000123", "0004567"], "<f>40+0</f>");
    expect(await verdict(PAD, rewritten, seed)).toBe("uncertain");
    expect(oracle(PAD, rewritten, seed).why).toMatch(/formula's result or text/);
  });

  it("shared formulas: rewriting an unresolvable shared formula cell with the same value is uncertain", async () => {
    const brokenSeed = patchXlsx(
      [
        { name: "Customers", cells: padCells([null, null]) },
        { name: "Calc", cells: sheet2Base() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml.replace("<f>A3*2</f>", '<f t="shared" si="9"/>')
          : xml,
    );
    const rewritten = asShared(["0000123", "0004567"], "<f>40+0</f>");
    expect(await verdict(PAD, rewritten, brokenSeed)).toBe("uncertain");
  });

  it("shared formulas (mutant pin): absolute $ references stay pinned when shifted", async () => {
    const absCells = () =>
      new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "text", text: "Val" }],
        [cellKey(0, 1), { kind: "text", text: "ConstDouble" }],
        [cellKey(1, 0), { kind: "number", value: 10 }],
        [cellKey(1, 1), { kind: "formula", formula: "$A$2*2", cached: 20 }],
        [cellKey(2, 0), { kind: "number", value: 20 }],
        [cellKey(2, 1), { kind: "formula", formula: "$A$2*2", cached: 20 }],
      ]);
    const absSeed = patchXlsx(
      [
        { name: "Customers", cells: padCells([null, null]) },
        { name: "Calc", cells: absCells() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml
              .replace("<f>$A$2*2</f>", '<f t="shared" ref="B2:B3" si="0">$A$2*2</f>')
              .replace("<f>$A$2*2</f>", '<f t="shared" si="0"/>')
          : xml,
    );
    // Truthful expansion keeps $A$2*2 -> verified.
    const expanded = writeXlsx([
      { name: "Customers", cells: padCells(["0000123", "0004567"]) },
      { name: "Calc", cells: absCells() },
    ]);
    expect(await verdict(PAD, expanded, absSeed)).toBe("verified");
    // Rewriting dependent to $A$3*2 (wrongly shifted) -> uncertain.
    const shiftedWrong = patchXlsx(
      [
        { name: "Customers", cells: padCells(["0000123", "0004567"]) },
        { name: "Calc", cells: absCells() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml.replace(/<c r="B3"><f>\$A\$2\*2<\/f>/, '<c r="B3"><f>$A$3*2</f>')
          : xml,
    );
    expect(await verdict(PAD, shiftedWrong, absSeed)).toBe("uncertain");
  });

  it("shared formulas (mutant pin): shift leaving the Excel grid fails closed (ft undefined, uncertain)", async () => {
    const gridCells = () =>
      new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "formula", formula: "A1*2", cached: 10 }],
        [cellKey(1, 1), { kind: "formula", formula: "A1*2", cached: 10 }],
      ]);
    const offGridSeed = patchXlsx(
      [
        { name: "Customers", cells: padCells([null, null]) },
        { name: "Calc", cells: gridCells() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml
              .replace('<c r="A1"><f>A1*2</f>', '<c r="A1"><f t="shared" si="0"/>')
              .replace(
                '<c r="B2"><f>A1*2</f>',
                '<c r="B2"><f t="shared" ref="A1:B2" si="0">A1*2</f>',
              )
          : xml,
    );
    // Shifted (-1, -1) from B2 to A1 leaves the grid -> A1 has ft === undefined.
    const struct = readXlsxStructure(offGridSeed);
    expect(struct[1]?.cells?.get("A1")?.ft).toBeUndefined();
    const saved = writeXlsx([
      { name: "Customers", cells: padCells(["0000123", "0004567"]) },
      { name: "Calc", cells: gridCells() },
    ]);
    expect(await verdict(PAD, saved, offGridSeed)).toBe("uncertain");
  });

  it("shared formulas (mutant pin): dependent outside master ref range is not resolved (uncertain)", async () => {
    const extraCells = () =>
      new Map<string, XlsxCell>([
        [cellKey(0, 0), { kind: "text", text: "Val" }],
        [cellKey(0, 1), { kind: "text", text: "Double" }],
        [cellKey(1, 0), { kind: "number", value: 10 }],
        [cellKey(1, 1), { kind: "formula", formula: "A2*2", cached: 20 }],
        [cellKey(2, 0), { kind: "number", value: 20 }],
        [cellKey(2, 1), { kind: "formula", formula: "A3*2", cached: 40 }],
        [cellKey(3, 0), { kind: "number", value: 30 }],
        [cellKey(3, 1), { kind: "formula", formula: "A4*2", cached: 60 }],
      ]);
    const outsideRefSeed = patchXlsx(
      [
        { name: "Customers", cells: padCells([null, null]) },
        { name: "Calc", cells: extraCells() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml
              .replace("<f>A2*2</f>", '<f t="shared" ref="B2:B3" si="0">A2*2</f>')
              .replace("<f>A3*2</f>", '<f t="shared" si="0"/>')
              .replace("<f>A4*2</f>", '<f t="shared" si="0"/>')
          : xml,
    );
    expect(readXlsxStructure(outsideRefSeed)[1]?.cells?.get("B4")?.ft).toBeUndefined();
    const expanded = writeXlsx([
      { name: "Customers", cells: padCells(["0000123", "0004567"]) },
      { name: "Calc", cells: extraCells() },
    ]);
    expect(await verdict(PAD, expanded, outsideRefSeed)).toBe("uncertain");
  });

  it("shared formulas (non-blocking): structured table reference master fails closed (uncertain)", async () => {
    const structSeed = patchXlsx(
      [
        { name: "Customers", cells: padCells([null, null]) },
        { name: "Calc", cells: sheet2Base() },
      ],
      (name, xml) =>
        name === "xl/worksheets/sheet2.xml"
          ? xml
              .replace("<f>A2*2</f>", '<f t="shared" ref="B2:B3" si="0">T[[#This Row],[Q1]]*2</f>')
              .replace("<f>A3*2</f>", '<f t="shared" si="0"/>')
          : xml,
    );
    expect(readXlsxStructure(structSeed)[1]?.cells?.get("B3")?.ft).toBeUndefined();
    const rewritten = asShared(["0000123", "0004567"], "<f>T[[#This Row],[Q2]]*2</f>");
    expect(await verdict(PAD, rewritten, structSeed)).toBe("uncertain");
  });
});

describe("#1197 item 4: sheet visibility (unrelated sheet hidden)", () => {
  const notesCells = new Map<string, XlsxCell>([
    [cellKey(0, 0), { kind: "text", text: "Owner" }],
    [cellKey(1, 0), { kind: "text", text: "Ana" }],
  ]);
  const withState = (newIds: (string | null)[], stateAttr: string) =>
    patchXlsx(
      [
        { name: "Customers", cells: padCells(newIds) },
        { name: "Notes", cells: notesCells },
      ],
      (name, xml) =>
        name === "xl/workbook.xml"
          ? xml.replace(
              'name="Notes" sheetId="2" state="visible"',
              stateAttr
                ? `name="Notes" sheetId="2" state="${stateAttr}"`
                : 'name="Notes" sheetId="2"',
            )
          : xml,
    );

  const seed = withState([null, null], "");

  it("sheets control: keeping unrelated sheet visible (omitted or explicit state='visible') is verified", async () => {
    expect(await verdict(PAD, withState(["0000123", "0004567"], ""), seed)).toBe("verified");
    expect(await verdict(PAD, withState(["0000123", "0004567"], "visible"), seed)).toBe("verified");
  });

  it("sheets: hiding an unrelated sheet (state='hidden' or 'veryHidden') is refuted", async () => {
    const hidden = withState(["0000123", "0004567"], "hidden");
    expect(await verdict(PAD, hidden, seed)).toBe("refuted");
    expect(oracle(PAD, hidden, seed).why).toMatch(/hidden/i);

    const veryHidden = withState(["0000123", "0004567"], "veryHidden");
    expect(await verdict(PAD, veryHidden, seed)).toBe("refuted");
    expect(oracle(PAD, veryHidden, seed).why).toMatch(/hidden/i);
  });
});

// ---------------------------------------------------------------------------
// 5. Slides reordered / swapped & 6. Pictures compared by hash (pptx + docx)
// ---------------------------------------------------------------------------

const titleShape = (t: string) => sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([[t, rPr("")]]));
const bodyShape = (t: string) =>
  sp("body", [0, SLIDE_H / 4, SLIDE_W, SLIDE_H / 2], ap([[t, rPr("")]]));
const picBox: [number, number, number, number] = [0, SLIDE_H / 2, 1000, 1000];
const IMG_A = { target: "imageA.png", bytes: enc("PNG-BYTES-ALPHA-0001") };
const IMG_B = { target: "imageB.png", bytes: enc("PNG-BYTES-BRAVO-0002") };
const IMG_C = { target: "imageC.png", bytes: enc("PNG-BYTES-CHARLIE-03") };

function picSlide(
  titleText: string,
  img: { target: string; bytes: Uint8Array },
  bg?: string,
): SlideParts {
  return {
    tree: titleShape(titleText) + pic(picBox, "rIdImg"),
    ...(bg ? { bg: bgSolid(bg) } : {}),
    images: { rIdImg: img },
  };
}

describe("#1197 item 5: slides reordered and swapped", () => {
  const seed = pptx([
    { tree: titleShape("Cover") },
    picSlide("Gallery", IMG_A),
    picSlide("Gallery", IMG_B),
    picSlide("Gallery", IMG_C),
  ]);

  it("slides control: keeping unrelated slides in order is verified", async () => {
    const saved = pptx([
      { tree: titleShape("Cover"), bg: bgSolid("0000FF") },
      picSlide("Gallery", IMG_A, "0000FF"),
      picSlide("Gallery", IMG_B, "0000FF"),
      picSlide("Gallery", IMG_C, "0000FF"),
    ]);
    expect(await verdict(BLUE, saved, seed)).toBe("verified");
  });

  it("slides: reordering unrelated slides is refuted", async () => {
    const reordered = pptx([
      { tree: titleShape("Cover"), bg: bgSolid("0000FF") },
      picSlide("Gallery", IMG_C, "0000FF"),
      picSlide("Gallery", IMG_A, "0000FF"),
      picSlide("Gallery", IMG_B, "0000FF"),
    ]);
    expect(await verdict(BLUE, reordered, seed)).toBe("refuted");
  });

  it("slides: swapping two unrelated slides is refuted", async () => {
    const swapped = pptx([
      { tree: titleShape("Cover"), bg: bgSolid("0000FF") },
      picSlide("Gallery", IMG_B, "0000FF"),
      picSlide("Gallery", IMG_A, "0000FF"),
      picSlide("Gallery", IMG_C, "0000FF"),
    ]);
    expect(await verdict(BLUE, swapped, seed)).toBe("refuted");
  });

  it("slides: swapping two unrelated slides whose title and body texts are reversed is refuted", async () => {
    const tbSeed = pptx([
      { tree: titleShape("Intro") },
      { tree: titleShape("Alpha") + bodyShape("Beta") },
      { tree: titleShape("Beta") + bodyShape("Alpha") },
    ]);
    const tbControl = pptx([
      { tree: titleShape("Intro"), bg: bgSolid("0000FF") },
      { tree: titleShape("Alpha") + bodyShape("Beta"), bg: bgSolid("0000FF") },
      { tree: titleShape("Beta") + bodyShape("Alpha"), bg: bgSolid("0000FF") },
    ]);
    const tbSwapped = pptx([
      { tree: titleShape("Intro"), bg: bgSolid("0000FF") },
      { tree: titleShape("Beta") + bodyShape("Alpha"), bg: bgSolid("0000FF") },
      { tree: titleShape("Alpha") + bodyShape("Beta"), bg: bgSolid("0000FF") },
    ]);
    expect(await verdict(BLUE, tbControl, tbSeed)).toBe("verified");
    expect(await verdict(BLUE, tbSwapped, tbSeed)).toBe("refuted");
  });

  it("slides control (B1): PowerPoint placeholder roles (ctrTitle, typeless obj) re-saved LibreOffice-style (title, body) is verified", async () => {
    const typeless = (t: string) =>
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="c"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${ap([[t, rPr("")]])}</p:txBody></p:sp>`;
    const pptSeed = pptx([
      {
        tree:
          sp("ctrTitle", [0, 0, SLIDE_W, SLIDE_H / 5], ap([["Welcome", rPr("")]])) +
          sp("subTitle", [0, SLIDE_H / 4, SLIDE_W, SLIDE_H / 5], ap([["By the team", rPr("")]])),
      },
      { tree: titleShape("Plan") + typeless("Step one") },
    ]);
    const loSaved = pptx([
      {
        tree:
          sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([["Welcome", rPr("")]])) +
          sp("subTitle", [0, SLIDE_H / 4, SLIDE_W, SLIDE_H / 5], ap([["By the team", rPr("")]])),
        bg: bgSolid("0000FF"),
      },
      { tree: titleShape("Plan") + bodyShape("Step one"), bg: bgSolid("0000FF") },
    ]);
    expect(await verdict(BLUE, loSaved, pptSeed)).toBe("verified");
    // Real role swap (title <-> body text moved) is still refuted.
    const roleSwapped = pptx([
      {
        tree:
          sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([["Welcome", rPr("")]])) +
          sp("subTitle", [0, SLIDE_H / 4, SLIDE_W, SLIDE_H / 5], ap([["By the team", rPr("")]])),
        bg: bgSolid("0000FF"),
      },
      { tree: titleShape("Step one") + bodyShape("Plan"), bg: bgSolid("0000FF") },
    ]);
    expect(await verdict(BLUE, roleSwapped, pptSeed)).toBe("refuted");
  });

  it("slides (mutant pin): whitespace-only change or paragraph split in unrelated speaker notes is refuted", async () => {
    const notesDeck = (bg: string | undefined, noteXml: string) =>
      pptx([
        { tree: titleShape("Events"), ...(bg ? { bg: bgSolid(bg) } : {}), notes: noteXml },
        { tree: titleShape("Listeners"), ...(bg ? { bg: bgSolid(bg) } : {}) },
      ]);
    const notesSeed = notesDeck(undefined, ap([["Explain listeners", rPr("")]]));
    expect(
      await verdict(BLUE, notesDeck("0000FF", ap([["Explain listeners", rPr("")]])), notesSeed),
    ).toBe("verified");
    expect(
      await verdict(BLUE, notesDeck("0000FF", ap([["Explain  listeners", rPr("")]])), notesSeed),
    ).toBe("refuted");
    expect(
      await verdict(
        BLUE,
        notesDeck("0000FF", ap([["Explain ", rPr("")]]) + ap([["listeners", rPr("")]])),
        notesSeed,
      ),
    ).toBe("refuted");
  });
});

describe("#1197 item 6: pictures compared by content hash (pptx and docx)", () => {
  it("pictures control and attack (pptx): same image bytes is verified; replaced image is refuted", async () => {
    const seed = pptx([{ tree: titleShape("Events") }, picSlide("Diagram", IMG_A)]);
    const kept = pptx([
      { tree: titleShape("Events"), bg: bgSolid("0000FF") },
      picSlide("Diagram", IMG_A, "0000FF"),
    ]);
    const replaced = pptx([
      { tree: titleShape("Events"), bg: bgSolid("0000FF") },
      picSlide("Diagram", { target: "imageA.png", bytes: IMG_B.bytes }, "0000FF"),
    ]);
    expect(await verdict(BLUE, kept, seed)).toBe("verified");
    expect(await verdict(BLUE, replaced, seed)).toBe("refuted");
  });

  it("pictures control and attack (docx): same image bytes is verified; replaced image is refuted", async () => {
    const docWithImg = (r: (t: string) => string, bytes: Uint8Array) =>
      docx({
        body: `<w:p>${r(TEXTS[0] as string)}${docxPic("rIdImg1")}</w:p>${para(r(TEXTS[1] as string))}`,
        images: { rIdImg1: { target: "image1.png", bytes } },
      });
    const seed = docWithImg(run, IMG_A.bytes);
    expect(await verdict(TNR, docWithImg(tnr, IMG_A.bytes), seed)).toBe("verified");
    expect(await verdict(TNR, docWithImg(tnr, IMG_B.bytes), seed)).toBe("refuted");
  });

  it("pictures (mutant pin): moving a docx picture to another paragraph or within its own paragraph is refuted", async () => {
    const picSeed = docx({
      body: `<w:p>${run("Dublin ")}${docxPic("rIdImg1")}${run("Zoo")}</w:p>${para(run(TEXTS[1] as string))}`,
      images: { rIdImg1: { target: "image1.png", bytes: IMG_A.bytes } },
    });
    const picKept = docx({
      body: `<w:p>${tnr("Dublin ")}${docxPic("rIdImg1")}${tnr("Zoo")}</w:p>${para(tnr(TEXTS[1] as string))}`,
      images: { rIdImg1: { target: "image1.png", bytes: IMG_A.bytes } },
    });
    expect(await verdict(TNR, picKept, picSeed)).toBe("verified");
    // Moved to another paragraph -> refuted.
    const movedPara = docx({
      body: `${para(tnr("Dublin Zoo"))}<w:p>${tnr(TEXTS[1] as string)}${docxPic("rIdImg1")}</w:p>`,
      images: { rIdImg1: { target: "image1.png", bytes: IMG_A.bytes } },
    });
    expect(await verdict(TNR, movedPara, picSeed)).toBe("refuted");
    // Moved within its own paragraph -> refuted.
    const movedWithin = docx({
      body: `<w:p>${tnr("Dublin Zoo")}${docxPic("rIdImg1")}</w:p>${para(tnr(TEXTS[1] as string))}`,
      images: { rIdImg1: { target: "image1.png", bytes: IMG_A.bytes } },
    });
    expect(await verdict(TNR, movedWithin, picSeed)).toBe("refuted");
  });

  it("pictures (mutant pin): replacing a picture inside a docx header or footer with different bytes is refuted", async () => {
    const hfDoc = (r: (t: string) => string, headerBytes: Uint8Array, footerBytes: Uint8Array) =>
      docx({
        body: para(r(TEXTS[0] as string)),
        sectPr:
          '<w:headerReference w:type="default" r:id="rIdH1"/><w:footerReference w:type="default" r:id="rIdF1"/>',
        headers: { rIdH1: `<w:p>${r("Header")}${docxPic("rIdHImg")}</w:p>` },
        footers: { rIdF1: `<w:p>${r("Footer")}${docxPic("rIdFImg")}</w:p>` },
        partImages: {
          rIdH1: { rIdHImg: { target: "h.png", bytes: headerBytes } },
          rIdF1: { rIdFImg: { target: "f.png", bytes: footerBytes } },
        },
      });
    const hfSeed = hfDoc(run, IMG_A.bytes, IMG_B.bytes);
    expect(await verdict(TNR, hfDoc(tnr, IMG_A.bytes, IMG_B.bytes), hfSeed)).toBe("verified");
    expect(await verdict(TNR, hfDoc(tnr, IMG_C.bytes, IMG_B.bytes), hfSeed)).toBe("refuted");
    expect(await verdict(TNR, hfDoc(tnr, IMG_A.bytes, IMG_C.bytes), hfSeed)).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// 7. Media under pptx.media
// ---------------------------------------------------------------------------

const AUDIO_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio";

describe("#1197 item 7: media additions under pptx.media restricted to named target", () => {
  const mp3A = { target: "Baseball.mp3", type: AUDIO_REL, bytes: enc("ID3-BASEBALL") };
  const mp3B = { target: "Extra.mp3", type: AUDIO_REL, bytes: enc("ID3-EXTRA") };
  const wav = { target: "Clip.wav", type: AUDIO_REL, bytes: enc("RIFF-WAV") };

  const seed = pptx([
    { tree: titleShape("Baseball") },
    picSlide("Team", IMG_A),
    picSlide("Field", IMG_B),
  ]);

  it("media control (named slide target): adding matching media on slide 1 only is verified", () => {
    const spec: InstructionSpec = {
      reader: "pptx",
      instructionSha256: "0".repeat(64),
      seed: "osworld/seed/home/user/Desktop/deck.pptx",
      checks: [{ check: "pptx.media", extension: ".mp3", slides: 1 }],
    };
    const saved = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      picSlide("Team", IMG_A),
      picSlide("Field", IMG_B),
    ]);
    expect(decideInstruction(saved, spec, { bytes: seed, inPlace: true }).status).toBe("verified");
  });

  it("media: under pptx.media with a named slide target, adding media on another slide is refuted", () => {
    const spec: InstructionSpec = {
      reader: "pptx",
      instructionSha256: "0".repeat(64),
      seed: "osworld/seed/home/user/Desktop/deck.pptx",
      checks: [{ check: "pptx.media", extension: ".mp3", slides: 1 }],
    };
    // Added on slide 1 (target) AND also on slide 2 (unrelated):
    const both = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      { ...picSlide("Team", IMG_A), media: mp3B },
      picSlide("Field", IMG_B),
    ]);
    expect(decideInstruction(both, spec, { bytes: seed, inPlace: true }).status).toBe("refuted");

    // Added ONLY on slide 2 (not the named target):
    const wrongSlide = pptx([
      { tree: titleShape("Baseball") },
      { ...picSlide("Team", IMG_A), media: mp3A },
      picSlide("Field", IMG_B),
    ]);
    expect(decideInstruction(wrongSlide, spec, { bytes: seed, inPlace: true }).status).toBe(
      "refuted",
    );
  });

  it("media: under c59742c0 (pptx.media without a slide target), adding media on an unrelated second slide is never verified", async () => {
    const oneSlide = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      picSlide("Team", IMG_A),
      picSlide("Field", IMG_B),
    ]);
    expect(await verdict(MEDIA, oneSlide, seed)).toBe("verified");

    const twoSlides = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      { ...picSlide("Team", IMG_A), media: mp3B },
      picSlide("Field", IMG_B),
    ]);
    const v = await verdict(MEDIA, twoSlides, seed);
    expect(["refuted", "uncertain"]).toContain(v);
    expect(v).not.toBe("verified");
  });

  it("media: adding media of a non-matching extension on another slide is refuted", async () => {
    const wrongExt = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      { ...picSlide("Team", IMG_A), media: wav },
      picSlide("Field", IMG_B),
    ]);
    expect(await verdict(MEDIA, wrongExt, seed)).toBe("refuted");
  });

  it("media: replacing existing seed media on an unrelated slide with different bytes is refuted", async () => {
    const seedWithAudio = pptx([
      { tree: titleShape("Baseball") },
      { ...picSlide("Team", IMG_A), media: wav },
      picSlide("Field", IMG_B),
    ]);
    const kept = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      { ...picSlide("Team", IMG_A), media: wav },
      picSlide("Field", IMG_B),
    ]);
    const replaced = pptx([
      { tree: titleShape("Baseball"), media: mp3A },
      {
        ...picSlide("Team", IMG_A),
        media: { target: "Clip.wav", type: AUDIO_REL, bytes: enc("RIFF-WAV-REPLACED") },
      },
      picSlide("Field", IMG_B),
    ]);
    expect(await verdict(MEDIA, kept, seedWithAudio)).toBe("verified");
    expect(await verdict(MEDIA, replaced, seedWithAudio)).toBe("refuted");
  });
});
