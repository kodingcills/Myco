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

  // #812 round 1, N1: a refused row is reported once, by the snapshot, and the schema never sees
  // the `null` placeholder (no extra schema error on top).
  it("a refused arm row gets exactly the snapshot error, no schema error for its placeholder", () => {
    const r = checkBenchmark([{ ...plain, extra: () => null }], [plainGrade], OPTS);
    expect(r.errors).toEqual([
      "arm row 0: not plain data (snapshot refused)",
      "grade row t1 has no arm row",
      "myco-gate: expected 1 trials, found none",
    ]);
  });

  it("a refused grade row gets exactly the snapshot error, no schema error for its placeholder", () => {
    const r = checkBenchmark([plain], [{ ...plainGrade, extra: () => null }], OPTS);
    expect(r.errors).toEqual([
      "grade row 0: not plain data (snapshot refused)",
      "t1: no grade row",
    ]);
  });

  // #812 round 1, N5: an array is plain only with Array.prototype and index keys (plus `length`).
  // JSON.parse never makes anything else; the copy keeps only the index elements, so these are
  // refused rather than silently reshaped.
  for (const [name, make] of [
    ["an extra named property", () => Object.assign(["note"], { x: 1 })],
    ["a null prototype", () => Object.setPrototypeOf(["note"], null) as string[]],
    [
      "an Array subclass prototype",
      () => Object.setPrototypeOf(["note"], class extends Array {}.prototype),
    ],
    ["a symbol key", () => Object.assign(["note"], { [Symbol("x")]: 1 })],
    [
      'a non-canonical index key ("01", below length)',
      () => Object.assign(["note", "other"], { "01": "x" }),
    ],
    [
      "a Proxy that reports an index key at or past its length",
      () => new Proxy(["note"], { ownKeys: () => ["0", "1", "length"] }),
    ],
  ] as const) {
    it(`refuses an array field with ${name}`, () => {
      const r = checkBenchmark([plain], [{ ...plainGrade, reasons: make() }], OPTS);
      expect(r.errors).toEqual([
        "grade row 0: not plain data (snapshot refused)",
        "t1: no grade row",
      ]);
    });
  }

  it("a sparse array copies its holes as undefined, like a read of each index (not refused)", () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    const sparse = ["note", , "other"];
    const r = checkBenchmark([plain], [{ ...plainGrade, reasons: sparse }], OPTS);
    const dense = checkBenchmark(
      [plain],
      [{ ...plainGrade, reasons: ["note", undefined, "other"] }],
      OPTS,
    );
    expect(r).toEqual(dense);
    expect(r.errors.some((e) => e.includes("snapshot refused"))).toBe(false);
  });
});

