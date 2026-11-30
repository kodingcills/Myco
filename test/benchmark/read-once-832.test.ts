/**
 * #832: the read-once follow-ups from #812.
 *  - NB1: a sparse top-level array is stricter than main (documented in plain-data.ts).
 *  - NB2: the top-level row container is held to the nested-array rules.
 *  - NB3: copies have `Object.prototype` (pinned); every container and nested array is capped at
 *    `LEDGER_ROW_CAP`, refused with `LEDGER_ROW_CAP_CODE`, before any row is read.
 *  - NB4: an array index key must be enumerable, as an object key must.
 *  - Item 5: `checkPack` reads its caller's input once; `plumbingRowsError` and
 *    `agentCheckRowsError` read each row once, whoever calls them.
 */
import { describe, expect, it } from "vitest";
import {
  AGENT_CHECK_SIGNAL_KIND,
  agentCheckRowsError,
  carriesAgentCheckSignal,
  MAX_ROWS,
} from "../../src/agent-checks/label.ts";
import {
  type BenchmarkArmRow,
  type CheckOptions,
  checkBenchmark,
  expectedAccepted,
  plumbingRowsError,
} from "../../src/benchmark/check.ts";
import type { BenchmarkGradeRow } from "../../src/benchmark/grade/row.ts";
import {
  LEDGER_ROW_CAP,
  LEDGER_ROW_CAP_CODE,
  plainSnapshot,
  snapshotRowContainer,
} from "../../src/benchmark/plain-data.ts";
import { checkPack, type PackInput } from "../../src/m2/evidence.ts";
import { input as packInput, r1Trials } from "../m2/pack-fixture.ts";

const FIX = "a".repeat(64);
const INSTR = "b".repeat(64);
const doc = (n: number) => n.toString(16).padStart(64, "0");
const OPTS: CheckOptions = { expectTrials: { "myco-gate": 1 } };

function arm(i: number): BenchmarkArmRow {
  const row: BenchmarkArmRow = {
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
  return { ...row, accepted: expectedAccepted(row) };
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

const plain = arm(1);
const plainGrade = gradeOf(plain);
const NO_ARM = ["grade row t1 has no arm row", "myco-gate: expected 1 trials, found none"];
const ARM_CONTAINER_REFUSED = [
  "arm rows: not plain data (snapshot refused)",
  "arm ledger is empty",
  ...NO_ARM,
];
const GRADE_CONTAINER_REFUSED = [
  "grade rows: not plain data (snapshot refused)",
  "grade ledger is empty",
  "t1: no grade row",
];

/** An empty array Proxy that reports `length` and counts every index read. */
function longProxy(length: number): { rows: unknown[]; indexReads: () => number } {
  let indexReads = 0;
  const rows = new Proxy([] as unknown[], {
    get(target, key, receiver) {
      if (key === "length") return length;
      if (typeof key === "string" && /^\d+$/.test(key)) {
        indexReads++;
        return 1;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { rows, indexReads: () => indexReads };
}

/** A Proxy over `value` that counts reads of each string key. */
function counting<T extends object>(value: T): { proxy: T; reads: Map<string, number> } {
  const reads = new Map<string, number>();
  const proxy = new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === "string") reads.set(key, (reads.get(key) ?? 0) + 1);
      return Reflect.get(target, key, receiver);
    },
  });
  return { proxy, reads };
}

/** Every string key of `value` was read exactly once (and at least one was read). */
function readOnce(reads: Map<string, number>, keys: readonly string[]): void {
  for (const k of keys) expect([k, reads.get(k)]).toEqual([k, 1]);
}

describe("#832 NB1: a sparse top-level array (stricter than main, documented)", () => {
  it("a hole in the arm ledger is a row `undefined`, refused by the schema; main's forEach skipped it", () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    const sparse = [, plain];
    const r = checkBenchmark(sparse, [plainGrade], OPTS);
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(["arm row 0: $ expected object, got undefined"]);
  });

  it("a hole in the grade ledger is refused the same way", () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    const sparse = [, plainGrade];
    const r = checkBenchmark([plain], sparse, OPTS);
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(["grade row 0: $ expected object, got undefined"]);
  });

  it("the same rows without the hole pass (the hole alone is refused)", () => {
    expect(checkBenchmark([plain], [plainGrade], OPTS).errors).toEqual([]);
  });
});

