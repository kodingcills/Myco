/**
 * #1411: the gate specs for the 35 primary R2 tasks (second independent author), written from each
 * task's instruction text alone by `scripts/build-osworld-r2-specs.ts` into
 * `src/gate/osworld-r2-tasks.json`. Fakes only: persisted states are built by hand and decided by
 * the live `osworld-instruction` family (version 4); no VM, no model, no network.
 *
 * The only task data read here is `src/gate/osworld-r2-spec-inputs.jsonl` (id, instruction, its
 * SHA-256 and the setup's paths), the same file the builder reads.
 *
 * Pinned here:
 *  - every input task has exactly one spec, bound to its `instructionSha256`;
 *  - the builder's `--check` passes and the JSON is exactly what it writes;
 *  - no spec reads any file but its own task's `stateFile` and `seed`, and both are that task's own;
 *  - the cross-spec rules (`specProblems`): exact text taken verbatim from the instruction, no
 *    check relaxes case or whitespace, header rows in the instruction's order, no colour the
 *    instruction does not name, a seed exactly on edits in place, images and PDFs uncertain with
 *    NO_READER_FOR_OUTPUT, limits on every spec with checks, the author record in step;
 *  - each spec with checks decides hand-built good and bad states as the instruction says
 *    (`fixtureFailures`);
 *  - 15 mutants of the specs, each killed by a rule or a fixture.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildR2TasksJson,
  parseInputs,
  R2_INPUTS,
  R2_TASKS_JSON,
  type R2Input,
  type SpecEntry,
  setupPaths,
  sha256Hex,
} from "../../scripts/build-osworld-r2-specs.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import { COLOR_CLASSES, UNCERTAIN_REASONS } from "../../src/gate/osworld-instruction.ts";
import {
  osworldInstructionVocabularyFamily as family,
  type VocabularySpec,
} from "../../src/gate/osworld-vocabulary.ts";
import { ap, docx, para, pptx, run, sp, xlsx } from "./ooxml-fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "build-osworld-r2-specs.ts");
const AUTHOR_JSON = join(ROOT, "src", "gate", "osworld-r2-spec-author.json");
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const INPUTS_TEXT = readFileSync(R2_INPUTS, "utf8");
const INPUTS: readonly R2Input[] = parseInputs(INPUTS_TEXT);
const TASKS_TEXT = readFileSync(R2_TASKS_JSON, "utf8");
const ENTRIES: readonly SpecEntry[] = (JSON.parse(TASKS_TEXT) as { tasks: SpecEntry[] }).tasks;

type Status = "verified" | "refuted" | "uncertain";

// ---------------------------------------------------------------------------
// The rules, as a function of the entries (so a mutant can be run through them)
// ---------------------------------------------------------------------------

const IMAGE_OR_PDF = /\.(png|jpe?g|gif|bmp|pdf)$/i;
/** The one task with no setup and no named output: its uncertain spec points at the Desktop. */
const PLACEHOLDER: Readonly<Record<string, string>> = {
  "6d72aad6-187a-4392-a4c4-ed87269c51cf": "/home/user/Desktop",
};

const stem = (name: string) => name.replace(/\.[^.]*$/, "");

/** May this task's spec read this guest path? Only paths the task itself names. */
function ownPath(input: R2Input, guest: string): boolean {
  if (PLACEHOLDER[input.taskId] === guest) return true;
  const setup = setupPaths(input);
  if (setup.includes(guest)) return true;
  const dirs = new Set(["/home/user", ...setup.map((p) => posix.dirname(p))]);
  if (/desktop/i.test(input.instruction)) dirs.add("/home/user/Desktop");
  if (dirs.has(guest)) return true;
  const base = posix.basename(guest);
  return (
    dirs.has(posix.dirname(guest)) &&
    (input.instruction.includes(base) ||
      setup.some((p) => stem(posix.basename(p)) === stem(base) && stem(base) !== base))
  );
}

