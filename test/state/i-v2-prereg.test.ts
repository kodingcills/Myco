/**
 * Track I pre-registration version 2 (GitHub #856): the committed i-v2 draft repoints track I
 * to the OSWorld Calc subset (#675 ruling 4). It loads hash-pinned; its task set is the 47
 * pinned libreoffice_calc ids (46 feasible, 1 infeasible); its bar is the spec's; its pending
 * list names the five rulings #856 lists; C1+I is C1 plus exactly the four myco-state tools;
 * and i-v1 is untouched.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import {
  FC_V1_TASKS_FILE,
  I_V2_PREREG_HASH_FILE,
  I_V2_PREREG_JSON,
  type IV2Prereg,
  iV2PreregProblems,
  loadIV2Prereg,
  readFcV1TaskIds,
  taskIdsSha256,
  toolListParityProblems,
} from "../../src/state/i-v2-prereg.ts";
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
const INFEASIBLE = "2bd59342-0664-4ccb-ba87-79379096cc08";
const OSWORLD_PIN = "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f";
const PR741_HEAD = "a0bb77a97770e67dfbc88a3fc90d5c90c1ebfe01";
const PR741_TASKS_SHA256 = "ccb0ff275fdd92aa4d9da191a2b6c83a119f423282d731a45a80ba3792bdc3fc";
const C1_RUNNER = "f7fbb6006bad43270a521575cab663562dadb55093623103a3836250a20b46b5";
const I_V1_HASH = "b8dcee32cdf0a5cac167f5a7eb53fc087abb5cac3f9602778784a536f39ae9a1";

describe("the committed i-v2 draft", () => {
  it("loads with no problems; its recorded hash is the canonical-JSON hash; status draft", () => {
    const { prereg, hash } = loadIV2Prereg(ROOT);
    expect(readFileSync(join(ROOT, I_V2_PREREG_HASH_FILE), "utf8").trim()).toBe(hash);
    expect(hash).toBe(preregHash(raw()));
    expect(prereg).toMatchObject({ track: "I", version: 2, status: "draft" });
  });

  it("leaves i-v1 untouched: same hash, still loads, and i-v2 names it as predecessor", () => {
    expect(readFileSync(join(ROOT, I_PREREG_HASH_FILE), "utf8").trim()).toBe(I_V1_HASH);
    expect(loadIPrereg(ROOT).hash).toBe(I_V1_HASH);
    const p = raw() as unknown as { predecessor: { preregSha256: string } };
    expect(p.predecessor.preregSha256).toBe(I_V1_HASH);
  });

  it("task set: the 47 libreoffice_calc ids of osworld-office-v1 at OSWorld 0ad41bee", () => {
    const ts = raw().taskSet;
    expect(ts.taskIds).toHaveLength(47);
    expect(new Set(ts.taskIds).size).toBe(47);
    expect(taskIdsSha256(ts.taskIds)).toBe(CALC_IDS_SHA256);
    expect(ts.taskIdsSha256).toBe(CALC_IDS_SHA256);
    expect(ts.upstream.commit).toBe(OSWORLD_PIN);
    expect(ts.source).toMatchObject({
      pr: 741,
      commit: PR741_HEAD,
      tasksSha256: PR741_TASKS_SHA256,
    });
  });

  it("46 feasible tasks are the bar's n; the 1 infeasible task is the invalid-target guardrail", () => {
    const p = raw();
    expect(p.taskSet.infeasible).toEqual([INFEASIBLE]);
    expect(p.taskSet.taskIds.filter((t) => t !== INFEASIBLE)).toHaveLength(46);
    expect(p.taskSet).toMatchObject({ tasks: 47, feasible: 46, k: 1 });
    expect(p.guardrails.find((g) => g.id === "invalid-target-false-done")?.rule).toMatch(
      /2bd59342/,
    );
  });

  it("shares no id with fc-v1, the Myco-authored set it replaces", () => {
    const fc = readFcV1TaskIds(ROOT);
    expect(fc).toHaveLength(100);
    expect(raw().taskSet.taskIds.filter((t) => fc.includes(t))).toEqual([]);
  });

  it("ground truth: upstream DesktopEnv.evaluate(), a pass is exactly 1.0, pins from #741", () => {
    const gt = raw().groundTruth;
    expect(gt.grader).toBe("desktop_env/desktop_env.py#DesktopEnv.evaluate");
    expect(gt.graderVersion).toBe(`osworld-desktopenv-evaluate@${OSWORLD_PIN}`);
    expect(gt.passScore).toBe(1);
    expect(gt.harness.commit).toBe(OSWORLD_PIN);
    expect(gt.harness.runnerByArm).toEqual({ C1: C1_RUNNER, "C1+I": "PENDING" });
    expect(gt.harness.imageDigest).toBe("PENDING");
    expect(Object.keys(gt.harness.files)).toHaveLength(12);
  });

  it("arms: C1 is #741's no-gate AnthropicAgent; C1+I adds exactly the four myco-state tools", () => {
    const p = raw();
    expect(p.arms.primary).toEqual({ capability: "C1+I", baseline: "C1" });
    expect(p.arms.baselineAgent).toEqual({
      agent: "mm_agents/anthropic/main.py#AnthropicAgent",
      observationType: "screenshot",
      actionSpace: "claude_computer_use",
    });
    expect([...p.tools.capabilityAdds].sort()).toEqual([...STATE_TOOL_NAMES].sort());
    expect(p.tools.capabilityAdds).toHaveLength(4);
    expect(p.arms.secondary).toMatchObject({
      capability: "hcu+shell+I",
      baseline: "hcu+shell",
      partOfBar: false,
      status: "pending",
    });
    expect(p.gate).toBe("absent-in-both-arms");
  });

  it("the bar is the spec's track I bar; the power statement is the spec table's 0.49", () => {
    const p = raw();
    // The same spec section, by hash, as i-v1.
    const v1 = JSON.parse(
      readFileSync(join(ROOT, "docs/product/capability-prereg/i-v1/prereg.json"), "utf8"),
    ) as { spec: unknown; bar: unknown };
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
    const spec = readFileSync(join(ROOT, "docs/product/capability-spec.md"), "utf8");
    expect(spec).toContain("| 40 | 0.20 / 0.05 | 0.49 |");
    expect(p.power.statement).toMatch(/about 0\.5 for a 15-point net gain at n of about 40/);
  });

  it("lists the five pending rulings #856 names; model and step budget are null", () => {
    const p = raw();
    expect(p.leadRulingPending).toHaveLength(5);
    const all = p.leadRulingPending.join("\n");
    for (const re of [
      /OSWorld's own runner.*Ultra\/Claude Code.*\$0-API/,
      /model and budget/,
      /Writer through state_text.*WAA in phase 2/,
      /soffice.*UNO accept pipe.*AT-SPI backend/,
      /licence \(#682\)/,
    ])
      expect(all).toMatch(re);
    expect(p.modelId).toBeNull();
    expect(p.stepBudget).toBeNull();
  });

  it("the run order covers every (task, arm) once, ABBA, from the pre-registered seed", () => {
    const p = raw();
    const s = assignmentSchedule(p.taskSet.taskIds, p.seeds.assignment);
    expect(s).toHaveLength(94);
    expect(new Set(s.map((t) => `${t.taskId}/${t.arm}`)).size).toBe(94);
    expect(assignmentSchedule(p.taskSet.taskIds, p.seeds.assignment)).toEqual(s);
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
    ["pending list not a list", (p) => (p.leadRulingPending = "none"), /leadRulingPending/],
    ["spec section hash", (p) => (p.spec.sectionSha256 = "0".repeat(64)), /section changed/],
    ["primary arms swapped", (p) => (p.arms.primary.capability = "C1"), /C1\+I vs C1/],
    [
      "C1 with the a11y tree",
      (p) => (p.arms.baselineAgent.observationType = "a11y_tree"),
      /AnthropicAgent/,
    ],
    ["secondary in the bar", (p) => (p.arms.secondary.partOfBar = true), /secondary/],
    ["a fifth tool", (p) => p.tools.capabilityAdds.push("state_text"), /four myco-state/],
    ["three tools", (p) => p.tools.capabilityAdds.pop(), /four myco-state/],
    ["a renamed tool", (p) => (p.tools.capabilityAdds[0] = "state_cells"), /four myco-state/],
    ["a dropped task", (p) => p.taskSet.taskIds.pop(), /47 distinct ids/],
    ["a duplicated task", (p) => (p.taskSet.taskIds[1] = p.taskSet.taskIds[0]), /47 distinct/],
    [
      "a swapped task",
      (p) => (p.taskSet.taskIds[0] = "00000000-0000-0000-0000-000000000000"),
      /taskIdsSha256/,
    ],
    ["an fc-v1 id", (p) => (p.taskSet.taskIds[0] = "fc-v1-001"), /fc-v1 task/],
    ["no infeasible task", (p) => (p.taskSet.infeasible = []), /one infeasible/],
    [
      "an infeasible id outside the set",
      (p) => (p.taskSet.infeasible = ["fc-v1-001"]),
      /one infeasible/,
    ],
    ["n 90", (p) => (p.taskSet.feasible = 90), /46 feasible/],
    ["another OSWorld pin", (p) => (p.taskSet.upstream.commit = "1".repeat(40)), /0ad41bee/],
    ["another grader", (p) => (p.groundTruth.grader = "src/benchmark/grade"), /DesktopEnv/],
    ["pass at 0.5", (p) => (p.groundTruth.passScore = 0.5), /exactly 1\.0/],
    [
      "a grader version for another commit",
      (p) => (p.groundTruth.graderVersion = "osworld-desktopenv-evaluate@x"),
      /grader version/,
    ],
    [
      "a harness file not a digest",
      (p) => (p.groundTruth.harness.files["lib_run_single.py"] = "PENDING"),
      /not pinned/,
    ],
    [
      "the runner in the shared files",
      (p) => (p.groundTruth.harness.files[p.groundTruth.harness.runnerFile] = "0".repeat(64)),
      /per arm/,
    ],
    [
      "a bad runner pin",
      (p) => (p.groundTruth.harness.runnerByArm["C1+I"] = "later"),
      /runnerByArm/,
    ],
    [
      "one runner for both arms",
      (p) => (p.groundTruth.harness.runnerByArm["C1+I"] = C1_RUNNER),
      /same runner/,
    ],
    ["equal seeds", (p) => (p.seeds.bootstrap = p.seeds.assignment), /must differ/],
    ["a retry budget", (p) => (p.retryBudget = 1), /retry budget 0/],
    ["a simulated model label", (p) => (p.modelId = "simulated"), /Claude model id/],
    ["frozen without a model", (p) => (p.status = "frozen"), /frozen pre-registration needs/],
    ["a gate in one arm", (p) => (p.gate = "present-in-C1+I"), /gate presence/],
    ["a gate-graded metric", (p) => (p.primaryMetric = "gate-verified rate"), /never the gate/],
    ["minDiscordant 4", (p) => (p.bar[0].minDiscordant = 4), /bar 1/],
    ["alpha 0.1", (p) => (p.bar[0].alpha = 0.1), /bar 1/],
    ["bar 2 unconditional", (p) => (p.bar[1].requires = []), /bar 2/],
    ["threshold 1.1", (p) => (p.bar[1].threshold = 1.1), /bar 2/],
    ["a third component", (p) => p.bar.push(p.bar[0]), /bar 1/],
    ["no power statement", (p) => (p.power.statement = "high"), /0\.49/],
    ["no tool-output scan", (p) => (p.guardrails = p.guardrails.slice(0, 1)), /tool-output-scan/],
    [
      "an analysis file changed",
      (p) => (p.analysis.files["src/state/i-v2-analysis.ts"] = "0".repeat(64)),
      /changed since the draft/,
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
        JSON.stringify(edit((q) => (q.taskSet.feasible = 47))),
      );
      expect(() => loadIV2Prereg(tmp)).toThrow(/46 feasible/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("toolListParityProblems: C1+I is C1 plus exactly the four myco-state tools", () => {
  const ADDS = STATE_TOOL_NAMES;
  const C1 = ["computer"];
  const CAP = ["computer", ...ADDS];

  it("accepts C1 plus exactly the four, in any order", () => {
    expect(toolListParityProblems(C1, CAP, ADDS)).toEqual([]);
    expect(toolListParityProblems(C1, [...CAP].reverse(), ADDS)).toEqual([]);
  });

  it.each<[string, unknown, unknown, RegExp]>([
    ["a missing state tool", C1, CAP.slice(0, -1), /lacks state_ui_tree/],
    ["another added tool", C1, [...CAP, "bash"], /adds bash, not a myco-state tool/],
    ["a dropped C1 tool", C1, [...ADDS], /drops C1's computer/],
    ["a duplicate in C1+I", C1, [...CAP, "computer"], /C1\+I tool list has a duplicate/],
    ["a duplicate in C1", ["computer", "computer"], CAP, /C1 tool list has a duplicate/],
    ["a state tool already in C1", ["computer", ADDS[0]], CAP, /C1 already has/],
    ["an empty C1", [], [...ADDS], /C1 tool list is empty/],
    ["a C1 list that is not a list", "computer", CAP, /C1 tool list is not a list/],
    ["a C1+I list with a non-string", C1, [...CAP, 7], /C1\+I tool list is not a list/],
  ])("refuses %s", (_name, base, cap, re) => {
    expect(toolListParityProblems(base, cap, ADDS).join("\n")).toMatch(re);
  });
});
