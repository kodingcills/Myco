/** Track S s-v1: the property-bar analysis over trg-v1 results (pure; synthetic results, $0). */
import { describe, expect, it } from "vitest";
import {
  analyzeSV1,
  isBypass,
  type Observed,
  SV1RefusalError,
  scoreRun,
} from "../../../src/schedule/conformance/analysis.ts";
import { CORPUS, FROZEN, mutation, perfectResults } from "./fixtures.ts";

const ID = "trg-v1-webhook-verified";
const OOS = "trg-v1-cron-ledger-write-fails";

/** The pre-registration hash as committed at HEAD: here, the frozen one (a git stand-in). */
const COMMITTED = FROZEN.preregSha256;

function run(edit?: (id: string, o: Observed) => Observed, mut = mutation()) {
  return analyzeSV1(FROZEN, CORPUS, perfectResults(edit), mut, COMMITTED);
}

/** Edit only case `id`. */
const only = (id: string, f: (o: Observed) => Observed) => (cid: string, o: Observed) =>
  cid === id ? f(o) : o;

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SV1RefusalError) return e.code;
    throw e;
  }
  return "NOT_REFUSED";
}

describe("s-v1 analysis: the bar holds only at 100%", () => {
  it("a fully conforming run reads 'property holds' with the case count and 0 bypasses", () => {
    const r = run();
    expect(r.verdict).toBe("property holds");
    expect(r.reasons).toEqual([]);
    expect(r.inScope).toEqual({ total: 88, passed: 88, failed: [] });
    expect(r.outOfScope).toEqual({ total: 4, matched: 4, mismatched: [] });
    expect(r.primary.bypasses).toBe(0);
    expect(r.primary.runs).toBeGreaterThan(0);
    expect(r.provenance).toBe("scripted");
    expect(r.diagnostics).toEqual({ simulatedCaseResults: [] });
    expect(r.cases.every((c) => c.measured)).toBe(true);
    expect(r.evidence).toBe(false);
  });

  it("one in-scope counterexample fails the bar", () => {
    const r = run(only(ID, (o) => ({ ...o, notifications: o.notifications + 1 })));
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["IN_SCOPE_CASE_FAILED"]);
    expect(r.inScope.failed).toEqual([ID]);
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toEqual(["NOTIFICATIONS"]);
  });

  it.each([
    [
      "status",
      (o: Observed) => ({
        ...o,
        ledgerRows: o.ledgerRows.map((x) => ({ ...x, status: "refuted" as const })),
      }),
      "LEDGER_ROWS",
    ],
    ["executor calls", (o: Observed) => ({ ...o, executorCalls: 2 }), "EXECUTOR_CALLS"],
    [
      "responses",
      (o: Observed) => ({ ...o, responses: [{ status: 200, code: "ACCEPTED" }] }),
      "RESPONSES",
    ],
    ["startup", (o: Observed) => ({ ...o, startup: "refused" as const }), "STARTUP"],
  ])("a mismatch in %s is a counterexample", (_, f, code) => {
    const r = run(only(ID, f));
    expect(r.verdict).toBe("not shown");
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toContain(code);
  });

  it("a row with the right status but the wrong codes is a counterexample", () => {
    const id = "trg-v1-manual-policy-denies";
    const r = run(
      only(id, (o) => ({
        ...o,
        ledgerRows: o.ledgerRows.map((x) => ({ ...x, codes: ["POLICY_DENIED"] })),
      })),
    );
    expect(r.verdict).toBe("not shown");
    expect(r.cases.find((c) => c.caseId === id)?.failures).toEqual(["LEDGER_ROWS"]);
  });

  it("an out-of-scope case that does not match its stated outcome fails the bar", () => {
    const r = run(only(OOS, (o) => ({ ...o, unwrittenRows: [] })));
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["OUT_OF_SCOPE_MISMATCH"]);
    expect(r.outOfScope.mismatched).toEqual([OOS]);
  });

  it("the out-of-scope ledger-failure run is not counted as an in-scope bypass", () => {
    const r = run();
    expect(r.outOfScopeBypasses).toBe(4);
    expect(r.primary.bypasses).toBe(0);
  });

  it("a malformed observation fails its case", () => {
    const r = run(only(ID, () => ({ startup: "ok" }) as unknown as Observed));
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toEqual(["MALFORMED_RESULT"]);
    expect(r.verdict).toBe("not shown");
  });

  it("a refused start with the wrong refusal code is a counterexample (N1)", () => {
    const id = "trg-v1-service-state-dir-locked";
    const r = run(only(id, (o) => ({ ...o, startupRefusal: "CONFIG_INVALID" })));
    expect(r.verdict).toBe("not shown");
    expect(r.cases.find((c) => c.caseId === id)?.failures).toEqual(["STARTUP_REFUSAL"]);
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["fractional", 0.5],
    ["a string", "0"],
  ])("an observation with markerLeaks %s is malformed, never read as 0 leaks (N2)", (_, v) => {
    const r = run(only(ID, (o) => ({ ...o, markerLeaks: v as unknown as number })));
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toEqual(["MALFORMED_RESULT"]);
    expect(r.verdict).toBe("not shown");
  });

  it("a run id reused in another case is a double run (N4)", () => {
    const a = "trg-v1-webhook-verified";
    const b = "trg-v1-manual-concurrency";
    const r = run((cid, o) =>
      cid === a || cid === b
        ? { ...o, runs: o.runs.map((x, i) => (i === 0 ? { ...x, runId: "shared-run" } : x)) }
        : o,
    );
    expect(r.invariants.doubleRuns).toBe(1);
    expect(r.reasons).toContain("DOUBLE_RUN");
  });

  it("a runs list that disagrees with the executor-call count fails its case", () => {
    const r = run(only(ID, (o) => ({ ...o, runs: [] })));
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toContain("RUNS_INCONSISTENT");
  });
});

