/**
 * #903 screen-variation plan: the variants, their Linux parameters and the tasks are bound into
 * one plan hash (as #777 binds the trial snapshot into the pilot plan), each planned trial
 * takes its screen from the plan, and resume refuses rows that do not match. Codes only.
 */
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  checkRowsAgainstPlan,
  fleetTrialsFromPlan,
  planCells,
  SCREEN_PLAN_SCHEMA,
  type ScreenPlanError,
  type ScreenRow,
  screenPlanSha256,
  screenVariationPlan,
} from "../../src/desktops/screen-plan.ts";
import {
  coveringDesign,
  DEFAULT_SCREEN_VARIANT,
  type ScreenVariant,
  screenVariantId,
} from "../../src/desktops/screen-variation.ts";

const IMAGE = "myco-linux-desktop/1";
const TASKS = ["t-1", "t-2"];
const plan = () => screenVariationPlan(IMAGE, TASKS);
/** Pinned: a change to a level, the design, a parameter or the plan shape re-pins this. */
const PINNED = "d75d674fea989ac8e3b12debbedf20976aafae54d1927ee9ea54842283654de2";

function codeOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return (e as ScreenPlanError).code ?? `not coded: ${String(e)}`;
  }
  return "no error";
}

const rowsOf = (p = plan()): ScreenRow[] =>
  planCells(p).map((c) => ({ taskId: c.taskId, screen: { ...c.screen } }));

describe("plan contents", () => {
  it("holds every design variant, its Linux parameters, the tasks and the default", () => {
    const p = plan();
    expect(p.schema).toBe(SCREEN_PLAN_SCHEMA);
    expect(p.design).toBe("pairwise-oa16-gf4");
    expect(p.variants.map((v) => v.id)).toEqual(coveringDesign().map(screenVariantId));
    expect(Object.keys(p.linuxParams).sort()).toEqual(p.variants.map((v) => v.id).sort());
    expect(p.defaultVariant).toBe(screenVariantId(DEFAULT_SCREEN_VARIANT));
    expect(p.taskIds).toEqual(TASKS);
  });

  it("runs every task under every variant (the same tasks across variants)", () => {
    const cells = planCells(plan());
    expect(cells).toHaveLength(32);
    for (const t of TASKS) expect(cells.filter((c) => c.taskId === t)).toHaveLength(16);
  });

  it.each([
    ["no tasks", IMAGE, []],
    ["a duplicate task", IMAGE, ["t-1", "t-1"]],
    ["an unsafe task id", IMAGE, ["../t-1"]],
    ["an unsafe image", "../image", ["t-1"]],
  ])("refuses %s (PLAN_INVALID)", (_n, image, tasks) => {
    expect(codeOf(() => screenVariationPlan(image as string, tasks as string[]))).toBe(
      "PLAN_INVALID",
    );
  });
});

describe("plan hash binding", () => {
  it("is pinned and independent of task order", () => {
    expect(screenPlanSha256(plan())).toBe(PINNED);
    expect(screenPlanSha256(screenVariationPlan(IMAGE, ["t-2", "t-1"]))).toBe(PINNED);
  });

  it("re-pins when the tasks or the image change", () => {
    expect(screenPlanSha256(screenVariationPlan(IMAGE, ["t-1", "t-3"]))).not.toBe(PINNED);
    expect(screenPlanSha256(screenVariationPlan("myco-linux-desktop/2", TASKS))).not.toBe(PINNED);
  });

  it("re-pins when a variant's level, a variant's Linux parameters, the design or the default changes", () => {
    const p = plan();
    const variants = p.variants.map((v, i) =>
      i === 5 ? { ...v, variant: { ...v.variant, theme: "dark" } as ScreenVariant } : v,
    );
    expect(screenPlanSha256({ ...p, variants })).not.toBe(PINNED);
    const id = p.variants[3]!.id;
    const linuxParams = {
      ...p.linuxParams,
      [id]: {
        ...p.linuxParams[id]!,
        env: { ...p.linuxParams[id]!.env, GTK_THEME: "HighContrast" },
      },
    };
    expect(screenPlanSha256({ ...p, linuxParams })).not.toBe(PINNED);
    expect(screenPlanSha256({ ...p, design: "full-product" as never })).not.toBe(PINNED);
    expect(screenPlanSha256({ ...p, defaultVariant: p.variants[1]!.id })).not.toBe(PINNED);
    expect(screenPlanSha256({ ...p, variants: p.variants.slice(1) })).not.toBe(PINNED);
  });

  it("canonical JSON sorts keys", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
  });
});

