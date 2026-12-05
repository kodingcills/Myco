/**
 * Track P p-v2 (draft, #858): what the pre-registration file itself must say, and that p-v1 is
 * kept. Reads committed files only.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { preregHash as pV1Hash } from "../../src/benchmark/cross-app-prereg.ts";
import { checkPV2, P_V2_PINNED_FILES, pV2PreregHash } from "../../src/benchmark/p-v2-analysis.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");
const PV2 = JSON.parse(read("docs/product/capability-prereg/p-v2/prereg.json"));
const PV1 = JSON.parse(read("docs/product/capability-prereg/p-v1/prereg.json"));
const SPEC_LINES = read("docs/product/capability-spec-2.md").split("\n");

describe("p-v2 is a draft and p-v1 is kept", () => {
  it("p-v2's status is draft and its pending list is not empty", () => {
    expect(PV2.version).toBe("p-v2");
    expect(PV2.status).toMatch(/^draft\./);
    expect(Array.isArray(PV2.leadRulingPending)).toBe(true);
    expect(PV2.leadRulingPending.length).toBeGreaterThan(0);
  });

  it("p-v1 still hashes to its recorded hash, which p-v2 names", () => {
    const recorded = read("docs/product/capability-prereg/p-v1/prereg.sha256").trim();
    expect(pV1Hash(PV1)).toBe(recorded);
    expect(PV2.supersedes.preregSha256).toBe(recorded);
    expect(PV1.version).toBe("p-v1");
  });

  it("p-v2's recorded hash is its canonical hash, and every pin holds", () => {
    expect(read("docs/product/capability-prereg/p-v2/prereg.sha256").trim()).toBe(
      pV2PreregHash(PV2),
    );
    expect(checkPV2(ROOT)).toEqual([]);
  });
});

describe("the bar stays as in capability-spec-2.md :326-331", () => {
  it("the cited lines are the fixed-sequence bar", () => {
    const bar = SPEC_LINES.slice(325, 331).join("\n");
    expect(SPEC_LINES[325]).toBe("**Pre-registered bar (fixed sequence).**");
    expect(bar).toContain("Exact one-sided McNemar");
    expect(bar).toContain("p ≤ 0.05 with at least 5");
    expect(bar).toContain("bootstrap one-sided 95% upper bound");
    expect(bar).toContain("below 1.0");
    expect(PV2.spec.bar).toContain("lines 326-331");
  });

  it("the numbers equal p-v1's bar (unchanged)", () => {
    for (const k of [
      "alpha",
      "sided",
      "direction",
      "minDiscordant",
      "bootstrapResamples",
      "ratioUpperBoundBelow",
      "components",
    ])
      expect(PV2.bar[k], k).toEqual(PV1.bar[k]);
  });
});

describe("arms, grading, oracles, analysis", () => {
  it("both arms gated; graded on the end state by OSWorld's own evaluator, pass iff 1.0", () => {
    expect(
      Object.keys(PV2.arms)
        .filter((k) => k !== "baseSurface" && k !== "grading")
        .sort(),
    ).toEqual(["B", "B+P"]);
    expect(PV2.arms.B.gated && PV2.arms["B+P"].gated).toBe(true);
    expect(PV2.arms.baseSurface).toMatch(/^C1/);
    expect(PV2.arms.grading).toContain("Both arms are graded on the END STATE");
    expect(PV2.arms.grading).toContain("DesktopEnv.evaluate()");
    expect(PV2.arms.grading).toContain("exactly 1.0");
  });

  it("the result.txt reader it names is on main, and nothing claims it is not", () => {
    // Round-1 verifier B1: r1-grade.ts landed with #818; the draft said it was not on main.
    const R1_GRADE = "src/benchmark/upstream/r1-grade.ts";
    expect(existsSync(join(ROOT, R1_GRADE))).toBe(true);
    expect(read(R1_GRADE)).toContain("export function gradeR1Example(");
    expect(PV2.arms.grading).toContain(R1_GRADE);
    for (const p of [
      "docs/product/capability-prereg/p-v2/prereg.json",
      "docs/product/capability-prereg/p-v2/README.md",
      "src/benchmark/p-v2-analysis.ts",
    ])
      expect(read(p).replace(/\s+/g, " "), p).not.toMatch(/not on main/i);
  });

  it("the pending list carries #741's pass threshold and the #954 track-P question", () => {
    const pending = PV2.leadRulingPending.join("\n");
    expect(pending).toMatch(/pass threshold/);
    expect(pending).toMatch(/#954/);
  });

  it("checkpoint oracles are required work, each needing an R5 self-test", () => {
    expect(PV2.checkpointOracles.status).toMatch(/^required work/);
    expect(PV2.checkpointOracles.r5).toContain("R5");
    expect(PV2.requiredWork.join(" ")).toContain("R5 self-test");
  });

  it("the analysis pins the shared guard and runs it first", () => {
    const paths = PV2.analysis.modules.map((m: { path: string }) => m.path);
    expect(paths).toContain("src/capability/analysis-guard.ts");
    expect([PV2.analysis.module, PV2.analysis.script, ...paths].sort()).toEqual(
      [...P_V2_PINNED_FILES].sort(),
    );
    const src = read("src/benchmark/p-v2-analysis.ts");
    const body = src.slice(src.indexOf("export function analyzePV2Pack"));
    const guardAt = body.indexOf("guardCapabilityAnalysis(");
    expect(guardAt).toBeGreaterThan(0);
    for (const later of ["structural", "harnessFault !== null", "mcnemarOneSided("])
      expect(body.indexOf(later), later).toBeGreaterThan(guardAt);
    expect(body).toContain("guardedVerdict(guard, computedShown)");
  });

  it("no p-v2 module imports the gate or the grader", () => {
    for (const p of [
      "src/benchmark/p-v2-analysis.ts",
      "src/benchmark/p-v2-select.ts",
      "scripts/p-v2.ts",
    ]) {
      const imports = [...read(p).matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] as string);
      for (const i of imports) {
        expect(i, `${p} imports ${i}`).not.toMatch(/\/gate\//);
        expect(i, `${p} imports ${i}`).not.toMatch(/benchmark\/grade/);
        expect(i, `${p} imports ${i}`).not.toMatch(/upstream\//);
      }
    }
  });

  it("no live run, no evidence", () => {
    expect(PV2.evidence).toContain("never R1 evidence");
    expect(PV2.evidence).toContain("No live run");
    expect(PV2.model.plannerModelId).toBeNull();
    expect(PV2.seeds).toEqual({ assignment: null, bootstrap: null });
  });
});
