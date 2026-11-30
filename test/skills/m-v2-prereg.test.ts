/**
 * Track M's m-v2 draft pre-registration (GitHub #857): the committed file is a valid draft,
 * m-v1 is unchanged, the lead rulings of #856 and #875 (B1 Calc-only, B2 step cap and timeout)
 * are applied, the bar and the skill-store rules are m-v1's, the power is recomputed, and the
 * analysis files are pinned and are exactly the analysis's runtime import closure.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pendingRulings } from "../../src/capability/analysis-guard.ts";
import {
  type BaseSurfaceBasis,
  type CapabilityOutcome,
  preregHash as mV1Hash,
  resolveBaseSurface,
} from "../../src/skills/m-prereg.ts";
import { criticalCount, mcnemarOneSidedP, mcnemarPower } from "../../src/skills/m-v2-power.ts";
import {
  type LoadedMV2Prereg,
  M_V2_PREREG_PATH,
  M_V2_PREREG_SHA256_PATH,
  mV2PreregProblems,
  mV2Schedule,
  pendingPins,
  preregHash,
  readMV2Prereg,
  repoIo,
  resolveBaseSurfaceV2,
  SKILL_STORE_FILES,
} from "../../src/skills/m-v2-prereg.ts";
import { mV2SplitSha256 } from "../../src/skills/m-v2-split.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const LOADED = readMV2Prereg(ROOT);
const IO = repoIo(ROOT);
type P = Record<string, unknown>;

const withPrereg = (f: (p: P) => void): LoadedMV2Prereg => {
  const prereg = structuredClone(LOADED.prereg) as P;
  f(prereg);
  return { ...LOADED, prereg, hash: preregHash(prereg) };
};
const problems = (f: (p: P) => void) => mV2PreregProblems(withPrereg(f), IO);

describe("m-v2 draft pre-registration", () => {
  it("loads with no problems: status draft, m-v1 unchanged, split and pins valid", () => {
    expect(mV2PreregProblems(LOADED, IO)).toEqual([]);
    expect(LOADED.prereg.status).toBe("draft");
  });

  it("its hash is recorded in prereg.sha256 and uses m-v1's canonical-JSON rule", () => {
    const recorded = readFileSync(join(ROOT, M_V2_PREREG_SHA256_PATH), "utf8").trim();
    expect(LOADED.hash).toBe(recorded);
    expect(mV1Hash(LOADED.prereg)).toBe(recorded);
    const text = readFileSync(join(ROOT, M_V2_PREREG_PATH), "utf8");
    expect(preregHash(JSON.parse(text))).toBe(recorded);
  });

  it("keeps m-v1 unchanged (hash written out here)", () => {
    const v1 = JSON.parse(
      readFileSync(join(ROOT, "docs/product/capability-prereg/m-v1/prereg.json"), "utf8"),
    );
    expect(mV1Hash(v1)).toBe("ea3094e2240ada8d41e6c1a38aac780117777d12c2c221bfe4cb81f397d5fd63");
    const tampered: typeof IO = {
      ...IO,
      readText: (p) =>
        p.endsWith("m-v1/prereg.json") ? JSON.stringify({ ...v1, stepBudget: 31 }) : IO.readText(p),
    };
    expect(mV2PreregProblems(LOADED, tampered)).toContain(
      "m-v1 changed: its hash is not predecessor.preregHash",
    );
  });

  it("leaves only the M-specific skill-scan item pending, so the shared guard reports it", () => {
    expect((LOADED.prereg.leadRulingPending as { id: string }[]).map((x) => x.id)).toEqual([
      "skill-scan-values-osworld",
    ]);
    expect(pendingRulings(LOADED.prereg)).toEqual(["skill-scan-values-osworld"]);
    expect(pendingPins(LOADED.prereg)).toEqual(["gate", "grader", "shim"]);
  });

  it("applies the #875 lead rulings: B1 Calc-only, B2 30 steps and 1800 s from main", () => {
    const p = LOADED.prereg as P & {
      trackIRulings: { source: string; applied: { id: string; applied: string }[] };
      budgetSource: P;
      taskSet: P;
    };
    expect(p.trackIRulings.source).toBe(
      "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317",
    );
    expect(p.trackIRulings.applied.map((a) => a.id)).toEqual(["calc-only", "step-cap-and-timeout"]);
    for (const a of p.trackIRulings.applied) expect(a.applied).toMatch(/^RESOLVED\./);
    expect(p.stepBudget).toBe(30);
    expect(p.wallClockBudgetS).toBe(1800);
    expect(p.budgetSource.path).toBe("benchmark/pilot/r1/config.json");
    expect(p.budgetSource.mainCommit).toBe("2109cb379a02dd11ce181ae22ba5638b6009dc15");
    // The cited file on main holds these values (read here, not through the checker).
    const cfg = JSON.parse(readFileSync(join(ROOT, "benchmark/pilot/r1/config.json"), "utf8"));
    expect(cfg.actuatorLoopPolicy.stepBudget).toBe(30);
    expect(cfg.pacing.trialTimeoutS).toBe(1800);
    // B2: no "#741 R1" provenance anywhere in the file or the README.
    const text = readFileSync(join(ROOT, M_V2_PREREG_PATH), "utf8");
    const readme = readFileSync(
      join(ROOT, "docs/product/capability-prereg/m-v2/README.md"),
      "utf8",
    );
    for (const t of [text, readme]) {
      expect(t).not.toMatch(/#741 R1/);
      expect(t).not.toMatch(/#741's branch at a0bb77a9/);
    }
    // B1: the Calc ids only, the same set i-v2 pins.
    expect(p.taskSet.taskIdsSha256).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    expect([p.taskSet.tasks, p.taskSet.feasible, p.taskSet.testUnits]).toEqual([47, 46, 46]);
  });

  it("refuses a step cap or timeout that is not what the cited file on main holds", () => {
    const cfgText = readFileSync(join(ROOT, "benchmark/pilot/r1/config.json"), "utf8");
    const withCfg = (text: string | null) => ({
      ...IO,
      readText: (p: string) => (p === "benchmark/pilot/r1/config.json" ? text : IO.readText(p)),
    });
    const cfg = JSON.parse(cfgText);
    const STEP = "stepBudget is not benchmark/pilot/r1/config.json actuatorLoopPolicy.stepBudget";
    const WALL = "wallClockBudgetS is not benchmark/pilot/r1/config.json pacing.trialTimeoutS";
    // Membership, not equality, so the case stays meaningful whatever else is reported.
    const step = mV2PreregProblems(
      LOADED,
      withCfg(JSON.stringify({ ...cfg, actuatorLoopPolicy: { stepBudget: 15 } })),
    );
    expect(step).toContain(STEP);
    expect(step).not.toContain(WALL);
    const wall = mV2PreregProblems(
      LOADED,
      withCfg(JSON.stringify({ ...cfg, pacing: { trialTimeoutS: 600 } })),
    );
    expect(wall).toContain(WALL);
    expect(wall).not.toContain(STEP);
    for (const text of [null, "not json"]) {
      const got = mV2PreregProblems(LOADED, withCfg(text));
      expect(got).toContain(STEP);
      expect(got).toContain(WALL);
    }
    expect(mV2PreregProblems(LOADED, withCfg(cfgText))).not.toContain(STEP);
  });

  it("applies the five #856 lead rulings: $0 API, claude-opus-5-5, nothing vendored", () => {
    const p = LOADED.prereg as P & {
      leadRulings: { source: string; applied: { id: string }[] };
      harness: { apiBilled: boolean };
      assets: { vendored: unknown[] };
    };
    expect(p.leadRulings.source).toBe(
      "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482",
    );
    expect(p.leadRulings.applied.map((a) => a.id)).toEqual([
      "harness",
      "model-and-budget",
      "sample-size",
      "myco-state-reach",
      "assets",
    ]);
    expect(p.harness.apiBilled).toBe(false);
    expect(p.modelId).toBe("claude-opus-5-5");
    expect(p.assets.vendored).toEqual([]);
  });

  it("states lead rulings 2 and 3 in the lead's exact words (written out here)", () => {
    const applied = (LOADED.prereg.leadRulings as { applied: { id: string; ruling: string }[] })
      .applied;
    const ruling = (id: string) => applied.find((a) => a.id === id)?.ruling;
    // Ruling 2's "[…]" is the one clause ruling B2 on #875 keeps out of this file.
    expect(ruling("model-and-budget")).toBe(
      "2. Model and budget. `claude-opus-5-5` for both arms, with the same step cap and timeout as […]. Runs are paced to leave builder and verifier headroom on the subscription. Every cost number is labelled a token-derived estimate.",
    );
    expect(ruling("sample-size")).toBe(
      "3. Sample size. Add Writer through `state_text` now. At n≈46, power is about 0.5, which is too weak. WAA stays phase 2. Recompute and state the power for the new n in the pre-registration.",
    );
    expect(LOADED.prereg.leadRulings).toHaveProperty("quoting");
  });

  it("runs the split's own checks: a split whose digest is re-pinned is still checked", () => {
    const split = structuredClone(LOADED.split);
    (split as unknown as P).rule = "another rule";
    const prereg = structuredClone(LOADED.prereg) as P;
    (prereg.taskSet as P).splitSha256 = mV2SplitSha256(split);
    const got = mV2PreregProblems({ ...LOADED, prereg, split, hash: preregHash(prereg) }, IO);
    expect(got).not.toContain("taskSet.splitSha256 does not match split.json");
    expect(got).toContain("split: rule text");
  });

  it("the bar, arms and base-surface rule are m-v1's", () => {
    const v1 = JSON.parse(
      readFileSync(join(ROOT, "docs/product/capability-prereg/m-v1/prereg.json"), "utf8"),
    );
    const p = LOADED.prereg as P & { bar: P; arms: P; baseSurface: P };
    for (const k of ["test", "sided", "alpha", "minDiscordant", "direction"])
      expect(p.bar[k], k).toEqual(v1.bar[k]);
    expect([p.arms.treatment, p.arms.control]).toEqual([v1.arms.treatment, v1.arms.control]);
    expect(p.baseSurface.candidates).toEqual(v1.baseSurface.candidates);
    expect(p.baseSurface.measurementOrder).toEqual(v1.baseSurface.measurementOrder);
  });

  it("the skill-store files are m-v1's, byte for byte", () => {
    const v1 = JSON.parse(
      readFileSync(join(ROOT, "docs/product/capability-prereg/m-v1/prereg.json"), "utf8"),
    ) as { analysis: { files: { path: string; sha256: string }[] } };
    const v1Pins = new Map(v1.analysis.files.map((f) => [f.path, f.sha256]));
    const files = (LOADED.prereg.skillStore as { files: { path: string; sha256: string }[] }).files;
    expect(files.map((f) => f.path)).toEqual([...SKILL_STORE_FILES]);
    for (const path of ["src/skills/record.ts", "src/skills/store.ts", "src/skills/rep-row.ts"])
      expect(files.find((f) => f.path === path)?.sha256, path).toBe(v1Pins.get(path));
    const changed = {
      ...IO,
      fileSha256: (p: string) => (p === "src/skills/store.ts" ? "0".repeat(64) : IO.fileSha256(p)),
    };
    expect(mV2PreregProblems(LOADED, changed)).toContain(
      "skill-store file src/skills/store.ts changed",
    );
    const v1Text = readFileSync(
      join(ROOT, "docs/product/capability-prereg/m-v1/prereg.json"),
      "utf8",
    );
    const otherV1 = {
      ...IO,
      readText: (p: string) =>
        p.endsWith("m-v1/prereg.json")
          ? v1Text.replace(
              "799028b6a6be43fab3c3fa249b8c31b646ec2f85ca32f391118b8e8d7bbb2721",
              "0".repeat(64),
            )
          : IO.readText(p),
    };
    expect(mV2PreregProblems(LOADED, otherV1)).toContain(
      "skill-store file src/skills/store.ts differs from m-v1's pin",
    );
  });

  it("pins exactly the analysis's runtime import closure", () => {
    const IMPORT = /^\s*(import|export)\s[^;]*?from\s*["']([^"']+)["']/gms;
    const seen = new Set<string>();
    const visit = (rel: string) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      const src = readFileSync(join(ROOT, rel), "utf8");
      for (const m of src.matchAll(IMPORT)) {
        const spec = m[2] as string;
        if (!spec.startsWith(".") || /^\s*(import|export)\s+type\s/.test(m[0])) continue;
        visit(relative(ROOT, resolve(dirname(join(ROOT, rel)), spec)));
      }
    };
    visit("scripts/m-v2-learning-analysis.ts");
    const files = (LOADED.prereg.analysis as { files: { path: string }[] }).files;
    expect(files.map((f) => f.path).sort()).toEqual([...seen].sort());
    expect([...seen].some((f) => f.startsWith("src/gate/") || f.startsWith("src/benchmark/"))).toBe(
      false,
    );
    expect([...seen].some((f) => f.startsWith("src/state/"))).toBe(false);
  });

  it("an analysis file changed since the freeze is reported", () => {
    const tampered = {
      ...IO,
      fileSha256: (p: string) =>
        p === "src/skills/m-v2-analysis.ts" ? "0".repeat(64) : IO.fileSha256(p),
    };
    expect(mV2PreregProblems(LOADED, tampered)).toEqual([
      "analysis file src/skills/m-v2-analysis.ts changed since the freeze",
    ]);
  });
});

describe("mV2PreregProblems refuses a broken draft", () => {
  it.each<[string, (p: P) => void, string | RegExp]>([
    ["another model", (p) => (p.modelId = "claude-sonnet-5-5"), /modelId/],
    ["an API-billed harness", (p) => ((p.harness as P).apiBilled = true), /apiBilled/],
    [
      "an API-key runtime",
      (p) => ((p.harness as P).runtime = "headless Claude Code with a key on the Messages API"),
      /harness.runtime/,
    ],
    ["no capped-estimate rule", (p) => delete (p.harness as P).apiRule, /apiRule/],
    ["no cost label", (p) => (p.costBasis = "USD"), /costBasis/],
    ["a vendored asset", (p) => ((p.assets as P).vendored = ["x.xlsx"]), /vendored/],
    ["the bar's alpha", (p) => ((p.bar as P).alpha = 0.1), /bar is not/],
    ["min discordant", (p) => ((p.bar as P).minDiscordant = 3), /bar is not/],
    ["arms swapped", (p) => ((p.arms as P).treatment = "cold"), /^arms$/],
    ["a retry", (p) => (p.retryBudget = 1), /retryBudget/],
    ["the split digest", (p) => ((p.taskSet as P).splitSha256 = "0".repeat(64)), /splitSha256/],
    [
      "the #741 tasks digest",
      (p) => (((p.taskSet as P).source as P).tasksSha256 = "0".repeat(64)),
      /tasksSha256/,
    ],
    [
      "the OSWorld pin",
      (p) => (((p.taskSet as P).upstream as P).commit = "f".repeat(40)),
      /upstream.commit/,
    ],
    ["the issue's 116", (p) => ((p.taskSet as P).feasible = 116), /taskSet.feasible is not 46/],
    ["all three domains' 115", (p) => ((p.taskSet as P).testUnits = 115), /testUnits is not 46/],
    ["n", (p) => ((p.taskSet as P).testUnits = 60), /testUnits/],
    [
      "the old Calc-and-Writer id hash in place of the Calc-only one",
      (p) =>
        ((p.taskSet as P).taskIdsSha256 =
          "2cb6e22f85f7a9b51f46733ef1b3297e8c8badd882238ad8bb5d4785c369e60e"),
      /Calc id hash i-v2 pins/,
    ],
    [
      "the Writer infeasible id added",
      (p) =>
        ((p.taskSet as P).infeasible = [
          "2bd59342-0664-4ccb-ba87-79379096cc08",
          "bb8ccc78-479f-4a2f-a71e-d565e439436b",
        ]),
      /infeasible Calc id/,
    ],
    ["equal seeds", (p) => ((p.seeds as P).bootstrap = (p.seeds as P).assignment), /distinct/],
    ["another split seed", (p) => ((p.seeds as P).split = "m-v2-split-other-0000"), /seeds.split/],
    ["a null step budget", (p) => (p.stepBudget = null), /stepBudget is not 30/],
    ["a 50-step budget", (p) => (p.stepBudget = 50), /stepBudget is not 30/],
    ["a null timeout", (p) => (p.wallClockBudgetS = null), /wallClockBudgetS is not 1800/],
    ["another budget source", (p) => ((p.budgetSource as P).path = "x.json"), /budgetSource.path/],
    [
      "a budget source without a main SHA",
      (p) => ((p.budgetSource as P).mainCommit = "main"),
      /budgetSource.mainCommit/,
    ],
    [
      "a budget source on another 40-hex commit",
      (p) => ((p.budgetSource as P).mainCommit = "f".repeat(40)),
      "budgetSource.mainCommit is not 2109cb379a02dd11ce181ae22ba5638b6009dc15",
    ],
    [
      "a status that is neither draft nor frozen, matched by ratification.status",
      (p) => {
        p.status = "pilot";
        (p.ratification as P).status = "pilot";
      },
      "status is not draft or frozen",
    ],
    [
      "lead ruling 2 paraphrased",
      (p) =>
        ((((p.leadRulings as P).applied as P[])[1] as P).ruling =
          "Lead ruling 2: claude-opus-5-5 for both arms, with one step cap and one timeout for both arms."),
      "ruling model-and-budget is not the lead's exact words",
    ],
    [
      "lead ruling 3 paraphrased",
      (p) =>
        ((((p.leadRulings as P).applied as P[])[2] as P).ruling =
          "Lead ruling 3: power at n of about 46 is too weak; add tasks and state the power."),
      "ruling sample-size is not the lead's exact words",
    ],
    [
      "a power row whose n is not a number",
      (p) => ((((p.power as P).rows as P[])[0] as P).n = "46"),
      "power row n 46, 0.2/0.05 is invalid",
    ],
    [
      "a power row whose p01 is a string the power function would not refuse",
      (p) => ((((p.power as P).rows as P[])[0] as P).p01 = "0"),
      "power row n 46, 0.2/0 is invalid",
    ],
    [
      "a power row the power function refuses",
      (p) => ((((p.power as P).rows as P[])[0] as P).p10 = 0.99),
      "power row n 46, 0.99/0.05 is invalid",
    ],
    [
      "a budget source citing #741",
      (p) => ((p.budgetSource as P).note = "as on #741's branch"),
      /budgetSource cites #741/,
    ],
    [
      "#741 R1 provenance anywhere",
      (p) => ((p.leadRulings as P).scope = "the same step cap and timeout as #741 R1"),
      /still cites #741 R1/,
    ],
    [
      "a #875 ruling dropped",
      (p) => ((p.trackIRulings as P).applied as unknown[]).pop(),
      /B1 \(calc-only\) and B2/,
    ],
    [
      "another #875 ruling source",
      (p) => ((p.trackIRulings as P).source = "https://example.com"),
      /trackIRulings.source/,
    ],
    [
      "a #875 ruling without applied text",
      (p) => delete (((p.trackIRulings as P).applied as P[])[0] as P).applied,
      /#875 ruling calc-only has no ruling or applied text/,
    ],
    [
      "a ruled item still pending",
      (p) =>
        (p.leadRulingPending as P[]).unshift({
          id: "step-cap-and-timeout",
          question: "q",
          draft: "d",
        }),
      /step-cap-and-timeout is ruled on #875 but still pending/,
    ],
    [
      "a ruling dropped",
      (p) => ((p.leadRulings as P).applied as unknown[]).pop(),
      /five #856 rulings/,
    ],
    [
      "another ruling source",
      (p) => ((p.leadRulings as P).source = "https://example.com"),
      /source/,
    ],
    [
      "a stated power that does not recompute",
      (p) => ((((p.power as P).rows as P[])[0] as P).power = 0.99),
      /power at n 46/,
    ],
    ["the main power row dropped", (p) => ((p.power as P).rows = []), /n 46, p10 0.2 row/],
    [
      "the 10-point row dropped",
      (p) => ((p.power as P).rows as unknown[]).splice(1, 1),
      /n 46, p10 0.15 row/,
    ],
    [
      "a statement without the 10-point power",
      (p) => ((p.power as P).statement = "power 0.56 for a 15-point net gain"),
      /does not give the n 46 power 0.31/,
    ],
    [
      "frozen with pending rulings",
      (p) => {
        p.status = "frozen";
        (p.ratification as P).status = "frozen";
      },
      /frozen pre-registration has pending/,
    ],
    [
      "frozen with PENDING pins",
      (p) => {
        p.status = "frozen";
        (p.ratification as P).status = "frozen";
      },
      /PENDING pins/,
    ],
    [
      "status differs from ratification",
      (p) => ((p.ratification as P).status = "frozen"),
      /ratification.status/,
    ],
    ["the spec section", (p) => ((p.spec as P).sectionSha256 = "0".repeat(64)), /spec section/],
    [
      "the base-surface fallback",
      (p) => ((p.baseSurface as P).fallback = "C1+I"),
      /baseSurface candidates/,
    ],
    [
      "a skill-store file dropped",
      (p) => ((p.skillStore as P).files as unknown[]).pop(),
      /skillStore.files/,
    ],
    ["the trials", (p) => ((p.trials as P).total = 300), /trials/],
    [
      "a pending item without a draft",
      (p) => delete ((p.leadRulingPending as P[])[0] as P).draft,
      /no question or draft/,
    ],
  ])("%s", (_name, edit, want) => {
    expect(problems(edit).some((m) => (typeof want === "string" ? m === want : want.test(m)))).toBe(
      true,
    );
  });
});

describe("power (exact one-sided McNemar, at least 5 discordant)", () => {
  const pw = (n: number, p10: number, p01: number) =>
    mcnemarPower({ n, p10, p01, alpha: 0.05, minDiscordant: 5 });

  it("matches the values #875's verifier recomputed independently", () => {
    expect(pw(40, 0.2, 0.05)).toBeCloseTo(0.4854, 4);
    expect(pw(46, 0.2, 0.05)).toBeCloseTo(0.5622, 4);
    expect(pw(68, 0.2, 0.05)).toBeCloseTo(0.7676, 4);
    expect(pw(68, 0.15, 0.05)).toBeCloseTo(0.491, 4);
  });

  it("gives the stated m-v2 rows at n 46 (B1 on #875: 0.56 and 0.31)", () => {
    expect(pw(46, 0.2, 0.05)).toBeCloseTo(0.5622, 4);
    expect(pw(46, 0.15, 0.05)).toBeCloseTo(0.3138, 4);
    expect(pw(46, 0.1, 0.05)).toBeCloseTo(0.1074, 4);
    expect(pw(115, 0.2, 0.05)).toBeCloseTo(0.9435, 4);
  });

  it("critical counts and p-values", () => {
    expect(criticalCount(17, 0.05)).toBe(13);
    expect(criticalCount(5, 0.05)).toBe(5);
    expect(criticalCount(4, 0.05)).toBeNull();
    expect(mcnemarOneSidedP(5, 0)).toBeCloseTo(1 / 32, 12);
    expect(mcnemarOneSidedP(0, 0)).toBe(1);
  });

  it("no discordance gives no power; bad inputs throw", () => {
    expect(pw(115, 0, 0)).toBe(0);
    expect(() => pw(-1, 0.1, 0.1)).toThrow();
    expect(() => pw(10, 0.8, 0.5)).toThrow();
  });
});

describe("base surface and schedule", () => {
  const H = "a".repeat(64);
  const outcomes: CapabilityOutcome[] = [
    { status: "not-run", verifiedRate: null, preregHash: null },
    { status: "not-shown", verifiedRate: 0.3, preregHash: H },
    { status: "shown", verifiedRate: 0.4, preregHash: H },
    { status: "shown", verifiedRate: 0.5, preregHash: H },
    { status: "shown", verifiedRate: null, preregHash: H },
    { status: "not-shown", verifiedRate: null, preregHash: null },
  ];

  it("resolveBaseSurfaceV2 is m-v1's rule on every combination", () => {
    for (const I of outcomes)
      for (const J of outcomes) {
        const basis: BaseSurfaceBasis = { I, J };
        expect(resolveBaseSurfaceV2(basis), JSON.stringify(basis)).toEqual(
          resolveBaseSurface(basis),
        );
      }
  });

  it("the schedule covers 24 learn slots and 46 units x 2 arms in ABBA blocks", () => {
    const seed = (LOADED.prereg.seeds as { assignment: string }).assignment;
    const s = mV2Schedule(LOADED.split, seed);
    expect(s.learn).toHaveLength(24);
    expect(new Set(s.learn).size).toBe(24);
    expect(s.test).toHaveLength(92);
    for (let i = 0; i < s.test.length; i += 2) {
      expect(s.test[i]?.unitId).toBe(s.test[i + 1]?.unitId);
      expect(s.test[i]?.arm).not.toBe(s.test[i + 1]?.arm);
      if (i >= 2) expect(s.test[i]?.arm).not.toBe(s.test[i - 2]?.arm);
    }
    expect(mV2Schedule(LOADED.split, seed)).toEqual(s);
    expect(mV2Schedule(LOADED.split, "another-seed-xyz").test).not.toEqual(s.test);
  });
});
