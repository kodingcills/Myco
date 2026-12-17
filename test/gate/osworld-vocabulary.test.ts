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
import { ap, docx, docxPic, para, pic, pptx, run, sp, xlsx } from "./ooxml-fixtures.ts";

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
    expect(await verdictOf("text", has("42\nAll"), BODY)).toBe("refuted");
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
});

// ---------------------------------------------------------------------------
// Version 3's specs keep their outcome, and replies stay codes only
// ---------------------------------------------------------------------------

describe("R1's specs: version 4 hands every one to version 3 unchanged", () => {
  const entries = loadTasksFile(TASKS_JSON).filter((e) => e.family === "osworld-instruction");

  it("every R1 spec is in version 3's vocabulary and decides the same through version 4", () => {
    expect(entries.length).toBe(115);
    const states: Record<string, Uint8Array[]> = {
      "xlsx-document": [GARBAGE, XLSX_BYTES],
      docx: [GARBAGE, DOCX_BYTES],
      pptx: [GARBAGE, PPTX_BYTES],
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
      for (const bytes of states[s.reader] ?? []) {
        const ref = `r1/${e.stateFile}`;
        const inputs = s.seed ? { states: new Map([[s.seed, bytes]]) } : undefined;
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
