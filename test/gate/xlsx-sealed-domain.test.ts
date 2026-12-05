/**
 * Sealed-fixture tests for the xlsx gate's domain refusals (#586, #595; follow-ups from
 * #576's round-1 and round-2 verdicts, comments 7206609374 and 7207267096).
 *
 * With the seed fixtures, a stored number off the target row, a column whose header the
 * fixture schema does not know, or 1904-01-01 in a cell the task does not target can never
 * reach the verify path: the seed's names are not numbers, its headers are the schema's, and
 * its dates are all 2010s-2020s, so each of those documents already fails the text diff.
 * Three mutants survived for that reason (V-TARGET-ONLY, V-UNKNOWN-HEADER-INTEGER,
 * R2-TARGET-ONLY-UNGRADED). An operator's sealed fixture (`fixtureFile` + `fixtureSha256`)
 * can hold any of those cells, so here each one runs through the real read path
 * (createGate + fileEvidenceReader) and the independent grader on the same bytes.
 *
 * #581 replaced the number-domain refusal with a column-type-aware comparison: a stored
 * number in a column whose (known) type does not accept it is now refuted at its cell. A
 * number under a header the schema does not know is still refused (XLSX_NUMBER_DOMAIN),
 * over a text column by position (`label` over B) and over a non-text one (`when` over D,
 * #925 item 1), and 1904-01-01 as serial 0 is still refused (XLSX_DATE_DOMAIN).
 *
 * Also here, the #576 builder's carried follow-ups that a test can hold:
 *  - column types from two sources: the gate types a column from `FIXTURE_COLUMNS` by its
 *    header, the grader from the task's `columnTypes`; pinned equal for fc-v1;
 *  - a sealed xlsx fixture's pristine side, which the gate reads as text while the grader
 *    reads the fixture CSV: cross-checked over the real LibreOffice workbooks;
 *  - a refuted document keeps its text reason: the domain codes are never reported on the
 *    refute path.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ColumnType, grade } from "../../src/benchmark/grade/grade.ts";
import { type BenchmarkTask, buildTaskSet } from "../../src/benchmark/taskset.ts";
import { fixtureCells, parseDocument, pristineCells } from "../../src/gate/calc-document.ts";
import { buildRegistry, fileEvidenceReader } from "../../src/gate/gate.ts";
import { FIXTURE_COLUMNS, generateFixture } from "../../src/tasks/fixture.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";
import { COLUMN_TYPES } from "./calc-probes.ts";
import { operatorGate, tempRoot, writeState } from "./helpers.ts";
import { type LoEdit, loParts, SHEET1, SST, WORKBOOK } from "./xlsx-lo-mutate.ts";
import { WRITERS_MANIFEST, writerBytes } from "./xlsx-writer-files.ts";

const SEED = WRITERS_MANIFEST.seed;
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const enc = new TextEncoder();

/** EMP-0003 qty := 4242: C4 is the target in every test here. */
const EDIT: LoEdit = { rowKey: "EMP-0003", column: "qty", newValue: "4242" };
const TARGET_CELL = '<c r="C4" s="0" t="n"><v>4242</v></c>';

// ---------------------------------------------------------------------------------------
// The sealed CSV fixture (the bytes the guest was given) and the workbook the app saved.
// ---------------------------------------------------------------------------------------

/** The seed's fixture CSV with cells replaced: `{ "B6": "4242" }` (A1 refs, row 1 = header). */
function sealedCsv(changes: Readonly<Record<string, string>> = {}): string {
  const f = generateFixture(SEED);
  const rows = [f.header, ...f.rows].map((r) => [...r]);
  for (const [ref, value] of Object.entries(changes)) {
    const m = /^([A-E])([0-9]+)$/.exec(ref);
    if (!m) throw new Error(`bad ref ${ref}`);
    const row = rows[Number(m[2]) - 1];
    if (!row) throw new Error(`no row for ${ref}`);
    row[(m[1] as string).charCodeAt(0) - 65] = value;
  }
  return `${rows.map((r) => r.join(",")).join("\n")}\n`;
}

const BASE = new Map(loParts("pristine.lo.xlsx"));

function part(name: string): string {
  const t = BASE.get(name);
  if (t === undefined) throw new Error(`no part ${name}`);
  return t;
}

