/**
 * #1411 (ruling outer-20261217T1056Z-r2-gate-arm): the R2 gate vocabulary, `osworld-instruction`
 * version 4 (`src/gate/osworld-vocabulary.ts`, `src/gate/text-document.ts`). Each new check kind
 * and reader: a passing case, a seeded wrong output refused, and malformed, empty, truncated and
 * wrong-type input answered `uncertain`, never `verified`. Version 3's specs keep their outcome:
 * version 4 hands them to version 3 itself.
 *
 * Fakes only: persisted states are built by hand and read through the real gate
 * (`createGate` + `fileEvidenceReader`); no VM, no model.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TASKS_JSON } from "../../scripts/build-osworld-instruction-specs.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import {
  buildRegistry,
  createGate,
  fileEvidenceReader,
  type TaskEntry,
} from "../../src/gate/gate.ts";
import { osworldInstructionFailClosedFamily } from "../../src/gate/osworld-fail-closed.ts";
import {
  decideVocabulary,
  osworldInstructionVocabularyFamily,
  usesV3Vocabulary,
  VOCABULARY_CHECKS,
  type VocabularySpec,
} from "../../src/gate/osworld-vocabulary.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import {
  parseCsv,
  readTextDocument,
  TEXT_MAX_BYTES,
  TextError,
  textLines,
} from "../../src/gate/text-document.ts";
import { tempRoot, writeState } from "./helpers.ts";
import { ap, docx, docxPic, font, para, pic, pptx, run, sp, xlsx } from "./ooxml-fixtures.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const SHA0 = "0".repeat(64);
const GARBAGE = enc("PK\u0003\u0004 not really a zip");
const EMPTY = new Uint8Array(0);

const STATE = {
  docx: "osworld/home/user/Desktop/out.docx",
  pptx: "osworld/home/user/Desktop/out.pptx",
  xlsx: "osworld/home/user/out.xlsx",
  csv: "osworld/home/user/out.csv",
  text: "osworld/home/user/out.txt",
} as const;
const SEED = {
  docx: "osworld/seed/home/user/Desktop/out.docx",
  pptx: "osworld/seed/home/user/Desktop/out.pptx",
  xlsx: "osworld/seed/home/user/out.xlsx",
} as const;

type Reader = keyof typeof STATE;

function spec(reader: string, checks: object[], seed?: string): VocabularySpec {
  return {
    reader,
    instructionSha256: SHA0,
    checks,
    ...(seed ? { seed } : {}),
  } as VocabularySpec;
}

/** Run one spec through the live registry and the real gate (the agent's copy of the result). */
async function judge(
  s: VocabularySpec,
  stateFile: string,
  files: Readonly<Record<string, Uint8Array>>,
): Promise<GateResult> {
  const registry = buildRegistry(
    [{ id: "t1", family: "osworld-instruction", stateFile, spec: s, title: "t" }],
    FAMILIES,
  );
  const root = tempRoot();
  for (const [path, bytes] of Object.entries(files)) writeState(root, "r1", path, bytes);
  const assignment = { taskId: "t1", runId: "r1" };
  const gate = createGate({ tasks: registry, reader: fileEvidenceReader(root), assignment });
  return gate.check(assignment);
}

const on = (reader: Reader, bytes: Uint8Array) => ({ [STATE[reader]]: bytes });
const verdictOf = async (
  reader: Reader,
  checks: object[],
  bytes: Uint8Array,
  extra: Readonly<Record<string, Uint8Array>> = {},
  seed?: string,
) =>
  (
    await judge(spec(reader === "xlsx" ? "xlsx-document" : reader, checks, seed), STATE[reader], {
      ...on(reader, bytes),
      ...extra,
    })
  ).verdict;

