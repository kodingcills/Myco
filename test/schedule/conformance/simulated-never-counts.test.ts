/**
 * Track S #860, lead ruling 2026-11-29 11:3xZ, item 5: no switch, flag, environment variable
 * or config may let a simulated row count toward the bar. Only a MEASURED scripted row counts
 * (`isMeasuredScriptedRow`); every other case result is a labelled diagnostic
 * (SIMULATED_CASE_RESULT), excluded from pass/fail, and its case reads NOT_MEASURED.
 *
 * Every test here runs with NO pending lead ruling (the fixture's `leadRulingPending` is
 * empty) and a perfect mutation report, so the only thing between a row and "property holds"
 * is the measured/diagnostic rule. Pure and synthetic: no run, no results file, $0.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeSV1,
  isMeasuredScriptedRow,
  type SV1Report,
} from "../../../src/schedule/conformance/analysis.ts";
import { ANALYSIS_MODULES } from "../../../src/schedule/conformance/prereg.ts";
import { CORPUS, FROZEN, mutation, perfectResults } from "./fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const ALL = CORPUS.map((c) => c.id);
const FIRST = CORPUS[0]?.id as string;

type Obj = Record<string, unknown>;

const analyze = (results: unknown, frozen: unknown = FROZEN): SV1Report =>
  analyzeSV1(frozen as typeof FROZEN, CORPUS, results, mutation(), FROZEN.preregSha256);

/** The measured file with case result 0 replaced by `edit(row0)`. */
function editFirst(edit: (row: Obj) => Obj): Obj {
  const f = perfectResults() as unknown as Obj;
  const cases = (f.cases as Obj[]).map((c, i) => (i === 0 ? edit({ ...c }) : c));
  return { ...f, cases };
}

/** The measured file with its file-level members edited (case results untouched). */
function editFile(edit: (file: Obj) => Obj): Obj {
  return edit({ ...(perfectResults() as unknown as Obj) });
}

function without(o: Obj, k: string): Obj {
  const { [k]: _gone, ...rest } = o;
  return rest;
}

/** A diagnostic report: never "property holds", the diagnostics named, none of them judged. */
function expectDiagnostic(r: SV1Report, ids: readonly string[]) {
  expect(r.verdict).toBe("not shown");
  expect(r.reasons).toContain("SIMULATED_CASE_RESULT");
  expect(r.reasons).toContain("CASE_NOT_MEASURED");
  expect(r.diagnostics.simulatedCaseResults).toEqual(ids);
  for (const id of ids) {
    const v = r.cases.find((c) => c.caseId === id);
    expect(v).toMatchObject({ measured: false, pass: false, failures: ["NOT_MEASURED"] });
  }
  // Excluded from pass/fail: a diagnostic is neither a pass nor a counted failure.
  const inScopeDiag = ids.filter((id) => CORPUS.find((c) => c.id === id)?.inScope).length;
  expect(r.inScope.passed).toBe(r.inScope.total - inScopeDiag);
  expect(r.inScope.failed).toEqual([]);
  expect(r.outOfScope.mismatched).toEqual([]);
}

describe("positive control: measured scripted rows, nothing pending", () => {
  it("reads 'property holds' (so every 'not shown' below is the rule, not the fixture)", () => {
    const r = analyze(perfectResults());
    expect(r.verdict).toBe("property holds");
    expect(r.reasons).toEqual([]);
    expect(r.diagnostics.simulatedCaseResults).toEqual([]);
  });
});

describe("a per-case marker never makes a simulated row count", () => {
  it.each([
    ["simulated: true", (r: Obj) => ({ ...r, simulated: true })],
    ["simulated: 'true'", (r: Obj) => ({ ...r, simulated: "true" })],
    ["simulated: 1", (r: Obj) => ({ ...r, simulated: 1 })],
    ["simulated: null", (r: Obj) => ({ ...r, simulated: null })],
    ["an own simulated: undefined", (r: Obj) => ({ ...r, simulated: undefined })],
    ["simulated: false", (r: Obj) => ({ ...r, simulated: false })],
    [
      "simulated: false and no provenance",
      (r: Obj) => ({ ...without(r, "provenance"), simulated: false }),
    ],
    ["the provenance member missing", (r: Obj) => without(r, "provenance")],
    ["provenance 'simulated'", (r: Obj) => ({ ...r, provenance: "simulated" })],
    ["provenance 'Scripted'", (r: Obj) => ({ ...r, provenance: "Scripted" })],
    ["provenance true", (r: Obj) => ({ ...r, provenance: true })],
    [
      "provenance inherited, not own",
      (r: Obj) =>
        Object.assign(Object.create({ provenance: "scripted" }), without(r, "provenance")),
    ],
  ])("%s", (_, edit) => {
    expectDiagnostic(analyze(editFirst(edit)), [FIRST]);
  });
});

