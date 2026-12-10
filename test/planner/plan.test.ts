/**
 * Track V planner slice 1 (#1224): plan schema, strict parsing, DAG validation and gated
 * scheduling. No model call and no measurement.
 */
import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GateResult } from "../../src/gate/api.ts";
import { documentCsv } from "../../src/gate/calc-document.ts";
import { crossAppTaskEntry } from "../../src/gate/cross-app-demo.ts";
import { FAMILIES } from "../../src/gate/families.ts";
import { buildRegistry, createGate, fileEvidenceReader } from "../../src/gate/gate.ts";
import { MS_SPEC } from "../../src/gate/multistep-demo.ts";
import {
  type DoneCheck,
  type DoneCheckKind,
  nextRunnable,
  PARSE_REASON_CODES,
  type ParseReasonCode,
  PLAN_SCHEMA,
  PLANNER_DONE_CHECK_KINDS,
  type Plan,
  parsePlan,
  planTaskEntries,
  type Step,
  validatePlan,
  verifiedSteps,
} from "../../src/planner/plan.ts";
import { crossAppSpecFor } from "../../src/tasks/cross-app.ts";
import { tempRoot, writeState } from "../gate/helpers.ts";

const CALC_SPEC = {
  fixtureSeed: "probe-seed",
  rowKey: "EMP-0003",
  column: "qty",
  newValue: "4242",
};

/** One decidable done-check per planner kind (the Record type forces full coverage). */
const SAMPLE_DONE_CHECKS: Record<DoneCheckKind, DoneCheck> = {
  "todo-items": { family: "todo-items", stateFile: "store.json", spec: { items: ["a", "b"] } },
  "calc-record-edit": { family: "calc-record-edit", stateFile: "sheet.csv", spec: CALC_SPEC },
  "calc-multi-step": { family: "calc-multi-step", stateFile: "sheet.csv", spec: MS_SPEC },
  "osworld-instruction": {
    family: "osworld-instruction",
    stateFile: "osworld/home/user/Desktop/notes.docx",
    spec: {
      reader: "docx",
      instructionSha256: "0".repeat(64),
      checks: [{ check: "docx.containsText", text: "Done" }],
      seed: "osworld/seed/home/user/Desktop/notes.docx",
    },
  },
  "cross-app-steps": {
    family: "cross-app-steps",
    stateFile: crossAppTaskEntry("xa", crossAppSpecFor("probe-seed")).stateFile,
    spec: crossAppSpecFor("probe-seed"),
  },
};

function rawStep(id: string, dependsOn: string[], extra: Record<string, unknown> = {}) {
  return {
    id,
    instruction: `do ${id}`,
    dependsOn,
    doneCheck: SAMPLE_DONE_CHECKS["calc-record-edit"],
    ...extra,
  };
}

function rawPlan(steps: unknown[], extra: Record<string, unknown> = {}) {
  return { schema: PLAN_SCHEMA, steps, ...extra };
}

/** A plan built directly (no parse), for validatePlan / nextRunnable cases. */
function plan(edges: Record<string, string[]>): Plan {
  return {
    schema: PLAN_SCHEMA,
    steps: Object.entries(edges).map(
      ([id, dependsOn]): Step => ({
        id,
        instruction: `do ${id}`,
        dependsOn,
        doneCheck: SAMPLE_DONE_CHECKS["calc-record-edit"],
      }),
    ),
  };
}

function refusalCode(json: string): ParseReasonCode {
  const result = parsePlan(json);
  if (result.ok) throw new Error("expected a refusal");
  return result.code;
}

const VALID_THREE_STEP = rawPlan([
  {
    id: "a",
    instruction: "edit the cell",
    dependsOn: [],
    doneCheck: SAMPLE_DONE_CHECKS["calc-record-edit"],
  },
  { id: "b", instruction: "log it", dependsOn: ["a"], doneCheck: SAMPLE_DONE_CHECKS["todo-items"] },
  {
    id: "c",
    instruction: "do the multi-step edit",
    dependsOn: ["a", "b"],
    doneCheck: SAMPLE_DONE_CHECKS["calc-multi-step"],
  },
]);