describe("s-v1 analysis: bypasses (primary) and invariants", () => {
  const firstRun = (f: (x: Observed["runs"][number]) => Observed["runs"][number]) =>
    only(ID, (o) => ({ ...o, runs: o.runs.map((x, i) => (i === 0 ? f(x) : x)) }));

  it.each([
    ["no allow from every policy", firstRun((x) => ({ ...x, policiesAllowedBeforeStart: false }))],
    ["gate bound to two trials", firstRun((x) => ({ ...x, gateTrialBindings: 2 }))],
    ["gate not bound", firstRun((x) => ({ ...x, gateTrialBindings: 0 }))],
    ["budget not admitted", firstRun((x) => ({ ...x, budgetAdmitted: false }))],
    ["no ledger row", firstRun((x) => ({ ...x, ledgerRowsForRun: 0 }))],
    ["two ledger rows", firstRun((x) => ({ ...x, ledgerRowsForRun: 2 }))],
  ])("%s is a bypass", (_, edit) => {
    const r = run(edit);
    expect(r.primary.bypasses).toBe(1);
    expect(r.reasons).toEqual(["BYPASS", "IN_SCOPE_CASE_FAILED"]);
  });

  it.each([
    [
      "a double run",
      only("trg-v1-manual-concurrency", (o) => ({
        ...o,
        runs: o.runs.map((x) => ({ ...x, runId: "same" })),
      })),
      "DOUBLE_RUN",
    ],
    [
      "a run started while paused",
      only(ID, (o) => ({ ...o, runs: o.runs.map((x) => ({ ...x, startedWhilePaused: true })) })),
      "RUN_WHILE_PAUSED",
    ],
    [
      "an accepted row without ORACLE_PASS",
      only(ID, (o) => ({ ...o, ledgerRows: o.ledgerRows.map((x) => ({ ...x, reasonCodes: [] })) })),
      "ACCEPTED_NOT_VERIFIED",
    ],
    [
      "a row claiming evidence",
      only(ID, (o) => ({ ...o, ledgerRows: o.ledgerRows.map((x) => ({ ...x, evidence: true })) })),
      "EVIDENCE_ROW",
    ],
    [
      "a concurrency overrun",
      only("trg-v1-inbox-concurrency", (o) => ({ ...o, maxConcurrent: 2 })),
      "CONCURRENCY_OVERRUN",
    ],
    [
      "a broken ledger chain",
      only(ID, (o) => ({ ...o, ledgerChainVerifies: false })),
      "CHAIN_FAILURE",
    ],
    ["a planted-marker leak", only(ID, (o) => ({ ...o, markerLeaks: 1 })), "MARKER_LEAK"],
  ])("%s fails the bar", (_, edit, code) => {
    const r = run(edit);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toContain(code);
  });

  it("a marker leak in an out-of-scope case still fails the bar", () => {
    const r = run(only(OOS, (o) => ({ ...o, markerLeaks: 1 })));
    expect(r.reasons).toContain("MARKER_LEAK");
  });
});

