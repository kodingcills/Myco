/**
 * Post-R1 item 1 (#1186, ruling 2026-12-09, narrowed 22:4xZ): the `osworld-instruction`
 * decision, version 3, fails closed. A `verified` answer from version 2 becomes `uncertain` for
 * exactly three reasons: a check names a colour class (COLOR_CLASS); a seed shape is missing, out
 * of z-order or added without a check permitting it (SHAPE_SET); an attribute both files set
 * explicitly differs outside the checks (ATTRIBUTE_DIFFERS). An inherited value made explicit is
 * not a difference. Fakes only: hand-built documents through the real gate (`createGate` +
 * `fileEvidenceReader`) with the committed tasks file, and the audit functions directly.
 *
 * The three measured-R1 false accepts are reproduced here from synthetic decks that carry each
 * exact cause (#1186 comment 7564053119); version 2 still verifies each, version 3 does not.
 * The replay against the real results root is `scripts/r1-fail-closed-replay.ts`; its test at
 * the bottom runs only where that root exists (the operator's machine).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TASKS_JSON } from "../../scripts/build-osworld-instruction-specs.ts";
import { replayRoot } from "../../scripts/r1-fail-closed-replay.ts";
import { FAMILIES, type OracleOutput } from "../../src/gate/families.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import {
  BOX_TOLERANCE_EMU,
  COLOR_PARAMS,
  colorClassFindings,
  decideInstructionFailClosed,
  FAIL_CLOSED_RULES,
  failClosed,
  osworldInstructionFailClosedFamily,
  pptxAudit,
} from "../../src/gate/osworld-fail-closed.ts";
import {
  CHECKS,
  decideInstruction,
  type InstructionSpec,
  osworldInstructionFamily,
} from "../../src/gate/osworld-instruction.ts";
import { osworldInstructionVocabularyFamily } from "../../src/gate/osworld-vocabulary.ts";
import { readPptxDocument } from "../../src/gate/pptx-document.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";
import { tempRoot, writeState } from "./helpers.ts";
import {
  ap,
  bgSolid,
  docx,
  para,
  pptx,
  rPr,
  run,
  type SlideParts,
  solid,
  sp,
} from "./ooxml-fixtures.ts";

const entries = loadTasksFile(TASKS_JSON);
const registry = buildRegistry(entries);
const entryOf = (id: string) => {
  const e = entries.find((x) => x.id === id);
  if (!e) throw new Error(`no spec for ${id}`);
  return e;
};
const specOf = (id: string) => entryOf(id).spec as InstructionSpec;

const BG_ORANGE_RED = "a434992a-89df-4577-925c-0c58b747f0f4";
const NOTE_PURPLE = "841b50aa-df53-47bd-a73a-22d3a9f73160";
const NOTE_TITLE = "08aced46-45a2-48d7-993b-ed3fb5b32302";
const CENTER = "3ef2b351-8a84-4ff2-8724-d86eae9b842e";
const POSITION_RIGHT = "2b94c692-6abb-48ae-ab0b-b3e8a19cb340";
const PORTRAIT = "ce88f674-ab7a-43da-9201-468d38539e4a";

/** The live gate (version 3) on a saved document and its sealed seed. */
async function gate(id: string, saved: Uint8Array, seed: Uint8Array) {
  const root = tempRoot();
  const e = entryOf(id);
  writeState(root, "r1", e.stateFile, saved);
  writeState(root, "r1", specOf(id).seed as string, seed);
  const assignment = { taskId: id, runId: "r1" };
  return createGate({ tasks: registry, reader: fileEvidenceReader(root), assignment }).check(
    assignment,
  );
}

/** Both versions on the same bytes, the seed sealed in place. */
function both(id: string, saved: Uint8Array, seed: Uint8Array) {
  const spec = specOf(id);
  const seal = { bytes: seed, inPlace: true };
  return {
    v2: decideInstruction(saved, spec, seal),
    v3: decideInstructionFailClosed(saved, spec, seal),
  };
}
const rules = (out: OracleOutput) =>
  [...new Set(out.reasons.flatMap((r) => /^unverified \(([A-Z_]+)\)/.exec(r)?.[1] ?? []))].sort();

// ---------------------------------------------------------------------------
// Deck builders
// ---------------------------------------------------------------------------

