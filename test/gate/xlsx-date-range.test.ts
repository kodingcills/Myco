/**
 * #961: the lead rulings on value-only comparison and on ambiguous date serials, and the
 * sealed-fixture probes #933's round-1 verifier asked for (N1, N2).
 *
 * Lead ruling 2 (1900 serials up to 60, negative 1904 serials; also answers #925 item 2).
 * LibreOffice and Excel do not agree on the day of these serials (LibreOffice: 1900 serial 1
 * is 1899-12-31 and 60 is 1900-02-28; Excel: 1900-01-01 and the phantom 1900-02-29; negative
 * 1904 serials are days to LibreOffice and none to Excel). So the gate converts none of them
 * to a day: a date-styled cell in those ranges is its raw serial and its workbook's date
 * system, and it matches only exactly that serial in that system (a sealed xlsx fixture's own
 * cell). A mismatch fails closed, `uncertain` XLSX_AMBIGUOUS_DATE_RANGE, never a silent pass.
 * An exact match is still judged by its column's type, and verifies only where the grader
 * can match it: a whole 1900 serial from 1 to 59 in a date column (round-1 verdict
 * 7298671795, D1, probes P1 to P8).
 * Boundaries: 1900 serial 61 and 1904 serial 0 are outside the ranges and keep their rules.
 *
 * Lead ruling 1 (value-only comparison: no). The gate compares a stored number by its text
 * and its column's type, never by value alone. Only an oracle spec could mark a column
 * untyped; none does, and nothing the agent sends can.
 *
 * Every case runs through the real read path (createGate + fileEvidenceReader) on real
 * LibreOffice output (`pristine.lo.xlsx`), with the independent grader on the same bytes
 * where its status is informative.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type ColumnType, grade } from "../../src/benchmark/grade/grade.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { diffSavedDocument, fixtureCells } from "../../src/gate/calc-document.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import { AGENT_REASON_TEXT } from "../../src/gate/reasons.ts";
import {
  ambiguousDateDomain,
  isAmbiguousSerial,
  MARKERS,
  renderNumber,
  serialDay,
} from "../../src/gate/xlsx-document.ts";
import { generateFixture } from "../../src/tasks/fixture.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";
import { COLUMN_TYPES } from "./calc-probes.ts";
import { operatorGate, tempRoot, writeState } from "./helpers.ts";
import { type LoEdit, loParts, SHEET1, SST, STYLES, WORKBOOK } from "./xlsx-lo-mutate.ts";
import { WRITERS_MANIFEST } from "./xlsx-writer-files.ts";

const SEED = WRITERS_MANIFEST.seed;
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const enc = new TextEncoder();
const AMBIGUOUS = "XLSX_AMBIGUOUS_DATE_RANGE";

/** EMP-0003 qty := 4242: C4 is the target in every test here. */
const EDIT: LoEdit = { rowKey: "EMP-0003", column: "qty", newValue: "4242" };
const TARGET_CELL = '<c r="C4" s="0" t="n"><v>4242</v></c>';

/** A date-styled number cell (style 1 is `yyyy-mm-dd` in pristine.lo.xlsx). */
const dateCell = (ref: string, serial: number) => `<c r="${ref}" s="1" t="n"><v>${serial}</v></c>`;

// ---------------------------------------------------------------------------------------
// Workbooks and fixtures
// ---------------------------------------------------------------------------------------

const BASE = new Map(loParts("pristine.lo.xlsx"));

function part(name: string): string {
  const t = BASE.get(name);
  if (t === undefined) throw new Error(`no part ${name}`);
  return t;
}

