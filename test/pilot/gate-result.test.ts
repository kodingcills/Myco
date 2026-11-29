/**
 * #737 items 1-2: the pilot runner persists each decided trial's post-stop gate result, codes
 * only (`trials/<key>/gate-result.json`), and binds it and `gate-tasks.json` by digest on the
 * arm row. The runs are SIMULATED dry runs (fake transport, the real gate on a sealed vault, $0,
 * no model, no VM): plumbing only, never evidence.
 */
import {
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
import { REASON_CODES } from "../../src/gate/api.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import {
  GATE_RESULT_FILE,
  GATE_RESULT_SCHEMA,
  GATE_TASKS_FILE,
  gateResultBytes,
  parseGateResultRecord,
  sha256Hex,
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
  it("a planted file and a planted symlink to an outside file", async () => {
    const outside = join(tmp(), "outside.json");
    writeFileSync(outside, "keep\n");
    const planted = await simulatedRun({
      n: 2,
      plant: (trialDir, n) => {
        const path = join(trialDir, GATE_RESULT_FILE);
        rmSync(path, { force: true });
        if (n === 1)
          writeFileSync(
            path,
            JSON.stringify({ verdict: "verified", accepted: true, reasonCodes: ["ORACLE_PASS"] }),
          );
        else symlinkSync(outside, path);
      },
    });
    expect(planted.result).toMatchObject({ status: "complete", ran: 2 });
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