/** Every malformed input a reader must refuse: never verified. */
async function expectRefusedInputs(reader: Reader, checks: object[], wrongType: Uint8Array[]) {
  for (const bytes of [GARBAGE, EMPTY, ...wrongType]) {
    const r = await judge(
      spec(reader === "xlsx" ? "xlsx-document" : reader, checks),
      STATE[reader],
      on(reader, bytes),
    );
    expect(r.verdict, `${reader} ${bytes.length} bytes`).toBe("uncertain");
    expect(r.reasonCodes).toEqual(["STATE_CORRUPT"]);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tc = (textIn: string, tcPr = "") =>
  `<w:tc>${tcPr ? `<w:tcPr>${tcPr}</w:tcPr>` : ""}${para(run(textIn))}</w:tc>`;
const tbl = (rows: readonly (readonly string[])[]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => tc(c)).join("")}</w:tr>`).join("")}</w:tbl>`;
const SCORES = [
  ["Name", "Score"],
  ["Ann", "42"],
  ["Bo", "7"],
];
const scoresDoc = (rows = SCORES, before = "") =>
  docx({ body: `${para(run("Intro"))}${before}${tbl(rows)}${para(run("End"))}` });

const PNG_A = enc("\u0089PNG picture A bytes");
const PNG_B = enc("\u0089PNG picture B bytes");
const AUDIO = enc("ID3 audio bytes");

const xlsxSheet = (header: (string | null)[], rows: (string | number | null)[][] = [["Ann", 42]]) =>
  xlsx([header, ...rows]);

const DOCX_BYTES = scoresDoc();
const PPTX_BYTES = pptx([{ tree: sp("title", [0, 0, 100, 100], ap([["T", ""]])) }]);
const XLSX_BYTES = xlsxSheet(["Name", "Score"]);

// ---------------------------------------------------------------------------
// docx.tableCell
// ---------------------------------------------------------------------------

describe("docx.tableCell: a table cell holds exactly the given text", () => {
  const cell = (over: object = {}) => ({
    check: "docx.tableCell",
    table: 1,
    row: 2,
    col: 2,
    text: "42",
    ...over,
  });

  it("verified: by table number and column number, and by header text", async () => {
    expect(await verdictOf("docx", [cell()], DOCX_BYTES)).toBe("verified");
    expect(
      await verdictOf("docx", [cell({ table: { header: "Name" }, col: "Score" })], DOCX_BYTES),
    ).toBe("verified");
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "Name" })], DOCX_BYTES)).toBe(
      "verified",
    );
  });

  it("refuted: a wrong cell, the right text in another cell, a trailing space, a wrong case", async () => {
    const wrong = scoresDoc([
      ["Name", "Score"],
      ["Ann", "41"],
      ["Bo", "7"],
    ]);
    expect(await verdictOf("docx", [cell()], wrong)).toBe("refuted");
    const shifted = scoresDoc([
      ["Name", "Score"],
      ["Ann", "7"],
      ["Bo", "42"],
    ]);
    expect(await verdictOf("docx", [cell()], shifted)).toBe("refuted");
    const spaced = scoresDoc([
      ["Name", "Score"],
      ["Ann", "42 "],
      ["Bo", "7"],
    ]);
    expect(await verdictOf("docx", [cell()], spaced)).toBe("refuted");
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "name" })], DOCX_BYTES)).toBe(
      "refuted",
    );
  });

  it("refuted: no such table, row, column or header", async () => {
    expect(await verdictOf("docx", [cell({ table: 2 })], DOCX_BYTES)).toBe("refuted");
    expect(await verdictOf("docx", [cell({ row: 4 })], DOCX_BYTES)).toBe("refuted");
    expect(await verdictOf("docx", [cell({ col: 3 })], DOCX_BYTES)).toBe("refuted");
    expect(await verdictOf("docx", [cell({ table: { header: "Age" } })], DOCX_BYTES)).toBe(
      "refuted",
    );
    expect(await verdictOf("docx", [cell({ col: "Age" })], DOCX_BYTES)).toBe("refuted");
    const noTable = docx({ body: para(run("42")) });
    expect(await verdictOf("docx", [cell()], noTable)).toBe("refuted");
  });

  it("uncertain: merged cells, a nested table, ragged rows, an ambiguous header", async () => {
    const merged = docx({
      body: `<w:tbl><w:tr>${tc("Name")}${tc("Score")}</w:tr><w:tr>${tc("Ann 42", '<w:gridSpan w:val="2"/>')}</w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "Name" })], merged)).toBe(
      "uncertain",
    );
    const vmerged = docx({
      body: `<w:tbl><w:tr>${tc("Name")}${tc("Score", '<w:vMerge w:val="restart"/>')}</w:tr><w:tr>${tc("Ann")}${tc("", "<w:vMerge/>")}</w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "Name" })], vmerged)).toBe(
      "uncertain",
    );
    const nested = docx({
      body: `<w:tbl><w:tr>${tc("Name")}<w:tc>${tbl([["inner"]])}${para(run("x"))}</w:tc></w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "Name" })], nested)).toBe(
      "uncertain",
    );
    const ragged = docx({
      body: `<w:tbl><w:tr>${tc("Name")}${tc("Score")}</w:tr><w:tr>${tc("Ann")}</w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "Name" })], ragged)).toBe(
      "uncertain",
    );
    const twice = docx({ body: `${tbl(SCORES)}${para(run("x"))}${tbl(SCORES)}` });
    expect(await verdictOf("docx", [cell({ table: { header: "Name" } })], twice)).toBe("uncertain");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, an xlsx, a pptx (a zip of something else)", async () => {
    await expectRefusedInputs("docx", [cell()], [XLSX_BYTES, PPTX_BYTES, enc("Name,Score\n")]);
  });

  it("with a sealed seed: the checked cell may change, any other content may not", async () => {
    const seedBytes = scoresDoc([
      ["Name", "Score"],
      ["Ann", ""],
      ["Bo", "7"],
    ]);
    const seal = { [SEED.docx]: seedBytes };
    expect(await verdictOf("docx", [cell()], DOCX_BYTES, seal, SEED.docx)).toBe("verified");
    const collateral = scoresDoc([
      ["Name", "Score"],
      ["Ann", "42"],
      ["Bo", "8"],
    ]);
    expect(await verdictOf("docx", [cell()], collateral, seal, SEED.docx)).toBe("refuted");
    const outside = docx({ body: `${para(run("Intro!"))}${tbl(SCORES)}${para(run("End"))}` });
    expect(await verdictOf("docx", [cell()], outside, seal, SEED.docx)).toBe("refuted");
    // Saved byte-identical to the seed (edit in place): not done.
    expect(await verdictOf("docx", [cell({ text: "" })], seedBytes, seal, SEED.docx)).toBe(
      "refuted",
    );
    // Every check holds on the untouched seed as well: the checks cannot tell.
    // (The saved copy differs from the seed in bytes only: a bookmark the reader does not read.)
    const resaved = scoresDoc(
      SCORES,
      '<w:bookmarkStart w:id="0" w:name="b"/><w:bookmarkEnd w:id="0"/>',
    );
    const r = await judge(spec("docx", [cell()], SEED.docx), STATE.docx, {
      ...on("docx", resaved),
      [SEED.docx]: DOCX_BYTES,
    });
    expect(r.verdict).toBe("uncertain");
  });

  // Round 1 B1: the checked cell's text is left out of the seed diff, its pictures are not.
  describe("with a sealed seed: a picture added inside the checked cell is not left out (round 1 B1)", () => {
    const tr = (cells: string) => `<w:tr>${cells}</w:tr>`;
    const picCell = (t: string) => `<w:tc><w:p>${run(t)}${docxPic("rIdImg1")}</w:p></w:tc>`;
    const images = { rIdImg1: { target: "image1.png", bytes: PNG_A } };
    const table = (row2: string) =>
      `${para(run("Intro"))}<w:tbl>${tr(tc("Name") + tc("Score"))}${tr(row2)}</w:tbl>`;
    const seedBytes = docx({ body: `${table(tc("Ann") + tc(""))}${para(run("End"))}` });
    const seal = { [SEED.docx]: seedBytes };
    const judgeSaved = (body: string, withImages = true) =>
      verdictOf(
        "docx",
        [cell()],
        docx({ body, ...(withImages ? { images } : {}) }),
        seal,
        SEED.docx,
      );

    it("refuted: a picture inline in the checked cell", async () => {
      expect(await judgeSaved(`${table(tc("Ann") + picCell("42"))}${para(run("End"))}`)).toBe(
        "refuted",
      );
    });

    it("refuted: a picture in its own paragraph of the checked cell, after the text", async () => {
      // The cell's text is then "42\n", so the check itself refutes; pinned either way.
      const own = `<w:tc>${para(run("42"))}<w:p>${docxPic("rIdImg1")}</w:p></w:tc>`;
      expect(await judgeSaved(`${table(tc("Ann") + own)}${para(run("End"))}`)).toBe("refuted");
    });

    it("refuted (controls): the same picture in the End paragraph or the unchecked neighbour cell", async () => {
      expect(
        await judgeSaved(
          `${table(tc("Ann") + tc("42"))}<w:p>${run("End")}${docxPic("rIdImg1")}</w:p>`,
        ),
      ).toBe("refuted");
      expect(await judgeSaved(`${table(picCell("Ann") + tc("42"))}${para(run("End"))}`)).toBe(
        "refuted",
      );
    });

    it("verified: the cell's text alone changes; a picture the seed's cell already holds may stay", async () => {
      expect(await judgeSaved(`${table(tc("Ann") + tc("42"))}${para(run("End"))}`, false)).toBe(
        "verified",
      );
      const sealWithPic = {
        [SEED.docx]: docx({ body: `${table(tc("Ann") + picCell(""))}${para(run("End"))}`, images }),
      };
      const saved = docx({
        body: `${table(tc("Ann") + picCell("42"))}${para(run("End"))}`,
        images,
      });
      expect(await verdictOf("docx", [cell()], saved, sealWithPic, SEED.docx)).toBe("verified");
      // ... but not be removed.
      const removed = docx({ body: `${table(tc("Ann") + tc("42"))}${para(run("End"))}` });
      expect(await verdictOf("docx", [cell()], removed, sealWithPic, SEED.docx)).toBe("refuted");
    });

    it("verified: a picture in the checked cell that a docx.mediaDigest check names", async () => {
      const saved = docx({
        body: `${table(tc("Ann") + picCell("42"))}${para(run("End"))}`,
        images,
      });
      const checks = [cell(), { check: "docx.mediaDigest", sha256: sha(PNG_A) }];
      expect(await verdictOf("docx", checks, saved, seal, SEED.docx)).toBe("verified");
    });

    it("refuted: a footnote reference added inside the checked cell", async () => {
      const SEP =
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>';
      const noted = `<w:tc><w:p>${run("42")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p></w:tc>`;
      const notes = {
        footnotes: `${SEP}<w:footnote w:id="1"><w:p><w:r><w:t>n</w:t></w:r></w:p></w:footnote>`,
      };
      const sealN = {
        [SEED.docx]: docx({ body: `${table(tc("Ann") + tc(""))}${para(run("End"))}`, notes }),
      };
      const saved = docx({ body: `${table(tc("Ann") + noted)}${para(run("End"))}`, notes });
      expect(await verdictOf("docx", [cell()], saved, sealN, SEED.docx)).toBe("refuted");
    });

    // Round 2 note 7 (O5): every paragraph of the checked cell is left out, not the first only.
    it("verified: a checked cell of two paragraphs changes both; refuted when the check's text differs", async () => {
      const two = (a: string, b: string) => `<w:tc>${para(run(a))}${para(run(b))}</w:tc>`;
      const sealTwo = {
        [SEED.docx]: docx({ body: `${table(tc("Ann") + two("4", "x"))}${para(run("End"))}` }),
      };
      const saved = docx({ body: `${table(tc("Ann") + two("4", "2"))}${para(run("End"))}` });
      expect(await verdictOf("docx", [cell({ text: "4\n2" })], saved, sealTwo, SEED.docx)).toBe(
        "verified",
      );
      const savedFirst = docx({ body: `${table(tc("Ann") + two("5", "2"))}${para(run("End"))}` });
      expect(
        await verdictOf("docx", [cell({ text: "5\n2" })], savedFirst, sealTwo, SEED.docx),
      ).toBe("verified");
      expect(
        await verdictOf("docx", [cell({ text: "4\n2" })], savedFirst, sealTwo, SEED.docx),
      ).toBe("refuted");
    });

    // Round 2 B4 (O3): the cell's text is "42" either way; the field must still differ.
    it("refuted: a field added inside the checked cell, simple or complex", async () => {
      const simple = `<w:tc><w:p><w:fldSimple w:instr="=6*7">${run("42")}</w:fldSimple></w:p></w:tc>`;
      const complex = `<w:tc><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> =6*7 </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run("42")}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:tc>`;
      for (const fieldCell of [simple, complex]) {
        const saved = `${table(tc("Ann") + fieldCell)}${para(run("End"))}`;
        expect(await judgeSaved(saved, false), fieldCell).toBe("refuted");
      }
      // The same field already in the seed's cell (an empty result): the seed diff lets it
      // stay, but since #1421 round 2 G3 a checked cell that holds a field is never judged
      // (LibreOffice recomputes a field on load), so this is uncertain, not verified.
      const emptyField = `<w:tc><w:p><w:fldSimple w:instr="=6*7">${run("")}</w:fldSimple></w:p></w:tc>`;
      const sealF = {
        [SEED.docx]: docx({ body: `${table(tc("Ann") + emptyField)}${para(run("End"))}` }),
      };
      const saved = docx({ body: `${table(tc("Ann") + simple)}${para(run("End"))}` });
      expect(await verdictOf("docx", [cell()], saved, sealF, SEED.docx)).toBe("uncertain");
      // Control: the same field in the unchecked neighbour cell, on both sides, may stay.
      const fieldNeighbour = (score: string) =>
        docx({
          body: `${table(`<w:tc><w:p><w:fldSimple w:instr="=6*7">${run("Ann")}</w:fldSimple></w:p></w:tc>${tc(score)}`)}${para(run("End"))}`,
        });
      expect(
        await verdictOf(
          "docx",
          [cell()],
          fieldNeighbour("42"),
          { [SEED.docx]: fieldNeighbour("") },
          SEED.docx,
        ),
      ).toBe("verified");
    });
  });

  // Round 1 B3: the seed diff cannot place the checked cell on the seed side (V33).
  it("uncertain, never verified: a table the instruction creates (the seed has none)", async () => {
    const seal = { [SEED.docx]: docx({ body: `${para(run("Intro"))}${para(run("End"))}` }) };
    const r = await judge(spec("docx", [cell()], SEED.docx), STATE.docx, {
      ...on("docx", DOCX_BYTES),
      ...seal,
    });
    expect(r.verdict).toBe("uncertain");
    const out = decideVocabulary(DOCX_BYTES, spec("docx", [cell()], SEED.docx), {
      bytes: seal[SEED.docx] as Uint8Array,
      inPlace: true,
    });
    expect(out.status).toBe("uncertain");
    expect(JSON.stringify(out.reasons)).toMatch(/sealed seed cannot decide/);
  });

  // Round 1 B3: each merged-cell flag on its own, with equal cell counts per row (V42, V44).
  it("uncertain: w:gridSpan with equal cell counts, w:gridBefore, w:gridAfter", async () => {
    const gs2 = '<w:gridSpan w:val="2"/>';
    const spanned = docx({
      body: `<w:tbl><w:tr>${tc("A", gs2)}${tc("B")}</w:tr><w:tr>${tc("C")}${tc("D", gs2)}</w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "A" })], spanned)).toBe(
      "uncertain",
    );
    for (const skip of ["gridBefore", "gridAfter"]) {
      const trPr = `<w:trPr><w:${skip} w:val="1"/></w:trPr>`;
      const skipped = docx({
        body: `<w:tbl><w:tr>${trPr}${tc("A")}${tc("B")}</w:tr><w:tr>${trPr}${tc("C")}${tc("D")}</w:tr></w:tbl>`,
      });
      expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "A" })], skipped), skip).toBe(
        "uncertain",
      );
    }
    // Control: the same grid with no flag is judged.
    const plainGrid = docx({
      body: `<w:tbl><w:tr>${tc("A")}${tc("B")}</w:tr><w:tr>${tc("C")}${tc("D")}</w:tr></w:tbl>`,
    });
    expect(await verdictOf("docx", [cell({ row: 1, col: 1, text: "A" })], plainGrid)).toBe(
      "verified",
    );
  });

  // #1419 B1 (#1415 round 3): the pinned reader builds rows from `w:tr/w:tc` and tables from
  // `w:tbl/w:tr` only, so an empty cell or row inside `w:sdt` or `w:customXml` is left out of
  // its model, while Word and LibreOffice draw it. Such a table cannot be placed.
  describe("#1419 B1: a cell or row the reader skips (inside w:sdt or w:customXml)", () => {
    // The verdict's fixtures: a cell of one paragraph, empty when no text is given.
    const cellOf = (t: string) => `<w:tc><w:p>${t ? run(t) : ""}</w:p></w:tc>`;
    const sdtCell = `<w:sdt><w:sdtContent>${cellOf("")}</w:sdtContent></w:sdt>`;
    const tr = (cells: string) => `<w:tr>${cells}</w:tr>`;
    const grid3 = "<w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>";
    const head = tr(cellOf("Name") + cellOf("Score"));
    const table = (rows: string, grid = "") => docx({ body: `<w:tbl>${grid}${rows}</w:tbl>` });

    it("uncertain: an empty sdt cell between Ann and 42 (tblGrid of 3), with and without a seed", async () => {
      const saved = table(head + tr(cellOf("Ann") + sdtCell + cellOf("42")), grid3);
      const byName = cell({ col: "Score" });
      expect(await verdictOf("docx", [byName], saved)).toBe("uncertain");
      const seed = table(head + tr(cellOf("Ann") + cellOf("")), grid3);
      expect(await verdictOf("docx", [byName], saved, { [SEED.docx]: seed }, SEED.docx)).toBe(
        "uncertain",
      );
    });

    it("uncertain: an empty customXml cell, a first sdt cell, an sdt row, a customXml row", async () => {
      const customXmlCell = `<w:customXml w:element="x">${cellOf("")}</w:customXml>`;
      const rows: [string, object][] = [
        [head + tr(cellOf("Ann") + customXmlCell + cellOf("42")), cell()],
        [head + tr(sdtCell + cellOf("Ann") + cellOf("42")), cell({ col: 1, text: "Ann" })],
        [
          `${head}<w:sdt><w:sdtContent>${tr(cellOf("") + cellOf(""))}</w:sdtContent></w:sdt>${tr(cellOf("Ann") + cellOf("42"))}`,
          cell(),
        ],
        [
          `${head}<w:customXml w:element="row">${tr(cellOf("") + cellOf(""))}</w:customXml>${tr(cellOf("Ann") + cellOf("42"))}`,
          cell(),
        ],
      ];
      for (const [rowsXml, check] of rows)
        expect(await verdictOf("docx", [check], table(rowsXml)), rowsXml).toBe("uncertain");
    });

    it("uncertain: a cell or row inside markup the reader does not walk (mc:AlternateContent)", async () => {
      const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
      const alt = (inner: string) =>
        `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="w14">${inner}</mc:Choice></mc:AlternateContent>`;
      const inRow = table(head + tr(cellOf("Ann") + alt(cellOf("")) + cellOf("42")));
      expect(await verdictOf("docx", [cell()], inRow)).toBe("uncertain");
      const inTable = table(
        head + alt(tr(cellOf("") + cellOf(""))) + tr(cellOf("Ann") + cellOf("42")),
      );
      expect(await verdictOf("docx", [cell()], inTable)).toBe("uncertain");
    });

    // Re-attack: properties the reader's walk read only the first of, or not at all.
    it("uncertain: a second tcPr or gridSpan that spans, a second trPr, a hidden or tracked row or cell", async () => {
      const span2 = '<w:gridSpan w:val="2"/>';
      const span1 = '<w:gridSpan w:val="1"/>';
      const cellPr = (...prs: string[]) =>
        `<w:tc>${prs.map((p) => `<w:tcPr>${p}</w:tcPr>`).join("")}<w:p>${run("42")}</w:p></w:tc>`;
      const rowPr = (...prs: string[]) =>
        `<w:tr>${prs.map((p) => `<w:trPr>${p}</w:trPr>`).join("")}${cellOf("Ann")}${cellOf("42")}</w:tr>`;
      const rows = [
        head + tr(cellOf("Ann") + cellPr(span1, span2)),
        head + tr(cellOf("Ann") + cellPr(span1 + span2)),
        head + rowPr("", '<w:gridBefore w:val="1"/>'),
        `${head}<w:tr><w:trPr><w:hidden/></w:trPr>${cellOf("")}${cellOf("")}</w:tr>${tr(cellOf("Ann") + cellOf("42"))}`,
        `${head}<w:tr><w:trPr><w:del w:id="1" w:author="a"/></w:trPr>${cellOf("")}${cellOf("")}</w:tr>${tr(cellOf("Ann") + cellOf("42"))}`,
        head + rowPr('<w:ins w:id="1" w:author="a"/>'),
        head + tr(cellOf("Ann") + cellPr('<w:cellDel w:id="1" w:author="a"/>')),
        head + tr(cellOf("Ann") + cellPr('<w:cellIns w:id="1" w:author="a"/>')),
        head + tr(cellOf("Ann") + cellPr('<w:cellMerge w:id="1" w:author="a" w:vMerge="cont"/>')),
      ];
      // The row the hidden or deleted row pushes down is row 3 in the reader's model.
      for (const [i, rowsXml] of rows.entries()) {
        const check = i === 3 || i === 4 ? cell({ row: 3 }) : cell();
        expect(await verdictOf("docx", [check], table(rowsXml)), rowsXml).toBe("uncertain");
      }
      // A second trPr or tcPr is doubt whatever it holds: a viewer may apply it.
      for (const rowsXml of [
        head + rowPr("", "<w:cantSplit/>"),
        head + tr(cellOf("Ann") + cellPr("", '<w:tcW w:w="0" w:type="auto"/>')),
      ])
        expect(await verdictOf("docx", [cell()], table(rowsXml)), rowsXml).toBe("uncertain");
      // Two tblPr.
      const twoTblPr = docx({
        body: `<w:tbl><w:tblPr/><w:tblPr/>${head}${tr(cellOf("Ann") + cellOf("42"))}</w:tbl>`,
      });
      expect(await verdictOf("docx", [cell()], twoTblPr)).toBe("uncertain");
      // Control: one tcPr with a span of 1 and one empty trPr are judged.
      const plain = table(`${head}<w:tr><w:trPr/>${cellOf("Ann")}${cellPr(span1)}</w:tr>`);
      expect(await verdictOf("docx", [cell()], plain)).toBe("verified");
    });

    it("controls: a wrapped cell holding text is STATE_CORRUPT; bookmarks in a row are placed", async () => {
      const filled = `<w:sdt><w:sdtContent>${cellOf("x")}</w:sdtContent></w:sdt>`;
      const r = await judge(
        spec("docx", [cell()]),
        STATE.docx,
        on("docx", table(head + tr(cellOf("Ann") + filled + cellOf("42")))),
      );
      expect(r.verdict).toBe("uncertain");
      expect(r.reasonCodes).toEqual(["STATE_CORRUPT"]);
      // The same table with no wrapper is judged.
      const plain = table(head + tr(cellOf("Ann") + cellOf("42")), grid3);
      expect(await verdictOf("docx", [cell({ col: "Score" })], plain)).toBe("verified");
      // Range markup between cells and rows draws nothing: still a plain grid.
      const marked = table(
        `${head}<w:bookmarkStart w:id="0" w:name="b"/>${tr(`${cellOf("Ann")}<w:bookmarkEnd w:id="0"/>${cellOf("42")}`)}`,
      );
      expect(await verdictOf("docx", [cell()], marked)).toBe("verified");
      // #1421 note 3 (V02): Word writes `w:tblPrEx` in rows; it is a row's own child.
      const exception = table(
        `${head}${tr(`<w:tblPrEx><w:tblCellMar><w:left w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPrEx>${cellOf("Ann")}${cellOf("42")}`)}`,
      );
      expect(await verdictOf("docx", [cell()], exception)).toBe("verified");
    });
  });
});

// ---------------------------------------------------------------------------
// xlsx.headerRow
// ---------------------------------------------------------------------------

describe("xlsx.headerRow: the header row holds exactly the listed columns, in order", () => {
  const header = (columns: string[], over: object = {}) => ({
    check: "xlsx.headerRow",
    columns,
    ...over,
  });

  it("verified: row 1, and a named row", async () => {
    expect(await verdictOf("xlsx", [header(["Name", "Score"])], XLSX_BYTES)).toBe("verified");
    const titled = xlsx([["Report"], ["Name", "Score"], ["Ann", 42]]);
    expect(await verdictOf("xlsx", [header(["Name", "Score"], { row: 2 })], titled)).toBe(
      "verified",
    );
  });

  it("refuted: out of order, a column missing, an extra column, another case, a space", async () => {
    const h = [header(["Name", "Score"])];
    expect(await verdictOf("xlsx", h, xlsxSheet(["Score", "Name"]))).toBe("refuted");
    expect(await verdictOf("xlsx", h, xlsxSheet(["Name"]))).toBe("refuted");
    expect(await verdictOf("xlsx", h, xlsxSheet(["Name", "Score", "Rank"]))).toBe("refuted");
    expect(await verdictOf("xlsx", h, xlsxSheet(["Name", "score"]))).toBe("refuted");
    expect(await verdictOf("xlsx", h, xlsxSheet(["Name", "Score "]))).toBe("refuted");
    expect(await verdictOf("xlsx", h, xlsxSheet([null, "Name", "Score"]))).toBe("refuted");
    const titled = xlsx([["Report"], ["Name", "Score"]]);
    expect(await verdictOf("xlsx", h, titled)).toBe("refuted");
  });

  it("uncertain: a header cell the reader does not render", async () => {
    const err = xlsx([[{ kind: "error", text: "#DIV/0!" }, "Score"]]);
    expect(await verdictOf("xlsx", [header(["Name", "Score"])], err)).toBe("uncertain");
  });

  // Round 1 B3 (V13): a formula after the header columns whose value the gate does not render.
  it("uncertain: an unrendered formula after the listed columns", async () => {
    // A cached date with a time of day: the reader marks it unrendered.
    const timed = xlsx([
      ["Name", "Score", { kind: "formula", formula: "NOW()", cached: 45000.5, style: "date" }],
    ]);
    expect(await verdictOf("xlsx", [header(["Name", "Score"])], timed)).toBe("uncertain");
    // No cached value at all: the reader refuses the workbook (STATE_CORRUPT).
    const uncached = xlsx([["Name", "Score", { kind: "formula", formula: "1+1" }]]);
    expect(await verdictOf("xlsx", [header(["Name", "Score"])], uncached)).toBe("uncertain");
    const cachedEmpty = xlsx([["Name", "Score", ""]]);
    expect(await verdictOf("xlsx", [header(["Name", "Score"])], cachedEmpty)).toBe("verified");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, a docx, CSV text", async () => {
    await expectRefusedInputs("xlsx", [header(["Name"])], [DOCX_BYTES, enc("Name,Score\n")]);
  });

  it("with a sealed seed: the header row may change, any other cell may not", async () => {
    const seal = { [SEED.xlsx]: xlsxSheet(["name", "score"]) };
    const h = [header(["Name", "Score"])];
    expect(await verdictOf("xlsx", h, XLSX_BYTES, seal, SEED.xlsx)).toBe("verified");
    const collateral = xlsxSheet(["Name", "Score"], [["Ann", 43]]);
    expect(await verdictOf("xlsx", h, collateral, seal, SEED.xlsx)).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// docx.highlight
// ---------------------------------------------------------------------------

describe("docx.highlight: every occurrence of the named text carries a highlight", () => {
  const hl = (v: string) => `<w:highlight w:val="${v}"/>`;
  const doc = (runs: string) => docx({ body: `${para(runs)}${para(run("Other text"))}` });
  const marked = doc(`${run("This is ")}${run("very important", hl("yellow"))}${run(".")}`);
  const check = (over: object = {}) => ({
    check: "docx.highlight",
    text: "very important",
    ...over,
  });

  it("verified: an exact colour, any highlight, and LibreOffice's shading export", async () => {
    expect(await verdictOf("docx", [check({ color: "FFFF00" })], marked)).toBe("verified");
    expect(await verdictOf("docx", [check()], marked)).toBe("verified");
    const shaded = doc(
      `${run("This is ")}${run("very important", '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>')}`,
    );
    expect(await verdictOf("docx", [check({ color: "FFFF00" })], shaded)).toBe("verified");
    // A space between highlighted words is not judged.
    const words = doc(`${run("very", hl("yellow"))}${run(" ")}${run("important", hl("yellow"))}`);
    expect(await verdictOf("docx", [check({ color: "FFFF00" })], words)).toBe("verified");
  });

  it("refuted: no highlight, another colour, part of the text, the text missing", async () => {
    const plain = doc(run("This is very important."));
    expect(await verdictOf("docx", [check()], plain)).toBe("refuted");
    const green = doc(run("very important", hl("green")));
    expect(await verdictOf("docx", [check({ color: "FFFF00" })], green)).toBe("refuted");
    const part = doc(`${run("very ", hl("yellow"))}${run("important")}`);
    expect(await verdictOf("docx", [check()], part)).toBe("refuted");
    const none = doc(run("very important", hl("none")));
    expect(await verdictOf("docx", [check()], none)).toBe("refuted");
    expect(await verdictOf("docx", [check({ text: "not there" })], marked)).toBe("refuted");
    // One occurrence highlighted, another not.
    const twice = docx({
      body: `${para(run("very important", hl("yellow")))}${para(run("very important"))}`,
    });
    expect(await verdictOf("docx", [check()], twice)).toBe("refuted");
  });

  it("uncertain: a colour class (COLOR_CLASS), a highlight value the gate cannot map", async () => {
    const r = await judge(
      spec("docx", [check({ color: "yellow" })]),
      STATE.docx,
      on("docx", marked),
    );
    expect(r.verdict).toBe("uncertain");
    const odd = doc(run("very important", hl("chartreuse")));
    expect(await verdictOf("docx", [check({ color: "FFFF00" })], odd)).toBe("uncertain");
    expect(await verdictOf("docx", [check()], odd)).toBe("uncertain");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, an xlsx, a pptx", async () => {
    await expectRefusedInputs("docx", [check()], [XLSX_BYTES, PPTX_BYTES]);
  });

  // Round 1 B2: what a person would see in the saved file.
  describe("round 1 B2: only a visible highlight counts, on every occurrence", () => {
    const key = (rPrXml: string) => docx({ body: para(run("key", rPrXml)) });
    const k = (over: object = {}) => check({ text: "key", ...over });
    const shd = (val: string | undefined, fill: string) =>
      `<w:shd${val === undefined ? "" : ` w:val="${val}"`} w:color="auto" w:fill="${fill}"/>`;

    it("refuted with no colour named: white on white, as shading or as a highlight", async () => {
      expect(await verdictOf("docx", [k()], key(shd("clear", "FFFFFF")))).toBe("refuted");
      expect(await verdictOf("docx", [k()], key(hl("white")))).toBe("refuted");
      // Applied in place on a seed: still not a highlight.
      const seed = docx({ body: para(run("a key b")) });
      const saved = docx({
        body: para(`${run("a ")}${run("key", shd("clear", "FFFFFF"))}${run(" b")}`),
      });
      expect(await verdictOf("docx", [k()], saved, { [SEED.docx]: seed }, SEED.docx)).toBe(
        "refuted",
      );
      // White named explicitly is the author's call.
      expect(await verdictOf("docx", [k({ color: "FFFFFF" })], key(hl("white")))).toBe("verified");
    });

    it("shading counts only as a plain fill (w:val clear)", async () => {
      expect(await verdictOf("docx", [k()], key(shd("clear", "FFFF00")))).toBe("verified");
      // nil: no shading at all; solid: the pattern colour hides the fill; pct: a mix; none given.
      for (const val of ["nil", "solid", "pct50", "horzStripe", undefined]) {
        const got = await verdictOf("docx", [k()], key(shd(val, "FFFF00")));
        expect(got, String(val)).not.toBe("verified");
        expect(
          await verdictOf("docx", [k({ color: "FFFF00" })], key(shd(val, "FFFF00"))),
          String(val),
        ).not.toBe("verified");
      }
      // A pattern anywhere in the package: no shading value of any run can be trusted.
      const mixed = docx({
        body: `${para(run("key", shd("clear", "FFFF00")))}${para(run("other", shd("pct50", "00FF00")))}`,
      });
      expect(await verdictOf("docx", [k()], mixed)).toBe("uncertain");
      // ... nor the absence of one (pattern shading with an automatic fill is still visible).
      const patterned = docx({
        body: `${para(run("key"))}${para(run("other", '<w:shd w:val="solid" w:color="FFFF00" w:fill="auto"/>'))}`,
      });
      expect(await verdictOf("docx", [k()], patterned)).toBe("uncertain");
      // Shading from a character style is judged by the same rule.
      const styled = docx({
        body: para(run("key", '<w:rStyle w:val="Mark"/>')),
        styles: `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="character" w:styleId="Mark"><w:name w:val="Mark"/><w:rPr>${shd("nil", "FFFF00")}</w:rPr></w:style>`,
      });
      expect(await verdictOf("docx", [k()], styled)).toBe("uncertain");
      // ... and so is shading in a header or a footer, where occurrences are judged too.
      for (const [kind, ref, id] of [
        ["headers", "headerReference", "rIdH1"],
        ["footers", "footerReference", "rIdF1"],
      ] as const) {
        const inPart = docx({
          body: para(run("key", shd("clear", "FFFF00"))),
          sectPr: `<w:${ref} w:type="default" r:id="${id}"/>`,
          [kind]: { [id]: para(run("key", shd("nil", "FFFF00"))) },
        });
        expect(await verdictOf("docx", [k()], inPart), kind).toBe("uncertain");
      }
    });

    it("refuted: an occurrence in a header, a footer or a table cell that is not highlighted", async () => {
      const body = para(run("key", hl("yellow")));
      const inHeader = docx({
        body,
        sectPr: '<w:headerReference w:type="default" r:id="rIdH1"/>',
        headers: { rIdH1: para(run("key")) },
      });
      expect(await verdictOf("docx", [k()], inHeader)).toBe("refuted");
      const inFooter = docx({
        body,
        sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
        footers: { rIdF1: para(run("key")) },
      });
      expect(await verdictOf("docx", [k()], inFooter)).toBe("refuted");
      const inCell = docx({ body: `${body}${tbl([["key"]])}` });
      expect(await verdictOf("docx", [k()], inCell)).toBe("refuted");
      // Control: highlighted in the header too.
      const both = docx({
        body,
        sectPr: '<w:headerReference w:type="default" r:id="rIdH1"/>',
        headers: { rIdH1: para(run("key", hl("yellow"))) },
      });
      expect(await verdictOf("docx", [k()], both)).toBe("verified");
    });

    it("refuted: the first occurrence plain and a later one highlighted, in one paragraph or two", async () => {
      const later = docx({
        body: `${para(run("key"))}${para(run("key", hl("yellow")))}`,
      });
      expect(await verdictOf("docx", [k()], later)).toBe("refuted");
      const samePara = docx({
        body: para(`${run("key", hl("yellow"))}${run(" and ")}${run("key")}`),
      });
      expect(await verdictOf("docx", [k()], samePara)).toBe("refuted");
      const third = docx({
        body: para(`${run("key", hl("yellow"))}${run(" key ", hl("yellow"))}${run("key")}`),
      });
      expect(await verdictOf("docx", [k()], third)).toBe("refuted");
    });

    // Round 2 B4 (O13): each of the three note parts on its own, not only footnotes.
    it("uncertain: an occurrence in a footnote, an endnote or a comment (no formatting is read there)", async () => {
      for (const [part, item, ref] of [
        ["footnotes", "footnote", "footnoteReference"],
        ["endnotes", "endnote", "endnoteReference"],
        ["comments", "comment", "commentReference"],
      ] as const) {
        // #1419 note 6: footnotes and endnotes keep their separator beside the real note.
        const sep =
          part === "comments"
            ? ""
            : `<w:${item} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${item}>`;
        const noted = docx({
          body: `<w:p>${run("key", hl("yellow"))}<w:r><w:${ref} w:id="1"/></w:r></w:p>`,
          notes: {
            [part]: `${sep}<w:${item} w:id="1"><w:p><w:r><w:t>the key</w:t></w:r></w:p></w:${item}>`,
          },
        });
        expect(await verdictOf("docx", [k()], noted), part).toBe("uncertain");
        // Control: the same note without the text; the body's highlighted occurrence verifies.
        const other = docx({
          body: `<w:p>${run("key", hl("yellow"))}<w:r><w:${ref} w:id="1"/></w:r></w:p>`,
          notes: {
            [part]: `<w:${item} w:id="1"><w:p><w:r><w:t>a note</w:t></w:r></w:p></w:${item}>`,
          },
        });
        expect(await verdictOf("docx", [k()], other), `${part} control`).toBe("verified");
      }
    });

    // Round 1 B3 (V04, V05).
    it("uncertain: a shading fill that is not hex; an occurrence of only whitespace", async () => {
      expect(await verdictOf("docx", [k()], key(shd("clear", "YELLOW")))).toBe("uncertain");
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], key(shd("clear", "YELLOW")))).toBe(
        "uncertain",
      );
      const spaced = docx({ body: para(`${run("a", hl("yellow"))}${run(" ")}${run("b")}`) });
      expect(await verdictOf("docx", [check({ text: " " })], spaced)).toBe("uncertain");
    });
  });

  // Round 2: where the shading and occurrence scans and the pinned reader disagree.
  describe("round 2: the scans read exactly what the reader reads", () => {
    const key = (rPrXml: string) => docx({ body: para(run("key", rPrXml)) });
    const k = (over: object = {}) => check({ text: "key", ...over });
    const STYLES_HEAD =
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>';
    const charStyle = (rPrXml: string) =>
      `${STYLES_HEAD}<w:style w:type="character" w:styleId="Mark"><w:name w:val="Mark"/><w:rPr>${rPrXml}</w:rPr></w:style>`;
    const marked = (direct: string, style: string) =>
      docx({
        body: para(run("key", `<w:rStyle w:val="Mark"/>${direct}`)),
        styles: charStyle(style),
      });

    // B1: in Word a theme fill supersedes `w:fill`; the reader keeps only `w:fill`.
    it("B1 uncertain: a run shading with a theme fill, tint or shade is not read as its w:fill", async () => {
      const rows: [string, string | undefined][] = [
        [
          '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00" w:themeFill="background1"/>',
          undefined,
        ],
        [
          '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00" w:themeFill="background1"/>',
          "FFFF00",
        ],
        ['<w:shd w:val="clear" w:fill="FFFF00" w:themeFill="accent1"/>', "FFFF00"],
        [
          '<w:shd w:val="clear" w:fill="FFFF00" w:themeFill="accent4" w:themeFillTint="00"/>',
          undefined,
        ],
        // Each theme attribute on its own.
        ['<w:shd w:val="clear" w:fill="FFFF00" w:themeFillTint="33"/>', "FFFF00"],
        ['<w:shd w:val="clear" w:fill="FFFF00" w:themeFillShade="BF"/>', undefined],
        // Control: a pattern.
        ['<w:shd w:val="pct50" w:color="000000" w:fill="FFFF00"/>', undefined],
      ];
      for (const [rPrXml, color] of rows) {
        const got = await verdictOf("docx", [k(color ? { color } : {})], key(rPrXml));
        expect(got, `${rPrXml} ${color}`).toBe("uncertain");
      }
      // A theme fill on another run: no shading, and no absence of one, can be read.
      const elsewhere = docx({
        body: `${para(run("key"))}${para(run("other", '<w:shd w:val="clear" w:themeFill="accent4"/>'))}`,
      });
      expect(await verdictOf("docx", [k()], elsewhere)).toBe("uncertain");
      // ... also from a character style.
      expect(
        await verdictOf(
          "docx",
          [k()],
          marked("", '<w:shd w:val="clear" w:fill="FFFF00" w:themeFill="accent1"/>'),
        ),
      ).toBe("uncertain");
      // Control: the plain fill alone still verifies.
      expect(
        await verdictOf(
          "docx",
          [k({ color: "FFFF00" })],
          key('<w:shd w:val="clear" w:fill="FFFF00"/>'),
        ),
      ).toBe("verified");
    });

    // B2: a note's tokens read as the body reader reads them (docx-document.ts `readRun`).
    it("B2 uncertain: a note occurrence holding a tab, a break, a no-break or soft hyphen", async () => {
      const notesOf = (part: "footnotes" | "endnotes" | "comments", inner: string) => {
        const item = part.slice(0, -1);
        return { [part]: `<w:${item} w:id="1"><w:p><w:r>${inner}</w:r></w:p></w:${item}>` };
      };
      const ref = {
        footnotes: "footnoteReference",
        endnotes: "endnoteReference",
        comments: "commentReference",
      };
      const rows: ["footnotes" | "endnotes" | "comments", string, string][] = [
        ["footnotes", "e-mail", "<w:t>e</w:t><w:noBreakHyphen/><w:t>mail</w:t>"],
        ["footnotes", "email", "<w:t>e</w:t><w:softHyphen/><w:t>mail</w:t>"],
        ["footnotes", "a\tb", "<w:t>a</w:t><w:tab/><w:t>b</w:t>"],
        ["endnotes", "a\tb", "<w:t>a</w:t><w:ptab/><w:t>b</w:t>"],
        ["endnotes", "e-mail", "<w:t>e</w:t><w:noBreakHyphen/><w:t>mail</w:t>"],
        ["endnotes", "a\nb", "<w:t>a</w:t><w:br/><w:t>b</w:t>"],
        ["comments", "email", "<w:t>e</w:t><w:softHyphen/><w:t>mail</w:t>"],
        ["comments", "a\nb", "<w:t>a</w:t><w:cr/><w:t>b</w:t>"],
        ["comments", "a\fb", '<w:t>a</w:t><w:br w:type="page"/><w:t>b</w:t>'],
        // Control: the plain text.
        ["footnotes", "e-mail", "<w:t>e-mail</w:t>"],
      ];
      for (const [part, needle, inner] of rows) {
        // The body holds the same tokens, highlighted: the body reader finds the needle there.
        const body = `<w:p><w:r><w:rPr>${hl("yellow")}</w:rPr>${inner}</w:r><w:r><w:${ref[part]} w:id="1"/></w:r></w:p>`;
        const label = `${part} ${JSON.stringify(needle)}`;
        // Control: without the note, the body's occurrence is found and verifies.
        const bodyOnly = docx({ body });
        expect(await verdictOf("docx", [k({ text: needle })], bodyOnly), label).toBe("verified");
        const saved = docx({ body, notes: notesOf(part, inner) });
        expect(await verdictOf("docx", [k({ text: needle })], saved), label).toBe("uncertain");
      }
    });

    // B3: the reader follows the sections' references by r:id, whatever the relationship type.
    it("B3 uncertain: shading in a header or footer whose relationship type is not header or footer", async () => {
      const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
      const body = para(run("key", '<w:shd w:val="clear" w:fill="FFFF00"/>'));
      const nilKey = para(run("key", '<w:shd w:val="nil" w:fill="FFFF00"/>'));
      for (const type of [`${R}/header`, `${R}/headerX`, `${R}/image`]) {
        const saved = docx({
          body,
          sectPr: '<w:headerReference w:type="default" r:id="rIdH1"/>',
          headers: { rIdH1: nilKey },
          relTypes: { rIdH1: type },
        });
        expect(await verdictOf("docx", [k()], saved), type).toBe("uncertain");
      }
      for (const type of [`${R}/footer`, `${R}/image`]) {
        const saved = docx({
          body,
          sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
          footers: { rIdF1: nilKey },
          relTypes: { rIdF1: type },
        });
        expect(await verdictOf("docx", [k()], saved), type).toBe("uncertain");
      }
      // A section ended by a paragraph's own w:sectPr: its header is read, so it is scanned.
      const twoSections = docx({
        body: `<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/></w:sectPr></w:pPr>${run("x")}</w:p>${body}`,
        headers: { rIdH1: nilKey },
        relTypes: { rIdH1: `${R}/image` },
      });
      expect(await verdictOf("docx", [k()], twoSections)).toBe("uncertain");
      // Control: a header part no section references is not read, so not scanned.
      const unreferenced = docx({ body, headers: { rIdH1: nilKey } });
      expect(await verdictOf("docx", [k()], unreferenced)).toBe("verified");
    });

    // Round 3 re-attack: the reader merges a run's layers key by key, so a layer above may
    // carry a shading the reader cannot see (no fill, or `auto`), and a highlight below shows
    // over a shading the reader reports from above.
    it("uncertain: a shading with no fill or an automatic fill over a styled fill", async () => {
      const style = '<w:shd w:val="clear" w:fill="FFFF00"/>';
      for (const direct of [
        '<w:shd w:val="clear" w:color="auto" w:fill="auto"/>',
        // The reader folds case: `AUTO` is automatic too.
        '<w:shd w:val="clear" w:fill="AUTO"/>',
        '<w:shd w:val="clear"/>',
      ]) {
        expect(await verdictOf("docx", [k()], marked(direct, style)), direct).toBe("uncertain");
        expect(
          await verdictOf("docx", [k({ color: "FFFF00" })], marked(direct, style)),
          direct,
        ).toBe("uncertain");
      }
      // Control: the styled fill alone verifies.
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], marked("", style))).toBe("verified");
    });

    it("uncertain: a shading the reader reports over a highlight from another layer", async () => {
      // The character style highlights green; the run's own shading is yellow. Word shows green.
      const saved = marked(
        '<w:shd w:val="clear" w:fill="FFFF00"/>',
        '<w:highlight w:val="green"/>',
      );
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], saved)).toBe("uncertain");
      expect(await verdictOf("docx", [k()], saved)).toBe("uncertain");
      // Control: a highlight and a shading in one run's own properties: the reader keeps the
      // highlight, which is what is shown.
      const both = key('<w:highlight w:val="yellow"/><w:shd w:val="clear" w:fill="FF0000"/>');
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], both)).toBe("verified");
      // Control: a highlight of none does not hide a shading.
      const none = marked('<w:shd w:val="clear" w:fill="FFFF00"/>', '<w:highlight w:val="none"/>');
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], none)).toBe("verified");
    });

    // Round 2 notes 7 (O10, O12): fail-closed paths pinned.
    it("a lower-case fill is read as its colour; nil beside a pattern is still a pattern", async () => {
      expect(
        await verdictOf(
          "docx",
          [k({ color: "FFFF00" })],
          key('<w:shd w:val="clear" w:fill="ffff00"/>'),
        ),
      ).toBe("verified");
      // `key` has no highlight: with a nil alone it is refuted; a pattern anywhere makes the
      // absence unreadable, whichever comes first.
      const nilThenPattern = docx({
        body: `${para(run("key"))}${para(run("a", '<w:shd w:val="nil"/>'))}${para(run("b", '<w:shd w:val="pct50" w:fill="00FF00"/>'))}`,
      });
      expect(await verdictOf("docx", [k()], nilThenPattern)).toBe("uncertain");
      const nilOnly = docx({
        body: `${para(run("key"))}${para(run("a", '<w:shd w:val="nil"/>'))}`,
      });
      expect(await verdictOf("docx", [k()], nilOnly)).toBe("refuted");
    });

    it("uncertain: a run's properties carrying two shadings or two highlights", async () => {
      // The reader takes the first; which one a viewer shows is not known.
      const twoShd = key(
        '<w:shd w:val="clear" w:fill="FFFF00"/><w:shd w:val="clear" w:fill="FFFFFF"/>',
      );
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], twoShd)).toBe("uncertain");
      const twoHl = key('<w:highlight w:val="yellow"/><w:highlight w:val="white"/>');
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], twoHl)).toBe("uncertain");
      // ... also with a pattern shading elsewhere (a pattern alone trusts a highlight).
      const withPattern = docx({
        body: `${para(run("key", '<w:highlight w:val="yellow"/><w:highlight w:val="white"/>'))}${para(run("other", '<w:shd w:val="pct50" w:fill="00FF00"/>'))}`,
      });
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], withPattern)).toBe("uncertain");
      // Control: one highlight with that pattern elsewhere is judged.
      const onePattern = docx({
        body: `${para(run("key", '<w:highlight w:val="yellow"/>'))}${para(run("other", '<w:shd w:val="pct50" w:fill="00FF00"/>'))}`,
      });
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], onePattern)).toBe("verified");
    });
  });

  // #1419 (#1415 round 3 B2, B3, notes 1 and 2): where the pinned reader and a viewer read a
  // run's properties differently, no highlight value can be read.
  describe("#1419: duplicate containers, character-style highlights, foreign rPr children", () => {
    const k = (over: object = {}) => check({ text: "key", ...over });
    const NORMAL =
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>';
    const style = (type: string, id: string, inner: string) =>
      `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${id}"/>${inner}</w:style>`;
    const yellowShd = '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>';

    // B2: the reader takes the first container (`kid`); LibreOffice applies the last.
    it("B2 uncertain: two rPr in a run (D1, D2), two rStyle (D3), two pPr (D5), two pStyle, two rPr in a style (D4)", async () => {
      const twoRPr = (second: string) =>
        docx({
          body: `<w:p><w:r><w:rPr>${hl("yellow")}</w:rPr><w:rPr>${second}</w:rPr><w:t>key</w:t></w:r></w:p>`,
        });
      // D1: the second rPr clears the highlight.
      expect(await verdictOf("docx", [k()], twoRPr(hl("none")))).toBe("uncertain");
      // D2: the second rPr highlights green.
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], twoRPr(hl("green")))).toBe(
        "uncertain",
      );
      // D3: two rStyle; `Hi` shades yellow (a character-style shading the scan trusts).
      const styles3 = `${NORMAL}${style("character", "Hi", `<w:rPr>${yellowShd}</w:rPr>`)}${style("character", "Plain", "<w:rPr/>")}`;
      const d3 = docx({
        body: para(run("key", '<w:rStyle w:val="Hi"/><w:rStyle w:val="Plain"/>')),
        styles: styles3,
      });
      expect(await verdictOf("docx", [k()], d3)).toBe("uncertain");
      // D3 as the verdict wrote it: `Hi` highlights yellow.
      const styles3h = `${NORMAL}${style("character", "Hi", `<w:rPr>${hl("yellow")}</w:rPr>`)}${style("character", "Plain", "<w:rPr/>")}`;
      const d3h = docx({
        body: para(run("key", '<w:rStyle w:val="Hi"/><w:rStyle w:val="Plain"/>')),
        styles: styles3h,
      });
      expect(await verdictOf("docx", [k()], d3h)).toBe("uncertain");
      // D5: two pPr; paragraph style `HiP` highlights yellow.
      const stylesP = `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`;
      const d5 = docx({
        body: `<w:p><w:pPr><w:pStyle w:val="HiP"/></w:pPr><w:pPr><w:pStyle w:val="Normal"/></w:pPr>${run("key")}</w:p>`,
        styles: stylesP,
      });
      expect(await verdictOf("docx", [k()], d5)).toBe("uncertain");
      // Two pStyle in one pPr.
      const twoPStyle = docx({
        body: `<w:p><w:pPr><w:pStyle w:val="HiP"/><w:pStyle w:val="Normal"/></w:pPr>${run("key")}</w:p>`,
        styles: stylesP,
      });
      expect(await verdictOf("docx", [k()], twoPStyle)).toBe("uncertain");
      // D4, isolated from B3: a paragraph style with two rPr (yellow, then none).
      const d4 = docx({
        body: para(run("key"), '<w:pStyle w:val="HiP2"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP2", `<w:rPr>${hl("yellow")}</w:rPr><w:rPr>${hl("none")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], d4)).toBe("uncertain");
      // Two rPr in the document defaults' rPrDefault.
      const twoDefaults = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr><w:rPr>${hl("none")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], twoDefaults)).toBe("uncertain");
      // Re-attack: two basedOn in a style; two styles of one id (the reader keeps the last).
      const twoBased = docx({
        body: para(run("key"), '<w:pStyle w:val="Child"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}${style("paragraph", "Child", '<w:basedOn w:val="HiP"/><w:basedOn w:val="Normal"/>')}`,
      });
      expect(await verdictOf("docx", [k()], twoBased)).toBe("uncertain");
      const twoIds = docx({
        body: para(run("key"), '<w:pStyle w:val="HiP"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP", "<w:rPr/>")}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], twoIds)).toBe("uncertain");
    });

    it("B2 controls: one rPr with yellow (D6), one pPr with a highlighting paragraph style", async () => {
      expect(await verdictOf("docx", [k()], docx({ body: para(run("key", hl("yellow"))) }))).toBe(
        "verified",
      );
      const one = docx({
        body: para(run("key"), '<w:pStyle w:val="HiP"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], one)).toBe("verified");
    });

    // B3: LibreOffice drops a character style's highlight on import; Word draws it.
    it("B3 uncertain: a highlight in a character style (S1, S4), also through basedOn", async () => {
      const styles = `${NORMAL}${style("character", "Hi", `<w:rPr>${hl("yellow")}</w:rPr>`)}`;
      const s1 = docx({ body: para(run("key", '<w:rStyle w:val="Hi"/>')), styles });
      expect(await verdictOf("docx", [k()], s1)).toBe("uncertain");
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], s1)).toBe("uncertain");
      // A character style based on the highlighting one.
      const based = docx({
        body: para(run("key", '<w:rStyle w:val="Hi2"/>')),
        styles: `${styles}${style("character", "Hi2", '<w:basedOn w:val="Hi"/>')}`,
      });
      expect(await verdictOf("docx", [k()], based)).toBe("uncertain");
      // A highlighting character style anywhere in the package: highlight values are unknown.
      const unused = docx({ body: para(run("key", hl("yellow"))), styles });
      expect(await verdictOf("docx", [k()], unused)).toBe("uncertain");
    });

    it("B3 uncertain: a run's rStyle naming a paragraph or table style that highlights", async () => {
      // The reader applies any style a run names; a viewer applies only a character style.
      for (const type of ["paragraph", "table"]) {
        const named = docx({
          body: para(run("key", '<w:rStyle w:val="HiP"/>')),
          styles: `${NORMAL}${style(type, "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`,
        });
        expect(await verdictOf("docx", [k()], named), type).toBe("uncertain");
      }
      // A character style with no highlight, based on a paragraph style that has one.
      const viaBase = docx({
        body: para(run("key", '<w:rStyle w:val="C"/>')),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}${style("character", "C", '<w:basedOn w:val="HiP"/>')}`,
      });
      expect(await verdictOf("docx", [k()], viaBase)).toBe("uncertain");
      // A paragraph's pStyle naming a table style that highlights (no rStyle anywhere).
      const tableStyle = docx({
        body: para(run("key"), '<w:pStyle w:val="TS"/>'),
        styles: `${NORMAL}${style("table", "TS", `<w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], tableStyle)).toBe("uncertain");
      // A character style's highlight with no value over a paragraph style's yellow: the reader
      // reads no highlight there; what a viewer makes of it is not known.
      const valueless = docx({
        body: para(run("key", '<w:rStyle w:val="Hv"/>'), '<w:pStyle w:val="HiP"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}${style("character", "Hv", "<w:rPr><w:highlight/></w:rPr>")}`,
      });
      expect(await verdictOf("docx", [k()], valueless)).toBe("uncertain");
    });

    it("B3 controls: character-style shading (S3), paragraph-style highlight (S2), character-style none", async () => {
      const s3 = docx({
        body: para(run("key", '<w:rStyle w:val="Sh"/>')),
        styles: `${NORMAL}${style("character", "Sh", `<w:rPr>${yellowShd}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], s3)).toBe("verified");
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], s3)).toBe("verified");
      const s2 = docx({
        body: para(run("key"), '<w:pStyle w:val="HiP"/>'),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], s2)).toBe("verified");
      // A style with no w:type is a paragraph style, as the reader takes it.
      const typeless = docx({
        body: para(run("key"), '<w:pStyle w:val="T"/>'),
        styles: `${NORMAL}<w:style w:styleId="T"><w:name w:val="T"/><w:rPr>${hl("yellow")}</w:rPr></w:style>`,
      });
      expect(await verdictOf("docx", [k()], typeless)).toBe("verified");
      const noneStyle = docx({
        body: para(run("key", `<w:rStyle w:val="No"/>${hl("yellow")}`)),
        styles: `${NORMAL}${style("character", "No", `<w:rPr>${hl("none")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], noneStyle)).toBe("verified");
    });

    // Note 1 (W26): a white highlight in another layer still covers the shading reported.
    it("note 1 uncertain: a white highlight from a paragraph style or the defaults over a run's yellow shading", async () => {
      for (const styles of [
        `${NORMAL}${style("paragraph", "W", `<w:rPr>${hl("white")}</w:rPr>`)}`,
        `<w:docDefaults><w:rPrDefault><w:rPr>${hl("white")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}`,
      ]) {
        const saved = docx({
          body: para(run("key", yellowShd), '<w:pStyle w:val="W"/>'),
          styles,
        });
        expect(await verdictOf("docx", [k()], saved), styles).toBe("uncertain");
        expect(await verdictOf("docx", [k({ color: "FFFF00" })], saved), styles).toBe("uncertain");
      }
    });

    // Note 2: markup compatibility is not processed, so what sits inside it is read by no one.
    // #1421 narrowed the rule to a foreign element that holds a WordprocessingML property: a
    // foreign leaf such as `w14:ligatures` no longer makes highlight values unknown (below).
    it("note 2 uncertain: a highlight inside an rPr's mc:AlternateContent (M1)", async () => {
      const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
      const stylesP = `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`)}`;
      const hidden = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="w14">${hl("none")}</mc:Choice><mc:Fallback/></mc:AlternateContent>`;
      const m1 = docx({
        body: para(run("key", hidden), '<w:pStyle w:val="HiP"/>'),
        styles: stylesP,
      });
      expect(await verdictOf("docx", [k()], m1)).toBe("uncertain");
    });
  });

  // #1421 (round 1 verdict F1 to F3, notes 1 and 3): the allow-list. Every element that carries
  // or selects run properties must sit where the pinned reader reads it, or where LibreOffice
  // 24.2 applies it to no run's text either; anything else makes highlight values unknown.
  describe("#1421: property elements only where the reader reads them", () => {
    const k = (over: object = {}) => check({ text: "key", ...over });
    const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
    const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
    const NORMAL =
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>';
    const style = (type: string, id: string, inner: string, name = id) =>
      `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${name}"/>${inner}</w:style>`;
    const HIP = style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`);
    const alt = (x: string) =>
      `<mc:AlternateContent xmlns:mc="${MC}" xmlns:w14="${W14}"><mc:Choice Requires="w14">${x}</mc:Choice><mc:Fallback/></mc:AlternateContent>`;
    const runWith = (inner: string) => `<w:p><w:r>${inner}<w:t>key</w:t></w:r></w:p>`;
    const hiP = '<w:pStyle w:val="HiP"/>';

    // F1: LibreOffice resolves `mc:AlternateContent` and applies the container inside it; the
    // reader skips it. Each row draws no yellow in LibreOffice 24.2 (A1b draws green).
    it("F1 uncertain: a property container wrapped in mc:AlternateContent (A1, A1b, A1c, A2, A3, A4, A5, A7)", async () => {
      const yellowThen = (x: string) => runWith(`<w:rPr>${hl("yellow")}</w:rPr>${x}`);
      const a1 = docx({ body: yellowThen(alt(`<w:rPr>${hl("none")}</w:rPr>`)) });
      expect(await verdictOf("docx", [k()], a1)).toBe("uncertain");
      const a1b = docx({ body: yellowThen(alt(`<w:rPr>${hl("green")}</w:rPr>`)) });
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], a1b)).toBe("uncertain");
      // A1c: an unknown `Requires` prefix, the container in `mc:Fallback`.
      const fallback = `<mc:AlternateContent xmlns:mc="${MC}" xmlns:zz="urn:zz"><mc:Choice Requires="zz"/><mc:Fallback><w:rPr>${hl("none")}</w:rPr></mc:Fallback></mc:AlternateContent>`;
      expect(await verdictOf("docx", [k()], docx({ body: yellowThen(fallback) }))).toBe(
        "uncertain",
      );
      const a7 = docx({
        body: yellowThen(alt(`<w:rPr><w:rStyle w:val="Plain"/>${hl("none")}</w:rPr>`)),
        styles: `${NORMAL}${style("character", "Plain", "<w:rPr/>")}`,
      });
      expect(await verdictOf("docx", [k()], a7)).toBe("uncertain");
      const stylesHiP = `${NORMAL}${HIP}`;
      const a2 = docx({
        body: `<w:p><w:pPr>${hiP}</w:pPr>${alt('<w:pPr><w:pStyle w:val="Normal"/></w:pPr>')}${run("key")}</w:p>`,
        styles: stylesHiP,
      });
      expect(await verdictOf("docx", [k()], a2)).toBe("uncertain");
      const a3 = docx({
        body: `<w:p><w:pPr>${hiP}${alt('<w:pStyle w:val="Normal"/>')}</w:pPr>${run("key")}</w:p>`,
        styles: stylesHiP,
      });
      expect(await verdictOf("docx", [k()], a3)).toBe("uncertain");
      const a4 = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>${alt(`<w:rPr>${hl("none")}</w:rPr>`)}`)}`,
      });
      expect(await verdictOf("docx", [k()], a4)).toBe("uncertain");
      const a5 = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr>${alt(`<w:rPr>${hl("none")}</w:rPr>`)}</w:rPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], a5)).toBe("uncertain");
    });

    it("F1 uncertain: a wrapped whole style (A6), a math run's rPr, a highlight under w:ins, a style's paragraph-mark rPr", async () => {
      const a6 = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${HIP}${alt(style("paragraph", "HiP", "<w:rPr/>"))}`,
      });
      expect(await verdictOf("docx", [k()], a6)).toBe("uncertain");
      // Any foreign ancestor, not only markup compatibility: a math run's properties.
      const M = "http://schemas.openxmlformats.org/officeDocument/2006/math";
      const math = docx({
        body: `<w:p>${run("key", hl("yellow"))}<m:oMath xmlns:m="${M}"><m:r><w:rPr>${hl("green")}</w:rPr><m:t>x</m:t></m:r></m:oMath></w:p>`,
      });
      expect(await verdictOf("docx", [k()], math)).toBe("uncertain");
      // A WordprocessingML parent the allow-list does not name: `w:del` in a run's rPr holding
      // a highlight, a pStyle under `w:ins` in a pPr.
      const inDel = docx({
        body: runWith(
          `<w:rPr>${hl("yellow")}<w:del w:id="1" w:author="a">${hl("none")}</w:del></w:rPr>`,
        ),
      });
      expect(await verdictOf("docx", [k()], inDel)).toBe("uncertain");
      const inIns = docx({
        body: `<w:p><w:pPr>${hiP}<w:ins w:id="1" w:author="a"><w:pStyle w:val="Normal"/></w:ins></w:pPr>${run("key")}</w:p>`,
        styles: `${NORMAL}${HIP}`,
      });
      expect(await verdictOf("docx", [k()], inIns)).toBe("uncertain");
      // `w:pPr/w:rPr` is a paragraph mark only in a paragraph, not in a style's pPr.
      const styleMark = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:pPr><w:rPr>${hl("none")}</w:rPr></w:pPr><w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], styleMark)).toBe("uncertain");
    });

    it("allow-list uncertain: a foreign ancestor above a run, the defaults' paragraph-mark rPr, tblStylePr in a paragraph style, a style below latentStyles", async () => {
      // A foreign element above a WordprocessingML run, not directly above its rPr: the
      // reader skips the run; the rule looks at every ancestor (an empty run, so no text is
      // left unread). Markup compatibility, and another namespace.
      for (const wrap of [
        (x: string) => alt(x),
        (x: string) => `<zz:wrap xmlns:zz="urn:zz">${x}</zz:wrap>`,
      ]) {
        const saved = docx({
          body: `<w:p>${run("key", hl("yellow"))}${wrap(`<w:r><w:rPr>${hl("none")}</w:rPr></w:r>`)}</w:p>`,
        });
        expect(await verdictOf("docx", [k()], saved)).toBe("uncertain");
      }
      // `w:pPr/w:rPr` under the defaults' pPrDefault is no paragraph mark.
      const defaultsMark = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:rPr>${hl("none")}</w:rPr></w:pPr></w:pPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], defaultsMark)).toBe("uncertain");
      // Conditional formatting in a paragraph style: a run highlight not in the style's own rPr.
      const paraCond = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${style("paragraph", "HiP", `<w:tblStylePr w:type="firstRow"><w:rPr>${hl("none")}</w:rPr></w:tblStylePr><w:rPr>${hl("yellow")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k()], paraCond)).toBe("uncertain");
      // A w:style that is not a child of w:styles (before `HiP`, so no later style differs).
      const nested = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}<w:latentStyles>${style("paragraph", "X", "<w:rPr/>")}</w:latentStyles>${HIP}`,
      });
      expect(await verdictOf("docx", [k()], nested)).toBe("uncertain");
    });

    // LibreOffice applies a table style's run properties to the table's paragraphs, over their
    // paragraph style (probe P9b: white over `HiP`'s yellow); the reader applies none.
    it("uncertain: run highlight or shading in a table style, or its conditional formatting", async () => {
      const table = (pPr: string) =>
        `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/></w:tblPr><w:tblGrid><w:gridCol/></w:tblGrid><w:tr><w:tc>${para(run("key"), pPr)}</w:tc></w:tr></w:tbl>`;
      const white = '<w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>';
      for (const ts of [
        style("table", "TS", `<w:rPr>${white}</w:rPr>`),
        style("table", "TS", `<w:rPr>${hl("none")}</w:rPr>`),
        style(
          "table",
          "TS",
          `<w:tblStylePr w:type="wholeTable"><w:rPr>${white}</w:rPr></w:tblStylePr>`,
        ),
        style(
          "table",
          "TS",
          `<w:tblStylePr w:type="firstRow"><w:rPr>${hl("yellow")}</w:rPr></w:tblStylePr>`,
        ),
        style("numbering", "TS", `<w:rPr>${white}</w:rPr>`),
      ]) {
        const saved = docx({ body: table(hiP), styles: `${NORMAL}${HIP}${ts}` });
        expect(await verdictOf("docx", [k()], saved), ts).toBe("uncertain");
      }
    });

    // Paths LibreOffice 24.2 draws on no run's text, as the reader does not (probes P1 to P4,
    // P6): a paragraph mark, a tracked change's old properties, a content control's.
    it("controls: a paragraph mark's, a tracked change's and a content control's properties are left alone", async () => {
      const mark = docx({
        body: `<w:p><w:pPr><w:rPr>${hl("none")}</w:rPr></w:pPr>${run("key", hl("yellow"))}</w:p>`,
      });
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], mark)).toBe("verified");
      const markOnly = docx({
        body: `<w:p><w:pPr><w:rPr>${hl("yellow")}</w:rPr></w:pPr>${run("key")}</w:p>`,
      });
      expect(await verdictOf("docx", [k()], markOnly)).toBe("refuted");
      const change = docx({
        body: para(
          run(
            "key",
            `${hl("yellow")}<w:rPrChange w:id="1" w:author="a"><w:rPr>${hl("none")}</w:rPr></w:rPrChange>`,
          ),
        ),
      });
      expect(await verdictOf("docx", [k()], change)).toBe("verified");
      const pChange = docx({
        body: `<w:p><w:pPr>${hiP}<w:pPrChange w:id="1" w:author="a"><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:pPrChange></w:pPr>${run("key")}</w:p>`,
        styles: `${NORMAL}${HIP}`,
      });
      expect(await verdictOf("docx", [k()], pChange)).toBe("verified");
      const control = docx({
        body: `<w:p><w:sdt><w:sdtPr><w:rPr>${hl("none")}</w:rPr></w:sdtPr><w:sdtEndPr><w:rPr>${hl("none")}</w:rPr></w:sdtEndPr><w:sdtContent>${run("key", hl("yellow"))}</w:sdtContent></w:sdt></w:p>`,
      });
      expect(await verdictOf("docx", [k()], control)).toBe("verified");
      // A table style with no run highlight or shading, and cell shading, are left alone.
      const plainTs = docx({
        body: `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/></w:tblPr><w:tblGrid><w:gridCol/></w:tblGrid><w:tr><w:tc>${para(run("key", hl("yellow")))}</w:tc></w:tr></w:tbl>`,
        styles: `${NORMAL}${style("table", "TS", '<w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="DDDDDD"/></w:tcPr></w:tblStylePr>')}`,
      });
      expect(await verdictOf("docx", [k()], plainTs)).toBe("verified");
    });

    // Note 1: Word 365 writes `w14:ligatures` in the defaults; LibreOffice keeps it on a
    // docx-to-docx save. A foreign leaf that holds no WordprocessingML property sets nothing.
    it("control: Word-365-like defaults (w14:ligatures) with a yellow run verify; also a w14 leaf in a run", async () => {
      const w365 = docx({
        body: para(run("key", hl("yellow"))),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos"/><w:kern w:val="2"/><w:sz w:val="24"/><w:lang w:val="en-US"/><w14:ligatures xmlns:w14="${W14}" w14:val="standardContextual"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="278" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], w365)).toBe("verified");
      expect(await verdictOf("docx", [k({ color: "FFFF00" })], w365)).toBe("verified");
      const leaf = docx({
        body: para(run("key", `${hl("yellow")}<w14:ligatures xmlns:w14="${W14}" w14:val="none"/>`)),
      });
      expect(await verdictOf("docx", [k()], leaf)).toBe("verified");
      // A0: one rPr, yellow.
      expect(await verdictOf("docx", [k()], docx({ body: para(run("key", hl("yellow"))) }))).toBe(
        "verified",
      );
    });

    // F2: LibreOffice builds styles by name; the reader keys them by id. Each uncertain row
    // draws no yellow in LibreOffice 24.2.
    it("F2 uncertain: two styles of one type and one name, compared without case (N2, N4, N5, N7)", async () => {
      const yellow = `<w:rPr>${hl("yellow")}</w:rPr>`;
      const named = (styles: string) => docx({ body: para(run("key"), hiP), styles });
      const n2 = `${NORMAL}${style("paragraph", "HiP", yellow, "Same")}${style("paragraph", "Plain", "<w:rPr/>", "Same")}`;
      expect(await verdictOf("docx", [k()], named(n2))).toBe("uncertain");
      const n4 = `${style("paragraph", "HiP", yellow, "Normal")}${NORMAL}`;
      expect(await verdictOf("docx", [k()], named(n4))).toBe("uncertain");
      const n5 = `${NORMAL}${style("paragraph", "HiP", yellow, "heading 1")}${style("paragraph", "Plain", "<w:rPr/>", "Heading 1")}`;
      expect(await verdictOf("docx", [k()], named(n5))).toBe("uncertain");
      // N7: a style with no w:name takes its id as its name.
      const n7 = `${NORMAL}<w:style w:type="paragraph" w:styleId="HiP">${yellow}</w:style>${style("paragraph", "Plain", "<w:rPr/>", "HiP")}`;
      // The gate's own answer (ORACLE_UNCERTAIN), not a reader error (round 2: an unnamed
      // style once threw, which also reads as uncertain).
      const r7 = await judge(spec("docx", [k()]), STATE.docx, on("docx", named(n7)));
      expect(r7.verdict).toBe("uncertain");
      expect(r7.reasonCodes).toEqual(["ORACLE_UNCERTAIN"]);
      // A typeless style is a paragraph style; two w:name in one style.
      const typeless = `${NORMAL}<w:style w:styleId="HiP"><w:name w:val="Same"/>${yellow}</w:style>${style("paragraph", "Plain", "<w:rPr/>", "Same")}`;
      expect(await verdictOf("docx", [k()], named(typeless))).toBe("uncertain");
      const twoNames = `${NORMAL}<w:style w:type="paragraph" w:styleId="HiP"><w:name w:val="Other"/><w:name w:val="Same"/>${yellow}</w:style>${style("paragraph", "Plain", "<w:rPr/>", "Same")}`;
      expect(await verdictOf("docx", [k()], named(twoNames))).toBe("uncertain");
    });

    it("F2 controls: N3 and N6 are fail-closed (LibreOffice draws yellow), N8 verifies", async () => {
      const yellow = `<w:rPr>${hl("yellow")}</w:rPr>`;
      const named = (styles: string) => docx({ body: para(run("key"), hiP), styles });
      // N3: N2 swapped; the last of one name is the reader's style, but the rule does not look.
      const n3 = `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", "Same")}${style("paragraph", "HiP", yellow, "Same")}`;
      expect(await verdictOf("docx", [k()], named(n3))).toBe("uncertain");
      // N6: `Same` and `same`, not a built-in name: LibreOffice keeps them apart.
      const n6 = `${NORMAL}${style("paragraph", "HiP", yellow, "Same")}${style("paragraph", "Plain", "<w:rPr/>", "same")}`;
      expect(await verdictOf("docx", [k()], named(n6))).toBe("uncertain");
      // N8: one name in two types (paragraph and character) is two styles.
      const n8 = `${NORMAL}${style("paragraph", "HiP", yellow, "Same")}${style("character", "C", "<w:rPr/>", "Same")}`;
      expect(await verdictOf("docx", [k()], named(n8))).toBe("verified");
      // A style with no w:name and no other style of its id as a name is read.
      const unnamed = `${NORMAL}<w:style w:type="paragraph" w:styleId="HiP">${yellow}</w:style>`;
      expect(await verdictOf("docx", [k()], named(unnamed))).toBe("verified");
    });

    // The name rule on its own: the highlighting style comes last, so no later style may stand
    // in for it (the rule below). LibreOffice 24.2 drew yellow for the first row: fail-closed.
    it("F2 uncertain, the name rule alone: case, a missing name, two names, a typeless style", async () => {
      const yellow = `<w:rPr>${hl("yellow")}</w:rPr>`;
      const named = (styles: string) => docx({ body: para(run("key"), hiP), styles });
      const cased = `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", "Heading 1")}${style("paragraph", "HiP", yellow, "heading 1")}`;
      expect(await verdictOf("docx", [k()], named(cased))).toBe("uncertain");
      const nameless = `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", "HiP")}<w:style w:type="paragraph" w:styleId="HiP">${yellow}</w:style>`;
      expect(await verdictOf("docx", [k()], named(nameless))).toBe("uncertain");
      const twoNames = `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", "Same")}<w:style w:type="paragraph" w:styleId="HiP"><w:name w:val="Other"/><w:name w:val="Same"/>${yellow}</w:style>`;
      expect(await verdictOf("docx", [k()], named(twoNames))).toBe("uncertain");
      const typeless = `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", "Same")}<w:style w:styleId="HiP"><w:name w:val="Same"/>${yellow}</w:style>`;
      expect(await verdictOf("docx", [k()], named(typeless))).toBe("uncertain");
    });

    // Round 2 re-attack: LibreOffice folds `Default Paragraph Style` (its own name for its
    // default paragraph style) into the style Word calls `Normal`, and keeps the later one. No
    // list of names covers this, so a later style of the same type that could show another
    // value makes highlight values unknown, whatever the names (`laterStyleMayDiffer`).
    it("uncertain: a later style of the same type that may stand in for the reader's (any name)", async () => {
      const yellow = `<w:rPr>${hl("yellow")}</w:rPr>`;
      const yellowNormal = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>${yellow}</w:style>`;
      // LibreOffice 24.2 draws no yellow: `Plain` replaced its default paragraph style.
      const dps = docx({
        body: para(run("key")),
        styles: `${yellowNormal}${style("paragraph", "Plain", "<w:rPr/>", "Default Paragraph Style")}`,
      });
      expect(await verdictOf("docx", [k()], dps)).toBe("uncertain");
      // The highlight through basedOn; a later style with no id (the reader skips it).
      const chain = docx({
        body: para(run("key"), '<w:pStyle w:val="Kid"/>'),
        styles: `${NORMAL}${HIP}${style("paragraph", "Kid", '<w:basedOn w:val="HiP"/>')}${style("paragraph", "Plain", "<w:rPr/>", "Other")}`,
      });
      expect(await verdictOf("docx", [k()], chain)).toBe("uncertain");
      const noId = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${HIP}<w:style w:type="paragraph"><w:name w:val="Other"/><w:rPr/></w:style>`,
      });
      expect(await verdictOf("docx", [k()], noId)).toBe("uncertain");
      // The defaults' highlight through a paragraph style that sets none, then a later style
      // that sets none.
      const viaDefaults = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault>${yellow}</w:rPrDefault></w:docDefaults>${NORMAL}${style("paragraph", "Plain", `<w:rPr>${hl("none")}</w:rPr>`, "Other")}`,
      });
      expect(await verdictOf("docx", [k()], viaDefaults)).toBe("uncertain");
      // A character style's shading, then a later character style with none.
      const shd = '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>';
      const chars = docx({
        body: para(run("key", '<w:rStyle w:val="Sh"/>')),
        styles: `${NORMAL}${style("character", "Sh", `<w:rPr>${shd}</w:rPr>`)}${style("character", "Other", "<w:rPr/>")}`,
      });
      expect(await verdictOf("docx", [k()], chars)).toBe("uncertain");
      // A character style that sets nothing, then one that shades white: the paragraph's yellow
      // shows through the first; were they one style, the white would cover it.
      const through = docx({
        body: para(run("key", '<w:rStyle w:val="C"/>'), hiP),
        styles: `${NORMAL}${HIP}${style("character", "C", "<w:rPr/>")}${style("character", "W", '<w:rPr><w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/></w:rPr>')}`,
      });
      expect(await verdictOf("docx", [k()], through)).toBe("uncertain");
    });

    it("controls: earlier styles do not stand in for a later one (LibreOffice keeps the last)", async () => {
      const yellow = `<w:rPr>${hl("yellow")}</w:rPr>`;
      // A plain style before the highlighting one: LibreOffice 24.2 draws yellow (it renamed
      // the second `Footnote (WW)`).
      for (const [plain, hiName] of [
        ["footnote text", "Footnote"],
        ["Plain", "HiP"],
      ]) {
        const saved = docx({
          body: para(run("key"), hiP),
          styles: `${NORMAL}${style("paragraph", "Plain", "<w:rPr/>", plain)}${style("paragraph", "HiP", yellow, hiName)}`,
        });
        expect(await verdictOf("docx", [k({ color: "FFFF00" })], saved), plain).toBe("verified");
      }
      // Later styles that give the same value: still read.
      const same = docx({
        body: para(run("key"), hiP),
        styles: `${NORMAL}${HIP}${style("paragraph", "Kid", '<w:basedOn w:val="HiP"/>')}`,
      });
      expect(await verdictOf("docx", [k()], same)).toBe("verified");
    });

    // F3: the duplicate check runs on each part's root too.
    it("F3 uncertain: two w:docDefaults (X1), two w:rPrDefault (X2, V10)", async () => {
      const x1 = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault></w:docDefaults><w:docDefaults><w:rPrDefault><w:rPr>${hl("none")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], x1)).toBe("uncertain");
      const x2 = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault><w:rPrDefault><w:rPr>${hl("none")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], x2)).toBe("uncertain");
      // Control: one docDefaults with a yellow default verifies (LibreOffice draws it).
      const one = docx({
        body: para(run("key")),
        styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}`,
      });
      expect(await verdictOf("docx", [k()], one)).toBe("verified");
    });

    // Note 3: rules that were right at round 1 but that no test pinned.
    it("note 3 uncertain: duplicates in a header and a footer (V19), a header rStyle (V23), a white character style (V22)", async () => {
      const head = (xml: string, styles?: string) =>
        docx({
          body: para(run("body")),
          sectPr: '<w:headerReference w:type="default" r:id="rIdH1"/>',
          headers: { rIdH1: xml },
          ...(styles ? { styles } : {}),
        });
      const s4 = head(
        `<w:p><w:r><w:rPr>${hl("yellow")}</w:rPr><w:rPr>${hl("none")}</w:rPr><w:t>key</w:t></w:r></w:p>`,
      );
      expect(await verdictOf("docx", [k()], s4)).toBe("uncertain");
      const s5 = docx({
        body: para(run("body")),
        sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
        footers: {
          rIdF1: `<w:p><w:pPr>${hiP}</w:pPr><w:pPr><w:pStyle w:val="Normal"/></w:pPr>${run("key")}</w:p>`,
        },
        styles: `${NORMAL}${HIP}`,
      });
      expect(await verdictOf("docx", [k()], s5)).toBe("uncertain");
      const x3 = head(para(run("key", '<w:rStyle w:val="HiP"/>')), `${NORMAL}${HIP}`);
      expect(await verdictOf("docx", [k()], x3)).toBe("uncertain");
      const x4 = docx({
        body: para(run("key", '<w:rStyle w:val="Wh"/>')),
        styles: `${NORMAL}${style("character", "Wh", `<w:rPr>${hl("white")}</w:rPr>`)}`,
      });
      expect(await verdictOf("docx", [k({ color: "FFFFFF" })], x4)).toBe("uncertain");
    });
  });

  // #1421 round 2 (G1 to G4, O1). Each row is the verdict's, or the round-3 re-attack's, with
  // what LibreOffice 24.2 showed for it (UNO `CharHighlight`/`CharBackColor`, cell text, or the
  // PDF's text for headers).
  describe("#1421 round 2: styles of the other type, Strict, fields, undrawn headers, the order rule", () => {
    const k = (over: object = {}) => check({ text: "key", ...over });
    const both = async (saved: Uint8Array) => [
      await verdictOf("docx", [k()], saved),
      await verdictOf("docx", [k({ color: "FFFF00" })], saved),
    ];
    const yshd = '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>';
    const NORMAL =
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>';
    const style = (type: string, id: string, inner: string, name = id) =>
      `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${name}"/>${inner}</w:style>`;
    const typeless = (id: string, inner: string) =>
      `<w:style w:styleId="${id}"><w:name w:val="${id}"/>${inner}</w:style>`;
    const HIP = style("paragraph", "HiP", `<w:rPr>${hl("yellow")}</w:rPr>`);
    const SHP = style("paragraph", "ShP", `<w:rPr>${yshd}</w:rPr>`);
    const SHC = style("character", "ShC", `<w:rPr>${yshd}</w:rPr>`);
    const rS = (id: string) => `<w:rStyle w:val="${id}"/>`;
    const pS = (id: string) => `<w:pStyle w:val="${id}"/>`;
    const S = 'xmlns:s="http://purl.oclc.org/ooxml/wordprocessingml/main"';
    const tcCheck = { check: "docx.tableCell", table: 1, row: 2, col: "Score", text: "42" };
    /** The Score cell of a Name/Score table holds `cell` (inner XML of `w:tc`). */
    const scores = (cell: string) =>
      docx({
        body: `${para(run("Intro"))}<w:tbl><w:tr>${tc("Name")}${tc("Score")}</w:tr><w:tr>${tc("Ann")}<w:tc>${cell}</w:tc></w:tr></w:tbl>${para(run("End"))}`,
      });

    // G1: LibreOffice applies only a character style through w:rStyle, only a paragraph style
    // through w:pStyle, and drops a parent of another type; it drew no background for C1 to C4.
    it("G1 uncertain: a style of the other type through w:rStyle, w:pStyle or w:basedOn (C1 to C4)", async () => {
      const rows: [string, Uint8Array][] = [
        ["C1", docx({ body: para(run("key", rS("ShP"))), styles: `${NORMAL}${SHP}` })],
        ["C2", docx({ body: para(run("key"), pS("ShC")), styles: `${NORMAL}${SHC}` })],
        [
          "C3",
          docx({
            body: para(run("key", rS("Kc"))),
            styles: `${NORMAL}${SHP}${style("character", "Kc", '<w:basedOn w:val="ShP"/>')}`,
          }),
        ],
        [
          "C4",
          docx({
            body: para(run("key"), pS("Kp")),
            styles: `${NORMAL}${SHC}${style("paragraph", "Kp", '<w:basedOn w:val="ShC"/>')}`,
          }),
        ],
        // A typeless style is a paragraph style, so not one w:rStyle applies.
        [
          "C1t",
          docx({
            body: para(run("key", rS("T"))),
            styles: `${NORMAL}${typeless("T", `<w:rPr>${yshd}</w:rPr>`)}`,
          }),
        ],
        // The highlight twin of C4, through a table style.
        [
          "C4h",
          docx({
            body: para(run("key"), pS("Kp")),
            styles: `${NORMAL}${HIP}${style("paragraph", "Kp", '<w:basedOn w:val="Tb"/>')}${style("table", "Tb", '<w:basedOn w:val="HiP"/>')}`,
          }),
        ],
        // A table style through w:pStyle, under a direct highlight LibreOffice draws: fail-closed.
        [
          "C2tbl",
          docx({
            body: para(run("key", hl("yellow")), pS("Tb")),
            styles: `${NORMAL}${style("table", "Tb", "")}`,
          }),
        ],
      ];
      for (const [name, saved] of rows)
        expect(await both(saved), name).toEqual(["uncertain", "uncertain"]);
    });

    it("G1 controls: each type through its own reference verifies (C0a, C0b, typeless, same-type basedOn)", async () => {
      const rows: [string, Uint8Array][] = [
        ["C0a", docx({ body: para(run("key", rS("ShC"))), styles: `${NORMAL}${SHC}` })],
        ["C0b", docx({ body: para(run("key"), pS("ShP")), styles: `${NORMAL}${SHP}` })],
        [
          "C0c",
          docx({
            body: para(run("key"), pS("ShT")),
            styles: `${NORMAL}${typeless("ShT", `<w:rPr>${yshd}</w:rPr>`)}`,
          }),
        ],
        [
          "C0d",
          docx({
            body: para(run("key", rS("Kc"))),
            styles: `${NORMAL}${SHC}${style("character", "Kc", '<w:basedOn w:val="ShC"/>')}`,
          }),
        ],
        [
          "C4t",
          docx({
            body: para(run("key"), pS("Kp")),
            styles: `${NORMAL}${typeless("ShT", `<w:rPr>${yshd}</w:rPr>`)}${style("paragraph", "Kp", '<w:basedOn w:val="ShT"/>')}`,
          }),
        ],
        // A reference to a style that does not exist is no style of another type.
        [
          "missing",
          docx({
            body: para(run("key", `${rS("Nope")}${hl("yellow")}`), pS("Gone")),
            styles: `${NORMAL}${style("character", "Kc", '<w:basedOn w:val="Absent"/>')}`,
          }),
        ],
      ];
      for (const [name, saved] of rows)
        expect(await both(saved), name).toEqual(["verified", "verified"]);
    });

    // G2: LibreOffice reads Strict WordprocessingML as the main namespace; the reader skips it.
    it("G2 uncertain: a Strict element in the body, the styles, a header and a footer (S1 to S8)", async () => {
      const rows: [string, Uint8Array][] = [
        [
          "S1",
          docx({
            body: `<w:p><w:r><w:rPr>${hl("yellow")}<s:highlight ${S} s:val="none"/></w:rPr><w:t>key</w:t></w:r></w:p>`,
          }),
        ],
        [
          "S2",
          docx({
            body: `<w:p><w:r><w:rPr>${hl("yellow")}</w:rPr><s:rPr ${S}><s:highlight s:val="none"/></s:rPr><w:t>key</w:t></w:r></w:p>`,
          }),
        ],
        [
          "S3",
          docx({
            body: `<w:p><w:pPr>${pS("HiP")}<s:pStyle ${S} s:val="Normal"/></w:pPr>${run("key")}</w:p>`,
            styles: `${NORMAL}${HIP}`,
          }),
        ],
        [
          "S4",
          docx({
            body: para(run("key"), pS("HiP")),
            styles: `${NORMAL}${HIP}<s:style ${S} s:type="paragraph" s:styleId="HiP2"><s:name s:val="HiP"/><s:rPr/></s:style>`,
          }),
        ],
        [
          "S8",
          docx({
            body: para(run("key")),
            styles: `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault></w:docDefaults><s:docDefaults ${S}><s:rPrDefault><s:rPr><s:highlight s:val="none"/></s:rPr></s:rPrDefault></s:docDefaults>${NORMAL}`,
          }),
        ],
        [
          "S5",
          docx({ body: `<w:p>${run("key", hl("yellow"))}<s:r ${S}><s:t> key</s:t></s:r></w:p>` }),
        ],
        [
          "S6",
          docx({
            body: `${para(run("key", hl("yellow")))}<s:p ${S}><s:r><s:t>key</s:t></s:r></s:p>`,
          }),
        ],
        [
          "header",
          docx({
            body: para(run("key", hl("yellow"))),
            sectPr: '<w:headerReference w:type="default" r:id="rIdH1"/>',
            headers: {
              rIdH1: `${para(run("key", hl("yellow")))}<s:p ${S}><s:r><s:t>key</s:t></s:r></s:p>`,
            },
          }),
        ],
        [
          "footer",
          docx({
            body: para(run("key", hl("yellow"))),
            sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
            footers: {
              rIdF1: `<w:p><w:r><w:rPr>${hl("yellow")}<s:highlight ${S} s:val="none"/></w:rPr><w:t>key</w:t></w:r></w:p>`,
            },
          }),
        ],
      ];
      for (const [name, saved] of rows)
        expect(await both(saved), name).toEqual(["uncertain", "uncertain"]);
    });

    // LibreOffice took the first of two attributes it reads as one (S7: `w:val`; S7r: `s:val`),
    // and read a Strict attribute with no transitional twin (S7a yellow, S7s a white style).
    it("G2: a Strict attribute is unknown unless its transitional twin comes first (S7 verifies)", async () => {
      const at = (attrs: string) =>
        docx({
          body: `<w:p><w:r><w:rPr><w:highlight ${attrs}/></w:rPr><w:t>key</w:t></w:r></w:p>`,
        });
      expect(await both(at(`w:val="yellow" ${S} s:val="none"`)), "S7").toEqual([
        "verified",
        "verified",
      ]);
      expect(await both(at(`${S} s:val="none" w:val="yellow"`)), "S7r").toEqual([
        "uncertain",
        "uncertain",
      ]);
      expect(await both(at(`${S} s:val="yellow"`)), "S7a").toEqual(["uncertain", "uncertain"]);
      const s7s = docx({
        body: para(run("key", `<w:rStyle ${S} s:val="Wh"/>`), pS("HiP")),
        styles: `${NORMAL}${HIP}${style("character", "Wh", '<w:rPr><w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/></w:rPr>')}`,
      });
      expect(await both(s7s), "S7s").toEqual(["uncertain", "uncertain"]);
    });

    it("G2 docx.tableCell: a Strict paragraph or attribute in the main part is unplaceable (T2)", async () => {
      const t2 = scores(`${para(run("42"))}<s:p ${S}><s:r><s:t>junk</s:t></s:r></s:p>`);
      expect(await verdictOf("docx", [tcCheck], t2), "T2").toBe("uncertain");
      const attr = scores(
        `<w:tcPr><w:gridSpan ${S} s:val="2" w:val="1"/></w:tcPr>${para(run("42"))}`,
      );
      expect(await verdictOf("docx", [tcCheck], attr), "gridSpan").toBe("uncertain");
      // Controls: the twin after its transitional attribute, and a plain table.
      const twin = scores(
        `<w:tcPr><w:gridSpan w:val="1" ${S} s:val="2"/></w:tcPr>${para(run("42"))}`,
      );
      expect(await verdictOf("docx", [tcCheck], twin), "twin").toBe("verified");
      expect(await verdictOf("docx", [tcCheck], scores(para(run("42")))), "plain").toBe("verified");
    });

    // G3: LibreOffice recomputes many fields on load: PAGE showed `1`, DOCPROPERTY nothing, REF
    // the bookmark's text, MERGEFIELD its name, where the reader read `key`.
    const cfield = (instr: string, result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const simple = (instr: string, result: string) =>
      `<w:fldSimple w:instr=" ${instr} ">${result}</w:fldSimple>`;
    const ykey = run("key", hl("yellow"));

    it("G3 uncertain: an occurrence that overlaps a field's stored result (F1, F3 to F6, F9, F10)", async () => {
      const rows: [string, string][] = [
        ["F3", `<w:p>${cfield("PAGE", ykey)}</w:p>`],
        ["F5", `<w:p>${simple("PAGE", ykey)}</w:p>`],
        ["F1", `<w:p>${simple("DOCPROPERTY Title", ykey)}</w:p>`],
        [
          "F4",
          `<w:p><w:bookmarkStart w:id="0" w:name="bm"/>${run("zz")}<w:bookmarkEnd w:id="0"/></w:p><w:p>${simple("REF bm", ykey)}</w:p>`,
        ],
        ["F6", `<w:p>${simple("MERGEFIELD key", ykey)}</w:p>`],
        // Part of the occurrence in a result; the text repeats, so which `key` is the result's
        // cannot be told (LibreOffice drew `key1`).
        ["F9", `<w:p>${run("ke", hl("yellow"))}${cfield("PAGE", run("y", hl("yellow")))}</w:p>`],
        ["F10", `<w:p>${ykey}${simple("PAGE", ykey)}</w:p>`],
        // The leftmost match would keep the first `key`, which is a field's result.
        [
          "F14",
          `<w:p>${simple("PAGE", ykey)}${run("k")}${simple("PAGE", run("Q"))}${run("ey")}</w:p>`,
        ],
        // The verdict's controls F2 and F7 (an unknown field, QUOTE): LibreOffice kept the
        // stored text, but a result is never judged (fail-closed).
        ["F2", `<w:p>${simple("FOOBAR", ykey)}</w:p>`],
        ["F7", `<w:p>${cfield('QUOTE "key"', ykey)}</w:p>`],
        // A complex field open across paragraphs: the second paragraph is all result.
        [
          "across",
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p><w:p>${ykey}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
        ],
        // A `separate` or an `end` with no field open: which text is a result is not defined.
        ["SEP", `<w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r>${ykey}</w:p>`],
        ["END", `<w:p>${ykey}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`],
      ];
      for (const [name, body] of rows)
        expect(await both(docx({ body })), name).toEqual(["uncertain", "uncertain"]);
    });

    it("G3 controls: text outside a field, in the same paragraph, verifies (F8, F11, F12, F13)", async () => {
      const rows: [string, string][] = [
        ["F8", `<w:p>${ykey}${run(" page ")}${simple("PAGE", run("1"))}</w:p>`],
        ["F11", `<w:p>${cfield("PAGE", "")}${ykey}</w:p>`],
        // A field with no instruction: its text is ordinary text to the reader and LibreOffice.
        [
          "F12",
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${ykey}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
        ],
        ["F13", `<w:p>${cfield("PAGE", run("1"))}${ykey}</w:p>`],
      ];
      for (const [name, body] of rows)
        expect(await both(docx({ body })), name).toEqual(["verified", "verified"]);
    });

    it("G3 docx.tableCell uncertain: a checked cell that holds a field (T1, T5, T6, T4)", async () => {
      const rows: [string, string][] = [
        ["T1", `<w:p>${simple("PAGE", run("42"))}</w:p>`],
        ["T5", `<w:p>${cfield("PAGE", run("42"))}</w:p>`],
        // No stored result: LibreOffice still shows one (`421`).
        ["T6", `<w:p>${run("42")}${simple("PAGE", "")}</w:p>`],
        // The verdict's control T4 (an unknown field): fail-closed.
        ["T4", `<w:p>${simple("FOOBAR", run("42"))}</w:p>`],
      ];
      for (const [name, cell] of rows)
        expect(await verdictOf("docx", [tcCheck], scores(cell)), name).toBe("uncertain");
      // A complex field opened before the table and closed in the cell: the cell's text is
      // the field's result, which the reader does not mark there.
      const open = docx({
        body: `${para(run("Intro"))}<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p><w:tbl><w:tr>${tc("Name")}${tc("Score")}</w:tr><w:tr>${tc("Ann")}<w:tc><w:p>${run("42")}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:tc></w:tr></w:tbl>${para(run("End"))}`,
      });
      expect(await verdictOf("docx", [tcCheck], open), "T8").toBe("uncertain");
    });

    // G4: LibreOffice (and Word) draw a `first` header only with w:titlePg, an `even` one only
    // with w:evenAndOddHeaders, and the gate cannot count pages.
    const withHeader = (
      type: string,
      header: string,
      sect = "",
      extra: { settings?: string; body?: string } = {},
    ) =>
      docx({
        body: extra.body ?? para(run("other")),
        sectPr: `<w:headerReference w:type="${type}" r:id="rIdH1"/>${sect}`,
        headers: { rIdH1: header },
        ...(extra.settings === undefined ? {} : { settings: extra.settings }),
      });
    const yHeader = para(run("key", hl("yellow")));
    const plainHeader = para(run("key"));

    it("G4: a header the document never draws is not counted (HD1, HD2: no occurrence, refuted)", async () => {
      const rows: [string, Uint8Array][] = [
        ["HD1", withHeader("first", yHeader)],
        ["HD1 titlePg off", withHeader("first", yHeader, '<w:titlePg w:val="0"/>')],
        ["HD2", withHeader("even", yHeader)],
        ["HD2 settings", withHeader("even", yHeader, "", { settings: "" })],
        // Section 1's first header, under no titlePg; section 2 has a first header of its own.
        [
          "HD6",
          docx({
            body: `<w:p><w:pPr><w:sectPr><w:headerReference w:type="first" r:id="rIdH1"/></w:sectPr></w:pPr>${run("one")}</w:p>${para(run("two"))}`,
            sectPr: '<w:titlePg/><w:headerReference w:type="first" r:id="rIdH2"/>',
            headers: { rIdH1: yHeader, rIdH2: para(run("x")) },
          }),
        ],
      ];
      for (const [name, saved] of rows)
        expect(await both(saved), name).toEqual(["refuted", "refuted"]);
      // An undrawn plain occurrence does not refute a drawn yellow one.
      const body = para(run("key", hl("yellow")));
      expect(await both(withHeader("first", plainHeader, "", { body })), "HD1p").toEqual([
        "verified",
        "verified",
      ]);
      expect(
        await both(withHeader("even", plainHeader, "", { body, settings: "" })),
        "HD2p",
      ).toEqual(["verified", "verified"]);
    });

    it("G4: a header drawn only on a page that may not exist is not enough to verify", async () => {
      const rows: [string, Uint8Array][] = [
        // LibreOffice drew neither on a one-page document.
        [
          "even, evenAndOdd",
          withHeader("even", yHeader, "", { settings: "<w:evenAndOddHeaders/>" }),
        ],
        ["default, titlePg", withHeader("default", yHeader, "<w:titlePg/>")],
        // Drawn on page 1 here, but the gate cannot tell an odd page from an even one.
        [
          "default, evenAndOdd",
          withHeader("default", yHeader, "", { settings: "<w:evenAndOddHeaders/>" }),
        ],
        // Two titlePg (LibreOffice took the last), two evenAndOddHeaders, either order; a
        // Strict attribute ahead of its twin in the settings.
        ["two titlePg", withHeader("first", yHeader, '<w:titlePg/><w:titlePg w:val="0"/>')],
        [
          "two titlePg, off first",
          withHeader("first", yHeader, '<w:titlePg w:val="0"/><w:titlePg/>'),
        ],
        [
          "two evenAndOdd",
          withHeader("even", yHeader, "", {
            settings: '<w:evenAndOddHeaders/><w:evenAndOddHeaders w:val="0"/>',
          }),
        ],
        [
          "two evenAndOdd, off first",
          withHeader("even", yHeader, "", {
            settings: '<w:evenAndOddHeaders w:val="0"/><w:evenAndOddHeaders/>',
          }),
        ],
        [
          "Strict settings attribute",
          withHeader("even", yHeader, "", {
            settings: `<w:evenAndOddHeaders ${S} s:val="1" w:val="0"/>`,
          }),
        ],
        [
          "first, inherited by section 2",
          docx({
            body: `<w:p><w:pPr><w:sectPr><w:headerReference w:type="first" r:id="rIdH1"/></w:sectPr></w:pPr>${run("one")}</w:p>${para(run("two"))}`,
            sectPr: "<w:titlePg/>",
            headers: { rIdH1: yHeader },
          }),
        ],
        // A reference where the reader does not read it.
        [
          "wrapped reference",
          docx({
            body: para(run("other")),
            sectPr: `<w:headerReference w:type="default" r:id="rIdH1"/><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="w"><w:headerReference w:type="first" r:id="rIdH1"/></mc:Choice></mc:AlternateContent>`,
            headers: { rIdH1: yHeader },
          }),
        ],
      ];
      for (const [name, saved] of rows)
        expect(await both(saved), name).toEqual(["uncertain", "uncertain"]);
      // Two default references: the plain one may be the one drawn.
      const twoRefs = docx({
        body: para(run("key", hl("yellow"))),
        sectPr:
          '<w:headerReference w:type="default" r:id="rIdH1"/><w:headerReference w:type="default" r:id="rIdH2"/>',
        headers: { rIdH1: yHeader, rIdH2: plainHeader },
      });
      expect(await both(twoRefs), "two default refs").toEqual(["uncertain", "uncertain"]);
    });

    it("G4 controls: a default header, and a first header with titlePg, verify", async () => {
      expect(await both(withHeader("default", yHeader)), "default").toEqual([
        "verified",
        "verified",
      ]);
      expect(await both(withHeader("first", yHeader, "<w:titlePg/>")), "first").toEqual([
        "verified",
        "verified",
      ]);
      // A plain occurrence in a drawn header still refutes.
      const body = para(run("key", hl("yellow")));
      expect(await both(withHeader("default", plainHeader, "", { body })), "plain").toEqual([
        "refuted",
        "refuted",
      ]);
      // A w:sectPr inside a table cell is not a section (LibreOffice yellow; CELLSECT).
      const cellSect = docx({
        body: `${para(run("key", hl("yellow")))}<w:tbl><w:tblGrid><w:gridCol/></w:tblGrid><w:tr><w:tc><w:p><w:pPr><w:sectPr/></w:pPr>${run("x")}</w:p></w:tc></w:tr></w:tbl>`,
      });
      expect(await both(cellSect), "CELLSECT").toEqual(["verified", "verified"]);
    });

    // O1: Word 365 writes `Hyperlink` and `Unresolved Mention` (shaded E1DFDD) in any
    // document with a hyperlink. Built to Word 365's usual output (no Word here).
    const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
    const word365 = (keyRun: string, unresolved = true) => {
      const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/><w:kern w:val="2"/><w:sz w:val="24"/><w:lang w:val="en-US"/><w14:ligatures xmlns:w14="${W14}" w14:val="standardContextual"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="278" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:latentStyles w:defLockedState="0" w:count="376"><w:lsdException w:name="Normal" w:uiPriority="0" w:qFormat="1"/><w:lsdException w:name="Unresolved Mention" w:semiHidden="1" w:unhideWhenUsed="1"/></w:latentStyles>${NORMAL}<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:link w:val="Heading1Char"/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:color w:val="0F4761" w:themeColor="accent1"/><w:sz w:val="40"/></w:rPr></w:style><w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/></w:tblPr></w:style><w:style w:type="numbering" w:default="1" w:styleId="NoList"><w:name w:val="No List"/></w:style><w:style w:type="character" w:customStyle="1" w:styleId="Heading1Char"><w:name w:val="Heading 1 Char"/><w:basedOn w:val="DefaultParagraphFont"/><w:link w:val="Heading1"/><w:rPr><w:sz w:val="40"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders></w:tblPr></w:style><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:color w:val="467886" w:themeColor="hyperlink"/><w:u w:val="single"/></w:rPr></w:style>${unresolved ? `<w:style w:type="character" w:styleId="UnresolvedMention"><w:name w:val="Unresolved Mention"/><w:basedOn w:val="DefaultParagraphFont"/><w:semiHidden/><w:rPr><w:color w:val="605E5C"/><w:shd w:val="clear" w:color="auto" w:fill="E1DFDD"/></w:rPr></w:style>` : ""}`;
      const p = (inner: string, pPr = "") =>
        `<w:p xmlns:w14="${W14}" w14:paraId="0A1B2C3D" w14:textId="77777777" w:rsidR="00A1B2C3">${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
      const cell = (t: string) =>
        `<w:tc><w:tcPr><w:tcW w:w="4675" w:type="dxa"/></w:tcPr>${p(`<w:r><w:t>${t}</w:t></w:r>`)}</w:tc>`;
      return docx({
        body: `${p("<w:r><w:t>Report</w:t></w:r>", '<w:pStyle w:val="Heading1"/>')}${p(`<w:r><w:t xml:space="preserve">The </w:t></w:r>${keyRun}<w:proofErr w:type="spellStart"/><w:r><w:t xml:space="preserve"> word, see </w:t></w:r><w:proofErr w:type="spellEnd"/><w:hyperlink r:id="rIdLink" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>the site</w:t></w:r></w:hyperlink>`)}${p("<w:r><w:t>First item</w:t></w:r>", '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')}<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="4675"/><w:gridCol w:w="4675"/></w:tblGrid><w:tr><w:tblPrEx><w:tblCellMar><w:left w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPrEx>${cell("Name")}${cell("Score")}</w:tr><w:tr>${cell("Ann")}${cell("42")}</w:tr></w:tbl>${p('<w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/>')}`,
        styles,
        numbering:
          '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="-"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
        settings:
          '<w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>',
        hyperlinks: { rIdLink: "https://example.com/" },
      });
    };

    it("O1 controls: a Word-365 file with a hyperlink decides a direct highlight or shading (LibreOffice yellow)", async () => {
      const direct = `<w:r><w:rPr>${hl("yellow")}</w:rPr><w:t>key</w:t></w:r>`;
      expect(await both(word365(direct)), "O1").toEqual(["verified", "verified"]);
      expect(await verdictOf("docx", [tcCheck], word365(direct)), "O1 cell").toBe("verified");
      expect(await both(word365(direct, false)), "O2").toEqual(["verified", "verified"]);
      const shaded = `<w:r><w:rPr>${yshd}</w:rPr><w:t>key</w:t></w:r>`;
      expect(await both(word365(shaded)), "O1 shading").toEqual(["verified", "verified"]);
      // O4: a direct yellow `key`; a `Code` paragraph style shaded F2F2F2, then `heading 2`.
      const grey = '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>';
      const o4 = docx({
        body: `${para(run("key", hl("yellow")))}${para(run("code"), pS("Code"))}`,
        styles: `${NORMAL}${style("paragraph", "Code", `<w:pPr>${grey}</w:pPr><w:rPr>${grey}</w:rPr>`)}${style("paragraph", "Heading2", '<w:basedOn w:val="Normal"/>', "heading 2")}`,
      });
      expect(await both(o4), "O4").toEqual(["verified", "verified"]);
      // O5: `Default Paragraph Font`, then a `Verbatim Char` shaded EEEEEE.
      const o5 = docx({
        body: para(run("key", hl("yellow"))),
        styles: `${NORMAL}${style("character", "DefaultParagraphFont", "", "Default Paragraph Font")}${style("character", "VerbatimChar", '<w:rPr><w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/></w:rPr>', "Verbatim Char")}`,
      });
      expect(await both(o5), "O5").toEqual(["verified", "verified"]);
      // A direct highlight in a paragraph whose style a later one may stand in for.
      const o6 = docx({
        body: para(run("key", hl("yellow")), pS("HiP")),
        styles: `${NORMAL}${HIP}${style("paragraph", "Plain", "<w:rPr/>", "Other")}`,
      });
      expect(await both(o6), "O6").toEqual(["verified", "verified"]);
      // O6s: the same with a direct yellow shading (LibreOffice: background FFFF00).
      const o6s = docx({
        body: para(run("key", yshd), pS("ShP")),
        styles: `${NORMAL}${SHP}${style("paragraph", "Plain", "<w:rPr/>", "Other")}`,
      });
      expect(await both(o6s), "O6s").toEqual(["verified", "verified"]);
      // Two default paragraph styles: the reader and LibreOffice take the last one (yellow,
      // nothing later), so the first one's later rival does not matter (DD1).
      const dd = docx({
        body: para(run("key")),
        styles: `<w:style w:type="paragraph" w:default="1" w:styleId="D1"><w:name w:val="D1"/><w:rPr>${hl("yellow")}</w:rPr></w:style>${style("paragraph", "Mid", `<w:rPr>${hl("none")}</w:rPr>`)}<w:style w:type="paragraph" w:default="1" w:styleId="D2"><w:name w:val="D2"/><w:rPr>${hl("yellow")}</w:rPr></w:style>`,
      });
      expect(await both(dd), "DD1").toEqual(["verified", "verified"]);
    });

    it("O1: a style reached through w:basedOn is checked too (LibreOffice yellow, from HiP)", async () => {
      const chain = docx({
        body: para(run("key"), pS("Kid")),
        styles: `${NORMAL}${HIP}${style("paragraph", "Plain", "<w:rPr/>", "Other")}${style("paragraph", "Kid", '<w:basedOn w:val="HiP"/>')}`,
      });
      expect(await both(chain), "CHAIN").toEqual(["uncertain", "uncertain"]);
    });

    it("O1: a run whose value comes from a style a later one may stand in for stays uncertain", async () => {
      // Through the Hyperlink character style (LibreOffice: no background).
      const viaStyle = `<w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>key</w:t></w:r>`;
      expect(await verdictOf("docx", [k()], word365(viaStyle)), "O1n").toBe("uncertain");
      // A paragraph style's highlight under a direct `auto` shading, which sets no value.
      const autoShd = docx({
        body: para(run("key", '<w:shd w:val="clear" w:color="auto" w:fill="auto"/>'), pS("HiP")),
        styles: `${NORMAL}${HIP}${style("paragraph", "Plain", "<w:rPr/>", "Other")}`,
      });
      expect(await both(autoShd), "auto shading").toEqual(["uncertain", "uncertain"]);
      // The defaults' yellow through the default paragraph style, then a later style that sets
      // none: a paragraph with no w:pStyle, and one that names a style that does not exist
      // (the reader applies none; a viewer may apply its default).
      const defaults = `<w:docDefaults><w:rPrDefault><w:rPr>${hl("yellow")}</w:rPr></w:rPrDefault></w:docDefaults>${NORMAL}${style("paragraph", "Plain", `<w:rPr>${hl("none")}</w:rPr>`, "Other")}`;
      for (const pPr of ["", pS("Nope")]) {
        const saved = docx({ body: para(run("key"), pPr), styles: defaults });
        expect(await verdictOf("docx", [k()], saved), pPr || "no pStyle").toBe("uncertain");
      }
    });
  });
});