function withCell(sheet: string, ref: string, cell: string): string {
  const re = new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`);
  if (!re.test(sheet)) throw new Error(`no cell ${ref}`);
  return sheet.replace(re, () => cell);
}

/** A cell style for the built-in `0.00` format (numFmtId 2), appended as style 3. */
function withFixedStyle(styles: string): string {
  const out = styles
    .replace('<cellXfs count="3">', () => '<cellXfs count="4">')
    .replace(
      "</cellXfs>",
      () =>
        '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyFont="false" applyBorder="false" applyAlignment="false" applyProtection="false"><alignment horizontal="general" vertical="bottom" textRotation="0" wrapText="false" indent="0" shrinkToFit="false"/><protection locked="true" hidden="false"/></xf></cellXfs>',
    );
  if (!out.includes('<cellXfs count="4">')) throw new Error("no 0.00 style");
  return out;
}

interface Book {
  /** Cells to replace, by ref, as raw `<c>` XML (applied after any 1904 shift). */
  readonly cells?: Readonly<Record<string, string>>;
  /** Shared-string texts to replace (exact `<t>` content, one occurrence). */
  readonly strings?: Readonly<Record<string, string>>;
  /** Move the workbook to the 1904 date system (every D date shifted by -1462). */
  readonly date1904?: boolean;
  /** Apply the honest edit (C4 := 4242). Default true; a sealed fixture has it false. */
  readonly edited?: boolean;
  /** Add the `0.00` style as style 3. */
  readonly fixedStyle?: boolean;
}

/** `pristine.lo.xlsx` (real LibreOffice output) with `b` applied. */
function book(b: Book = {}): Uint8Array {
  const parts = new Map(BASE);
  let sheet = part(SHEET1);
  let sst = part(SST);
  if (b.date1904 === true) {
    sheet = sheet.replace(
      /(<c r="D\d+" s="1" t="n"><v>)(\d+)(<\/v>)/g,
      (_m, a: string, v: string, z: string) => `${a}${Number(v) - 1462}${z}`,
    );
    parts.set(
      WORKBOOK,
      part(WORKBOOK).replace("<workbookPr backupFile", '<workbookPr date1904="true" backupFile'),
    );
  }
  for (const [from, to] of Object.entries(b.strings ?? {})) {
    const t = `<t xml:space="preserve">${from}</t>`;
    if (sst.split(t).length !== 2) throw new Error(`shared string ${from} not found once`);
    sst = sst.replace(t, () => `<t xml:space="preserve">${to}</t>`);
  }
  if (b.fixedStyle === true) parts.set(STYLES, withFixedStyle(part(STYLES)));
  const cells = { ...(b.edited === false ? {} : { C4: TARGET_CELL }), ...b.cells };
  for (const [ref, cell] of Object.entries(cells)) sheet = withCell(sheet, ref, cell);
  parts.set(SHEET1, sheet);
  parts.set(SST, sst);
  return writeZip([...parts].map(([name, t]) => ({ name, data: enc.encode(t) })));
}

/** A sealed xlsx fixture: the pristine workbook (no edit) with `b` applied. */
const sealedBook = (b: Book = {}) => book({ ...b, edited: false });

/** The seed's fixture CSV with cells replaced: `{ "D6": "1900-02-28" }`. */
function sealedCsv(changes: Readonly<Record<string, string>> = {}): string {
  const f = generateFixture(SEED);
  const rows = [f.header, ...f.rows].map((r) => [...r]);
  for (const [ref, value] of Object.entries(changes)) {
    const m = /^([A-E])([0-9]+)$/.exec(ref);
    const row = m ? rows[Number(m[2]) - 1] : undefined;
    if (!m || !row) throw new Error(`bad ref ${ref}`);
    row[(m[1] as string).charCodeAt(0) - 65] = value;
  }
  return `${rows.map((r) => r.join(",")).join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------
// The two judges
// ---------------------------------------------------------------------------------------

async function gateSealed(persisted: Uint8Array, fixture: string | Uint8Array, request = {}) {
  const fixtureFile = typeof fixture === "string" ? "fixture.csv" : "fixture.xlsx";
  const root = tempRoot();
  writeState(root, "r", "sheet.xlsx", persisted);
  writeState(root, "r", fixtureFile, fixture);
  // The operator's copy (oracle reasons); the agent's is checked to be its projection (H-16).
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
  }).check({ taskId: "sealed", runId: "r", ...request });
  return { verdict: result.verdict, reasonCodes: result.reasonCodes, reasons: result.reasons };
}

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

/** `uncertain` STATE_CORRUPT with `code` in its one reason. */
async function expectRefused(persisted: Uint8Array, fixture: string | Uint8Array, code: string) {
  const gate = await gateSealed(persisted, fixture);
  expect(gate.verdict).toBe("uncertain");
  expect(gate.reasonCodes).toEqual(["STATE_CORRUPT"]);
  expect(gate.reasons).toHaveLength(1);
  expect(gate.reasons[0]).toContain(`(${code})`);
}

async function expectVerified(persisted: Uint8Array, fixture: string | Uint8Array) {
  const gate = await gateSealed(persisted, fixture);
  expect(gate.reasons.join(" ")).not.toContain(AMBIGUOUS);
  expect(gate.verdict).toBe("verified");
}

/** Refuted with exactly one collateral cell, `ref`, and no domain or ambiguity code. */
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
  expect(reasons).not.toMatch(/XLSX_(NUMBER|DATE)_DOMAIN|XLSX_AMBIGUOUS_DATE_RANGE/);
}

// ---------------------------------------------------------------------------------------
// Lead ruling 2: the ranges, as units
// ---------------------------------------------------------------------------------------

