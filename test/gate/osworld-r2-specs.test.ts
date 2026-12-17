/**
 * #1411: the R2 gate specs (35 OSWorld tasks, family `osworld-instruction`), written by the
 * independent R2 spec author from each task's instruction text alone. Fakes only: no VM, no
 * model. The only task data read is `src/gate/osworld-r2-spec-inputs.jsonl`.
 *
 * `problems()` below is the whole contract: coverage and instruction binding, the builder's
 * output, which files a spec reads, and every authoring rule (lead ruling
 * outer-20261217T0943Z-r2-gate-spec-path) a test can check across all specs. The real specs
 * have no problem; each mutant at the end has at least one.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildEntries,
  buildR2TasksJson,
  type CheckRow,
  INPUTS_JSONL,
  isCurrent,
  R2_ROWS,
  R2_TASKS_JSON,
  type R2Input,
  type R2Row,
  readInputs,
  type SpecEntry,
  setupOpen,
  sha256,
  stateProblem,
} from "../../scripts/build-osworld-r2-specs.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import { buildRegistry } from "../../src/gate/gate.ts";
import {
  type Check,
  decideInstruction,
  type InstructionSpec,
  instructionSpecProblem,
  osworldInstructionFamily,
  UNCERTAIN_REASONS,
} from "../../src/gate/osworld-instruction.ts";
import { loadTasksFile } from "../../src/gate/tasks.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "build-osworld-r2-specs.ts");

const inputs = readInputs();
const entries = loadTasksFile(R2_TASKS_JSON) as SpecEntry[];

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

/** Check kinds that fold whitespace or case before comparing text (see osworld-instruction.ts). */
const LOOSE_TEXT_KINDS = new Set([
  "docx.containsText", // collapses and trims whitespace
  "pptx.text", // collapses and trims whitespace
  "pptx.notes", // collapses and trims whitespace
  "pptx.table", // trims the first row's cells and the slide title
]);
/** Words by which an instruction permits a looser text comparison. */
const ALLOWS_LOOSE =
  /case[- ]insensitive|ignor(e|ing) (the )?(case|capitali[sz]ation|whitespace|spaces)/i;
/** Check parameters that pin text the instruction asks for. */
const TEXT_PARAMS = ["text", "equals", "contains", "slideTitled", "firstRow"];
/** Check parameters that are thresholds or counts the instruction must state. */
const NUMBER_PARAMS = ["sizePt", "heightCm", "widthCm", "rows", "cols"];
const READER_EXT: Record<string, string> = {
  "xlsx-document": ".xlsx",
  docx: ".docx",
  pptx: ".pptx",
};
const SEALED = new Set(["xlsx-document", "docx", "pptx"]);

const slidesKey = (c: Check) => JSON.stringify(c.slides ?? null);