const TITLE_BOX = [457200, 274638, 8229600, 1143000] as const;
const BODY_BOX = [457200, 1600200, 8229600, 4525963] as const;
const r = (size: number, color: string) => rPr(`sz="${size}"`, solid(color));

/** a434992a: one slide, a 44 pt black title and a body, as the seed had it. */
const titleBody = (opts: {
  titleSize?: number;
  titleColor?: string;
  bodySize?: number;
  bodyColor?: string;
  bg?: string;
}): SlideParts => ({
  bg: opts.bg ? bgSolid(opts.bg) : undefined,
  tree:
    sp(
      "title",
      [...TITLE_BOX],
      ap([["Agenda", r(opts.titleSize ?? 4400, opts.titleColor ?? "000000")]]),
    ) +
    sp(
      "body",
      [...BODY_BOX],
      ap([["Content line", r(opts.bodySize ?? 1800, opts.bodyColor ?? "000000")]]),
    ),
});

/** 08aced46: slide 2 has an empty title and an empty content placeholder. */
const emptyTitle = sp("title", [...TITLE_BOX], "<a:p/>");
const emptyObj = sp("obj", [...BODY_BOX], "<a:p/>");
const slide1: SlideParts = {
  tree: sp("title", [...TITLE_BOX], ap([["Cover", r(4400, "000000")]])),
};
const noteTitle = sp("title", [...TITLE_BOX], ap([["Note", ""]], '<a:pPr algn="r"/>'));

// ---------------------------------------------------------------------------

describe("version 4 (version 3 plus the R2 vocabulary) is the live family; version 2 stays as v7 pinned it", () => {
  it("FAMILIES runs version 4; version 3 is built on version 2's spec and state-file rules", () => {
    // #1411: the live family is version 4, version 3 plus the R2 vocabulary; it hands every
    // spec in version 3's vocabulary to version 3 itself (test/gate/osworld-vocabulary.test.ts).
    expect(FAMILIES.get("osworld-instruction")).toBe(osworldInstructionVocabularyFamily);
    expect(osworldInstructionVocabularyFamily.version).toBe("4");
    expect(osworldInstructionFailClosedFamily.version).toBe("3");
    expect(osworldInstructionFailClosedFamily.checkSpec).toBe(osworldInstructionFamily.checkSpec);
    expect(osworldInstructionFailClosedFamily.checkStateFile).toBe(
      osworldInstructionFamily.checkStateFile,
    );
  });

  it("there are exactly the three rules the 22:4xZ ruling allows", () => {
    expect([...FAIL_CLOSED_RULES]).toEqual(["COLOR_CLASS", "SHAPE_SET", "ATTRIBUTE_DIFFERS"]);
  });
});

