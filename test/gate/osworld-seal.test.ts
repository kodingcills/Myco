/**
 * #1191: the arm (b) gate judges a document task from the document captured at DONE AND the
 * task's sealed seed. Fakes only: hand-built documents written where the capture writes them
 * (`<runId>/osworld/<guest path>` and `<runId>/osworld/seed/<guest path>`), read through the real
 * gate (`createGate` + `fileEvidenceReader`) with the committed tasks file. No VM, no model.
 *
 * Claims:
 *  - part A: a document task gets a real verdict (`verified` or `refuted`, not "state missing")
 *    from a captured file; a missing capture is `uncertain` (STATE_MISSING), never a verdict;
 *    every spec's document and seed sit where the task's setup puts and opens them;
 *  - part B: a missing seal fails closed (`uncertain`); a correct state that leaves everything
 *    else as the seed had it is `verified`; the same state with collateral damage (a sheet,
 *    slide, paragraph or cell outside the named target removed or changed) is never accepted;
 *  - the seed-dependent items from #1188's verifiers: an untouched seed is refused for the five
 *    flagged specs even when their checks hold on it, and a page number pushed right with a
 *    `w:ptab` is refused for 0e47de2a.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTargetsPy,
  INSTRUCTION_SPECS,
  SETUP_PATHS_JSON,
  TARGETS_PY,
  TASKS_JSON,
} from "../../scripts/build-osworld-instruction-specs.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import {
  decideInstruction,
  type InstructionSpec,
  instructionSpecProblem,
  osworldInstructionFamily,
} from "../../src/gate/osworld-instruction.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { readXlsxDocument } from "../../src/gate/xlsx-document.ts";
import { readXlsxStructure } from "../../src/gate/xlsx-structure.ts";
import { cellKey, writeXlsx, type XlsxCell, xlsxEntries } from "../../src/tasks/calc-xlsxgen.ts";
import { writeZip } from "../../src/tasks/writer-docgen.ts";
import { tempRoot, V2_FAMILIES, writeState } from "./helpers.ts";
import {
  ap,
  bgSolid,
  docx,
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

const ROOT = resolve(import.meta.dirname, "..", "..");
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

/** Ask the real gate, with the captured document and (unless `null`) the sealed seed. */
async function check(
  id: string,
  saved: Uint8Array | null,
  seed: Uint8Array | null,
): Promise<GateResult> {
  const root = tempRoot();
  const e = entryOf(id);
  if (saved !== null) writeState(root, "r1", e.stateFile, saved);
  const seedPath = specOf(id).seed;
  if (seed !== null && seedPath !== undefined) writeState(root, "r1", seedPath, seed);
  const assignment = { taskId: id, runId: "r1" };
  return createGate({ tasks: registry, reader: fileEvidenceReader(root), assignment }).check(
    assignment,
  );
}
const verdict = async (id: string, saved: Uint8Array | null, seed: Uint8Array | null) =>
  (await check(id, saved, seed)).verdict;
/**
 * The oracle's own reasons (the gate hands the agent a generic line per code; the oracle's
 * reasons go to the operator's decision log): the family's decide, as the gate calls it.
 */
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

// ---------------------------------------------------------------------------
// Where the documents are (part A)
// ---------------------------------------------------------------------------

