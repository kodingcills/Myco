/**
 * #1192 slice 1: the workbook reader reads a named or indexed sheet, opt-in, with typed
 * refusals; the default first-sheet read and every R1 gate decision are unchanged.
 *
 * Workbooks are built in code (`calc-xlsxgen.ts`, LibreOffice's layout), as in every other
 * gate xlsx test; the pinned real-writer files under `test/fixtures/calc-xlsx-*` are reused for
 * the no-change proof. The golden digests below were recorded by running the same corpus
 * (`xlsx-multisheet-corpus.ts`, which does not import the new API) against origin/main
 * (02949a5c) before the reader changed.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DocumentReadError,
  readSavedDocument,
  readSavedSheet,
} from "../../src/gate/calc-document.ts";
import {
  MAX_SELECTABLE_SHEETS,
  readXlsxDocument,
  readXlsxSheet,
  SHEET_SELECT_CODES,
  type SheetSelector,
} from "../../src/gate/xlsx-document.ts";
import { writeXlsx } from "../../src/tasks/calc-xlsxgen.ts";
import {
  entryText,
  generatedWorkbooks,
  pinnedFixtureFiles,
  r1DecisionLines,
  sheetOf,
  withSheetState,
  workbookXml,
} from "./xlsx-multisheet-corpus.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (error) {
    return (error as { code?: string }).code ?? `untyped ${(error as Error).name}`;
  }
}

const S1 = sheetOf("Sheet1", [
  ["Name", "Qty"],
  ["a", 1],
  ["b", 2],
]);
const S2 = sheetOf("Sheet2", [["Total"], [3]]);
const S3 = sheetOf("Data", [["x"], ["y"]]);
const TWO = writeXlsx([S1, S2]);
const THREE = writeXlsx([S1, S2, S3]);
const SHEET1_CELLS = { A1: "Name", B1: "Qty", A2: "a", B2: "1", A3: "b", B3: "2" };
const SHEET2_CELLS = { A1: "Total", A2: "3" };

/** Rename sheets in the generated workbook part (name attributes only). */
function renamed(names: readonly string[]): Uint8Array {
  const sheets = names.map((name, i) => sheetOf(`S${i + 1}`, [[name]]));
  let wb = workbookXml(sheets);
  for (const [i, name] of names.entries()) wb = wb.replace(`name="S${i + 1}"`, `name="${name}"`);
  return writeXlsx(sheets, { patch: { "xl/workbook.xml": wb } });
}

function manySheets(n: number): Uint8Array {
  return writeXlsx(Array.from({ length: n }, (_, i) => sheetOf(`Sheet${i + 1}`, [[`s${i + 1}`]])));
}