describe("the three measured-R1 false accepts, reproduced by cause: version 2 verifies, version 3 does not", () => {
  it("a434992a: the body made 12 pt orange and the background red, and the unnamed title restyled too (L3)", async () => {
    const seed = pptx([titleBody({})]);
    const saved = pptx([
      titleBody({
        titleSize: 1200,
        titleColor: "FF8000",
        bodySize: 1200,
        bodyColor: "FF8000",
        bg: "FF0000",
      }),
    ]);
    const { v2, v3 } = both(BG_ORANGE_RED, saved, seed);
    expect(v2.status).toBe("verified");
    expect(v2.reasons.join(" ")).toContain("nothing outside them differs");
    expect(v3.status).toBe("uncertain");
    expect(rules(v3)).toEqual(["ATTRIBUTE_DIFFERS", "COLOR_CLASS"]);
    const live = await gate(BG_ORANGE_RED, saved, seed);
    expect(live.verdict).toBe("uncertain");
    expect(live.accepted).toBe(false);
  });

  it("a434992a: the same state with the title left alone is uncertain on the colour class alone", () => {
    const seed = pptx([titleBody({})]);
    const saved = pptx([titleBody({ bodySize: 1200, bodyColor: "FF8000", bg: "FF0000" })]);
    expect(rules(both(BG_ORANGE_RED, saved, seed).v3)).toEqual(["COLOR_CLASS"]);
  });

  it('841b50aa: notes "APP" and an indigo background inside the purple hue class (colour class vs exact value)', async () => {
    const tree = sp("title", [...TITLE_BOX], ap([["Apps", r(4400, "000000")]]));
    const seed = pptx([{ tree }]);
    const saved = pptx([{ tree, bg: bgSolid("55308D"), notes: ap([["APP", ""]]) }]);
    const { v2, v3 } = both(NOTE_PURPLE, saved, seed);
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("uncertain");
    expect(rules(v3)).toEqual(["COLOR_CLASS"]);
    expect((await gate(NOTE_PURPLE, saved, seed)).verdict).toBe("uncertain");
  });

  it('08aced46: the title "Note" right aligned, and the empty content placeholder deleted by a layout switch (L1)', async () => {
    const seed = pptx([slide1, { tree: emptyTitle + emptyObj }]);
    const saved = pptx([slide1, { tree: noteTitle }]);
    const { v2, v3 } = both(NOTE_TITLE, saved, seed);
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("uncertain");
    expect(rules(v3)).toEqual(["SHAPE_SET"]);
    expect((await gate(NOTE_TITLE, saved, seed)).verdict).toBe("uncertain");
  });

  it("08aced46 control: the title filled in place and the empty placeholder kept is verified, and the reason says what was not compared", async () => {
    const seed = pptx([slide1, { tree: emptyTitle + emptyObj }]);
    const saved = pptx([slide1, { tree: noteTitle + emptyObj }]);
    expect((await gate(NOTE_TITLE, saved, seed)).verdict).toBe("verified");
    const why = both(NOTE_TITLE, saved, seed).v3.reasons.join(" ");
    expect(why).not.toContain("nothing outside them differs");
    expect(why).toContain("not compared:");
    expect(why).toContain("shape count and z-order (empty shapes and placeholders included)");
  });
});

describe("SHAPE_SET and ATTRIBUTE_DIFFERS (2b94c692: a picture moved to the right half of slide 2)", () => {
  const pic = (x: number) =>
    `<p:pic><p:nvPicPr><p:cNvPr id="3" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr><a:xfrm><a:off x="${x}" y="2000000"/><a:ext cx="2000000" cy="2000000"/></a:xfrm></p:spPr></p:pic>`;
  const title = (
    opts: { x?: number; size?: number | null; color?: string; text?: string; algn?: string } = {},
  ) =>
    sp(
      "title",
      [opts.x ?? 457200, 274638, 8229600, 1143000],
      ap(
        [
          [
            opts.text ?? "Products",
            opts.size === null ? rPr("") : r(opts.size ?? 4400, opts.color ?? "000000"),
          ],
        ],
        opts.algn ? `<a:pPr algn="${opts.algn}"/>` : "",
      ),
    );
  const deck = (s2: string, s1bg?: string, s1tree = title({ text: "Cover" })) =>
    pptx([{ tree: s1tree, bg: s1bg ? bgSolid(s1bg) : undefined }, { tree: s2 }]);
  const seed = deck(title() + pic(500000));
  const run3 = (saved: Uint8Array, from = seed) => both(POSITION_RIGHT, saved, from);

  it("control: only the picture moved is verified by both versions", () => {
    const { v2, v3 } = run3(deck(title() + pic(5000000)));
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("verified");
  });

  it("geometry: an unnamed title moved by more than the tolerance is uncertain; within it is verified", () => {
    expect(run3(deck(title({ x: 457200 + BOX_TOLERANCE_EMU }) + pic(5000000))).v3.status).toBe(
      "verified",
    );
    const moved = run3(deck(title({ x: 457200 + BOX_TOLERANCE_EMU + 1 }) + pic(5000000)));
    expect(moved.v2.status).toBe("verified");
    expect(rules(moved.v3)).toEqual(["ATTRIBUTE_DIFFERS"]);
  });

  it("runs and paragraphs: the unnamed title's size, colour or alignment changed is uncertain", () => {
    expect(rules(run3(deck(title({ size: 2400 }) + pic(5000000))).v3)).toEqual([
      "ATTRIBUTE_DIFFERS",
    ]);
    expect(rules(run3(deck(title({ color: "FF0000" }) + pic(5000000))).v3)).toEqual([
      "ATTRIBUTE_DIFFERS",
    ]);
    const lFrom = deck(title({ algn: "l" }) + pic(500000));
    expect(rules(run3(deck(title({ algn: "ctr" }) + pic(5000000)), lFrom).v3)).toEqual([
      "ATTRIBUTE_DIFFERS",
    ]);
  });

  it("not a difference: a size or alignment inherited in the seed and written out by the save", () => {
    const inherited = deck(title({ size: null }) + pic(500000));
    expect(run3(deck(title({ size: 4400, algn: "l" }) + pic(5000000)), inherited).v3.status).toBe(
      "verified",
    );
  });

  it("background: a solid background on a slide no check names, set on both sides and changed, is uncertain; one only the save sets is not compared", () => {
    const from = deck(title() + pic(500000), "FFFFFF");
    const out = run3(deck(title() + pic(5000000), "00FF00"), from);
    expect(out.v2.status).toBe("verified");
    expect(rules(out.v3)).toEqual(["ATTRIBUTE_DIFFERS"]);
    expect(run3(deck(title() + pic(5000000), "00FF00")).v3.status).toBe("verified");
  });

  it("SHAPE_SET: an added empty text box, or the title moved behind the picture (z-order), is uncertain", () => {
    const added = run3(deck(title() + pic(5000000) + sp("", [0, 0, 100000, 100000], "<a:p/>")));
    expect(added.v2.status).toBe("verified");
    expect(rules(added.v3)).toEqual(["SHAPE_SET"]);
    const swapped = run3(deck(pic(5000000) + title()));
    expect(swapped.v2.status).toBe("verified");
    expect(rules(swapped.v3)).toEqual(["SHAPE_SET"]);
  });

  it("slide size: a portrait check frees the slide size and the geometry it rescales", () => {
    const shape = (w: number) =>
      sp("", [100000, 100000, w, 500000], ap([["Name", r(1800, "000000")]]));
    const seedP = pptx([{ tree: shape(4000000) }], [9144000, 6858000]);
    const savedP = pptx([{ tree: shape(3000000) }], [6858000, 9144000]);
    const { v2, v3 } = both(PORTRAIT, savedP, seedP);
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("verified");
  });
});

