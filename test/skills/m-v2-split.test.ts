/**
 * Track M's m-v2 learn/test split over the Calc part of osworld-office-v1 (GitHub #857; Calc
 * only by lead ruling B1 on #875): the committed `split.json` is exactly what the seeded rule
 * builds, every feasible id is one test unit, repeat units are learn ids, similar units are
 * other ids with a learn task's evaluator, and the infeasible id stays out. The id hashes below
 * are written out, not read from the code: the Calc one equals the one i-v2 (#875) pins.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMV2Split,
  EXCLUDED_INFEASIBLE,
  evaluatorKey,
  type MV2Split,
  type MV2Task,
  mV2SplitProblems,
  mV2SplitSha256,
  taskIdsSha256,
} from "../../src/skills/m-v2-split.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SPLIT = JSON.parse(
  readFileSync(join(ROOT, "docs/product/capability-prereg/m-v2/split.json"), "utf8"),
) as MV2Split;
const SEED = "m-v2-split-2026-11-29-Kp4x";

const ids = (xs: readonly { taskId: string }[]) => xs.map((x) => x.taskId);
const domainIds = (d: string) => ids(SPLIT.tasks.filter((t) => t.domain === d));
const clone = (): MV2Split => structuredClone(SPLIT) as MV2Split;

describe("m-v2 split.json", () => {
  it("is valid and is exactly what the rule builds from its tasks and seed", () => {
    expect(mV2SplitProblems(SPLIT)).toEqual([]);
    expect(SPLIT.splitSeed).toBe(SEED);
    expect(buildMV2Split(SPLIT.tasks, SEED)).toEqual(SPLIT);
    expect(mV2SplitSha256(SPLIT)).toBe(
      "33a4a0778f2ff6bbe66bbd266a462abb4f8e76c4257d2b3e6a98be5556b8cc01",
    );
  });

  it("holds exactly the 47 Calc ids at OSWorld 0ad41bee, the same set i-v2 pins (ruling B1 on #875)", () => {
    expect(SPLIT.tasks).toHaveLength(47);
    expect(domainIds("libreoffice_calc")).toHaveLength(47);
    expect(taskIdsSha256(ids(SPLIT.tasks))).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    // No Writer or Impress task: the Writer infeasible id is not even listed.
    expect(ids(SPLIT.tasks)).not.toContain("bb8ccc78-479f-4a2f-a71e-d565e439436b");
  });

  it("excludes exactly the infeasible Calc task; 46 feasible tasks are the 46 test units", () => {
    expect(SPLIT.excluded).toEqual([
      { taskId: "2bd59342-0664-4ccb-ba87-79379096cc08", reason: EXCLUDED_INFEASIBLE },
    ]);
    expect(SPLIT.counts).toEqual({
      tasks: 47,
      feasible: 46,
      infeasible: 1,
      learn: 24,
      repeat: 24,
      similar: 22,
      testUnits: 46,
      perDomain: { libreoffice_calc: 46 },
    });
    const testIds = ids(SPLIT.test);
    expect(new Set(testIds).size).toBe(46);
    expect(testIds).not.toContain("2bd59342-0664-4ccb-ba87-79379096cc08");
    expect(ids(SPLIT.learn)).not.toContain("2bd59342-0664-4ccb-ba87-79379096cc08");
  });

  it("repeat is the same upstream id as a learn task; similar is another id with a learn task's evaluator", () => {
    const learn = new Set(ids(SPLIT.learn));
    const repeat = SPLIT.test.filter((u) => u.kind === "repeat");
    const similar = SPLIT.test.filter((u) => u.kind === "similar");
    expect(ids(repeat).sort()).toEqual([...learn].sort());
    for (const u of similar) {
      expect(learn.has(u.taskId)).toBe(false);
      expect(
        SPLIT.learn.some((l) => l.taskId !== u.taskId && l.evaluatorKey === u.evaluatorKey),
      ).toBe(true);
    }
    expect(taskIdsSha256(ids(SPLIT.learn))).toBe(
      "11e5ba97ad3925a26ac00584ec67920f7bbbe8072f699d1adb553e26ffb8956b",
    );
    expect(taskIdsSha256(ids(similar))).toBe(
      "7bd54fa25277ebb06735d6ac9783e165e13965b7cab8022af5e95cfc104ffe97",
    );
  });

  it("per evaluator key, floor(g/2) tasks are similar and the rest learn", () => {
    const groups = new Map<string, number>();
    for (const t of SPLIT.tasks)
      if (t.evaluatorKey !== "infeasible")
        groups.set(t.evaluatorKey, (groups.get(t.evaluatorKey) ?? 0) + 1);
    for (const [key, g] of groups) {
      const sim = SPLIT.test.filter((u) => u.kind === "similar" && u.evaluatorKey === key);
      expect(sim.length, key).toBe(Math.floor(g / 2));
    }
    expect(Object.fromEntries(groups)).toEqual({
      compare_table: 44,
      compare_csv: 1,
      "check_pdf_pages+compare_pdfs": 1,
    });
  });
});

describe("evaluatorKey", () => {
  it("sorts and de-duplicates function names", () => {
    expect(evaluatorKey(["compare_pptx_files", "compare_pptx_files"])).toBe("compare_pptx_files");
    expect(evaluatorKey(["compare_subscript_contains", "compare_docx_files"])).toBe(
      "compare_docx_files+compare_subscript_contains",
    );
  });

  it("refuses an empty or malformed list", () => {
    expect(() => evaluatorKey([])).toThrow();
    expect(() => evaluatorKey(["a b"])).toThrow();
  });
});

describe("buildMV2Split", () => {
  const T = (n: number, key: string, domain: MV2Task["domain"] = "libreoffice_calc"): MV2Task => ({
    taskId: `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
    domain,
    evaluatorKey: key,
  });

  it("is deterministic in the seed and changes with it", () => {
    const tasks = Array.from({ length: 20 }, (_, i) => T(i, i % 2 ? "f" : "g"));
    const a = buildMV2Split(tasks, "seed-aaaaaaaa");
    expect(buildMV2Split([...tasks].reverse(), "seed-aaaaaaaa")).toEqual(a);
    const b = buildMV2Split(tasks, "seed-bbbbbbbb");
    expect(ids(b.learn)).not.toEqual(ids(a.learn));
    expect(b.counts.similar).toBe(a.counts.similar);
  });

  it("a single-task group is learn only; infeasible tasks are excluded", () => {
    const s = buildMV2Split(
      [T(1, "solo"), T(2, "infeasible"), T(3, "f"), T(4, "f")],
      "seed-cccccccc",
    );
    expect(ids(s.learn)).toContain(T(1, "solo").taskId);
    expect(s.excluded.map((e) => e.taskId)).toEqual([T(2, "infeasible").taskId]);
    expect(s.counts).toMatchObject({ feasible: 3, learn: 2, similar: 1, testUnits: 3 });
  });

  it("refuses duplicate ids, bad ids, bad domains and short seeds", () => {
    expect(() => buildMV2Split([T(1, "f"), T(1, "f")], "seed-dddddddd")).toThrow(/duplicate/);
    expect(() =>
      buildMV2Split(
        [{ taskId: "nope", domain: "libreoffice_calc", evaluatorKey: "f" }],
        "seed-eeeeeeee",
      ),
    ).toThrow(/task id/);
    expect(() =>
      buildMV2Split([{ ...T(1, "f"), domain: "chrome" as MV2Task["domain"] }], "seed-ffffffff"),
    ).toThrow(/domain/);
    // Calc only (ruling B1 on #875): a Writer or Impress task is refused.
    for (const d of ["libreoffice_writer", "libreoffice_impress"])
      expect(() =>
        buildMV2Split(
          [T(1, "f"), { ...T(2, "f"), domain: d as MV2Task["domain"] }],
          "seed-gggggggg",
        ),
      ).toThrow(/domain/);
    expect(() => buildMV2Split([T(1, "f")], "short")).toThrow(/seed/);
  });
});

describe("mV2SplitProblems refuses a tampered split", () => {
  it("a similar unit moved into the learn split", () => {
    const s = clone();
    const u = s.test.find((x) => x.kind === "similar");
    const src = s.tasks.find((t) => t.taskId === u?.taskId);
    (s.learn as MV2Task[]).push(src as MV2Task);
    expect(mV2SplitProblems(s)).toContain(`similar ${u?.taskId} is in the learn split`);
  });

  it("a repeat unit whose task is not a learn task", () => {
    const s = clone();
    (s.learn as MV2Task[]).shift();
    expect(mV2SplitProblems(s).some((m) => /is not a learn task/.test(m))).toBe(true);
  });

  it("an infeasible task added as a test unit", () => {
    const s = clone();
    (s.test as unknown[]).push({
      unitId: "similar:2bd59342-0664-4ccb-ba87-79379096cc08",
      taskId: "2bd59342-0664-4ccb-ba87-79379096cc08",
      kind: "similar",
      domain: "libreoffice_calc",
      evaluatorKey: "infeasible",
    });
    expect(mV2SplitProblems(s)).toContain(
      "test similar:2bd59342-0664-4ccb-ba87-79379096cc08 is infeasible",
    );
  });

  it("a feasible task dropped from the test units", () => {
    const s = clone();
    const dropped = (s.test as unknown[]).pop() as { taskId: string };
    expect(mV2SplitProblems(s)).toContain(`feasible ${dropped.taskId} is in no test unit`);
  });

  it("a similar unit with an evaluator no learn task has", () => {
    const s = clone();
    const u = s.test.find((x) => x.kind === "similar") as { evaluatorKey: string };
    u.evaluatorKey = "made_up";
    expect(mV2SplitProblems(s).some((m) => /evaluator/.test(m))).toBe(true);
  });

  it("a split built with another seed, relabelled", () => {
    const s = { ...buildMV2Split(SPLIT.tasks, "another-seed-1234"), splitSeed: SEED };
    expect(mV2SplitProblems(s)).toContain(
      "the split is not what the rule builds from its tasks and seed",
    );
  });
});
