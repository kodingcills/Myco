/**
 * #909, first PR: the pb-v1 pre-registration draft (`src/state/pb-prereg.ts`,
 * `docs/product/capability-prereg/pb-v1/prereg.draft.json`).
 *
 * Pins: the committed draft is well-formed; its arms are exactly `PB_ARM_TOOLS`; it inherits
 * i-v2's task set by hash and never copies ids; it states $0 API and no gate; its power rows
 * are what the exact McNemar computation gives (the n 40 row reproduces the spec's 0.49); it
 * cannot pass as a frozen pre-registration (not named prereg.json, so the freeze and adoption
 * checks skip it; and `pbFreezeBlockers` lists every missing piece, read from the repo).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listPreregs } from "../../src/capability/prereg-freeze.ts";
import { STATE_SERVER_NAME } from "../../src/integrity/surface.ts";
import { PB_ARM_TOOLS } from "../../src/state/pb-arms.ts";
import {
  I_V2_PREREG,
  loadPbPreregDraft,
  mcnemarOneSidedP,
  mcnemarPower,
  PB_PREREG_DRAFT,
  PERCEIVE_SERVER_SCRIPT,
  pbFreezeBlockers,
  pbPreregDraftProblems,
} from "../../src/state/pb-prereg.ts";

// biome-ignore lint/suspicious/noExplicitAny: tests mutate the parsed draft loosely
type Loose = Record<string, any>;
const ROOT = resolve(import.meta.dirname, "..", "..");
const draft = loadPbPreregDraft(ROOT);
const clone = () => structuredClone(draft) as Loose;

describe("the committed pb-v1 draft", () => {
  it("is well-formed", () => {
    expect(pbPreregDraftProblems(draft)).toEqual([]);
  });

  it("is a draft with pending rulings, no analysis, and live runs forbidden", () => {
    expect(draft.status).toBe("draft");
    expect((draft.leadRulingPending as unknown[]).length).toBeGreaterThan(0);
    expect(draft.analysis).toBeNull();
    expect(draft.liveRuns).toBe("forbidden");
    expect(draft.gate).toBe("absent-in-all-arms");
    expect((draft.harness as Record<string, unknown>).apiSpendUsd).toBe(0);
    expect(draft.modelId).toBe("claude-opus-5-5");
  });

  it("records exactly the arms in code", () => {
    expect((draft.arms as Record<string, unknown>).tools).toEqual(PB_ARM_TOOLS);
  });

  it("inherits i-v2's task set by hash and lists no task id", () => {
    const ts = draft.taskSet as Loose;
    expect(ts.inherits.prereg).toBe(I_V2_PREREG);
    expect(ts.inherits.taskIdsSha256).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    expect(JSON.stringify(draft)).not.toMatch(
      /"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/,
    );
  });

  it("is not a pre-registration to the freeze and guard-adoption checks", () => {
    expect(PB_PREREG_DRAFT.endsWith("/prereg.draft.json")).toBe(true);
    expect(listPreregs(ROOT).some((p) => p.includes("/pb-v1/"))).toBe(false);
  });

  it("cannot be frozen as it stands: every blocker is listed, read from the repo", () => {
    expect(pbFreezeBlockers(draft, ROOT)).toEqual([
      "STATUS_DRAFT",
      "LEAD_RULING_PENDING",
      "I_V2_NOT_ON_MAIN",
      "ANALYSIS_MISSING",
      "PERCEIVE_SERVER_NOT_BUILT",
      "STATE_EXPOSURE_FILTER_MISSING",
      "BUDGET_NOT_PINNED",
    ]);
  });
});

describe("pbPreregDraftProblems refuses each broken draft (bite checks)", () => {
  const cases: [string, (d: Loose) => void, string][] = [
    [
      "a tree added to pixels",
      (d) => d.arms.tools.pixels.push("mcp__myco-state__state_ui_tree"),
      "PB_DRAFT_ARMS_DRIFT",
    ],
    ["a tool dropped from fused", (d) => d.arms.tools.fused.pop(), "PB_DRAFT_ARMS_DRIFT"],
    [
      "an extra arm",
      (d) => {
        d.arms.tools.extra = [];
      },
      "PB_DRAFT_ARMS_DRIFT",
    ],
    ["a reordered fallback chain", (d) => d.arms.fallbackChain.reverse(), "PB_DRAFT_SOURCES_DRIFT"],
    ["a11y given app-api", (d) => d.arms.sources.a11y.push("app-api"), "PB_DRAFT_SOURCES_DRIFT"],
    [
      "status frozen",
      (d) => {
        d.status = "frozen";
      },
      "PB_DRAFT_NOT_DRAFT",
    ],
    [
      "another schema",
      (d) => {
        d.schema = "myco.capability.prereg/1";
      },
      "PB_DRAFT_SCHEMA",
    ],
    [
      "copied task ids",
      (d) => {
        d.taskSet.taskIds = ["x"];
      },
      "PB_DRAFT_DUPLICATES_I_V2",
    ],
    [
      "a malformed inherited hash",
      (d) => {
        d.taskSet.inherits.taskIdsSha256 = "abc";
      },
      "PB_DRAFT_TASKSET_REF",
    ],
    [
      "another inherited prereg",
      (d) => {
        d.taskSet.inherits.prereg = "docs/product/capability-prereg/i-v1/prereg.json";
      },
      "PB_DRAFT_TASKSET_REF",
    ],
    [
      "API spend",
      (d) => {
        d.harness.apiSpendUsd = 5;
      },
      "PB_DRAFT_HARNESS",
    ],
    [
      "the OSWorld API runner",
      (d) => {
        d.harness.kind = "osworld-anthropic-agent";
      },
      "PB_DRAFT_HARNESS",
    ],
    [
      "a gate in the arms",
      (d) => {
        d.gate = "present-in-all-arms";
      },
      "PB_DRAFT_GATE",
    ],
    [
      "no pending rulings",
      (d) => {
        d.leadRulingPending = [];
      },
      "PB_DRAFT_PENDING_EMPTY",
    ],
    [
      "an inflated power row",
      (d) => {
        d.power.rows[2].power = 0.9;
      },
      "PB_DRAFT_POWER",
    ],
    [
      "no power rows",
      (d) => {
        d.power.rows = [];
      },
      "PB_DRAFT_POWER",
    ],
    [
      "an analysis before freeze",
      (d) => {
        d.analysis = { command: "x" };
      },
      "PB_DRAFT_ANALYSIS_PRESENT",
    ],
    [
      "live runs allowed",
      (d) => {
        d.liveRuns = "allowed";
      },
      "PB_DRAFT_LIVE_RUNS",
    ],
  ];
  for (const [name, f, code] of cases)
    it(name, () => {
      const d = clone();
      f(d);
      expect(pbPreregDraftProblems(d)).toEqual([code]);
    });

  it("a non-object", () => {
    expect(pbPreregDraftProblems([])).toEqual(["PB_DRAFT_NOT_OBJECT"]);
    expect(pbPreregDraftProblems(null)).toEqual(["PB_DRAFT_NOT_OBJECT"]);
  });
});

describe("exact McNemar power", () => {
  it("reproduces the capability spec §1.5 table: n 40, p10 0.20, p01 0.05 gives 0.49", () => {
    expect(
      mcnemarPower({ n: 40, p10: 0.2, p01: 0.05, alpha: 0.05, minDiscordant: 5 }).toFixed(2),
    ).toBe("0.49");
  });

  it("one-sided p-values: 5 of 5 is 1/32; 0 of d is 1", () => {
    expect(mcnemarOneSidedP(5, 5)).toBeCloseTo(1 / 32, 12);
    expect(mcnemarOneSidedP(7, 0)).toBe(1);
    expect(mcnemarOneSidedP(10, 9)).toBeCloseTo(11 / 1024, 12);
  });

  it("the minimum discordant count bites where alpha alone would reject (alpha 0.1, d = 4)", () => {
    // 4 of 4 discordant has p = 1/16 = 0.0625: below alpha 0.1, but under the 5-task minimum.
    expect(mcnemarOneSidedP(4, 4)).toBeCloseTo(1 / 16, 12);
    const at = (minDiscordant: number) =>
      mcnemarPower({ n: 4, p10: 0.9, p01: 0.05, alpha: 0.1, minDiscordant });
    expect(at(5)).toBe(0);
    expect(at(4)).toBeGreaterThan(0.5);
  });

  it("the minimum discordant count bites: below it nothing is rejected", () => {
    expect(mcnemarPower({ n: 4, p10: 0.9, p01: 0.05, alpha: 0.05, minDiscordant: 5 })).toBe(0);
  });

  it("grows with n and with the effect", () => {
    const at = (n: number, p10: number) =>
      mcnemarPower({ n, p10, p01: 0.05, alpha: 0.05, minDiscordant: 5 });
    expect(at(68, 0.2)).toBeGreaterThan(at(46, 0.2));
    expect(at(68, 0.2)).toBeGreaterThan(at(68, 0.15));
  });

  it("refuses an impossible input", () => {
    expect(() =>
      mcnemarPower({ n: 0, p10: 0.2, p01: 0.05, alpha: 0.05, minDiscordant: 5 }),
    ).toThrow("POWER_INPUT_INVALID");
    expect(() =>
      mcnemarPower({ n: 10, p10: 0.8, p01: 0.5, alpha: 0.05, minDiscordant: 5 }),
    ).toThrow("POWER_INPUT_INVALID");
  });
});

describe("pbFreezeBlockers on a fixture repo (fails closed)", () => {
  const root = mkdtempSync(join(tmpdir(), "pb-freeze-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const ready = () => {
    const d = clone();
    d.status = "frozen";
    d.leadRulingPending = [];
    d.analysis = { command: "npx tsx scripts/pb-v1-analysis.ts <pack.json>" };
    d.stepBudget = 50;
    d.wallClockBudgetS = 1800;
    return d;
  };
  const hash = (draft.taskSet as Loose).inherits.taskIdsSha256;
  const filtering = new Set([STATE_SERVER_NAME]);

  it("clears only when every piece exists", () => {
    put(I_V2_PREREG, JSON.stringify({ status: "frozen", taskSet: { taskIdsSha256: hash } }));
    put(PERCEIVE_SERVER_SCRIPT, "// fixture");
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual([]);
  });

  it("each missing piece blocks", () => {
    expect(pbFreezeBlockers(ready(), root, new Set())).toEqual(["STATE_EXPOSURE_FILTER_MISSING"]);
    const noBudget = ready();
    noBudget.stepBudget = null;
    expect(pbFreezeBlockers(noBudget, root, filtering)).toEqual(["BUDGET_NOT_PINNED"]);
    put(I_V2_PREREG, JSON.stringify({ status: "draft", taskSet: { taskIdsSha256: hash } }));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_NOT_FROZEN"]);
    put(
      I_V2_PREREG,
      JSON.stringify({ status: "frozen", taskSet: { taskIdsSha256: "0".repeat(64) } }),
    );
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_TASKSET_MISMATCH"]);
    put(I_V2_PREREG, "{not json");
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_NOT_ON_MAIN"]);
    put(I_V2_PREREG, JSON.stringify({ status: "frozen", taskSet: { taskIdsSha256: hash } }));
    rmSync(join(root, PERCEIVE_SERVER_SCRIPT));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["PERCEIVE_SERVER_NOT_BUILT"]);
  });
});
