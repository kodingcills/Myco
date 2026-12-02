/**
 * Track I pre-registration version 2 (GitHub #856): the committed i-v2 draft repoints track I
 * to the OSWorld Calc subset (#675 ruling 4) and applies the five lead rulings of
 * 2026-11-29 11:5xZ (#856 comment 7255383482) and the two of 17:2xZ (#875 comment 7259678317).
 * It loads hash-pinned; no ruling is pending; the harness is headless Claude Code through the
 * i-v2 shim, never OSWorld's API-billing AnthropicAgent; the model is claude-opus-5-5 with the
 * fc-v1 R1 pilot's step cap and timeout as on main; the task set is the 47 Calc ids (46
 * feasible, 1 infeasible), Writer excluded because the myco-state backend is Calc-only; the
 * power is recomputed at n 46; myco-state reaches soffice by the read-only UNO pipe; nothing is
 * vendored; C1 is
 * exactly screenshot + computer-use and C1+I exactly those plus the four myco-state tools;
 * and i-v1 is untouched. A pre-ruling draft fails the checker.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OSWORLD_HARNESS } from "../../src/benchmark/upstream/pins.ts";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import { CAPABILITY_COST_BASIS } from "../../src/state/arms.ts";
import {
  FC_V1_TASKS_FILE,
  I_V2_PREREG_HASH_FILE,
  I_V2_PREREG_JSON,
  type IV2Prereg,
  iV2PreregProblems,
  loadIV2Prereg,
  mcnemarExactPower,
  power2,
  readFcV1TaskIds,
  taskIdsSha256,
  toolListParityProblems,
} from "../../src/state/i-v2-prereg.ts";
import { I_V2_ARM_TOOLS, I_V2_C1_TOOLS, I_V2_STATE_TOOLS } from "../../src/state/i-v2-shim.ts";
import {
  assignmentSchedule,
  I_PREREG_HASH_FILE,
  loadIPrereg,
  preregHash,
} from "../../src/state/prereg.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const raw = () => JSON.parse(readFileSync(join(ROOT, I_V2_PREREG_JSON), "utf8")) as IV2Prereg;
// biome-ignore lint/suspicious/noExplicitAny: tests mutate the frozen object loosely
const edit = (f: (p: any) => void): IV2Prereg => {
  const p = structuredClone(raw());
  f(p);
  return p;
};
// biome-ignore lint/suspicious/noExplicitAny: tests mutate the frozen object loosely
const problemsOf = (f: (p: any) => void): string => iV2PreregProblems(edit(f), ROOT).join("\n");

// Written out here, not read from the pre-registration, so an edit there fails these tests.
const CALC_IDS_SHA256 = "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79";
const CALC_INFEASIBLE = "2bd59342-0664-4ccb-ba87-79379096cc08";
const WRITER_INFEASIBLE = "bb8ccc78-479f-4a2f-a71e-d565e439436b";
const OSWORLD_PIN = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
const PR741_HEAD = "a0bb77a97770e67dfbc88a3fc90d5c90c1ebfe01";
const PR741_TASKS_SHA256 = "ccb0ff275fdd92aa4d9da191a2b6c83a119f423282d731a45a80ba3792bdc3fc";
/** #818's merge commit on main: the grade pins and tasks.jsonl are cited here (#987 ruling). */
const UPSTREAM_MAIN_SHA = "44ba230ae6a1fa51c5dff8babd51af67a080f40e";
/** i-v1's recorded hash on main since #1065 re-recorded it (`8063d10e`); this PR leaves it untouched. */
const I_V1_HASH = "3144e70a3fbdd810c6db5dbaef4069d7fd1c49ea8a7b41e84d8f5ea99679a296";
const RULINGS = "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482";
const RULINGS_B = "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317";
const BUDGET_MAIN_SHA = "2109cb379a02dd11ce181ae22ba5638b6009dc15";
/** A real uuid that is not a Calc id (it is the Writer infeasible task). */
const OTHER_UUID = WRITER_INFEASIBLE;

