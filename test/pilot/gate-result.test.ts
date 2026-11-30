/**
 * #737 items 1-2: the pilot runner persists each decided trial's post-stop gate result, codes
 * only (`trials/<key>/gate-result.json`), and binds it and `gate-tasks.json` by digest on the
 * arm row. The runs are SIMULATED dry runs (fake transport, the real gate on a sealed vault, $0,
 * no model, no VM): plumbing only, never evidence.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTask } from "../../src/benchmark/gated-rows.ts";
import type { BenchmarkTask } from "../../src/benchmark/taskset.ts";
import { GATE_API_VERSION, type GateResult, REASON_CODES } from "../../src/gate/api.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  GATE_BINDING,
  GATE_RESULT_FILE,
  GATE_RESULT_SCHEMA,
  GATE_TASKS_FILE,
  gateResultBytes,
  gateResultRecord,
  gateTasksBinding,
  gateTasksBytes,
  headerTrialOf,
  parseGateResultRecord,
  sha256Hex,
  trialKeyFor,
} from "../../src/pilot/gate-result.ts";
import { type AttemptRecord, loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { HarnessFault, runPilot } from "../../src/pilot/runner.ts";
import { config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";

type Plant = (trialDir: string, n: number) => void;

async function simulatedRun(opts: { n: number; faultAt?: number; plant?: Plant }) {
  const dir = join(tmp("myco-gate-result-"), "run");
  mkdirSync(dir);
  const base = config();
  const clock = virtualClock();
  let calls = 0;
  const result = await runPilot({
    config: { ...base, trials: base.trials.slice(0, opts.n) },
    published: PUBLISHED,
    outDir: dir,
    repoRoot: ROOT,
    oracleSources: SOURCES,
    driver: fakeDriver({
      beforeAgent: (ctx) => {
        calls += 1;
        // The agent runs with the trial directory as its working area: whatever it leaves at
        // the result's name must never become (or be written through to) the gate result.
        opts.plant?.(ctx.trialDir, calls);
        if (calls === opts.faultAt) throw new HarnessFault("transport-error", "fake drop");
      },
    }),
    plannerModelId: PILOT_DRY_RUN_PLANNER,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
  });
  const attempts: AttemptRecord[] = [
    ...loadLedger(join(dir, PROGRESS_FILE)).byTask.values(),
  ].flat();
  return { dir, result, attempts };
}

const trialDirOf = (dir: string, a: AttemptRecord) => join(dir, "trials", a.start.trialKey);

let decided: Awaited<ReturnType<typeof simulatedRun>>;
let faulted: Awaited<ReturnType<typeof simulatedRun>>;

beforeAll(async () => {
  decided = await simulatedRun({ n: 3 });
  expect(decided.result).toMatchObject({ status: "complete", ran: 3 });
  faulted = await simulatedRun({ n: 1, faultAt: 1 });
}, 120_000);

describe("the runner persists the gate's post-stop result per decided trial (#737 item 1)", () => {
  it("writes gate-result.json, codes only, and binds its digest on the arm row", () => {
    expect(decided.attempts).toHaveLength(3);
    for (const a of decided.attempts) {
      const row = a.end?.armRow;
      expect(a.end?.outcome).toBe("decided");
      const path = join(trialDirOf(decided.dir, a), GATE_RESULT_FILE);
      expect(lstatSync(path).isFile()).toBe(true);
      const bytes = readFileSync(path);
      expect(row?.gateResultSha256).toBe(sha256Hex(bytes));
      const rec = parseGateResultRecord(bytes.toString("utf8"));
      expect(rec).toBeDefined();
      expect(rec).toMatchObject({
        schema: GATE_RESULT_SCHEMA,
        taskId: a.start.taskId,
        runId: a.start.runId,
        verdict: row?.gate?.verdict,
      });
      // The written bytes are exactly the canonical serialization of the record.
      expect(bytes.toString("utf8")).toBe(gateResultBytes(rec as NonNullable<typeof rec>));
      // A verified verdict carries the oracle's pass code; every code is from the closed list.
      if (rec?.verdict === "verified") expect(rec.reasonCodes).toContain("ORACLE_PASS");
      for (const c of rec?.reasonCodes ?? []) expect(REASON_CODES).toContain(c);
    }
  });

  it("never carries free text, corrections, paths or the agent's claim", () => {
    for (const a of decided.attempts) {
      const text = readFileSync(join(trialDirOf(decided.dir, a), GATE_RESULT_FILE), "utf8");
      const v = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(v).sort()).toEqual(
        [
          "accepted",
          "apiVersion",
          "evidenceRefs",
          "reasonCodes",
          "runId",
          "schema",
          "taskId",
          "verdict",
          ...(Object.hasOwn(v, "oracle") ? ["oracle"] : []),
        ].sort(),
      );
      for (const r of v.evidenceRefs as Record<string, unknown>[])
        expect(Object.keys(r).sort()).toEqual(["bytes", "kind", "sha256"]);
      for (const leak of ["reasons", "corrections", "path", "claim", trialDirOf(decided.dir, a)])
        expect(text, leak).not.toContain(`"${leak}"`);
    }
  });

  it("a harness-faulted trial has no gate result and binds none", () => {
    const a = faulted.attempts.find((r) => r.end?.outcome === "harness-fault") as AttemptRecord;
    expect(a).toBeDefined();
    expect(existsSync(join(trialDirOf(faulted.dir, a), GATE_RESULT_FILE))).toBe(false);
    expect(a.end?.armRow).not.toHaveProperty("gateResultSha256");
  });
});

describe("gateResultRecord keeps codes only, on a result that carries everything (round-1 B1)", () => {
  // Distinct markers, so a leak of any one of these fields shows in the written bytes.
  const full: GateResult = {
    apiVersion: GATE_API_VERSION,
    verdict: "refuted",
    accepted: false,
    reasonCodes: ["ORACLE_FAIL", "TARGET_MISMATCH", "CLAIM_RECORDED"],
    reasons: ["reason-text-marker: B2 holds 41"],
    evidenceRefs: [
      {
        kind: "persisted-state",
        runId: "run-ref-marker",
        path: "evidence/path-marker.csv",
        sha256: "a".repeat(64),
        bytes: 12,
      },
      {
        kind: "sealed-fixture",
        runId: "run-ref-marker",
        path: "fixture/path-marker.csv",
        sha256: "b".repeat(64),
        bytes: 34,
      },
    ],
    request: { taskId: "task-1", runId: "run-1", claim: "claim-text-marker" },
    oracle: { family: "fam", version: "1", specSha256: "c".repeat(64) },
    checkpoints: {
      total: 3,
      lastVerified: 1,
      verdicts: [
        { checkpoint: 1, verdict: "verified" },
        { checkpoint: 2, verdict: "refuted" },
      ],
    },
    corrections: [
      {
        kind: "target_value_mismatch",
        cell: "B2",
        record: "record-marker",
        column: "column-marker",
        expected: "expected-marker",
        observed: "observed-cell-marker",
      },
    ],
    checkedAt: "2026-11-30T12:34:56.789Z",
  };

  it("holds exactly the closed key set, and the refs' kind, digest and size", () => {
    const rec = gateResultRecord(full) as unknown as Record<string, unknown>;
    expect(Object.keys(rec).sort()).toEqual(
      [
        "accepted",
        "apiVersion",
        "evidenceRefs",
        "oracle",
        "reasonCodes",
        "runId",
        "schema",
        "taskId",
        "verdict",
      ].sort(),
    );
    expect(rec).toEqual({
      schema: GATE_RESULT_SCHEMA,
      apiVersion: GATE_API_VERSION,
      taskId: "task-1",
      runId: "run-1",
      verdict: "refuted",
      accepted: false,
      reasonCodes: ["ORACLE_FAIL", "TARGET_MISMATCH", "CLAIM_RECORDED"],
      evidenceRefs: [
        { kind: "persisted-state", sha256: "a".repeat(64), bytes: 12 },
        { kind: "sealed-fixture", sha256: "b".repeat(64), bytes: 34 },
      ],
      oracle: { family: "fam", version: "1", specSha256: "c".repeat(64) },
    });
    // What it writes parses back as the closed shape.
    expect(parseGateResultRecord(gateResultBytes(gateResultRecord(full)))).toEqual(rec);
  });

  it("never writes the reasons, corrections, checkpoints, claim, timestamp or ref paths", () => {
    const text = gateResultBytes(gateResultRecord(full));
    for (const leak of [
      "reasons",
      "reason-text-marker",
      "corrections",
      "observed-cell-marker",
      "expected-marker",
      "record-marker",
      "column-marker",
      "checkpoints",
      "lastVerified",
      "claim",
      "claim-text-marker",
      "checkedAt",
      full.checkedAt,
      "path",
      "path-marker",
      "run-ref-marker",
    ])
      expect(text, leak).not.toContain(leak);
  });

  it("an unusable request (no ids) and no oracle give empty ids and no oracle key", () => {
    const { oracle: _o, ...noOracle } = full;
    const rec = gateResultRecord({ ...noOracle, request: {} });
    expect(rec).toMatchObject({ taskId: "", runId: "" });
    expect(Object.hasOwn(rec, "oracle")).toBe(false);
  });
});

describe("the runner marks its progress header as binding the gate files (round-1 F1)", () => {
  it("the header carries GATE_BINDING and every plan task's gate binding", () => {
    const header = JSON.parse(
      readFileSync(join(decided.dir, PROGRESS_FILE), "utf8").split("\n")[0] as string,
    ) as Record<string, unknown>;
    // The literal, so a missing constant cannot pass as undefined === undefined (round-2 N8).
    expect(GATE_BINDING).toBe("myco.pilot.gate-binding/1");
    expect(header.gateBinding).toBe("myco.pilot.gate-binding/1");
    expect(loadLedger(join(decided.dir, PROGRESS_FILE)).header?.gateBinding).toBe(
      "myco.pilot.gate-binding/1",
    );
    // Round-2 D1: per task of the plan, written before any trial, from the plan alone.
    const plan = config().trials.slice(0, 3);
    const tasks = plan.map((id) => PUBLISHED.find((t) => t.taskId === id) as BenchmarkTask);
    expect(header.gateTasks).toEqual(gateTasksBinding(tasks));
    for (const t of tasks)
      expect(header.gateTasks).toHaveProperty([t.taskId], {
        sha256: sha256Hex(gateTasksBytes(t)),
        registrable: registerTask(t).ok,
      });
  });

  it("gateTasksBinding marks a task the gate registry rejects as not registrable", () => {
    const unreg = PUBLISHED.find((t) => !registerTask(t).ok) as BenchmarkTask;
    const reg = PUBLISHED.find((t) => registerTask(t).ok) as BenchmarkTask;
    expect(gateTasksBinding([unreg, reg])).toEqual({
      [unreg.taskId]: { sha256: sha256Hex(gateTasksBytes(unreg)), registrable: false },
      [reg.taskId]: { sha256: sha256Hex(gateTasksBytes(reg)), registrable: true },
    });
  });
});

describe("the header binds the trial-key prefix, so a trial key names its task (#1001)", () => {
  const headerOf = (dir: string) =>
    JSON.parse(readFileSync(join(dir, PROGRESS_FILE), "utf8").split("\n")[0] as string) as Record<
      string,
      unknown
    >;

  it("the runner writes trialKeyPrefix, and every trial key names its start line's task and attempt", () => {
    const header = headerOf(decided.dir);
    expect(header.trialKeyPrefix).toBe("r1p");
    for (const a of [...decided.attempts, ...faulted.attempts]) {
      expect(a.start.trialKey).toBe(trialKeyFor("r1p", a.start.taskId, a.start.attempt));
      expect(headerTrialOf(header, a.start.trialKey)).toEqual({
        taskId: a.start.taskId,
        attempt: a.start.attempt,
      });
    }
  });

  /** Resume a copy of the decided run under `prefix`, after `edit` of its header. */
  const resume = async (prefix: string | undefined, edit = (h: Record<string, unknown>) => h) => {
    const dir = join(tmp("myco-gate-result-resume-"), "run");
    cpSync(decided.dir, dir, { recursive: true });
    const path = join(dir, PROGRESS_FILE);
    const [first, ...rest] = readFileSync(path, "utf8").split("\n");
    writeFileSync(path, [JSON.stringify(edit(JSON.parse(first as string))), ...rest].join("\n"));
    const base = config();
    const clock = virtualClock();
    return runPilot({
      config: { ...base, trials: base.trials.slice(0, 3) },
      published: PUBLISHED,
      outDir: dir,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: fakeDriver({}),
      plannerModelId: PILOT_DRY_RUN_PLANNER,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
      ...(prefix === undefined ? {} : { trialKeyPrefix: prefix }),
    });
  };

  it("a resume keeps the run's prefix: another prefix, or a marked header with none, is refused", async () => {
    await expect(resume(undefined)).resolves.toMatchObject({ status: "complete" });
    await expect(resume("zz")).rejects.toThrow(/binds trial-key prefix "r1p", not zz/);
    await expect(resume(undefined, ({ trialKeyPrefix: _p, ...h }) => h)).rejects.toThrow(
      /binds trial-key prefix null, not r1p/,
    );
    // A run written before #737 (no marker) has no prefix to keep.
    await expect(
      resume("zz", ({ trialKeyPrefix: _p, gateBinding: _b, gateTasks: _t, ...h }) => h),
    ).resolves.toMatchObject({ status: "complete" });
  });

  it("headerTrialOf reads the task and attempt from the key and the header's prefix alone", () => {
    const h = { trialKeyPrefix: "r1p" };
    expect(headerTrialOf(h, "r1p-fc-v1-001-a1")).toEqual({ taskId: "fc-v1-001", attempt: 1 });
    expect(headerTrialOf(h, "r1p-fc-v1-001-a12")).toEqual({ taskId: "fc-v1-001", attempt: 12 });
    // A task id that itself ends like an attempt: the last `-a<n>` is the attempt.
    expect(headerTrialOf(h, "r1p-x-a1-a2")).toEqual({ taskId: "x-a1", attempt: 2 });
    expect(headerTrialOf({ trialKeyPrefix: "ab-r1" }, "ab-r1-t-a3")).toEqual({
      taskId: "t",
      attempt: 3,
    });
    for (const [name, header, key] of [
      ["another prefix", h, "r2p-fc-v1-001-a1"],
      ["prefix without its separator", h, "r1pfc-v1-001-a1"],
      ["no attempt", h, "r1p-fc-v1-001"],
      ["attempt 0", h, "r1p-fc-v1-001-a0"],
      ["attempt with a leading zero", h, "r1p-fc-v1-001-a01"],
      ["empty task id", h, "r1p--a1"],
      ["prefix alone", h, "r1p-a1"],
      ["no prefix in the header", {}, "r1p-fc-v1-001-a1"],
      ["a prefix that is not a string", { trialKeyPrefix: 1 }, "1-fc-v1-001-a1"],
      ["a prefix the runner never accepts", { trialKeyPrefix: "R1P" }, "R1P-fc-v1-001-a1"],
      ["an empty prefix", { trialKeyPrefix: "" }, "-fc-v1-001-a1"],
      ["not an object", null, "r1p-fc-v1-001-a1"],
    ] as const)
      expect(headerTrialOf(header, key), name).toBeUndefined();
  });
});

