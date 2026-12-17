/**
 * #1184: per-task persisted-state specs for the 115 Hugging Face-dependent OSWorld office
 * tasks (family `osworld-instruction`). Fakes only: persisted states are built by hand and
 * read through the real gate (`createGate` + `fileEvidenceReader`); no VM, no model.
 *
 * Coverage reads the task list for task ids, config-asset URLs and instruction text only,
 * to name the 115 tasks and bind each spec to its instruction; it reads nothing else.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTasksJson,
  INSTRUCTION_SPECS,
  TASKS_JSON,
} from "../../scripts/build-osworld-instruction-specs.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import { osworldInstructionFailClosedFamily } from "../../src/gate/osworld-fail-closed.ts";
import {
  decideInstruction,
  type InstructionSpec,
  inColorClass,
  osworldInstructionFamily,
  UNCERTAIN_REASONS,
} from "../../src/gate/osworld-instruction.ts";
import {
  osworldInstructionVocabularyFamily,
  usesV3Vocabulary,
} from "../../src/gate/osworld-vocabulary.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { tempRoot, V2_FAMILIES, writeState } from "./helpers.ts";
import {
  ap,
  bgSolid,
  docx,
  font,
  para,
  pic,
  pptx,
  rPr,
  run,
  SLIDE_H,
  SLIDE_W,
  solid,
  sp,
  xlsx,
} from "./ooxml-fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TASK_LIST = join(ROOT, "benchmark", "upstream", "osworld-office-v1", "tasks.jsonl");

/** The 115 HF-dependent tasks, by config asset URL; only id, config URLs and instruction are read. */
function hfTasks(): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync(TASK_LIST, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as {
      taskId: string;
      instruction: string;
      assets: { role: string; url: string }[];
    };
    const config = row.assets.filter((a) => a.role === "config");
    if (config.some((a) => a.url.includes("huggingface.co"))) out.set(row.taskId, row.instruction);
  }
  return out;
}

const entries = loadTasksFile(TASKS_JSON);
/**
 * #1191: the tests in this file judge each spec's CHECKS, so they run the specs without their
 * sealed seed; the seal (part B) is covered in test/gate/osworld-seal.test.ts.
 */
const unsealed = entries.map((e) => {
  if (e.family !== "osworld-instruction") return e;
  const { seed: _seed, ...spec } = e.spec as InstructionSpec;
  return { ...e, spec };
});
// Version 2, the rule v7 pins for R1 (#1195); version 3's audit has its own suite
// (test/gate/osworld-fail-closed.test.ts).
const registry = buildRegistry(unsealed, V2_FAMILIES);
const instructionEntries = entries.filter((e) => e.family === "osworld-instruction");
const specOf = (id: string) => {
  const e = instructionEntries.find((x) => x.id === id);
  if (!e) throw new Error(`no spec for ${id}`);
  return e;
};

async function check(
  taskId: string,
  files: Readonly<Record<string, Uint8Array>>,
): Promise<GateResult> {
  const root = tempRoot();
  for (const [path, bytes] of Object.entries(files)) writeState(root, "r1", path, bytes);
  const assignment = { taskId, runId: "r1" };
  const gate = createGate({ tasks: registry, reader: fileEvidenceReader(root), assignment });
  return gate.check(assignment);
}

/** The task's own state file holding `bytes`. */
const at = (taskId: string, bytes: Uint8Array) => ({ [specOf(taskId).stateFile]: bytes });
const GARBAGE = new TextEncoder().encode("PK\u0003\u0004 not really a zip");

