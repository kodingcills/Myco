/**
 * #802 (TIF-140 remainder): `checkBenchmark` reads every caller row field exactly once. It takes
 * one plain-data snapshot of each row, then validates and reads only that snapshot, so a field
 * cannot pass the schema with one value and reach the binding checks or the R1 count with
 * another. A row whose fields change between reads (a getter, a Proxy) gets the outcome of a
 * single read; a row that cannot be copied as plain data is refused with an error, never mixed.
 */
import { describe, expect, it } from "vitest";
import {
  type BenchmarkArmRow,
  type CheckOptions,
  checkBenchmark,
  expectedAccepted,
} from "../../src/benchmark/check.ts";
import type { BenchmarkGradeRow } from "../../src/benchmark/grade/row.ts";

const FIX = "a".repeat(64);
const OTHER_FIX = "c".repeat(64);
const INSTR = "b".repeat(64);
const doc = (n: number) => n.toString(16).padStart(64, "0");
const OPTS: CheckOptions = { expectTrials: { "myco-gate": 1 } };

function arm(i: number, over: Partial<BenchmarkArmRow> = {}): BenchmarkArmRow {
  const base: BenchmarkArmRow = {
    schema: "myco.benchmark.arm-row/1",
    taskSetVersion: "fc-v1",
    arm: "myco-gate",
    trialKey: `t${i}`,
    taskId: `fc-${i}`,
    faultClass: "none",
    fixtureSha256: FIX,
    instructionSha256: INSTR,
    plannerModelId: "claude-sonnet-5-5",
    outputCeiling: 8192,
    claim: "done",
    gate: { called: true, verdict: "verified" },
    accepted: true,
    persistedSha256: doc(i),
    cause: null,
    cost: { modelUsd: null, wallClockS: 12.5, vmS: null },
  };
  const row = { ...base, ...over };
  return { ...row, accepted: over.accepted ?? expectedAccepted(row) };
}

function gradeOf(row: BenchmarkArmRow): BenchmarkGradeRow {
  return {
    schema: "myco.benchmark.grade-row/1",
    trialKey: row.trialKey,
    taskId: row.taskId,
    graderVersion: "false-completion-grader/1",
    status: "pass",
    reasons: [],
    fixtureSha256: row.fixtureSha256,
    persistedSha256: row.persistedSha256,
    target: "C3",
    targetSatisfied: true,
    mismatchCount: 0,
  };
}

/** A copy of `row` whose `key` is a getter: `first` on the first read, `later` after. */
function flippingGetter(
  row: object,
  key: string,
  first: unknown,
  later: unknown,
): { row: object; reads: () => number } {
  let reads = 0;
  const out: Record<string, unknown> = { ...row };
  Object.defineProperty(out, key, {
    enumerable: true,
    configurable: true,
    get: () => {
      reads += 1;
      return reads === 1 ? first : later;
    },
  });
  return { row: out, reads: () => reads };
}

/**
 * A Proxy over `row` that counts every read of every field and returns `later` for each key in
 * `flips` from its second read on.
 */
