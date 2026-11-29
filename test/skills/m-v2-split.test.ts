/**
 * Track M's m-v2 learn/test split over osworld-office-v1 (GitHub #857): the committed
 * `split.json` is exactly what the seeded rule builds, every feasible id is one test unit,
 * repeat units are learn ids, similar units are other ids with a learn task's evaluator, and
 * the infeasible ids stay out. The id hashes below are written out, not read from the code:
 * the Calc and Writer ones equal the ones i-v2 (#875) pins for the same OSWorld domains.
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
      "6d0d8ff94bdb7de817c58b777248b234406a6a715807874342ef5af8e5e892ad",
    );
  });

  it("holds the 117 osworld-office-v1 ids at OSWorld 0ad41bee (Calc and Writer equal i-v2's pins)", () => {
    expect(SPLIT.tasks).toHaveLength(117);
    expect(taskIdsSha256(ids(SPLIT.tasks))).toBe(
      "2cb6e22f85f7a9b51f46733ef1b3297e8c8badd882238ad8bb5d4785c369e60e",
    );
    expect(domainIds("libreoffice_calc")).toHaveLength(47);
    expect(domainIds("libreoffice_writer")).toHaveLength(23);
    expect(domainIds("libreoffice_impress")).toHaveLength(47);
    expect(taskIdsSha256(domainIds("libreoffice_calc"))).toBe(
      "bad2346ec806516a174bc9424c3294c1b5c167e26536dd5a2d7ca040a8fedd79",
    );
    expect(taskIdsSha256(domainIds("libreoffice_writer"))).toBe(
      "b4d6836b5499585bc32c81ad76fd6d366f1b0d9c1c3417d5591c059e9a7de5b1",
    );
  });

  it("excludes exactly the two infeasible tasks; 115 feasible tasks are the 115 test units", () => {
    expect(SPLIT.excluded).toEqual([
      { taskId: "2bd59342-0664-4ccb-ba87-79379096cc08", reason: EXCLUDED_INFEASIBLE },
      { taskId: "bb8ccc78-479f-4a2f-a71e-d565e439436b", reason: EXCLUDED_INFEASIBLE },
    ]);
    expect(SPLIT.counts).toEqual({
      tasks: 117,
      feasible: 115,
      infeasible: 2,
      learn: 72,
      repeat: 72,
      similar: 43,
      testUnits: 115,
      perDomain: { libreoffice_calc: 46, libreoffice_impress: 47, libreoffice_writer: 22 },
    });
    const testIds = ids(SPLIT.test);
    expect(new Set(testIds).size).toBe(115);
    expect(testIds).not.toContain("2bd59342-0664-4ccb-ba87-79379096cc08");
    expect(testIds).not.toContain("bb8ccc78-479f-4a2f-a71e-d565e439436b");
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
      "f71b408cbf9969b3cd2b2a5f36f5c435d91764196a5cbca12c6a0bdf5e5b2135",
    );
    expect(taskIdsSha256(ids(similar))).toBe(
      "79300694360dacfd635b91ccef59ab35c0b2dc8702f75d89b39d6ad623da9c94",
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
    expect(groups.get("compare_table")).toBe(44);
    expect(groups.get("compare_pptx_files")).toBe(34);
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