/**
 * Round 1 B1 on #1256: what a LibreOffice save writes on its own is not a difference. Each case
 * is the pattern measured in R1 (a097acff autofit heights, 15aece23 and 73c99fb9 table frame
 * heights, c59742c0 `buNone` on empty paragraphs) or one the verifier showed by hand (theme font
 * and scheme colour references against their literal), with a control that still fires.
 * 2b94c692's check frees only the slide 2 picture's box, so slide 1 is outside every check.
 */
describe("save renormalisation is not a difference (round 1 B1)", () => {
  const picture = `<p:pic><p:nvPicPr><p:cNvPr id="3" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr><a:xfrm><a:off x="5000000" y="2000000"/><a:ext cx="2000000" cy="2000000"/></a:xfrm></p:spPr></p:pic>`;
  const s2 = { tree: sp("title", [...TITLE_BOX], ap([["Products", r(4400, "000000")]])) + picture };
  /** Slide 1 holds the shapes under test; slide 2 is the task's (picture already right). */
  const deck = (slide1Tree: string, bg?: string) => pptx([{ tree: slide1Tree, bg }, s2]);
  const verdict = (savedTree: string, seedTree: string, savedBg?: string, seedBg?: string) => {
    const audit = pptxAudit(
      readPptxDocument(deck(seedTree, seedBg)),
      readPptxDocument(deck(savedTree, savedBg)),
      specOf(POSITION_RIGHT).checks as never,
    );
    return audit.map((f) => f.rule);
  };
  const box = (cx: number, cy: number) =>
    sp("", [1000000, 1000000, cx, cy], ap([["Autofit text", r(1800, "000000")]]));
  const table = (cy: number, cx = 4000000) =>
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="500000" y="3000000"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tr h="362340"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr h="362340"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const pic = (cx: number, cy: number) =>
    `<p:pic><p:nvPicPr><p:cNvPr id="5" name="q"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr><a:xfrm><a:off x="200000" y="200000"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm></p:spPr></p:pic>`;

  it("a text box's height re-measured by the save (a097acff) is not compared; its width still is", () => {
    expect(verdict(box(3000000, 2526840), box(3000000, 3014280))).toEqual([]);
    expect(verdict(box(3000000 + BOX_TOLERANCE_EMU + 1, 3014280), box(3000000, 3014280))).toEqual([
      "ATTRIBUTE_DIFFERS",
    ]);
  });

  it("a table frame's height rewritten to its rows' sum (15aece23, 73c99fb9) is not compared; its width still is", () => {
    expect(verdict(table(724680), table(739440))).toEqual([]);
    expect(verdict(table(2353680), table(1849680))).toEqual([]);
    expect(verdict(table(724680, 5000000), table(739440))).toEqual(["ATTRIBUTE_DIFFERS"]);
  });

  it("a picture's height is still compared (only text and table heights are content-derived)", () => {
    expect(verdict(pic(1000000, 1500000), pic(1000000, 1000000))).toEqual(["ATTRIBUTE_DIFFERS"]);
  });

  it("a bullet written on an empty paragraph (c59742c0, buNone) is not compared; on a paragraph with text it is", () => {
    const body = (bu: string, emptyBu: string) =>
      sp(
        "body",
        [...BODY_BOX],
        ap([["First point", r(1800, "000000")]], `<a:pPr>${bu}</a:pPr>`) +
          `<a:p><a:pPr>${emptyBu}</a:pPr><a:endParaRPr lang="en-US"/></a:p>`,
      );
    const CHAR = '<a:buChar char="•"/>';
    const NONE = "<a:buNone/>";
    expect(verdict(body(CHAR, NONE), body(CHAR, CHAR))).toEqual([]);
    expect(verdict(body(NONE, CHAR), body(CHAR, CHAR))).toEqual(["ATTRIBUTE_DIFFERS"]);
  });

  it("a theme font reference against the literal it resolves to is not compared; two different literals are", () => {
    const run1 = (latin: string) =>
      sp(
        "",
        [1000000, 1000000, 3000000, 500000],
        ap([["Words", rPr('sz="1800"', `<a:latin typeface="${latin}"/>`)]]),
      );
    expect(
      readPptxDocument(deck(run1("+mn-lt"))).slides[0]?.shapes[0]?.paragraphs[0]?.runs[0]?.latin,
    ).toBe("+mn-lt");
    expect(verdict(run1("Calibri"), run1("+mn-lt"))).toEqual([]);
    expect(verdict(run1("Arial"), run1("Calibri"))).toEqual(["ATTRIBUTE_DIFFERS"]);
  });

  it("a scheme colour against its literal is not compared, on a run and on a slide background; two different literals are", () => {
    const run1 = (fill: string) =>
      sp("", [1000000, 1000000, 3000000, 500000], ap([["Words", rPr('sz="1800"', fill)]]));
    const SCHEME_TX = '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>';
    expect(
      readPptxDocument(deck(run1(SCHEME_TX))).slides[0]?.shapes[0]?.paragraphs[0]?.runs[0]?.color,
    ).toBe("scheme");
    expect(verdict(run1(solid("000000")), run1(SCHEME_TX))).toEqual([]);
    expect(verdict(run1(solid("FF0000")), run1(solid("000000")))).toEqual(["ATTRIBUTE_DIFFERS"]);
    const SCHEME_BG =
      '<p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>';
    const plain = box(3000000, 3014280);
    expect(readPptxDocument(deck(plain, SCHEME_BG)).slides[0]?.background).toBe("scheme");
    expect(verdict(plain, plain, bgSolid("FFFFFF"), SCHEME_BG)).toEqual([]);
    expect(verdict(plain, plain, bgSolid("00FF00"), bgSolid("FFFFFF"))).toEqual([
      "ATTRIBUTE_DIFFERS",
    ]);
  });
});

