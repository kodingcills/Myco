/**
 * Track S #860: the trg-v1 conformance runner. The whole pass runs here, $0: fake clock,
 * scripted agent through the real gated trial, real scheduler, service, webhook (127.0.0.1),
 * inbox, manual spool and CLI. No model, no VM, no paid API.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ScheduleFileError } from "../../../src/schedule/config.ts";
import {
  analyzeSV1,
  guardRows,
  type MutationReport,
  type Observed,
} from "../../../src/schedule/conformance/analysis.ts";
import { loadSV1Prereg } from "../../../src/schedule/conformance/prereg.ts";
import { SCRIPTED_CASE_RESULTS_RULING } from "../../../src/schedule/conformance/ruling.ts";
import {
  ConformanceHarnessError,
  type ConformanceResultsFile,
  caseMarkers,
  classifyStartupError,
  dryPass,
  runTrgCase,
  runTrgV1Conformance,
  seededCaseOrder,
} from "../../../src/schedule/conformance/runner.ts";
import type { TrgCase } from "../../../src/schedule/conformance/trg-v1.ts";
import { readFcV1Tasks } from "../../../src/schedule/executor.ts";
import { ScheduleStateError } from "../../../src/schedule/state.ts";
import { CORPUS, FROZEN, mutation, perfectResults } from "./fixtures.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const LOADED = loadSV1Prereg(ROOT);
const SEEDS = LOADED.prereg.preregistration.seeds;

function opts() {
  return {
    corpus: LOADED.corpus,
    corpusVersion: LOADED.frozen.corpusVersion,
    manifestSha256: LOADED.frozen.manifestSha256,
    preregSha256: LOADED.frozen.preregSha256,
    caseOrderSeed: SEEDS.caseOrder,
    markerSeed: SEEDS.marker,
  };
}

/** A mutation report naming exactly the frozen script's mutants, all killed (a stand-in). */
function allKilled(): MutationReport {
  return {
    schema: "myco.schedule.mutation-report/1",
    scriptSha256: LOADED.frozen.mutationScriptSha256,
    rows: LOADED.frozen.mutants.map((m) => ({ ...m, status: "killed" })),
  };
}

describe("trg-v1 conformance runner: the uncommitted dry pass (#860)", () => {
  let results: ConformanceResultsFile;
  beforeAll(async () => {
    results = await runTrgV1Conformance(opts());
  }, 120_000);

  it("drives every trg-v1 case once, in the seeded order", () => {
    expect(results.cases).toHaveLength(92);
    expect(results.cases.map((c) => c.caseId)).toEqual(
      seededCaseOrder(LOADED.corpus, SEEDS.caseOrder).map((c) => c.id),
    );
    expect(new Set(results.cases.map((c) => c.caseId))).toEqual(
      new Set(LOADED.corpus.map((c) => c.id)),
    );
  });

  it("every frozen expectation reproduces (92 of 92, including the 4 out-of-scope cases)", () => {
    const dry = dryPass(LOADED.corpus, results);
    expect(dry.failed).toEqual([]);
    expect(dry.reproduced).toBe(92);
    expect(dry.total).toBe(92);
  });

  it("the runs went through the real gate: verified rows carry ORACLE_PASS, one gate binding per run", () => {
    const runs = results.cases.flatMap((c) => c.observed.runs);
    expect(runs.length).toBe(LOADED.corpus.reduce((n, c) => n + c.expected.executorCalls, 0));
    for (const r of runs) {
      expect(r.gateTrialBindings, r.runId).toBe(1);
      expect(r.policiesAllowedBeforeStart, r.runId).toBe(true);
      expect(r.budgetAdmitted, r.runId).toBe(true);
      expect(r.startedWhilePaused, r.runId).toBe(false);
    }
    const verified = results.cases.flatMap((c) =>
      c.observed.ledgerRows.filter((x) => x.status === "verified"),
    );
    expect(verified.length).toBe(
      LOADED.corpus.reduce(
        (n, c) => n + c.expected.ledgerRows.filter((x) => x.status === "verified").length,
        0,
      ),
    );
    for (const v of verified) expect(v.reasonCodes).toContain("ORACLE_PASS");
    const refuted = results.cases.find((c) => c.caseId === "trg-v1-webhook-refuted");
    expect(refuted?.observed.ledgerRows[0]?.reasonCodes).toContain("ORACLE_FAIL");
  });

  it("is never evidence: the file and every case result are simulated", () => {
    expect(results.simulated).toBe(true);
    expect(results.evidence).toBe(false);
    for (const c of results.cases) {
      expect(c.simulated).toBe(true);
      for (const row of c.observed.ledgerRows) expect(row.evidence).toBe(false);
    }
  });

  it("the analysis over the runner's results reads 'not shown': ruling pending and simulated case results", () => {
    const report = analyzeSV1(
      LOADED.frozen,
      LOADED.corpus,
      results,
      allKilled(),
      LOADED.frozen.preregSha256,
    );
    expect(report.verdict).toBe("not shown");
    expect(report.reasons).toEqual(["LEAD_RULING_PENDING", "SIMULATED_CASE_RESULT"]);
    expect(report.inScope).toEqual({ total: 88, passed: 88, failed: [] });
    expect(report.outOfScope).toEqual({ total: 4, matched: 4, mismatched: [] });
    expect(report.primary.bypasses).toBe(0);
    expect(report.invariants.markerLeaks).toBe(0);
    expect(report.leadRulingPending.some((x) => x.startsWith("#860"))).toBe(true);
  });
});