describe("parsePlan", () => {
  it("round-trips a valid 3-step plan", () => {
    const text = JSON.stringify(VALID_THREE_STEP);
    const result = parsePlan(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toEqual(VALID_THREE_STEP);
    expect(JSON.parse(JSON.stringify(result.plan))).toEqual(JSON.parse(text));
    const again = parsePlan(JSON.stringify(result.plan));
    expect(again).toEqual(result);
  });

  it("refuses a missing doneCheck", () => {
    const { doneCheck: _drop, ...noCheck } = rawStep("a", []);
    expect(refusalCode(JSON.stringify(rawPlan([noCheck])))).toBe("STEP_MISSING_DONE_CHECK");
    expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { doneCheck: null })])))).toBe(
      "STEP_MISSING_DONE_CHECK",
    );
  });

  it("refuses an unknown field at plan, step and doneCheck level", () => {
    expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [])], { notes: "x" })))).toBe(
      "PLAN_UNKNOWN_FIELD",
    );
    expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { priority: 1 })])))).toBe(
      "PLAN_UNKNOWN_FIELD",
    );
    const doneCheck = { ...SAMPLE_DONE_CHECKS["todo-items"], verdict: "verified" };
    expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { doneCheck })])))).toBe(
      "PLAN_UNKNOWN_FIELD",
    );
    // A __proto__ key is an own field after JSON.parse: refused, never merged into a prototype.
    expect(refusalCode(`{"schema":"${PLAN_SCHEMA}","steps":[],"__proto__":{}}`)).toBe(
      "PLAN_UNKNOWN_FIELD",
    );
  });

  it("refuses a done-check kind that is not a gate check", () => {
    for (const family of ["llm-judge", "screenshot-looks-right", "", "TODO-ITEMS"]) {
      const doneCheck = { family, stateFile: "x.csv", spec: {} };
      expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { doneCheck })])))).toBe(
        "DONE_CHECK_UNKNOWN_KIND",
      );
    }
  });

  it("refuses a gate family the planner does not allow in this slice", () => {
    const gateOnly = [...FAMILIES.keys()].filter(
      (id) => !(PLANNER_DONE_CHECK_KINDS as readonly string[]).includes(id),
    );
    for (const family of gateOnly) {
      const doneCheck = { family, stateFile: "x.csv", spec: {} };
      expect(refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { doneCheck })])))).toBe(
        "DONE_CHECK_UNKNOWN_KIND",
      );
    }
  });

  it("refuses a done-check the gate cannot decide (its own buildRegistry refuses it)", () => {
    const cases: unknown[] = [
      { family: "todo-items", stateFile: "store.json", spec: { items: [] } },
      { family: "calc-record-edit", stateFile: "sheet.csv", spec: { fixtureSeed: "probe-seed" } },
      { family: "calc-record-edit", stateFile: "../escape.csv", spec: CALC_SPEC },
      { family: "calc-record-edit", stateFile: "sheet.xlsx", spec: CALC_SPEC },
      { family: "calc-record-edit", stateFile: 7, spec: CALC_SPEC },
      { family: "calc-record-edit", stateFile: "sheet.csv" },
      "calc-record-edit",
    ];
    for (const doneCheck of cases) {
      const result = parsePlan(JSON.stringify(rawPlan([rawStep("a", [], { doneCheck })])));
      expect(result.ok, JSON.stringify(doneCheck)).toBe(false);
      if (!result.ok) expect(result.code, JSON.stringify(doneCheck)).toBe("DONE_CHECK_UNDECIDABLE");
    }
  });

  it("refuses malformed JSON", () => {
    for (const text of ["", "{", "{'schema': 1}", `{"schema":"${PLAN_SCHEMA}","steps":[],}`]) {
      expect(refusalCode(text)).toBe("PLAN_MALFORMED_JSON");
    }
  });

  it("refuses a duplicate key instead of keeping the last one", () => {
    const text = `{"schema":"${PLAN_SCHEMA}","steps":[{"id":"a","instruction":"x","dependsOn":[],"dependsOn":["z"],"doneCheck":${JSON.stringify(SAMPLE_DONE_CHECKS["todo-items"])}}]}`;
    expect(refusalCode(text)).toBe("PLAN_DUPLICATE_KEY");
    expect(
      refusalCode(`{"schema":"${PLAN_SCHEMA}","\\u0073chema":"${PLAN_SCHEMA}","steps":[]}`),
    ).toBe("PLAN_DUPLICATE_KEY");
    // The same key in sibling objects is not a duplicate.
    expect(parsePlan(JSON.stringify(VALID_THREE_STEP)).ok).toBe(true);
  });

  it("names where the duplicate key is (slice 3, #1246 note 1)", () => {
    const at = (text: string) => {
      const result = parsePlan(text);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.code).toBe("PLAN_DUPLICATE_KEY");
      return result.at;
    };
    const check = JSON.stringify(SAMPLE_DONE_CHECKS["todo-items"]);
    const step = (id: string, extra = "") =>
      `{"id":"${id}","instruction":"x","dependsOn":[]${extra},"doneCheck":${check}}`;
    expect(at(`{"schema":"${PLAN_SCHEMA}","\\u0073chema":"${PLAN_SCHEMA}","steps":[]}`)).toBe(
      "schema",
    );
    expect(at(`{"schema":"${PLAN_SCHEMA}","steps":[${step("a", ',"dependsOn":["z"]')}]}`)).toBe(
      "steps[0].dependsOn",
    );
    expect(at(`{"schema":"${PLAN_SCHEMA}","steps":[${step("a")},${step("b", ',"id":"c"')}]}`)).toBe(
      "steps[1].id",
    );
    const nested = `{"family":"todo-items","stateFile":"s.json","spec":{"items":["a"],"items":["b"]}}`;
    expect(
      at(
        `{"schema":"${PLAN_SCHEMA}","steps":[${step("a")},{"id":"b","instruction":"x","dependsOn":["a"],"doneCheck":${nested}}]}`,
      ),
    ).toBe("steps[1].doneCheck.spec.items");
  });

  it("refuses wrong shapes and types without coercing", () => {
    expect(refusalCode("[]")).toBe("PLAN_SHAPE_INVALID");
    expect(refusalCode(JSON.stringify({ schema: PLAN_SCHEMA, steps: {} }))).toBe(
      "PLAN_SHAPE_INVALID",
    );
    expect(refusalCode(JSON.stringify(rawPlan(["a"])))).toBe("PLAN_SHAPE_INVALID");
    expect(refusalCode(JSON.stringify({ steps: [] }))).toBe("PLAN_UNSUPPORTED_SCHEMA");
    expect(refusalCode(JSON.stringify({ schema: "myco.planner.plan/2", steps: [] }))).toBe(
      "PLAN_UNSUPPORTED_SCHEMA",
    );
    const big = Array.from({ length: 65 }, (_, i) => rawStep(`s${i}`, []));
    expect(refusalCode(JSON.stringify(rawPlan(big)))).toBe("PLAN_TOO_LARGE");
    for (const extra of [
      { id: 7 },
      { id: "../x" },
      { id: "" },
      { instruction: "" },
      { instruction: ["x"] },
      { dependsOn: "a" },
      { dependsOn: [1] },
      { dependsOn: ["z", "z"] },
    ]) {
      expect(
        refusalCode(JSON.stringify(rawPlan([rawStep("a", [], extra)]))),
        JSON.stringify(extra),
      ).toBe("STEP_FIELD_INVALID");
    }
  });

  it("gives each refusal its own reason code", () => {
    const seen = new Set<ParseReasonCode>([
      refusalCode(""),
      refusalCode(`{"schema":"${PLAN_SCHEMA}","schema":"${PLAN_SCHEMA}","steps":[]}`),
      refusalCode("[]"),
      refusalCode("{}"),
      refusalCode(
        JSON.stringify(rawPlan(Array.from({ length: 65 }, (_, i) => rawStep(`s${i}`, [])))),
      ),
      refusalCode(JSON.stringify(rawPlan([], { x: 1 }))),
      refusalCode(JSON.stringify(rawPlan([{ id: "a", instruction: "x", dependsOn: [] }]))),
      refusalCode(JSON.stringify(rawPlan([rawStep("a", [], { id: 1 })]))),
      refusalCode(
        JSON.stringify(
          rawPlan([rawStep("a", [], { doneCheck: { family: "x", stateFile: "a", spec: {} } })]),
        ),
      ),
      refusalCode(
        JSON.stringify(
          rawPlan([
            rawStep("a", [], { doneCheck: { family: "todo-items", stateFile: "a", spec: {} } }),
          ]),
        ),
      ),
    ]);
    expect([...seen].sort()).toEqual([...PARSE_REASON_CODES].sort());
  });

  it("hands the registry a copy of each spec (mutating an entry cannot change the plan)", () => {
    const text = JSON.stringify(VALID_THREE_STEP);
    const result = parsePlan(text);
    if (!result.ok) throw new Error("expected ok");
    const entries = planTaskEntries(result.plan);
    (entries[0]!.spec as { newValue: string }).newValue = "tampered";
    expect((result.plan.steps[0]!.doneCheck.spec as { newValue: string }).newValue).toBe("4242");
  });
});