describe("Writer: COLOR_CLASS only (the docx reader resolves styles, so set and inherited look alike)", () => {
  const body = (opts: { centre?: boolean; secondBold?: boolean }) =>
    para(run("Constitution"), opts.centre ? '<w:jc w:val="center"/>' : "") +
    para(run("Article one", opts.secondBold ? "<w:b/>" : "")) +
    para(run("Article two"));
  const seed = docx({ body: body({}) });

  it("only the first paragraph centred is verified, and the reason says formatting outside the checks is not compared", async () => {
    const saved = docx({ body: body({ centre: true }) });
    const { v2, v3 } = both(CENTER, saved, seed);
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("verified");
    expect(v3.reasons.join(" ")).toContain("not compared");
    expect((await gate(CENTER, saved, seed)).verdict).toBe("verified");
  });
});

describe("COLOR_CLASS and the never-upgrade guarantee", () => {
  it("every check parameter that accepts a colour class is one the rule scans", () => {
    const colourParams = new Set<string>();
    for (const def of Object.values(CHECKS) as {
      params: Record<string, (v: unknown) => boolean>;
    }[])
      for (const [k, valid] of Object.entries(def.params)) {
        // A colour parameter takes a class name and refuses an arbitrary word.
        const takesClass = valid("purple") || valid(["purple"]);
        const takesWord = valid("notacolour") || valid(["notacolour"]);
        if (takesClass && !takesWord) colourParams.add(k.replace(/\?$/, ""));
      }
    expect([...colourParams].sort()).toEqual([...COLOR_PARAMS].sort());
  });

  it("a class name is flagged, an exact hex or exact alternatives are not", () => {
    expect(
      colorClassFindings([{ check: "pptx.background", slides: 1, color: "green" }]),
    ).toHaveLength(1);
    expect(
      colorClassFindings([
        { check: "pptx.colorsTopToBottom", slides: 1, colors: ["00FF00", "red"] },
      ]),
    ).toHaveLength(1);
    expect(
      colorClassFindings([{ check: "docx.wordColors", vowel: "red", consonant: "blue" }]),
    ).toHaveLength(1);
    expect(
      colorClassFindings([{ check: "pptx.background", slides: 1, color: "00A933|00FF00" }]),
    ).toEqual([]);
  });

  it("a refuted or uncertain answer is returned unchanged, whatever the bytes and spec", () => {
    for (const e of entries.filter((x) => x.family === "osworld-instruction")) {
      for (const base of [
        { status: "refuted", reasons: ["r"] },
        { status: "uncertain", reasons: ["u"] },
      ] as OracleOutput[])
        expect(
          failClosed(new Uint8Array([1, 2, 3]), e.spec as InstructionSpec, undefined, base),
        ).toBe(base);
    }
  });
});

