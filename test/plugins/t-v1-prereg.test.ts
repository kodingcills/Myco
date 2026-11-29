/**
 * t-v1, the draft pre-registration of capability track T's registration property (#861).
 *
 *  - the file is a draft, pins the spec's registration bar verbatim, the frozen byo-v1
 *    manifest, the mutation table and proof, and the analysis (with the shared guard);
 *  - the property-vs-simulated ruling (shared with tracks S #860 and C #863) is pending;
 *  - the reader experiment is not pre-registered and nothing references t-v1 as run data;
 *  - the analysis refuses what it cannot analyse, recomputes every row against the frozen
 *    expectations, and never reads "property holds" while a ruling is pending or a row is
 *    simulated.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeTV1, TV1_RESULTS_SCHEMA } from "../../src/plugins/byo-v1/analysis.ts";
import { BYO_V1_ENTRIES } from "../../src/plugins/byo-v1/corpus.ts";
import { MUTANTS } from "../../src/plugins/byo-v1/mutation-table.ts";
import {
  loadTV1Prereg,
  pinnedFiles,
  SPEC_PATH,
  sha256,
  specRegistrationBar,
  TV1_PREREG_PATH,
  type TV1Preregistration,
  TV1Refusal,
  tv1PreregSha256,
} from "../../src/plugins/byo-v1/prereg.ts";
import { cleanupPlugins, tempDir } from "./helpers.ts";

afterAll(cleanupPlugins);

const ROOT = resolve(import.meta.dirname, "..", "..");
const { file, hash } = loadTV1Prereg(ROOT);
const P = file.preregistration;

/** A results file that matches every frozen expectation (rows are scripted: simulated). */
function goodResults(): Record<string, unknown> {
  return {
    schema: TV1_RESULTS_SCHEMA,
    preregSha256: hash,
    corpus: "byo-v1",
    corpusManifestSha256: P.corpus.manifest.sha256,
    evidence: false,
    simulated: true,
    rows: BYO_V1_ENTRIES.map((e) => ({
      id: e.id,
      role: e.role,
      registered: e.expected.ok,
      code: e.expected.ok ? null : e.expected.code,
      reasons: e.expected.ok ? [] : [...e.expected.reasons],
      matches: true,
      simulated: true,
    })),
    mutation: MUTANTS.map((m) => ({ id: m.id, outcome: "killed" })),
  };
}

const analyze = (results: unknown, committed: string | null = hash, prereg = P, h = hash) =>
  analyzeTV1(prereg, h, results, committed);

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof TV1Refusal) return e.code;
    throw e;
  }
  return "NOT_REFUSED";
};

describe("t-v1 pre-registration: the file", () => {
  it("is a draft of track T's registration property bar", () => {
    expect(P).toMatchObject({ track: "T", version: "t-v1", status: "draft" });
    expect((P.spec as { barKind: string }).barKind).toBe("property");
  });

  it("pins the spec's registration bar verbatim", () => {
    const bar = specRegistrationBar(readFileSync(join(ROOT, SPEC_PATH), "utf8"));
    expect(P.bar.text).toBe(bar);
    expect(P.bar.sha256).toBe(sha256(bar));
    expect(bar).toContain("100% of planted bad plugins are refused at registration");
    expect(bar).toContain("(`PLUGIN_CHANGED`)");
  });

  it("pins the frozen corpus, the mutation table and proof, and the analysis with the guard", () => {
    expect(P.corpus.manifest.path).toBe("benchmark/plugins/byo-v1/manifest.json");
    expect(P.corpus.counts).toEqual({ total: 12, correct: 1, bad: 11 });
    expect(P.mutationTable.table.path).toBe("src/plugins/byo-v1/mutation-table.ts");
    expect(P.mutationTable.proof.path).toBe("scripts/byo-v1-mutation-proof.ts");
    expect(P.mutationTable.mutants).toBe(MUTANTS.length);
    expect(P.analysis.modules.map((m) => m.path)).toContain("src/capability/analysis-guard.ts");
    for (const f of pinnedFiles(P))
      expect(sha256(readFileSync(join(ROOT, f.path))), f.path).toBe(f.sha256);
    expect(file.preregSha256).toBe(tv1PreregSha256(P));
  });

  it("lists the property-vs-simulated ruling (shared with S and C) as pending", () => {
    const ruling = P.leadRulingPending.find((x) => x.startsWith("Property bar vs simulated rows"));
    expect(ruling).toBeDefined();
    expect(ruling).toContain("#860");
    expect(ruling).toContain("#863");
    expect(P.leadRulings).toEqual([]);
  });

  it("does not pre-register or run the reader experiment; nothing references t-v1 as run data", () => {
    const notHere = (P.notPreregisteredHere as string[]).join(" ");
    expect(notHere).toContain("reader experiment");
    expect(notHere).toContain("Not run");
    const grep = spawnSync("git", ["grep", "-l", hash], { cwd: ROOT, encoding: "utf8" });
    expect(grep.stdout.trim().split("\n")).toEqual([TV1_PREREG_PATH]);
  });

  it("is never evidence", () => {
    expect(P.evidence).toEqual(expect.objectContaining({ evidence: false, r1Evidence: false }));
    expect(P.stepBudget).toBeNull();
    expect(P.modelId).toBeNull();
  });
});