describe("checkBenchmark snapshot keeps the data's shape (#812 round 1)", () => {
  const plain = arm(1);
  const plainGrade = gradeOf(plain);
  const A = JSON.stringify(plain);
  const G = JSON.stringify(plainGrade);
  /** A JSON object text with `member` appended as its last member. */
  const withMember = (json: string, member: string) => `${json.slice(0, -1)},${member}}`;
  const NO_ARM = ["grade row t1 has no arm row", "myco-gate: expected 1 trials, found none"];
  const ARM_KEYS = [
    "schema",
    "taskSetVersion",
    "arm",
    "trialKey",
    "taskId",
    "faultClass",
    "fixtureSha256",
    "instructionSha256",
    "plannerModelId",
    "outputCeiling",
    "claim",
    "gate",
    "accepted",
    "persistedSha256",
    "cause",
    "cost",
  ];
  const GRADE_KEYS = [
    "schema",
    "trialKey",
    "taskId",
    "graderVersion",
    "status",
    "reasons",
    "fixtureSha256",
    "persistedSha256",
    "target",
    "targetSatisfied",
    "mismatchCount",
  ];
  const missing = (what: string, keys: string[]) =>
    keys.map((k) => `${what} row 0: $ missing required property "${k}"`);

  // B1: each row comes from JSON.parse (the production input), which makes `__proto__` an OWN
  // data property. Each expected list is exactly what origin/main's check.ts reports for the
  // same input (checked by running these rows against it); the round-1 head accepted all four.
  const cases: [string, string, string, string[]][] = [
    [
      "a valid arm row plus an own __proto__ holding a plumbing marker",
      withMember(A, `"__proto__":{"plumbing":true}`),
      G,
      ['arm row 0: $ unexpected property "__proto__"', ...NO_ARM],
    ],
    [
      "an arm row whose every field sits under an own __proto__",
      `{"__proto__":${A}}`,
      G,
      [...missing("arm", ARM_KEYS), 'arm row 0: $ unexpected property "__proto__"', ...NO_ARM],
    ],
    [
      "a grade row whose every field sits under an own __proto__",
      A,
      `{"__proto__":${G}}`,
      [
        ...missing("grade", GRADE_KEYS),
        'grade row 0: $ unexpected property "__proto__"',
        "t1: no grade row",
      ],
    ],
    [
      "an arm row whose gate record sits under an own __proto__",
      A.replace(
        `"gate":{"called":true,"verdict":"verified"}`,
        `"gate":{"__proto__":{"called":true,"verdict":"verified"}}`,
      ),
      G,
      ["arm row 0: $.gate value matches none of the anyOf branches", ...NO_ARM],
    ],
    [
      "an arm row with an own constructor key",
      withMember(A, `"constructor":{"plumbing":true}`),
      G,
      ['arm row 0: $ unexpected property "constructor"', ...NO_ARM],
    ],
    [
      "an arm row with an own prototype key",
      withMember(A, `"prototype":{"plumbing":true}`),
      G,
      ['arm row 0: $ unexpected property "prototype"', ...NO_ARM],
    ],
    [
      "a grade row with an own constructor key",
      A,
      withMember(G, `"constructor":1`),
      ['grade row 0: $ unexpected property "constructor"', "t1: no grade row"],
    ],
  ];
  for (const [name, armJson, gradeJson, expected] of cases) {
    for (const evidence of [false, true]) {
      it(`refuses ${name} with main's exact errors (evidence: ${evidence})`, () => {
        const r = checkBenchmark([JSON.parse(armJson)], [JSON.parse(gradeJson)], {
          ...OPTS,
          evidence,
        });
        expect(r.ok).toBe(false);
        expect(r.errors).toEqual(expected);
      });
    }
  }

  it("an own __proto__ plumbing marker is still a plumbing row when the row is otherwise valid", () => {
    // Own `plumbing` and own `__proto__` together: both the schema and the plumbing scan see own
    // keys, exactly as they would on the input itself.
    const row = JSON.parse(withMember(A, `"plumbing":true,"__proto__":{}`));
    const r = checkBenchmark([row], [JSON.parse(G)], OPTS);
    expect(r.errors).toContain(
      "1 plumbing-check row(s) (t1): a plumbing check is never evidence and never cited as a number",
    );
  });

  // N2: the cycle guard tracks the current path only; a shared, non-cyclic reference is data.
  it("a nested object referenced twice (no cycle) is copied, not refused as a cycle", () => {
    const shared = { a: 1 };
    const r = checkBenchmark([{ ...plain, extra: [shared, shared] }], [plainGrade], OPTS);
    const unshared = checkBenchmark(
      [{ ...plain, extra: [{ a: 1 }, { a: 1 }] }],
      [plainGrade],
      OPTS,
    );
    expect(r).toEqual(unshared);
    expect(r.errors).toEqual(['arm row 0: $ unexpected property "extra"', ...NO_ARM]);
  });

  // N3: `undefined` is copied as `undefined`; the schema decides as on main.
  it("an own field set to undefined is copied as undefined: an optional-looking extra passes the schema as on main", () => {
    const r = checkBenchmark([{ ...plain, extra: undefined }], [plainGrade], OPTS);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("a required field set to undefined is reported missing by the schema, as on main (not refused by the snapshot)", () => {
    const r = checkBenchmark([{ ...plain, cause: undefined }], [plainGrade], OPTS);
    expect(r.errors).toEqual(['arm row 0: $ missing required property "cause"', ...NO_ARM]);
  });

  // N4: the input container is read inside the guard: a refusal with a code, never a throw.
  const throwingLength = () =>
    new Proxy([] as unknown[], {
      get(target, key, receiver) {
        if (key === "length") throw new Error("boom");
        return Reflect.get(target, key, receiver);
      },
    });
  const revoked = () => {
    const p = Proxy.revocable([] as unknown[], {});
    p.revoke();
    return p.proxy;
  };
  const notArray = () => ({ length: 1, 0: plain }) as unknown as unknown[];
  const badLength = (length: unknown) => () =>
    new Proxy([] as unknown[], {
      get: (target, key, receiver) =>
        key === "length" ? length : Reflect.get(target, key, receiver),
    });
  for (const [name, make] of [
    ["whose length read throws", throwingLength],
    ["whose length is negative", badLength(-1)],
    ["whose length is not an integer", badLength(0.5)],
    ["whose length is a string", badLength("1")],
    ["that is a revoked Proxy", revoked],
    ["that is not an array (an array-like)", notArray],
  ] as const) {
    it(`an arm input ${name} is refused with a code, not thrown`, () => {
      const r = checkBenchmark(make(), [plainGrade], OPTS);
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual([
        "arm rows: not plain data (snapshot refused)",
        "arm ledger is empty",
        "grade row t1 has no arm row",
        "myco-gate: expected 1 trials, found none",
      ]);
    });
    it(`a grade input ${name} is refused with a code, not thrown`, () => {
      const r = checkBenchmark([plain], make(), OPTS);
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual([
        "grade rows: not plain data (snapshot refused)",
        "grade ledger is empty",
        "t1: no grade row",
      ]);
    });
  }
});