/** Authoring-rule problems of one spec (empty when it keeps every rule). */
function ruleProblems(entry: SpecEntry, row: R2Row, input: R2Input): string[] {
  const out: string[] = [];
  const say = (rule: string) => out.push(`${entry.id}: ${rule}`);
  const spec = entry.spec;
  const text = input.instruction;
  // Every phrase a check or a reason rests on is in the instruction, verbatim and case-sensitive.
  const rows: readonly CheckRow[] = "checks" in row.body ? row.body.checks : [];
  const phrases = "checks" in row.body ? rows.flatMap((c) => c.phrases) : row.body.phrases;
  if (phrases.length === 0) say("no instruction phrase grounds the spec");
  for (const p of phrases)
    if (p === "" || !text.includes(p)) say(`phrase not in instruction: ${p}`);
  if (rows.some((c) => c.phrases.length === 0)) say("a check covers no instruction phrase");
  // Reader and output.
  const ext = extname(entry.stateFile).toLowerCase();
  if (spec.uncertain?.reason === "NO_READER_FOR_OUTPUT") {
    if (spec.reader !== "none") say("an output no reader reads must name reader none");
    if (Object.values(READER_EXT).includes(ext)) say("a document a reader reads is not NO_READER");
  }
  if (spec.reader !== "none" && READER_EXT[spec.reader] !== ext)
    say("the reader does not read the state file's kind");
  if (spec.uncertain) {
    if (!(UNCERTAIN_REASONS as readonly string[]).includes(spec.uncertain.reason))
      say("unknown uncertain reason");
    if (spec.uncertain.detail.trim().length < 20) say("the uncertain detail does not say why");
    if (spec.seed !== undefined) say("a spec with no checks reads no seed");
    return out;
  }
  const checks = spec.checks ?? [];
  // Text is pinned exactly: no check that folds case or whitespace, unless the instruction allows it.
  for (const c of checks)
    if (LOOSE_TEXT_KINDS.has(c.check) && !ALLOWS_LOOSE.test(text))
      say(`${c.check} folds whitespace or case and the instruction does not allow it`);
  // Text a check pins appears verbatim in the phrases it covers.
  for (const [i, c] of checks.entries()) {
    const covered = (rows[i]?.phrases ?? []).join("\n");
    for (const key of TEXT_PARAMS) {
      const v = c[key];
      const values = Array.isArray(v) ? v : v === undefined ? [] : [v];
      for (const s of values)
        if (typeof s !== "string" || !covered.includes(s))
          say(`${c.check}.${key} is not the instruction's text`);
    }
    // Thresholds and counts come from the instruction, never looser.
    for (const key of NUMBER_PARAMS) {
      const v = c[key];
      if (v === undefined) continue;
      if (!new RegExp(`(^|[^0-9.])${String(v).replace(".", "\\.")}([^0-9]|$)`).test(covered))
        say(`${c.check}.${key} is not a number the instruction states`);
    }
  }
  // Every table cell the instruction asks for is named: the vocabulary pins every cell only for
  // an empty table (docx.emptyTable); a pptx.table check must at least pin its rows and columns.
  for (const c of checks)
    if (c.check === "pptx.table" && (c.rows === undefined || c.cols === undefined))
      say("a table check pins neither its rows nor its columns");
  if (/\btable\b/i.test(text) && !checks.some((c) => c.check === "docx.emptyTable"))
    say("no check kind pins every cell of the table the instruction asks for");
  // A media item's identity: the vocabulary has no digest parameter, so a media check cannot pin it.
  for (const c of checks) if (c.check === "pptx.media") say("pptx.media pins no content digest");
  // A picture task pins the picture's size AND position.
  for (const c of checks)
    if (
      c.check === "pptx.pictureSize" &&
      !checks.some(
        (d) =>
          d.check === "pptx.position" && d.shape === "picture" && slidesKey(d) === slidesKey(c),
      )
    )
      say("a picture's size is pinned without its position");
  // Structural properties the instruction states are pinned.
  if (/page break|blank page/i.test(text) && !checks.some((c) => c.check === "docx.blankPageAtEnd"))
    say("the page break the instruction states is not pinned");
  // A spec with checks on a document compares the sealed seed the setup opened.
  if (SEALED.has(spec.reader) && spec.seed !== `osworld/seed${setupOpen(input)}`)
    say("the spec does not seal the document the setup opened");
  return out;
}