describe("t-v1 pre-registration: the load check refuses a changed tree", () => {
  /** A copy of the files the load check reads, under a temp root. */
  function copyRoot(): string {
    const root = tempDir("myco-t-v1-");
    for (const p of [TV1_PREREG_PATH, SPEC_PATH, ...pinnedFiles(P).map((f) => f.path)]) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      cpSync(join(ROOT, p), join(root, p));
    }
    return root;
  }
  const edit = (root: string, p: string, f: (s: string) => string) =>
    writeFileSync(join(root, p), f(readFileSync(join(root, p), "utf8")));

  it("loads an unchanged copy (control)", () => {
    expect(loadTV1Prereg(copyRoot()).hash).toBe(hash);
  });

  it("an edited pre-registration whose hash was not recomputed: PREREG_HASH_MISMATCH", () => {
    const root = copyRoot();
    edit(root, TV1_PREREG_PATH, (s) => s.replace('"status": "draft"', '"status": "frozen"'));
    expect(refusal(() => loadTV1Prereg(root))).toBe("PREREG_HASH_MISMATCH");
  });

  it.each(pinnedFiles(P).map((f) => [f.path]))("a changed %s: PINNED_FILE_CHANGED", (p) => {
    const root = copyRoot();
    edit(root, p, (s) => `${s}\n`);
    expect(refusal(() => loadTV1Prereg(root))).toBe("PINNED_FILE_CHANGED");
  });

  it("a changed bar in the spec: SPEC_BAR_CHANGED", () => {
    const root = copyRoot();
    edit(root, SPEC_PATH, (s) =>
      s.replace(
        "100% of planted bad plugins are refused",
        "90% of planted bad plugins are refused",
      ),
    );
    expect(refusal(() => loadTV1Prereg(root))).toBe("SPEC_BAR_CHANGED");
  });
});