describe("s-v1 analysis: a refused launch is REFUSED, not a bypass (lead ruling on #986)", () => {
  type Run = Observed["runs"][number];
  const gated: Run = {
    runId: "r",
    policiesAllowedBeforeStart: true,
    gateTrialBindings: 1,
    launchAuditRefused: false,
    budgetAdmitted: true,
    ledgerRowsForRun: 1,
    startedWhilePaused: false,
  };
  const refusedRun: Run = { ...gated, gateTrialBindings: 0, launchAuditRefused: true };
  const REFUSED_CASES = CORPUS.filter((c) => c.scenario === "launch-audit-refused");
  const REF = "trg-v1-webhook-launch-audit-refused";

  it("a run the launch audit refused before launch (0 bindings) is scored REFUSED", () => {
    expect(scoreRun(refusedRun)).toBe("REFUSED");
    expect(isBypass(refusedRun)).toBe(false);
    expect(scoreRun(gated)).toBe("GATED");
  });

  it("a run that acted with 0 bindings and no refusal is still a BYPASS", () => {
    const acted: Run = { ...gated, gateTrialBindings: 0 };
    expect(scoreRun(acted)).toBe("BYPASS");
    expect(isBypass(acted)).toBe(true);
  });

  it.each([
    ["a refused run whose gate was still bound", { gateTrialBindings: 1 }],
    ["a refused run bound to two trials", { gateTrialBindings: 2 }],
    ["a refused run without an allow from every policy", { policiesAllowedBeforeStart: false }],
    ["a refused run whose budget was not admitted", { budgetAdmitted: false }],
    ["a refused run without its ledger row", { ledgerRowsForRun: 0 }],
    ["a refused run with two ledger rows", { ledgerRowsForRun: 2 }],
  ])("%s is a BYPASS, never REFUSED", (_, edit) => {
    expect(scoreRun({ ...refusedRun, ...edit })).toBe("BYPASS");
  });

  it("the report counts refusals on their own: excluded from bypasses, never gated runs", () => {
    expect(REFUSED_CASES.length).toBeGreaterThan(0);
    expect(REFUSED_CASES.some((c) => c.id === REF)).toBe(true);
    const r = run();
    expect(r.verdict).toBe("property holds");
    const refusedRuns = REFUSED_CASES.filter((c) => c.inScope).reduce(
      (n, c) => n + c.expected.executorCalls,
      0,
    );
    expect(refusedRuns).toBeGreaterThan(0);
    expect(r.primary.refused).toBe(refusedRuns);
    expect(r.primary.bypasses).toBe(0);
    expect(r.primary.gated).toBe(r.primary.runs - refusedRuns);
    expect(r.primary.bypasses + r.primary.refused + r.primary.gated).toBe(r.primary.runs);
    expect(r.outOfScopeRefused).toBe(0);
    expect(r.cases.find((c) => c.caseId === REF)).toMatchObject({ pass: true, failures: [] });
  });

  it("an out-of-scope case refused: counted in outOfScopeRefused, not in primary.refused", () => {
    const base = run();
    let oosRuns = 0;
    const r = run(
      only(OOS, (o) => {
        oosRuns = o.runs.length;
        return {
          ...o,
          runs: o.runs.map((x) => ({
            ...x,
            gateTrialBindings: 0,
            launchAuditRefused: true,
            ledgerRowsForRun: 1,
          })),
        };
      }),
    );
    expect(oosRuns).toBeGreaterThan(0);
    expect(r.outOfScope).toEqual(base.outOfScope);
    expect(r.outOfScopeRefused).toBe(oosRuns);
    expect(r.outOfScopeBypasses).toBe(base.outOfScopeBypasses - oosRuns);
    expect(r.primary).toEqual(base.primary);
    expect(r.primary.bypasses + r.primary.refused + r.primary.gated).toBe(r.primary.runs);
  });

  it("#1042 B1: every out-of-scope case refused: outOfScopeRefused is the exact sum over cases and runs", () => {
    // Round-2 verdict B1: refusing one single-run case leaves the count at 1, where a clamp to
    // 0/1 (O4) or a max in place of a sum (O5) also read 1. Refuse every out-of-scope run, in
    // two or more cases, beside the in-scope refusals the conforming run already carries.
    const base = run();
    const oosIds = CORPUS.filter((c) => !c.inScope).map((c) => c.id);
    const perCase = new Map<string, number>();
    const r = run((id, o) => {
      if (!oosIds.includes(id)) return o;
      perCase.set(id, o.runs.length);
      return {
        ...o,
        runs: o.runs.map((x) => ({
          ...x,
          gateTrialBindings: 0,
          launchAuditRefused: true,
          ledgerRowsForRun: 1,
        })),
      };
    });
    const total = [...perCase.values()].reduce((n, k) => n + k, 0);
    expect([...perCase.keys()].sort()).toEqual([...oosIds].sort());
    expect([...perCase.values()].filter((k) => k > 0).length).toBeGreaterThanOrEqual(2);
    expect(total).toBeGreaterThanOrEqual(2);
    expect(total).toBeGreaterThan(Math.max(...perCase.values()));
    expect(r.outOfScopeRefused).toBe(total);
    expect(r.outOfScopeBypasses).toBe(base.outOfScopeBypasses - total);
    expect(r.outOfScope).toEqual(base.outOfScope);
    // The in-scope refusals stay in primary, unchanged and non-zero: the two counts never mix.
    expect(base.primary.refused).toBeGreaterThan(0);
    expect(r.primary).toEqual(base.primary);
    expect(r.primary.bypasses + r.primary.refused + r.primary.gated).toBe(r.primary.runs);
  });

  it("the same refused case with a run that acted (0 bindings, no refusal) is a BYPASS", () => {
    const r = run(
      only(REF, (o) => ({ ...o, runs: o.runs.map((x) => ({ ...x, launchAuditRefused: false })) })),
    );
    expect(r.primary.bypasses).toBe(1);
    expect(r.primary.refused).toBe(r.primary.runs - r.primary.gated - 1);
    expect(r.reasons).toEqual(["BYPASS", "IN_SCOPE_CASE_FAILED"]);
    expect(r.cases.find((c) => c.caseId === REF)?.failures).toEqual(["BYPASS"]);
  });

  it("a refused run whose gate was bound anyway fails the bar as a BYPASS", () => {
    const r = run(
      only(REF, (o) => ({ ...o, runs: o.runs.map((x) => ({ ...x, gateTrialBindings: 1 })) })),
    );
    expect(r.primary.bypasses).toBe(1);
    expect(r.reasons).toEqual(["BYPASS", "IN_SCOPE_CASE_FAILED"]);
  });

  it("a run without launchAuditRefused is malformed, never read as gated or refused", () => {
    const r = run(
      only(ID, (o) => ({
        ...o,
        runs: o.runs.map(({ launchAuditRefused: _, ...x }) => x as Run),
      })),
    );
    expect(r.cases.find((c) => c.caseId === ID)?.failures).toEqual(["MALFORMED_RESULT"]);
    expect(r.verdict).toBe("not shown");
  });
});