/** Every problem with a spec set (empty for the committed specs). */
function problems(
  es: readonly SpecEntry[],
  rows: readonly R2Row[] = R2_ROWS,
  ins: readonly R2Input[] = inputs,
): string[] {
  const out: string[] = [];
  // Coverage: every input task has exactly one spec, and every spec a task.
  for (const input of ins) {
    const n = es.filter((e) => e.id === input.taskId).length;
    if (n !== 1) out.push(`${input.taskId}: ${n} specs`);
  }
  for (const e of es)
    if (!ins.some((i) => i.taskId === e.id)) out.push(`${e.id}: a spec with no input task`);
  for (const e of es) {
    const input = ins.find((i) => i.taskId === e.id);
    const row = rows.find((r) => r.id === e.id);
    if (!input || !row) {
      out.push(`${e.id}: no input or no spec row`);
      continue;
    }
    // Bound to the instruction text it was written from.
    if (sha256(input.instruction) !== input.instructionSha256) out.push(`${e.id}: input digest`);
    if (e.spec.instructionSha256 !== input.instructionSha256)
      out.push(`${e.id}: instructionSha256`);
    if (e.family !== "osworld-instruction") out.push(`${e.id}: family`);
    // Valid for the gate.
    const bad =
      instructionSpecProblem(e.spec) ??
      osworldInstructionFamily.checkStateFile?.(e.stateFile, e.spec);
    if (bad) out.push(`${e.id}: ${bad}`);
    // The state file comes from the task's own setup or instruction.
    const sp = stateProblem(input, row.state);
    if (sp) out.push(`${e.id}: ${sp}`);
    if (e.stateFile !== `osworld${row.state.path}`) out.push(`${e.id}: stateFile is not the row's`);
    // The spec is the row's: its checks, or its reason.
    const want =
      "checks" in row.body
        ? JSON.stringify(row.body.checks.map((c) => c.check))
        : JSON.stringify({ reason: row.body.reason, detail: row.body.detail });
    const have = e.spec.checks
      ? JSON.stringify(e.spec.checks)
      : JSON.stringify(e.spec.uncertain ?? null);
    if (want !== have) out.push(`${e.id}: spec differs from its row`);
    // It reads its own state file and seed, nothing else.
    const allowed = [e.stateFile, ...(e.spec.seed === undefined ? [] : [e.spec.seed])];
    const read = osworldInstructionFamily.stateFiles?.(e.spec, e.stateFile) ?? [e.stateFile];
    if (JSON.stringify(read) !== JSON.stringify(allowed)) out.push(`${e.id}: reads other files`);
    if (e.spec.seed !== undefined && e.spec.seed !== `osworld/seed${setupOpen(input)}`)
      out.push(`${e.id}: seed is not the document its setup opened`);
    out.push(...ruleProblems(e, row, input));
  }
  if (out.length === 0) {
    try {
      buildRegistry(es as SpecEntry[], FAMILIES);
    } catch (error) {
      out.push(`registry: ${(error as Error).message}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The committed specs
// ---------------------------------------------------------------------------

describe("#1411 R2 specs: coverage, binding and the builder", () => {
  it("has 35 input tasks, each with exactly one spec whose instructionSha256 matches", () => {
    expect(inputs).toHaveLength(35);
    expect(new Set(inputs.map((i) => i.taskId)).size).toBe(35);
    expect(entries.map((e) => e.id)).toEqual(inputs.map((i) => i.taskId));
    for (const e of entries) {
      const input = inputs.find((i) => i.taskId === e.id) as R2Input;
      expect(e.spec.instructionSha256, e.id).toBe(sha256(input.instruction));
      expect(e.spec.instructionSha256, e.id).toBe(input.instructionSha256);
    }
  });

  it("the committed JSON is exactly what the builder writes", () => {
    const committed = readFileSync(R2_TASKS_JSON, "utf8");
    expect(buildR2TasksJson()).toBe(committed);
    expect(isCurrent(committed)).toBe(true);
    expect(JSON.parse(committed).tasks).toEqual(buildEntries(inputs));
  });

  it("--check passes on the committed JSON", () => {
    const run = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("the builder reads only the inputs file for task data", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const reads = [...src.matchAll(/readFileSync\(([^,)]+)/g)].map((m) => m[1]);
    expect(reads).toEqual(["INPUTS_JSONL", "R2_TASKS_JSON"]);
    expect(INPUTS_JSONL).toBe(join(ROOT, "src", "gate", "osworld-r2-spec-inputs.jsonl"));
    expect(dirname(R2_TASKS_JSON)).toBe(join(ROOT, "src", "gate"));
  });

  it("every spec keeps the contract and every authoring rule (no problem)", () => {
    expect(problems(entries)).toEqual([]);
  });

  it("no spec reads any file but its own stateFile and seed (registry view)", () => {
    const registry = buildRegistry(entries, FAMILIES);
    for (const e of entries) {
      const task = registry.get(e.id);
      const own = [e.stateFile, ...(e.spec.seed === undefined ? [] : [e.spec.seed])];
      expect(task?.stateFiles ?? [task?.stateFile], e.id).toEqual(own);
    }
  });

  it("summary: every R2 task is a no-check spec with a grounded reason", () => {
    const groups: Record<string, number> = {};
    for (const e of entries) {
      const reason = (e.spec as InstructionSpec).uncertain?.reason ?? "checks";
      groups[reason] = (groups[reason] ?? 0) + 1;
    }
    expect(groups).toEqual({
      INPUT_IDENTITY: 16,
      NO_READER_FOR_OUTPUT: 11,
      TARGET_UNDETERMINED: 4,
      SEED_RELATIVE: 2,
      NOT_PERSISTED: 2,
    });
  });

  it("a no-check spec never verifies, whatever the saved state holds", () => {
    const live = FAMILIES.get("osworld-instruction");
    for (const e of entries) {
      for (const bytes of [new Uint8Array(), new TextEncoder().encode("anything")]) {
        expect(decideInstruction(bytes, e.spec).status, e.id).toBe("uncertain");
        expect(live?.decide(bytes, e.spec, `r2/${e.stateFile}`).status, e.id).not.toBe("verified");
      }
    }
  });
});

describe("#1411 R2 specs: the author record", () => {
  const record = JSON.parse(
    readFileSync(join(ROOT, "src", "gate", "osworld-r2-spec-author.json"), "utf8"),
  ) as {
    sessionId: string;
    neverOpened700Derived: boolean;
    baseSha: string;
    commits: string[];
    filesOpened: string[];
    tasksJsonSha256: string;
    tasks: { taskId: string; spec: string; reasonPhrases?: string[]; checks?: unknown[] }[];
  };

  it("names the session, the base and the independence statement", () => {
    expect(record.sessionId).toMatch(/^session_[0-9A-Za-z]+$/);
    expect(record.neverOpened700Derived).toBe(true);
    expect(record.baseSha).toBe("c23d306f7ec1e556124fca25a94e3e6495333b08");
    for (const sha of record.commits) expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(record.filesOpened).toContain("src/gate/osworld-r2-spec-inputs.jsonl");
  });

  it("holds the SHA-256 of the committed tasks JSON", () => {
    expect(record.tasksJsonSha256).toBe(
      createHash("sha256").update(readFileSync(R2_TASKS_JSON)).digest("hex"),
    );
  });

  it("lists, per task, exactly the instruction phrases each spec rests on", () => {
    expect(record.tasks).toEqual(
      R2_ROWS.map((r) =>
        "checks" in r.body
          ? {
              taskId: r.id,
              spec: `${r.body.checks.length} checks`,
              checks: r.body.checks.map((c) => ({ check: c.check.check, phrases: c.phrases })),
            }
          : { taskId: r.id, spec: `no checks: ${r.body.reason}`, reasonPhrases: r.body.phrases },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Mutants: each must be killed (at least one problem, or the builder refuses it)
// ---------------------------------------------------------------------------

const clone = <T>(v: T): T => structuredClone(v);
const idx = (id: string) => entries.findIndex((e) => e.id === id);
const CONCAT = "98e8e339-5f91-4ed2-b2b2-12647cb134f4"; // concat.docx at 10 pt
const MUSIC = "778efd0a-153f-4842-9214-f05fc176b877"; // planet.wav background music
const FRAME = "47f7c0ce-a5fb-4100-a5e6-65cd0e7429e5"; // frame as slide 2's background
const GRF = "7e287123-70ca-47b9-8521-47db09b69b14"; // GRF table
const LS = "02ce9a50-7af2-47ed-8596-af0c230501f8"; // ls.png

/** A spec set where one task's spec has `checks` (and its row the phrases they cover). */
function withChecks(id: string, checkRows: CheckRow[], ins: readonly R2Input[] = inputs) {
  const rows = clone(R2_ROWS) as R2Row[];
  const es = clone(entries);
  const r = rows.findIndex((x) => x.id === id);
  rows[r] = { ...(rows[r] as R2Row), body: { checks: checkRows } };
  const i = idx(id);
  const input = ins.find((x) => x.taskId === id) as R2Input;
  const e = es[i] as SpecEntry;
  es[i] = {
    ...e,
    spec: {
      reader: e.spec.reader,
      instructionSha256: e.spec.instructionSha256,
      checks: checkRows.map((c) => c.check),
      seed: `osworld/seed${setupOpen(input)}`,
      limits: ["mutant"],
    },
  };
  return { es, rows };
}

const ck = (check: string, params: Record<string, unknown>, ...phrases: string[]): CheckRow => ({
  check: { check, ...params },
  phrases,
});

/** The inputs with an open step added for one task (so a mutant spec has a seed to seal). */
function opened(id: string, path: string): R2Input[] {
  const ins = clone(inputs);
  const at = ins.findIndex((x) => x.taskId === id);
  const input = ins[at] as R2Input;
  ins[at] = { ...input, setup: [...input.setup, { type: "open", path }] };
  return ins;
}

/** A check mutant on one task, judged against inputs where its document is opened by setup. */
function checkMutant(id: string, path: string | undefined, checkRows: CheckRow[]): string[] {
  const ins = path === undefined ? inputs : opened(id, path);
  const { es, rows } = withChecks(id, checkRows, ins);
  return problems(es, rows, ins);
}

const CONCAT_DOC = "/home/user/Desktop/concat.docx";
const GRF_BOOK = "/home/user/Desktop/GRF-p5y.xlsx";

/** Each mutant, and the problem that must kill it. */
const MUTANTS: Record<string, [() => string[], RegExp]> = {
  "M1 a spec dropped": [() => problems(entries.filter((e) => e.id !== CONCAT)), /: 0 specs$/],
  "M2 a spec duplicated": [
    () => problems([...entries, clone(entries[0] as SpecEntry)]),
    /: 2 specs$/,
  ],
  "M3 instructionSha256 changed": [
    () => {
      const es = clone(entries);
      (es[0] as { spec: { instructionSha256: string } }).spec.instructionSha256 = "0".repeat(64);
      return problems(es);
    },
    /: instructionSha256$/,
  ],
  "M4 stateFile moved to another task's file": [
    () => {
      const es = clone(entries);
      (es[idx(CONCAT)] as { stateFile: string }).stateFile = "osworld/home/user/Desktop/price.docx";
      return problems(es);
    },
    /stateFile is not the row's/,
  ],
  "M5 a spec reads a file not its own (seed added)": [
    () => {
      const es = clone(entries);
      (es[idx(LS)] as { spec: InstructionSpec }).spec = {
        ...(es[idx(LS)] as SpecEntry).spec,
        seed: "osworld/seed/home/user/Desktop/other.docx",
      };
      return problems(es);
    },
    /spec\.seed is allowed only with checks/,
  ],
  "M6 check loosened: whitespace-folding containsText": [
    () =>
      checkMutant(CONCAT, CONCAT_DOC, [
        ck("docx.containsText", { text: "No merging separator" }, "No merging separator is needed"),
        ck(
          "docx.runs",
          { paragraphs: "all", sizePt: 10 },
          "set the overall font size of the document to 10",
        ),
      ]),
    /docx\.containsText folds whitespace or case/,
  ],
  "M7 case folded in a grounding phrase": [
    () => {
      const rows = clone(R2_ROWS) as R2Row[];
      const r = rows.find((x) => x.id === LS) as unknown as { body: { phrases: string[] } };
      r.body.phrases = r.body.phrases.map((p) => p.replace("ls.png", "LS.PNG"));
      return problems(entries, rows);
    },
    /phrase not in instruction/,
  ],
  "M8 case folded in pinned text": [
    () =>
      checkMutant(MUSIC, undefined, [
        ck(
          "pptx.text",
          { slides: 1, shape: "title", equals: "PLANET.WAV" },
          "extract the audio to planet.wav",
        ),
      ]),
    /pptx\.text\.equals is not the instruction's text/,
  ],
  "M9 a table cell removed (rows without columns)": [
    () =>
      checkMutant(FRAME, undefined, [
        ck(
          "pptx.table",
          { slides: 2, rows: 2 },
          "set it as the background of the second page of the opened slides",
        ),
      ]),
    /pins neither its rows nor its columns/,
  ],
  "M10 media identity dropped (extension only)": [
    () =>
      checkMutant(MUSIC, undefined, [
        ck(
          "pptx.media",
          { extension: ".wav" },
          "extract the audio to planet.wav",
          "use it as background music for this slideshow",
        ),
      ]),
    /pptx\.media pins no content digest/,
  ],
  "M11 picture size without position": [
    () =>
      checkMutant(FRAME, undefined, [
        ck(
          "pptx.pictureSize",
          { slides: 2, which: "only", heightCm: 8 },
          "The landscape at 00:08 in this video",
        ),
      ]),
    /size is pinned without its position/,
  ],
  "M12 threshold loosened (11 pt for the stated 10)": [
    () =>
      checkMutant(CONCAT, CONCAT_DOC, [
        ck(
          "docx.runs",
          { paragraphs: "all", sizePt: 11 },
          "set the overall font size of the document to 10",
        ),
      ]),
    /sizePt is not a number the instruction states/,
  ],
  "M13 table cells left open (one column's format only)": [
    () =>
      checkMutant(GRF, GRF_BOOK, [
        ck(
          "xlsx.fixedDecimals",
          { column: "Success Rate", places: 2 },
          'Organize the results in a table with headers "Year", "#Applied", "#Supported", and "Success Rate"',
        ),
      ]),
    /no check kind pins every cell of the table/,
  ],
  "M14 uncertain reason not a known code": [
    () => {
      const es = clone(entries);
      (es[0] as { spec: { uncertain: { reason: string } } }).spec.uncertain.reason = "GUESS";
      return problems(es);
    },
    /spec\.uncertain\.reason must be one of/,
  ],
  "M15 unreadable output given a reader": [
    () => {
      const es = clone(entries);
      (es[idx(LS)] as { spec: { reader: string } }).spec.reader = "docx";
      return problems(es);
    },
    /must name reader none/,
  ],
  "M16 uncertain detail emptied": [
    () => {
      const es = clone(entries);
      (es[0] as { spec: { uncertain: { detail: string } } }).spec.uncertain.detail = " ";
      return problems(es);
    },
    /the uncertain detail does not say why/,
  ],
};

describe("#1411 R2 specs: mutants are killed", () => {
  for (const [name, [run, killer]] of Object.entries(MUTANTS))
    it(name, () => {
      const found = run();
      expect(
        found.some((p) => killer.test(p)),
        `${name}: ${JSON.stringify(found)}`,
      ).toBe(true);
    });

  it("M17 a hand-edited JSON fails --check", () => {
    const committed = readFileSync(R2_TASKS_JSON, "utf8");
    expect(isCurrent(committed.replace("OSWorld R2: GPT-4", "OSWorld R2: GPT-3"))).toBe(false);
  });

  it("M18 the builder refuses a row whose state file is not grounded", () => {
    const rows = clone(R2_ROWS) as R2Row[];
    (rows.find((x) => x.id === CONCAT) as { state: unknown }).state = {
      from: "setupFolder",
      path: "/home/user/Desktop/elsewhere.docx",
      phrase: 'a single document "concat.docx" on Desktop',
    };
    expect(() => buildEntries(inputs, rows)).toThrow(/phrase does not name the file/);
  });

  it("M19 the builder refuses a spec written from another instruction text", () => {
    const changed = clone(inputs);
    (changed[0] as { instruction: string }).instruction += " ";
    expect(() => buildEntries(changed)).toThrow(/instructionSha256/);
  });

  it("controls: a correct pin of the same kind keeps the rule it tests", () => {
    // The concat task's stated 10 pt, alone, keeps the threshold rule (the real task still has
    // no checks, because its content would stay open: see its row). The control gives the task
    // a setup that opens the document, so the spec has a seed to seal.
    const ins = opened(CONCAT, CONCAT_DOC);
    const { es, rows } = withChecks(
      CONCAT,
      [
        ck(
          "docx.runs",
          { paragraphs: "all", sizePt: 10 },
          "set the overall font size of the document to 10",
        ),
      ],
      ins,
    );
    expect(problems(es, rows, ins)).toEqual([]);
    // And the same spec with 11 pt is refused by the threshold rule alone.
    const eleven = withChecks(
      CONCAT,
      [
        ck(
          "docx.runs",
          { paragraphs: "all", sizePt: 11 },
          "set the overall font size of the document to 10",
        ),
      ],
      ins,
    );
    expect(problems(eleven.es, eleven.rows, ins)).toEqual([
      `${CONCAT}: docx.runs.sizePt is not a number the instruction states`,
    ]);
  });
});
