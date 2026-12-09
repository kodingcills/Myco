/**
 * #1192 slice 1: the corpus the multi-sheet tests compare "before" and "after" on.
 *
 * Built in code, like every other gate xlsx test (`calc-xlsxgen.ts` writes LibreOffice's
 * layout; `test/fixtures/calc-xlsx-*` hold the few real writer outputs the repo pins). Nothing
 * here imports the multi-sheet API, so the same module ran against origin/main to record the
 * golden digests that `xlsx-multisheet.test.ts` pins.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { OracleOutput } from "../../src/gate/families.ts";
import {
  type InstructionSpec,
  osworldInstructionFamily,
} from "../../src/gate/osworld-instruction.ts";
import { cellKey, writeXlsx, type XlsxCell, type XlsxSheet } from "../../src/tasks/calc-xlsxgen.ts";

const ROOT = join(import.meta.dirname, "..", "..");

export type Row = readonly (string | number | null)[];

export function sheetOf(name: string, rows: readonly Row[]): XlsxSheet {
  const cells = new Map<string, XlsxCell>();
  for (const [r, row] of rows.entries())
    for (const [c, v] of row.entries()) {
      if (v === null) continue;
      cells.set(
        cellKey(r, c),
        typeof v === "string" ? { kind: "text", text: v } : { kind: "number", value: v },
      );
    }
  return { name, cells };
}

/** Rewrite one `<sheet>`'s `state` attribute in the generated workbook part. */
export function withSheetState(
  sheets: readonly XlsxSheet[],
  states: Readonly<Record<number, string>>,
): Uint8Array {
  // The generator writes every sheet as state="visible"; patch the workbook part's text.
  let workbook = workbookXml(sheets);
  for (const [i, state] of Object.entries(states))
    workbook = workbook.replace(
      `sheetId="${Number(i) + 1}" state="visible"`,
      `sheetId="${Number(i) + 1}" state="${state}"`,
    );
  return writeXlsx(sheets, { patch: { "xl/workbook.xml": workbook } });
}

/** The workbook part the generator writes for `sheets` (read back from its own zip). */
export function workbookXml(sheets: readonly XlsxSheet[]): string {
  return entryText(writeXlsx(sheets), "xl/workbook.xml");
}

/** One stored (uncompressed or deflated) entry's text, from a generator-written zip. */
export function entryText(zip: Uint8Array, name: string): string {
  // Minimal central-directory walk: enough for the generator's own archives.
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let i = 0; i < count; i++) {
    const method = view.getUint16(p + 10, true);
    const csize = view.getUint32(p + 20, true);
    const nlen = view.getUint16(p + 28, true);
    const elen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const entry = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen));
    if (entry === name) {
      const lnlen = view.getUint16(local + 26, true);
      const lelen = view.getUint16(local + 28, true);
      const data = zip.subarray(local + 30 + lnlen + lelen, local + 30 + lnlen + lelen + csize);
      if (method === 0) return new TextDecoder().decode(data);
      return new TextDecoder().decode(inflateRawSync(data));
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error(`no entry ${name}`);
}

/** The real writer workbooks the repo already pins (LibreOffice and openpyxl output). */
export function pinnedFixtureFiles(): { name: string; bytes: Uint8Array }[] {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const dir of ["calc-xlsx-writers", "calc-xlsx-lo-grammar"]) {
    const full = join(ROOT, "test", "fixtures", dir);
    for (const file of readdirSync(full).sort())
      if (file.endsWith(".xlsx"))
        out.push({ name: `${dir}/${file}`, bytes: new Uint8Array(readFileSync(join(full, file))) });
  }
  return out;
}

/** Generated workbooks of one to four sheets, with names, orders and states that matter here. */
export function generatedWorkbooks(): { name: string; bytes: Uint8Array }[] {
  const s1 = sheetOf("Sheet1", [
    ["Name", "Qty"],
    ["a", 1],
    ["b", 2],
  ]);
  const s2 = sheetOf("Sheet2", [["Total"], [3]]);
  const s3 = sheetOf("Data", [["x"], ["y"]]);
  return [
    { name: "one-sheet", bytes: writeXlsx([s1]) },
    { name: "two-sheets", bytes: writeXlsx([s1, s2]) },
    { name: "two-sheets-swapped", bytes: writeXlsx([s2, s1]) },
    { name: "three-sheets", bytes: writeXlsx([s1, s2, s3]) },
    { name: "second-hidden", bytes: withSheetState([s1, s2], { 1: "hidden" }) },
    { name: "second-veryhidden", bytes: withSheetState([s1, s2], { 1: "veryHidden" }) },
    { name: "first-hidden", bytes: withSheetState([s1, s2], { 0: "hidden" }) },
    { name: "empty-second", bytes: writeXlsx([s1, sheetOf("Sheet2", [])]) },
    { name: "1904", bytes: writeXlsx([s1, s2], { date1904: true }) },
  ];
}

/**
 * Per R1 xlsx spec (by task id prefix): Sheet1 rows that satisfy its checks, and the same
 * sheet with the result column blank (the "seed"). Hand-written from each check's
 * parameters, not from any evaluator.
 */
