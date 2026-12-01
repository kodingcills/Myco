/**
 * Capability track I, i-v3 (GitHub #942): the draft pre-registration on the OSWorld Calc and
 * Writer subsets, with `state_text` as the fifth tool.
 *
 * - The committed draft loads, its recorded hash holds, and it is a draft with no run data.
 * - The task set: the 47 Calc and 23 Writer ids at OSWorld 0ad41bee, each domain's id hash
 *   written out here, one infeasible task per domain; none is an fc-v1 id.
 * - The tools: C1 exactly screenshot + computer; C1+I the five `myco-state` tools on the
 *   `sheets+text` toolset; each domain names the tools that act on it.
 * - The power: the exact computation reproduces the spec's §1.5 table and i-v2's figures,
 *   and the draft states n 68's values and the per-domain scenario.
 * - The checker names every broken rule (a mutation per rule).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STATE_TOOL_NAMES } from "../../src/state/api.ts";
import {
  I_V3_DOMAINS,
  I_V3_FEASIBLE,
  I_V3_PREREG_HASH_FILE,
  I_V3_PREREG_JSON,
  I_V3_TASK_IDS_SHA256,
  type IV3Prereg,
  iV3PreregProblems,
  iV3ToolListParityProblems,
  loadIV3Prereg,
  mcnemarExactPower,
  power2,
  readFcV1TaskIds,
  taskIdsSha256,
} from "../../src/state/i-v3-prereg.ts";
import { I_V3_ARM_TOOLS, I_V3_C1_TOOLS } from "../../src/state/i-v3-shim.ts";
import { preregHash } from "../../src/state/prereg.ts";
import { STATE_TOOLSETS } from "../../src/state/text-api.ts";

// biome-ignore lint/suspicious/noExplicitAny: the draft is edited loosely in mutation tests
type Json = any;

const ROOT = resolve(import.meta.dirname, "..", "..");
const raw = (): Json => JSON.parse(readFileSync(join(ROOT, I_V3_PREREG_JSON), "utf8"));
const problems = (change: (p: Json) => void): string[] => {
  const p = raw();
  change(p);
  return iV3PreregProblems(p as IV3Prereg, ROOT);
};
const has = (ps: string[], re: RegExp) => ps.some((x) => re.test(x));

describe("the committed i-v3 draft", () => {
  it("loads with no problems, its recorded hash holds, and it is a draft with no run data", () => {
    const { prereg, hash } = loadIV3Prereg(ROOT);
    expect(prereg.status).toBe("draft");
    expect(prereg.version).toBe(3);
    expect(hash).toBe(readFileSync(join(ROOT, I_V3_PREREG_HASH_FILE), "utf8").trim());
    expect(hash).toBe(preregHash(raw()));
    expect(raw().runData).toMatch(/^none/);
  });

  it("task set: 47 Calc and 23 Writer ids at the pin, one infeasible each, hashes written out", () => {
    const ts = raw().taskSet;
    const calc = ts.domains.libreoffice_calc;
    const writer = ts.domains.libreoffice_writer;
    expect(calc.taskIds).toHaveLength(47);
    expect(writer.taskIds).toHaveLength(23);
    // The SHA-256 of each domain's sorted ids, as in OSWorld's test_all.json at 0ad41bee.
    expect(taskIdsSha256(calc.taskIds)).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    expect(taskIdsSha256(writer.taskIds)).toBe(
      "b4d6836b5499585bc32c81ad76fd6d366f1b0d9c1c3417d5591c059e9a7de5b1",
    );
    expect(taskIdsSha256(ts.taskIds)).toBe(I_V3_TASK_IDS_SHA256);
    expect(ts.taskIds).toEqual([...calc.taskIds, ...writer.taskIds]);
    expect(ts.infeasible).toEqual([
      "2bd59342-0664-4ccb-ba87-79379096cc08",
      "bb8ccc78-479f-4a2f-a71e-d565e439436b",
    ]);
    expect([ts.tasks, ts.feasible]).toEqual([70, I_V3_FEASIBLE]);
    expect(ts.upstream.commit).toBe("0ad41bee56565efe7bb3c3a5ebc67590a1b8276f");
    expect(Object.keys(I_V3_DOMAINS)).toEqual(["libreoffice_calc", "libreoffice_writer"]);
  });

  it("shares no id with fc-v1 (Myco-authored tasks never get live trials)", () => {
    const fc = new Set(readFcV1TaskIds(ROOT));
    expect(fc.size).toBeGreaterThan(0);
    expect(raw().taskSet.taskIds.filter((id: string) => fc.has(id))).toEqual([]);
  });

  it("tools: C1 two shim tools; C1+I the five on sheets+text; acting tools per domain", () => {
    const t = raw().tools;
    expect(t.c1).toEqual(I_V3_C1_TOOLS);
    expect(t.capabilityAdds).toEqual([...STATE_TOOL_NAMES, "state_text"]);
    expect(t.capabilityAdds).toEqual(STATE_TOOLSETS["sheets+text"]);
    expect(t.stateToolset).toBe("sheets+text");
    const d = raw().taskSet.domains;
    expect(d.libreoffice_calc.actingTools).toEqual(STATE_TOOL_NAMES);
    expect(d.libreoffice_writer.actingTools).toEqual(["state_text"]);
  });

  it("harness: headless Claude Code on the subscription, $0 API, the i-v3 shim; never AnthropicAgent", () => {
    const p = raw();
    expect(p.harness).toMatchObject({
      id: "headless-claude-code-ultra/myco-osworld-shim",
      apiBilled: false,
      shim: "src/state/i-v3-shim.ts",
    });
    expect(JSON.stringify(p)).not.toMatch(
      /AnthropicAgent"|run_multienv_claude|mm_agents\/anthropic/,
    );
    expect(p.modelId).toBe("claude-opus-5-5");
    expect([p.stepBudget, p.wallClockBudgetS]).toEqual([30, 1800]);
    expect(p.groundTruth.harness.runnerSha256).toBe("PENDING");
    expect(p.groundTruth.harness.imageDigest).toBe("PENDING");
  });

  it("WAA is phase 2, listed and not pinned; nothing is vendored", () => {
    const p = raw();
    expect(p.taskSet.phase2).toEqual([
      expect.objectContaining({ id: "waa", status: "phase-2-not-pinned" }),
    ]);
    expect(p.assets.vendored).toEqual([]);
  });
});

describe("power (exact one-sided McNemar, at least 5 discordant)", () => {
  it("reproduces the spec's §1.5 table", () => {
    const table: Array<[number, number, number, number]> = [
      [40, 0.1, 0, 0.37],
      [40, 0.15, 0.05, 0.26],
      [40, 0.2, 0.05, 0.49],
      [40, 0.25, 0.05, 0.69],
      [90, 0.1, 0, 0.95],
      [90, 0.15, 0.05, 0.63],
      [90, 0.2, 0.05, 0.88],
    ];
    for (const [n, p10, p01, want] of table)
      expect(power2(mcnemarExactPower([{ n, p10, p01 }])), `${n} ${p10}/${p01}`).toBe(want);
  });

  it("reproduces i-v2's 0.56 and 0.31 at n 46, and states n 68's values", () => {
    expect(power2(mcnemarExactPower([{ n: 46, p10: 0.2, p01: 0.05 }]))).toBe(0.56);
    expect(power2(mcnemarExactPower([{ n: 46, p10: 0.15, p01: 0.05 }]))).toBe(0.31);
    const pw = raw().power;
    expect(pw.n).toBe(68);
    expect(pw.rows).toEqual([
      { p10: 0.2, p01: 0.05, power: 0.77 },
      { p10: 0.15, p01: 0.05, power: 0.49 },
    ]);
    expect(pw.domainRows[0]).toMatchObject({ id: "calc-gain-writer-null", power: 0.5 });
    for (const v of ["0.77", "0.49", "0.50", "0.56", "0.31"]) expect(pw.statement).toContain(v);
  });

  it("groups compose: splitting one group in two changes nothing", () => {
    const one = mcnemarExactPower([{ n: 30, p10: 0.2, p01: 0.05 }]);
    const two = mcnemarExactPower([
      { n: 12, p10: 0.2, p01: 0.05 },
      { n: 18, p10: 0.2, p01: 0.05 },
    ]);
    expect(two).toBeCloseTo(one, 12);
    expect(mcnemarExactPower([{ n: 4, p10: 1, p01: 0 }])).toBe(0);
    // The minimum discordant count is its own rule: at alpha 0.10, 4 of 4 has p 0.0625, so
    // only the minimum keeps it from counting.
    expect(mcnemarExactPower([{ n: 4, p10: 1, p01: 0 }], 0.1, 5)).toBe(0);
    expect(mcnemarExactPower([{ n: 4, p10: 1, p01: 0 }], 0.1, 4)).toBeCloseTo(1, 12);
    expect(mcnemarExactPower([{ n: 5, p10: 1, p01: 0 }])).toBeCloseTo(1, 12);
    expect(() => mcnemarExactPower([{ n: 3, p10: 0.7, p01: 0.5 }])).toThrow();
  });
});

describe("the pack-side tool-list check", () => {
  it("accepts the exact lists and refuses i-v2's four-tool list or a fifth tool in C1", () => {
    expect(iV3ToolListParityProblems(I_V3_C1_TOOLS, I_V3_ARM_TOOLS["C1+I"])).toEqual([]);
    expect(
      iV3ToolListParityProblems(
        I_V3_C1_TOOLS,
        I_V3_ARM_TOOLS["C1+I"].filter((t) => !t.endsWith("state_text")),
      ),
    ).toEqual(["C1+I lacks mcp__myco-state__state_text"]);
    expect(
      iV3ToolListParityProblems(
        [...I_V3_C1_TOOLS, "mcp__myco-state__state_text"],
        I_V3_ARM_TOOLS["C1+I"],
      ),
    ).toEqual(["C1 has an extra tool mcp__myco-state__state_text"]);
  });
});

describe("the checker names every broken rule", () => {
  const cases: Array<[string, (p: Json) => void, RegExp]> = [
    ["version 2", (p) => (p.version = 2), /track must be I, version 3/],
    ["another issue", (p) => (p.issue = "#856"), /issue must be #942/],
    [
      "a pending ruling",
      (p) => p.leadRulingPending.push("harness"),
      /leadRulingPending must be an empty list/,
    ],
    [
      "a ruling not resolved",
      (p) => (p.leadRulings.resolved[0].status = "PENDING"),
      /ruling harness must be RESOLVED/,
    ],
    [
      "a ruling without its comment",
      (p) => (p.leadRulings.resolved[5].ruling = "B1."),
      /writer-and-state-text must cite/,
    ],
    [
      "a #741 R1 claim",
      (p) => (p.leadRulings.resolved[6].applied += " as #741 R1"),
      /claims #741 provenance/,
    ],
    [
      "the budget at another SHA",
      (p) => (p.leadRulings.resolved[6].applied = "benchmark/pilot/r1/config.json"),
      /must cite benchmark\/pilot\/r1\/config.json at main/,
    ],
    [
      "i-v2 not said to be unchanged",
      (p) => (p.leadRulings.resolved[5].applied = "x"),
      /i-v2 is unchanged/,
    ],
    [
      "AnthropicAgent as the harness",
      (p) => (p.harness.id = "osworld/AnthropicAgent"),
      /the harness must be/,
    ],
    ["an API-billed harness", (p) => (p.harness.apiBilled = true), /the harness must be/],
    ["no $0-API rule", (p) => (p.harness.apiRule = "API allowed"), /\$0-API rule/],
    ["i-v2's shim", (p) => (p.harness.shim = "src/state/i-v2-shim.ts"), /the harness must be/],
    [
      "the four-tool surface",
      (p) => p.tools.capabilityAdds.pop(),
      /exactly the five myco-state tools/,
    ],
    [
      "the sheets toolset",
      (p) => (p.tools.stateToolset = "sheets"),
      /toolset must be sheets\+text/,
    ],
    ["observe in C1", (p) => p.tools.c1.push("mcp__myco-rt__observe"), /C1 must be exactly/],
    ["no Writer reader", (p) => p.stateReach.readers.pop(), /Calc and Writer readers/],
    ["a read-write pipe", (p) => (p.stateReach.readOnly = false), /read-only UNO accept pipe/],
    ["no e2e isolation test", (p) => p.verdictIntegrity[0].tests.pop(), /writer-state-e2e/],
    ["a vendored asset", (p) => p.assets.vendored.push("x.docx"), /nothing is vendored/],
    [
      "Writer dropped",
      (p) => delete p.taskSet.domains.libreoffice_writer,
      /exactly libreoffice_calc, libreoffice_writer/,
    ],
    [
      "a Writer id changed",
      (p) =>
        (p.taskSet.domains.libreoffice_writer.taskIds[0] = "00000000-0000-4000-8000-000000000000"),
      /libreoffice_writer must be its 23 pinned ids/,
    ],
    [
      "wrong acting tools",
      (p) => (p.taskSet.domains.libreoffice_writer.actingTools = ["state_read_range"]),
      /libreoffice_writer.actingTools/,
    ],
    ["an fc-v1 id", (p) => (p.taskSet.taskIds[0] = readFcV1TaskIds(ROOT)[0]), /is an fc-v1 task/],
    ["no WAA phase 2", (p) => (p.taskSet.phase2 = []), /WAA is phase 2/],
    ["WAA pinned into the bar", (p) => (p.taskSet.phase2[0].status = "pinned"), /WAA is phase 2/],
    ["another model", (p) => (p.modelId = "claude-sonnet-5-5"), /modelId must be claude-opus-5-5/],
    ["another step cap", (p) => (p.stepBudget = 50), /stepBudget must be/],
    ["an unlabelled cost", (p) => (p.costBasis = "USD"), /token-derived estimate/],
    ["the gate present", (p) => (p.gate = "present"), /absent in both arms/],
    ["a two-sided bar", (p) => (p.bar[0].test = "exact-mcnemar-two-sided"), /bar 1 must be/],
    ["power at n 46", (p) => (p.power.n = 46), /computed at n = 68/],
    ["an inflated power", (p) => (p.power.rows[0].power = 0.9), /must be 0.77/],
    ["a dropped domain scenario", (p) => (p.power.domainRows = []), /each per-domain scenario/],
    [
      "a wrong domain power",
      (p) => (p.power.domainRows[0].power = 0.6),
      /calc-gain-writer-null must be 0.50/,
    ],
    [
      "a statement without the null-Writer figure",
      (p) => (p.power.statement = p.power.statement.replaceAll("0.50", "0.5x")),
      /must state 0.50/,
    ],
    [
      "simulated rows allowed",
      (p) => (p.simulatedRows.provenance = "any"),
      /simulatedRows must record/,
    ],
    ["a guardrail dropped", (p) => p.guardrails.pop(), /guardrail tool-output-scan is missing/],
    [
      "the guard unfrozen",
      (p) => delete p.analysis.files["src/capability/analysis-guard.ts"],
      /must freeze src\/capability\/analysis-guard.ts/,
    ],
    [
      "a stale analysis digest",
      (p) => (p.analysis.files["src/state/i-v3-analysis.ts"] = "0".repeat(64)),
      /i-v3-analysis.ts changed since the draft/,
    ],
    ["another entry", (p) => (p.analysis.script = "x"), /analysis entry must be/],
    [
      "the spec section edited",
      (p) => (p.spec.sectionSha256 = "0".repeat(64)),
      /section changed since the draft/,
    ],
  ];
  it.each(cases)("%s", (_label, change, why) => {
    const ps = problems(change);
    expect(has(ps, why), ps.join("\n")).toBe(true);
  });
});