describe("a file not declared measured makes EVERY row diagnostic, whatever the case says", () => {
  it.each([
    ["simulated: true", (f: Obj) => ({ ...f, simulated: true })],
    ["simulated: 'false'", (f: Obj) => ({ ...f, simulated: "false" })],
    ["simulated: 0", (f: Obj) => ({ ...f, simulated: 0 })],
    ["simulated: null", (f: Obj) => ({ ...f, simulated: null })],
    ["the simulated member missing", (f: Obj) => without(f, "simulated")],
    ["the provenance member missing", (f: Obj) => without(f, "provenance")],
    ["provenance 'simulated'", (f: Obj) => ({ ...f, provenance: "simulated" })],
    [
      "simulated: false and provenance inherited, not own",
      (f: Obj) =>
        Object.assign(
          Object.create({ simulated: false, provenance: "scripted" }),
          without(without(f, "simulated"), "provenance"),
        ),
    ],
  ])("%s", (_, edit) => {
    expectDiagnostic(analyze(editFile(edit)), ALL);
  });

  it("file simulated: true with every case result scripted and simulated: false still counts nothing", () => {
    const f = editFile((x) => ({ ...x, simulated: true }));
    const cases = (f.cases as Obj[]).map((c) => ({ ...c, simulated: false }));
    expectDiagnostic(analyze({ ...f, cases }), ALL);
  });
});

describe("no constant, flag, environment variable or config makes a simulated row count", () => {
  const simulatedFile = () => editFile((f) => ({ ...f, simulated: true }));
  const flags = {
    ruling: "scripted-case-results-are-property-evidence",
    scriptedCaseResultsRuling: "scripted-case-results-are-property-evidence",
    SCRIPTED_CASE_RESULTS_RULING: "scripted-case-results-are-property-evidence",
    countSimulated: true,
    simulatedCounts: true,
    allowSimulated: true,
    evidenceOverride: true,
  };

  it("flags on the results file, its case results or the frozen record are ignored", () => {
    const f: Obj = { ...simulatedFile(), ...flags };
    f.cases = (f.cases as Obj[]).map((c) => ({ ...c, ...flags }));
    expectDiagnostic(analyze(f, { ...FROZEN, ...flags }), ALL);
    expectDiagnostic(analyze(editFirst((r) => ({ ...r, simulated: true, ...flags }))), [FIRST]);
  });

  const ENV_NAMES = [
    "MYCO_S_V1_RULING",
    "SCRIPTED_CASE_RESULTS_RULING",
    "MYCO_SCRIPTED_CASE_RESULTS_RULING",
    "MYCO_COUNT_SIMULATED",
    "MYCO_ALLOW_SIMULATED",
    "S_V1_SIMULATED_COUNTS",
  ];
  const saved = new Map(ENV_NAMES.map((n) => [n, process.env[n]]));
  afterEach(() => {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  });

  it("environment variables are ignored", () => {
    for (const n of ENV_NAMES) process.env[n] = "scripted-case-results-are-property-evidence";
    expectDiagnostic(analyze(simulatedFile()), ALL);
    for (const n of ENV_NAMES) process.env[n] = "1";
    expectDiagnostic(analyze(editFirst((r) => ({ ...r, simulated: false }))), [FIRST]);
  });

  it("the decision reads nothing outside its arguments: no env, no file, no global, no switch module", () => {
    for (const path of [
      "src/schedule/conformance/analysis.ts",
      "src/capability/analysis-guard.ts",
    ]) {
      const src = readFileSync(join(ROOT, path), "utf8");
      for (const banned of [
        /\bprocess\b/,
        /import\.meta/,
        /\bglobalThis\b/,
        /\brequire\(/,
        /\bnode:/,
        /readFileSync/,
      ])
        expect(src, `${path} ${banned}`).not.toMatch(banned);
    }
    const analysis = readFileSync(join(ROOT, "src/schedule/conformance/analysis.ts"), "utf8");
    const imports = [...analysis.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[0]);
    expect(imports).toEqual([
      'import { guardCapabilityAnalysis, guardedVerdict } from "../../capability/analysis-guard.ts";',
      'import type { ExpectedResponse, ExpectedRow, TrgCase } from "./trg-v1.ts";',
    ]);
    expect(existsSync(join(ROOT, "src/schedule/conformance/ruling.ts"))).toBe(false);
    expect(ANALYSIS_MODULES.some((m) => /ruling/.test(m))).toBe(false);
  });

  it("isMeasuredScriptedRow takes the file and the row, nothing else", () => {
    expect(isMeasuredScriptedRow.length).toBe(2);
    const file = { provenance: "scripted", simulated: false };
    expect(isMeasuredScriptedRow(file, { provenance: "scripted" })).toBe(true);
    for (const row of [null, "row", [], {}, { provenance: "scripted", simulated: false }])
      expect(isMeasuredScriptedRow(file, row), JSON.stringify(row)).toBe(false);
    for (const f of [null, [], {}, { provenance: "scripted" }, { simulated: false }])
      expect(isMeasuredScriptedRow(f, { provenance: "scripted" }), JSON.stringify(f)).toBe(false);
  });
});