describe("the runner binds gate-tasks.json on every arm row (#737 item 2)", () => {
  it("decided rows and harness-fault rows record the digest of the bytes on disk", () => {
    const rows = [...decided.attempts, ...faulted.attempts]
      .filter((a) => a.end?.armRow != null)
      .map((a) => ({ a, dir: decided.attempts.includes(a) ? decided.dir : faulted.dir }));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const { a, dir } of rows) {
      const bytes = readFileSync(join(trialDirOf(dir, a), GATE_TASKS_FILE));
      expect(a.end?.armRow?.gateTasksSha256).toBe(sha256Hex(bytes));
    }
  });
});

describe("whatever the agent leaves at gate-result.json is replaced, never written through", () => {
  it("a planted file, a planted symlink to an outside file, a planted non-empty directory", async () => {
    const outside = join(tmp(), "outside.json");
    writeFileSync(outside, "keep\n");
    const planted = await simulatedRun({
      n: 3,
      plant: (trialDir, n) => {
        const path = join(trialDir, GATE_RESULT_FILE);
        rmSync(path, { force: true, recursive: true });
        if (n === 1)
          writeFileSync(
            path,
            JSON.stringify({ verdict: "verified", accepted: true, reasonCodes: ["ORACLE_PASS"] }),
          );
        else if (n === 2) symlinkSync(outside, path);
        else {
          // Round-1 N2: a directory with a file inside is removed as a whole, then replaced.
          mkdirSync(path);
          writeFileSync(join(path, "inside.json"), "{}\n");
        }
      },
    });
    expect(planted.result).toMatchObject({ status: "complete", ran: 3 });
    expect(planted.attempts).toHaveLength(3);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
    for (const a of planted.attempts) {
      const path = join(trialDirOf(planted.dir, a), GATE_RESULT_FILE);
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      const bytes = readFileSync(path);
      expect(a.end?.armRow?.gateResultSha256).toBe(sha256Hex(bytes));
      expect(parseGateResultRecord(bytes.toString("utf8"))?.verdict).toBe(
        a.end?.armRow?.gate?.verdict,
      );
    }
  });
});

