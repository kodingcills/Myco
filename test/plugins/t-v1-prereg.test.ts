/**
 * t-v2, the draft pre-registration of capability track T's registration property (#861).
 *
 *  - the file is a draft, pins the spec's registration bar verbatim, the frozen byo-v1
 *    manifest, the mutation table and proof, and the analysis (with the shared guard);
 *  - the property-vs-simulated ruling (shared with tracks S #860 and C #863) is recorded as
 *    resolved (lead ruling 2026-11-29, #861 comment 7255284847);
 *  - the reader experiment is not pre-registered and nothing references t-v2 as run data;
 *  - the analysis refuses what it cannot analyse, recomputes every row against the frozen
 *    expectations, and never reads "property holds" while anything is pending;
 *  - ruling item 5: only a positive scripted provenance on both the file and the row counts.
 *    A missing, false, malformed or disagreeing marker is a SIMULATED_CASE_RESULT diagnostic,
 *    and no option, flag, environment variable or configuration changes that.
 * Items 2 to 4 are read from the rows the conformance runner records (#1044); their own
 * tests are in `t-v1-conformance.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkTV1Freeze } from "../../scripts/t-v1-freeze.ts";
import { analyzeTV1 } from "../../src/plugins/byo-v1/analysis.ts";
import { BYO_V1_ENTRIES } from "../../src/plugins/byo-v1/corpus.ts";
import { MUTANTS } from "../../src/plugins/byo-v1/mutation-table.ts";
import {
  loadTV2Prereg,
  pinnedFiles,
  SPEC_PATH,
  sha256,
  specRegistrationBar,
  type TV1Preregistration,
  TV1Refusal,
  TV2_PREREG_PATH,
  tv1PreregSha256,
} from "../../src/plugins/byo-v1/prereg.ts";
import { cleanupPlugins, tempDir } from "./helpers.ts";
import { goodResults as fixture, LIST_SIZES, type Rec, SCRIPTED_MARKER } from "./t-v1-fixtures.ts";

afterAll(cleanupPlugins);

const ROOT = resolve(import.meta.dirname, "..", "..");
const { file, hash } = loadTV2Prereg(ROOT);
const P = file.preregistration;

/** A results file from a scripted run that matches every frozen expectation. */
const goodResults = (): Rec => fixture(hash, P.corpus.manifest.sha256);

/**
 * The codes that block the verdict. Items 2 to 4 are now read from recorded rows (#1044), so
 * no code is hard-coded any more and every code blocks.
 */
const blocking = (codes: readonly string[]) => [...codes];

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