describe("coverage (#1184): one spec per HF-dependent task, bound to its instruction", () => {
  const hf = hfTasks();

  it("the spec task ids equal the 115 HF-dependent task ids exactly", () => {
    expect(hf.size).toBe(115);
    const specIds = instructionEntries.map((e) => e.id);
    expect(new Set(specIds).size).toBe(specIds.length);
    expect([...specIds].sort()).toEqual([...hf.keys()].sort());
  });

  it("every spec's instructionSha256 is the sha256 of its task's instruction text", () => {
    for (const e of instructionEntries) {
      const spec = e.spec as InstructionSpec;
      const want = createHash("sha256")
        .update(hf.get(e.id) as string, "utf8")
        .digest("hex");
      expect(spec.instructionSha256, e.id).toBe(want);
    }
  });

  it("the committed tasks file is exactly what the builder writes (no hand edits, no drift)", () => {
    const current = readFileSync(TASKS_JSON, "utf8");
    expect(buildTasksJson(current)).toBe(current);
    expect(INSTRUCTION_SPECS.map((s) => s.id)).toEqual(instructionEntries.map((e) => e.id));
  });

  it("every spec validates, names its reader, and is either checks or uncertain-with-reason", () => {
    // The live gate runs version 4 (#1411): version 3 (post-R1, #1186, built on version 2's spec
    // rules) plus the R2 vocabulary, handing every version 3 spec to version 3 itself.
    expect(FAMILIES.get("osworld-instruction")).toBe(osworldInstructionVocabularyFamily);
    expect(osworldInstructionFailClosedFamily.checkSpec).toBe(osworldInstructionFamily.checkSpec);
    for (const e of instructionEntries) {
      expect(usesV3Vocabulary(e.spec), e.id).toBe(true);
      expect(osworldInstructionVocabularyFamily.checkSpec(e.spec), e.id).toBeUndefined();
    }
    for (const e of instructionEntries) {
      expect(registry.get(e.id)?.family, e.id).toBe(osworldInstructionFamily);
      const spec = e.spec as InstructionSpec;
      expect(["xlsx-document", "docx", "pptx", "libreoffice-profile", "none"]).toContain(
        spec.reader,
      );
      if (spec.uncertain) {
        expect(UNCERTAIN_REASONS).toContain(spec.uncertain.reason);
        expect(spec.uncertain.detail.length).toBeGreaterThan(10);
      } else expect(spec.checks?.length).toBeGreaterThan(0);
    }
  });

  it("reports the uncertain specs: 60 of 115, grouped by reason", () => {
    const groups: Record<string, number> = {};
    for (const e of instructionEntries) {
      const u = (e.spec as InstructionSpec).uncertain;
      if (u) groups[u.reason] = (groups[u.reason] ?? 0) + 1;
    }
    expect(groups).toEqual({
      READER_FIRST_SHEET_ONLY: 6,
      READER_NO_CHART_OR_PIVOT: 11,
      READER_NO_FORMATTING: 7,
      NO_READER_FOR_OUTPUT: 6,
      SEED_RELATIVE: 9,
      TARGET_UNDETERMINED: 16,
      INPUT_IDENTITY: 2,
      VISUAL_JUDGEMENT: 1,
      PALETTE_UNPINNED: 1,
      NOT_PERSISTED: 1,
    });
    expect(Object.values(groups).reduce((a, b) => a + b, 0)).toBe(60);
  });
});