// ---------------------------------------------------------------------------
// docx.mediaDigest and pptx.mediaDigest
// ---------------------------------------------------------------------------

describe("docx.mediaDigest: the document holds a picture with the given SHA-256", () => {
  const withPic = (bytes: Uint8Array) =>
    docx({
      body: `${para(run("Intro"))}<w:p>${docxPic("rIdImg1")}</w:p>`,
      images: { rIdImg1: { target: "image1.png", bytes } },
    });
  const check = (digest: string) => ({ check: "docx.mediaDigest", sha256: digest });

  it("verified: the picture's bytes hash to the digest", async () => {
    expect(await verdictOf("docx", [check(sha(PNG_A))], withPic(PNG_A))).toBe("verified");
  });

  it("refuted: a different picture, no picture, a digest equal but for its last digit", async () => {
    expect(await verdictOf("docx", [check(sha(PNG_A))], withPic(PNG_B))).toBe("refuted");
    expect(await verdictOf("docx", [check(sha(PNG_A))], DOCX_BYTES)).toBe("refuted");
    const near = sha(PNG_A).slice(0, 63) + (sha(PNG_A).endsWith("0") ? "1" : "0");
    expect(await verdictOf("docx", [check(near)], withPic(PNG_A))).toBe("refuted");
  });

  it("uncertain: a picture the reader cannot hash (no embedded bytes)", async () => {
    const blipless = docx({ body: `<w:p><w:r><w:pict/></w:r></w:p>` });
    expect(await verdictOf("docx", [check(sha(PNG_A))], blipless)).toBe("uncertain");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, an xlsx, a pptx", async () => {
    await expectRefusedInputs("docx", [check(sha(PNG_A))], [XLSX_BYTES, PPTX_BYTES]);
  });

  it("with a sealed seed: the checked picture may be added, another may not", async () => {
    const seal = { [SEED.docx]: docx({ body: para(run("Intro")) }) };
    expect(await verdictOf("docx", [check(sha(PNG_A))], withPic(PNG_A), seal, SEED.docx)).toBe(
      "verified",
    );
    const two = docx({
      body: `${para(run("Intro"))}<w:p>${docxPic("rIdImg1")}${docxPic("rIdImg2")}</w:p>`,
      images: {
        rIdImg1: { target: "image1.png", bytes: PNG_A },
        rIdImg2: { target: "image2.png", bytes: PNG_B },
      },
    });
    expect(await verdictOf("docx", [check(sha(PNG_A))], two, seal, SEED.docx)).toBe("refuted");
  });

  // Round 1 note 11 (V40): a picture in a header or a footer counts.
  it("verified: the picture in a header or a footer", async () => {
    const part = (kind: "headers" | "footers", ref: string, id: string) =>
      docx({
        body: para(run("Intro")),
        sectPr: `<w:${ref} w:type="default" r:id="${id}"/>`,
        [kind]: { [id]: `<w:p>${docxPic("rIdImg1")}</w:p>` },
        partImages: { [id]: { rIdImg1: { target: "image1.png", bytes: PNG_A } } },
      });
    expect(
      await verdictOf("docx", [check(sha(PNG_A))], part("headers", "headerReference", "rIdH1")),
    ).toBe("verified");
    expect(
      await verdictOf("docx", [check(sha(PNG_A))], part("footers", "footerReference", "rIdF1")),
    ).toBe("verified");
  });
});