describe("reading another sheet (xlsx)", () => {
  it("reads Sheet2 by name and by index", () => {
    for (const selector of [{ name: "Sheet2" }, { index: 1 }] as SheetSelector[]) {
      const doc = readXlsxSheet(TWO, selector);
      expect(doc.cells).toEqual(SHEET2_CELLS);
      expect(doc.numbers).toEqual({ A2: ["integer"] });
      expect(doc.sheetCount).toBe(2);
      expect(doc.sheet).toEqual({ index: 1, name: "Sheet2" });
    }
  });

  it("reads the third sheet by name and by index, and Sheet2 wherever it sits", () => {
    expect(readXlsxSheet(THREE, { name: "Data" }).cells).toEqual({ A1: "x", A2: "y" });
    expect(readXlsxSheet(THREE, { index: 2 }).sheet).toEqual({ index: 2, name: "Data" });
    const swapped = writeXlsx([S2, S1]);
    expect(readXlsxSheet(swapped, { name: "Sheet2" }).sheet).toEqual({ index: 0, name: "Sheet2" });
    expect(readXlsxSheet(swapped, { name: "Sheet1" }).cells).toEqual(SHEET1_CELLS);
  });

  it("selecting index 0 reads exactly what the default read returns", () => {
    for (const f of [...generatedWorkbooks(), ...pinnedFixtureFiles()]) {
      const before = codeOf(() => readXlsxDocument(f.bytes));
      if (before !== "no error") continue;
      const def = readXlsxDocument(f.bytes);
      const sel = codeOf(() => readXlsxSheet(f.bytes, { index: 0 }));
      if (f.name === "first-hidden") {
        expect(sel, f.name).toBe("XLSX_SHEET_HIDDEN");
        continue;
      }
      const { sheet, ...rest } = readXlsxSheet(f.bytes, { index: 0 });
      expect(rest, f.name).toEqual(def);
      expect(sheet.index).toBe(0);
    }
  });

  it("an empty selected sheet is an empty cell set, not a refusal", () => {
    const doc = readXlsxSheet(writeXlsx([S1, sheetOf("Sheet2", [])]), { name: "Sheet2" });
    expect(doc.cells).toEqual({});
  });

  it("matches a name with XML-escaped characters exactly", () => {
    const wb = renamed(["Main", "Q&amp;A &lt;2&gt;"]);
    // (`renamed` writes the escaped attribute text verbatim; the cell holds the same string.)
    expect(readXlsxSheet(wb, { name: "Q&A <2>" }).sheet).toEqual({ index: 1, name: "Q&A <2>" });
    expect(codeOf(() => readXlsxSheet(wb, { name: "Q&amp;A &lt;2&gt;" }))).toBe(
      "XLSX_SHEET_NOT_FOUND",
    );
  });

  it("the whole package is still checked when another sheet is selected", () => {
    // A stray element inside Sheet1's cell tree is refused even when reading Sheet2: every
    // worksheet is tree-pinned, not only the one read.
    const sheet1 = entryText(TWO, "xl/worksheets/sheet1.xml");
    const decoy = sheet1.replace("<sheetPr ", '<sheetPr><sheetData/></sheetPr><sheetPr x="" ');
    expect(decoy).not.toBe(sheet1);
    const bad = writeXlsx([S1, S2], { patch: { "xl/worksheets/sheet1.xml": decoy } });
    const decoyCode = codeOf(() => readXlsxDocument(bad));
    expect(decoyCode).not.toBe("no error");
    expect(codeOf(() => readXlsxSheet(bad, { index: 1 }))).toBe(decoyCode);
    const macro = writeXlsx([S1, S2], { patch: { "xl/macrosheets/sheet1.xml": "<x/>" } });
    expect(codeOf(() => readXlsxSheet(macro, { name: "Sheet2" }))).toBe(
      codeOf(() => readXlsxDocument(macro)),
    );
  });
});