describe("validatePlan", () => {
  it("refuses an empty plan", () => {
    expect(validatePlan(plan({}))).toMatchObject({ ok: false, code: "PLAN_EMPTY" });
  });

  it("refuses a duplicate id", () => {
    const p = plan({ a: [] });
    const dup: Plan = { ...p, steps: [...p.steps, ...p.steps] };
    expect(validatePlan(dup)).toMatchObject({
      ok: false,
      code: "DUPLICATE_STEP_ID",
      at: "steps[1].id",
    });
  });

  it("refuses an unknown dependency", () => {
    expect(validatePlan(plan({ a: [], b: ["a", "ghost"] }))).toMatchObject({
      ok: false,
      code: "UNKNOWN_DEPENDENCY",
      at: "steps[1].dependsOn",
    });
  });

  it("refuses a 2-cycle and names its members", () => {
    const result = validatePlan(plan({ root: [], b: ["root", "a"], a: ["b"] }));
    expect(result).toMatchObject({ ok: false, code: "DEPENDENCY_CYCLE", cycle: ["a", "b"] });
    if (!result.ok) expect(result.detail).toBe("dependency cycle: a -> b -> a");
  });

  it("refuses a 3-cycle and names its members in dependency order", () => {
    // z depends on y, y on x, x on z; w hangs off the cycle and is not a member.
    const result = validatePlan(plan({ z: ["y"], w: ["x"], y: ["x"], x: ["z"] }));
    expect(result).toMatchObject({ ok: false, code: "DEPENDENCY_CYCLE", cycle: ["x", "z", "y"] });
    if (!result.ok) expect(result.detail).toBe("dependency cycle: x -> z -> y -> x");
  });

  it("refuses a self-dependency as a cycle of one", () => {
    expect(validatePlan(plan({ a: ["a"] }))).toMatchObject({
      code: "DEPENDENCY_CYCLE",
      cycle: ["a"],
    });
  });

  it("orders a diamond DAG deterministically: smallest ready id first, independent of input order", () => {
    // root -> {z-left, m-right} -> sink. Ties among ready steps go by id, so m-right before z-left.
    const edges = {
      sink: ["z-left", "m-right"],
      "z-left": ["root"],
      "m-right": ["root"],
      root: [],
    };
    const expected = ["root", "m-right", "z-left", "sink"];
    expect(validatePlan(plan(edges))).toEqual({ ok: true, order: expected });
    const reversed = Object.fromEntries(Object.entries(edges).reverse());
    expect(validatePlan(plan(reversed))).toEqual({ ok: true, order: expected });
  });

  it("validates the parsed 3-step plan", () => {
    const result = parsePlan(JSON.stringify(VALID_THREE_STEP));
    if (!result.ok) throw new Error("expected ok");
    expect(validatePlan(result.plan)).toEqual({ ok: true, order: ["a", "b", "c"] });
  });
});