describe("pptx.mediaDigest: a picture or media part with the given SHA-256, optionally on named slides", () => {
  const title = sp("title", [0, 0, 100, 100], ap([["Slide", ""]]));
  const deck = (pictureOn2: Uint8Array | undefined) =>
    pptx([
      { tree: title },
      pictureOn2
        ? {
            tree: `${title}${pic([10, 10, 50, 50], "rIdImg1")}`,
            images: { rIdImg1: { target: "image1.png", bytes: pictureOn2 } },
          }
        : { tree: title },
    ]);
  const check = (digest: string, slides?: unknown) => ({
    check: "pptx.mediaDigest",
    sha256: digest,
    ...(slides === undefined ? {} : { slides }),
  });

  it("verified: anywhere, on its slide, and a media part", async () => {
    expect(await verdictOf("pptx", [check(sha(PNG_A))], deck(PNG_A))).toBe("verified");
    expect(await verdictOf("pptx", [check(sha(PNG_A), 2)], deck(PNG_A))).toBe("verified");
    const audio = pptx([
      {
        tree: title,
        media: {
          target: "a.mp3",
          type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio",
          bytes: AUDIO,
        },
      },
    ]);
    expect(await verdictOf("pptx", [check(sha(AUDIO))], audio)).toBe("verified");
  });

  it("refuted: another slide, a different picture, none, a near digest", async () => {
    expect(await verdictOf("pptx", [check(sha(PNG_A), 1)], deck(PNG_A))).toBe("refuted");
    expect(await verdictOf("pptx", [check(sha(PNG_A))], deck(PNG_B))).toBe("refuted");
    expect(await verdictOf("pptx", [check(sha(PNG_A))], deck(undefined))).toBe("refuted");
    expect(await verdictOf("pptx", [check(sha(PNG_A), 3)], deck(PNG_A))).toBe("refuted");
    const near = sha(PNG_A).slice(0, 63) + (sha(PNG_A).endsWith("0") ? "1" : "0");
    expect(await verdictOf("pptx", [check(near)], deck(PNG_A))).toBe("refuted");
  });

  it("uncertain: a picture with no embedded bytes", async () => {
    const blipless = pptx([{ tree: `${title}${pic([10, 10, 50, 50])}` }]);
    expect(await verdictOf("pptx", [check(sha(PNG_A))], blipless)).toBe("uncertain");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, a docx, an xlsx", async () => {
    await expectRefusedInputs("pptx", [check(sha(PNG_A))], [DOCX_BYTES, XLSX_BYTES]);
  });

  it("with a sealed seed: the checked picture may be added on its slide; another picture may not", async () => {
    const seal = { [SEED.pptx]: deck(undefined) };
    expect(await verdictOf("pptx", [check(sha(PNG_A), 2)], deck(PNG_A), seal, SEED.pptx)).toBe(
      "verified",
    );
    const two = pptx([
      { tree: title },
      {
        tree: `${title}${pic([10, 10, 50, 50], "rIdImg1")}${pic([60, 10, 50, 50], "rIdImg2")}`,
        images: {
          rIdImg1: { target: "image1.png", bytes: PNG_A },
          rIdImg2: { target: "image2.png", bytes: PNG_B },
        },
      },
    ]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), 2)], two, seal, SEED.pptx)).toBe("refuted");
    // The checked picture on a slide the check does not name: not left out, so refuted.
    const elsewhere = pptx([
      {
        tree: `${title}${pic([10, 10, 50, 50], "rIdImg1")}`,
        images: { rIdImg1: { target: "image1.png", bytes: PNG_A } },
      },
      { tree: title },
    ]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), 2)], elsewhere, seal, SEED.pptx)).toBe(
      "refuted",
    );
    // Verified by the seed diff, but version 3's audit still runs: a shape no check permits.
    const audited = pptx([
      { tree: title },
      {
        tree: `${title}${pic([10, 10, 50, 50], "rIdImg1")}${sp("", [0, 200, 100, 100], "<a:p/>")}`,
        images: { rIdImg1: { target: "image1.png", bytes: PNG_A } },
      },
    ]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), 2)], audited, seal, SEED.pptx)).toBe(
      "uncertain",
    );
  });

  // Round 1 B3 (V10): "only" names the one slide of a one-slide deck, nothing else.
  it('uncertain: slides "only" on a deck of more than one slide', async () => {
    expect(await verdictOf("pptx", [check(sha(PNG_A), "only")], deck(PNG_A))).toBe("uncertain");
    const one = pptx([
      {
        tree: `${title}${pic([10, 10, 50, 50], "rIdImg1")}`,
        images: { rIdImg1: { target: "image1.png", bytes: PNG_A } },
      },
    ]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), "only")], one)).toBe("verified");
  });

  // Round 1 B3 (V37): only media shapes the checked media parts added are left out.
  it("with a sealed seed: a media shape the seed holds may not be removed", async () => {
    const VIDEO = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/video";
    const media = { target: "v.mp4", type: VIDEO, bytes: AUDIO };
    const movie = `<p:pic><p:nvPicPr><p:cNvPr id="4" name="m"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rIdM"/></p:nvPr></p:nvPicPr><p:blipFill/><p:spPr><a:xfrm><a:off x="200" y="200"/><a:ext cx="50" cy="50"/></a:xfrm></p:spPr></p:pic>`;
    const picture = pic([10, 10, 50, 50], "rIdImg1");
    const images = { rIdImg1: { target: "image1.png", bytes: PNG_A } };
    const seal = { [SEED.pptx]: pptx([{ tree: `${title}${movie}`, media }]) };
    const kept = pptx([{ tree: `${title}${movie}${picture}`, media, images }]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), 1)], kept, seal, SEED.pptx)).toBe("verified");
    const removed = pptx([{ tree: `${title}${picture}`, media, images }]);
    expect(await verdictOf("pptx", [check(sha(PNG_A), 1)], removed, seal, SEED.pptx)).toBe(
      "refuted",
    );
  });
});