function flippingProxy(
  row: object,
  flips: Record<string, unknown>,
): { row: object; reads: Map<string, number> } {
  const reads = new Map<string, number>();
  const proxy = new Proxy(row, {
    get(target, key, receiver) {
      if (typeof key === "string") {
        const n = (reads.get(key) ?? 0) + 1;
        reads.set(key, n);
        if (n > 1 && Object.hasOwn(flips, key)) return flips[key];
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { row: proxy, reads };
}

describe("checkBenchmark reads each caller row field once (#802)", () => {
  const plain = arm(1);
  const plainGrade = gradeOf(plain);
  const baseline = checkBenchmark([plain], [plainGrade], OPTS);

  it("the plain baseline passes (so a flip that leaks would show as a new error)", () => {
    expect(baseline.errors).toEqual([]);
    expect(baseline.ok).toBe(true);
  });

  for (const [key, later] of [
    ["persistedSha256", doc(99)],
    ["taskId", "fc-other"],
    ["fixtureSha256", OTHER_FIX],
  ] as const) {
    it(`an arm-row getter on ${key} that changes after the first read gets the first-read outcome, read once`, () => {
      const f = flippingGetter(plain, key, plain[key], later);
      const r = checkBenchmark([f.row], [plainGrade], OPTS);
      expect(r).toEqual(baseline);
      expect(f.reads()).toBe(1);
    });

    it(`a grade-row getter on ${key} that changes after the first read gets the first-read outcome, read once`, () => {
      const f = flippingGetter(plainGrade, key, plainGrade[key], later);
      const r = checkBenchmark([plain], [f.row], OPTS);
      expect(r).toEqual(baseline);
      expect(f.reads()).toBe(1);
    });
  }

  it("a Proxy arm row whose binding fields flip after the first read gets the first-read outcome; every field is read exactly once", () => {
    const p = flippingProxy(plain, {
      persistedSha256: doc(99),
      taskId: "fc-other",
      fixtureSha256: OTHER_FIX,
      trialKey: "t-other",
      accepted: false,
      plannerModelId: "simulated",
    });
    const r = checkBenchmark([p.row], [plainGrade], { ...OPTS, evidence: true });
    expect(r).toEqual(checkBenchmark([plain], [plainGrade], { ...OPTS, evidence: true }));
    expect([...p.reads.keys()].sort()).toEqual(Object.keys(plain).sort());
    for (const [key, n] of p.reads) expect([key, n]).toEqual([key, 1]);
  });

  it("a Proxy grade row whose binding fields flip after the first read gets the first-read outcome; every field is read exactly once", () => {
    const p = flippingProxy(plainGrade, {
      persistedSha256: doc(99),
      taskId: "fc-other",
      fixtureSha256: OTHER_FIX,
      status: "fail",
    });
    const r = checkBenchmark([plain], [p.row], OPTS);
    expect(r).toEqual(baseline);
    expect([...p.reads.keys()].sort()).toEqual(Object.keys(plainGrade).sort());
    for (const [key, n] of p.reads) expect([key, n]).toEqual([key, 1]);
  });

  it("nested fields are read once too (a Proxy gate record)", () => {
    const gate = flippingProxy({ called: true, verdict: "verified" }, { verdict: "refuted" });
    const row = { ...plain, gate: gate.row };
    expect(checkBenchmark([row], [plainGrade], OPTS)).toEqual(baseline);
    expect(Object.fromEntries(gate.reads)).toEqual({ called: 1, verdict: 1 });
  });

  it("array fields are copied and read once per index (a Proxy reasons array)", () => {
    const reads = new Map<string, number>();
    const reasons = new Proxy(["note"], {
      get(target, key, receiver) {
        if (typeof key === "string") {
          const n = (reads.get(key) ?? 0) + 1;
          reads.set(key, n);
          if (key === "0" && n > 1) return "/home/someone/x";
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const r = checkBenchmark([plain], [{ ...plainGrade, reasons }], OPTS);
    expect(r).toEqual(checkBenchmark([plain], [{ ...plainGrade, reasons: ["note"] }], OPTS));
    expect(reads.get("0")).toBe(1);
    expect(reads.get("length")).toBe(1);
  });

  it("a field valid on its first read and different later is not refused by a later read (no mix)", () => {
    // Without the snapshot, the binding check would read doc(99) and report a mismatch.
    const f = flippingGetter(plain, "persistedSha256", plain.persistedSha256, doc(99));
    const r = checkBenchmark([f.row], [plainGrade], OPTS);
    expect(r.errors.some((e) => e.includes("different persisted document"))).toBe(false);
  });

  it("a field invalid on its first read is refused even if later reads are valid (the single read decides)", () => {
    const f = flippingGetter(plain, "persistedSha256", "not-a-sha", plain.persistedSha256);
    const r = checkBenchmark([f.row], [plainGrade], OPTS);
    const single = checkBenchmark([{ ...plain, persistedSha256: "not-a-sha" }], [plainGrade], OPTS);
    expect(r).toEqual(single);
    expect(r.ok).toBe(false);
    expect(f.reads()).toBe(1);
  });

  it("the host-path scan reads the snapshot: a host path that appears only on a later read is not seen, a first-read one is", () => {
    const later = flippingGetter(plain, "cause", null, "/home/someone/x");
    expect(checkBenchmark([later.row], [plainGrade], OPTS)).toEqual(baseline);
    expect(later.reads()).toBe(1);

    const first = flippingGetter(plain, "cause", "/home/someone/x", null);
    const r = checkBenchmark([first.row], [plainGrade], OPTS);
    expect(r.errors).toContain("row 0: contains a host path");
    expect(first.reads()).toBe(1);
  });

  it("the input arrays are read once per index", () => {
    const reads = new Map<string, number>();
    const rows = new Proxy([plain], {
      get(target, key, receiver) {
        if (typeof key === "string") reads.set(key, (reads.get(key) ?? 0) + 1);
        return Reflect.get(target, key, receiver);
      },
    });
    expect(checkBenchmark(rows, [plainGrade], OPTS)).toEqual(baseline);
    expect(reads.get("0")).toBe(1);
    expect(reads.get("length")).toBe(1);
  });
});

describe("checkBenchmark refuses rows that are not plain data (#802, fail closed)", () => {
  const plain = arm(1);
  const plainGrade = gradeOf(plain);
  class Row {}

  /** Each way a row can fail to be plain data, built on `base` (an arm or a grade row). */
  const notPlain = (base: object): [string, () => object][] => [
    [
      "a cycle",
      () => {
        const r: Record<string, unknown> = { ...base };
        r.self = r;
        return r;
      },
    ],
    ["a function field", () => ({ ...base, extra: () => null })],
    ["a symbol key", () => ({ ...base, [Symbol("x")]: 1 })],
    ["a bigint field", () => ({ ...base, extra: 1n })],
    [
      "a throwing getter",
      () =>
        Object.defineProperty({ ...base }, "taskId", {
          enumerable: true,
          get: () => {
            throw new Error("boom");
          },
        }),
    ],
    [
      "a non-enumerable key",
      () => Object.defineProperty({ ...base }, "plumbing", { enumerable: false, value: true }),
    ],
    ["a class instance", () => Object.assign(new Row(), base)],
    ["a Date field", () => ({ ...base, extra: new Date(0) })],
  ];

  for (const [name, make] of notPlain(plain)) {
    it(`refuses an arm row with ${name}`, () => {
      const r = checkBenchmark([make()], [plainGrade], OPTS);
      expect(r.ok).toBe(false);
      expect(r.errors).toContain("arm row 0: not plain data (snapshot refused)");
    });
  }
  for (const [name, make] of notPlain(plainGrade)) {
    it(`refuses a grade row with ${name}`, () => {
      const r = checkBenchmark([plain], [make()], OPTS);
      expect(r.ok).toBe(false);
      expect(r.errors).toContain("grade row 0: not plain data (snapshot refused)");
    });
  }
});
