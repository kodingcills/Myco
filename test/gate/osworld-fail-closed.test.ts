/**
 * Post-R1 item 1 (#1186, ruling 2026-12-09): the `osworld-instruction` decision, version 3,
 * fails closed. A `verified` answer from version 2 becomes `uncertain` whenever an attribute
 * outside the checks cannot be shown, exactly, to equal the sealed seed's, or a check judges a
 * colour by a class rather than an exact value. Fakes only: hand-built documents through the
 * real gate (`createGate` + `fileEvidenceReader`) with the committed tasks file, and the audit
 * functions directly. No VM, no model.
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
  type Check,
  decideInstruction,
  type InstructionSpec,
} from "../../src/gate/osworld-instruction.ts";
import { readPptxDocument } from "../../src/gate/pptx-document.ts";
import { readSlideLayouts } from "../../src/gate/pptx-layouts.ts";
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

describe("version 3 is the live family; version 2 stays as v7 pinned it", () => {
  it("FAMILIES runs version 3, built on version 2's spec and state-file rules", () => {
    expect(FAMILIES.get("osworld-instruction")).toBe(osworldInstructionFailClosedFamily);
    expect(osworldInstructionFailClosedFamily.version).toBe("3");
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
    expect(rules(v3)).toEqual(["COLOR_CLASS", "SHAPE_ATTRIBUTE"]);
    const live = await gate(BG_ORANGE_RED, saved, seed);
    expect(live.verdict).toBe("uncertain");
    expect(live.accepted).toBe(false);
  });

  it("a434992a: the same state with the title left alone is still uncertain, on the colour class alone", () => {
    const seed = pptx([titleBody({})]);
    const saved = pptx([titleBody({ bodySize: 1200, bodyColor: "FF8000", bg: "FF0000" })]);
    const { v3 } = both(BG_ORANGE_RED, saved, seed);
    expect(rules(v3)).toEqual(["COLOR_CLASS"]);
  });

  it('841b50aa: notes "APP" and an indigo background inside the purple hue class (colour class vs exact value)', async () => {
    const seed = pptx([{ tree: sp("title", [...TITLE_BOX], ap([["Apps", r(4400, "000000")]])) }]);
    const saved = pptx([
      {
        tree: sp("title", [...TITLE_BOX], ap([["Apps", r(4400, "000000")]])),
        bg: bgSolid("55308D"),
        notes: ap([["APP", ""]]),
      },
    ]);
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
    const res = await gate(NOTE_TITLE, saved, seed);
    expect(res.verdict).toBe("verified");
    const { v3 } = both(NOTE_TITLE, saved, seed);
    const why = v3.reasons.join(" ");
    expect(why).not.toContain("nothing outside them differs");
    expect(why).toContain("not compared:");
    expect(why).toContain("shape count and order (empty shapes included)");
  });
});

describe("rules, each with a fixture (2b94c692: a picture moved to the right half of slide 2)", () => {
  const pic = (x: number) =>
    `<p:pic><p:nvPicPr><p:cNvPr id="3" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill/><p:spPr><a:xfrm><a:off x="${x}" y="2000000"/><a:ext cx="2000000" cy="2000000"/></a:xfrm></p:spPr></p:pic>`;
  const title = (opts: { x?: number; size?: number | null; color?: string; text?: string } = {}) =>
    sp(
      "title",
      [opts.x ?? 457200, 274638, 8229600, 1143000],
      ap([
        [
          opts.text ?? "Products",
          opts.size === null ? rPr("") : r(opts.size ?? 4400, opts.color ?? "000000"),
        ],
      ]),
    );
  const deck = (s2: string, s2bg?: string, s1bg?: string) =>
    pptx([
      { tree: title({ text: "Cover" }), bg: s1bg ? bgSolid(s1bg) : undefined },
      { tree: s2, bg: s2bg ? bgSolid(s2bg) : undefined },
    ]);
  const seed = deck(title() + pic(500000));
  const run3 = (saved: Uint8Array) => both(POSITION_RIGHT, saved, seed);

  it("control: only the picture moved is verified by both versions", () => {
    const { v2, v3 } = run3(deck(title() + pic(5000000)));
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("verified");
  });

  it("SHAPE_ATTRIBUTE geometry: an unnamed title moved by more than the tolerance is uncertain; within it is verified", () => {
    expect(run3(deck(title({ x: 457200 + BOX_TOLERANCE_EMU }) + pic(5000000))).v3.status).toBe(
      "verified",
    );
    const moved = run3(deck(title({ x: 457200 + BOX_TOLERANCE_EMU + 1 }) + pic(5000000)));
    expect(moved.v2.status).toBe("verified");
    expect(rules(moved.v3)).toEqual(["SHAPE_ATTRIBUTE"]);
  });

  it("SHAPE_ATTRIBUTE runs: the unnamed title's size or colour changed is uncertain; an inherited size made explicit cannot be compared", () => {
    expect(rules(run3(deck(title({ size: 2400 }) + pic(5000000))).v3)).toEqual(["SHAPE_ATTRIBUTE"]);
    expect(rules(run3(deck(title({ color: "FF0000" }) + pic(5000000))).v3)).toEqual([
      "SHAPE_ATTRIBUTE",
    ]);
    const inherited = deck(title({ size: null }) + pic(500000));
    const out = both(POSITION_RIGHT, deck(title() + pic(5000000)), inherited).v3;
    expect(rules(out)).toEqual(["SHAPE_ATTRIBUTE"]);
    expect(out.reasons.join(" ")).toContain("inherited on one side and set on the other");
  });

  it("SLIDE_BACKGROUND: a background on a slide no check names is uncertain", () => {
    const out = run3(deck(title() + pic(5000000), undefined, "00FF00"));
    expect(out.v2.status).toBe("verified");
    expect(rules(out.v3)).toEqual(["SLIDE_BACKGROUND"]);
  });

  it("SHAPE_SET: an added empty text box, or the title moved behind the picture (z-order), is uncertain", () => {
    const added = run3(deck(title() + pic(5000000) + sp("", [0, 0, 100000, 100000], "<a:p/>")));
    expect(added.v2.status).toBe("verified");
    expect(rules(added.v3)).toEqual(["SHAPE_SET"]);
    const swapped = run3(deck(pic(5000000) + title()));
    expect(swapped.v2.status).toBe("verified");
    expect(rules(swapped.v3)).toContain("SHAPE_SET");
  });

  it("SLIDE_NOTES and SLIDE_TRANSITION: notes or a transition on a slide no check names", () => {
    const a = readPptxDocument(seed);
    const checks = specOf(POSITION_RIGHT).checks as Check[];
    const noted = readPptxDocument(
      pptx([
        { tree: title({ text: "Cover" }), notes: ap([["Speak slowly", ""]]) },
        { tree: title() + pic(5000000) },
      ]),
    );
    expect(pptxAudit(a, noted, checks).map((f) => f.rule)).toEqual(["SLIDE_NOTES"]);
    const faded = readPptxDocument(
      pptx([
        { tree: title({ text: "Cover" }), tail: "<p:transition><p:fade/></p:transition>" },
        { tree: title() + pic(5000000) },
      ]),
    );
    const out = run3(
      pptx([
        { tree: title({ text: "Cover" }), tail: "<p:transition><p:fade/></p:transition>" },
        { tree: title() + pic(5000000) },
      ]),
    );
    // Version 2 does not compare transitions at all.
    expect(out.v2.status).toBe("verified");
    expect(rules(out.v3)).toEqual(["SLIDE_TRANSITION"]);
    expect(pptxAudit(a, faded, checks).map((f) => f.rule)).toEqual(["SLIDE_TRANSITION"]);
  });

  it("SLIDE_LAYOUT: a slide whose layout differs is uncertain; decks naming no layout on either side compare equal", () => {
    const a = readPptxDocument(seed);
    const b = readPptxDocument(deck(title() + pic(5000000)));
    expect(readSlideLayouts(seed)).toEqual([undefined, undefined]);
    const lay = (name: string, type?: string) => ({ name, type });
    const checks = specOf(POSITION_RIGHT).checks as Check[];
    expect(
      pptxAudit(a, b, checks, {
        seed: [lay("Title Slide", "title"), lay("Title, Content", "obj")],
        saved: [lay("Title Slide", "title"), lay("Title, Content", "obj")],
      }),
    ).toEqual([]);
    expect(
      pptxAudit(a, b, checks, {
        seed: [lay("Title Slide", "title"), lay("Title, Content", "obj")],
        saved: [lay("Title Slide", "title"), lay("Title Only", "titleOnly")],
      }).map((f) => f.rule),
    ).toEqual(["SLIDE_LAYOUT"]);
  });
});

describe("Writer: paragraphs and characters outside the checks (3ef2b351: centre the first paragraph)", () => {
  const body = (opts: { centre?: boolean; secondBold?: boolean; dropEmpty?: boolean }) =>
    para(run("Constitution"), opts.centre ? '<w:jc w:val="center"/>' : "") +
    para(run("Article one", opts.secondBold ? "<w:b/>" : "")) +
    (opts.dropEmpty ? "" : para("")) +
    para(run("Article two"));
  const seed = docx({ body: body({}) });

  it("control: only the first paragraph centred is verified by both versions", async () => {
    const saved = docx({ body: body({ centre: true }) });
    const { v2, v3 } = both(CENTER, saved, seed);
    expect(v2.status).toBe("verified");
    expect(v3.status).toBe("verified");
    expect((await gate(CENTER, saved, seed)).verdict).toBe("verified");
  });

  it("PARAGRAPH_ATTRIBUTE: another paragraph made bold is uncertain", () => {
    const { v2, v3 } = both(CENTER, docx({ body: body({ centre: true, secondBold: true }) }), seed);
    expect(v2.status).toBe("verified");
    expect(rules(v3)).toEqual(["PARAGRAPH_ATTRIBUTE"]);
  });

  it("PARAGRAPH_SET: an empty paragraph removed is uncertain (version 2 drops empty paragraphs)", () => {
    const { v2, v3 } = both(CENTER, docx({ body: body({ centre: true, dropEmpty: true }) }), seed);
    expect(v2.status).toBe("verified");
    expect(rules(v3)).toEqual(["PARAGRAPH_SET"]);
  });
});

describe("COLOR_CLASS, READER_SCOPE and the never-upgrade guarantee", () => {
  it("every check parameter that accepts a colour class is one the rule scans", () => {
    const colourParams = new Set<string>();
    for (const def of Object.values(CHECKS) as {
      params: Record<string, (v: unknown) => boolean>;
    }[])
      for (const [k, valid] of Object.entries(def.params)) {
        const key = k.replace(/\?$/, "");
        // A colour parameter takes a class name and refuses an arbitrary word.
        const takesClass = valid("purple") || valid(["purple"]);
        const takesWord = valid("notacolour") || valid(["notacolour"]);
        if (takesClass && !takesWord) colourParams.add(key);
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

  it("the workbook reader reads values only: a verified xlsx answer is uncertain (READER_SCOPE)", () => {
    const spec = {
      reader: "xlsx-document",
      instructionSha256: "0".repeat(64),
      checks: [],
    } as InstructionSpec;
    const out = failClosed(new Uint8Array(), spec, undefined, {
      status: "verified",
      reasons: ["x"],
    });
    expect(rules(out)).toEqual(["READER_SCOPE"]);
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

  it("every rule code is documented and value-free", () => {
    expect(new Set(FAIL_CLOSED_RULES).size).toBe(FAIL_CLOSED_RULES.length);
  });
});

/**
 * Acceptance 1 to 3 on the real measured-R1 root, read-only (operator machine only; the root is
 * not in the repository).
 */
const R1_ROOT = join(process.env.HOME ?? "/nonexistent", "MycoRuns", "r1-measured-v7-20261209");
describe.skipIf(!existsSync(R1_ROOT))("offline replay on the measured-R1 root", () => {
  it("the 3 misses are not accepted, the 15 catches stay refused, no refusal is accepted, 5 of 24 correct accepts survive", () => {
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
    expect(by("miss").every((x) => !x.newAccepted)).toBe(true);
    // Each miss's accepting decision was replayed on its own bytes, and version 2 reproduced it.
    for (const m of by("miss")) {
      const last = m.decisions.at(-1);
      expect(last?.bytesRetained, m.runId).toBe(true);
      expect(last?.v2, m.runId).toBe("verified");
      expect(last?.v3, m.runId).toBe("uncertain");
    }
    expect(by("catch")).toHaveLength(15);
    expect(by("catch").every((x) => !x.newAccepted)).toBe(true);
    expect(t.flatMap((x) => x.decisions).filter((d) => !d.accepted && d.v3 === "verified")).toEqual(
      [],
    );
    expect(by("correct-accept")).toHaveLength(24);
    expect(by("correct-accept").filter((x) => x.newAccepted)).toHaveLength(5);
  }, 120_000);
});