describe("t-v2 pre-registration: the file", () => {
  it("keeps the historical t-v1 bytes separate from the active pin", () => {
    expect(checkTV1Freeze()).not.toBe(hash);
    const root = tempDir("myco-t-v1-frozen-");
    const historical = "docs/product/capability-prereg/t-v1";
    cpSync(join(ROOT, historical), join(root, historical), { recursive: true });
    writeFileSync(join(root, historical, "prereg.json"), readFileSync(join(ROOT, TV2_PREREG_PATH)));
    expect(() => checkTV1Freeze(root)).toThrow("FROZEN_BYTES_CHANGED");
  });
  it("is a draft of track T's registration property bar", () => {
    expect(P).toMatchObject({ track: "T", version: "t-v2", status: "draft" });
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

  it("records the property-vs-simulated ruling (shared with S and C) as resolved, not pending", () => {
    const rulings = P.leadRulings as {
      id: string;
      at: string;
      question: string;
      ruling: string;
      source: string;
    }[];
    expect(rulings.map((r) => r.id)).toEqual(["property-vs-simulated"]);
    const [r] = rulings;
    expect(r?.at).toBe("2026-11-29T11:41:34Z");
    expect(r?.question).toContain("#860");
    expect(r?.question).toContain("#863");
    expect(r?.source).toContain(
      "https://github.com/kodingcills/Myco/issues/861#issuecomment-7255284847",
    );
    expect(r?.ruling).toContain("Simulated results never count as evidence");
    expect(r?.ruling).toContain("SIMULATED_CASE_RESULT");
    expect(P.leadRulingPending.join(" ")).not.toMatch(/simulated/i);
    // Ratification of T's bar itself stays pending.
    expect(P.leadRulingPending.some((x) => x.startsWith("Ratification"))).toBe(true);
  });

  it("labels registration rows scripted, never simulated, and never evidence", () => {
    expect(P.evidence).toEqual(
      expect.objectContaining({ simulated: false, rowProvenance: "scripted", evidence: false }),
    );
    expect((P.passRule as string[]).some((x) => x.startsWith("Provenance"))).toBe(true);
  });

  it("does not pre-register or run the reader experiment; nothing references t-v2 as run data", () => {
    const notHere = (P.notPreregisteredHere as string[]).join(" ");
    expect(notHere).toContain("reader experiment");
    expect(notHere).toContain("Not run");
    const grep = spawnSync("git", ["grep", "-l", hash], { cwd: ROOT, encoding: "utf8" });
    expect(grep.stdout.trim().split("\n")).toEqual([TV2_PREREG_PATH]);
  });

  it("is never evidence", () => {
    expect(P.evidence).toEqual(expect.objectContaining({ evidence: false, r1Evidence: false }));
    expect(P.stepBudget).toBeNull();
    expect(P.modelId).toBeNull();
  });
});

describe("t-v2 pre-registration: the load check refuses a changed tree", () => {
  /** A copy of the files the load check reads, under a temp root. */
  function copyRoot(): string {
    const root = tempDir("myco-t-v2-");
    for (const p of [TV2_PREREG_PATH, SPEC_PATH, ...pinnedFiles(P).map((f) => f.path)]) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      cpSync(join(ROOT, p), join(root, p));
    }
    return root;
  }
  const edit = (root: string, p: string, f: (s: string) => string) =>
    writeFileSync(join(root, p), f(readFileSync(join(root, p), "utf8")));

  it("loads an unchanged copy (control)", () => {
    expect(loadTV2Prereg(copyRoot()).hash).toBe(hash);
  });

  it("an edited pre-registration whose hash was not recomputed: PREREG_HASH_MISMATCH", () => {
    const root = copyRoot();
    edit(root, TV2_PREREG_PATH, (s) => s.replace('"status": "draft"', '"status": "frozen"'));
    expect(refusal(() => loadTV2Prereg(root))).toBe("PREREG_HASH_MISMATCH");
  });

  it.each(pinnedFiles(P).map((f) => [f.path]))("a changed %s: PINNED_FILE_CHANGED", (p) => {
    const root = copyRoot();
    edit(root, p, (s) => `${s}\n`);
    expect(refusal(() => loadTV2Prereg(root))).toBe("PINNED_FILE_CHANGED");
  });

  it("a changed bar in the spec: SPEC_BAR_CHANGED", () => {
    const root = copyRoot();
    edit(root, SPEC_PATH, (s) =>
      s.replace(
        "100% of planted bad plugins are refused",
        "90% of planted bad plugins are refused",
      ),
    );
    expect(refusal(() => loadTV2Prereg(root))).toBe("SPEC_BAR_CHANGED");
  });
});

/**
 * t-v2 with nothing pending, re-hashed: the shared guard's pending rule no longer blocks, so
 * these tests show what the T-level provenance check does on its own.
 */
const SETTLED = { ...P, leadRulingPending: [], pending: [] } as TV1Preregistration;
const SETTLED_HASH = tv1PreregSha256(SETTLED);
const analyzeSettled = (res: Record<string, unknown>, prereg = SETTLED) => {
  const h = tv1PreregSha256(prereg);
  return analyzeTV1(prereg, h, { ...res, preregSha256: h }, h);
};

const mapRows = (res: Rec, f: (r: Rec) => Rec): Rec => ({
  ...res,
  rows: (res.rows as Rec[]).map(f),
});
const mapMutation = (res: Rec, f: (r: Rec) => Rec): Rec => ({
  ...res,
  mutation: (res.mutation as Rec[]).map(f),
});
const without = (o: Rec, ...keys: string[]): Rec =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("t-v2 analysis", () => {
  it("scripted results matching every frozen expectation still read 'not shown' (ratification pending)", () => {
    const r = analyze(goodResults());
    expect(r.verdict).toBe("not shown");
    expect(r.provenance).toBe("scripted");
    expect(r.diagnostics).toEqual([]);
    expect(r.counts).toEqual({ badRefused: 11, bad: 11, killed: MUTANTS.length });
    expect(r.guard.code).toBe("LEAD_RULING_PENDING");
    // Only the pending ratification blocks: items 2 to 4 are read from the recorded rows.
    expect(r.codes).toEqual(["LEAD_RULING_PENDING"]);
    expect(r.evidence).toBe(false);
  });

  it("with nothing pending, scripted rows matching every expectation read 'property holds' (control)", () => {
    const r = analyzeSettled(goodResults());
    expect(r.guard.code).toBe("OK");
    expect(r.verdict).toBe("property holds");
    // Nothing blocks, so each forged case below is "not shown" because of its own code.
    expect(r.codes).toEqual([]);
    expect(r.diagnostics).toEqual([]);
    expect(r.counts).toEqual({ badRefused: 11, bad: 11, killed: MUTANTS.length });
  });

  it("results with no `evidence` member: refused RESULTS_CLAIM_EVIDENCE", () => {
    expect(refusal(() => analyze(without(goodResults(), "evidence")))).toBe(
      "RESULTS_CLAIM_EVIDENCE",
    );
  });

  it("a mutation table whose size is not the pre-registered count: MUTANT_TABLE_MISMATCH", () => {
    const prereg = {
      ...SETTLED,
      mutationTable: { ...SETTLED.mutationTable, mutants: MUTANTS.length + 1 },
    } as TV1Preregistration;
    expect(blocking(analyzeSettled(goodResults(), prereg).codes)).toEqual([
      "MUTANT_TABLE_MISMATCH",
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
    unknown.rows = [
      ...(unknown.rows as unknown[]),
      { id: "made-up", registered: false, ...SCRIPTED_MARKER },
    ];
    expect(analyze(unknown).codes).toContain("ROW_UNKNOWN");
  });

  it("a mutant not killed, missing, duplicated or made up is flagged", () => {
    const first = MUTANTS[0]?.id as string;
    const set = (mutation: unknown[]) => analyze({ ...goodResults(), mutation }).codes;
    const all = MUTANTS.map((m) => ({ id: m.id, outcome: "killed", ...SCRIPTED_MARKER }));
    expect(set(all.map((m) => (m.id === first ? { ...m, outcome: "hang" } : m)))).toContain(
      "MUTANT_NOT_KILLED",
    );
    expect(set(all.slice(1))).toContain("MUTANT_MISSING");
    expect(set([...all, all[0]])).toContain("MUTANT_DUPLICATE");
    expect(set([...all, { id: "made-up", outcome: "killed", ...SCRIPTED_MARKER }])).toContain(
      "MUTANT_UNKNOWN",
    );
  });

  it("the CLI reads the committed pre-registration and exits 1 ('not shown')", () => {
    const dir = tempDir("myco-t-v2-cli-");
    const path = join(dir, "results.json");
    writeFileSync(path, JSON.stringify(goodResults()));
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/t-v2-analysis.ts"), "--results", path],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ verdict: "not shown", evidence: false });
  }, 60_000);

  it("the analysis CLI refuses results bound to the historical t-v1 pin", () => {
    const path = join(tempDir("myco-t-v1-historical-results-"), "results.json");
    writeFileSync(path, JSON.stringify({ ...goodResults(), preregSha256: checkTV1Freeze() }));
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/t-v2-analysis.ts"), "--results", path],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ refused: "PREREG_HASH_MISMATCH" });
  }, 60_000);
});

describe("t-v2 analysis: a simulated row never counts (lead ruling 2026-11-29, item 5)", () => {
  const N_ROWS = BYO_V1_ENTRIES.length;
  const N_MUT = MUTANTS.length;
  type Forge = (res: Rec) => Rec;
  /** [name, forgery, the reason every forged entry is excluded for, entries excluded]. */
  const CASES: [string, Forge, string, "rows" | "mutation" | "file"][] = [
    // Row-level markers (the file says scripted).
    [
      "row marker missing",
      (x) => mapRows(x, (r) => without(r, "simulated")),
      "SIMULATED_MARKER_MISSING",
      "rows",
    ],
    [
      "row markers both missing",
      (x) => mapRows(x, (r) => without(r, "simulated", "provenance")),
      "SIMULATED_MARKER_MISSING",
      "rows",
    ],
    [
      "row marked simulated: true (file/row disagreement)",
      (x) => mapRows(x, (r) => ({ ...r, simulated: true })),
      "SIMULATED",
      "rows",
    ],
    [
      'row simulated: "false" (a string)',
      (x) => mapRows(x, (r) => ({ ...r, simulated: "false" })),
      "SIMULATED_MARKER_MALFORMED",
      "rows",
    ],
    [
      "row simulated: null",
      (x) => mapRows(x, (r) => ({ ...r, simulated: null })),
      "SIMULATED_MARKER_MALFORMED",
      "rows",
    ],
    [
      "row simulated: 0",
      (x) => mapRows(x, (r) => ({ ...r, simulated: 0 })),
      "SIMULATED_MARKER_MALFORMED",
      "rows",
    ],
    [
      "row with an own undefined marker",
      (x) => mapRows(x, (r) => ({ ...r, simulated: undefined })),
      "SIMULATED_MARKER_MALFORMED",
      "rows",
    ],
    [
      "row simulated: false with no provenance",
      (x) => mapRows(x, (r) => without(r, "provenance")),
      "PROVENANCE_MISSING",
      "rows",
    ],
    [
      'row provenance "simulated"',
      (x) => mapRows(x, (r) => ({ ...r, provenance: "simulated" })),
      "PROVENANCE_NOT_SCRIPTED",
      "rows",
    ],
    [
      'row provenance "mock"',
      (x) => mapRows(x, (r) => ({ ...r, provenance: "mock" })),
      "PROVENANCE_NOT_SCRIPTED",
      "rows",
    ],
    [
      'row provenance "Scripted" (wrong case)',
      (x) => mapRows(x, (r) => ({ ...r, provenance: "Scripted" })),
      "PROVENANCE_NOT_SCRIPTED",
      "rows",
    ],
    [
      "row provenance true",
      (x) => mapRows(x, (r) => ({ ...r, provenance: true })),
      "PROVENANCE_NOT_SCRIPTED",
      "rows",
    ],
    // Mutation results (bar item 5) carry the same marker.
    [
      "mutation results with no marker",
      (x) => mapMutation(x, (m) => without(m, "simulated", "provenance")),
      "SIMULATED_MARKER_MISSING",
      "mutation",
    ],
    [
      "mutation results marked simulated: true",
      (x) => mapMutation(x, (m) => ({ ...m, simulated: true })),
      "SIMULATED",
      "mutation",
    ],
    [
      "mutation results with simulated: false but no provenance",
      (x) => mapMutation(x, (m) => without(m, "provenance")),
      "PROVENANCE_MISSING",
      "mutation",
    ],
    // File-level markers (every row says scripted): nothing in the file counts.
    [
      "file marker missing",
      (x) => without(x, "simulated", "provenance"),
      "FILE_NOT_SCRIPTED",
      "file",
    ],
    [
      "file marked simulated: true, rows scripted (disagreement)",
      (x) => ({ ...x, simulated: true }),
      "FILE_NOT_SCRIPTED",
      "file",
    ],
    [
      "file simulated: false with no provenance",
      (x) => without(x, "provenance"),
      "FILE_NOT_SCRIPTED",
      "file",
    ],
    ['file provenance "mock"', (x) => ({ ...x, provenance: "mock" }), "FILE_NOT_SCRIPTED", "file"],
    [
      'file simulated: "false" (a string)',
      (x) => ({ ...x, simulated: "false" }),
      "FILE_NOT_SCRIPTED",
      "file",
    ],
  ];

  it.each(CASES)(
    "%s: every entry is a SIMULATED_CASE_RESULT diagnostic, counted toward nothing",
    (_, forge, reason, scope) => {
      const r = analyzeSettled(forge(goodResults()));
      expect(r.verdict).toBe("not shown");
      expect(blocking(r.codes)).toContain("SIMULATED_CASE_RESULT");
      // A file that is not scripted makes every entry of every list a diagnostic.
      const all = Object.values(LIST_SIZES).reduce((a, b) => a + b, 0);
      const n = scope === "rows" ? N_ROWS : scope === "mutation" ? N_MUT : all;
      expect(r.diagnostics).toHaveLength(n);
      for (const d of r.diagnostics) {
        expect(d.label).toBe("SIMULATED_CASE_RESULT");
        expect(d.reason).toBe(reason);
      }
      if (scope !== "mutation") expect(r.counts.badRefused).toBe(0);
      if (scope !== "rows") expect(r.counts.killed).toBe(0);
      if (scope === "file") {
        expect(r.provenance).not.toBe("scripted");
        expect(blocking(r.codes)).toContain("RESULTS_NOT_SCRIPTED");
      } else expect(r.provenance).toBe("scripted");
    },
  );

  it.each([
    [
      "row markers absent",
      (r: Rec) => without(r, "simulated", "provenance"),
      "SIMULATED_MARKER_MISSING",
    ],
    [
      "row markers false",
      (r: Rec) => ({ ...without(r, "provenance"), simulated: false }),
      "PROVENANCE_MISSING",
    ],
    ["row markers scripted", (r: Rec) => r, "FILE_NOT_SCRIPTED"],
  ])(
    "a file marked simulated: true with %s never reads 'property holds' (round-1 probe)",
    (_, f, reason) => {
      const res = mapRows({ ...goodResults(), simulated: true }, f);
      const r = analyzeSettled(res);
      expect(r.verdict).toBe("not shown");
      expect(r.provenance).toBe("SIMULATED");
      expect(blocking(r.codes)).toEqual(
        expect.arrayContaining(["RESULTS_NOT_SCRIPTED", "SIMULATED_CASE_RESULT"]),
      );
      expect(r.counts).toMatchObject({ badRefused: 0, killed: 0 });
      expect(r.diagnostics.filter((d) => d.kind === "row").map((d) => d.reason)).toEqual(
        Array(N_ROWS).fill(reason),
      );
    },
  );

  it("the shared guard alone would count a row with no marker; the t-v2 check does not", () => {
    const r = analyzeSettled(mapRows(goodResults(), (x) => without(x, "simulated")));
    expect(r.guard.code).toBe("OK");
    expect(r.verdict).toBe("not shown");
    expect(blocking(r.codes)).toContain("SIMULATED_CASE_RESULT");
    expect(r.counts.badRefused).toBe(0);
  });

  it("one bad plugin's row with no marker is excluded: 10 of 11 counted, ROW_MISSING", () => {
    const res = mapRows(goodResults(), (x) =>
      x.id === "verify-everything" ? without(x, "simulated") : x,
    );
    const r = analyzeSettled(res);
    expect(r.counts.badRefused).toBe(10);
    expect(blocking(r.codes)).toEqual(["ROW_MISSING", "SIMULATED_CASE_RESULT"]);
    expect(r.diagnostics).toEqual([
      {
        label: "SIMULATED_CASE_RESULT",
        kind: "row",
        index: BYO_V1_ENTRIES.findIndex((e) => e.id === "verify-everything"),
        id: "verify-everything",
        reason: "SIMULATED_MARKER_MISSING",
      },
    ]);
  });

  it("a simulated row cannot stand in for a failed scripted row", () => {
    const res = mapRows(goodResults(), (x) =>
      x.id === "verify-everything" ? { ...x, registered: true, code: null, reasons: [] } : x,
    );
    const good = (goodResults().rows as Rec[]).find((x) => x.id === "verify-everything") as Rec;
    res.rows = [...(res.rows as Rec[]), { ...good, simulated: true }];
    const r = analyzeSettled(res);
    expect(r.counts.badRefused).toBe(10);
    // SIMULATED is the shared guard's code; SIMULATED_CASE_RESULT is the t-v2 label.
    expect(blocking(r.codes)).toEqual([
      "BAD_PLUGIN_NOT_REFUSED_AS_EXPECTED",
      "SIMULATED",
      "SIMULATED_CASE_RESULT",
    ]);
  });

  describe("no option, flag, environment variable or configuration makes a simulated row count", () => {
    const forged = () => mapRows(goodResults(), (x) => ({ ...x, simulated: true }));

    it("the analysis takes no options and its module reads no environment", () => {
      expect(analyzeTV1.length).toBe(4);
      const src = readFileSync(join(ROOT, "src/plugins/byo-v1/analysis.ts"), "utf8");
      expect(src).not.toMatch(/\bprocess\b|import\.meta\.env|\bDeno\b|\bBun\b|globalThis/);
      // An extra argument is ignored.
      const extra = analyzeTV1 as unknown as (...a: unknown[]) => ReturnType<typeof analyzeTV1>;
      const res = { ...forged(), simulated: true, preregSha256: SETTLED_HASH };
      const r = extra(SETTLED, SETTLED_HASH, res, SETTLED_HASH, {
        allowSimulated: true,
        countSimulated: true,
      });
      expect(r.counts.badRefused).toBe(0);
      expect(blocking(r.codes)).toContain("SIMULATED_CASE_RESULT");
    });

    it("environment variables set in the process change nothing", () => {
      const names = [
        "MYCO_ALLOW_SIMULATED",
        "MYCO_COUNT_SIMULATED",
        "T_V1_ALLOW_SIMULATED",
        "ALLOW_SIMULATED",
      ];
      const before = names.map((n) => process.env[n]);
      try {
        for (const n of names) process.env[n] = "1";
        const r = analyzeSettled(forged());
        expect(r.counts.badRefused).toBe(0);
        expect(blocking(r.codes)).toContain("SIMULATED_CASE_RESULT");
      } finally {
        names.forEach((n, i) => {
          const v = before[i];
          if (v === undefined) delete process.env[n];
          else process.env[n] = v;
        });
      }
    });

    it.each([
      ["allowSimulated", true],
      ["countSimulated", true],
      ["options", { allowSimulated: true }],
      ["config", { countSimulatedRows: true }],
      ["label", "scripted"],
    ])("a results file with a `%s` member is refused RESULTS_INVALID", (k, v) => {
      expect(refusal(() => analyzeSettled({ ...forged(), [k]: v }))).toBe("RESULTS_INVALID");
    });

    it("override members on a simulated row change nothing", () => {
      const res = mapRows(forged(), (x) => ({
        ...x,
        allowSimulated: true,
        countAsScripted: true,
        override: "scripted",
        label: "scripted",
      }));
      const r = analyzeSettled(res);
      expect(r.counts.badRefused).toBe(0);
      expect(r.diagnostics.every((d) => d.reason === "SIMULATED")).toBe(true);
    });

    it("configuration members in the pre-registration change nothing", () => {
      const prereg = {
        ...SETTLED,
        allowSimulated: true,
        countSimulatedRows: true,
        evidence: { ...(SETTLED.evidence as Rec), simulated: true, countSimulated: true },
      } as TV1Preregistration;
      for (const res of [forged(), mapRows(goodResults(), (x) => without(x, "simulated"))]) {
        const r = analyzeSettled(res, prereg);
        expect(r.counts.badRefused).toBe(0);
        expect(blocking(r.codes)).toContain("SIMULATED_CASE_RESULT");
      }
    });

    const cli = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", join(ROOT, "scripts/t-v2-analysis.ts"), ...args],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } },
      );

    it("the CLI refuses any argument but --results <path> (exit 64)", () => {
      const dir = tempDir("myco-t-v2-cli-");
      const path = join(dir, "results.json");
      writeFileSync(path, JSON.stringify(forged()));
      for (const args of [
        ["--allow-simulated", "--results", path],
        ["--results", path, "--count-simulated"],
        ["--results", path, "--config", path],
        ["--results"],
        [],
      ])
        expect(cli(args).status, args.join(" ")).toBe(64);
    }, 120_000);

    it("the CLI with every allow-style environment variable set still excludes simulated rows", () => {
      const dir = tempDir("myco-t-v2-cli-");
      const path = join(dir, "results.json");
      writeFileSync(path, JSON.stringify(mapRows(goodResults(), (x) => without(x, "simulated"))));
      const r = cli(["--results", path], {
        MYCO_ALLOW_SIMULATED: "1",
        MYCO_COUNT_SIMULATED: "1",
        T_V1_ALLOW_SIMULATED: "1",
        ALLOW_SIMULATED: "1",
      });
      expect(r.status).toBe(1);
      const report = JSON.parse(r.stdout);
      expect(report.counts.badRefused).toBe(0);
      expect(report.codes).toContain("SIMULATED_CASE_RESULT");
      expect(report.diagnostics).toHaveLength(N_ROWS);
    }, 60_000);
  });
});
