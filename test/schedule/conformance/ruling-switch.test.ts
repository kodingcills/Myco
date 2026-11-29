/**
 * Track S #860: the analysis with the ruling switch in its ruled position. The switch is
 * mocked here so the committed default ("pending", fail closed) never changes for a test.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/schedule/conformance/ruling.ts", () => ({
  SCRIPTED_CASE_RESULTS_RULING: "scripted-case-results-are-property-evidence",
}));

const { analyzeSV1 } = await import("../../../src/schedule/conformance/analysis.ts");
const { CORPUS, FROZEN, mutation, perfectResults } = await import("./fixtures.ts");

const simulated = (marker: unknown) => {
  const f = perfectResults();
  return { ...f, cases: f.cases.map((c) => ({ ...c, simulated: marker })) };
};

describe("ruled: scripted case results are the property's evidence", () => {
  it("scripted (simulated: true) case results no longer block 'property holds'", () => {
    const r = analyzeSV1(FROZEN, CORPUS, simulated(true), mutation(), FROZEN.preregSha256);
    expect(r.reasons).toEqual([]);
    expect(r.verdict).toBe("property holds");
    expect(r.evidence).toBe(false);
    expect(r.simulated).toBe(true);
  });

  it("any other simulated marker still blocks (the guard's rule 2 is unchanged for it)", () => {
    const r = analyzeSV1(FROZEN, CORPUS, simulated("true"), mutation(), FROZEN.preregSha256);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["SIMULATED_CASE_RESULT"]);
  });

  it("a pending lead ruling still keeps 'not shown'", () => {
    const frozen = { ...FROZEN, leadRulingPending: ["#860"] };
    const r = analyzeSV1(frozen, CORPUS, simulated(true), mutation(), FROZEN.preregSha256);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["LEAD_RULING_PENDING"]);
  });

  it("a results file that is not declared simulated, or claims evidence, is still refused", () => {
    expect(() =>
      analyzeSV1(
        FROZEN,
        CORPUS,
        { ...simulated(true), simulated: false },
        mutation(),
        FROZEN.preregSha256,
      ),
    ).toThrow("NOT_SIMULATED");
    expect(() =>
      analyzeSV1(
        FROZEN,
        CORPUS,
        { ...simulated(true), evidence: true },
        mutation(),
        FROZEN.preregSha256,
      ),
    ).toThrow("EVIDENCE_CLAIM_REFUSED");
  });
});