describe("spec validation refuses what a spec may not hold", () => {
  const base = { reader: "docx", instructionSha256: "0".repeat(64) };
  it("an unknown field (a gold or evaluator input), an unknown check, a check of another reader", () => {
    const check = osworldInstructionFamily.checkSpec;
    expect(check({ ...base, checks: [{ check: "docx.blankPageAtEnd" }], goldFile: "x" })).toMatch(
      /unknown field/,
    );
    expect(check({ ...base, checks: [{ check: "docx.nope" }] })).toMatch(/known check/);
    expect(check({ ...base, checks: [{ check: "pptx.readable", minSlides: 1 }] })).toMatch(
      /pptx check/,
    );
    expect(
      check({
        ...base,
        checks: [{ check: "docx.align", paragraphs: "all", align: "center", expectedFile: "g" }],
      }),
    ).toMatch(/unknown field/);
    expect(check({ ...base })).toMatch(/exactly one/);
    expect(check({ ...base, reader: "none", checks: [{ check: "docx.blankPageAtEnd" }] })).toMatch(
      /none/,
    );
  });
  it("a state file outside the guest home or the captured profile", () => {
    const spec = { ...base, checks: [{ check: "docx.blankPageAtEnd" }] };
    expect(
      osworldInstructionFamily.checkStateFile?.("osworld/cache/t/gold.docx", spec),
    ).toBeDefined();
    expect(
      osworldInstructionFamily.checkStateFile?.("osworld/home/user/../x.docx", spec),
    ).toBeDefined();
    expect(
      osworldInstructionFamily.checkStateFile?.("osworld/home/user/a.xlsx", spec),
    ).toBeDefined();
    expect(
      osworldInstructionFamily.checkStateFile?.("osworld/home/user/a.docx", spec),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Acceptance: Calc / xlsx-document
// ---------------------------------------------------------------------------

const PROFIT = "1e8df695-bd1b-45b3-b557-e7d599cf7597";
const PAD = "0bf05a7d-b28b-44d2-955a-50b41e24012a";
const TRANSPOSE = "eb03d19a-b88d-4de4-8a64-ca0ac66f426b";

describe("Calc (xlsx-document): 1e8df695 Profit = Sales - COGS, right of COGS", () => {
  const sheet = (profit: (number | null)[]) =>
    xlsx([
      ["Week", "Sales", "COGS", "Profit"],
      ...[
        [1, 100, 60],
        [2, 250.5, 100.25],
      ].map((r, i) => [...r, profit[i] ?? null]),
    ]);

  it("accept: a Profit column of the right differences (literal or formula with cached value)", async () => {
    expect(await check(PROFIT, at(PROFIT, sheet([40, 150.25])))).toMatchObject({
      verdict: "verified",
    });
    const formulas = xlsx([
      ["Week", "Sales", "COGS", "Profit"],
      [1, 100, 60, { kind: "formula", formula: "B2-C2", cached: 40 }],
    ]);
    expect(await check(PROFIT, at(PROFIT, formulas))).toMatchObject({ verdict: "verified" });
  });

  it("refuse: a wrong difference, a missing value, or Profit not right of COGS", async () => {
    expect(await check(PROFIT, at(PROFIT, sheet([40, 150])))).toMatchObject({ verdict: "refuted" });
    expect(await check(PROFIT, at(PROFIT, sheet([40, null])))).toMatchObject({
      verdict: "refuted",
    });
    const moved = xlsx([
      ["Week", "Sales", "Profit", "COGS"],
      [1, 100, 40, 60],
    ]);
    expect(await check(PROFIT, at(PROFIT, moved))).toMatchObject({ verdict: "refuted" });
  });

  it("uncertain: malformed bytes (STATE_CORRUPT) and no file (STATE_MISSING)", async () => {
    expect(await check(PROFIT, at(PROFIT, GARBAGE))).toMatchObject({
      verdict: "uncertain",
      reasonCodes: ["STATE_CORRUPT"],
    });
    expect(await check(PROFIT, {})).toMatchObject({
      verdict: "uncertain",
      reasonCodes: ["STATE_MISSING"],
    });
  });

  it("0bf05a7d zero padding and eb03d19a transpose: accept and refuse", async () => {
    const pad = (v: string) =>
      xlsx([
        ["Old ID", "New 7 Digit Id"],
        [123, v],
        [4567, "0004567"],
      ]);
    expect((await check(PAD, at(PAD, pad("0000123")))).verdict).toBe("verified");
    expect((await check(PAD, at(PAD, pad("123")))).verdict).toBe("refuted");
    const grid = (flip: boolean) => {
      const rows: (string | number | null)[][] = Array.from({ length: 13 }, () =>
        Array(7).fill(null),
      );
      for (let r = 0; r < 4; r++)
        for (let c = 0; c < 5; c++) {
          (rows[1 + r] as (string | number | null)[])[1 + c] = r * 10 + c;
          (rows[7 + c] as (string | number | null)[])[1 + r] =
            flip && r === 0 && c === 0 ? 99 : r * 10 + c;
        }
      return xlsx(rows);
    };
    expect((await check(TRANSPOSE, at(TRANSPOSE, grid(false)))).verdict).toBe("verified");
    expect((await check(TRANSPOSE, at(TRANSPOSE, grid(true)))).verdict).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// Acceptance: Writer / docx
// ---------------------------------------------------------------------------

const TNR = "0e763496-b6bb-4508-a427-fad0b6c3e195";
const H2O = "0b17a146-2934-46c7-8727-73ff6b6483e8";
const PAGENUM = "0e47de2a-32e0-456c-a366-8c607ef7a9d2";
const ITALIC = "e246f6d8-78d7-44ac-b668-fcf47946cb50";

describe("Writer (docx): 0e763496 Times New Roman throughout", () => {
  const doc = (second: string) =>
    docx({
      body:
        para(run("Dublin Zoo", font("Times New Roman"))) +
        para(run("opened in 1831", font(second))),
    });

  it("accept: every text run is Times New Roman (directly, or through the default style)", async () => {
    expect(await check(TNR, at(TNR, doc("Times New Roman")))).toMatchObject({
      verdict: "verified",
    });
    const viaDefault = docx({
      body: para(run("Dublin Zoo")),
      styles: `<w:docDefaults><w:rPrDefault><w:rPr>${font("Times New Roman")}</w:rPr></w:rPrDefault></w:docDefaults>`,
    });
    expect((await check(TNR, at(TNR, viaDefault))).verdict).toBe("verified");
  });

  it("refuse: one run left in another font", async () => {
    expect(await check(TNR, at(TNR, doc("Liberation Serif")))).toMatchObject({
      verdict: "refuted",
    });
  });

  it("uncertain: malformed, missing, tracked changes, a font set through the theme", async () => {
    expect((await check(TNR, at(TNR, GARBAGE))).reasonCodes).toEqual(["STATE_CORRUPT"]);
    expect((await check(TNR, {})).reasonCodes).toEqual(["STATE_MISSING"]);
    const tracked = docx({
      body: `<w:p><w:ins w:id="1" w:author="a">${run("x", font("Times New Roman"))}</w:ins></w:p>`,
    });
    expect((await check(TNR, at(TNR, tracked))).reasonCodes).toEqual(["STATE_CORRUPT"]);
    const theme = docx({ body: para(run("x", '<w:rFonts w:asciiTheme="minorHAnsi"/>')) });
    expect((await check(TNR, at(TNR, theme))).verdict).toBe("uncertain");
  });

  it("text the reader does not model is never skipped: a text box is STATE_CORRUPT", async () => {
    const box = docx({
      body: `<w:p>${run("a", font("Times New Roman"))}<w:r><w:drawing><w:txbxContent>${para(run("hidden"))}</w:txbxContent></w:drawing></w:r></w:p>`,
    });
    expect((await check(TNR, at(TNR, box))).reasonCodes).toEqual(["STATE_CORRUPT"]);
  });

  it("0b17a146 subscript, 0e47de2a page number bottom left, e246f6d8 italic 14 pt: accept and refuse", async () => {
    const h2o = (va: string) =>
      docx({
        body: para(run("Water is H") + run("2", `<w:vertAlign w:val="${va}"/>`) + run("O.")),
      });
    expect((await check(H2O, at(H2O, h2o("subscript")))).verdict).toBe("verified");
    expect((await check(H2O, at(H2O, h2o("superscript")))).verdict).toBe("refuted");

    const footer = (jc: string) =>
      docx({
        body: para(run("text")),
        sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
        footers: {
          rIdF1: `<w:p><w:pPr><w:jc w:val="${jc}"/></w:pPr><w:fldSimple w:instr=" PAGE ">${run("1")}</w:fldSimple></w:p>`,
        },
      });
    expect((await check(PAGENUM, at(PAGENUM, footer("left")))).verdict).toBe("verified");
    expect((await check(PAGENUM, at(PAGENUM, footer("center")))).verdict).toBe("refuted");
    expect((await check(PAGENUM, at(PAGENUM, docx({ body: para(run("text")) })))).verdict).toBe(
      "refuted",
    );

    const italic = (sz: number) =>
      docx({ body: para(run("plain ") + run("slanted", `<w:i/><w:sz w:val="${sz}"/>`)) });
    expect((await check(ITALIC, at(ITALIC, italic(28)))).verdict).toBe("verified");
    expect((await check(ITALIC, at(ITALIC, italic(24)))).verdict).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// Acceptance: Impress / pptx and libreoffice-profile
// ---------------------------------------------------------------------------

const GREEN = "9cf05d24-6bd9-4dae-8967-f67d88f5d38a";
const TOP_TO_BOTTOM = "04578141-1d42-4146-b9cf-6fab4ce5fd74";
const NOTES = "7dbc52a6-11e0-4c9a-a2cb-1e36cfda80d8";
const PRESENTER = "0f84bef9-9790-432e-92b7-eece357603fb";
const title = (text: string, attrs = "") =>
  sp("title", [0, 0, SLIDE_W, 1000000], ap([[text, rPr(attrs)]]));

describe("Impress (pptx): 9cf05d24 green background on slide 1", () => {
  const deck = (bg: string | undefined) =>
    pptx([{ tree: title("Hello"), bg }, { tree: title("Two") }]);

  it("accept: slide 1 sets a solid green background", async () => {
    expect(await check(GREEN, at(GREEN, deck(bgSolid("00A933"))))).toMatchObject({
      verdict: "verified",
    });
  });

  it("refuse: a red background; uncertain: a background slide 1 inherits", async () => {
    expect((await check(GREEN, at(GREEN, deck(bgSolid("FF0000"))))).verdict).toBe("refuted");
    expect((await check(GREEN, at(GREEN, deck(undefined)))).verdict).toBe("uncertain");
  });

  it("uncertain: malformed and missing", async () => {
    expect((await check(GREEN, at(GREEN, GARBAGE))).reasonCodes).toEqual(["STATE_CORRUPT"]);
    expect((await check(GREEN, {})).reasonCodes).toEqual(["STATE_MISSING"]);
  });

  it("04578141 exact colours top to bottom, 7dbc52a6 notes and bold title: accept and refuse", async () => {
    const box = (y: number, hex: string) =>
      sp("", [0, y, 4000000, 500000], ap([["t", rPr("", solid(hex))]]));
    const three = (a: string, b: string, c: string) =>
      pptx([{ tree: box(3000000, c) + box(100000, a) + box(1500000, b) }]);
    expect(
      (await check(TOP_TO_BOTTOM, at(TOP_TO_BOTTOM, three("FFFF00", "FF0000", "00FF00")))).verdict,
    ).toBe("verified");
    expect(
      (await check(TOP_TO_BOTTOM, at(TOP_TO_BOTTOM, three("FFFF00", "C9211E", "00FF00")))).verdict,
    ).toBe("refuted");

    const notes = (n: string, bold: string) =>
      pptx([{ tree: title("One") }, { tree: title("Goals", bold), notes: ap([[n, rPr("")]]) }]);
    expect((await check(NOTES, at(NOTES, notes("Goals", 'b="1"')))).verdict).toBe("verified");
    expect((await check(NOTES, at(NOTES, notes("Other", 'b="1"')))).verdict).toBe("refuted");
    expect((await check(NOTES, at(NOTES, notes("Goals", "")))).verdict).toBe("uncertain");
  });

  it("a group shape is refused (STATE_CORRUPT), never read past", async () => {
    const grouped = pptx([{ tree: "<p:grpSp><p:nvGrpSpPr/></p:grpSp>", bg: bgSolid("00A933") }]);
    expect((await check(GREEN, at(GREEN, grouped))).reasonCodes).toEqual(["STATE_CORRUPT"]);
  });
});

describe("Impress settings (libreoffice-profile): 0f84bef9 presenter console off", () => {
  const xcu = (v: string) =>
    new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Impress/Misc/Start"><prop oor:name="EnablePresenterScreen" oor:op="fuse"><value>${v}</value></prop></item></oor:items>\n`,
    );
  it("accept false; refuse true; uncertain on no entry, malformed or missing", async () => {
    expect((await check(PRESENTER, at(PRESENTER, xcu("false")))).verdict).toBe("verified");
    expect((await check(PRESENTER, at(PRESENTER, xcu("true")))).verdict).toBe("refuted");
    const empty = new TextEncoder().encode(
      '<oor:items xmlns:oor="http://openoffice.org/2001/registry"/>',
    );
    expect((await check(PRESENTER, at(PRESENTER, empty))).verdict).toBe("uncertain");
    expect((await check(PRESENTER, at(PRESENTER, GARBAGE))).reasonCodes).toEqual(["STATE_CORRUPT"]);
    expect((await check(PRESENTER, {})).reasonCodes).toEqual(["STATE_MISSING"]);
  });
});

// ---------------------------------------------------------------------------
// Fail closed: no spec, uncertain specs, empty checks
// ---------------------------------------------------------------------------

describe("fail closed (mutant guards)", () => {
  it("a task with no spec never gets a verdict: the gate refuses to start for it (the hook answers uncertain)", () => {
    const root = tempRoot();
    // An HF task whose spec is dropped from the registry, and a task that never had one.
    const dropped = buildRegistry(entries.filter((e) => e.id !== TNR));
    for (const [tasks, taskId] of [
      [dropped, TNR],
      [registry, "00000000-0000-4000-8000-000000000000"],
    ] as const) {
      const assignment = { taskId, runId: "r1" };
      expect(() => createGate({ tasks, reader: fileEvidenceReader(root), assignment })).toThrow(
        /not in the registry/,
      );
    }
  });

  it("a spec marked uncertain is uncertain even over a state that would satisfy any check", async () => {
    const sheet2 = "42e0a640-4f19-4b28-973d-729602b5a4a7";
    const result = await check(
      sheet2,
      at(
        sheet2,
        xlsx([
          ["Total Revenue", "Total Expenses"],
          [1, 2],
        ]),
      ),
    );
    expect(result).toMatchObject({
      verdict: "uncertain",
      accepted: false,
      reasonCodes: ["ORACLE_UNCERTAIN"],
    });
  });

  it("a spec with no checks is uncertain, never verified", () => {
    const spec = {
      reader: "docx",
      instructionSha256: "0".repeat(64),
      checks: [],
    } as unknown as InstructionSpec;
    expect(decideInstruction(docx({ body: para(run("x")) }), spec).status).toBe("uncertain");
  });

  it("colour classes: LibreOffice's standard palette names land in their class, and only there", () => {
    expect(inColorClass("2A6099", "blue")).toBe(true);
    expect(inColorClass("800080", "purple")).toBe(true);
    expect(inColorClass("00A933", "green")).toBe(true);
    expect(inColorClass("FF8000", "orange")).toBe(true);
    expect(inColorClass("FF0000", "red")).toBe(true);
    expect(inColorClass("000000", "black")).toBe(true);
    expect(inColorClass("FF0000", "blue")).toBe(false);
    expect(inColorClass("808080", "blue")).toBe(false);
    expect(inColorClass("00FFFF", "green")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Round 2 (verifier round 1 findings B1-B5, N3-N5)
// ---------------------------------------------------------------------------

const verdict = async (taskId: string, bytes: Uint8Array) =>
  (await check(taskId, at(taskId, bytes))).verdict;

describe("paragraph targets are honoured: {first: n}, {last: n}, {nth: n} (B5)", () => {
  const DOUBLE = "0810415c-bde4-4443-9047-d5f70165a697";
  const STRIKE = "72b810ef-4156-4d09-8f08-a0cf57e7cefe";
  const HEADING = "3ef2b351-8a84-4ff2-8724-d86eae9b842e";
  const spacing = (lines: readonly number[]) =>
    docx({
      body: lines
        .map((l, i) =>
          para(run(`paragraph ${i + 1}`), `<w:spacing w:line="${l}" w:lineRule="auto"/>`),
        )
        .join(""),
    });

  it("0810415c {first: 2}: the first two double and the third single is verified; the first single is refuted", async () => {
    expect(await verdict(DOUBLE, spacing([480, 480, 240]))).toBe("verified");
    expect(await verdict(DOUBLE, spacing([240, 480, 480]))).toBe("refuted");
    expect(await verdict(DOUBLE, spacing([480, 240, 480]))).toBe("refuted");
  });

  it("72b810ef {last: 1}: only the last paragraph struck is verified; only the first struck is refuted", async () => {
    const struck = (which: number) =>
      docx({
        body: [0, 1, 2]
          .map((i) => para(run(`paragraph ${i + 1}`, i === which ? "<w:strike/>" : "")))
          .join(""),
      });
    expect(await verdict(STRIKE, struck(2))).toBe("verified");
    expect(await verdict(STRIKE, struck(0))).toBe("refuted");
  });

  it("3ef2b351 {first: 1}: only the first paragraph centred is verified; only the second is refuted", async () => {
    const centred = (which: number) =>
      docx({
        body: [0, 1]
          .map((i) => para(run(`line ${i + 1}`), i === which ? '<w:jc w:val="center"/>' : ""))
          .join(""),
      });
    expect(await verdict(HEADING, centred(0))).toBe("verified");
    expect(await verdict(HEADING, centred(1))).toBe("refuted");
  });
});

describe("adf5e2c3: the cross reference is a REF field in the fourth paragraph (B4)", () => {
  const ESSAY = "adf5e2c3-64c7-4644-b7b6-d2f0167927e7";
  const REFERENCE =
    "Steinberg, F. M., Bearden, M. M., & Keen, C. L. (2003). Cocoa and chocolate flavonoids: Implications for cardiovascular health. Journal of the American Dietetic Association, 103(2), 215-223. doi: 10.1053/jada.2003.50028";
  const refField = `<w:fldSimple w:instr=" REF _Ref1 \\r \\h ">${run("[5]")}</w:fldSimple>`;
  const essay = (p1: string, p4: string) =>
    docx({
      body: [
        `<w:p>${run("Intro. ")}${p1}</w:p>`,
        para(run("Second.")),
        para(run("Third.")),
        `<w:p>${run("Fourth, cited ")}${p4}</w:p>`,
        para(run(REFERENCE.replaceAll("&", "&amp;"))),
      ].join(""),
    });

  it("verified: the REF field sits in the fourth paragraph and the marker is gone", async () => {
    expect(await verdict(ESSAY, essay("", refField))).toBe("verified");
  });

  it("refuted: plain text [5] in the fourth paragraph, even with an older REF field elsewhere", async () => {
    expect(await verdict(ESSAY, essay(refField, run("[5]")))).toBe("refuted");
  });

  it("refuted: the marker left in place", async () => {
    expect(await verdict(ESSAY, essay("", `${refField}${run("&lt;add here&gt;")}`))).toBe(
      "refuted",
    );
  });
});

describe("0e47de2a: the page number's position on the footer line (B3)", () => {
  const PAGENUM = "0e47de2a-32e0-456c-a366-8c607ef7a9d2";
  const page = `<w:fldSimple w:instr=" PAGE ">${run("1")}</w:fldSimple>`;
  const doc = (footers: Record<string, string>, refs: string) =>
    docx({ body: para(run("text")), sectPr: refs, footers });
  const def = '<w:footerReference w:type="default" r:id="rIdF1"/>';

  it("verified: the number at the start of a left-aligned line, with or without leading text", async () => {
    expect(await verdict(PAGENUM, doc({ rIdF1: `<w:p>${page}</w:p>` }, def))).toBe("verified");
    expect(await verdict(PAGENUM, doc({ rIdF1: `<w:p>${run("Page ")}${page}</w:p>` }, def))).toBe(
      "verified",
    );
  });

  it("refuted: a number tabbed to the right, whatever the paragraph's alignment", async () => {
    const tabbed = `<w:p><w:pPr><w:tabs><w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr><w:r><w:tab/></w:r><w:r><w:tab/></w:r>${page}</w:p>`;
    expect(await verdict(PAGENUM, doc({ rIdF1: tabbed }, def))).toBe("refuted");
  });

  it("refuted: an even-page footer that centres the number", async () => {
    const both = `${def}<w:footerReference w:type="even" r:id="rIdF2"/>`;
    const footers = {
      rIdF1: `<w:p>${page}</w:p>`,
      rIdF2: `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>${page}</w:p>`,
    };
    expect(await verdict(PAGENUM, doc(footers, both))).toBe("refuted");
  });
});

describe("positions: on the slide, and clearly at the named side (B1, B2)", () => {
  const RIGHT = "2b94c692-6abb-48ae-ab0b-b3e8a19cb340";
  const BOTTOM = "15aece23-a215-4579-91b4-69eec72e18da";
  const TABLE_BOTTOM = "ac1b39ff-ee4d-4483-abce-c117e98942f0";
  const TOP = "ed43c15f-00cb-4054-9c95-62c880865d68";
  const W = SLIDE_W;
  const H = SLIDE_H;
  const onSlide2 = (tree: string) => pptx([{ tree: title("One") }, { tree }]);

  it("2b94c692: the picture wholly in the right half is verified; centre 1% right of middle, or past the edge, is refuted", async () => {
    const cx = W / 4;
    expect(await verdict(RIGHT, onSlide2(pic([W / 2, 0, cx, cx])))).toBe("verified");
    expect(await verdict(RIGHT, onSlide2(pic([W * 0.51 - cx / 2, 0, cx, cx])))).toBe("refuted");
    expect(await verdict(RIGHT, onSlide2(pic([W - cx / 2, 0, cx, cx])))).toBe("refuted");
  });

  it("15aece23: a title flush with the bottom is verified; one below the slide is refuted", async () => {
    const t = (y: number) => sp("title", [0, y, W, H / 10], ap([["Title", rPr("")]]));
    expect(await verdict(BOTTOM, onSlide2(t(H - H / 10)))).toBe("verified");
    expect(await verdict(BOTTOM, onSlide2(t(1.5 * H)))).toBe("refuted");
  });

  it("ac1b39ff: a table at the bottom of slide 3 is verified; one hanging off the slide is refuted", async () => {
    const table = (y: number) =>
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="${y}"/><a:ext cx="${W / 2}" cy="${H / 5}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tr h="1"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>x</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const deck = (y: number) =>
      pptx([{ tree: title("One") }, { tree: title("Two") }, { tree: table(y) }]);
    expect(await verdict(TABLE_BOTTOM, deck(H - H / 5))).toBe("verified");
    expect(await verdict(TABLE_BOTTOM, deck(H - H / 10))).toBe("refuted");
  });

  it("ed43c15f: a picture at the top of slide 2 is verified; one wholly above the slide is refuted", async () => {
    const under = (text: string) => sp("", [0, H / 2, W, H / 10], ap([[text, rPr('u="sng"')]]));
    const deck = (y: number) =>
      pptx([{ tree: under("one") }, { tree: under("two") + pic([0, y, W / 4, H / 4]) }]);
    expect(await verdict(TOP, deck(0))).toBe("verified");
    expect(await verdict(TOP, deck(-2 * H))).toBe("refuted");
  });
});

describe("04578141 'exactly green', and reader refusals (N3-N5)", () => {
  const TOP_TO_BOTTOM = "04578141-1d42-4146-b9cf-6fab4ce5fd74";
  const box = (y: number, hex: string) =>
    sp("", [0, y, 4000000, 500000], ap([["t", rPr("", solid(hex))]]));
  const three = (green: string) =>
    pptx([{ tree: box(100000, "FFFF00") + box(1500000, "FF0000") + box(3000000, green) }]);

  it("pure green and LibreOffice's palette Green are both exact readings; a darker green is refused", async () => {
    expect(await verdict(TOP_TO_BOTTOM, three("00FF00"))).toBe("verified");
    expect(await verdict(TOP_TO_BOTTOM, three("00A933"))).toBe("verified");
    expect(await verdict(TOP_TO_BOTTOM, three("008000"))).toBe("refuted");
  });

  it("w:altChunk (content the reader never reads) is STATE_CORRUPT", async () => {
    const chunk = docx({
      body: `${para(run("x", font("Times New Roman")))}<w:altChunk r:id="rIdX"/>`,
    });
    expect((await check(TNR, at(TNR, chunk))).reasonCodes).toEqual(["STATE_CORRUPT"]);
  });

  it("a slide part listed twice is STATE_CORRUPT", async () => {
    const GREEN_BG = "9cf05d24-6bd9-4dae-8967-f67d88f5d38a";
    const twice = pptx([{ tree: title("A"), bg: bgSolid("00A933") }], undefined, true);
    expect((await check(GREEN_BG, at(GREEN_BG, twice))).reasonCodes).toEqual(["STATE_CORRUPT"]);
  });
});