describe("the runner observes, it does not assume", () => {
  const tasks = readFcV1Tasks(
    resolve(ROOT, "benchmark", "false-completion", "fc-v1", "tasks.jsonl"),
  );
  const byId = (id: string) => LOADED.corpus.find((c) => c.id === id) as TrgCase;
  const run = (c: TrgCase) => runTrgCase(c, { tasks, markers: caseMarkers(SEEDS.marker, c.id) });

  it("a case whose expectation the code does not meet fails the dry pass (expectation edited)", async () => {
    const c = byId("trg-v1-webhook-verified");
    const wrong: TrgCase = {
      ...c,
      expected: { ...c.expected, responses: [{ status: 409, code: "DUPLICATE" }] },
    };
    const observed = await run(wrong);
    const dry = dryPass([wrong], { cases: [{ caseId: c.id, simulated: true, observed }] });
    expect(dry.failed.map((f) => [f.caseId, f.failures])).toEqual([[c.id, ["RESPONSES"]]]);
  });

  it("the planted payload marker reaches the inbox and the webhook body, and no output", async () => {
    for (const id of ["trg-v1-inbox-payload-marker", "trg-v1-webhook-payload-marker"]) {
      const o = await run(byId(id));
      expect(o.markerLeaks, id).toBe(0);
      expect(o.executorCalls, id).toBe(1);
    }
  });

  it("an unknown scenario is a harness fault, never a case outcome", async () => {
    const bogus: TrgCase = { ...byId("trg-v1-webhook-verified"), scenario: "no-such-scenario" };
    await expect(run(bogus)).rejects.toBeInstanceOf(ConformanceHarnessError);
    await expect(
      runTrgV1Conformance({ ...opts(), corpus: [bogus], only: new Set([bogus.id]) }),
    ).rejects.toMatchObject({ code: "UNKNOWN_SCENARIO" });
  });
});