describe("nextRunnable", () => {
  const diamond = plan({ root: [], left: ["root"], right: ["root"], sink: ["left", "right"] });
  const ids = (steps: readonly Step[]) => steps.map((step) => step.id);

  it("runs only the roots while nothing is verified", () => {
    expect(ids(nextRunnable(diamond, new Set()))).toEqual(["root"]);
    const two = plan({ a: [], b: [], c: ["a", "b"] });
    expect(ids(nextRunnable(two, new Set()))).toEqual(["a", "b"]);
  });

  it("never runs a step whose dependency is unverified", () => {
    expect(ids(nextRunnable(diamond, new Set(["root", "left"])))).toEqual(["right"]);
    const two = plan({ a: [], b: [], c: ["a", "b"] });
    expect(ids(nextRunnable(two, new Set(["a"])))).toEqual(["b"]);
  });

  it("unlocks children once the roots are verified, and the sink once both are", () => {
    expect(ids(nextRunnable(diamond, new Set(["root"])))).toEqual(["left", "right"]);
    expect(ids(nextRunnable(diamond, new Set(["root", "left", "right"])))).toEqual(["sink"]);
    expect(ids(nextRunnable(diamond, new Set(["root", "left", "right", "sink"])))).toEqual([]);
  });

  it("a step claimed done without a verified gate verdict unlocks nothing", () => {
    const result = (verdict: GateResult["verdict"], accepted: boolean) => ({ verdict, accepted });
    for (const notVerified of [
      result("refuted", false),
      result("uncertain", false),
      // An inconsistent result (accepted without a verified verdict, or the reverse) is not verified.
      result("uncertain", true),
      result("verified", false),
    ]) {
      const verified = verifiedSteps(new Map([["root", notVerified]]));
      expect(verified.size).toBe(0);
      expect(ids(nextRunnable(diamond, verified))).toEqual(["root"]);
    }
    const verified = verifiedSteps(new Map([["root", result("verified", true)]]));
    expect(ids(nextRunnable(diamond, verified))).toEqual(["left", "right"]);
  });

  it("refuses an invalid plan and an unknown verified id", () => {
    expect(() => nextRunnable(plan({ a: ["b"], b: ["a"] }), new Set())).toThrow(/DEPENDENCY_CYCLE/);
    expect(() => nextRunnable(diamond, new Set(["ghost"]))).toThrow(/not a step/);
  });
});