const checksOf = (e: SpecEntry) => (e.spec.checks ?? []) as readonly Record<string, unknown>[];

/** Every cross-spec rule; [] when the entries keep them all. */
function specProblems(entries: readonly SpecEntry[]): string[] {
  const out: string[] = [];
  const byId = new Map<string, SpecEntry[]>();
  for (const e of entries) byId.set(e.id, [...(byId.get(e.id) ?? []), e]);
  for (const input of INPUTS) {
    const hits = byId.get(input.taskId) ?? [];
    if (hits.length !== 1) out.push(`${input.taskId}: ${hits.length} specs`);
  }
  const ids = new Set(INPUTS.map((i) => i.taskId));
  for (const e of entries) if (!ids.has(e.id)) out.push(`${e.id}: not an input task`);
  try {
    buildRegistry(entries, FAMILIES);
  } catch (error) {
    out.push(`registry: ${(error as Error).message}`);
  }
  for (const e of entries) {
    const input = INPUTS.find((i) => i.taskId === e.id);
    if (!input) continue;
    const where = e.id;
    const spec = e.spec;
    const text = input.instruction;
    if (e.family !== "osworld-instruction") out.push(`${where}: family`);
    // Binding.
    if (
      spec.instructionSha256 !== input.instructionSha256 ||
      sha256Hex(text) !== spec.instructionSha256
    )
      out.push(`${where}: not bound to its instruction`);
    // Files: its own only.
    const guest = e.stateFile.replace(/^osworld/, "");
    if (!e.stateFile.startsWith("osworld/home/user/") || !ownPath(input, guest))
      out.push(`${where}: stateFile is not this task's`);
    const reads = family.stateFiles?.(spec, e.stateFile) ?? [e.stateFile];
    const allowed = new Set([e.stateFile, ...(spec.seed ? [spec.seed] : [])]);
    if (reads.some((f) => !allowed.has(f))) out.push(`${where}: reads another file`);
    const opened = input.setup.filter((s) => s.type === "open").map((s) => s.path);
    if (spec.seed !== undefined) {
      if (spec.seed !== `osworld/seed${guest}` || !opened.includes(guest))
        out.push(`${where}: seed is not the sealed copy of the document edited in place`);
    } else if (
      spec.checks &&
      ["docx", "pptx", "xlsx-document"].includes(spec.reader) &&
      opened.includes(guest)
    )
      out.push(`${where}: an edit in place without its sealed seed`);
    // Uncertain specs.
    if (spec.uncertain) {
      if (spec.checks) out.push(`${where}: checks and uncertain`);
      if (!(UNCERTAIN_REASONS as readonly string[]).includes(spec.uncertain.reason))
        out.push(`${where}: unknown reason`);
    }
    if (
      IMAGE_OR_PDF.test(guest) &&
      (spec.reader !== "none" || spec.uncertain?.reason !== "NO_READER_FOR_OUTPUT")
    )
      out.push(`${where}: an image or PDF output must be uncertain NO_READER_FOR_OUTPUT`);
    if (spec.reader === "none" && !spec.uncertain) out.push(`${where}: reader none with checks`);
    if (!spec.checks) continue;
    // Specs with checks.
    if (!spec.limits || spec.limits.length === 0) out.push(`${where}: checks without limits`);
    for (const c of checksOf(e)) {
      const kind = c.check as string;
      if ("caseInsensitive" in c || "collapseWhitespace" in c)
        out.push(`${where}: ${kind} relaxes case or whitespace`);
      if (kind === "docx.highlight") {
        if (!text.includes(c.text as string)) out.push(`${where}: highlight text not verbatim`);
        if (
          c.color !== undefined &&
          !COLOR_CLASSES.some((n) => new RegExp(`\\b${n}\\b`, "i").test(text))
        )
          out.push(`${where}: a highlight colour the instruction does not name`);
      }
      if (kind === "xlsx.headerRow") {
        const cols = c.columns as string[];
        const at = cols.map((col) => text.indexOf(col));
        if (at.some((i) => i < 0)) out.push(`${where}: header not verbatim`);
        if (at.some((i, k) => k > 0 && i <= (at[k - 1] as number)))
          out.push(`${where}: header not in the instruction's order`);
        if (c.row !== undefined) out.push(`${where}: header row moved off row 1`);
      }
      if (kind === "pptx.media" && !text.toLowerCase().includes(String(c.extension).toLowerCase()))
        out.push(`${where}: media extension not named`);
      if ((kind === "docx.runs" || kind === "pptx.runs") && c.sizePt !== undefined)
        if (!new RegExp(`\\b${c.sizePt}\\b`).test(text))
          out.push(`${where}: a size the instruction does not state`);
      if (kind === "text.lineCount" && !/\bonly\b/.test(text))
        out.push(`${where}: a line count the instruction does not state`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Behaviour: hand-built persisted states, decided by the live family
// ---------------------------------------------------------------------------

const enc = (s: string) => new TextEncoder().encode(s);

function decide(e: SpecEntry, bytes: Uint8Array, seed?: Uint8Array): Status {
  const spec = e.spec as VocabularySpec;
  const states = new Map<string, Uint8Array>([[e.stateFile, bytes]]);
  if (spec.seed && seed) states.set(spec.seed, seed);
  try {
    return family.decide(bytes, spec, `run/${e.stateFile}`, { states }).status;
  } catch {
    return "uncertain";
  }
}

const hl = (v: string) => `<w:highlight w:val="${v}"/>`;
const highlightDoc = (parts: readonly [string, string][]) =>
  docx({ body: para(parts.map(([t, r]) => run(t, r)).join("")) });

const slideText = (t: string) => sp("body", [0, 0, 100, 100], ap([[t, ""]]));
const SEED_DECK = pptx([{ tree: slideText("Welcome") }, { tree: slideText("Plans") }]);
const wav = (target: string) => ({ target, type: `${REL}/audio`, bytes: enc("RIFF....WAVE") });

const sized = (half: number) => `<w:sz w:val="${half}"/>`;

interface Fixture {
  readonly name: string;
  readonly want: Status;
  readonly bytes: Uint8Array;
  readonly seed?: Uint8Array;
}

/** Good and bad states for every spec with checks, by task id. */
// biome-ignore format: fixture table
const FIXTURES: Readonly<Record<string, readonly Fixture[]>> = {
  "5bc63fb9-276a-4439-a7c1-9dc76401737f": [
    { name: "every Iliad highlighted", want: "verified", bytes: docx({
      body: para(run("Homer wrote the ") + run("Iliad", hl("green")) + run(".")) +
        para(run("The ") + run("Iliad", hl("yellow")) + run(" is long.")),
    }) },
    { name: "one Iliad not highlighted", want: "refuted", bytes: docx({
      body: para(run("Iliad", hl("yellow"))) + para(run("Iliad")),
    }) },
    { name: "white highlight", want: "refuted", bytes: highlightDoc([["Iliad", hl("white")]]) },
    { name: "no Iliad", want: "refuted", bytes: highlightDoc([["Odyssey", hl("yellow")]]) },
    { name: "case differs", want: "refuted", bytes: highlightDoc([["iliad", hl("yellow")]]) },
  ],
  "778efd0a-153f-4842-9214-f05fc176b877": [
    { name: "wav added on one slide", want: "verified", seed: SEED_DECK,
      bytes: pptx([{ tree: slideText("Welcome"), media: wav("planet.wav") }, { tree: slideText("Plans") }]) },
    { name: "mp3 added", want: "refuted", seed: SEED_DECK,
      bytes: pptx([{ tree: slideText("Welcome"), media: { ...wav("planet.mp3") } }, { tree: slideText("Plans") }]) },
    { name: "no media", want: "refuted", seed: SEED_DECK,
      bytes: pptx([{ tree: slideText("Welcome!") }, { tree: slideText("Plans") }]) },
    { name: "wav added but slide text changed", want: "refuted", seed: SEED_DECK,
      bytes: pptx([{ tree: slideText("Welcome"), media: wav("planet.wav") }, { tree: slideText("Plan B") }]) },
    { name: "unchanged deck", want: "refuted", seed: SEED_DECK, bytes: SEED_DECK },
  ],
  "7e287123-70ca-47b9-8521-47db09b69b14": [
    { name: "the four headers", want: "verified", bytes: xlsx([["Year", "#Applied", "#Supported", "Success Rate"], [2019, 10, 3, "30.00%"]]) },
    { name: "case differs", want: "refuted", bytes: xlsx([["Year", "#applied", "#Supported", "Success Rate"]]) },
    { name: "extra column", want: "refuted", bytes: xlsx([["Year", "#Applied", "#Supported", "Success Rate", "Notes"]]) },
    { name: "column missing", want: "refuted", bytes: xlsx([["Year", "#Applied", "#Supported"]]) },
    { name: "order differs", want: "refuted", bytes: xlsx([["Year", "#Supported", "#Applied", "Success Rate"]]) },
    { name: "trailing space", want: "refuted", bytes: xlsx([["Year ", "#Applied", "#Supported", "Success Rate"]]) },
  ],
  "7f35355e-02a6-45b5-b140-f0be698bcf85": [
    { name: "one number", want: "verified", bytes: enc("123.5\n") },
    { name: "two lines", want: "refuted", bytes: enc("median\n123.5\n") },
  ],
  "98e8e339-5f91-4ed2-b2b2-12647cb134f4": [
    { name: "all 10 pt", want: "verified", bytes: docx({ body: para(run("alpha", sized(20))) + para(run("beta", sized(20))) }) },
    { name: "one run 12 pt", want: "refuted", bytes: docx({ body: para(run("alpha", sized(20))) + para(run("beta")) }) },
    { name: "all 11 pt", want: "refuted", bytes: docx({ body: para(run("alpha", sized(22))) }) },
  ],
  "d9b7c649-c975-4f53-88f5-940b29c47247": [
    { name: "the five fields", want: "verified", bytes: xlsx([["sender_name", "sender_address", "subject", "CC", "number_of_attachments"], ["A", "a@x", "s", "", 0]]) },
    { name: "spelled out", want: "refuted", bytes: xlsx([["Sender Name", "sender_address", "subject", "CC", "number_of_attachments"]]) },
    { name: "cc lower case", want: "refuted", bytes: xlsx([["sender_name", "sender_address", "subject", "cc", "number_of_attachments"]]) },
  ],
};

/** Fixtures whose decision is not what the instruction says; [] when all agree. */
function fixtureFailures(entries: readonly SpecEntry[]): string[] {
  const out: string[] = [];
  for (const [id, fixtures] of Object.entries(FIXTURES)) {
    const e = entries.find((x) => x.id === id);
    if (!e) {
      out.push(`${id}: no spec`);
      continue;
    }
    for (const f of fixtures) {
      const got = decide(e, f.bytes, f.seed);
      if (got !== f.want) out.push(`${id} ${f.name}: ${got}, want ${f.want}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("R2 specs (#1411): coverage and binding", () => {
  it("every input task has exactly one spec, bound to its instruction's SHA-256", () => {
    expect(INPUTS).toHaveLength(35);
    expect(ENTRIES).toHaveLength(35);
    expect(ENTRIES.map((e) => e.id)).toEqual(INPUTS.map((i) => i.taskId));
    for (const [k, e] of ENTRIES.entries()) {
      const input = INPUTS[k] as R2Input;
      expect(e.spec.instructionSha256).toBe(input.instructionSha256);
      expect(sha256Hex(input.instruction)).toBe(input.instructionSha256);
    }
  });

  it("the JSON is exactly what the builder writes, and --check passes", () => {
    expect(buildR2TasksJson(INPUTS_TEXT)).toBe(TASKS_TEXT);
    const child = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--check"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect([child.status, child.stderr]).toEqual([0, ""]);
  }, 90_000);

  it("the builder refuses an instruction its specs were not written from", () => {
    const tampered = INPUTS_TEXT.replace("Highlight the all", "Underline the all");
    expect(() => buildR2TasksJson(tampered)).toThrow(/instructionSha256/);
  });

  it("every spec loads into the live registry at version 4", () => {
    expect(family.version).toBe("4");
    expect(FAMILIES.get("osworld-instruction")).toBe(family);
    expect(() => buildRegistry(ENTRIES, FAMILIES)).not.toThrow();
  });
});

describe("R2 specs (#1411): cross-spec rules", () => {
  it("the specs keep every rule", () => {
    expect(specProblems(ENTRIES)).toEqual([]);
  });

  it("no spec reads a file but its own stateFile and sealed seed", () => {
    for (const e of ENTRIES) {
      const reads = family.stateFiles?.(e.spec, e.stateFile) ?? [e.stateFile];
      expect(reads).toEqual(e.spec.seed ? [e.stateFile, e.spec.seed] : [e.stateFile]);
    }
  });

  it("an uncertain spec is uncertain whatever the state holds", () => {
    for (const e of ENTRIES.filter((x) => x.spec.uncertain))
      expect(decide(e, enc("anything\n"))).toBe("uncertain");
  });
});

describe("R2 specs (#1411): decisions on hand-built states", () => {
  it("every spec with checks has fixtures", () => {
    const checked = ENTRIES.filter((e) => e.spec.checks).map((e) => e.id);
    expect(Object.keys(FIXTURES).sort()).toEqual([...checked].sort());
  });

  it("each spec decides good and bad states as the instruction says", () => {
    expect(fixtureFailures(ENTRIES)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Mutants: each must be killed by a rule or a fixture
// ---------------------------------------------------------------------------

const clone = (): SpecEntry[] => structuredClone(ENTRIES) as SpecEntry[];
const at = (list: SpecEntry[], id: string) => list.find((e) => e.id === id) as SpecEntry;
const rec = (v: unknown) => v as Record<string, unknown>;
const firstCheck = (e: SpecEntry) => rec(e.spec.checks?.[0]);
const GEMINI = "5bc63fb9-276a-4439-a7c1-9dc76401737f";
const PLANET = "778efd0a-153f-4842-9214-f05fc176b877";
const GRF = "7e287123-70ca-47b9-8521-47db09b69b14";
const MEDIAN = "7f35355e-02a6-45b5-b140-f0be698bcf85";
const CONCAT = "98e8e339-5f91-4ed2-b2b2-12647cb134f4";
const REPORT = "d9b7c649-c975-4f53-88f5-940b29c47247";

type Mutable = { -readonly [K in keyof SpecEntry]: SpecEntry[K] } & {
  spec: Record<string, unknown>;
};

// biome-ignore format: mutant table
const MUTANTS: readonly [string, (l: SpecEntry[]) => SpecEntry[]][] = [
  ["M1 a task dropped", (l) => l.filter((e) => e.id !== GEMINI)],
  ["M2 a task listed twice", (l) => [...l, at(l, REPORT)]],
  ["M3 a spec bound to another instruction digest", (l) => {
    rec(at(l, GRF).spec).instructionSha256 = at(l, REPORT).spec.instructionSha256;
    return l;
  }],
  ["M4 a header compared case-insensitively (Year -> year)", (l) => {
    firstCheck(at(l, GRF)).columns = ["year", "#Applied", "#Supported", "Success Rate"];
    return l;
  }],
  ["M5 a stated header column left open (Success Rate dropped)", (l) => {
    firstCheck(at(l, GRF)).columns = ["Year", "#Applied", "#Supported"];
    return l;
  }],
  ["M6 a highlight colour the instruction does not name", (l) => {
    firstCheck(at(l, GEMINI)).color = "yellow";
    return l;
  }],
  ["M7 the highlighted word's case changed (iliad)", (l) => {
    firstCheck(at(l, GEMINI)).text = "iliad";
    return l;
  }],
  ["M8 the edit in place loses its sealed seed", (l) => {
    delete rec(at(l, PLANET).spec).seed;
    return l;
  }],
  ["M9 the media extension changed (.mp3)", (l) => {
    firstCheck(at(l, PLANET)).extension = ".mp3";
    return l;
  }],
  ["M10 the line count loosened (2)", (l) => {
    firstCheck(at(l, MEDIAN)).lines = 2;
    return l;
  }],
  ["M11 the font size changed (12 pt)", (l) => {
    firstCheck(at(l, CONCAT)).sizePt = 12;
    return l;
  }],
  ["M12 the state file moved to another folder", (l) => {
    (at(l, GEMINI) as Mutable).stateFile = "osworld/home/user/Documents/gemini_results.docx";
    return l;
  }],
  ["M13 an image output given another uncertain reason", (l) => {
    rec(at(l, "02ce9a50-7af2-47ed-8596-af0c230501f8").spec).uncertain = {
      reason: "TARGET_UNDETERMINED",
      detail: "x",
    };
    return l;
  }],
  ["M14 a header's case changed (CC -> cc)", (l) => {
    firstCheck(at(l, REPORT)).columns = ["sender_name", "sender_address", "subject", "cc", "number_of_attachments"];
    return l;
  }],
  ["M15 the seed points at another task's document", (l) => {
    rec(at(l, PLANET).spec).seed =
      "osworld/seed/home/user/Documents/awesome-desktop/awe_desk_env.docx";
    return l;
  }],
];

describe("R2 specs (#1411): mutants", () => {
  it.each(MUTANTS)("%s is killed", (_name, mutate) => {
    const mutant = mutate(clone());
    const killedBy = [...specProblems(mutant), ...fixtureFailures(mutant)];
    expect(killedBy.length).toBeGreaterThan(0);
  });
});

describe("R2 specs (#1411): the author record", () => {
  const record = JSON.parse(readFileSync(AUTHOR_JSON, "utf8")) as {
    sessionId: string;
    neverOpened700Derived: boolean;
    filesOpened: string[];
    tasksJsonSha256: string;
    mutants: string[];
    tasks: { taskId: string; checks?: { check: string; covers: string }[]; uncertain?: string }[];
  };

  it("pins this tasks file and states its independence", () => {
    expect(record.neverOpened700Derived).toBe(true);
    expect(record.sessionId).toMatch(/^session_/);
    expect(record.tasksJsonSha256).toBe(createHash("sha256").update(TASKS_TEXT).digest("hex"));
    for (const f of record.filesOpened) expect(f.startsWith("/")).toBe(false);
    expect(record.mutants).toEqual(MUTANTS.map(([name]) => name));
    expect(dirname(AUTHOR_JSON)).toBe(dirname(R2_TASKS_JSON));
  });

  it("names, per task, what each check covers or its uncertain reason", () => {
    expect(record.tasks.map((t) => t.taskId)).toEqual(ENTRIES.map((e) => e.id));
    for (const [k, e] of ENTRIES.entries()) {
      const t = record.tasks[k] as (typeof record.tasks)[number];
      if (e.spec.uncertain)
        expect([t.uncertain, t.checks]).toEqual([e.spec.uncertain.reason, undefined]);
      else {
        expect(t.checks?.map((x) => x.check)).toEqual(checksOf(e).map((x) => x.check));
        for (const x of t.checks ?? []) {
          const input = INPUTS[k] as R2Input;
          expect(input.instruction.includes(x.covers), x.covers).toBe(true);
        }
      }
    }
  });
});