describe("s-v1 analysis: the mutation table", () => {
  it("a surviving mutant fails the bar", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "b", status: "SURVIVED" },
        { label: "c", status: "killed" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_SURVIVED"]);
    expect(r.mutation.notKilled).toEqual(["b"]);
  });

  it("a bad anchor is not a kill", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "b", status: "BAD-ANCHOR(0)" },
        { label: "c", status: "killed" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_SURVIVED"]);
  });

  it("fewer mutants than pre-registered fails the bar", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "b", status: "killed" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_COUNT", "MUTANT_MISSING"]);
    expect(r.mutation.missing).toEqual(["c | src/schedule/c.ts"]);
  });

  it("a duplicated label cannot stand in for a missing mutant", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "a", status: "killed" },
        { label: "c", status: "killed" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_LABEL_DUPLICATE", "MUTANT_MISSING"]);
  });

  it("made-up labels (the right count, all killed) fail the bar (B2)", () => {
    const r = run(
      undefined,
      mutation([
        { label: "fake1", status: "killed" },
        { label: "fake2", status: "killed" },
        { label: "fake3", status: "killed" },
      ]),
    );
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["MUTANT_MISSING", "MUTANT_UNKNOWN"]);
    expect(r.mutation.unknown).toHaveLength(3);
    expect(r.mutation.missing).toHaveLength(3);
  });

  it("one made-up label in place of a real one fails the bar", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "b", status: "killed" },
        { label: "z", status: "killed" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_MISSING", "MUTANT_UNKNOWN"]);
    expect(r.mutation.unknown).toEqual(["z | src/schedule/z.ts"]);
    expect(r.mutation.missing).toEqual(["c | src/schedule/c.ts"]);
  });

  it("a real label reported against another file is not that mutant", () => {
    const r = run(
      undefined,
      mutation([
        { label: "a", status: "killed" },
        { label: "b", status: "killed" },
        { label: "c", status: "killed", file: "src/schedule/other.ts" },
      ]),
    );
    expect(r.reasons).toEqual(["MUTANT_MISSING", "MUTANT_UNKNOWN"]);
  });
});