describe("#832 NB2: the top-level container is held to the nested-array rules", () => {
  class Rows extends Array {}
  const cases: [string, (row: object) => unknown[]][] = [
    ["an extra named key", (row) => Object.assign([row], { note: "x" })],
    ["an Array subclass", (row) => Rows.from([row])],
    ["a null prototype", (row) => Object.setPrototypeOf([row], null) as unknown[]],
    ["a symbol key", (row) => Object.assign([row], { [Symbol("x")]: 1 })],
    [
      "a Proxy that reports an index key at its length",
      (row) => new Proxy([row], { ownKeys: () => ["0", "1", "length"] }),
    ],
  ];
  for (const [name, make] of cases) {
    it(`an arm container with ${name} is refused with a code`, () => {
      expect(checkBenchmark(make(plain), [plainGrade], OPTS).errors).toEqual(ARM_CONTAINER_REFUSED);
    });
    it(`a grade container with ${name} is refused with a code`, () => {
      expect(checkBenchmark([plain], make(plainGrade), OPTS).errors).toEqual(
        GRADE_CONTAINER_REFUSED,
      );
    });
  }

  it("containers JSON.parse or ordinary code makes still pass: parsed, pushed, frozen, filtered", () => {
    const parsed = JSON.parse(JSON.stringify([plain])) as unknown[];
    const pushed: unknown[] = [];
    pushed.push(plain);
    for (const rows of [parsed, pushed, Object.freeze([plain]), [plain, plain].filter((_, i) => i)])
      expect(checkBenchmark(rows, [plainGrade], OPTS).errors).toEqual([]);
  });
});

describe("#832 NB3: copies are ordinary objects with Object.prototype (pinned)", () => {
  it("a null-prototype row, and its null-prototype nested object, copy with Object.prototype", () => {
    const nested = Object.assign(Object.create(null) as object, { called: true });
    const row = Object.assign(Object.create(null) as object, { gate: nested, list: [{}] });
    const snap = snapshotRowContainer([row]);
    expect(snap.kind).toBe("rows");
    if (snap.kind !== "rows") return;
    const copy = snap.copies[0] as { gate: object; list: object[] };
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(copy.gate)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(copy.list)).toBe(Array.prototype);
    expect(Object.getPrototypeOf(copy.list[0])).toBe(Object.prototype);
    expect(copy).not.toBe(row);
    expect(copy.gate).not.toBe(nested);
  });

  it("a null-prototype row checks exactly as the same row with Object.prototype", () => {
    const nullProto = Object.assign(Object.create(null) as object, plain);
    expect(checkBenchmark([nullProto], [plainGrade], OPTS)).toEqual(
      checkBenchmark([plain], [plainGrade], OPTS),
    );
  });
});

