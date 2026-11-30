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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listPreregs } from "../../src/capability/prereg-freeze.ts";
import { STATE_SERVER_NAME } from "../../src/integrity/surface.ts";
import { PB_ARM_TOOLS } from "../../src/state/pb-arms.ts";
import {
  I_V2_PREREG,
  loadPbPreregDraft,
  mcnemarPower,
  mcnemarTailP,
  PB_HARNESS_ID,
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
    // i-v2's Calc-only set under PR #875 lead ruling B1: the 47 libreoffice_calc ids (n 46),
    // the libreoffice_calc taskIdsSha256 i-v2 records at PR #875 head 071b89b9.
    expect(ts.inherits.taskIdsSha256).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    expect(ts.planningN.n).toBe(ts.planningN.calcFeasible);
    expect(ts.planningN.n).toBe(46);
    expect(ts.planningN).not.toHaveProperty("writerFeasible");
    expect(JSON.stringify(draft)).not.toMatch(
      /"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/,
    );
  });

  it("is not a pre-registration to the freeze and guard-adoption checks", () => {
    expect(PB_PREREG_DRAFT.endsWith("/prereg.draft.json")).toBe(true);
    expect(listPreregs(ROOT).some((p) => p.includes("/pb-v1/"))).toBe(false);
  });

  // #915 round-1 N4: the i-v2 blockers depend on whether PR #875 has merged, so the repo read
  // pins them by merge state, and the exact list is pinned on a fixture root with no i-v2.
  it("cannot be frozen as it stands: every blocker is listed, read from the repo", () => {
    const got = pbFreezeBlockers(draft, ROOT);
    const iv2Codes = ["I_V2_NOT_ON_MAIN", "I_V2_NOT_FROZEN", "I_V2_TASKSET_MISMATCH"];
    const iv2Part = got.filter((c) => iv2Codes.includes(c) || c === "HARNESS_DIFFERS_FROM_I_V2");
    expect(got.filter((c) => !iv2Part.includes(c))).toEqual([
      "STATUS_DRAFT",
      "LEAD_RULING_PENDING",
      "ANALYSIS_MISSING",
      "PERCEIVE_SERVER_NOT_BUILT",
      "STATE_EXPOSURE_FILTER_MISSING",
    ]);
    if (existsSync(join(ROOT, I_V2_PREREG)))
      // i-v2 on main runs on its own shim, so pb-v1's harness differs until follow-up 5.
      expect(iv2Part).toContain("HARNESS_DIFFERS_FROM_I_V2");
    else expect(iv2Part).toEqual(["I_V2_NOT_ON_MAIN"]);
  });

  it("cannot be frozen on a root without i-v2: the exact blocker list", () => {
    const empty = mkdtempSync(join(tmpdir(), "pb-freeze-empty-"));
    try {
      expect(pbFreezeBlockers(draft, empty)).toEqual([
        "STATUS_DRAFT",
        "LEAD_RULING_PENDING",
        "I_V2_NOT_ON_MAIN",
        "ANALYSIS_MISSING",
        "PERCEIVE_SERVER_NOT_BUILT",
        "STATE_EXPOSURE_FILTER_MISSING",
      ]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("the Track I lead rulings (#856) are applied", () => {
  const rulings = draft.leadRulings as Loose;

  it("cites the ruling comment and applies all five", () => {
    expect(rulings.source).toBe(
      "https://github.com/kodingcills/Myco/issues/856#issuecomment-7255383482",
    );
    expect((rulings.applied as Loose[]).map((r) => r.id)).toEqual([
      "harness",
      "model-and-budget",
      "sample-size",
      "myco-state-reach",
      "assets",
    ]);
  });

  it("cites the 17:2xZ amendments (PR #875 comment 7259678317)", () => {
    expect(rulings.amendedBy.source).toBe(
      "https://github.com/kodingcills/Myco/pull/875#issuecomment-7259678317",
    );
  });

  it("ruling 2 and B2: 30 steps and 1800 s are the fc-v1 R1 pilot values on main", () => {
    const r1 = JSON.parse(
      readFileSync(join(ROOT, "benchmark/pilot/r1/config.json"), "utf8"),
    ) as Loose;
    expect(r1.taskSetVersion).toBe("fc-v1");
    expect(draft.stepBudget).toBe(r1.actuatorLoopPolicy.stepBudget);
    expect(draft.wallClockBudgetS).toBe(r1.pacing.trialTimeoutS);
    expect(draft.stepBudget).toBe(30);
    expect(draft.wallClockBudgetS).toBe(1800);
    // B2: cited with the literal main SHA and file path, never as #741's R1 budget.
    expect(draft.budgetSource).toMatch(
      /fc-v1 R1 pilot values on main at [0-9a-f]{40}\b.*benchmark\/pilot\/r1\/config\.json/,
    );
    expect(JSON.stringify(draft)).not.toMatch(/#741|a0bb77a9/);
  });

  it("B1: Writer is excluded and recorded as resolved; power is stated at n 46", () => {
    const size = (rulings.applied as Loose[]).find((r) => r.id === "sample-size") as Loose;
    expect(size.applied).toMatch(
      /^RESOLVED: Writer excluded from pb-v1, as from i-v2: the myco-state backend is Calc-only\./,
    );
    const rows = (draft.power as Loose).rows as Loose[];
    const at = (p10: number) => rows.find((r) => r.n === 46 && r.p10 === p10)?.power;
    expect(at(0.2)).toBeCloseTo(0.56, 2);
    expect(at(0.15)).toBeCloseTo(0.31, 2);
    expect(rows.every((r) => r.n <= 46)).toBe(true);
  });

  it("rulings 1 and B1: no arm is granted state_text, and fused holds only the four state tools", () => {
    const all = Object.values(PB_ARM_TOOLS).flat();
    expect(all.some((t) => t.endsWith("__state_text"))).toBe(false);
    expect(PB_ARM_TOOLS.fused.filter((t) => t.startsWith("mcp__myco-state__"))).toHaveLength(4);
  });

  it("ruling 1: the harness id is pinned, and pending items no longer list resolved rulings", () => {
    expect((draft.harness as Loose).id).toBe(PB_HARNESS_ID);
    const pending = (draft.leadRulingPending as string[]).join("\n");
    expect(pending).not.toMatch(/^budget:|^Writer:|tree source/m);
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
      "another harness id",
      (d) => {
        d.harness.id = "headless-claude-code-ultra/other";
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
    expect(mcnemarTailP(5, 5)).toBeCloseTo(1 / 32, 12);
    expect(mcnemarTailP(7, 0)).toBe(1);
    expect(mcnemarTailP(10, 9)).toBeCloseTo(11 / 1024, 12);
  });

  it("the minimum discordant count bites where alpha alone would reject (alpha 0.1, d = 4)", () => {
    // 4 of 4 discordant has p = 1/16 = 0.0625: below alpha 0.1, but under the 5-task minimum.
    expect(mcnemarTailP(4, 4)).toBeCloseTo(1 / 16, 12);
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
  const iv2 = (over: Loose = {}) =>
    JSON.stringify({
      status: "frozen",
      taskSet: { taskIdsSha256: hash },
      harness: { id: PB_HARNESS_ID },
      ...over,
    });

  it("clears only when every piece exists", () => {
    put(I_V2_PREREG, iv2());
    put(PERCEIVE_SERVER_SCRIPT, "// fixture");
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual([]);
  });

  it("each missing piece blocks", () => {
    expect(pbFreezeBlockers(ready(), root, new Set())).toEqual(["STATE_EXPOSURE_FILTER_MISSING"]);
    const noBudget = ready();
    noBudget.stepBudget = null;
    expect(pbFreezeBlockers(noBudget, root, filtering)).toEqual(["BUDGET_NOT_PINNED"]);
    put(I_V2_PREREG, iv2({ status: "draft" }));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_NOT_FROZEN"]);
    put(I_V2_PREREG, iv2({ taskSet: { taskIdsSha256: "0".repeat(64) } }));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_TASKSET_MISMATCH"]);
    put(I_V2_PREREG, "{not json");
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["I_V2_NOT_ON_MAIN"]);
    put(I_V2_PREREG, iv2());
    rmSync(join(root, PERCEIVE_SERVER_SCRIPT));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["PERCEIVE_SERVER_NOT_BUILT"]);
    put(PERCEIVE_SERVER_SCRIPT, "// fixture");
  });

  it("i-v2 on another harness blocks (#856 ruling 1: one harness for every Track I arm)", () => {
    // i-v2's own id at PR #875 head 071b89b9.
    put(I_V2_PREREG, iv2({ harness: { id: "headless-claude-code-ultra/myco-osworld-shim" } }));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["HARNESS_DIFFERS_FROM_I_V2"]);
    put(I_V2_PREREG, iv2({ harness: undefined }));
    expect(pbFreezeBlockers(ready(), root, filtering)).toEqual(["HARNESS_DIFFERS_FROM_I_V2"]);
    const noId = ready();
    delete noId.harness.id;
    put(I_V2_PREREG, iv2());
    expect(pbFreezeBlockers(noId, root, filtering)).toEqual(["HARNESS_DIFFERS_FROM_I_V2"]);
  });
});