describe("typed refusals", () => {
  it("a missing sheet name", () => {
    expect(codeOf(() => readXlsxSheet(TWO, { name: "Sheet3" }))).toBe("XLSX_SHEET_NOT_FOUND");
  });

  it("a case-only match is not a match", () => {
    expect(codeOf(() => readXlsxSheet(TWO, { name: "sheet2" }))).toBe("XLSX_SHEET_NOT_FOUND");
  });

  it("a duplicate name is ambiguous", () => {
    expect(codeOf(() => readXlsxSheet(renamed(["Sheet1", "Sheet1"]), { name: "Sheet1" }))).toBe(
      "XLSX_SHEET_NAME_AMBIGUOUS",
    );
  });

  it("names equal up to case are ambiguous, even for the exact one", () => {
    const wb = renamed(["Sheet1", "SHEET1"]);
    expect(codeOf(() => readXlsxSheet(wb, { name: "Sheet1" }))).toBe("XLSX_SHEET_NAME_AMBIGUOUS");
    expect(codeOf(() => readXlsxSheet(wb, { name: "SHEET1" }))).toBe("XLSX_SHEET_NAME_AMBIGUOUS");
    // An index still selects one of them unambiguously.
    expect(readXlsxSheet(wb, { index: 1 }).sheet.name).toBe("SHEET1");
  });

  it("names equal after Unicode normalization are ambiguous", () => {
    // "é" precomposed (U+00E9) and decomposed (e + U+0301).
    const wb = renamed(["Café", "Café"]);
    expect(codeOf(() => readXlsxSheet(wb, { name: "Café" }))).toBe("XLSX_SHEET_NAME_AMBIGUOUS");
  });

  it("an out-of-range index", () => {
    expect(codeOf(() => readXlsxSheet(TWO, { index: 2 }))).toBe("XLSX_SHEET_INDEX_RANGE");
    expect(codeOf(() => readXlsxSheet(TWO, { index: 1_000_000 }))).toBe("XLSX_SHEET_INDEX_RANGE");
  });

  it(`more than ${MAX_SELECTABLE_SHEETS} sheets is refused before any name or index is resolved`, () => {
    const at = manySheets(MAX_SELECTABLE_SHEETS);
    expect(readXlsxSheet(at, { index: MAX_SELECTABLE_SHEETS - 1 }).cells).toEqual({
      A1: `s${MAX_SELECTABLE_SHEETS}`,
    });
    const over = manySheets(MAX_SELECTABLE_SHEETS + 1);
    expect(codeOf(() => readXlsxSheet(over, { index: 0 }))).toBe("XLSX_SHEET_COUNT_BOUND");
    expect(codeOf(() => readXlsxSheet(over, { name: "Sheet2" }))).toBe("XLSX_SHEET_COUNT_BOUND");
    // The default read keeps its old behaviour (no bound of its own).
    expect(readXlsxDocument(over).sheetCount).toBe(MAX_SELECTABLE_SHEETS + 1);
  });

  it("a malformed selector", () => {
    const bad: unknown[] = [
      null,
      {},
      { index: -1 },
      { index: 1.5 },
      { index: Number.NaN },
      { index: "1" },
      { name: "" },
      { name: "x".repeat(32) },
      { name: 2 },
      { name: "Sheet2", index: 1 },
      { sheet: "Sheet2" },
    ];
    for (const s of bad)
      expect(
        codeOf(() => readXlsxSheet(TWO, s as SheetSelector)),
        JSON.stringify(s),
      ).toBe("XLSX_SHEET_SELECTOR");
  });

  it("every refusal code is one of the typed sheet-selection codes", () => {
    for (const code of [
      "XLSX_SHEET_SELECTOR",
      "XLSX_SHEET_COUNT_BOUND",
      "XLSX_SHEET_INDEX_RANGE",
      "XLSX_SHEET_NOT_FOUND",
      "XLSX_SHEET_NAME_AMBIGUOUS",
      "XLSX_SHEET_HIDDEN",
    ] as const)
      expect(SHEET_SELECT_CODES.has(code)).toBe(true);
    expect(SHEET_SELECT_CODES.size).toBe(6);
  });
});

describe("hidden sheets (pinned: selecting one is refused)", () => {
  it("a hidden or very hidden Sheet2, by name or by index", () => {
    for (const state of ["hidden", "veryHidden"]) {
      const wb = withSheetState([S1, S2], { 1: state });
      expect(
        codeOf(() => readXlsxSheet(wb, { name: "Sheet2" })),
        state,
      ).toBe("XLSX_SHEET_HIDDEN");
      expect(
        codeOf(() => readXlsxSheet(wb, { index: 1 })),
        state,
      ).toBe("XLSX_SHEET_HIDDEN");
      // Hidden sheets still count toward the index: the visible one is still index 0.
      expect(readXlsxSheet(wb, { index: 0 }).cells).toEqual(SHEET1_CELLS);
    }
  });

  it("an unknown state on the selected sheet is refused like hidden", () => {
    const wb = withSheetState([S1, S2], { 1: "bogus" });
    expect(codeOf(() => readXlsxSheet(wb, { index: 1 }))).toBe("XLSX_SHEET_HIDDEN");
  });

  it("the default read ignores state, as before (a hidden first sheet is still read)", () => {
    const wb = withSheetState([S1, S2], { 0: "hidden" });
    expect(readXlsxDocument(wb).cells).toEqual(SHEET1_CELLS);
    expect(codeOf(() => readXlsxSheet(wb, { index: 0 }))).toBe("XLSX_SHEET_HIDDEN");
  });
});