// ---------------------------------------------------------------------------
// The csv reader
// ---------------------------------------------------------------------------

describe("csv.table: exact header and rows, under the stated delimiter and quoting", () => {
  const table = (over: object = {}) => ({
    check: "csv.table",
    delimiter: ",",
    quoting: "rfc4180",
    header: ["Name", "Score"],
    rows: [
      ["Ann", "42"],
      ["Bo", "7"],
    ],
    ...over,
  });
  const GOOD = enc("Name,Score\nAnn,42\nBo,7\n");

  it("verified: exact rows, CRLF line ends, no final line end, header only, quoted fields", async () => {
    expect(await verdictOf("csv", [table()], GOOD)).toBe("verified");
    expect(await verdictOf("csv", [table()], enc("Name,Score\r\nAnn,42\r\nBo,7\r\n"))).toBe(
      "verified",
    );
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,42\nBo,7"))).toBe("verified");
    const { rows: _rows, ...headerOnly } = table();
    expect(await verdictOf("csv", [headerOnly], GOOD)).toBe("verified");
    expect(await verdictOf("csv", [headerOnly], enc("Name,Score\n"))).toBe("verified");
    const quoted = enc('Name,Score\n"Doe, Ann","4""2"\n');
    expect(await verdictOf("csv", [table({ rows: [["Doe, Ann", '4"2']] })], quoted)).toBe(
      "verified",
    );
    const semi = enc("Name;Score\nAnn;42\nBo;7\n");
    expect(await verdictOf("csv", [table({ delimiter: ";" })], semi)).toBe("verified");
    const tabbed = enc("Name\tScore\nAnn\t42\nBo\t7\n");
    expect(await verdictOf("csv", [table({ delimiter: "\t" })], tabbed)).toBe("verified");
    // With a byte-order mark.
    expect(await verdictOf("csv", [table()], enc("\uFEFFName,Score\nAnn,42\nBo,7\n"))).toBe(
      "verified",
    );
  });

  it("refuted: a wrong row, a missing row, an extra row, rows out of order, a space, header order", async () => {
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,41\nBo,7\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,42\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,42\nBo,7\nCy,1\n"))).toBe(
      "refuted",
    );
    expect(await verdictOf("csv", [table()], enc("Name,Score\nBo,7\nAnn,42\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn, 42\nBo,7\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Score,Name\n42,Ann\n7,Bo\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,42\nBo,7\n\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table({ rows: [] })], GOOD)).toBe("refuted");
  });

  // Round 1 B3 (V14, V19).
  it("refuted: a wrong header with the right rows, a wrong header with no rows, an extra field", async () => {
    const { rows: _rows, ...headerOnly } = table();
    const wrongHeader = enc("Name,Points\nAnn,42\nBo,7\n");
    expect(await verdictOf("csv", [table()], wrongHeader)).toBe("refuted");
    expect(await verdictOf("csv", [headerOnly], wrongHeader)).toBe("refuted");
    expect(await verdictOf("csv", [headerOnly], enc("Name,Score,\nAnn,42,\n"))).toBe("refuted");
    expect(await verdictOf("csv", [headerOnly], enc("Name\nAnn\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn,42,\nBo,7\n"))).toBe("refuted");
    expect(await verdictOf("csv", [table()], enc("Name,Score\nAnn\nBo,7\n"))).toBe("refuted");
  });

  it("refuted: the stated delimiter or quoting differs from the file's", async () => {
    expect(await verdictOf("csv", [table({ delimiter: ";" })], GOOD)).toBe("refuted");
    const quoted = enc('Name,Score\n"Ann",42\n');
    expect(
      await verdictOf("csv", [table({ quoting: "none", rows: [["Ann", "42"]] })], quoted),
    ).toBe("refuted");
  });

  it("uncertain: a record the stated dialect cannot read (truncated in quotes, a stray quote)", async () => {
    expect(await verdictOf("csv", [table()], enc('Name,Score\n"Ann,42\n'))).toBe("uncertain");
    expect(await verdictOf("csv", [table()], enc('Name,Score\nA"nn,42\n'))).toBe("uncertain");
    expect(await verdictOf("csv", [table()], enc('Name,Score\n"Ann"x,42\n'))).toBe("uncertain");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, an xlsx, a docx, non-UTF-8, a NUL, a bare CR", async () => {
    await expectRefusedInputs(
      "csv",
      [table()],
      [
        XLSX_BYTES,
        DOCX_BYTES,
        new Uint8Array([0x4e, 0x61, 0x6d, 0xe9, 0x2c, 0x53, 0x0a]),
        enc("Name,Score\nAnn,4\u00002\n"),
        enc("Name,Score\rAnn,42\r"),
        enc("\uFEFF"),
      ],
    );
  });

  it("uncertain: a file over the read cap is never read", async () => {
    const huge = new Uint8Array(TEXT_MAX_BYTES + 1).fill(0x41);
    const r = await judge(spec("csv", [table()]), STATE.csv, on("csv", huge));
    expect(r.verdict).toBe("uncertain");
    expect(() => readTextDocument(huge)).toThrow(TextError);
  });
});

// ---------------------------------------------------------------------------
// The text reader
// ---------------------------------------------------------------------------

describe("text.equals, text.lineContains, text.lineCount", () => {
  const BODY = enc("Total: 42\nAll done\n");

  it("text.equals: exact content; whitespace and case only when the check says so", async () => {
    const eq = (t: string, over: object = {}) => [{ check: "text.equals", text: t, ...over }];
    expect(await verdictOf("text", eq("Total: 42\nAll done\n"), BODY)).toBe("verified");
    expect(await verdictOf("text", eq("Total: 42\nAll done"), BODY)).toBe("refuted");
    expect(await verdictOf("text", eq("total: 42\nall done\n"), BODY)).toBe("refuted");
    expect(await verdictOf("text", eq("Total:  42\nAll done\n"), BODY)).toBe("refuted");
    expect(
      await verdictOf("text", eq("Total: 42 All done", { collapseWhitespace: true }), BODY),
    ).toBe("verified");
    expect(
      await verdictOf("text", eq("total: 42\nall done\n", { caseInsensitive: true }), BODY),
    ).toBe("verified");
    expect(
      await verdictOf(
        "text",
        eq("Total: 43\nAll done\n", { caseInsensitive: true, collapseWhitespace: true }),
        BODY,
      ),
    ).toBe("refuted");
  });

  it("text.lineContains: some line contains the text, within one line", async () => {
    const has = (t: string, over: object = {}) => [
      { check: "text.lineContains", text: t, ...over },
    ];
    expect(await verdictOf("text", has("al: 4"), BODY)).toBe("verified");
    // A needle across a line end can never hold; since round 1 (note 4) the spec is refused.
    expect(
      osworldInstructionVocabularyFamily.checkSpec({
        reader: "text",
        instructionSha256: SHA0,
        checks: has("42\nAll"),
      }),
    ).toMatch(/text is not valid/);
    expect(await verdictOf("text", has("all done"), BODY)).toBe("refuted");
    expect(await verdictOf("text", has("all done", { caseInsensitive: true }), BODY)).toBe(
      "verified",
    );
    expect(await verdictOf("text", has("Total: 43"), BODY)).toBe("refuted");
  });

  it("text.lineCount: line ends counted; a final line end starts no line", async () => {
    const count = (n: number) => [{ check: "text.lineCount", lines: n }];
    expect(await verdictOf("text", count(2), BODY)).toBe("verified");
    expect(await verdictOf("text", count(2), enc("Total: 42\r\nAll done"))).toBe("verified");
    expect(await verdictOf("text", count(2), enc("Total: 42\nAll done\n\n"))).toBe("refuted");
    expect(await verdictOf("text", count(3), BODY)).toBe("refuted");
  });

  it("uncertain STATE_CORRUPT: garbage, empty, an xlsx, a docx, non-UTF-8, a control character, a bare CR, a truncated UTF-8 sequence", async () => {
    const checks = [{ check: "text.lineCount", lines: 2 }];
    const euro = enc("Total: 42 \u20AC\n");
    await expectRefusedInputs("text", checks, [
      XLSX_BYTES,
      DOCX_BYTES,
      new Uint8Array([0xff, 0xfe, 0x41, 0x00]),
      enc("Total\u0007\n"),
      // Round 2 B4 (O19): DEL, through the gate.
      enc("a\u007Fb\nc\n"),
      enc("Total: 42\rAll done\r"),
      euro.slice(0, euro.length - 2),
    ]);
  });
});

// ---------------------------------------------------------------------------
// The reader functions directly
// ---------------------------------------------------------------------------

describe("text-document.ts: the reader and the CSV parser", () => {
  it("refuses with a code only", () => {
    const code = (b: Uint8Array) => {
      try {
        readTextDocument(b);
        return "read";
      } catch (e) {
        return (e as TextError).code;
      }
    };
    expect(code(EMPTY)).toBe("TEXT_EMPTY");
    expect(code(new Uint8Array([0xc3]))).toBe("TEXT_NOT_UTF8");
    expect(code(enc("a\u0000b"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\rb"))).toBe("TEXT_BARE_CR");
    expect(code(new Uint8Array(TEXT_MAX_BYTES + 1))).toBe("TEXT_TOO_LARGE");
    expect(code(enc("a\r\nb\tc"))).toBe("read");
    // Round 1 note 3: C1 controls (NEL among them) and the Unicode line and paragraph
    // separators, which some tools take for line ends and `textLines` does not.
    expect(code(enc("a\u0085b"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u0080b"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u009Fb"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u2028b"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u2029b"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u00A0b \u20AC"))).toBe("read");
    // Round 2 B4 (O19): DEL, the one control between the C0 and C1 ranges.
    expect(code(enc("a\u007Fb"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a\u001Fb"))).toBe("TEXT_CONTROL_CHARACTER");
    expect(code(enc("a~b"))).toBe("read");
    expect(readTextDocument(enc("\uFEFFabc")).text).toBe("abc");
    expect(readTextDocument(enc("\uFEFF\uFEFFabc")).text).toBe("\uFEFFabc");
  });

  it("splits lines and parses CSV under exactly the stated dialect", () => {
    expect(textLines("a\nb\n")).toEqual(["a", "b"]);
    expect(textLines("a\r\nb")).toEqual(["a", "b"]);
    expect(textLines("a\n\n")).toEqual(["a", ""]);
    expect(textLines("\n")).toEqual([""]);
    const rfc = { delimiter: ",", quoting: "rfc4180" } as const;
    expect(parseCsv('a,"b,c"\n"d\ne",f\n', rfc)).toEqual([
      ["a", "b,c"],
      ["d\ne", "f"],
    ]);
    expect(parseCsv("a,b,\n", rfc)).toEqual([["a", "b", ""]]);
    expect(parseCsv('"a""b"', rfc)).toEqual([['a"b']]);
    expect(parseCsv('"ab', rfc)).toBe("malformed");
    expect(parseCsv('a"b', rfc)).toBe("malformed");
    expect(parseCsv('"a"b', rfc)).toBe("malformed");
    expect(parseCsv('a,"b', { delimiter: ",", quoting: "none" })).toEqual([["a", '"b']]);
    expect(parseCsv("a;b,c", { delimiter: ";", quoting: "rfc4180" })).toEqual([["a", "b,c"]]);
  });
});

// ---------------------------------------------------------------------------
// Spec validation and state files
// ---------------------------------------------------------------------------

describe("version 4's spec rules: the new kinds validate, and refuse what they may not hold", () => {
  const ok = osworldInstructionVocabularyFamily.checkSpec;
  const base = (reader: string, checks: object[]) => ({
    reader,
    instructionSha256: SHA0,
    checks,
  });

  it("every new kind validates on its reader and on no other", () => {
    const samples: Record<string, [string, object]> = {
      "docx.tableCell": ["docx", { table: 1, row: 1, col: "Name", text: "" }],
      "docx.highlight": ["docx", { text: "x", color: "FFFF00" }],
      "docx.mediaDigest": ["docx", { sha256: SHA0 }],
      "pptx.mediaDigest": ["pptx", { sha256: SHA0, slides: [1, 2] }],
      "xlsx.headerRow": ["xlsx-document", { columns: ["A"], row: 2 }],
      "csv.table": ["csv", { delimiter: "|", quoting: "none", header: ["A"], rows: [["1"]] }],
      "text.equals": ["text", { text: "x", caseInsensitive: true, collapseWhitespace: true }],
      "text.lineContains": ["text", { text: "x" }],
      "text.lineCount": ["text", { lines: 1 }],
    };
    expect(Object.keys(samples).sort()).toEqual(Object.keys(VOCABULARY_CHECKS).sort());
    for (const [name, [reader, params]] of Object.entries(samples)) {
      expect(ok(base(reader, [{ check: name, ...params }])), name).toBeUndefined();
      for (const other of ["docx", "pptx", "xlsx-document", "csv", "text"].filter(
        (r) => r !== reader,
      ))
        expect(ok(base(other, [{ check: name, ...params }])), `${name} on ${other}`).toMatch(
          /check, not/,
        );
    }
  });

  it("refuses bad parameters", () => {
    const bad: [string, object][] = [
      ["docx", { check: "docx.tableCell", table: 0, row: 1, col: 1, text: "x" }],
      ["docx", { check: "docx.tableCell", table: { header: "" }, row: 1, col: 1, text: "x" }],
      ["docx", { check: "docx.tableCell", table: { index: 1 }, row: 1, col: 1, text: "x" }],
      ["docx", { check: "docx.tableCell", table: 1, row: 1, col: 1 }],
      ["docx", { check: "docx.highlight", text: "x", color: "ffff00" }],
      ["docx", { check: "docx.highlight", text: "" }],
      ["docx", { check: "docx.mediaDigest", sha256: SHA0.toUpperCase().replace(/0/g, "A") }],
      ["docx", { check: "docx.mediaDigest", sha256: SHA0.slice(1) }],
      ["pptx", { check: "pptx.mediaDigest", sha256: SHA0, slides: 0 }],
      ["xlsx-document", { check: "xlsx.headerRow", columns: [] }],
      ["xlsx-document", { check: "xlsx.headerRow", columns: ["A"], sheet: "S2" }],
      ["csv", { check: "csv.table", delimiter: ":", quoting: "none", header: ["A"] }],
      ["csv", { check: "csv.table", delimiter: ",", quoting: "excel", header: ["A"] }],
      ["csv", { check: "csv.table", delimiter: ",", quoting: "none", header: [] }],
      ["csv", { check: "csv.table", delimiter: ",", quoting: "none", header: ["A"], rows: [[]] }],
      ["text", { check: "text.equals", text: "x", caseInsensitive: false }],
      ["text", { check: "text.lineCount", lines: 0 }],
      // Round 1 note 4: a line holds no line end.
      ["text", { check: "text.lineContains", text: "a\nb" }],
      ["text", { check: "text.lineContains", text: "a\r\nb" }],
      ["text", { check: "text.lineContains", text: "a\rb", collapseWhitespace: true }],
    ];
    for (const [reader, c] of bad) expect(ok(base(reader, [c])), JSON.stringify(c)).toBeDefined();
  });

  it("refuses a seed on csv or text, an unknown reader, a pptx highlight", () => {
    expect(
      ok({
        ...base("csv", [{ check: "text.lineCount", lines: 1 }]),
        seed: "osworld/seed/home/user/a.csv",
      }),
    ).toBeDefined();
    expect(
      ok({
        ...base("text", [{ check: "text.lineCount", lines: 1 }]),
        seed: "osworld/seed/home/user/a.txt",
      }),
    ).toMatch(/seed/);
    expect(ok(base("pdf", [{ check: "text.lineCount", lines: 1 }]))).toMatch(/reader/);
    expect(ok(base("pptx", [{ check: "pptx.highlight", text: "x" }]))).toMatch(/known check/);
  });

  it("names the state files the csv and text readers read", () => {
    const sf = osworldInstructionVocabularyFamily.checkStateFile;
    const csv = base("csv", [
      { check: "csv.table", delimiter: ",", quoting: "none", header: ["A"] },
    ]);
    const txt = base("text", [{ check: "text.lineCount", lines: 1 }]);
    expect(sf?.("osworld/home/user/out.csv", csv)).toBeUndefined();
    expect(sf?.("osworld/home/user/out.txt", txt)).toBeUndefined();
    expect(sf?.("osworld/home/user/out.xlsx", csv)).toBeDefined();
    expect(sf?.("osworld/home/user/out.docx", txt)).toBeDefined();
    expect(sf?.("osworld/cache/out.csv", csv)).toBeDefined();
    expect(sf?.("osworld/home/user/../out.csv", csv)).toBeDefined();
    expect(sf?.("osworld/libreoffice/registrymodifications.xcu", txt)).toBeDefined();
  });

  it("buildRegistry refuses a spec with an invalid new kind", () => {
    const entry: TaskEntry = {
      id: "t1",
      family: "osworld-instruction",
      stateFile: STATE.csv,
      spec: base("csv", [{ check: "csv.table", delimiter: ",", quoting: "rfc4180" }]),
    };
    expect(() => buildRegistry([entry], FAMILIES)).toThrow(/header is required/);
  });

  // Round 2 B4 (O21): an empty needle would match every line.
  it("buildRegistry refuses an empty text.lineContains needle", () => {
    const entry: TaskEntry = {
      id: "t1",
      family: "osworld-instruction",
      stateFile: STATE.text,
      spec: base("text", [{ check: "text.lineContains", text: "" }]),
    };
    expect(() => buildRegistry([entry], FAMILIES)).toThrow(/spec\.checks\[0\]\.text is not valid/);
    expect(ok(base("text", [{ check: "text.lineContains", text: "" }]))).toBeDefined();
    expect(
      ok(base("text", [{ check: "text.lineContains", text: "", collapseWhitespace: true }])),
    ).toBeDefined();
    // Control: a one-character needle is valid.
    expect(ok(base("text", [{ check: "text.lineContains", text: "x" }]))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Version 3's specs keep their outcome, and replies stay codes only
// ---------------------------------------------------------------------------

describe("R1's specs: version 4 hands every one to version 3 unchanged", () => {
  const entries = loadTasksFile(TASKS_JSON).filter((e) => e.family === "osworld-instruction");

  it("every R1 spec is in version 3's vocabulary and decides the same through version 4", () => {
    expect(entries.length).toBe(115);
    // Round 1 note 9: every state against every seed, so the seed diff and the in-place rules
    // run on documents that differ, not only on identical bytes.
    const states: Record<string, Uint8Array[]> = {
      "xlsx-document": [GARBAGE, XLSX_BYTES, xlsxSheet(["Name", "Total"], [["Bo", 7]])],
      docx: [GARBAGE, DOCX_BYTES, docx({ body: para(run("Times New Roman", font("Arial"))) })],
      pptx: [GARBAGE, PPTX_BYTES, pptx([{ tree: sp("title", [0, 0, 90, 90], ap([["U", ""]])) }])],
      "libreoffice-profile": [GARBAGE],
      none: [GARBAGE],
    };
    const outcome = (fn: () => unknown) => {
      try {
        return JSON.stringify(fn());
      } catch (e) {
        return `throws ${(e as Error).name}: ${(e as Error).message}`;
      }
    };
    for (const e of entries) {
      const s = e.spec as VocabularySpec;
      expect(usesV3Vocabulary(s), e.id).toBe(true);
      const all = states[s.reader] ?? [];
      for (const bytes of all)
        for (const seedBytes of s.seed ? all : [undefined]) {
          const ref = `r1/${e.stateFile}`;
          const inputs =
            s.seed && seedBytes ? { states: new Map([[s.seed, seedBytes]]) } : undefined;
          expect(
            outcome(() => osworldInstructionVocabularyFamily.decide(bytes, s, ref, inputs)),
            e.id,
          ).toBe(outcome(() => osworldInstructionFailClosedFamily.decide(bytes, s, ref, inputs)));
        }
    }
  });
});

describe("agent-facing replies are codes only", () => {
  it("a refuted and an uncertain new-kind answer carry code-keyed reasons, never a value", async () => {
    const wrong = scoresDoc([
      ["Name", "Score"],
      ["Ann", "SECRET-41"],
      ["Bo", "7"],
    ]);
    const cell = { check: "docx.tableCell", table: 1, row: 2, col: 2, text: "VALUE-42" };
    const refuted = await judge(spec("docx", [cell]), STATE.docx, on("docx", wrong));
    expect(refuted.verdict).toBe("refuted");
    const corrupt = await judge(
      spec("csv", [{ check: "csv.table", delimiter: ",", quoting: "rfc4180", header: ["VALUE"] }]),
      STATE.csv,
      on("csv", new Uint8Array([0xff, 0x53, 0x45, 0x43])),
    );
    expect(corrupt.reasonCodes).toEqual(["STATE_CORRUPT"]);
    for (const r of [refuted, corrupt]) {
      const text = JSON.stringify(r.reasons);
      expect(text).not.toMatch(/SECRET|VALUE|TEXT_|csv|docx/);
    }
  });

  it("decideVocabulary never verifies on a reader refusal: it throws STATE_CORRUPT", () => {
    expect(() =>
      decideVocabulary(GARBAGE, spec("text", [{ check: "text.lineCount", lines: 1 }])),
    ).toThrow(/not readable by text/);
  });
});