describe("#832 NB3: the row-count cap (LEDGER_ROW_CAP, code ledger-row-cap)", () => {
  it("the cap and the label module's MAX_ROWS are the same number", () => {
    expect(LEDGER_ROW_CAP).toBe(100_000);
    expect(MAX_ROWS).toBe(LEDGER_ROW_CAP);
    expect(LEDGER_ROW_CAP_CODE).toBe("ledger-row-cap");
  });

  it("an arm container reporting one row over the cap is refused with the code; no row is read", () => {
    const { rows, indexReads } = longProxy(LEDGER_ROW_CAP + 1);
    const r = checkBenchmark(rows, [plainGrade], OPTS);
    expect(r.errors).toEqual([
      `arm rows: ${LEDGER_ROW_CAP + 1} rows exceed the cap of ${LEDGER_ROW_CAP} (ledger-row-cap)`,
      "arm ledger is empty",
      ...NO_ARM,
    ]);
    expect(indexReads()).toBe(0);
  });

  it("a grade container reporting one row over the cap is refused with the code; no row is read", () => {
    const { rows, indexReads } = longProxy(LEDGER_ROW_CAP + 1);
    const r = checkBenchmark([plain], rows, OPTS);
    expect(r.errors).toEqual([
      `grade rows: ${LEDGER_ROW_CAP + 1} rows exceed the cap of ${LEDGER_ROW_CAP} (ledger-row-cap)`,
      "grade ledger is empty",
      "t1: no grade row",
    ]);
    expect(indexReads()).toBe(0);
  });

  it("a container reporting Number.MAX_SAFE_INTEGER rows is refused at once, before its keys are listed", () => {
    let indexReads = 0;
    const rows = new Proxy([] as unknown[], {
      get(target, key, receiver) {
        if (key === "length") return Number.MAX_SAFE_INTEGER;
        if (typeof key === "string" && /^\d+$/.test(key)) indexReads++;
        return Reflect.get(target, key, receiver);
      },
      // The cap is checked before the own keys are read: a snapshot that reached this would
      // be past the cap (and, without one, would loop until memory ran out).
      ownKeys() {
        throw new Error("own keys listed past the cap");
      },
    });
    expect(snapshotRowContainer(rows)).toEqual({ kind: "cap", length: Number.MAX_SAFE_INTEGER });
    expect(indexReads).toBe(0);
  });

  it("a container of exactly LEDGER_ROW_CAP rows is read in full (the cap is not off by one)", () => {
    const { rows, indexReads } = longProxy(LEDGER_ROW_CAP);
    const snap = snapshotRowContainer(rows);
    expect(snap.kind).toBe("rows");
    if (snap.kind === "rows") expect(snap.copies.length).toBe(LEDGER_ROW_CAP);
    expect(indexReads()).toBe(LEDGER_ROW_CAP);
  });

  it("a nested array reporting more than the cap refuses its row, without reading an element", () => {
    const { rows: reasons, indexReads } = longProxy(LEDGER_ROW_CAP + 1);
    const r = checkBenchmark([plain], [{ ...plainGrade, reasons }], OPTS);
    expect(r.errors).toEqual([
      "grade row 0: not plain data (snapshot refused)",
      "t1: no grade row",
    ]);
    expect(indexReads()).toBe(0);
  });

  it("checkPack refuses an ops container over the cap with the code", () => {
    const base = packInput(r1Trials());
    const { rows } = longProxy(LEDGER_ROW_CAP + 1);
    const r = checkPack({ ...base, ops: rows });
    expect(r.errors).toContain(
      `ops rows: ${LEDGER_ROW_CAP + 1} rows exceed the cap of ${LEDGER_ROW_CAP} (ledger-row-cap)`,
    );
  });

  it("plumbingRowsError and agentCheckRowsError refuse a container over the cap without reading a row", () => {
    const a = longProxy(LEDGER_ROW_CAP + 1);
    expect(plumbingRowsError(a.rows)).toBe(
      "plumbing check: row container not plain data (ledger-row-cap): never evidence",
    );
    expect(a.indexReads()).toBe(0);
    const b = longProxy(MAX_ROWS + 1);
    expect(agentCheckRowsError(b.rows, "ops")).toBe(
      "ops rows: not plain data (snapshot refused), treated as carrying an agent-written check signal: agent-written checks are advisory only, never evidence",
    );
    expect(b.indexReads()).toBe(0);
  });
});

describe("#832 NB4: an array index key must be enumerable, as an object key must", () => {
  const hidden = <T>(items: T[]): T[] =>
    Object.defineProperty([...items], "0", { enumerable: false, value: items[0] });

  it("a nested array with a non-enumerable index refuses its row", () => {
    const r = checkBenchmark([plain], [{ ...plainGrade, reasons: hidden(["note"]) }], OPTS);
    expect(r.errors).toEqual([
      "grade row 0: not plain data (snapshot refused)",
      "t1: no grade row",
    ]);
  });

  it("a top-level container with a non-enumerable index is refused", () => {
    expect(checkBenchmark(hidden([plain]), [plainGrade], OPTS).errors).toEqual(
      ARM_CONTAINER_REFUSED,
    );
  });

  it("a non-enumerable object key is refused too (unchanged), so the two rules agree", () => {
    const row = Object.defineProperty({ ...plainGrade }, "note", { enumerable: false, value: 1 });
    expect(plainSnapshot(row).ok).toBe(false);
    expect(plainSnapshot(hidden([1])).ok).toBe(false);
    expect(plainSnapshot([1]).ok).toBe(true);
  });
});