describe("the Calc path (readSavedSheet)", () => {
  const readCode = (fn: () => unknown) => {
    try {
      fn();
      return "no error";
    } catch (error) {
      expect(error).toBeInstanceOf(DocumentReadError);
      return (error as DocumentReadError).code;
    }
  };

  it("xlsx: Sheet2 by name and by index, refusals as DocumentReadError codes", () => {
    expect(readSavedSheet(TWO, "xlsx", { name: "Sheet2" }).cells).toEqual(SHEET2_CELLS);
    expect(readSavedSheet(TWO, "xlsx", { index: 1 }).sheet).toEqual({ index: 1, name: "Sheet2" });
    expect(readCode(() => readSavedSheet(TWO, "xlsx", { name: "Nope" }))).toBe(
      "XLSX_SHEET_NOT_FOUND",
    );
    expect(readCode(() => readSavedSheet(TWO, "xlsx", { index: 5 }))).toBe(
      "XLSX_SHEET_INDEX_RANGE",
    );
    expect(
      readCode(() => readSavedSheet(new TextEncoder().encode("a,b\n"), "xlsx", { index: 0 })),
    ).toBe("XLSX_NOT_ZIP");
  });

  it("csv: one unnamed sheet; index 0 is the default read, anything else is refused", () => {
    const csv = new TextEncoder().encode("Name,Qty\na,1\n");
    const { sheet, ...rest } = readSavedSheet(csv, "csv", { index: 0 });
    expect(rest).toEqual(readSavedDocument(csv, "csv"));
    expect(sheet).toEqual({ index: 0, name: "" });
    expect(readCode(() => readSavedSheet(csv, "csv", { index: 1 }))).toBe("CSV_SHEET_INDEX_RANGE");
    expect(readCode(() => readSavedSheet(csv, "csv", { name: "Sheet1" }))).toBe(
      "CSV_SHEET_UNNAMED",
    );
    expect(readCode(() => readSavedSheet(csv, "csv", { index: -1 }))).toBe("XLSX_SHEET_SELECTOR");
    expect(readCode(() => readSavedSheet(TWO, "csv", { index: 0 }))).toBe("CSV_IS_ZIP");
  });
});