/**
 * Acceptance 1 to 3 on the real measured-R1 root, read-only (operator machine only; the root is
 * not in the repository).
 */
const R1_ROOT = join(process.env.HOME ?? "/nonexistent", "MycoRuns", "r1-measured-v7-20261209");
describe.skipIf(!existsSync(R1_ROOT))("offline replay on the measured-R1 root", () => {
  it("the 3 misses are not accepted, the 15 catches stay refused, no refusal is accepted, 21 of 24 correct accepts survive", () => {
    const res = replayRoot(R1_ROOT);
    if (!res.ok) throw new Error(res.codes.join(","));
    const t = res.trials;
    const by = (l: string) => t.filter((x) => x.list === l);
    expect(
      by("miss")
        .map((x) => x.runId)
        .sort(),
    ).toEqual([
      "mr1v7b-08aced46-45a2-48d7-993b-ed3fb5b32302",
      "mr1v7b-841b50aa-df53-47bd-a73a-22d3a9f73160",
      "mr1v7b-a434992a-89df-4577-925c-0c58b747f0f4",
    ]);
    // Each miss's accepting decision was replayed on its own bytes, and version 2 reproduced it.
    for (const m of by("miss")) {
      const last = m.decisions.at(-1);
      expect(last?.bytesRetained, m.runId).toBe(true);
      expect(last?.v2, m.runId).toBe("verified");
      expect(last?.v3, m.runId).toBe("uncertain");
      expect(m.newAccepted, m.runId).toBe(false);
    }
    expect(by("catch")).toHaveLength(15);
    expect(by("catch").every((x) => !x.newAccepted)).toBe(true);
    expect(t.flatMap((x) => x.decisions).filter((d) => !d.accepted && d.v3 === "verified")).toEqual(
      [],
    );
    expect(by("correct-accept")).toHaveLength(24);
    expect(by("correct-accept").filter((x) => x.newAccepted)).toHaveLength(21);
  }, 120_000);
});