describe("#1191 part A: each spec reads the document where the task's setup puts it", () => {
  const setup = (
    JSON.parse(readFileSync(SETUP_PATHS_JSON, "utf8")) as {
      tasks: Record<string, { downloads: string[]; open: string | null }>;
    }
  ).tasks;
  /** Tasks whose instruction names an output file of its own (not the opened document). */
  const NAMED_OUTPUT = new Map([
    ["3aaa4e37-dc91-482e-99af-132a612d40f3", "a CSV sharing the workbook's name"],
    ["aa3a8974-2e85-438b-b29e-a64df44deb4b", "a PDF in the home directory"],
    ["4bcb1253-a636-4df4-8cb0-a35c04dfef31", "a PDF keeping the document's name"],
    ["455d3c66-7dc6-4537-a39a-36d3e9119df7", "res.png on the Desktop"],
    ["a097acff-6266-4291-9fbd-137af7ecd439", "pre.pptx on the Desktop"],
  ]);

  it("every document spec reads the file the setup opens, or the output its instruction names beside it", () => {
    for (const e of instruction) {
      if (!e.stateFile.startsWith("osworld/home/")) continue;
      const guest = e.stateFile.slice("osworld".length);
      const open = setup[e.id]?.open;
      if (NAMED_OUTPUT.has(e.id)) {
        expect(guest, e.id).not.toBe(open);
        continue;
      }
      expect(guest, e.id).toBe(open);
    }
    // The paths the #1184 specs assumed and the setup disagrees with: now from the setup.
    expect(entryOf("0e47de2a-32e0-456c-a366-8c607ef7a9d2").stateFile).toBe(
      "osworld/home/user/Desktop/LibreOffice_Open_Source_Word_Processing.docx",
    );
    expect(entryOf("a9f325aa-8c05-4e4f-8341-9e4358565f4f").stateFile).toBe(
      "osworld/home/user/Movie_title_garbage_clean.xlsx",
    );
  });

  it("every spec with checks on a document names its seed: the sealed copy of the file the setup opens", () => {
    let sealed = 0;
    for (const e of instruction) {
      const spec = e.spec as InstructionSpec;
      if (!spec.checks || !["xlsx-document", "docx", "pptx"].includes(spec.reader)) {
        expect(spec.seed, e.id).toBeUndefined();
        continue;
      }
      sealed++;
      expect(spec.seed, e.id).toBe(`osworld/seed${setup[e.id]?.open}`);
    }
    expect(sealed).toBe(54);
  });

  it("the runner's capture table is exactly what the builder writes from the tasks file", () => {
    expect(readFileSync(TARGETS_PY, "utf8")).toBe(buildTargetsPy(readFileSync(TASKS_JSON, "utf8")));
    expect(INSTRUCTION_SPECS).toHaveLength(115);
  });

  it("the capture asks the fleet provider only for paths its pinned grammar accepts", () => {
    const provider = readFileSync(
      join(ROOT, "src", "benchmark", "upstream", "fleet", "myco_fleet_provider.py"),
      "utf8",
    );
    const capture = readFileSync(
      join(ROOT, "src", "osworld-route", "myco_document_capture.py"),
      "utf8",
    );
    const grammar = /GUEST_PATH = re\.compile\((r"[^"]+")\)/.exec(provider)?.[1];
    expect(grammar).toBeDefined();
    expect(capture).toContain(`PROVIDER_PATH = re.compile(${grammar})`);
  });

  it("a seed is valid only on a document spec with checks, under the seal folder, never climbing", () => {
    const base = specOf("3b27600c-3668-4abd-8f84-7bcdebbccbdb");
    expect(instructionSpecProblem(base)).toBeUndefined();
    expect(instructionSpecProblem({ ...base, seed: "osworld/home/user/x.pptx" })).toMatch(/seed/);
    expect(
      instructionSpecProblem({ ...base, seed: "osworld/seed/home/user/../cache/gold.pptx" }),
    ).toMatch(/seed/);
    const unc = specOf("af23762e-2bfd-4a1d-aada-20fa8de9ce07");
    expect(
      instructionSpecProblem({ ...unc, seed: "osworld/seed/home/user/Desktop/Forests.pptx" }),
    ).toMatch(/seed is allowed only/);
  });
});

// ---------------------------------------------------------------------------
// Impress: 3b27600c blue background on all slides
// ---------------------------------------------------------------------------

const BLUE = "3b27600c-3668-4abd-8f84-7bcdebbccbdb";
const title = (t: string) => sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([[t, rPr("")]]));
const slide = (t: string, bg?: string, extra = ""): SlideParts => ({
  tree: title(t) + extra,
  ...(bg ? { bg: bgSolid(bg) } : {}),
});
const seedDeck = pptx([slide("Events"), slide("Listeners"), slide("Handlers")]);
const blueDeck = (titles = ["Events", "Listeners", "Handlers"]) =>
  pptx(titles.map((t) => slide(t, "0000FF")));