const SOLVED: Readonly<Record<string, { solved: Row[]; seed: Row[] }>> = {
  "0bf05a7d": {
    solved: [
      ["Old ID", "New 7 Digit Id"],
      ["123", "0000123"],
      ["45", "0000045"],
    ],
    seed: [
      ["Old ID", "New 7 Digit Id"],
      ["123", null],
      ["45", null],
    ],
  },
  abed40dc: {
    solved: [
      ["Names with duplicates", "Unique Names"],
      ["Ann", "Ann"],
      ["Ann", "Bo"],
      ["Bo", null],
    ],
    seed: [
      ["Names with duplicates", "Unique Names"],
      ["Ann", null],
      ["Ann", null],
      ["Bo", null],
    ],
  },
  "7efeb4b1": {
    solved: [
      ["Seq No.", "Order"],
      ["No. 1", "x"],
      ["No. 2", "y"],
    ],
    seed: [
      ["Seq No.", "Order"],
      [null, "x"],
      [null, "y"],
    ],
  },
  "1e8df695": {
    solved: [
      ["Sales", "COGS", "Profit"],
      [10, 4, 6],
      [20, 5, 15],
    ],
    seed: [
      ["Sales", "COGS"],
      [10, 4],
      [20, 5],
    ],
  },
  eb03d19a: {
    solved: [
      [null, null, null],
      [null, 1, 2, 3, 4, 5],
      [null, 6, 7, 8, 9, 10],
      [null, 11, 12, 13, 14, 15],
      [null, 16, 17, 18, 19, 20],
      [],
      [],
      [null, 1, 6, 11, 16],
      [null, 2, 7, 12, 17],
      [null, 3, 8, 13, 18],
      [null, 4, 9, 14, 19],
      [null, 5, 10, 15, 20],
    ],
    seed: [
      [null, null, null],
      [null, 1, 2, 3, 4, 5],
      [null, 6, 7, 8, 9, 10],
      [null, 11, 12, 13, 14, 15],
      [null, 16, 17, 18, 19, 20],
    ],
  },
  a9f325aa: {
    solved: [
      ["Garbage Movie Titles", "Clean Movie Titles"],
      ["the  matrix ", "The Matrix"],
    ],
    seed: [
      ["Garbage Movie Titles", "Clean Movie Titles"],
      ["the  matrix ", null],
    ],
  },
  "6e99a1ad": {
    solved: [["spent"], ["1.50"], ["2.25"]],
    seed: [["spent"], [1.5], [2.25]],
  },
};

export interface R1Entry {
  readonly id: string;
  readonly stateFile: string;
  readonly spec: InstructionSpec;
}

/** Every osworld-instruction entry of the R1 spec file (#1188), as committed. */
export function r1Entries(): R1Entry[] {
  const parsed = JSON.parse(readFileSync(join(ROOT, "src", "gate", "osworld-tasks.json"), "utf8"));
  return (parsed.tasks as { id: string; family: string; stateFile: string; spec: unknown }[])
    .filter((t) => t.family === "osworld-instruction")
    .map((t) => ({ id: t.id, stateFile: t.stateFile, spec: t.spec as InstructionSpec }));
}

/** A decision as a stable string: status and reasons, or the thrown error's name and message. */
function decisionText(run: () => OracleOutput): string {
  try {
    const out = run();
    return JSON.stringify([out.status, out.reasons]);
  } catch (error) {
    const e = error as Error;
    return JSON.stringify(["throw", e.name, e.message]);
  }
}

/**
 * Every R1 osworld-instruction spec, decided over every workbook of the corpus, with no seal,
 * with the spec's own seed sealed beside it (in place or not), and with the saved bytes sealed
 * as their own seed. One line per (task, workbook, seal mode).
 */
export function r1DecisionLines(): string[] {
  const shared = [...generatedWorkbooks(), ...pinnedFixtureFiles()];
  const lines: string[] = [];
  for (const entry of r1Entries()) {
    const own = SOLVED[entry.id.slice(0, 8)];
    const workbooks = [...shared];
    let seed: Uint8Array = writeXlsx([sheetOf("Sheet1", [["Name"], ["a"]])]);
    if (own) {
      const solved = sheetOf("Sheet1", own.solved);
      const seedSheet = sheetOf("Sheet1", own.seed);
      seed = writeXlsx([seedSheet]);
      const junk = sheetOf("Sheet2", [["junk"], [1]]);
      workbooks.push(
        { name: "own-solved", bytes: writeXlsx([solved]) },
        { name: "own-solved+sheet2", bytes: writeXlsx([solved, junk]) },
        {
          name: "own-result-on-sheet2",
          bytes: writeXlsx([seedSheet, { name: "Sheet2", cells: solved.cells }]),
        },
        { name: "own-solved+hidden2", bytes: withSheetState([solved, junk], { 1: "hidden" }) },
        { name: "own-seed", bytes: seed },
      );
    }
    const ref = `r/${entry.stateFile}`;
    const seedPath = entry.spec.seed;
    for (const wb of workbooks) {
      const modes: [string, Uint8Array | undefined][] = [
        ["none", undefined],
        ["seed", seed],
        ["self", wb.bytes],
      ];
      for (const [mode, sealBytes] of modes) {
        const inputs =
          seedPath === undefined || sealBytes === undefined
            ? undefined
            : { states: new Map([[seedPath, sealBytes]]) };
        const text = decisionText(() =>
          osworldInstructionFamily.decide(wb.bytes, entry.spec, ref, inputs),
        );
        lines.push(`${entry.id}\t${wb.name}\t${mode}\t${text}`);
      }
    }
  }
  return lines;
}