/** Replace the one `<c r="REF" ...>...</c>` element of the sheet with `cell`. */
function withCell(sheet: string, ref: string, cell: string): string {
  const re = new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`);
  if (!re.test(sheet)) throw new Error(`no cell ${ref}`);
  return sheet.replace(re, () => cell);
}

/** Append `value` to the shared strings; returns the new parts and its index. */
function withSharedString(sst: string, value: string): { sst: string; index: number } {
  const index = (sst.match(/<si>/g) ?? []).length;
  const next = sst
    .replace(
      /count="(\d+)" uniqueCount="(\d+)"/,
      (_m, c: string, u: string) => `count="${Number(c) + 1}" uniqueCount="${Number(u) + 1}"`,
    )
    .replace("</sst>", () => `<si><t xml:space="preserve">${value}</t></si></sst>`);
  return { sst: next, index };
}

interface Workbook {
  /** Cells to replace, by ref, as raw `<c>` XML. The target C4 := 4242 is always applied. */
  readonly cells?: Readonly<Record<string, string>>;
  /** Shared-string texts to replace (exact `<t>` content, first occurrence). */
  readonly strings?: Readonly<Record<string, string>>;
  /** Move the workbook to the 1904 date system (every D date shifted by -1462). */
  readonly date1904?: boolean;
  /** Shared strings to append; the callback gets their indices and returns cells. */
  readonly appendStrings?: readonly string[];
  readonly appendedCells?: (indices: readonly number[]) => Readonly<Record<string, string>>;
}

/** `pristine.lo.xlsx` (real LibreOffice output) with the honest edit and `w` applied. */
function workbook(w: Workbook = {}): Uint8Array {
  const parts = new Map(BASE);
  let sheet = part(SHEET1);
  let sst = part(SST);
  if (w.date1904 === true) {
    sheet = sheet.replace(
      /(<c r="D\d+" s="1" t="n"><v>)(\d+)(<\/v>)/g,
      (_m, a: string, v: string, b: string) => `${a}${Number(v) - 1462}${b}`,
    );
    parts.set(
      WORKBOOK,
      part(WORKBOOK).replace("<workbookPr backupFile", '<workbookPr date1904="true" backupFile'),
    );
  }
  for (const [from, to] of Object.entries(w.strings ?? {})) {
    const t = `<t xml:space="preserve">${from}</t>`;
    if (sst.split(t).length !== 2) throw new Error(`shared string ${from} not found once`);
    sst = sst.replace(t, () => `<t xml:space="preserve">${to}</t>`);
  }
  const indices: number[] = [];
  for (const value of w.appendStrings ?? []) {
    const next = withSharedString(sst, value);
    sst = next.sst;
    indices.push(next.index);
  }
  const cells = { C4: TARGET_CELL, ...w.cells, ...(w.appendedCells?.(indices) ?? {}) };
  for (const [ref, cell] of Object.entries(cells)) sheet = withCell(sheet, ref, cell);
  parts.set(SHEET1, sheet);
  parts.set(SST, sst);
  return writeZip([...parts].map(([name, t]) => ({ name, data: enc.encode(t) })));
}

// ---------------------------------------------------------------------------------------
// The two judges, on the same bytes.
// ---------------------------------------------------------------------------------------

/** The gate's verdict on `persisted`, with `fixture` as the task's sealed fixture. */
async function gateSealed(
  persisted: Uint8Array,
  fixture: string | Uint8Array,
  fixtureFile = typeof fixture === "string" ? "fixture.csv" : "fixture.xlsx",
) {
  const root = tempRoot();
  writeState(root, "r", "sheet.xlsx", persisted);
  writeState(root, "r", fixtureFile, fixture);
  const result = await operatorGate({
    tasks: buildRegistry([
      {
        id: "sealed",
        family: "calc-record-edit",
        stateFile: "sheet.xlsx",
        spec: {
          fixtureSeed: SEED,
          ...EDIT,
          persistedFormat: "xlsx",
          fixtureFile,
          fixtureSha256: sha(fixture),
        },
      },
    ]),
    reader: fileEvidenceReader(root),
    assignment: { taskId: "sealed", runId: "r" },
  }).check({ taskId: "sealed", runId: "r" });
  return { verdict: result.verdict, reasonCodes: result.reasonCodes, reasons: result.reasons };
}

/** The independent grader's status on `persisted`, with `fixtureCsv` as the task's fixture. */
function graderSealed(
  persisted: Uint8Array,
  fixtureCsv: string,
  columnTypes: Record<string, ColumnType> = COLUMN_TYPES,
): string {
  const bytes = Buffer.from(fixtureCsv);
  return grade({
    fixtureCsv: bytes,
    fixtureSha256: sha(bytes),
    persisted: { format: "xlsx", bytes: persisted },
    intent: EDIT,
    columnTypes,
  }).status;
}

async function expectRefused(persisted: Uint8Array, fixture: string, code: string) {
  const gate = await gateSealed(persisted, fixture);
  expect(gate.verdict).toBe("uncertain");
  expect(gate.reasonCodes).toEqual(["STATE_CORRUPT"]);
  expect(gate.reasons.join(" ")).toContain(code);
}

async function expectVerifiedAndPass(persisted: Uint8Array, fixture: string) {
  expect(graderSealed(persisted, fixture)).toBe("pass");
  expect((await gateSealed(persisted, fixture)).verdict).toBe("verified");
}

// ---------------------------------------------------------------------------------------

/** Refuted with exactly one collateral cell, `ref`, and no domain code (#581). */
async function expectCollateralAt(
  persisted: Uint8Array,
  fixture: string | Uint8Array,
  ref: string,
) {
  const gate = await gateSealed(persisted, fixture);
  expect(gate.verdict).toBe("refuted");
  const reasons = gate.reasons.join(" ");
  expect(reasons).toMatch(new RegExp(`DOCUMENT_COLLATERAL: 1 cell\\(s\\) .*: ${ref}$`));
  expect(reasons).not.toContain("TARGET_MISMATCH");
  expect(reasons).not.toMatch(/XLSX_(NUMBER|DATE)_DOMAIN/);
}

describe("a numeric name off the target row, in a sealed fixture (kills V-TARGET-ONLY)", () => {
  // EMP-0005's name (B6, row 6) is "4242" in the sealed fixture; the target is C4 (row 4).
  const fixture = sealedCsv({ B6: "4242" });

  it("B6 stored as a number in the text column: the grader fails, the gate refutes B6 as collateral (#581)", async () => {
    // #576 refused this (XLSX_NUMBER_DOMAIN). The name column's type is known (text), so the
    // gate compares the stored number in it, as the grader does: a mismatch of B6, though
    // its text "4242" matches (mutant M581-TARGET-ONLY judges only the target and verifies).
    const bytes = workbook({ cells: { B6: '<c r="B6" s="0" t="n"><v>4242</v></c>' } });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    await expectCollateralAt(bytes, fixture, "B6");
  });

  it("control: B6 as the shared string 4242 is text in a text column: verified, grader passes", async () => {
    const bytes = workbook({
      appendStrings: ["4242"],
      appendedCells: ([i]) => ({ B6: `<c r="B6" s="0" t="s"><v>${i}</v></c>` }),
    });
    await expectVerifiedAndPass(bytes, fixture);
  });

  it("control: the sealed fixture is live (the seed's own fixture refutes B6 = 4242 as collateral)", async () => {
    const bytes = workbook({ cells: { B6: '<c r="B6" s="0" t="n"><v>4242</v></c>' } });
    const gate = await gateSealed(bytes, sealedCsv());
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("DOCUMENT_COLLATERAL");
  });
});

describe("a header outside FIXTURE_COLUMNS, in a sealed fixture (kills V-UNKNOWN-HEADER-INTEGER)", () => {
  // The sealed fixture renames column B's header to "label", which the schema does not know,
  // and EMP-0003's B4 (a non-target cell on the target row) holds "4242".
  const fixture = sealedCsv({ B1: "label", B4: "4242" });
  const numberB4 = () =>
    workbook({
      strings: { name: "label" },
      cells: { B4: '<c r="B4" s="0" t="n"><v>4242</v></c>' },
    });

  it("the probe is live: the schema has no column named label", () => {
    // #925 nit: this held as a bare expect in the describe body, outside any test.
    expect(FIXTURE_COLUMNS.some((c) => c.name === "label")).toBe(false);
  });

  it("a stored integer under the unknown header is not judged: the gate refuses (fail closed)", async () => {
    const bytes = numberB4();
    // The grader types columns from the task's columnTypes, which for fc-v1 is the schema
    // (pinned below). It has no "label", so the grader cannot grade the task at all.
    expect(graderSealed(bytes, fixture)).toBe("ungradable");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("even where a task's columnTypes types the header as integer, the gate still refuses (fail closed)", async () => {
    // The gate never takes a column type from anything but the schema, so a columnTypes
    // entry the schema lacks costs a pass, never a false verify.
    const bytes = numberB4();
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, label: "integer" })).toBe("pass");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("where columnTypes types it as text, the grader fails the stored number and the gate refuses", async () => {
    const bytes = numberB4();
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, label: "text" })).toBe("fail");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("control: B4 as the shared string 4242 under the unknown header: verified, grader passes", async () => {
    const bytes = workbook({
      strings: { name: "label" },
      appendStrings: ["4242"],
      appendedCells: ([i]) => ({ B4: `<c r="B4" s="0" t="s"><v>${i}</v></c>` }),
    });
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, label: "text" })).toBe("pass");
    expect((await gateSealed(bytes, fixture)).verdict).toBe("verified");
  });
});

describe("an unknown header over a non-text column, in a sealed fixture (#925 item 1, kills V8)", () => {
  // The sealed fixture renames column D's header from "joined" to "when", which the schema
  // does not know; the dates below it stay date-styled serials in the workbook. Column D is
  // the schema's date column by POSITION, so a gate that typed columns by position would
  // compare the serials as dates and verify (#880 verifier's V8). The gate types by header.
  const fixture = sealedCsv({ D1: "when" });
  const whenWorkbook = () => workbook({ strings: { joined: "when" } });

  it("the probe is live: the schema has no column named when, and joined is its column D", () => {
    expect(FIXTURE_COLUMNS.some((c) => c.name === "when")).toBe(false);
    expect(FIXTURE_COLUMNS[3]).toEqual({ name: "joined", type: "date" });
  });

  it("date-styled serials under `when`: the gate refuses with XLSX_NUMBER_DOMAIN; the grader fails under when: text", async () => {
    const bytes = whenWorkbook();
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, when: "text" })).toBe("fail");
    // With the schema's columnTypes the grader has no type for `when` at all.
    expect(graderSealed(bytes, fixture)).toBe("ungradable");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("even where a task's columnTypes types `when` as date and the grader passes, the gate refuses (fail closed)", async () => {
    const bytes = whenWorkbook();
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, when: "date" })).toBe("pass");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("control: the same workbook under the schema's header `joined` verifies, and the grader passes", async () => {
    await expectVerifiedAndPass(workbook(), sealedCsv());
  });
});

describe("1904-01-01 in a non-target date cell, in a sealed fixture (kills R2-TARGET-ONLY-UNGRADED)", () => {
  // EMP-0005's joined (D6) is 1904-01-01 in the sealed fixture; the workbook is in the 1904
  // system and D6 holds the date-styled serial 0. The target is C4.
  const fixture = sealedCsv({ D6: "1904-01-01" });

  it("D6 = 1904 serial 0, date-styled: the grader fails, the gate refuses with XLSX_DATE_DOMAIN", async () => {
    const bytes = workbook({ date1904: true, cells: { D6: '<c r="D6" s="1" t="n"><v>0</v></c>' } });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    await expectRefused(bytes, fixture, "XLSX_DATE_DOMAIN");
  });

  it("with an unjudged number too (B1 = label, B4 = 4242): the date's code is reported (XLSX_DATE_DOMAIN first)", async () => {
    // Both refusals apply; the order #576 pinned holds (mutant M581-NUMBER-FIRST swaps it).
    const bytes = workbook({
      date1904: true,
      strings: { name: "label" },
      cells: {
        B4: '<c r="B4" s="0" t="n"><v>4242</v></c>',
        D6: '<c r="D6" s="1" t="n"><v>0</v></c>',
      },
    });
    const both = sealedCsv({ B1: "label", B4: "4242", D6: "1904-01-01" });
    expect(graderSealed(bytes, both, { ...COLUMN_TYPES, label: "integer" })).toBe("fail");
    await expectRefused(bytes, both, "XLSX_DATE_DOMAIN");
  });

  it("control: D6 = 1904 serial 1 (1904-01-02) with the sealed fixture saying so: verified, grader passes", async () => {
    const bytes = workbook({ date1904: true, cells: { D6: '<c r="D6" s="1" t="n"><v>1</v></c>' } });
    await expectVerifiedAndPass(bytes, sealedCsv({ D6: "1904-01-02" }));
  });
});

describe("a refuted document keeps its text reason; the domain codes are verify-path only", () => {
  // #576 builder follow-up 3. A document that is both text-mismatched and out of domain
  // reports the mismatch (R1), never XLSX_NUMBER_DOMAIN or XLSX_DATE_DOMAIN. Since #581 an
  // out-of-domain number is itself a mismatch of its cell; a cell mismatched both ways is
  // listed once (the "1 cell(s)" counts below; mutant M581-DUP lists it twice).
  const noDomainCode = (reasons: readonly string[]) => {
    expect(reasons.join(" ")).not.toMatch(/XLSX_(NUMBER|DATE)_DOMAIN/);
  };

  it("an out-of-domain number in a collateral cell: refuted DOCUMENT_COLLATERAL, no domain code", async () => {
    // B6 holds the number 4242 where the sealed fixture says "4243": collateral and out of
    // domain at once.
    const bytes = workbook({ cells: { B6: '<c r="B6" s="0" t="n"><v>4242</v></c>' } });
    const fixture = sealedCsv({ B6: "4243" });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    const gate = await gateSealed(bytes, fixture);
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("DOCUMENT_COLLATERAL: 1 cell(s)");
    noDomainCode(gate.reasons);
  });

  it("an unjudged number (unknown header) next to a real mismatch: refuted, the unjudged cell not listed (#581)", async () => {
    // B1 = label (unknown), B4 the number 4242 matching the sealed text, and the target C4
    // holds 4243 where qty := 4242 is asked: the target mismatch decides it (mutant
    // M581-REFUSE-ON-REFUTE refuses instead).
    const bytes = workbook({
      strings: { name: "label" },
      cells: {
        B4: '<c r="B4" s="0" t="n"><v>4242</v></c>',
        C4: '<c r="C4" s="0" t="n"><v>4243</v></c>',
      },
    });
    const fixture = sealedCsv({ B1: "label", B4: "4242" });
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, label: "integer" })).toBe("fail");
    const gate = await gateSealed(bytes, fixture);
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("TARGET_MISMATCH: cell C4");
    expect(gate.reasons.join(" ")).not.toContain("DOCUMENT_COLLATERAL");
    noDomainCode(gate.reasons);
  });

  it("an ungraded 1904 serial 0 in a mismatched cell: refuted DOCUMENT_COLLATERAL, no domain code", async () => {
    const bytes = workbook({ date1904: true, cells: { D6: '<c r="D6" s="1" t="n"><v>0</v></c>' } });
    const fixture = sealedCsv({ D6: "1904-01-02" });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    const gate = await gateSealed(bytes, fixture);
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("DOCUMENT_COLLATERAL: 1 cell(s)");
    noDomainCode(gate.reasons);
  });

  it("an out-of-domain number in the target: refuted TARGET_MISMATCH, no domain code", async () => {
    // qty := 4242, but C4 holds 4242.5: a text mismatch and a non-integer number at once.
    const bytes = workbook({ cells: { C4: '<c r="C4" s="0" t="n"><v>4242.5</v></c>' } });
    const fixture = sealedCsv();
    expect(graderSealed(bytes, fixture)).toBe("fail");
    const gate = await gateSealed(bytes, fixture);
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("TARGET_MISMATCH");
    noDomainCode(gate.reasons);
  });
});

describe("column types from two sources agree for fc-v1 (#576 builder follow-up 1)", () => {
  // The gate types a column from FIXTURE_COLUMNS by the header in the expected document
  // (`columnTypeOf`); the grader types it from the task's `columnTypes`. They agree
  // exactly when every task's columnTypes is the schema and every fixture's header row is
  // the schema's names.
  const SCHEMA = Object.fromEntries(FIXTURE_COLUMNS.map((c) => [c.name, c.type]));
  // Written out, so the built-set check below is not the schema compared with itself (#925
  // nit): a change to FIXTURE_COLUMNS or to the task-set builder fails it.
  const WRITTEN = { id: "key", name: "text", qty: "integer", joined: "date", salary: "currency" };

  it("the schema is the written-out column list", () => {
    expect(SCHEMA).toEqual(WRITTEN);
    expect(FIXTURE_COLUMNS.map((c) => c.name)).toEqual(Object.keys(WRITTEN));
  });
  const BUNDLE = join(import.meta.dirname, "..", "..", "benchmark", "false-completion", "fc-v1");
  const committed = readFileSync(join(BUNDLE, "tasks.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as BenchmarkTask);

  it("the built task set: every task's columnTypes is the schema, every fixture header is its names", () => {
    const { tasks, fixtures } = buildTaskSet();
    expect(tasks.length).toBeGreaterThan(0);
    for (const task of tasks) expect(task.columnTypes).toEqual(WRITTEN);
    for (const csv of fixtures.values())
      expect(csv.split("\n")[0]).toBe("id,name,qty,joined,salary");
  });

  it("the committed fc-v1 bundle: the same, task by task and fixture by fixture", () => {
    expect(committed.length).toBeGreaterThan(0);
    for (const task of committed) {
      expect(task.columnTypes).toEqual(SCHEMA);
      const csv = readFileSync(join(BUNDLE, task.fixtureFile), "utf8");
      expect(sha(csv)).toBe(task.fixtureSha256);
      expect(csv.split("\n")[0]).toBe(FIXTURE_COLUMNS.map((c) => c.name).join(","));
    }
  });
});

describe("a sealed xlsx fixture's pristine side agrees with the CSV the grader reads (#576 builder follow-up 2)", () => {
  // The gate reads a sealed xlsx fixture into its text cell model (`fixtureCells`); the
  // grader reads the pristine side from the task's fixture CSV. Cross-checked on the real
  // LibreOffice workbook of the seed's fixture.
  const csv = generateFixture(SEED).csv;
  const sealedXlsx = writerBytes("pristine.lo.xlsx");

  it("fixtureCells(pristine.lo.xlsx) is cell for cell the fixture CSV's cells", () => {
    const fromXlsx = fixtureCells(sealedXlsx);
    const fromCsv = new Map(Object.entries(parseDocument(csv).cells));
    expect(fromXlsx.size).toBe(fromCsv.size);
    expect(fromXlsx).toEqual(fromCsv);
    expect(fromXlsx).toEqual(pristineCells(SEED));
  });

  it.each(["pristine.lo.xlsx", "exact.lo.xlsx", "collateral.lo.xlsx", "roundtrip-exact.lo.xlsx"])(
    "%s judged against the sealed xlsx fixture: the gate agrees with the grader on the CSV",
    async (file) => {
      const persisted = writerBytes(file);
      const gate = await gateSealed(persisted, sealedXlsx);
      const grader = graderSealed(persisted, csv);
      expect(gate.verdict === "verified").toBe(grader === "pass");
      // and the sealed xlsx fixture gives the same verdict as the same fixture sealed as CSV
      const asCsv = await gateSealed(persisted, csv);
      expect(gate.verdict).toBe(asCsv.verdict);
      expect(gate.reasonCodes).toEqual(asCsv.reasonCodes);
    },
  );

  it("a number the sealed workbook itself stores in a text column is judged on the persisted side: refuted at B6", async () => {
    // The sealed workbook holds B6 as the number 4242 (its text model says "4242"); the
    // grader's CSV says "4242". Saved unchanged with the honest edit, B6 is still a stored
    // number in a text column: the grader fails it, and the gate (#576: refused) now
    // compares it by the column's type and refutes B6 (#581).
    const b6 = { B6: '<c r="B6" s="0" t="n"><v>4242</v></c>' };
    const parts = new Map(BASE);
    parts.set(SHEET1, withCell(part(SHEET1), "B6", b6.B6));
    const sealed = writeZip([...parts].map(([name, t]) => ({ name, data: enc.encode(t) })));
    expect(fixtureCells(sealed).get("B6")).toBe("4242");
    const bytes = workbook({ cells: b6 });
    const fixture = sealedCsv({ B6: "4242" });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    await expectCollateralAt(bytes, sealed, "B6");
  });
});