describe("#1191 Impress: 3b27600c blue background on all slides, against its sealed seed", () => {
  it("part A: a captured deck gets a real verdict, verified or refuted", async () => {
    expect(await verdict(BLUE, blueDeck(), seedDeck)).toBe("verified");
    expect(
      await verdict(
        BLUE,
        pptx([
          slide("Events", "FF0000"),
          slide("Listeners", "0000FF"),
          slide("Handlers", "0000FF"),
        ]),
        seedDeck,
      ),
    ).toBe("refuted");
  });

  it("part A: no captured deck is uncertain STATE_MISSING, never a verdict", async () => {
    const r = await check(BLUE, null, seedDeck);
    expect(r).toMatchObject({ verdict: "uncertain", reasonCodes: ["STATE_MISSING"] });
  });

  it("part B: a missing seal fails closed (uncertain STATE_MISSING), even for a correct deck", async () => {
    const r = await check(BLUE, blueDeck(), null);
    expect(r).toMatchObject({ verdict: "uncertain", reasonCodes: ["STATE_MISSING"] });
    // The family alone, given no seal for a spec that names one: uncertain too.
    expect(decideInstruction(blueDeck(), specOf(BLUE)).status).toBe("uncertain");
  });

  it("#1191 mutant: the task done plus an unrelated slide deleted is not accepted", async () => {
    expect(await verdict(BLUE, blueDeck(["Events", "Handlers"]), seedDeck)).toBe("refuted");
    expect(oracle(BLUE, blueDeck(["Events", "Handlers"]), seedDeck).why).toMatch(
      /sealed seed outside the checked targets: slides were added or removed/,
    );
  });

  it("part B: a slide's text changed or a picture removed outside the targets is refuted", async () => {
    expect(await verdict(BLUE, blueDeck(["Events", "Listeners", "Something else"]), seedDeck)).toBe(
      "refuted",
    );
    const withPic = pptx([
      slide("Events"),
      slide("Listeners", undefined, pic([0, SLIDE_H / 2, 100, 100])),
      slide("Handlers"),
    ]);
    expect(await verdict(BLUE, blueDeck(), withPic)).toBe("refuted");
  });

  it("the gate records both files it read, with their digests", async () => {
    const r = await check(BLUE, blueDeck(), seedDeck);
    expect(r.evidenceRefs?.map((ref) => ref.path)).toEqual([
      entryOf(BLUE).stateFile,
      specOf(BLUE).seed,
    ]);
    for (const ref of r.evidenceRefs ?? []) expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// Calc: 0bf05a7d zero padding, a two-sheet workbook
// ---------------------------------------------------------------------------

const PAD = "0bf05a7d-b28b-44d2-955a-50b41e24012a";
/** A workbook; `inline`: its text as inline strings (other bytes, the same cells). */
function book(
  sheets: readonly { name: string; rows: (string | number | null)[][] }[],
  inline = false,
): Uint8Array {
  return writeXlsx(
    sheets.map(({ name, rows }) => {
      const cells = new Map<string, XlsxCell>();
      for (const [r, row] of rows.entries())
        for (const [c, v] of row.entries()) {
          if (v === null) continue;
          cells.set(
            cellKey(r, c),
            typeof v === "string"
              ? { kind: "text", text: v, inline }
              : { kind: "number", value: v },
          );
        }
      return { name, cells };
    }),
  );
}
const NOTES = {
  name: "Notes",
  rows: [
    ["Owner", "Region"],
    ["Ana", "North"],
  ],
};
const padSheet = (newIds: (string | null)[], name = "Ada") => ({
  name: "Customers",
  rows: [
    ["Name", "Old ID", "New 7 Digit Id"],
    [name, 123, newIds[0] ?? null],
    ["Bo", 4567, newIds[1] ?? null],
  ],
});
const padSeed = book([padSheet([null, null]), NOTES]);

describe("#1191 Calc: 0bf05a7d zero padding in a two-sheet workbook, against its sealed seed", () => {
  it("part B: the target column filled and nothing else touched is verified", async () => {
    expect(await verdict(PAD, book([padSheet(["0000123", "0004567"]), NOTES]), padSeed)).toBe(
      "verified",
    );
  });

  it("#1191 mutant: the task done plus the unrelated sheet deleted is not accepted", async () => {
    const done = book([padSheet(["0000123", "0004567"])]);
    expect(await verdict(PAD, done, padSeed)).toBe("refuted");
    expect(oracle(PAD, done, padSeed).why).toMatch(/a sheet was added, removed, renamed or moved/);
  });

  it("part B: a cell outside the target column, or on the other sheet, changed is refuted", async () => {
    expect(
      await verdict(PAD, book([padSheet(["0000123", "0004567"], "Eve"), NOTES]), padSeed),
    ).toBe("refuted");
    const notes2 = {
      name: "Notes",
      rows: [
        ["Owner", "Region"],
        ["Ana", "South"],
      ],
    };
    expect(await verdict(PAD, book([padSheet(["0000123", "0004567"]), notes2]), padSeed)).toBe(
      "refuted",
    );
  });

  it("an unreadable seal is uncertain, never a verdict", async () => {
    expect(
      await verdict(PAD, book([padSheet(["0000123", "0004567"]), NOTES]), enc("not a zip")),
    ).toBe("uncertain");
  });
});

// ---------------------------------------------------------------------------
// Writer: 0e763496 Times New Roman throughout
// ---------------------------------------------------------------------------

const TNR = "0e763496-b6bb-4508-a427-fad0b6c3e195";
const tnr = (t: string) =>
  run(t, '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>');
const TEXTS = ["Dublin Zoo", "Opened in 1831.", "It covers 28 hectares."];

describe("#1191 Writer: 0e763496 Times New Roman throughout, against its sealed seed", () => {
  const seed = docx({ body: TEXTS.map((t) => para(run(t))).join("") });
  it("part B: every run in Times New Roman and the text as the seed had it is verified", async () => {
    expect(await verdict(TNR, docx({ body: TEXTS.map((t) => para(tnr(t))).join("") }), seed)).toBe(
      "verified",
    );
  });
  it("#1191 mutant: the task done plus a paragraph deleted is not accepted", async () => {
    const done = docx({
      body: TEXTS.slice(0, 2)
        .map((t) => para(tnr(t)))
        .join(""),
    });
    expect(await verdict(TNR, done, seed)).toBe("refuted");
    expect(oracle(TNR, done, seed).why).toMatch(/paragraphs were added or removed/);
  });
  it("part B: a paragraph's text rewritten is refuted", async () => {
    const edited = docx({
      body: ["Dublin Zoo", "Opened in 1999.", TEXTS[2] as string].map((t) => para(tnr(t))).join(""),
    });
    expect(await verdict(TNR, edited, seed)).toBe("refuted");
  });
});

// ---------------------------------------------------------------------------
// The seed-dependent items from #1188's verifiers
// ---------------------------------------------------------------------------

describe("#1191 seed items: an untouched seed is refused for the five flagged specs, even when their checks hold on it", () => {
  // For each flagged task, a seed on which every check of its spec ALREADY holds (the case the
  // verifiers flagged, where the checks alone would accept the untouched document), and the same
  // document saved again with nothing changed: other bytes, a difference no reader models (an
  // inline string for a shared one, a run's language, an autofit flag).
  const lang = '<w:lang w:val="en-GB"/>';
  const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  const pdeck = (u: string) =>
    pptx([
      { tree: sp("", [0, SLIDE_H / 2, 1000, 1000], ap([["one", rPr(`u="sng"${u}`)]])) },
      {
        tree:
          sp("", [0, SLIDE_H / 2, 1000, 1000], ap([["two", rPr(`u="sng"${u}`)]])) +
          pic([0, 0, 1000, 1000]),
      },
    ]);
  const tail = (u: string) =>
    pptx(
      ["A", "B", "A", "B"].map((t) => ({
        tree: sp("title", [0, 0, SLIDE_W, SLIDE_H / 5], ap([[t, rPr(u)]])),
      })),
    );
  const spent = [
    {
      name: "Sheet1",
      rows: [
        ["item", "spent"],
        ["tea", "12.50"],
        ["cake", "3.00"],
      ],
    },
  ];
  const cases: [string, string, Uint8Array, Uint8Array][] = [
    ["6e99a1ad", "6e99a1ad", book(spent), book(spent, true)],
    [
      "3ef2b351",
      "3ef2b351",
      docx({ body: para(run("Constitution"), '<w:jc w:val="center"/>') + para(run("Article 1")) }),
      docx({
        body:
          para(run("Constitution", lang), '<w:jc w:val="center"/>') + para(run("Article 1", lang)),
      }),
    ],
    [
      "ecc2413d",
      "ecc2413d",
      docx({ body: `${para(run("I declare that"))}${PAGE_BREAK}` }),
      docx({ body: `${para(run("I declare that", lang))}${PAGE_BREAK}` }),
    ],
    ["9ec204e4", "9ec204e4", tail(""), tail('dirty="0"')],
    ["ed43c15f", "ed43c15f", pdeck(""), pdeck(' dirty="0"')],
  ];

  for (const [short, prefix, seed, again] of cases) {
    const id = instruction.find((e) => e.id.startsWith(prefix))?.id as string;
    it(`${short}: the untouched seed is refuted, the same content saved again is uncertain, never verified`, async () => {
      expect(id, short).toBeDefined();
      const spec = specOf(id);
      expect(spec.seed, short).toBeDefined();
      // Precondition of the flag: the checks alone accept this seed.
      const { seed: _s, ...checksOnly } = spec;
      expect(decideInstruction(seed, checksOnly).status, short).toBe("verified");
      // Untouched: the captured bytes ARE the seed's.
      expect(await verdict(id, seed, seed), short).toBe("refuted");
      expect(oracle(id, seed, seed).why).toMatch(/byte-identical to its sealed seed/);
      // Saved again with no change: the checks cannot tell it from the seed.
      expect(again, short).not.toEqual(seed);
      if (short === "9ec204e4") {
        // Stronger: the seal says the deck must have its two duplicates added; it has none.
        expect(await verdict(id, again, seed), short).toBe("refuted");
        expect(oracle(id, again, seed).why).toMatch(/slides were added or removed/);
        return;
      }
      expect(await verdict(id, again, seed), short).toBe("uncertain");
      expect(oracle(id, again, seed).why).toMatch(/hold on the sealed seed too/);
    });
  }
});

// ---------------------------------------------------------------------------
// Round 2 (verifier round 1, B1 and B2): collateral damage the diff must see
// ---------------------------------------------------------------------------

const AUDIO_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio";

describe("#1191 round 2 B1.1: c59742c0 add the audio, pictures counted on every slide", () => {
  const MEDIA = "c59742c0-4323-4b9d-8a02-723c251deaa0";
  const audio = { target: "Baseball.mp3", type: AUDIO_REL, bytes: enc("ID3") };
  const picBox: [number, number, number, number] = [0, SLIDE_H / 2, 1000, 1000];
  const seed = pptx([
    slide("Baseball"),
    slide("Team", undefined, pic(picBox)),
    slide("Field", undefined, pic(picBox)),
  ]);
  const withAudio = (pics: boolean) =>
    pptx([
      { ...slide("Baseball"), media: audio },
      slide("Team", undefined, pics ? pic(picBox) : ""),
      slide("Field", undefined, pics ? pic(picBox) : ""),
    ]);
  it("the audio added and every picture kept is verified", async () => {
    expect(await verdict(MEDIA, withAudio(true), seed)).toBe("verified");
  });
  it("#1191 B1.1: the audio added and pictures deleted on two unrelated slides is refuted", async () => {
    expect(await verdict(MEDIA, withAudio(false), seed)).toBe("refuted");
    expect(oracle(MEDIA, withAudio(false), seed).why).toMatch(
      /pictures or notes outside the checked targets/,
    );
  });
  it("media already in the seed removed is refuted, even with a media check", async () => {
    const seedWithMedia = pptx([
      slide("Baseball"),
      { ...slide("Team", undefined, pic(picBox)), media: audio },
      slide("Field", undefined, pic(picBox)),
    ]);
    expect(await verdict(MEDIA, withAudio(true), seedWithMedia)).toBe("refuted");
  });
});

describe("#1191 round 2 B1.2: 3b27600c speaker notes on unrelated slides", () => {
  const withNotes = (bg: string | undefined, second: string) =>
    pptx([
      { ...slide("Events", bg), notes: ap([["Say hello", rPr("")]]) },
      { ...slide("Listeners", bg), notes: ap([[second, rPr("")]]) },
      slide("Handlers", bg),
    ]);
  const seed = withNotes(undefined, "Explain listeners");
  it("the backgrounds blue and the notes kept is verified", async () => {
    expect(await verdict(BLUE, withNotes("0000FF", "Explain listeners"), seed)).toBe("verified");
  });
  it("#1191 B1.2: the backgrounds blue and an unrelated slide's notes deleted or rewritten is refuted", async () => {
    const deleted = pptx([
      { ...slide("Events", "0000FF"), notes: ap([["Say hello", rPr("")]]) },
      slide("Listeners", "0000FF"),
      slide("Handlers", "0000FF"),
    ]);
    expect(await verdict(BLUE, deleted, seed)).toBe("refuted");
    expect(await verdict(BLUE, withNotes("0000FF", "Something else"), seed)).toBe("refuted");
  });
});

describe("#1191 round 2 B1.3: 0e763496 footer and header text", () => {
  const ref =
    '<w:footerReference w:type="default" r:id="rIdF1"/><w:headerReference w:type="default" r:id="rIdH1"/>';
  const doc = (r: (t: string) => string, footer: string | null, header: string) =>
    docx({
      body: TEXTS.map((t) => para(r(t))).join(""),
      sectPr: footer === null ? '<w:headerReference w:type="default" r:id="rIdH1"/>' : ref,
      ...(footer === null ? {} : { footers: { rIdF1: para(r(footer)) } }),
      headers: { rIdH1: para(r(header)) },
    });
  const seed = doc(run, "Dublin Zoo, 2024", "Visitor guide");
  it("every run in Times New Roman, footer and header text kept, is verified", async () => {
    expect(await verdict(TNR, doc(tnr, "Dublin Zoo, 2024", "Visitor guide"), seed)).toBe(
      "verified",
    );
  });
  it("#1191 B1.3: the footer deleted, or its text rewritten, is refuted", async () => {
    expect(await verdict(TNR, doc(tnr, null, "Visitor guide"), seed)).toBe("refuted");
    expect(await verdict(TNR, doc(tnr, "Somewhere else", "Visitor guide"), seed)).toBe("refuted");
    expect(oracle(TNR, doc(tnr, "Somewhere else", "Visitor guide"), seed).why).toMatch(
      /a footer differs/,
    );
  });
  it("#1191 B1.3: the header text rewritten is refuted", async () => {
    expect(await verdict(TNR, doc(tnr, "Dublin Zoo, 2024", "Staff only"), seed)).toBe("refuted");
    expect(oracle(TNR, doc(tnr, "Dublin Zoo, 2024", "Staff only"), seed).why).toMatch(
      /a header differs/,
    );
  });
});

describe("#1191 round 2 B1.4: adf5e2c3 a field check bounds what may be added", () => {
  const ESSAY = "adf5e2c3-64c7-4644-b7b6-d2f0167927e7";
  const REFERENCE =
    "Steinberg, F. M., Bearden, M. M., &amp; Keen, C. L. (2003). Cocoa and chocolate flavonoids: Implications for cardiovascular health. Journal of the American Dietetic Association, 103(2), 215-223. doi: 10.1053/jada.2003.50028";
  const refField = `<w:fldSimple w:instr=" REF _Ref1 \\r \\h ">${run("[5]")}</w:fldSimple>`;
  const essay = (p4: string, extra = "", second = "Second.", ref = true) =>
    docx({
      body: [
        para(run("Intro.")),
        para(run(second)),
        para(run("Third.")),
        `<w:p>${run("Fourth, cited ")}${p4}</w:p>`,
        ...(ref ? [para(run(REFERENCE))] : []),
        extra,
      ].join(""),
    });
  const seed = essay(run("&lt;add here&gt;"), "", "Second.", false);
  it("the REF field in the fourth paragraph, the marker gone and the reference added is verified", async () => {
    expect(await verdict(ESSAY, essay(refField), seed)).toBe("verified");
  });
  it("#1191 B1.4: unrelated paragraphs added beside the task is refuted", async () => {
    const added = essay(refField, para(run("An unrelated paragraph.")) + para(run("And another.")));
    expect(await verdict(ESSAY, added, seed)).toBe("refuted");
  });
  it("#1191 B1.4: a sentence appended inside an unrelated paragraph is refuted", async () => {
    expect(await verdict(ESSAY, essay(refField, "", "Second. An appended sentence."), seed)).toBe(
      "refuted",
    );
  });
  it("#1191 B1.4: a field of another kind added to the selected paragraph is refuted", async () => {
    const other = `${refField}<w:fldSimple w:instr=" DATE ">${run("1 May")}</w:fldSimple>`;
    expect(await verdict(ESSAY, essay(other), seed)).toBe("refuted");
  });
});

describe("#1191 round 2 B1.5: 0bf05a7d formulas on another sheet", () => {
  const formulaBook = (sum: XlsxCell, newIds: (string | null)[]) => {
    const cells = new Map<string, XlsxCell>();
    const rows = padSheet(newIds).rows;
    for (const [r, row] of rows.entries())
      for (const [c, v] of row.entries())
        if (v !== null)
          cells.set(
            cellKey(r, c),
            typeof v === "string" ? { kind: "text", text: v } : { kind: "number", value: v },
          );
    const totals = new Map<string, XlsxCell>([
      [cellKey(0, 0), { kind: "text", text: "Total" }],
      [cellKey(0, 1), sum],
    ]);
    return writeXlsx([
      { name: "Customers", cells },
      { name: "Totals", cells: totals },
    ]);
  };
  const sum: XlsxCell = { kind: "formula", formula: "SUM(Customers!B2:B3)", cached: 4690 };
  const seed = formulaBook(sum, [null, null]);
  it("the target filled and the other sheet's formula kept is verified", async () => {
    expect(await verdict(PAD, formulaBook(sum, ["0000123", "0004567"]), seed)).toBe("verified");
  });
  it("#1191 B1.5: a formula on another sheet replaced by its value is refuted", async () => {
    const pasted = formulaBook({ kind: "number", value: 4690 }, ["0000123", "0004567"]);
    expect(await verdict(PAD, pasted, seed)).toBe("refuted");
  });
  it("#1191 B1.5: a formula's text changed with the same cached value is never accepted (uncertain)", async () => {
    const rewritten = formulaBook(
      { kind: "formula", formula: "Customers!B2+Customers!B3+0", cached: 4690 },
      ["0000123", "0004567"],
    );
    expect(await verdict(PAD, rewritten, seed)).toBe("uncertain");
    expect(oracle(PAD, rewritten, seed).why).toMatch(/formula's result or text/);
  });
});

describe("#1191 round 2 B2: 6e99a1ad a seed the strict workbook reader refuses", () => {
  const SPENT = "6e99a1ad-07d2-4b66-a1ce-ece6d99c20a5";
  const rows = [
    ["item", "spent"],
    ["tea", "12.50"],
    ["cake", "3.00"],
  ];
  /** The workbook with one element LibreOffice never writes (an Excel-written seed). */
  const excelSeed = (inline: boolean) => {
    const cells = new Map<string, XlsxCell>();
    for (const [r, row] of rows.entries())
      for (const [c, v] of row.entries())
        cells.set(cellKey(r, c), { kind: "text", text: v, inline });
    const entries = xlsxEntries([{ name: "Sheet1", cells }]);
    return writeZip(
      entries.map((e) =>
        e.name === "xl/worksheets/sheet1.xml"
          ? {
              name: e.name,
              data: enc(
                new TextDecoder()
                  .decode(e.data)
                  .replace(
                    "</sheetData>",
                    '</sheetData><phoneticPr fontId="1" type="noConversion"/>',
                  ),
              ),
            }
          : e,
      ),
    );
  };
  it("the strict reader refuses the seed and the structure reader reads it (the precondition)", () => {
    expect(() => readXlsxDocument(excelSeed(false))).toThrow();
    expect(readXlsxStructure(excelSeed(false))[0]?.name).toBe("Sheet1");
  });
  it("#1191 B2: the same content saved again (the checks hold on it) is uncertain, never verified", async () => {
    // Saved by LibreOffice: no phoneticPr, inline strings; the same cells.
    const saved = book([{ name: "Sheet1", rows }], true);
    expect(await verdict(SPENT, saved, excelSeed(false))).toBe("uncertain");
    expect(oracle(SPENT, saved, excelSeed(false)).why).toMatch(/cannot read the sealed seed/);
  });
});

// ---------------------------------------------------------------------------
// Round 3 (verifier round 2, B4): footnotes, endnotes, comments; a field with no instruction
// ---------------------------------------------------------------------------

describe("#1191 round 3 B4: 0e763496 footnotes, endnotes and comments", () => {
  const ref = (kind: string, id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
  const note = (kind: string, id: number, t: string) =>
    `<w:${kind} w:id="${id}"><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:${kind}>`;
  const SEP =
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>';
  const doc = (
    r: (t: string) => string,
    o: { foot?: string[]; end?: string; comment?: string } = {},
  ) => {
    const foot = o.foot ?? ["First note.", "Second note."];
    return docx({
      body: [
        `<w:p>${r(TEXTS[0] as string)}${foot[0] !== undefined ? ref("footnote", 1) : ""}</w:p>`,
        `<w:p>${r(TEXTS[1] as string)}${foot[1] !== undefined ? ref("footnote", 2) : ""}</w:p>`,
        `<w:p>${r(TEXTS[2] as string)}${ref("endnote", 1)}${ref("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + foot.map((t, i) => note("footnote", i + 1, t)).join(""),
        endnotes: note("endnote", 1, o.end ?? "An endnote."),
        comments: note("comment", 0, o.comment ?? "Check the date."),
      },
    });
  };
  const seed = doc(run);
  it("every run in Times New Roman, every note kept, is verified", async () => {
    expect(await verdict(TNR, doc(tnr), seed)).toBe("verified");
  });
  it("#1191 B4: the footnotes deleted (references and notes gone) is refuted", async () => {
    const gone = doc(tnr, { foot: [] });
    expect(await verdict(TNR, gone, seed)).toBe("refuted");
    expect(oracle(TNR, gone, seed).why).toMatch(/footnotes differ/);
  });
  it("#1191 B4: a footnote's text rewritten is refuted", async () => {
    const rewritten = doc(tnr, { foot: ["First note.", "Something else."] });
    expect(await verdict(TNR, rewritten, seed)).toBe("refuted");
    expect(oracle(TNR, rewritten, seed).why).toMatch(/footnotes differ/);
  });
  it("#1191 B4: an endnote rewritten is refuted", async () => {
    const rewritten = doc(tnr, { end: "Another endnote." });
    expect(await verdict(TNR, rewritten, seed)).toBe("refuted");
    expect(oracle(TNR, rewritten, seed).why).toMatch(/endnotes differ/);
  });
  it("#1191 B4: a comment rewritten is refuted", async () => {
    const rewritten = doc(tnr, { comment: "Ignore this." });
    expect(await verdict(TNR, rewritten, seed)).toBe("refuted");
    expect(oracle(TNR, rewritten, seed).why).toMatch(/comments differ/);
  });
  it("#1191 B4: a footnote reference removed with its note kept is refuted", async () => {
    const noRef = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}</w:p>`,
        `<w:p>${tnr(TEXTS[1] as string)}${ref("footnote", 2)}</w:p>`,
        `<w:p>${tnr(TEXTS[2] as string)}${ref("endnote", 1)}${ref("comment", 0)}</w:p>`,
      ].join(""),
      notes: {
        footnotes: SEP + note("footnote", 1, "First note.") + note("footnote", 2, "Second note."),
        endnotes: note("endnote", 1, "An endnote."),
        comments: note("comment", 0, "Check the date."),
      },
    });
    expect(await verdict(TNR, noRef, seed)).toBe("refuted");
    expect(oracle(TNR, noRef, seed).why).toMatch(/references to footnotes/);
  });
});

describe("#1191 round 3: text inside a complex field with no instruction is compared", () => {
  it("text appended in an unrelated paragraph inside an instruction-less field is refuted", async () => {
    const seed = docx({ body: TEXTS.map((t) => para(run(t))).join("") });
    const field = (t: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${tnr(t)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const saved = docx({
      body: [
        `<w:p>${tnr(TEXTS[0] as string)}${field(" Appended.")}</w:p>`,
        para(tnr(TEXTS[1] as string)),
        para(tnr(TEXTS[2] as string)),
      ].join(""),
    });
    expect(await verdict(TNR, saved, seed)).toBe("refuted");
  });
});

describe("#1191 seed item: 0e47de2a, a page number pushed right with a positional tab is not bottom left", () => {
  const PAGENUM = "0e47de2a-32e0-456c-a366-8c607ef7a9d2";
  const page = '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>';
  const doc = (footer: string) =>
    docx({
      body: para(run("Word processing")),
      sectPr: '<w:footerReference w:type="default" r:id="rIdF1"/>',
      footers: { rIdF1: footer },
    });
  const seed = docx({ body: para(run("Word processing")) });
  it("a page number at the start of a left-aligned footer line is verified", async () => {
    expect(await verdict(PAGENUM, doc(`<w:p>${page}</w:p>`), seed)).toBe("verified");
  });
  it("w:ptab before the number (the docx reader used to skip it) is refuted", async () => {
    const ptab = '<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/></w:r>';
    expect(await verdict(PAGENUM, doc(`<w:p>${ptab}${page}</w:p>`), seed)).toBe("refuted");
  });
});