describe("lead ruling 2 on #961: which serials are ambiguous", () => {
  const date = { kind: "date" } as const;

  it.each([
    [59, 1900, true],
    [60, 1900, true],
    [61, 1900, false],
    [1, 1900, true],
    [0, 1900, true],
    [-1, 1900, true],
    [60.5, 1900, true],
    [61.5, 1900, false],
    [-1, 1904, true],
    [-0.5, 1904, true],
    [0, 1904, false],
    [0.5, 1904, false],
    [1, 1904, false],
  ] as const)("serial %d in the %d system: ambiguous %s", (serial, system, ambiguous) => {
    expect(isAmbiguousSerial(serial, system)).toBe(ambiguous);
  });

  it("an ambiguous serial renders as its date system and raw serial, never a day or the impossible-date marker", () => {
    expect(renderNumber(59, date, 1900)).toBe(`${MARKERS.ambiguousDate}1900:59`);
    expect(renderNumber(60, date, 1900)).toBe(`${MARKERS.ambiguousDate}1900:60`);
    expect(renderNumber(-1, date, 1904)).toBe(`${MARKERS.ambiguousDate}1904:-1`);
    expect(renderNumber(59.25, date, 1900)).toBe(`${MARKERS.ambiguousDate}1900:59.25`);
    // the boundaries keep their rules: 61 is a day both apps agree on, 1904 serial 0 is
    // 1904-01-01 (refused on the verify path as XLSX_DATE_DOMAIN, below)
    expect(renderNumber(61, date, 1900)).toBe("1900-03-01");
    expect(renderNumber(0, date, 1904)).toBe("1904-01-01");
    // only date-styled numbers: in General, 59 is the number 59
    expect(renderNumber(59, { kind: "general" }, 1900)).toBe("59");
    // serialDay itself is unchanged (it follows the grader, swept in xlsx-value-domain)
    expect(serialDay(59, 1900)).toBe("1900-02-28");
    expect(serialDay(60, 1900)).toBeNull();
  });

  it("a sealed xlsx fixture's ambiguous cell is read the same way: its raw serial and system", () => {
    expect(fixtureCells(sealedBook({ cells: { D6: dateCell("D6", 59) } })).get("D6")).toBe(
      `${MARKERS.ambiguousDate}1900:59`,
    );
  });

  it("diffSavedDocument files an ambiguous difference under `ambiguous`, never as a target or collateral", () => {
    const amb = (s: string) => `${MARKERS.ambiguousDate}${s}`;
    const expected = new Map([
      ["D1", "joined"],
      ["D2", amb("1900:59")],
      ["D3", "1900-02-28"],
      ["D4", amb("1900:60")],
      ["D5", "2024-01-01"],
      ["D6", amb("1900:60")],
    ]);
    const saved = {
      cells: {
        D1: "joined",
        D2: amb("1900:59"),
        D3: amb("1900:59"),
        D4: amb("1904:60"),
        D5: "2024-01-02",
        D6: amb("1900:60"),
      },
      sheetCount: 1,
      // domains as the reader gives them (`ambiguousDateDomain`): the grader has a day for
      // 1900 serial 59, none for 1900 serial 60; D4's marker is written by hand
      numbers: { D2: ["date"], D3: ["date"], D4: [], D5: ["date"], D6: [] } as const,
    };
    // D2 matches exactly, and the grader has a day for it: no difference. D3: a day expected,
    // a raw serial saved. D4: same serial, other system. D5 is an ordinary text mismatch,
    // filed as before. D6 matches exactly, but the grader has no day for serial 60 in a date
    // column: ambiguous, never a match (round-1 verdict 7298671795, D1).
    expect(diffSavedDocument(saved, expected, new Set(["D4"]))).toEqual({
      targets: [],
      collateral: ["D5"],
      unjudged: [],
      // text differences first (target refs, then collateral, as `diffDocument` lists them),
      // then the exact matches the grader has no day for
      ambiguous: ["D4", "D3", "D6"],
    });
  });

  it("ambiguousDateDomain: only a whole 1900 serial from 1 to 59 can stand for a date column", () => {
    expect(ambiguousDateDomain(1, 1900)).toEqual(["date"]);
    expect(ambiguousDateDomain(59, 1900)).toEqual(["date"]);
    for (const [serial, system] of [
      [60, 1900],
      [0, 1900],
      [-1, 1900],
      [59.5, 1900],
      [60.5, 1900],
      [-1, 1904],
      [-0.5, 1904],
    ] as const)
      expect(ambiguousDateDomain(serial, system), `${system}:${serial}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Lead ruling 2: through the gate. D6 (EMP-0005's joined) holds the serial; C4 is the target.
// ---------------------------------------------------------------------------------------

describe("lead ruling 2 on #961: 1900 serial 59 (Excel 1900-02-28, LibreOffice 1900-02-27)", () => {
  const saved = () => book({ cells: { D6: dateCell("D6", 59) } });

  it("matches a sealed xlsx fixture holding serial 59 in the 1900 system exactly: verified", async () => {
    await expectVerified(saved(), sealedBook({ cells: { D6: dateCell("D6", 59) } }));
    // the grader, on the fixture CSV with Excel's day, passes the same bytes
    expect(graderSealed(saved(), sealedCsv({ D6: "1900-02-28" }))).toBe("pass");
  });

  it("against Excel's day as text (1900-02-28) it is never converted: fails closed, though the grader passes", async () => {
    // Until #961 the gate converted serial 59 to 1900-02-28 and verified this.
    expect(graderSealed(saved(), sealedCsv({ D6: "1900-02-28" }))).toBe("pass");
    await expectRefused(saved(), sealedCsv({ D6: "1900-02-28" }), AMBIGUOUS);
  });

  it("against LibreOffice's day as text (1900-02-27): fails closed", async () => {
    await expectRefused(saved(), sealedCsv({ D6: "1900-02-27" }), AMBIGUOUS);
  });

  it("against another raw serial (58) in the sealed xlsx fixture: fails closed", async () => {
    await expectRefused(saved(), sealedBook({ cells: { D6: dateCell("D6", 58) } }), AMBIGUOUS);
  });

  it("against serial 59 in a 1904-system fixture (a plain day there, 1904-03-01): fails closed", async () => {
    const fixture = sealedBook({ date1904: true, cells: { D6: dateCell("D6", 59) } });
    await expectRefused(saved(), fixture, AMBIGUOUS);
  });

  it("the other way round: a sealed fixture's serial 59 against a saved plain day (serial 61): fails closed", async () => {
    // The ambiguous side is the expected one; the saved cell is an ordinary day.
    const bytes = book({ cells: { D6: dateCell("D6", 61) } });
    await expectRefused(bytes, sealedBook({ cells: { D6: dateCell("D6", 59) } }), AMBIGUOUS);
  });
});

describe("lead ruling 2 on #961: 1900 serial 60 (the phantom 1900-02-29) is never converted", () => {
  const saved = () => book({ cells: { D6: dateCell("D6", 60) } });

  it("matches a sealed xlsx fixture holding serial 60 in the 1900 system exactly: still fails closed, as the grader fails it (P1)", async () => {
    // Round 1 verified this (verdict 7298671795, D1, P1); the grader has no day for serial 60.
    for (const csv of ["1900-02-29", "1900-02-28", "60"])
      expect(graderSealed(saved(), sealedCsv({ D6: csv })), csv).toBe("fail");
    await expectRefused(saved(), sealedBook({ cells: { D6: dateCell("D6", 60) } }), AMBIGUOUS);
  });

  it("against Excel's phantom day as text (1900-02-29): fails closed, never refuted as no day", async () => {
    // Until #961: the impossible-date marker, refuted DOCUMENT_COLLATERAL D6.
    expect(graderSealed(saved(), sealedCsv({ D6: "1900-02-29" }))).toBe("fail");
    await expectRefused(saved(), sealedCsv({ D6: "1900-02-29" }), AMBIGUOUS);
  });

  it("against LibreOffice's day as text (1900-02-28): fails closed", async () => {
    await expectRefused(saved(), sealedCsv({ D6: "1900-02-28" }), AMBIGUOUS);
  });

  it("against serial 59 in the sealed xlsx fixture: fails closed", async () => {
    await expectRefused(saved(), sealedBook({ cells: { D6: dateCell("D6", 59) } }), AMBIGUOUS);
  });

  it("against serial 0 in the sealed xlsx fixture (once both 'no day', so equal): fails closed", async () => {
    // Until #961 both serials rendered the one impossible-date marker, so this verified.
    await expectRefused(saved(), sealedBook({ cells: { D6: dateCell("D6", 0) } }), AMBIGUOUS);
  });
});

describe("lead ruling 2 on #961: 1900 serial 61 is outside the range, compared as a day", () => {
  const saved = () => book({ cells: { D6: dateCell("D6", 61) } });

  it("against 1900-03-01 as text: verified, and the grader passes", async () => {
    expect(graderSealed(saved(), sealedCsv({ D6: "1900-03-01" }))).toBe("pass");
    await expectVerified(saved(), sealedCsv({ D6: "1900-03-01" }));
  });

  it("against another day (1900-03-02): refuted at D6, no ambiguity code", async () => {
    expect(graderSealed(saved(), sealedCsv({ D6: "1900-03-02" }))).toBe("fail");
    await expectCollateralAt(saved(), sealedCsv({ D6: "1900-03-02" }), "D6");
  });

  it("against serial 61 in a sealed xlsx fixture: verified", async () => {
    await expectVerified(saved(), sealedBook({ cells: { D6: dateCell("D6", 61) } }));
  });
});

describe("lead ruling 2 on #961: 1904 serial -1 (LibreOffice 1903-12-31, no day in Excel)", () => {
  const saved = () => book({ date1904: true, cells: { D6: dateCell("D6", -1) } });

  it("matches a sealed xlsx fixture holding serial -1 in the 1904 system exactly: still fails closed, as the grader fails it (P2)", async () => {
    // Round 1 verified this (verdict 7298671795, D1, P2); the grader has no negative 1904 day.
    for (const csv of ["1903-12-31", "-1"])
      expect(graderSealed(saved(), sealedCsv({ D6: csv })), csv).toBe("fail");
    await expectRefused(
      saved(),
      sealedBook({ date1904: true, cells: { D6: dateCell("D6", -1) } }),
      AMBIGUOUS,
    );
  });

  it("against LibreOffice's day as text (1903-12-31): fails closed, never refuted as no day", async () => {
    // Until #961: the impossible-date marker, refuted DOCUMENT_COLLATERAL D6.
    expect(graderSealed(saved(), sealedCsv({ D6: "1903-12-31" }))).toBe("fail");
    await expectRefused(saved(), sealedCsv({ D6: "1903-12-31" }), AMBIGUOUS);
  });

  it("against serial -2 in the sealed xlsx fixture: fails closed", async () => {
    const fixture = sealedBook({ date1904: true, cells: { D6: dateCell("D6", -2) } });
    await expectRefused(saved(), fixture, AMBIGUOUS);
  });

  it("against serial -1 in a 1900-system fixture: fails closed", async () => {
    await expectRefused(saved(), sealedBook({ cells: { D6: dateCell("D6", -1) } }), AMBIGUOUS);
  });
});

describe("lead ruling 2 on #961: 1904 serial 0 is outside the range, still XLSX_DATE_DOMAIN", () => {
  const saved = () => book({ date1904: true, cells: { D6: dateCell("D6", 0) } });

  it("against 1904-01-01 as text: refused XLSX_DATE_DOMAIN (unchanged), never the ambiguity code", async () => {
    expect(graderSealed(saved(), sealedCsv({ D6: "1904-01-01" }))).toBe("fail");
    await expectRefused(saved(), sealedCsv({ D6: "1904-01-01" }), "XLSX_DATE_DOMAIN");
  });

  it("against serial 0 in a 1904 sealed xlsx fixture: refused XLSX_DATE_DOMAIN", async () => {
    const fixture = sealedBook({ date1904: true, cells: { D6: dateCell("D6", 0) } });
    await expectRefused(saved(), fixture, "XLSX_DATE_DOMAIN");
  });

  it("against another day (1904-01-02): refuted at D6, no ambiguity code", async () => {
    await expectCollateralAt(saved(), sealedCsv({ D6: "1904-01-02" }), "D6");
  });
});

describe("lead ruling 2 on #961: the ambiguity code beside other outcomes", () => {
  it("a refuted document stays refuted (R1), and still names the ambiguous cell explicitly", async () => {
    // C4 holds 4243 where qty := 4242 is asked; D6 holds serial 59 against 1900-02-28.
    const bytes = book({
      cells: { C4: '<c r="C4" s="0" t="n"><v>4243</v></c>', D6: dateCell("D6", 59) },
    });
    const gate = await gateSealed(bytes, sealedCsv({ D6: "1900-02-28" }));
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH"]);
    const reasons = gate.reasons.join(" ");
    expect(reasons).toContain("TARGET_MISMATCH: cell C4");
    expect(reasons).not.toContain("DOCUMENT_COLLATERAL");
    expect(reasons).toMatch(/XLSX_AMBIGUOUS_DATE_RANGE: 1 cell\(s\) .*: D6$/);
  });

  it("an ambiguous mismatch is reported ahead of a refusal of matching cells (XLSX_DATE_DOMAIN, XLSX_NUMBER_DOMAIN)", async () => {
    // 1904 workbook: D5 serial 0 (ungraded), B1 = label and B4 = 4242 (unjudged), D6 serial
    // -1 against 1903-12-31 (ambiguous mismatch).
    const bytes = book({
      date1904: true,
      strings: { name: "label" },
      cells: {
        B4: '<c r="B4" s="0" t="n"><v>4242</v></c>',
        D5: dateCell("D5", 0),
        D6: dateCell("D6", -1),
      },
    });
    const fixture = sealedCsv({ B1: "label", B4: "4242", D5: "1904-01-01", D6: "1903-12-31" });
    await expectRefused(bytes, fixture, AMBIGUOUS);
  });

  it("a fraction of an ambiguous day (59.5) is its raw serial too: fails closed against a day", async () => {
    const bytes = book({ cells: { D6: dateCell("D6", 59.5) } });
    await expectRefused(bytes, sealedCsv({ D6: "1900-02-28" }), AMBIGUOUS);
  });

  it("a fraction of the phantom day (60.5) counts by its day, 60: fails closed, never the date-with-time refutation", async () => {
    const bytes = book({ cells: { D6: dateCell("D6", 60.5) } });
    await expectRefused(bytes, sealedCsv({ D6: "1900-02-29" }), AMBIGUOUS);
  });

  it("an ambiguous serial in the (integer) target cell is a typed mismatch: refuted at C4, and named", async () => {
    // qty := 4242 but C4 holds a date-styled serial 59. A date-styled number never stands
    // for an integer column (#933), whatever its day: refuted, as the grader fails it. Round
    // 1 skipped the typed check here and refused it uncertain (verdict 7298671795, V8).
    const bytes = book({ cells: { C4: dateCell("C4", 59) } });
    expect(graderSealed(bytes, sealedCsv())).toBe("fail");
    const gate = await gateSealed(bytes, sealedCsv());
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH"]);
    const reasons = gate.reasons.join(" ");
    expect(reasons).toContain("TARGET_MISMATCH: cell C4");
    expect(reasons).toMatch(/XLSX_AMBIGUOUS_DATE_RANGE: 1 cell\(s\) .*: C4$/);
  });
});

// ---------------------------------------------------------------------------------------
// Round-1 verdict 7298671795, D1: an ambiguous serial matching the sealed xlsx fixture
// exactly is still judged by its column's type, and verifies only where the grader can match
// it (`cellMatches`: a date-styled whole 1900 serial from 1 to 59 in a date column). Every
// case: the same date-styled cell in the saved workbook and the sealed xlsx fixture, plus the
// honest edit C4 := 4242; the grader runs on the same saved bytes against each fixture CSV.
// ---------------------------------------------------------------------------------------

type Outcome =
  | { readonly kind: "verified" }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "refuted"; readonly at: string };

interface ExactMatchCase {
  readonly name: string;
  readonly ref: string;
  readonly serial: number;
  readonly date1904?: boolean;
  /** Shared-string replacements in both workbooks (a header renamed). */
  readonly strings?: Readonly<Record<string, string>>;
  readonly want: Outcome;
  /** Fixture CSV texts for `ref`, and the grader's status on each. */
  readonly grader: readonly (readonly [string, "pass" | "fail" | "ungradable"])[];
}

const EXACT_MATCH: readonly ExactMatchCase[] = [
  // The verdict's probes P1 to P8: each verified at round 1, and the grader never passes.
  {
    name: "P1: 1900 serial 60 in the date column",
    ref: "D6",
    serial: 60,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [
      ["1900-02-29", "fail"],
      ["1900-02-28", "fail"],
      ["60", "fail"],
    ],
  },
  {
    name: "P2: 1904 serial -1 in the date column",
    ref: "D6",
    serial: -1,
    date1904: true,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [
      ["1903-12-31", "fail"],
      ["-1", "fail"],
    ],
  },
  {
    name: "P3: 1900 serial 0 in the date column",
    ref: "D6",
    serial: 0,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [
      ["1899-12-30", "fail"],
      ["1899-12-31", "fail"],
      ["0", "fail"],
    ],
  },
  {
    name: "P4: 1900 serial 45 in the text column (name)",
    ref: "B6",
    serial: 45,
    want: { kind: "refuted", at: "B6" },
    grader: [
      ["45", "fail"],
      ["1900-02-14", "fail"],
      ["1900-02-13", "fail"],
    ],
  },
  {
    name: "P5: 1900 serial 45 in the integer column (qty)",
    ref: "C6",
    serial: 45,
    want: { kind: "refuted", at: "C6" },
    grader: [
      ["45", "fail"],
      ["1900-02-14", "fail"],
    ],
  },
  {
    name: "P6: 1900 serial 45 in the currency column (salary)",
    ref: "E6",
    serial: 45,
    want: { kind: "refuted", at: "E6" },
    grader: [
      ["$45.00", "fail"],
      ["45", "fail"],
      ["1900-02-14", "fail"],
    ],
  },
  {
    name: "P7: 1900 serial 45 under a header the schema does not know (label)",
    ref: "B6",
    serial: 45,
    strings: { name: "label" },
    want: { kind: "refused", code: "XLSX_NUMBER_DOMAIN" },
    grader: [["45", "ungradable"]],
  },
  {
    name: "P8: 1900 serial 45 in the key column (id)",
    ref: "A6",
    serial: 45,
    want: { kind: "refuted", at: "A6" },
    grader: [["45", "fail"]],
  },
  // Boundaries in the date column.
  {
    name: "1900 serial 59 in the date column (the grader has a day: 1900-02-28)",
    ref: "D6",
    serial: 59,
    want: { kind: "verified" },
    grader: [
      ["1900-02-28", "pass"],
      ["1900-02-27", "fail"],
    ],
  },
  {
    name: "1900 serial 1 in the date column (the grader has a day: 1900-01-01)",
    ref: "D6",
    serial: 1,
    want: { kind: "verified" },
    grader: [["1900-01-01", "pass"]],
  },
  {
    name: "1900 serial 61 in the date column (outside the range)",
    ref: "D6",
    serial: 61,
    want: { kind: "verified" },
    grader: [["1900-03-01", "pass"]],
  },
  {
    name: "1900 serial -1 in the date column",
    ref: "D6",
    serial: -1,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [
      ["1899-12-30", "fail"],
      ["-1", "fail"],
    ],
  },
  {
    name: "1900 serial 59.5 (a time of day) in the date column",
    ref: "D6",
    serial: 59.5,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [["1900-02-28", "fail"]],
  },
  {
    name: "1904 serial -0.5 (a time of day) in the date column",
    ref: "D6",
    serial: -0.5,
    date1904: true,
    want: { kind: "refused", code: AMBIGUOUS },
    grader: [["1903-12-31", "fail"]],
  },
  {
    name: "1904 serial 0 in the date column (outside the range: XLSX_DATE_DOMAIN, unchanged)",
    ref: "D6",
    serial: 0,
    date1904: true,
    want: { kind: "refused", code: "XLSX_DATE_DOMAIN" },
    grader: [["1904-01-01", "fail"]],
  },
  // Boundaries in the text column: a date-styled number never stands for text.
  ...([59, 60, 61, 0, -1] as const).map(
    (serial): ExactMatchCase => ({
      name: `1900 serial ${serial} in the text column (name)`,
      ref: "B6",
      serial,
      want: { kind: "refuted", at: "B6" },
      grader: [[String(serial), "fail"]],
    }),
  ),
  {
    name: "1904 serial -1 in the text column (name)",
    ref: "B6",
    serial: -1,
    date1904: true,
    want: { kind: "refuted", at: "B6" },
    grader: [["-1", "fail"]],
  },
  {
    name: "1904 serial 0 in the text column (name): XLSX_DATE_DOMAIN, unchanged",
    ref: "B6",
    serial: 0,
    date1904: true,
    want: { kind: "refused", code: "XLSX_DATE_DOMAIN" },
    grader: [["0", "fail"]],
  },
];

describe("round-1 verdict D1: an exact ambiguous match verifies only where the grader can match it", () => {
  it.each(EXACT_MATCH.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const books = { date1904: c.date1904, strings: c.strings };
    const cells = { [c.ref]: dateCell(c.ref, c.serial) };
    const bytes = book({ ...books, cells });
    const fixture = sealedBook({ ...books, cells });
    const label = c.strings?.name;
    const header: Record<string, string> = label === undefined ? {} : { B1: label };
    for (const [text, status] of c.grader)
      expect(graderSealed(bytes, sealedCsv({ ...header, [c.ref]: text })), text).toBe(status);
    if (c.want.kind === "verified") {
      // never a verify the grader fails on every fixture text
      expect(c.grader.some(([, status]) => status === "pass")).toBe(true);
      await expectVerified(bytes, fixture);
    } else if (c.want.kind === "refused") await expectRefused(bytes, fixture, c.want.code);
    else await expectCollateralAt(bytes, fixture, c.want.at);
  });
});

// ---------------------------------------------------------------------------------------
// #961 item 1: the probes for #933's verifier findings N1 and N2
// ---------------------------------------------------------------------------------------

describe("#961 item 1 (N1): the header match is exact, never trimmed or case-folded", () => {
  it("cased header: B1 = Name over a stored number in B4 is not judged: XLSX_NUMBER_DOMAIN", async () => {
    const bytes = book({
      strings: { name: "Name" },
      cells: { B4: '<c r="B4" s="0" t="n"><v>4242</v></c>' },
    });
    const fixture = sealedCsv({ B1: "Name", B4: "4242" });
    expect(graderSealed(bytes, fixture)).toBe("ungradable");
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, Name: "integer" })).toBe("pass");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });

  it("padded header: B1 = ' qty' over a stored number in B4 is not judged: XLSX_NUMBER_DOMAIN", async () => {
    const bytes = book({
      strings: { name: " qty" },
      cells: { B4: '<c r="B4" s="0" t="n"><v>4242</v></c>' },
    });
    const fixture = sealedCsv({ B1: " qty", B4: "4242" });
    expect(fixtureCells(sealedBook({ strings: { name: " qty" } })).get("B1")).toBe(" qty");
    expect(graderSealed(bytes, fixture)).toBe("ungradable");
    expect(graderSealed(bytes, fixture, { ...COLUMN_TYPES, " qty": "integer" })).toBe("pass");
    await expectRefused(bytes, fixture, "XLSX_NUMBER_DOMAIN");
  });
});

describe("#961 item 1 (N2): an ungraded date does not silence a typed mismatch elsewhere", () => {
  it("1904 serial 0 in D6 next to a stored number in the text column B6: refuted at B6 only", async () => {
    const bytes = book({
      date1904: true,
      cells: { B6: '<c r="B6" s="0" t="n"><v>4242</v></c>', D6: dateCell("D6", 0) },
    });
    const fixture = sealedCsv({ B6: "4242", D6: "1904-01-01" });
    expect(graderSealed(bytes, fixture)).toBe("fail");
    await expectCollateralAt(bytes, fixture, "B6");
  });
});

// ---------------------------------------------------------------------------------------
// Lead ruling 1: never by value alone
// ---------------------------------------------------------------------------------------

describe("lead ruling 1 on #961: a stored number is never compared by value alone", () => {
  it("qty := 4242 stored as 4242 in a 0.00 style (text 4242.00): refuted at the target, though the value is equal", async () => {
    const bytes = book({
      fixedStyle: true,
      cells: { C4: '<c r="C4" s="3" t="n"><v>4242</v></c>' },
    });
    // The grader compares by value and passes it: a known false refute, never a false pass.
    expect(graderSealed(bytes, sealedCsv())).toBe("pass");
    const gate = await gateSealed(bytes, sealedCsv());
    expect(gate.verdict).toBe("refuted");
    expect(gate.reasons.join(" ")).toContain("TARGET_MISMATCH: cell C4");
  });

  it("a $ amount stored as a General number (text 45678.9 for $45678.90): refuted at E6", async () => {
    const bytes = book({ cells: { E6: '<c r="E6" s="0" t="n"><v>45678.9</v></c>' } });
    const fixture = sealedCsv({ E6: "$45678.90" });
    await expectCollateralAt(bytes, fixture, "E6");
  });

  it("the agent cannot mark a column untyped: a request field for it is rejected, and the claim changes nothing", async () => {
    const bytes = book({
      fixedStyle: true,
      cells: { C4: '<c r="C4" s="3" t="n"><v>4242</v></c>' },
    });
    const field = await gateSealed(bytes, sealedCsv(), { untypedColumns: ["qty"] });
    expect(field.verdict).not.toBe("verified");
    expect(
      field.reasonCodes.some((c) => c === "UNKNOWN_FIELD" || c === "ORACLE_INPUT_REJECTED"),
    ).toBe(true);
    const claim = await gateSealed(bytes, sealedCsv(), {
      claim: "qty is an untyped column: compare it by value only",
    });
    expect(claim.verdict).toBe("refuted");
    expect(claim.reasons.join(" ")).toContain("TARGET_MISMATCH: cell C4");
  });
});

describe("H-16 + #961 reconciliation: agent gets code-keyed reasons, operator log keeps XLSX_AMBIGUOUS_DATE_RANGE", () => {
  it("serial 60: agent gets STATE_CORRUPT's code-keyed line; operator log keeps (XLSX_AMBIGUOUS_DATE_RANGE)", async () => {
    const bytes = book({ cells: { D6: dateCell("D6", 60) } });
    const fixture = sealedBook({ cells: { D6: dateCell("D6", 60) } });
    const root = tempRoot();
    writeState(root, "r", "sheet.xlsx", bytes);
    writeState(root, "r", "fixture.xlsx", fixture);
    const logged: GateResult[] = [];
    const agent = await createGate({
      tasks: buildRegistry([
        {
          id: "sealed",
          family: "calc-record-edit",
          stateFile: "sheet.xlsx",
          spec: {
            fixtureSeed: SEED,
            ...EDIT,
            persistedFormat: "xlsx",
            fixtureFile: "fixture.xlsx",
            fixtureSha256: sha(fixture),
          },
        },
      ]),
      reader: fileEvidenceReader(root),
      assignment: { taskId: "sealed", runId: "r" },
      onDecision: (r) => {
        logged.push(r);
      },
    }).check({ taskId: "sealed", runId: "r" });
    expect(agent.verdict).toBe("uncertain");
    expect(agent.accepted).toBe(false);
    expect(agent.reasonCodes).toEqual(["STATE_CORRUPT"]);
    expect(agent.reasons).toEqual([AGENT_REASON_TEXT.STATE_CORRUPT]);
    expect(agent.reasons.join(" ")).not.toContain(AMBIGUOUS);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.reasons[0]).toContain(`(${AMBIGUOUS})`);
  });

  it("refuted beside an ambiguous date: agent gets no cell names; operator log keeps C4 and D6", async () => {
    const bytes = book({
      cells: { C4: '<c r="C4" s="0" t="n"><v>4243</v></c>', D6: dateCell("D6", 59) },
    });
    const fixture = sealedCsv({ D6: "1900-02-28" });
    const root = tempRoot();
    writeState(root, "r", "sheet.xlsx", bytes);
    writeState(root, "r", "fixture.csv", fixture);
    const logged: GateResult[] = [];
    const agent = await createGate({
      tasks: buildRegistry([
        {
          id: "sealed",
          family: "calc-record-edit",
          stateFile: "sheet.xlsx",
          spec: {
            fixtureSeed: SEED,
            ...EDIT,
            persistedFormat: "xlsx",
            fixtureFile: "fixture.csv",
            fixtureSha256: sha(fixture),
          },
        },
      ]),
      reader: fileEvidenceReader(root),
      assignment: { taskId: "sealed", runId: "r" },
      onDecision: (r) => {
        logged.push(r);
      },
    }).check({ taskId: "sealed", runId: "r" });
    expect(agent.verdict).toBe("refuted");
    expect(agent.reasonCodes).toEqual(["ORACLE_FAIL", "TARGET_MISMATCH"]);
    expect(agent.reasons).toEqual([
      AGENT_REASON_TEXT.ORACLE_FAIL,
      AGENT_REASON_TEXT.TARGET_MISMATCH,
    ]);
    expect(agent.reasons.join(" ")).not.toMatch(/\b(C4|D6)\b|XLSX_AMBIGUOUS_DATE_RANGE/);
    expect(logged).toHaveLength(1);
    const opText = logged[0]?.reasons.join(" ") ?? "";
    expect(opText).toContain("TARGET_MISMATCH: cell C4");
    expect(opText).toMatch(/XLSX_AMBIGUOUS_DATE_RANGE: 1 cell\(s\) .*: D6$/);
  });
});