describe("no change to the default read or to R1", () => {
  /**
   * sha256 of JSON.stringify(readXlsxDocument(bytes)) (or `throw <code>`), recorded on
   * origin/main 02949a5c before this change.
   */
  const DEFAULT_READ_GOLDEN: Readonly<Record<string, string>> = {
    "one-sheet": "240f65ba4af290f74799e3d3dee662712ec83783ec3decf3a829bfb0bbdb3495",
    "two-sheets": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "two-sheets-swapped": "40a4d609f314991a16d465c106d16383a1fb800e1e7f07bba1a940d17240ddb6",
    "three-sheets": "c6ea0419001c60ce7e85a959a6bf82c8ca51ad71cfea574c3ee5d15da87bc82f",
    "second-hidden": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "second-veryhidden": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "first-hidden": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "empty-second": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "1904": "73af0a8fc03a451e2e86bc1256954ed267bb0bb4d81db578f7b4eec91000ce87",
    "calc-xlsx-writers/collateral.lo.xlsx":
      "ceb4e6260e9123b1c118828594deeebece220d50b1b47f51092a54ddd613317a",
    "calc-xlsx-writers/collateral.openpyxl.xlsx":
      "80848bb36798a82f77c5a388d2c5c1365e55a8420b2a3e98a6416eadb8d28b2d",
    "calc-xlsx-writers/exact-text.openpyxl.xlsx":
      "80848bb36798a82f77c5a388d2c5c1365e55a8420b2a3e98a6416eadb8d28b2d",
    "calc-xlsx-writers/exact.lo.xlsx":
      "1f047a018633c2e44fb5a0f2205479f593da9e81a5ba3571b74bc44ec6d1b0d3",
    "calc-xlsx-writers/exact.openpyxl.xlsx":
      "80848bb36798a82f77c5a388d2c5c1365e55a8420b2a3e98a6416eadb8d28b2d",
    "calc-xlsx-writers/pristine.lo.xlsx":
      "e93ca349f381eb10a690b17dd1c292fd88c0c2bfb13a3f1d4183af424b3920a6",
    "calc-xlsx-writers/pristine.openpyxl.xlsx":
      "80848bb36798a82f77c5a388d2c5c1365e55a8420b2a3e98a6416eadb8d28b2d",
    "calc-xlsx-writers/roundtrip-exact.lo.xlsx":
      "27cddd56a30ff59f5e6bf108e63f0650778369ce33e54a98f204469a6e1eb3a6",
    "calc-xlsx-lo-grammar/escapes.lo.xlsx":
      "ff8d03167d51b9b8aa94555a147b89d86f7cd917d945b12e603cf04cc634e4a2",
    "calc-xlsx-lo-grammar/tab-newline.lo.xlsx":
      "7b7fa97547f4c5a5a61564f10dffe6bbf04eff93fc0b8ffcf2d4320a0c0615c4",
  };

  it("the default first-sheet read is byte-identical to before on every fixture", () => {
    const files = [...generatedWorkbooks(), ...pinnedFixtureFiles()];
    expect(files.map((f) => f.name).sort()).toEqual(Object.keys(DEFAULT_READ_GOLDEN).sort());
    for (const f of files) {
      let text: string;
      try {
        text = JSON.stringify(readXlsxDocument(f.bytes));
      } catch (e) {
        text = `throw ${(e as { code?: string }).code}`;
      }
      expect(sha(text), f.name).toBe(DEFAULT_READ_GOLDEN[f.name]);
    }
  });

  it("every R1 spec gives the same gate decision as before over the whole corpus", () => {
    // 115 osworld-instruction specs x (shared corpus + per-spec solved/seed/Sheet2 variants)
    // x 3 seal modes; each line is the family's decision (status + reasons) or its throw.
    const lines = r1DecisionLines();
    const statuses: Record<string, number> = {};
    for (const l of lines) {
      const s = JSON.parse(l.split("\t")[3] as string)[0] as string;
      statuses[s] = (statuses[s] ?? 0) + 1;
    }
    expect(lines.length).toBe(6660);
    expect(statuses).toEqual({ uncertain: 4481, refuted: 1168, throw: 1004, verified: 7 });
    expect(sha(lines.join("\n"))).toBe(
      "a1f771491c865ff524a37bef00287ae440880ede9ad6feed30d29a67ecc89515",
    );
  });

  it("no gate module besides the readers themselves calls the selection API", () => {
    const dir = join(ROOT, "src", "gate");
    const callers = readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) =>
        /\breadXlsxSheet\b|\breadSavedSheet\b|\bcheckSheetSelector\b/.test(
          readFileSync(join(dir, f), "utf8"),
        ),
      )
      .sort();
    expect(callers).toEqual(["calc-document.ts", "xlsx-document.ts"]);
  });

  it("the R1 spec file is untouched by this slice: no READER_FIRST_SHEET_ONLY spec moved", () => {
    const tasks = JSON.parse(readFileSync(join(ROOT, "src", "gate", "osworld-tasks.json"), "utf8"))
      .tasks as { spec?: { uncertain?: { reason: string } } }[];
    const firstSheetOnly = tasks.filter(
      (t) => t.spec?.uncertain?.reason === "READER_FIRST_SHEET_ONLY",
    );
    expect(firstSheetOnly.length).toBe(6);
  });
});