describe("parseGateResultRecord accepts exactly the closed codes-only shape", () => {
  const valid = () => {
    const a = decided.attempts[0] as AttemptRecord;
    return JSON.parse(readFileSync(join(trialDirOf(decided.dir, a), GATE_RESULT_FILE), "utf8"));
  };
  const parse = (v: unknown) => parseGateResultRecord(JSON.stringify(v));

  it("round-trips a record the runner wrote", () => {
    expect(parse(valid())).toEqual(valid());
  });

  it("accepts a verified result with ORACLE_PASS alone or followed by CLAIM_RECORDED", () => {
    const v = { ...valid(), verdict: "verified", accepted: true };
    for (const reasonCodes of [["ORACLE_PASS"], ["ORACLE_PASS", "CLAIM_RECORDED"]])
      expect(parse({ ...v, reasonCodes }), reasonCodes.join(",")).toEqual({ ...v, reasonCodes });
  });

  it("a non-verified result may carry any closed codes and no oracle", () => {
    const { oracle: _o, ...v } = valid();
    const uncertain = {
      ...v,
      verdict: "uncertain",
      accepted: false,
      reasonCodes: ["STATE_MISSING"],
    };
    expect(parse(uncertain)).toEqual(uncertain);
  });

  it("refuses every departure from the shape, and never throws", () => {
    const v = valid();
    const ref = (v.evidenceRefs as object[])[0] ?? { kind: "persisted-state", bytes: 1 };
    const bad: Record<string, unknown> = {
      "not JSON": undefined,
      "an array": [v],
      "an unknown key": { ...v, reasons: ["free text"] },
      "another schema": { ...v, schema: "myco.pilot.gate-result/2" },
      "another api version": { ...v, apiVersion: "myco.gate/v2" },
      "an unsafe task id": { ...v, taskId: "../x" },
      "an unsafe run id": { ...v, runId: "a b" },
      "an unknown verdict": { ...v, verdict: "passed" },
      // Round-1 N3: `accepted: false` agrees with "not verified", so only the enum refuses it.
      "an unknown verdict, not accepted": { ...v, verdict: "passed", accepted: false },
      // Round-1 F2: beside `verified`, exactly ORACLE_PASS (then CLAIM_RECORDED), and an oracle.
      "verified with an extra code": {
        ...v,
        verdict: "verified",
        accepted: true,
        reasonCodes: ["ORACLE_PASS", "STATE_MISSING"],
      },
      "verified with the claim code first": {
        ...v,
        verdict: "verified",
        accepted: true,
        reasonCodes: ["CLAIM_RECORDED", "ORACLE_PASS"],
      },
      "verified with ORACLE_PASS twice": {
        ...v,
        verdict: "verified",
        accepted: true,
        reasonCodes: ["ORACLE_PASS", "ORACLE_PASS"],
      },
      "verified without ORACLE_PASS": {
        ...v,
        verdict: "verified",
        accepted: true,
        reasonCodes: ["CLAIM_RECORDED"],
      },
      "verified with no oracle": (() => {
        const { oracle: _o, ...rest } = v;
        return { ...rest, verdict: "verified", accepted: true, reasonCodes: ["ORACLE_PASS"] };
      })(),
      "accepted without verified": {
        ...v,
        verdict: v.verdict === "verified" ? "refuted" : v.verdict,
        accepted: true,
      },
      "a free-text reason": { ...v, reasonCodes: ["the cell looks right"] },
      "no reason codes": { ...v, reasonCodes: [] },
      "a ref with a path": { ...v, evidenceRefs: [{ ...ref, path: "/tmp/x" }] },
      "a ref with a short digest": { ...v, evidenceRefs: [{ ...ref, sha256: "ab" }] },
      "a ref of an unknown kind": { ...v, evidenceRefs: [{ ...ref, kind: "screenshot" }] },
      "a negative size": { ...v, evidenceRefs: [{ ...ref, bytes: -1 }] },
      "an oracle with an extra key": {
        ...v,
        oracle: { family: "x", version: "1", specSha256: "a".repeat(64), note: "n" },
      },
      "an oracle with a bad digest": {
        ...v,
        oracle: { family: "x", version: "1", specSha256: "A".repeat(64) },
      },
    };
    expect(parseGateResultRecord("{torn")).toBeUndefined();
    for (const [name, value] of Object.entries(bad))
      expect(
        value === undefined ? parseGateResultRecord("nope") : parse(value),
        name,
      ).toBeUndefined();
  });
});