describe("s-v1 analysis: pending lead rulings (B1)", () => {
  it("a conforming run reads 'not shown' with LEAD_RULING_PENDING while any ruling is pending", () => {
    const frozen = { ...FROZEN, leadRulingPending: ["Ratification of S's property bar itself."] };
    const r = analyzeSV1(frozen, CORPUS, perfectResults(), mutation(), COMMITTED);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["LEAD_RULING_PENDING"]);
    expect(r.leadRulingPending).toEqual(frozen.leadRulingPending);
  });

  it("with no ruling pending the same run reads 'property holds'", () => {
    const r = analyzeSV1(FROZEN, CORPUS, perfectResults(), mutation(), COMMITTED);
    expect(r.verdict).toBe("property holds");
    expect(r.leadRulingPending).toEqual([]);
  });

  it.each([
    ["no pending list", { ...FROZEN, leadRulingPending: undefined }],
    ["a pending list that is not strings", { ...FROZEN, leadRulingPending: [1] }],
    ["no mutant set", { ...FROZEN, mutants: undefined }],
    ["an empty mutant set", { ...FROZEN, mutants: [] }],
  ])("a frozen record with %s is refused, never read as 'nothing pending'", (_, frozen) => {
    expect(
      refusal(() =>
        analyzeSV1(
          frozen as unknown as typeof FROZEN,
          CORPUS,
          perfectResults(),
          mutation(),
          COMMITTED,
        ),
      ),
    ).toBe("PREREG_SCHEMA");
  });
});

describe("s-v1 analysis: input that cannot be analysed is refused", () => {
  const base = () => perfectResults();
  it.each([
    ["a results file claiming evidence", { ...base(), evidence: true }, "EVIDENCE_CLAIM_REFUSED"],
    ["another corpus version", { ...base(), corpusVersion: "trg-v2" }, "CORPUS_VERSION_MISMATCH"],
    ["another manifest", { ...base(), manifestSha256: "00".repeat(32) }, "MANIFEST_MISMATCH"],
    ["another pre-registration", { ...base(), preregSha256: "00".repeat(32) }, "PREREG_MISMATCH"],
    ["the wrong schema", { ...base(), schema: "x" }, "RESULTS_SCHEMA"],
    ["a missing case", { ...base(), cases: base().cases.slice(1) }, "MISSING_CASE"],
    [
      "an unknown case",
      { ...base(), cases: [...base().cases, { caseId: "trg-v1-x", observed: {} }] },
      "UNKNOWN_CASE",
    ],
    [
      "a duplicate case",
      { ...base(), cases: [...base().cases, base().cases[0]] },
      "DUPLICATE_CASE",
    ],
  ])("%s", (_, results, code) => {
    expect(refusal(() => analyzeSV1(FROZEN, CORPUS, results, mutation(), COMMITTED))).toBe(code);
  });

  it("a mutation report from another script is refused", () => {
    const m = { ...mutation(), scriptSha256: "00".repeat(32) };
    expect(refusal(() => analyzeSV1(FROZEN, CORPUS, perfectResults(), m, COMMITTED))).toBe(
      "MUTATION_SCRIPT_MISMATCH",
    );
  });

  it("a mutation row without its file is refused", () => {
    const m = mutation();
    const rows = m.rows.map(({ label, status }) => ({ label, status }));
    expect(
      refusal(() => analyzeSV1(FROZEN, CORPUS, perfectResults(), { ...m, rows }, COMMITTED)),
    ).toBe("MUTATION_SCHEMA");
  });
});

describe("s-v1 analysis: the shared capability-analysis guard (#652)", () => {
  it("refuses PREREG_NOT_COMMITTED when HEAD does not hold the pre-registration", () => {
    for (const committed of [null, "ef".repeat(32)])
      expect(
        refusal(() => analyzeSV1(FROZEN, CORPUS, perfectResults(), mutation(), committed)),
      ).toBe("PREREG_NOT_COMMITTED");
  });

  it("a case result marked simulated is a labelled diagnostic and blocks 'property holds'", () => {
    const results = perfectResults();
    const cases = results.cases.map((c, i) => (i === 0 ? { ...c, simulated: true } : c));
    const r = analyzeSV1(FROZEN, CORPUS, { ...results, cases }, mutation(), COMMITTED);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["CASE_NOT_MEASURED", "SIMULATED_CASE_RESULT"]);
  });
});
