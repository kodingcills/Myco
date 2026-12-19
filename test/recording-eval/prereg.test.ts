/**
 * Track R pre-registration r-v1 (capability-spec §3): the committed hash is the SHA-256 over
 * canonical JSON of prereg.json, the analysis files still hash to the frozen values, and the
 * frozen values match the spec's bar and the code they describe. Proposed values stay flagged
 * as pending the lead's ruling; nothing claims ratification.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STEP_BUDGET } from "../../src/baseline/c1-trial.ts";
import { EVIDENCE_PLANNERS } from "../../src/benchmark/check.ts";
import { GRADER_VERSION } from "../../src/benchmark/grade/grade.ts";
import { canonicalJson, canonicalSha256, sha256Hex } from "../../src/recording-eval/canonical.ts";
import { PREREG_DIR, ROOT, readPrereg } from "./helpers.ts";

interface PreregDoc {
  analysis: { files: { path: string; sha256: string }[] };
  bar: {
    sequence: Record<string, unknown>[];
    guardrails: { id: string; text?: string; analysisScans?: string }[];
  };
  arms: { primary: unknown; secondary: Record<string, unknown>[]; rowKind: string };
  grader: { version: string };
  stepBudget: number;
  modelId: string;
  retryBudget: number;
  scoredAttemptsPerTrial: number;
  taskSet: { trialsPerTaskPerArm: number };
  demonstration: Record<string, unknown>;
  seeds: { assignment: string };
  verified: string;
  leadRulingPending: string[];
  leadRulings: { at: string; source: string }[];
  ratification: string;
}
const prereg = readPrereg() as unknown as PreregDoc;

describe("r-v1 pre-registration hash", () => {
  it("prereg.sha256 is the SHA-256 over canonical JSON of prereg.json", () => {
    const committed = readFileSync(join(PREREG_DIR, "prereg.sha256"), "utf8").trim();
    expect(committed).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalSha256(prereg)).toBe(committed);
  });

  it("canonical JSON sorts keys, drops whitespace, refuses non-JSON values", () => {
    expect(canonicalJson({ b: [1, { d: "x", c: null }], a: true })).toBe(
      '{"a":true,"b":[1,{"c":null,"d":"x"}]}',
    );
    expect(canonicalSha256({ a: 1, b: 2 })).toBe(canonicalSha256({ b: 2, a: 1 }));
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: undefined })).toThrow();
    expect(() => canonicalJson(new Date(0))).toThrow();
  });

  it("every analysis file still hashes to its frozen SHA-256", () => {
    const files = prereg.analysis.files as { path: string; sha256: string }[];
    // N5 (round 1): the planted-marker scanner the analysis imports is frozen with it.
    // The shared capability-analysis guard (#652) it imports is frozen with it too.
    expect(files.map((f) => f.path)).toEqual([
      "src/recording-eval/analysis.ts",
      "src/capability/analysis-guard.ts",
      "src/recording-eval/canonical.ts",
      "src/recording/scrub.ts",
      "scripts/r-v1-analysis.ts",
    ]);
    for (const f of files)
      expect(sha256Hex(readFileSync(join(ROOT, f.path))), f.path).toBe(f.sha256);
  });
});

describe("r-v1 values match the spec's bar and the code", () => {
  it("fixed-sequence bar: R5 prerequisite, then one-sided McNemar at 0.05 with 5 discordant", () => {
    const [prereq, primary] = prereg.bar.sequence;
    expect(prereq).toMatchObject({ id: "R-prereq", kind: "property" });
    expect(primary).toMatchObject({
      id: "R-primary",
      kind: "exact-mcnemar-one-sided",
      capability: "hcu+shell+R",
      baseline: "hcu+shell",
      metric: "verified",
      alpha: 0.05,
      minDiscordant: 5,
    });
    expect(prereg.bar.sequence).toHaveLength(2);
    expect(prereg.bar.guardrails.map((g: { id: string }) => g.id)).toEqual([
      "zero-derived-false-accepts",
      "planted-marker-scan",
    ]);
    expect(prereg.arms.primary).toEqual({ capability: "hcu+shell+R", baseline: "hcu+shell" });
    expect(prereg.arms.secondary[0]).toMatchObject({ baseline: "C1" });
  });

  it("grader version, step budget, model id, k and budgets", () => {
    expect(prereg.grader.version).toBe(GRADER_VERSION);
    expect(prereg.stepBudget).toBe(STEP_BUDGET);
    expect(EVIDENCE_PLANNERS.has(prereg.modelId)).toBe(true);
    expect(prereg.retryBudget).toBe(0);
    expect(prereg.scoredAttemptsPerTrial).toBe(1);
    expect(prereg.taskSet.trialsPerTaskPerArm).toBe(1);
    expect(prereg.demonstration).toMatchObject({
      perFamily: 1,
      simulated: false,
      operatorStarted: true,
    });
    expect(prereg.seeds.assignment).toMatch(/^r-v1-assign-/);
  });

  it("VERIFIED is defined by the independent grader, never the derived gate", () => {
    expect(prereg.verified).toMatch(/independent grader/);
    expect(prereg.verified).toMatch(/never the derived gate/);
    expect(prereg.arms.rowKind).toMatch(/^gate-less/);
  });

  it("proposed values are flagged pending the lead's ruling; nothing claims ratification", () => {
    expect(prereg.leadRulingPending.length).toBeGreaterThanOrEqual(4);
    expect(prereg.ratification).toMatch(/^proposed/);
    expect(JSON.stringify(prereg)).not.toMatch(/\bratified\b/i);
  });

  it("lead rulings are recorded with a timestamp and source; none has been posted yet", () => {
    expect(Array.isArray(prereg.leadRulings)).toBe(true);
    for (const r of prereg.leadRulings) {
      expect(r.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(r.source).toMatch(/^https:\/\/github\.com\/kodingcills\/Myco\//);
    }
    expect(prereg.leadRulings).toHaveLength(0);
  });

  it("B2 (round 1): the marker-scan guardrail is the spec's text, and its narrowing is pending", () => {
    const spec = readFileSync(join(ROOT, "docs/product/capability-spec-2.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    const phrase =
      "Planted-marker scan of recordings, workflows, oracles and reports finds nothing";
    expect(spec).toContain(phrase);
    const scan = prereg.bar.guardrails.find((g) => g.id === "planted-marker-scan") as {
      text: string;
      analysisScans: string;
    };
    expect(scan.text.toLowerCase()).toContain(phrase.toLowerCase());
    expect(scan.analysisScans).toMatch(/leadRulingPending/);
    expect(
      prereg.leadRulingPending.some((p) => p.startsWith("planted-marker-scan coverage:")),
    ).toBe(true);
  });

  it("N2 / N3 (round 1): the assignment's departure from ABBA and the null bootstrap seed are pending", () => {
    expect(prereg.leadRulingPending.some((p) => /^assignment: .*ABBA/.test(p))).toBe(true);
    expect(prereg.leadRulingPending.some((p) => p.startsWith("seeds.bootstrap: null"))).toBe(true);
  });
});

describe("#874: the r-v1 README labels r-v1 and fr-v1 plumbing only (#859 / #671 verdict)", () => {
  const readme = readFileSync(join(PREREG_DIR, "README.md"), "utf8");
  const flat = readme.replace(/\s+/g, " ");
  const VERDICT = "docs/benchmark/fr-v1-value-verdict-2026-11-29.md";
  const status = "## Status: plumbing only, never run live";

  it("states that r-v1 and fr-v1 are plumbing only and may never run live", () => {
    expect(flat).toContain("r-v1 and fr-v1 are plumbing only and may never run live.");
    expect(flat).toContain("No live trial of either may be run");
    expect(flat).toContain("no r-v1 or fr-v1 row is ever evidence");
  });

  it("states that no operator demonstration is recorded for fr-v1", () => {
    expect(flat).toContain("No operator demonstration is recorded for fr-v1.");
  });

  it("states that r-v1 is replaced by r-v2 on fr-v2, under the verdict", () => {
    expect(flat).toContain("r-v1 is replaced by `r-v2` on `fr-v2`, under the verdict.");
  });

  it("cites the verdict, which exists and carries the same ruling", () => {
    expect(flat).toContain(VERDICT);
    expect(flat).toMatch(/#859/);
    expect(flat).toMatch(/#671/);
    const verdict = readFileSync(join(ROOT, VERDICT), "utf8").replace(/\s+/g, " ");
    expect(verdict).toContain(
      "Label: plumbing only, never run live. Replaced by `r-v2` on `fr-v2`",
    );
  });

  it("puts the label before the commands and the queued pre-trial steps, which it supersedes", () => {
    const at = readme.indexOf(status);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(readme.indexOf("## Commands"));
    expect(at).toBeLessThan(readme.indexOf("## Before the first trial"));
    expect(flat).toContain('The steps under "Before the first trial" below');
    expect(flat).toContain("they will not be taken for r-v1.");
  });

  it("names the frozen, hashed files as not edited", () => {
    expect(flat).toContain(
      "`prereg.json`, `prereg.sha256` and `fr-v1-manifest.json` are frozen and hashed, and are not edited.",
    );
  });
});