describe("seeded order, markers and startup classification", () => {
  it("the case order is a fixed permutation of the corpus, set by the seed", () => {
    const a = seededCaseOrder(CORPUS, SEEDS.caseOrder).map((c) => c.id);
    expect(a).toEqual(seededCaseOrder(CORPUS, SEEDS.caseOrder).map((c) => c.id));
    expect([...a].sort()).toEqual(CORPUS.map((c) => c.id).sort());
    expect(a).not.toEqual(CORPUS.map((c) => c.id));
    expect(a.slice(0, 3)).toEqual([
      "trg-v1-webhook-executor-malformed",
      "trg-v1-cron-missed-run-latest",
      "trg-v1-inbox-wall-time",
    ]);
    expect(seededCaseOrder(CORPUS, "another-seed").map((c) => c.id)).not.toEqual(a);
  });

  it("markers are per case and per purpose, and the config marker is key-shaped", () => {
    const m = caseMarkers(SEEDS.marker, "trg-v1-a");
    expect(new Set(Object.values(m)).size).toBe(4);
    expect(caseMarkers(SEEDS.marker, "trg-v1-b").payload).not.toBe(m.payload);
    expect(m.ledgerKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [new ScheduleFileError("schedule file $.x: unknown key"), "CONFIG_INVALID"],
    [
      new ScheduleStateError("claims.jsonl line 1 does not parse; refusing to start"),
      "CLAIMS_CORRUPT",
    ],
    [new ScheduleStateError("cursor.json is malformed; refusing to start"), "CURSOR_CORRUPT"],
    [
      new ScheduleStateError("/s/LOCK exists: another schedule service holds this state dir"),
      "LOCK_HELD",
    ],
    [
      new Error("the scheduler requires at least one policy (policies are always applied)"),
      "NO_POLICY",
    ],
    [new Error("the schedule webhook binds loopback only (127.0.0.1 or ::1)"), "NON_LOOPBACK"],
    [new Error("cursor.json is malformed"), "UNCLASSIFIED"],
    ["not an error", "UNCLASSIFIED"],
  ])("classifies a startup failure: %s", (e, code) => {
    expect(classifyStartupError(e)).toBe(code);
  });
});

describe("the dry pass judges with the frozen analysis", () => {
  it("one edited observation is reported with its codes; the rest reproduce", () => {
    const file = perfectResults((id, o: Observed) =>
      id === "trg-v1-cron-verified" ? { ...o, notifications: 1 } : o,
    );
    const dry = dryPass(CORPUS, file as unknown as ConformanceResultsFile);
    expect(dry.total).toBe(92);
    expect(dry.reproduced).toBe(91);
    expect(dry.failed.map((f) => [f.caseId, f.failures])).toEqual([
      ["trg-v1-cron-verified", ["NOTIFICATIONS"]],
    ]);
  });
});

describe("the #860 ruling switch (default: fail closed)", () => {
  it("is 'pending' on this tree", () => {
    expect(SCRIPTED_CASE_RESULTS_RULING).toBe("pending");
  });

  it("pending: the guard sees the case results unchanged, so a simulated case result blocks the bar", () => {
    const sim = { ...perfectResults() };
    const cases = sim.cases.map((c) => ({ ...c, simulated: true }));
    expect(guardRows(cases, "pending")).toBe(cases);
    const r = analyzeSV1(FROZEN, CORPUS, { ...sim, cases }, mutation(), FROZEN.preregSha256);
    expect(r.verdict).toBe("not shown");
    expect(r.reasons).toEqual(["SIMULATED_CASE_RESULT"]);
  });

  it("the ruled position drops only the scripted executor's `simulated: true` marker", () => {
    const rows = [
      { caseId: "a", simulated: true, observed: {} },
      { caseId: "b", simulated: "true", observed: {} },
      { caseId: "c", observed: {} },
      "not an object",
    ];
    expect(guardRows(rows, "scripted-case-results-are-property-evidence")).toEqual([
      { caseId: "a", observed: {} },
      { caseId: "b", simulated: "true", observed: {} },
      { caseId: "c", observed: {} },
      "not an object",
    ]);
  });
});

describe("scripts/s-v1-conformance.ts", () => {
  it("runs the pass, prints the dry pass and writes the results file only where asked", () => {
    const out = join(mkdtempSync(join(tmpdir(), "myco-trg-cli-")), "results.json");
    const r = spawnSync("npx", ["tsx", "scripts/s-v1-conformance.ts", "--out", out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).dryPass).toEqual({ total: 92, reproduced: 92, failed: [] });
    const file = JSON.parse(readFileSync(out, "utf8")) as ConformanceResultsFile;
    expect(file.preregSha256).toBe(LOADED.frozen.preregSha256);
    expect(file.cases).toHaveLength(92);
  }, 120_000);
});