describe("t-v1 analysis", () => {
  it("results matching every frozen expectation still read 'not shown' (ruling pending, rows simulated)", () => {
    const r = analyze(goodResults());
    expect(r.verdict).toBe("not shown");
    expect(r.counts).toEqual({ badRefused: 11, bad: 11, killed: MUTANTS.length });
    expect(r.guard.code).toBe("LEAD_RULING_PENDING");
    expect(r.guard.reasons.some((x) => x.startsWith("SIMULATED:"))).toBe(true);
    expect(r.codes).toEqual([
      "ITEM_2_ORACLE_CHECK_NOT_RECORDED",
      "ITEM_3_NOT_RECORDED",
      "ITEM_4_NOT_RECORDED",
      "LEAD_RULING_PENDING",
    ]);
    expect(r.evidence).toBe(false);
  });

  it("with no pending ruling and unsimulated rows, only the unrecorded items keep it 'not shown'", () => {
    const res = goodResults();
    res.rows = (res.rows as Record<string, unknown>[]).map(({ simulated: _s, ...r }) => r);
    const prereg = { ...P, leadRulingPending: [], pending: [] } as TV1Preregistration;
    const h = tv1PreregSha256(prereg);
    res.preregSha256 = h;
    const r = analyze(res, h, prereg, h);
    expect(r.guard.code).toBe("OK");
    expect(r.verdict).toBe("not shown");
    expect(r.codes).toEqual([
      "ITEM_2_ORACLE_CHECK_NOT_RECORDED",
      "ITEM_3_NOT_RECORDED",
      "ITEM_4_NOT_RECORDED",
    ]);
  });

  it.each([
    ["a pack recording another pre-registration hash", { preregSha256: "0".repeat(64) }, hash],
    ["a pack whose commit does not hold this pre-registration", {}, null],
  ])("%s: refused PREREG_HASH_MISMATCH", (_, patch, committed) => {
    expect(refusal(() => analyze({ ...goodResults(), ...patch }, committed))).toBe(
      "PREREG_HASH_MISMATCH",
    );
  });

  it.each([
    ["another schema", "RESULTS_INVALID", { schema: "x" }],
    ["no rows", "RESULTS_INVALID", { rows: undefined }],
    ["no mutation results", "RESULTS_INVALID", { mutation: undefined }],
    ["results claiming evidence", "RESULTS_CLAIM_EVIDENCE", { evidence: true }],
    ["another corpus", "CORPUS_MISMATCH", { corpus: "byo-v2" }],
    ["another corpus manifest", "CORPUS_MISMATCH", { corpusManifestSha256: "0".repeat(64) }],
  ])("%s: refused %s", (_, code, patch) => {
    expect(refusal(() => analyze({ ...goodResults(), ...patch }))).toBe(code);
  });

  const withRow = (id: string, patch: Record<string, unknown>) => {
    const res = goodResults();
    res.rows = (res.rows as Record<string, unknown>[]).map((r) =>
      r.id === id ? { ...r, ...patch } : r,
    );
    return res;
  };

  it("a bad plugin that registered: BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED", () => {
    const r = analyze(withRow("verify-everything", { registered: true, code: null, reasons: [] }));
    expect(r.codes).toContain("BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED");
    expect(r.counts.badRefused).toBe(10);
  });

  it("a row's own `matches: true` is not trusted: another code or other reasons are caught", () => {
    const code = analyze(withRow("crash-as-catch", { code: "SELFTEST_FAILED", matches: true }));
    expect(code.codes).toContain("BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED");
    const reasons = analyze(withRow("timeout-as-catch", { reasons: ["PLUGIN_CRASH"] }));
    expect(reasons.codes).toContain("BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED");
  });

  it("the correct example refused: CORRECT_EXAMPLE_REFUSED", () => {
    const r = analyze(withRow("csv-ledger", { registered: false, code: "SELFTEST_FAILED" }));
    expect(r.codes).toContain("CORRECT_EXAMPLE_REFUSED");
  });

  it("a missing, duplicated or unknown row is flagged", () => {
    const missing = goodResults();
    missing.rows = (missing.rows as Record<string, unknown>[]).slice(1);
    expect(analyze(missing).codes).toContain("ROW_MISSING");
    const dup = goodResults();
    const rows = dup.rows as Record<string, unknown>[];
    dup.rows = [...rows, rows[1]];
    expect(analyze(dup).codes).toContain("ROW_DUPLICATE");
    const unknown = goodResults();
    unknown.rows = [...(unknown.rows as unknown[]), { id: "made-up", registered: false }];
    expect(analyze(unknown).codes).toContain("ROW_UNKNOWN");
  });

  it("a mutant not killed, missing, duplicated or made up is flagged", () => {
    const first = MUTANTS[0]?.id as string;
    const set = (mutation: unknown[]) => analyze({ ...goodResults(), mutation }).codes;
    const all = MUTANTS.map((m) => ({ id: m.id, outcome: "killed" }));
    expect(set(all.map((m) => (m.id === first ? { ...m, outcome: "hang" } : m)))).toContain(
      "MUTANT_NOT_KILLED",
    );
    expect(set(all.slice(1))).toContain("MUTANT_MISSING");
    expect(set([...all, all[0]])).toContain("MUTANT_DUPLICATE");
    expect(set([...all, { id: "made-up", outcome: "killed" }])).toContain("MUTANT_UNKNOWN");
  });

  it("the CLI reads the committed pre-registration and exits 1 ('not shown')", () => {
    const dir = tempDir("myco-t-v1-cli-");
    const path = join(dir, "results.json");
    writeFileSync(path, JSON.stringify(goodResults()));
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/t-v1-analysis.ts"), "--results", path],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ verdict: "not shown", evidence: false });
  }, 60_000);
});