describe("the committed i-v2 draft", () => {
  it("loads with no problems; its recorded hash is the canonical-JSON hash; status draft", () => {
    const { prereg, hash } = loadIV2Prereg(ROOT);
    expect(readFileSync(join(ROOT, I_V2_PREREG_HASH_FILE), "utf8").trim()).toBe(hash);
    expect(hash).toBe(preregHash(raw()));
    expect(prereg).toMatchObject({ track: "I", version: 2, status: "draft" });
  });

  it("states that no run data exists (in-place edits before freezing are allowed)", () => {
    expect((raw() as unknown as { runData: string }).runData).toMatch(/^none: no trial has run/);
  });

  it("leaves i-v1 untouched: same hash, still loads, and i-v2 names it as predecessor", () => {
    expect(readFileSync(join(ROOT, I_PREREG_HASH_FILE), "utf8").trim()).toBe(I_V1_HASH);
    expect(loadIPrereg(ROOT).hash).toBe(I_V1_HASH);
    const p = raw() as unknown as { predecessor: { preregSha256: string } };
    expect(p.predecessor.preregSha256).toBe(I_V1_HASH);
  });

  it("task set (ruling B1): the 47 Calc ids of osworld-office-v1 at OSWorld 0ad41bee; Writer excluded", () => {
    const ts = raw().taskSet;
    expect(Object.keys(ts.domains)).toEqual(["libreoffice_calc"]);
    const calc = ts.domains.libreoffice_calc;
    expect(calc.taskIds).toHaveLength(47);
    expect(taskIdsSha256(calc.taskIds)).toBe(CALC_IDS_SHA256);
    expect(ts.taskIds).toEqual([...calc.taskIds]);
    expect(new Set(ts.taskIds).size).toBe(47);
    expect(taskIdsSha256(ts.taskIds)).toBe(CALC_IDS_SHA256);
    expect(ts.taskIdsSha256).toBe(CALC_IDS_SHA256);
    expect(ts.taskIds).not.toContain(WRITER_INFEASIBLE);
    expect(ts.excluded.libreoffice_writer).toMatch(
      /Writer excluded from i-v2: the myco-state backend is Calc-only/,
    );
    expect(ts.phase2.join("\n")).toMatch(/Writer.*state_text.*i-v3/);
    expect(ts.upstream.commit).toBe(OSWORLD_PIN);
    expect(ts.source).toMatchObject({
      pr: 818,
      branch: "main",
      commit: UPSTREAM_MAIN_SHA,
      tasksSha256: PR741_TASKS_SHA256,
      onMain: true,
    });
    expect(ts.phase2.join("\n")).toMatch(/WAA.*phase 2/);
  });

  it("46 feasible tasks are the bar's n; the 1 infeasible task is the invalid-target guardrail", () => {
    const p = raw();
    expect(p.taskSet.infeasible).toEqual([CALC_INFEASIBLE]);
    expect(p.taskSet.domains.libreoffice_calc).toMatchObject({ tasks: 47, feasible: 46 });
    expect(p.taskSet.taskIds.filter((t) => !p.taskSet.infeasible.includes(t))).toHaveLength(46);
    expect(p.taskSet).toMatchObject({ tasks: 47, feasible: 46, k: 1 });
    const rule = p.guardrails.find((g) => g.id === "invalid-target-false-done")?.rule;
    expect(rule).toMatch(/2bd59342/);
    expect(rule).not.toMatch(/bb8ccc78/);
    expect(p.primaryMetric).toMatch(/46 feasible Calc tasks/);
  });

  it("shares no id with fc-v1, the Myco-authored set it replaces", () => {
    const fc = readFcV1TaskIds(ROOT);
    expect(fc).toHaveLength(100);
    expect(raw().taskSet.taskIds.filter((t) => fc.includes(t))).toEqual([]);
  });

  it("ground truth: upstream DesktopEnv.evaluate(), exactly 1.0; no API-billing agent is pinned", () => {
    const gt = raw().groundTruth;
    expect(gt.grader).toBe("desktop_env/desktop_env.py#DesktopEnv.evaluate");
    expect(gt.graderVersion).toBe(`osworld-desktopenv-evaluate@${OSWORLD_PIN}`);
    expect(gt.passScore).toBe(1);
    expect(gt.harness.commit).toBe(OSWORLD_PIN);
    expect(gt.harness.runnerSha256).toBe("PENDING");
    expect(gt.harness.imageDigest).toBe("PENDING");
    const files = Object.keys(gt.harness.files);
    expect(files).toHaveLength(9);
    expect(files.every((f) => f.startsWith("desktop_env/"))).toBe(true);
    expect(JSON.stringify(gt)).not.toMatch(
      /mm_agents\/anthropic|run_multienv_claude|lib_run_single/,
    );
  });

  // #987 item 2 (lead ruling): #741's branch closes, so the grade pins and the task source cite
  // main at #818's merge commit, and the nine digests are re-checked against pins.ts there.
  it("#987: the grade pins and task source cite main at #818's merge commit, never #741's branch", () => {
    const p = raw();
    const h = p.groundTruth.harness;
    expect(h.pinSource).toContain(
      `src/benchmark/upstream/pins.ts on main at ${UPSTREAM_MAIN_SHA} (#818's merge commit; OSWORLD_HARNESS`,
    );
    const gt = p.groundTruth as unknown as { readThrough: string };
    expect(gt.readThrough).toContain(
      `src/benchmark/upstream/r1-grade.ts on main at ${UPSTREAM_MAIN_SHA}`,
    );
    expect(p.assets.rule).toContain(`tasks.jsonl digest on main at ${UPSTREAM_MAIN_SHA}`);
    expect(JSON.stringify([p.groundTruth, p.taskSet.source, p.assets])).not.toMatch(
      /#741|a0bb77a9|osworld-r1-harness-rework/,
    );
    // The nine digests are exactly pins.ts's on main: the patched digest where the run patches
    // the file, the upstream digest otherwise.
    const want = Object.fromEntries(
      Object.keys(h.files).map((f) => [
        f,
        OSWORLD_HARNESS.patchedFiles[f] ??
          OSWORLD_HARNESS.files[f as keyof typeof OSWORLD_HARNESS.files],
      ]),
    );
    expect(Object.keys(h.files)).toHaveLength(9);
    expect(h.files).toEqual(want);
    expect(h.commit).toBe(OSWORLD_HARNESS.commit);
    // The task source's digest is the committed tasks.jsonl's on main.
    const tasks = readFileSync(join(ROOT, "benchmark/upstream/osworld-office-v1/tasks.jsonl"));
    expect(createHash("sha256").update(tasks).digest("hex")).toBe(p.taskSet.source.tasksSha256);
  });

  it("no ruling is pending: all seven are RESOLVED, each citing the comment that ruled it", () => {
    const p = raw();
    expect(p.leadRulingPending).toEqual([]);
    expect(p.leadRulings.source).toBe(RULINGS);
    expect(p.leadRulings.amendedBy).toBe(RULINGS_B);
    expect(p.leadRulings.resolved.map((r) => r.id)).toEqual([
      "harness",
      "model-and-budget",
      "sample-size",
      "myco-state-reach",
      "assets",
      "writer-scope",
      "step-cap-and-timeout",
    ]);
    for (const r of p.leadRulings.resolved) {
      expect(r.status).toBe("RESOLVED");
      expect(r.ruling).toMatch(
        /^Lead ruling ([1-5] \(#856 comment 7255383482\)|B[12] \(#875 comment 7259678317\))/,
      );
      expect(r.applied.length).toBeGreaterThan(20);
    }
  });

  it("ruling B1: Writer excluded, recorded as RESOLVED with the reason; state_text not added", () => {
    const r = raw().leadRulings.resolved.find((x) => x.id === "writer-scope");
    expect(r?.status).toBe("RESOLVED");
    expect(r?.ruling).toContain("Writer excluded from i-v2: the myco-state backend is Calc-only.");
    expect(r?.ruling).toMatch(/0\.56.*0\.31/);
    expect(raw().tools.capabilityAdds).not.toContain("state_text");
  });

  // Ruling B2: no "#741 R1" or "#741's branch at a0bb77a9" provenance for the step cap or
  // timeout, in the JSON, the README or the checker's messages.
  it("ruling B2: the step cap and timeout cite the fc-v1 R1 pilot on main, never #741 R1", () => {
    const files = [
      I_V2_PREREG_JSON,
      "docs/product/capability-prereg/i-v2/README.md",
      "src/state/i-v2-prereg.ts",
    ];
    for (const f of files) {
      // The checker's own detector (`falseBudgetClaim`) is the one line allowed to name it.
      const text = readFileSync(join(ROOT, f), "utf8")
        .split("\n")
        .filter((l) => !l.includes("const falseBudgetClaim ="))
        .join("\n");
      expect(text, f).not.toMatch(/#741 R1/);
      expect(text, f).not.toMatch(/#741's branch at `?a0bb77a9`? and on main/);
    }
    const r = raw().leadRulings.resolved.find((x) => x.id === "step-cap-and-timeout");
    expect(r?.applied).toContain(`benchmark/pilot/r1/config.json`);
    expect(r?.applied).toContain(`main ${BUDGET_MAIN_SHA}`);
    expect(r?.applied).toMatch(/still PENDING/);
    expect(r?.applied).not.toMatch(/a0bb77a9/);
    const mb = raw().leadRulings.resolved.find((x) => x.id === "model-and-budget");
    expect(JSON.stringify(mb)).not.toMatch(/a0bb77a9|#741/);
    expect(problemsOf((p) => (p.stepBudget = 50))).toMatch(
      new RegExp(
        `fc-v1 R1 pilot's step cap, 30 \\(benchmark/pilot/r1/config\\.json actuatorLoopPolicy\\.stepBudget at main ${BUDGET_MAIN_SHA}`,
      ),
    );
    expect(problemsOf((p) => (p.wallClockBudgetS = 60))).toMatch(
      new RegExp(
        `fc-v1 R1 pilot's trial timeout, 1800 \\(benchmark/pilot/r1/config\\.json pacing\\.trialTimeoutS at main ${BUDGET_MAIN_SHA}`,
      ),
    );
  });

  it("ruling 1: headless Claude Code through the shim, $0 API, never AnthropicAgent", () => {
    const p = raw();
    expect(p.harness).toMatchObject({
      id: "headless-claude-code-ultra/myco-osworld-shim",
      apiBilled: false,
      shim: "src/state/i-v2-shim.ts",
    });
    expect(p.harness.parityTest).toMatch(/iV2ShimParityProblems/);
    expect((p.harness as unknown as { apiRule: string }).apiRule).toMatch(
      /capped cost estimate.*no API run without Tiffany's decision/,
    );
    for (const part of [p.harness, p.arms, p.tools, p.groundTruth])
      expect(JSON.stringify(part)).not.toMatch(
        /"agent"|AnthropicAgent.*main\.py|claude_computer_use/,
      );
  });

  it("ruling 1: C1 is exactly screenshot + computer-use; C1+I adds exactly the four myco-state tools", () => {
    const p = raw();
    expect(p.arms.primary).toEqual({ capability: "C1+I", baseline: "C1" });
    expect(p.tools.c1).toEqual(["mcp__myco-osworld__screenshot", "mcp__myco-osworld__computer"]);
    expect(p.tools.c1).toEqual([...I_V2_C1_TOOLS]);
    expect([...p.tools.capabilityAdds].sort()).toEqual([...STATE_TOOL_NAMES].sort());
    expect(p.tools.capabilityAdds).toHaveLength(4);
    expect(p.arms.secondary).toMatchObject({ partOfBar: false, status: "deferred" });
    expect(p.gate).toBe("absent-in-both-arms");
  });

  it("ruling 2: claude-opus-5-5, the R1 pilot's step cap and timeout, costs labelled estimates", () => {
    const p = raw();
    expect(p.modelId).toBe("claude-opus-5-5");
    const r1 = JSON.parse(readFileSync(join(ROOT, "benchmark/pilot/r1/config.json"), "utf8")) as {
      actuatorLoopPolicy: { stepBudget: number };
      pacing: { trialTimeoutS: number; concurrency: number; interTrialDelayS: number };
    };
    expect(p.stepBudget).toBe(30);
    expect(p.stepBudget).toBe(r1.actuatorLoopPolicy.stepBudget);
    expect(p.wallClockBudgetS).toBe(1800);
    expect(p.wallClockBudgetS).toBe(r1.pacing.trialTimeoutS);
    const pacing = (p as unknown as { pacing: Record<string, unknown> }).pacing;
    expect(pacing).toMatchObject({ concurrency: r1.pacing.concurrency, interTrialDelayS: 90 });
    expect(pacing.rule).toMatch(/builder and verifier headroom/);
    expect(p.costBasis).toBe(CAPABILITY_COST_BASIS);
    expect(p.costBasis).toMatch(/token-derived estimate/);
  });

  it("ruling 4: a read-only UNO accept pipe opened by the host harness; AT-SPI fallback only; integrity row", () => {
    const p = raw();
    expect(p.stateReach).toMatchObject({
      transport: "uno-accept-pipe",
      openedBy: "host-harness",
      readOnly: true,
    });
    expect(p.stateReach.fallback).toMatch(/^AT-SPI is a documented fallback only/);
    const row = p.verdictIntegrity.find((r) => r.id === "uno-pipe-grader-isolation");
    expect(row?.rule).toMatch(/cannot reach the grader's inputs/);
    expect(row?.test).toMatch(/^test\/state\/i-v2-shim\.test\.ts/);
  });

  it("ruling 5: tasks by pin, nothing vendored until #682", () => {
    const p = raw();
    expect(p.assets.vendored).toEqual([]);
    expect(p.assets.rule).toMatch(/#682/);
  });

  it("the bar is the spec's track I bar", () => {
    const p = raw();
    // The same spec section, by hash, as i-v1.
    const v1 = JSON.parse(
      readFileSync(join(ROOT, "docs/product/capability-prereg/i-v1/prereg.json"), "utf8"),
    ) as { spec: unknown };
    expect(p.spec).toEqual(v1.spec);
    expect(
      p.bar.map(({ test, alpha, minDiscordant, resamples, threshold, requires }) => ({
        test,
        alpha,
        minDiscordant,
        resamples,
        threshold,
        requires,
      })),
    ).toEqual([
      {
        test: "exact-mcnemar-one-sided",
        alpha: 0.05,
        minDiscordant: 5,
        resamples: undefined,
        threshold: undefined,
        requires: [],
      },
      {
        test: "paired-bootstrap-ratio-upper",
        alpha: 0.05,
        minDiscordant: undefined,
        resamples: 10_000,
        threshold: 1,
        requires: [1],
      },
    ]);
  });

  it("the run order covers every (task, arm) once, ABBA, from the pre-registered seed", () => {
    const p = raw();
    const s = assignmentSchedule(p.taskSet.taskIds, p.seeds.assignment);
    expect(s).toHaveLength(94);
    expect(new Set(s.map((t) => `${t.taskId}/${t.arm}`)).size).toBe(94);
    expect(assignmentSchedule(p.taskSet.taskIds, p.seeds.assignment)).toEqual(s);
  });
});

describe("power (rulings 3 and B1): recomputed at n 46 by the spec's method", () => {
  it("mcnemarExactPower reproduces every row of capability-spec.md §1.5's table", () => {
    const spec = readFileSync(join(ROOT, "docs/product/capability-spec.md"), "utf8");
    const rows = [...spec.matchAll(/^ {2}\| (\d+) \| ([0-9.]+) \/ ([0-9.]+) \| ([0-9.]+) \|$/gm)];
    expect(rows).toHaveLength(7);
    for (const [, n, p10, p01, power] of rows)
      expect(power2(mcnemarExactPower(Number(n), Number(p10), Number(p01)))).toBe(Number(power));
  });

  it("states n 46 honestly: 0.56 (15-point net gain) and 0.31 (10-point); never the n 68 figures", () => {
    expect(power2(mcnemarExactPower(46, 0.2, 0.05))).toBe(0.56);
    expect(power2(mcnemarExactPower(46, 0.15, 0.05))).toBe(0.31);
    const pw = raw().power;
    expect(pw.n).toBe(46);
    expect(pw.rows).toEqual([
      { p10: 0.2, p01: 0.05, power: 0.56 },
      { p10: 0.15, p01: 0.05, power: 0.31 },
    ]);
    for (const s of ["n 46", "0.56", "0.31", "Writer is excluded"])
      expect(pw.statement).toContain(s);
    expect(pw.statement).not.toMatch(/0\.77|n 68/);
  });

  it("is 0 with no discordance and grows with n", () => {
    expect(mcnemarExactPower(68, 0, 0)).toBe(0);
    expect(mcnemarExactPower(68, 0.2, 0.05)).toBeGreaterThan(mcnemarExactPower(46, 0.2, 0.05));
  });
});

describe("iV2PreregProblems names every way the draft can be wrong", () => {
  it("the committed draft has none", () => {
    expect(iV2PreregProblems(raw(), ROOT)).toEqual([]);
  });

  // biome-ignore lint/suspicious/noExplicitAny: tests mutate the frozen object loosely
  it.each<[string, (p: any) => void, RegExp]>([
    ["version 1", (p) => (p.version = 1), /version 2/],
    ["an unknown status", (p) => (p.status = "ratified"), /draft or frozen/],
    ["spec section hash", (p) => (p.spec.sectionSha256 = "0".repeat(64)), /section changed/],
    // The rulings.
    ["a pending ruling", (p) => p.leadRulingPending.push("asset licence (#682)"), /empty list/],
    ["pending list not a list", (p) => (p.leadRulingPending = "none"), /empty list/],
    [
      "a ruling not resolved",
      (p) => (p.leadRulings.resolved[2].status = "PENDING"),
      /sample-size must be RESOLVED/,
    ],
    [
      "a ruling without its citation",
      (p) => (p.leadRulings.resolved[0].ruling = "lead said so"),
      /harness must cite the comment that ruled it \(7255383482\)/,
    ],
    [
      "ruling B1 citing the wrong comment",
      (p) =>
        (p.leadRulings.resolved[5].ruling = p.leadRulings.resolved[5].ruling.replace(
          "7259678317",
          "7255383482",
        )),
      /writer-scope must cite the comment that ruled it \(7259678317\)/,
    ],
    // Round-2 mutant W15: the `applied` check.
    [
      "a ruling without how it applies",
      (p) => delete p.leadRulings.resolved[3].applied,
      /myco-state-reach must say how it applies/,
    ],
    [
      "a ruling with an empty applied",
      (p) => (p.leadRulings.resolved[4].applied = "  "),
      /assets must say how it applies/,
    ],
    ["a ruling dropped", (p) => p.leadRulings.resolved.pop(), /resolved must be exactly/],
    ["another rulings source", (p) => (p.leadRulings.source = "#856"), /leadRulings.source/],
    ["no B rulings source", (p) => delete p.leadRulings.amendedBy, /leadRulings.amendedBy/],
    // Ruling B2: the provenance.
    [
      "the step cap credited to #741 R1 again",
      (p) =>
        (p.leadRulings.resolved[1].applied =
          "stepBudget 30, the same step cap as #741 R1, as carried on #741's branch at a0bb77a9 and on main"),
      /claims #741 provenance for the step cap/,
    ],
    [
      "the budget ruling without the main SHA",
      (p) =>
        (p.leadRulings.resolved[6].applied = p.leadRulings.resolved[6].applied.replace(
          BUDGET_MAIN_SHA,
          "main",
        )),
      /step-cap-and-timeout must cite benchmark\/pilot\/r1\/config\.json at main/,
    ],
    // Ruling B1: Writer.
    [
      "the Writer ruling without its reason",
      (p) => (p.leadRulings.resolved[5].ruling = "Lead ruling B1 (#875 comment 7259678317): Calc."),
      /writer-scope must record: Writer excluded/,
    ],
    // Ruling 1.
    ["an API-billed harness", (p) => (p.harness.apiBilled = true), /not API-billed/],
    [
      "OSWorld's AnthropicAgent as the harness",
      (p) => (p.harness.id = "mm_agents/anthropic/main.py#AnthropicAgent"),
      /never AnthropicAgent/,
    ],
    [
      "the right harness id with AnthropicAgent as its runtime",
      (p) => (p.harness.runtime = "OSWorld mm_agents AnthropicAgent with an API key"),
      /never AnthropicAgent/,
    ],
    ["no parity test", (p) => (p.harness.parityTest = "trust me"), /shim parity test/],
    // Round-2 N2: ruled text the checker did not look at.
    [
      "no apiRule",
      (p) => delete p.harness.apiRule,
      /harness\.apiRule must record the \$0-API rule/,
    ],
    [
      "an apiRule without Tiffany's decision",
      (p) => (p.harness.apiRule = "$0 API: a capped cost estimate goes to the lead."),
      /harness\.apiRule/,
    ],
    [
      "the API with a key as the runtime",
      (p) => (p.harness.runtime = "the Anthropic API with a key"),
      /harness\.runtime must be headless Claude Code/,
    ],
    // #987 item 1: each half of a two-part check, removed alone, must be caught by its own case.
    [
      "an apiRule that drops only the capped cost estimate (X9)",
      (p) =>
        (p.harness.apiRule =
          "$0 API: no arm calls the Anthropic API with a key. There is no API run without Tiffany's decision."),
      /harness\.apiRule must record the \$0-API rule/,
    ],
    [
      "a runtime with no API that is not headless Claude Code on Ultra (X18)",
      (p) => (p.harness.runtime = "OSWorld's own episode loop on the Linux fleet"),
      /harness\.runtime must be headless Claude Code on the Ultra subscription, no API/,
    ],
    [
      "a runtime that starts with the right phrase but mentions the API (X19)",
      (p) =>
        (p.harness.runtime =
          "headless Claude Code on the Ultra subscription, falling back to the Anthropic API with a key"),
      /harness\.runtime must be headless Claude Code on the Ultra subscription, no API/,
    ],
    [
      "a pacing rule at concurrency 1 with a delay that drops only the headroom phrase (X21)",
      (p) => {
        p.pacing.concurrency = 1;
        p.pacing.interTrialDelayS = 90;
        p.pacing.rule = "paced as fast as the subscription allows";
      },
      /pacing must copy the fc-v1 R1 pilot's/,
    ],
    ["no pacing", (p) => delete p.pacing, /pacing must copy the fc-v1 R1 pilot's/],
    // #987 item 2: the round-3 pinSource and task source, citing #741's branch, are refused.
    [
      "the round-3 pinSource citing #741's branch at a0bb77a9",
      (p) =>
        (p.groundTruth.harness.pinSource =
          "The DesktopEnv files at their #741 digests (src/benchmark/upstream/pins.ts on #741's branch at a0bb77a9, OSWORLD_HARNESS)."),
      /groundTruth\.harness\.pinSource must cite src\/benchmark\/upstream\/pins\.ts on main at 44ba230a/,
    ],
    [
      "a pinSource citing main that also cites #741's branch",
      (p) => (p.groundTruth.harness.pinSource += " Also as on #741's branch."),
      /cite #741 or its branch, which closes/,
    ],
    [
      "the readThrough back on #741's branch",
      (p) =>
        (p.groundTruth.readThrough =
          "src/benchmark/upstream/r1-grade.ts on #741's branch (successor #818; not on main)"),
      /cite #741 or its branch, which closes/,
    ],
    [
      "the task source back at #741's commit",
      (p) => (p.taskSet.source.commit = PR741_HEAD),
      /task set's source must pin main at 44ba230a/,
    ],
    // #1050 round-1 verdict D1: the exact round-3 wording of the assets rule, the assets
    // ruling and the task source, each restored alone, is refused by the checker itself.
    [
      "the round-3 assets.rule citing #741's tasks.jsonl digest",
      (p) =>
        (p.assets.rule =
          "OSWorld tasks are referenced by pin (ids at OSWorld 0ad41bee, #741's tasks.jsonl digest); no task asset is vendored into the repo until #682 rules them OK (lead ruling 5)"),
      /grade pins, task source, assets or assets ruling cite #741 or its branch/,
    ],
    [
      "an assets.vendored entry citing #741's branch",
      (p) => (p.assets.vendored = ["tasks.jsonl from claude/osworld-r1-harness-rework"]),
      /grade pins, task source, assets or assets ruling cite #741 or its branch/,
    ],
    [
      "the round-3 assets ruling's applied citing #741's tasks.jsonl digest",
      (p) => {
        const r = p.leadRulings.resolved.find((x: { id: string }) => x.id === "assets");
        r.applied =
          "assets: tasks are referenced by id at OSWorld 0ad41bee and by #741's tasks.jsonl digest; nothing is vendored (assets.vendored is empty).";
      },
      /grade pins, task source, assets or assets ruling cite #741 or its branch/,
    ],
    [
      "the round-3 task source pr 741",
      (p) => (p.taskSet.source.pr = 741),
      /task set's source must be #818 on branch main, onMain true/,
    ],
    [
      "the round-3 task source branch",
      (p) => (p.taskSet.source.branch = "claude/osworld-r1-harness-rework"),
      /task set's source must be #818 on branch main, onMain true/,
    ],
    [
      "a task source on a branch other than main that names no #741",
      (p) => (p.taskSet.source.branch = "release"),
      /task set's source must be #818 on branch main, onMain true/,
    ],
    [
      "the round-3 task source onMain false",
      (p) => (p.taskSet.source.onMain = false),
      /task set's source must be #818 on branch main, onMain true/,
    ],
    [
      "a pinSource with only the first eight characters of the main SHA correct",
      (p) =>
        (p.groundTruth.harness.pinSource = p.groundTruth.harness.pinSource.replace(
          UPSTREAM_MAIN_SHA,
          UPSTREAM_MAIN_SHA.slice(0, 8) + "0".repeat(32),
        )),
      /groundTruth\.harness\.pinSource must cite src\/benchmark\/upstream\/pins\.ts on main at 44ba230ae6a1fa51c5dff8babd51af67a080f40e/,
    ],
    [
      "a readThrough with the bare a0bb77a9 citation appended",
      (p) => (p.groundTruth.readThrough += " a0bb77a9"),
      /cite #741 or its branch, which closes/,
    ],
    [
      "an otherwise valid task source with a closed-branch note",
      (p) => (p.taskSet.source.note = "osworld-r1-harness-rework"),
      /cite #741 or its branch, which closes/,
    ],
    [
      "the assets ruling text with #741 appended and applied unchanged",
      (p) => {
        const ruling = p.leadRulings.resolved.find((r: { id: string }) => r.id === "assets");
        ruling.ruling += " #741";
      },
      /cite #741 or its branch, which closes/,
    ],
    ["pacing at concurrency 4", (p) => (p.pacing.concurrency = 4), /pacing must copy/],
    [
      "the cost label dropped from the reported cost",
      (p) =>
        (p.secondaryReported = p.secondaryReported.map((s: string) =>
          s.startsWith("cost per") ? "cost per verified task (USD)" : s,
        )),
      /the reported cost must carry the label/,
    ],
    [
      "the API-billing runner pinned again",
      (p) =>
        (p.groundTruth.harness.files["scripts/python/run_multienv_claude.py"] = "0".repeat(64)),
      /API-billing agent or runner/,
    ],
    [
      "C1 with observe (#910)",
      (p) => p.tools.c1.push("mcp__myco-rt__observe"),
      /C1 must be exactly/,
    ],
    ["C1 with a shell", (p) => p.tools.c1.push("Bash"), /C1 must be exactly/],
    ["C1 with one tool", (p) => p.tools.c1.pop(), /C1 must be exactly/],
    ["primary arms swapped", (p) => (p.arms.primary.capability = "C1"), /C1\+I vs C1/],
    ["secondary in the bar", (p) => (p.arms.secondary.partOfBar = true), /secondary/],
    ["a fifth state tool", (p) => p.tools.capabilityAdds.push("state_text"), /four myco-state/],
    ["three tools", (p) => p.tools.capabilityAdds.pop(), /four myco-state/],
    ["a renamed tool", (p) => (p.tools.capabilityAdds[0] = "state_cells"), /four myco-state/],
    // Ruling 2.
    ["model null", (p) => (p.modelId = null), /claude-opus-5-5/],
    ["another model", (p) => (p.modelId = "claude-sonnet-5-5"), /claude-opus-5-5/],
    ["step budget null", (p) => (p.stepBudget = null), /step cap, 30/],
    ["step budget 50", (p) => (p.stepBudget = 50), /step cap, 30/],
    ["timeout null", (p) => (p.wallClockBudgetS = null), /timeout, 1800/],
    ["timeout 3600", (p) => (p.wallClockBudgetS = 3600), /timeout, 1800/],
    ["costs as billed USD", (p) => (p.costBasis = "billed USD"), /token-derived estimate/],
    ["a retry budget", (p) => (p.retryBudget = 1), /retry budget 0/],
    // Rulings 3 and B1: Calc only.
    [
      "Writer added back (round 2's task set)",
      (p) => {
        p.taskSet.domains.libreoffice_writer = {
          taskIds: [OTHER_UUID],
          taskIdsSha256: taskIdsSha256([OTHER_UUID]),
          infeasible: [OTHER_UUID],
          tasks: 1,
          feasible: 0,
        };
        p.taskSet.taskIds.push(OTHER_UUID);
      },
      /the task set must be libreoffice_calc only: libreoffice_writer is excluded/,
    ],
    [
      "the Writer exclusion without its reason",
      (p) => (p.taskSet.excluded.libreoffice_writer = "later"),
      /taskSet\.excluded\.libreoffice_writer must say why/,
    ],
    ["a dropped task", (p) => p.taskSet.taskIds.pop(), /47 distinct ids/],
    ["a duplicated task", (p) => (p.taskSet.taskIds[1] = p.taskSet.taskIds[0]), /47 distinct/],
    [
      "a swapped task",
      (p) => (p.taskSet.taskIds[0] = "00000000-0000-0000-0000-000000000000"),
      /taskIdsSha256/,
    ],
    // Round-2 mutant W12: the per-domain id-hash check is the only id pin a consistent swap
    // (the domain, the list and both recorded hashes all updated) cannot get past.
    [
      "a consistent swap of one Calc id (every recorded hash recomputed)",
      (p) => {
        const d = p.taskSet.domains.libreoffice_calc;
        d.taskIds[1] = OTHER_UUID;
        d.taskIdsSha256 = taskIdsSha256(d.taskIds);
        p.taskSet.taskIds = [...d.taskIds];
        p.taskSet.taskIdsSha256 = taskIdsSha256(d.taskIds);
      },
      /libreoffice_calc must be its 47 pinned ids/,
    ],
    [
      "a consistent swap is also caught by the all-ids pin in code",
      (p) => {
        const d = p.taskSet.domains.libreoffice_calc;
        d.taskIds[1] = OTHER_UUID;
        d.taskIdsSha256 = taskIdsSha256(d.taskIds);
        p.taskSet.taskIds = [...d.taskIds];
        p.taskSet.taskIdsSha256 = taskIdsSha256(d.taskIds);
      },
      new RegExp(`taskIds must hash to the pinned ${CALC_IDS_SHA256}`),
    ],
    ["an fc-v1 id", (p) => (p.taskSet.taskIds[0] = "fc-v1-001"), /fc-v1 task/],
    ["no infeasible task", (p) => (p.taskSet.infeasible = []), /infeasible must be/],
    [
      "Calc's infeasible task dropped",
      (p) => (p.taskSet.domains.libreoffice_calc.infeasible = []),
      /libreoffice_calc must be/,
    ],
    ["n 68", (p) => (p.taskSet.feasible = 68), /46 feasible/],
    ["WAA moved into phase 1", (p) => (p.taskSet.phase2 = []), /WAA stays phase 2/],
    ["another OSWorld pin", (p) => (p.taskSet.upstream.commit = "1".repeat(40)), /0ad41bee/],
    ["the power at n 68", (p) => (p.power.n = 68), /n = 46/],
    ["round 2's n 68 power row", (p) => (p.power.rows[0].power = 0.77), /must be 0\.56/],
    ["the power not stated", (p) => (p.power.statement = "about 0.5"), /must state 0\.56/],
    // Ruling 4.
    ["AT-SPI as the transport", (p) => (p.stateReach.transport = "at-spi"), /UNO accept pipe/],
    // Round-2 mutant W2: the "fallback only" check.
    [
      "AT-SPI as a co-equal backend",
      (p) => (p.stateReach.fallback = "AT-SPI may be used whenever the pipe is slow"),
      /UNO accept pipe/,
    ],
    ["a writable pipe", (p) => (p.stateReach.readOnly = false), /UNO accept pipe/],
    ["the agent opening the pipe", (p) => (p.stateReach.openedBy = "agent"), /UNO accept pipe/],
    [
      "no UNO integrity row",
      (p) =>
        (p.verdictIntegrity = p.verdictIntegrity.filter(
          (r: { id: string }) => r.id !== "uno-pipe-grader-isolation",
        )),
      /uno-pipe-grader-isolation/,
    ],
    // Ruling 5.
    [
      "a vendored asset",
      (p) => p.assets.vendored.push("benchmark/upstream/osworld/x.xlsx"),
      /nothing is vendored/,
    ],
    // Ground truth and pins.
    ["another grader", (p) => (p.groundTruth.grader = "src/benchmark/grade"), /DesktopEnv/],
    ["pass at 0.5", (p) => (p.groundTruth.passScore = 0.5), /exactly 1\.0/],
    [
      "a grader version for another commit",
      (p) => (p.groundTruth.graderVersion = "osworld-desktopenv-evaluate@x"),
      /grader version/,
    ],
    [
      "a harness file not a digest",
      (p) => (p.groundTruth.harness.files["desktop_env/server/main.py"] = "PENDING"),
      /not pinned/,
    ],
    [
      "the bridge in the shared files",
      (p) => (p.groundTruth.harness.files[p.groundTruth.harness.runnerFile] = "0".repeat(64)),
      /pinned on its own/,
    ],
    ["a bad bridge pin", (p) => (p.groundTruth.harness.runnerSha256 = "later"), /runnerSha256/],
    // Seeds, gate, bar, guardrails, analysis.
    ["equal seeds", (p) => (p.seeds.bootstrap = p.seeds.assignment), /must differ/],
    ["a gate in one arm", (p) => (p.gate = "present-in-C1+I"), /gate presence/],
    ["a gate-graded metric", (p) => (p.primaryMetric = "gate-verified rate"), /never the gate/],
    ["minDiscordant 4", (p) => (p.bar[0].minDiscordant = 4), /bar 1/],
    ["alpha 0.1", (p) => (p.bar[0].alpha = 0.1), /bar 1/],
    ["bar 2 unconditional", (p) => (p.bar[1].requires = []), /bar 2/],
    ["threshold 1.1", (p) => (p.bar[1].threshold = 1.1), /bar 2/],
    ["a third component", (p) => p.bar.push(p.bar[0]), /bar 1/],
    ["no tool-output scan", (p) => (p.guardrails = p.guardrails.slice(0, 1)), /tool-output-scan/],
    [
      "an analysis file changed",
      (p) => (p.analysis.files["src/state/i-v2-analysis.ts"] = "0".repeat(64)),
      /changed since the draft/,
    ],
    [
      "the shim changed",
      (p) => (p.analysis.files["src/state/i-v2-shim.ts"] = "0".repeat(64)),
      /i-v2-shim\.ts changed since the draft/,
    ],
    ["no frozen analysis files", (p) => (p.analysis.files = {}), /freeze the analysis/],
    [
      "another command",
      (p) => (p.analysis.command = "npx tsx scripts/capability-i-analysis.ts <pack.json>"),
      /analysis command/,
    ],
  ])("%s", (_name, mutate, re) => {
    expect(iV2PreregProblems(edit(mutate), ROOT).join("\n")).toMatch(re);
  });

  it("round 2's draft (Calc + Writer at n 68, #741 R1 provenance) fails on B1 and B2", () => {
    const r2 = edit((p) => {
      p.leadRulings.resolved = p.leadRulings.resolved.slice(0, 5);
      delete p.leadRulings.amendedBy;
      p.leadRulings.resolved[1].applied =
        "stepBudget 30 and wallClockBudgetS 1800, the R1 pilot's, as carried on #741's branch at a0bb77a9 and on main";
      p.taskSet.domains.libreoffice_writer = {
        taskIds: [OTHER_UUID],
        taskIdsSha256: taskIdsSha256([OTHER_UUID]),
        infeasible: [OTHER_UUID],
        tasks: 1,
        feasible: 0,
      };
      delete p.taskSet.excluded;
      p.power.n = 68;
      p.power.rows = [
        { p10: 0.2, p01: 0.05, power: 0.77 },
        { p10: 0.15, p01: 0.05, power: 0.49 },
      ];
    });
    const problems = iV2PreregProblems(r2, ROOT).join("\n");
    for (const re of [
      /resolved must be exactly/,
      /leadRulings\.amendedBy/,
      /claims #741 provenance for the step cap/,
      /step-cap-and-timeout must cite/,
      /writer-scope must record/,
      /libreoffice_writer is excluded/,
      /taskSet\.excluded\.libreoffice_writer must say why/,
      /n = 46/,
      /must be 0\.56/,
    ])
      expect(problems).toMatch(re);
  });

  it("the pre-ruling draft (round 1's content) fails on every ruling", () => {
    const pre = edit((p) => {
      p.leadRulingPending = [
        "harness: OSWorld's own runner vs Ultra/Claude Code, and the $0-API rule",
        "model and budget",
        "n: add Writer through state_text, or WAA in phase 2",
        "myco-state reach: a UNO accept pipe or an AT-SPI backend",
        "asset licence (#682)",
      ];
      delete p.leadRulings;
      p.harness = "proposed: OSWorld's own runner at the pin (#741's harness)";
      p.arms.baselineAgent = {
        agent: "mm_agents/anthropic/main.py#AnthropicAgent",
        observationType: "screenshot",
        actionSpace: "claude_computer_use",
      };
      p.groundTruth.harness.runnerFile = "scripts/python/run_multienv_claude.py";
      p.modelId = null;
      p.stepBudget = null;
      p.wallClockBudgetS = null;
      delete p.costBasis;
      delete p.taskSet.excluded;
      p.power = {
        statement:
          "about 0.5 for a 15-point net gain at n of about 40 (n 40, p10 0.20, p01 0.05: power 0.49)",
      };
      delete p.stateReach;
      delete p.verdictIntegrity;
      delete p.assets;
    });
    const problems = iV2PreregProblems(pre, ROOT).join("\n");
    for (const re of [
      /leadRulingPending must be an empty list/,
      /leadRulings.source/,
      /never AnthropicAgent/,
      /API-billing agent or runner/,
      /modelId must be claude-opus-5-5/,
      /step cap, 30/,
      /timeout, 1800/,
      /token-derived estimate/,
      /taskSet\.excluded\.libreoffice_writer must say why/,
      /n = 46/,
      /UNO accept pipe/,
      /uno-pipe-grader-isolation/,
      /nothing is vendored/,
    ])
      expect(problems).toMatch(re);
  });

  it.each([
    ["extra hex character", `${UPSTREAM_MAIN_SHA}0`],
    ["leading hex character", `0${UPSTREAM_MAIN_SHA}`],
    ["short SHA", UPSTREAM_MAIN_SHA.slice(0, 8)],
    ["uppercase SHA", UPSTREAM_MAIN_SHA.toUpperCase()],
    ["leading whitespace", ` ${UPSTREAM_MAIN_SHA}`],
    ["trailing whitespace", `${UPSTREAM_MAIN_SHA} `],
  ])("refuses a pinSource with %s", (_description, token) => {
    const problems = problemsOf((p) => {
      p.groundTruth.harness.pinSource = p.groundTruth.harness.pinSource.replace(
        UPSTREAM_MAIN_SHA,
        token,
      );
    });
    expect(problems).toContain(
      `groundTruth.harness.pinSource must cite src/benchmark/upstream/pins.ts on main at ${UPSTREAM_MAIN_SHA}`,
    );
  });

  it("loadIV2Prereg refuses a prereg.sha256 that is not the canonical hash, or a bad draft", () => {
    const tmp = mkdtempSync(join(tmpdir(), "i-v2-prereg-"));
    try {
      const p = raw() as unknown as { analysis: { files: Record<string, string> } };
      for (const rel of [
        I_V2_PREREG_JSON,
        I_V2_PREREG_HASH_FILE,
        "docs/product/capability-spec.md",
        FC_V1_TASKS_FILE,
        ...Object.keys(p.analysis.files),
      ])
        cpSync(join(ROOT, rel), join(tmp, rel), { recursive: true });
      expect(loadIV2Prereg(tmp).hash).toBe(preregHash(raw()));
      writeFileSync(join(tmp, I_V2_PREREG_HASH_FILE), `${"0".repeat(64)}\n`);
      expect(() => loadIV2Prereg(tmp)).toThrow(/records 0{64}, the canonical hash is/);
      cpSync(join(ROOT, I_V2_PREREG_HASH_FILE), join(tmp, I_V2_PREREG_HASH_FILE));
      writeFileSync(
        join(tmp, I_V2_PREREG_JSON),
        JSON.stringify(edit((q) => (q.taskSet.feasible = 70))),
      );
      expect(() => loadIV2Prereg(tmp)).toThrow(/46 feasible/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("toolListParityProblems: C1 exactly screenshot + computer-use, C1+I those plus the four", () => {
  const C1 = [...I_V2_C1_TOOLS];
  const CAP = [...I_V2_ARM_TOOLS["C1+I"]];

  it("accepts the exact lists, in any order", () => {
    expect(CAP).toEqual([...C1, ...I_V2_STATE_TOOLS]);
    expect(toolListParityProblems(C1, CAP)).toEqual([]);
    expect(toolListParityProblems([...C1].reverse(), [...CAP].reverse())).toEqual([]);
  });

  it.each<[string, unknown, unknown, RegExp]>([
    // The round-1 verifier's mutant: observe, a shell and an editor in both arms passed parity.
    [
      "observe, bash and an editor in both arms",
      [...C1, "mcp__myco-rt__observe", "bash", "str_replace_editor"],
      [...CAP, "mcp__myco-rt__observe", "bash", "str_replace_editor"],
      /C1 has a forbidden tool, mcp__myco-rt__observe: the tree-returning observe tool \(#910\)/,
    ],
    [
      "observe in C1 only",
      [...C1, "mcp__myco-rt__observe"],
      CAP,
      /C1 has a forbidden tool.*observe/,
    ],
    ["bash in C1 only", [...C1, "Bash"], CAP, /C1 has a forbidden tool, Bash: a shell/],
    ["an editor in C1+I", C1, [...CAP, "Edit"], /C1\+I has a forbidden tool, Edit: an editor/],
    ["an unknown extra tool", C1, [...CAP, "mcp__x__y"], /C1\+I has an extra tool mcp__x__y/],
    [
      "C1 with only computer",
      ["mcp__myco-osworld__computer"],
      CAP,
      /C1 lacks mcp__myco-osworld__screenshot/,
    ],
    [
      "the old one-tool C1",
      ["computer"],
      ["computer", ...STATE_TOOL_NAMES],
      /C1 has an extra tool computer/,
    ],
    ["a missing state tool", C1, CAP.slice(0, -1), /C1\+I lacks mcp__myco-state__state_ui_tree/],
    ["a dropped C1 tool in C1+I", C1, CAP.slice(1), /C1\+I lacks mcp__myco-osworld__screenshot/],
    ["a duplicate in C1+I", C1, [...CAP, CAP[0]], /C1\+I tool list has a duplicate/],
    ["a duplicate in C1", [...C1, C1[0]], CAP, /C1 tool list has a duplicate/],
    [
      "a state tool in C1",
      [...C1, I_V2_STATE_TOOLS[0]],
      CAP,
      /C1 has an extra tool mcp__myco-state/,
    ],
    ["an empty C1", [], CAP, /C1 lacks/],
    ["a C1 list that is not a list", "computer", CAP, /C1 tool list is not a list/],
    ["a C1+I list with a non-string", C1, [...CAP, 7], /C1\+I tool list is not a list/],
  ])("refuses %s", (_name, base, cap, re) => {
    expect(toolListParityProblems(base, cap).join("\n")).toMatch(re);
  });
});
