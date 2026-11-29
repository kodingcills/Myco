/**
 * Track I pre-registration version 2 (GitHub #856): the committed i-v2 draft repoints track I
 * to the OSWorld office subset (#675 ruling 4) and applies the five lead rulings of
 * 2026-11-29 11:5xZ (#856 comment 7255383482). It loads hash-pinned; no ruling is pending; the
 * harness is headless Claude Code through the i-v2 shim, never OSWorld's API-billing
 * AnthropicAgent; the model is claude-opus-5-5 with #741 R1's step cap and timeout; the task
 * set is the 47 Calc + 23 Writer ids (68 feasible, 2 infeasible); the power is recomputed at
 * n 68; myco-state reaches soffice by the read-only UNO pipe; nothing is vendored; C1 is
 * exactly screenshot + computer-use and C1+I exactly those plus the four myco-state tools;
 * and i-v1 is untouched. A pre-ruling draft fails the checker.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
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

// Written out here, not read from the pre-registration, so an edit there fails these tests.
const CALC_IDS_SHA256 = "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79";
const WRITER_IDS_SHA256 = "b4d6836b5499585bc32c81ad76fd6d366f1b0d9c1c3417d5591c059e9a7de5b1";
const ALL_IDS_SHA256 = "5eaab695e771693f32153c6158995d90a7100b66e01af5084126faaaf1571160";
const CALC_INFEASIBLE = "2bd59342-0664-4ccb-ba87-79379096cc08";
const WRITER_INFEASIBLE = "bb8ccc78-479f-4a2f-a71e-d565e439436b";
const OSWORLD_PIN = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
const PR741_HEAD = "a0bb77a97770e67dfbc88a3fc90d5c90c1ebfe01";
const PR741_TASKS_SHA256 = "ccb0ff275fdd92aa4d9da191a2b6c83a119f423282d731a45a80ba3792bdc3fc";
const I_V1_HASH = "b8dcee32cdf0a5cac167f5a7eb53fc087abb5cac3f9602778784a536f39ae9a1";
const RULINGS = "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482";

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

  it("task set (ruling 3): the 47 Calc and 23 Writer ids of osworld-office-v1 at OSWorld 0ad41bee", () => {
    const ts = raw().taskSet;
    expect(Object.keys(ts.domains).sort()).toEqual(["libreoffice_calc", "libreoffice_writer"]);
    const calc = ts.domains.libreoffice_calc;
    const writer = ts.domains.libreoffice_writer;
    expect(calc.taskIds).toHaveLength(47);
    expect(writer.taskIds).toHaveLength(23);
    expect(taskIdsSha256(calc.taskIds)).toBe(CALC_IDS_SHA256);
    expect(taskIdsSha256(writer.taskIds)).toBe(WRITER_IDS_SHA256);
    expect(ts.taskIds).toEqual([...calc.taskIds, ...writer.taskIds]);
    expect(new Set(ts.taskIds).size).toBe(70);
    expect(taskIdsSha256(ts.taskIds)).toBe(ALL_IDS_SHA256);
    expect(ts.taskIdsSha256).toBe(ALL_IDS_SHA256);
    expect(ts.upstream.commit).toBe(OSWORLD_PIN);
    expect(ts.source).toMatchObject({
      pr: 741,
      commit: PR741_HEAD,
      tasksSha256: PR741_TASKS_SHA256,
    });
    expect(ts.phase2.join("\n")).toMatch(/WAA.*phase 2/);
  });

  it("68 feasible tasks are the bar's n; the 2 infeasible tasks are the invalid-target guardrail", () => {
    const p = raw();
    expect(p.taskSet.infeasible).toEqual([CALC_INFEASIBLE, WRITER_INFEASIBLE]);
    expect(p.taskSet.domains.libreoffice_calc).toMatchObject({ tasks: 47, feasible: 46 });
    expect(p.taskSet.domains.libreoffice_writer).toMatchObject({ tasks: 23, feasible: 22 });
    expect(p.taskSet.taskIds.filter((t) => !p.taskSet.infeasible.includes(t))).toHaveLength(68);
    expect(p.taskSet).toMatchObject({ tasks: 70, feasible: 68, k: 1 });
    const rule = p.guardrails.find((g) => g.id === "invalid-target-false-done")?.rule;
    expect(rule).toMatch(/2bd59342/);
    expect(rule).toMatch(/bb8ccc78/);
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

  it("no ruling is pending: all five are RESOLVED, each citing #856 comment 7255383482", () => {
    const p = raw();
    expect(p.leadRulingPending).toEqual([]);
    expect(p.leadRulings.source).toBe(RULINGS);
    expect(p.leadRulings.resolved.map((r) => r.id)).toEqual([
      "harness",
      "model-and-budget",
      "sample-size",
      "myco-state-reach",
      "assets",
    ]);
    for (const r of p.leadRulings.resolved) {
      expect(r.status).toBe("RESOLVED");
      expect(r.ruling).toMatch(/^Lead ruling [1-5] \(#856 comment 7255383482\)/);
      expect(r.applied.length).toBeGreaterThan(20);
    }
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
    expect(s).toHaveLength(140);
    expect(new Set(s.map((t) => `${t.taskId}/${t.arm}`)).size).toBe(140);
    expect(assignmentSchedule(p.taskSet.taskIds, p.seeds.assignment)).toEqual(s);
  });
});

describe("power (ruling 3): recomputed at n 68 by the spec's method", () => {
  it("mcnemarExactPower reproduces every row of capability-spec.md §1.5's table", () => {
    const spec = readFileSync(join(ROOT, "docs/product/capability-spec.md"), "utf8");
    const rows = [...spec.matchAll(/^ {2}\| (\d+) \| ([0-9.]+) \/ ([0-9.]+) \| ([0-9.]+) \|$/gm)];
    expect(rows).toHaveLength(7);
    for (const [, n, p10, p01, power] of rows)
      expect(power2(mcnemarExactPower(Number(n), Number(p10), Number(p01)))).toBe(Number(power));
  });

  it("states n 68: 0.77 (15-point net gain) and 0.49 (10-point); Calc alone was 0.56 and 0.31", () => {
    expect(power2(mcnemarExactPower(68, 0.2, 0.05))).toBe(0.77);
    expect(power2(mcnemarExactPower(68, 0.15, 0.05))).toBe(0.49);
    expect(power2(mcnemarExactPower(46, 0.2, 0.05))).toBe(0.56);
    expect(power2(mcnemarExactPower(46, 0.15, 0.05))).toBe(0.31);
    const pw = raw().power;
    expect(pw.n).toBe(68);
    expect(pw.rows).toEqual([
      { p10: 0.2, p01: 0.05, power: 0.77 },
      { p10: 0.15, p01: 0.05, power: 0.49 },
    ]);
    for (const s of ["n 68", "0.77", "0.49", "n 46", "0.56", "0.31"])
      expect(pw.statement).toContain(s);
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
      /harness must be RESOLVED, cite/,
    ],
    ["a ruling dropped", (p) => p.leadRulings.resolved.pop(), /resolved must be exactly/],
    ["another rulings source", (p) => (p.leadRulings.source = "#856"), /leadRulings.source/],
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
    // Ruling 3.
    [
      "Calc only",
      (p) => {
        delete p.taskSet.domains.libreoffice_writer;
        p.taskSet.taskIds = p.taskSet.domains.libreoffice_calc.taskIds;
      },
      /libreoffice_calc and libreoffice_writer/,
    ],
    [
      "a dropped Writer task",
      (p) => p.taskSet.domains.libreoffice_writer.taskIds.pop(),
      /libreoffice_writer must be/,
    ],
    ["a dropped task", (p) => p.taskSet.taskIds.pop(), /70 distinct ids/],
    ["a duplicated task", (p) => (p.taskSet.taskIds[1] = p.taskSet.taskIds[0]), /70 distinct/],
    [
      "a swapped task",
      (p) => (p.taskSet.taskIds[0] = "00000000-0000-0000-0000-000000000000"),
      /taskIdsSha256/,
    ],
    ["an fc-v1 id", (p) => (p.taskSet.taskIds[0] = "fc-v1-001"), /fc-v1 task/],
    ["no infeasible task", (p) => (p.taskSet.infeasible = []), /infeasible must be/],
    [
      "Writer's infeasible task dropped",
      (p) => (p.taskSet.domains.libreoffice_writer.infeasible = []),
      /libreoffice_writer must be/,
    ],
    ["n 46", (p) => (p.taskSet.feasible = 46), /68 feasible/],
    ["WAA moved into phase 1", (p) => (p.taskSet.phase2 = []), /WAA stays phase 2/],
    ["another OSWorld pin", (p) => (p.taskSet.upstream.commit = "1".repeat(40)), /0ad41bee/],
    ["the power at n 46", (p) => (p.power.n = 46), /n = 68/],
    ["the old n 40 power row", (p) => (p.power.rows[0].power = 0.49), /must be 0\.77/],
    ["the power not stated", (p) => (p.power.statement = "about 0.5"), /must state 0\.77/],
    // Ruling 4.
    ["AT-SPI as the transport", (p) => (p.stateReach.transport = "at-spi"), /UNO accept pipe/],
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
      delete p.taskSet.domains.libreoffice_writer;
      p.taskSet.taskIds = p.taskSet.domains.libreoffice_calc.taskIds;
      p.taskSet.tasks = 47;
      p.taskSet.feasible = 46;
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
      /libreoffice_calc and libreoffice_writer/,
      /n = 68/,
      /UNO accept pipe/,
      /uno-pipe-grader-isolation/,
      /nothing is vendored/,
    ])
      expect(problems).toMatch(re);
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
      expect(() => loadIV2Prereg(tmp)).toThrow(/68 feasible/);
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
