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
import {
  decideInstruction,
  type InstructionSpec,
  inColorClass,
  osworldInstructionFamily,
  UNCERTAIN_REASONS,
} from "../../src/gate/osworld-instruction.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { tempRoot, writeState } from "./helpers.ts";
import {
  ap,
  bgSolid,
  docx,
  font,
  para,
  pptx,
  rPr,
  run,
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
const registry = buildRegistry(entries);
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
    expect(FAMILIES.get("osworld-instruction")).toBe(osworldInstructionFamily);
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