describe("#832 item 5: checkPack reads its caller's input once", () => {
  const baseline = checkPack(packInput(r1Trials()));

  it("the honest R1 pack passes its ledger checks (so a leak would show as a new error)", () => {
    expect(baseline.errors).toEqual([]);
  });

  it("each field of the input object is read exactly once", () => {
    const { proxy, reads } = counting(packInput(r1Trials()));
    expect(checkPack(proxy)).toEqual(baseline);
    readOnce(reads, [
      "manifest",
      "arm",
      "grades",
      "ops",
      "attempts",
      "anchor",
      "readErrors",
      "runs",
    ]);
  });

  const rowCases: [string, (i: PackInput, row: object) => PackInput, (i: PackInput) => object][] = [
    [
      "an arm row",
      (i, row) => ({ ...i, arm: [row, ...i.arm.slice(1)] }),
      (i) => i.arm[0] as object,
    ],
    [
      "a grade row",
      (i, row) => ({ ...i, grades: [row, ...i.grades.slice(1)] }),
      (i) => i.grades[0] as object,
    ],
    [
      "an ops row",
      (i, row) => ({ ...i, ops: [row, ...i.ops.slice(1)] }),
      (i) => i.ops[0] as object,
    ],
    [
      "an attempt-ledger event",
      (i, row) => ({ ...i, attempts: [row, ...(i.attempts ?? []).slice(1)] }),
      (i) => (i.attempts ?? [])[0] as object,
    ],
    [
      "an anchor entry",
      (i, row) => ({ ...i, anchor: [row, ...(i.anchor ?? []).slice(1)] }),
      (i) => (i.anchor ?? [])[0] as object,
    ],
    ["the manifest", (i, row) => ({ ...i, manifest: row }), (i) => i.manifest as object],
  ];
  for (const [name, put, take] of rowCases) {
    it(`every field of ${name} is read exactly once, and the pack checks the same`, () => {
      const base = packInput(r1Trials());
      const original = take(base);
      const { proxy, reads } = counting(original);
      expect(checkPack(put(base, proxy))).toEqual(baseline);
      readOnce(reads, Object.keys(original));
    });

    it(`${name} that is not plain data is refused with a code, never thrown`, () => {
      const base = packInput(r1Trials());
      const bad = { ...take(base), extra: () => null };
      const r = checkPack(put(base, bad));
      expect(r.errors.some((e) => e.includes("not plain data (snapshot refused)"))).toBe(true);
    });
  }

  it("a refused ops row is reported once, by the snapshot (no schema error for its placeholder)", () => {
    const base = packInput(r1Trials());
    const r = checkPack({
      ...base,
      ops: [{ ...(base.ops[0] as object), x: 1n }, ...base.ops.slice(1)],
    });
    expect(r.errors).toContain("ops row 0: not plain data (snapshot refused)");
    expect(r.errors.some((e) => e.startsWith("ops row 0: $"))).toBe(false);
  });

  it("a refused manifest is reported once, by the snapshot (no schema error for its placeholder)", () => {
    const base = packInput(r1Trials());
    const r = checkPack({ ...base, manifest: { ...(base.manifest as object), x: Symbol("x") } });
    expect(r.errors).toContain("pack.json: not plain data (snapshot refused)");
    expect(r.errors.some((e) => e.startsWith("pack.json: $"))).toBe(false);
  });

  it("a superseded row is read once and a refused one is reported once", () => {
    const base = packInput(r1Trials(), undefined, []);
    const r = checkPack({ ...base, superseded: [{ schema: "x", f: () => 1 }] });
    expect(r.errors).toContain("superseded row 0: not plain data (snapshot refused)");
    expect(r.errors.some((e) => e.startsWith("superseded row 0: $"))).toBe(false);
  });

  it("an input whose field read throws is refused with a code, never thrown", () => {
    const throwing = new Proxy(packInput(r1Trials()), {
      get() {
        throw new Error("boom");
      },
    });
    const r = checkPack(throwing);
    expect(r.errors).toContain("pack input: not plain data (snapshot refused)");
  });

  it("runs that is not null or an object is refused with a code, never thrown", () => {
    const base = packInput(r1Trials());
    const r = checkPack({ ...base, runs: undefined as unknown as PackInput["runs"] });
    expect(r.errors).toContain("runs: not plain data (snapshot refused)");
  });

  it("read errors that are not strings are refused with a code", () => {
    const base = packInput(r1Trials());
    const r = checkPack({ ...base, readErrors: [1 as unknown as string] });
    expect(r.errors).toContain("pack read errors: not plain data (snapshot refused)");
  });

  it("an arm row whose plumbing marker appears only after the first read is not a plumbing row (one read decides)", () => {
    const base = packInput(r1Trials());
    let ownKeysReads = 0;
    const row = base.arm[0] as object;
    const flipping = new Proxy(row, {
      ownKeys(target) {
        ownKeysReads++;
        return ownKeysReads === 1
          ? Reflect.ownKeys(target)
          : [...Reflect.ownKeys(target), "plumbing"];
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === "plumbing")
          return { value: true, enumerable: true, configurable: true, writable: true };
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const r = checkPack({ ...base, arm: [flipping, ...base.arm.slice(1)] });
    expect(r).toEqual(baseline);
    expect(ownKeysReads).toBe(1);
  });
});

describe("#832 item 5: plumbingRowsError reads each row once, whoever calls it", () => {
  it("each field of a plumbing row is read once; the message shows that one read", () => {
    let trialKeyReads = 0;
    const row = Object.defineProperty({ plumbing: true }, "trialKey", {
      enumerable: true,
      get: () => (++trialKeyReads === 1 ? "first" : "later"),
    });
    expect(plumbingRowsError([row])).toBe(
      "1 plumbing-check row(s) (first): a plumbing check is never evidence and never cited as a number",
    );
    expect(trialKeyReads).toBe(1);
  });

  it("a row that is not plain data counts as marked (fail closed), shown as ?", () => {
    expect(plumbingRowsError([{ trialKey: "t", f: () => 1 }])).toBe(
      "1 plumbing-check row(s) (?): a plumbing check is never evidence and never cited as a number",
    );
  });

  it("a container read throws or is not an array: refused, never thrown", () => {
    const revoked = Proxy.revocable([] as unknown[], {});
    revoked.revoke();
    expect(plumbingRowsError(revoked.proxy)).toBe(
      "plumbing check: row container not plain data (snapshot refused): never evidence",
    );
  });

  it("plain rows without the marker still pass, and a marked plain row is still refused (unchanged)", () => {
    expect(plumbingRowsError([{ trialKey: "a" }, null, 3])).toBeNull();
    expect(plumbingRowsError([{ trialKey: "a", plumbing: false }])).toBe(
      "1 plumbing-check row(s) (a): a plumbing check is never evidence and never cited as a number",
    );
  });
});

describe("#832 item 5: agentCheckRowsError reads each row field once, whoever calls it", () => {
  it("each field of a row (nested too) is read exactly once", () => {
    const nested = counting({ source: "grader", note: "x" });
    const row = counting({ kind: "row", evidenceClass: "e", nested: nested.proxy });
    expect(agentCheckRowsError([row.proxy], "ops")).toBeNull();
    readOnce(row.reads, ["kind", "evidenceClass", "nested"]);
    readOnce(nested.reads, ["source", "note"]);
  });

  it("the container's length and each row are read once", () => {
    const rows = counting([{ a: 1 }, { b: 2 }]);
    expect(agentCheckRowsError(rows.proxy, "ops")).toBeNull();
    readOnce(rows.reads, ["length", "0", "1"]);
  });

  it("a marker seen on the one read is refused", () => {
    expect(carriesAgentCheckSignal([{ deep: { kind: AGENT_CHECK_SIGNAL_KIND } }])).toBe(true);
    expect(agentCheckRowsError([{}, { kind: AGENT_CHECK_SIGNAL_KIND }], "ops")).toContain(
      "1 ops row(s) carry an agent-written check signal (row 1)",
    );
  });

  it("a throwing getter is refused (fail closed), never thrown", () => {
    const row = Object.defineProperty({}, "kind", {
      enumerable: true,
      get: () => {
        throw new Error("boom");
      },
    });
    expect(carriesAgentCheckSignal(row)).toBe(true);
    expect(agentCheckRowsError([row], "ops")).toContain("carry an agent-written check signal");
  });

  it("a class instance, whose prototype could carry a marker getter, is refused (fail closed)", () => {
    class Signal {}
    expect(carriesAgentCheckSignal({ nested: new Signal() })).toBe(true);
  });

  it("a container that is not an array is refused, never thrown", () => {
    expect(agentCheckRowsError({ length: 1 } as unknown as unknown[], "ops")).toContain(
      "ops rows: not plain data (snapshot refused)",
    );
  });

  it("plain JSON-shaped rows without a marker still pass (unchanged)", () => {
    const rows = JSON.parse('[{"kind":"x","list":[1,{"source":"grader"}]},null,"s"]') as unknown[];
    expect(agentCheckRowsError(rows, "ops")).toBeNull();
  });
});