describe("planned trials take their screen from the plan", () => {
  it("sets each trial's screen from its cell, after the builder runs", () => {
    const p = plan();
    const trials = fleetTrialsFromPlan(p, (cell) => ({
      trialKey: `${cell.taskId}:${cell.variantId}`,
      taskId: cell.taskId,
      // A builder that tries to choose the screen is overridden.
      screen: DEFAULT_SCREEN_VARIANT,
    }));
    const cells = planCells(p);
    expect(trials).toHaveLength(cells.length);
    trials.forEach((t, i) => {
      expect(t.screen).toEqual(cells[i]!.screen);
      expect(t.trialKey).toBe(`${cells[i]!.taskId}:${cells[i]!.variantId}`);
    });
    expect(trials.filter((t) => screenVariantId(t.screen) !== p.defaultVariant)).toHaveLength(30);
  });
});

describe("resume refuses a mismatch", () => {
  it("accepts a full or partial run recorded under this plan", () => {
    const rows = rowsOf();
    expect(checkRowsAgainstPlan(plan(), PINNED, rows)).toBe(32);
    expect(checkRowsAgainstPlan(plan(), PINNED, rows.slice(0, 5))).toBe(5);
    expect(checkRowsAgainstPlan(plan(), PINNED, [])).toBe(0);
  });

  it("refuses a run header recorded under another plan hash", () => {
    const other = screenPlanSha256(screenVariationPlan(IMAGE, ["t-1"]));
    expect(codeOf(() => checkRowsAgainstPlan(plan(), other, rowsOf()))).toBe("PLAN_HASH_MISMATCH");
    expect(codeOf(() => checkRowsAgainstPlan(plan(), "", []))).toBe("PLAN_HASH_MISMATCH");
  });

  it.each([
    ["no screen", { taskId: "t-1" }],
    ["a null screen", { taskId: "t-1", screen: null }],
    ["an invalid screen", { taskId: "t-1", screen: { ...DEFAULT_SCREEN_VARIANT, dpiScale: 175 } }],
  ])("refuses a row with %s (ROW_SCREEN_MISSING)", (_n, row) => {
    expect(codeOf(() => checkRowsAgainstPlan(plan(), PINNED, [...rowsOf().slice(0, 2), row]))).toBe(
      "ROW_SCREEN_MISSING",
    );
  });

  it("refuses a row whose task the plan does not hold", () => {
    const row = { taskId: "t-9", screen: DEFAULT_SCREEN_VARIANT };
    expect(codeOf(() => checkRowsAgainstPlan(plan(), PINNED, [row]))).toBe("ROW_TASK_NOT_IN_PLAN");
  });

  it("refuses a valid variant the design does not hold", () => {
    const outside: ScreenVariant = { ...DEFAULT_SCREEN_VARIANT, dpiScale: 125 };
    expect(coveringDesign().map(screenVariantId)).not.toContain(screenVariantId(outside));
    expect(
      codeOf(() => checkRowsAgainstPlan(plan(), PINNED, [{ taskId: "t-1", screen: outside }])),
    ).toBe("ROW_VARIANT_NOT_IN_PLAN");
  });

  it("refuses a cell recorded twice", () => {
    const rows = rowsOf();
    expect(codeOf(() => checkRowsAgainstPlan(plan(), PINNED, [...rows, { ...rows[7]! }]))).toBe(
      "ROW_CELL_DUPLICATE",
    );
  });

  it("errors carry the code only", () => {
    let message = "no error";
    try {
      checkRowsAgainstPlan(plan(), PINNED, [
        { taskId: "secret-task", screen: DEFAULT_SCREEN_VARIANT },
      ]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("ROW_TASK_NOT_IN_PLAN");
  });
});