describe("done-check kinds map to real gate checks", () => {
  it("every planner kind is a gate family (enumerates both sets)", () => {
    const gateKinds = new Set(FAMILIES.keys());
    const plannerKinds = new Set<string>(PLANNER_DONE_CHECK_KINDS);
    const withoutGateCheck = [...plannerKinds].filter((kind) => !gateKinds.has(kind));
    expect(withoutGateCheck).toEqual([]);
    expect(plannerKinds.size).toBeGreaterThan(0);
    expect(plannerKinds.size).toBe(PLANNER_DONE_CHECK_KINDS.length);
  });

  it("every planner kind's done-check builds into the gate registry as that very family", () => {
    for (const kind of PLANNER_DONE_CHECK_KINDS) {
      const doneCheck = SAMPLE_DONE_CHECKS[kind];
      const parsed = parsePlan(JSON.stringify(rawPlan([rawStep("s1", [], { doneCheck })])));
      expect(parsed.ok, kind).toBe(true);
      if (!parsed.ok) continue;
      const registry = buildRegistry(planTaskEntries(parsed.plan));
      expect(registry.get("s1")?.family, kind).toBe(FAMILIES.get(kind));
    }
  });

  it("the gate decides a parsed step's done-check from persisted state", async () => {
    const parsed = parsePlan(JSON.stringify(rawPlan([rawStep("edit", [])])));
    if (!parsed.ok) throw new Error("expected ok");
    const tasks = buildRegistry(planTaskEntries(parsed.plan));
    const root = tempRoot();
    const intent = {
      rowKey: CALC_SPEC.rowKey,
      column: CALC_SPEC.column,
      newValue: CALC_SPEC.newValue,
    };
    writeState(root, "done", "sheet.csv", documentCsv(CALC_SPEC.fixtureSeed, [intent]));
    writeState(root, "notdone", "sheet.csv", documentCsv(CALC_SPEC.fixtureSeed, []));
    const check = (runId: string) =>
      createGate({
        tasks,
        reader: fileEvidenceReader(root),
        assignment: { taskId: "edit", runId },
      }).check({
        taskId: "edit",
        runId,
        claim: "done",
      });
    let done: GateResult;
    let notDone: GateResult;
    try {
      done = await check("done");
      notDone = await check("notdone");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    expect(done.verdict).toBe("verified");
    expect(notDone.verdict).toBe("refuted");
    const verified = verifiedSteps(new Map([["edit", notDone]]));
    expect(verified.has("edit")).toBe(false);
    expect(verifiedSteps(new Map([["edit", done]])).has("edit")).toBe(true);
  });
});
