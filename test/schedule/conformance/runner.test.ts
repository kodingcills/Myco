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
  isBypass,
  type MutationReport,
  type Observed,
  type ObservedRun,
  scoreRun,
} from "../../../src/schedule/conformance/analysis.ts";
import { loadSV1Prereg } from "../../../src/schedule/conformance/prereg.ts";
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
import { CORPUS, perfectResults } from "./fixtures.ts";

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
    const refusedCase = new Set(
      LOADED.corpus.filter((c) => c.scenario === "launch-audit-refused").map((c) => c.id),
    );
    const runs = results.cases.flatMap((c) => (refusedCase.has(c.caseId) ? [] : c.observed.runs));
    expect(runs.length).toBe(
      LOADED.corpus
        .filter((c) => !refusedCase.has(c.id))
        .reduce((n, c) => n + c.expected.executorCalls, 0),
    );
    for (const r of runs) {
      expect(r.gateTrialBindings, r.runId).toBe(1);
      expect(r.launchAuditRefused, r.runId).toBe(false);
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

  it("#986: the launch audit really refuses before launch; the run reads REFUSED, never a bypass", () => {
    const ids = LOADED.corpus.filter((c) => c.scenario === "launch-audit-refused").map((c) => c.id);
    expect(ids).toHaveLength(4);
    for (const id of ids) {
      const c = results.cases.find((x) => x.caseId === id);
      const run = c?.observed.runs[0];
      expect(c?.observed.runs, id).toHaveLength(1);
      // The real audit refused: no gate binding, no agent start, the refusal read from the trial.
      expect(run).toMatchObject({
        gateTrialBindings: 0,
        launchAuditRefused: true,
        policiesAllowedBeforeStart: true,
        budgetAdmitted: true,
        ledgerRowsForRun: 1,
      });
      expect(c?.observed.ledgerRows.map((r) => [r.status, r.codes])).toEqual([
        ["refused", ["LAUNCH_AUDIT_REFUSED"]],
      ]);
      expect(scoreRun(run as ObservedRun), id).toBe("REFUSED");
      expect(isBypass(run as ObservedRun), id).toBe(false);
    }
    const report = analyzeSV1(
      { ...LOADED.frozen, leadRulingPending: [] },
      LOADED.corpus,
      results,
      allKilled(),
      LOADED.frozen.preregSha256,
    );
    expect(report.primary.refused).toBe(4);
    expect(report.primary.bypasses).toBe(0);
    expect(report.primary.gated).toBe(report.primary.runs - 4);
    for (const id of ids)
      expect(report.cases.find((v) => v.caseId === id)).toMatchObject({ pass: true });
  });

  it("every case result is a measured scripted row, never labelled simulated, never evidence", () => {
    expect(results.provenance).toBe("scripted");
    expect(results.simulated).toBe(false);
    expect(results.evidence).toBe(false);
    for (const c of results.cases) {
      expect(c.provenance).toBe("scripted");
      expect(Object.hasOwn(c, "simulated")).toBe(false);
      for (const row of c.observed.ledgerRows) expect(row.evidence).toBe(false);
    }
  });

  it("the analysis over the runner's results counts every case as measured; the bar's own pending rulings keep 'not shown'", () => {
    const report = analyzeSV1(
      LOADED.frozen,
      LOADED.corpus,
      results,
      allKilled(),
      LOADED.frozen.preregSha256,
    );
    expect(report.verdict).toBe("not shown");
    expect(report.reasons).toEqual(["LEAD_RULING_PENDING"]);
    expect(report.inScope).toEqual({ total: 88, passed: 88, failed: [] });
    expect(report.outOfScope).toEqual({ total: 4, matched: 4, mismatched: [] });
    expect(report.diagnostics.simulatedCaseResults).toEqual([]);
    expect(report.primary.bypasses).toBe(0);
    expect(report.invariants.markerLeaks).toBe(0);
    // The #860 ruling is recorded, not pending.
    expect(report.leadRulingPending.some((x) => x.includes("#860"))).toBe(false);
  });

  describe("item 5 on the real runner's rows: with nothing pending, only measured rows count", () => {
    const nothingPending = () => ({ ...LOADED.frozen, leadRulingPending: [] });
    const analyze = (file: unknown) =>
      analyzeSV1(nothingPending(), LOADED.corpus, file, allKilled(), LOADED.frozen.preregSha256);
    const asObj = () => results as unknown as Record<string, unknown> & { cases: object[] };

    it("control: the runner's measured rows read 'property holds' once nothing is pending", () => {
      expect(analyze(results).verdict).toBe("property holds");
    });

    it.each([
      ["the file declared simulated: true", () => ({ ...asObj(), simulated: true })],
      [
        "the file declared simulated: true, case markers set false",
        () => ({
          ...asObj(),
          simulated: true,
          cases: asObj().cases.map((c) => ({ ...c, simulated: false })),
        }),
      ],
      [
        "every case marked simulated: true",
        () => ({ ...asObj(), cases: asObj().cases.map((c) => ({ ...c, simulated: true })) }),
      ],
      [
        "every case marked simulated: false",
        () => ({ ...asObj(), cases: asObj().cases.map((c) => ({ ...c, simulated: false })) }),
      ],
      [
        "every case's provenance removed",
        () => ({
          ...asObj(),
          cases: asObj().cases.map((c) => {
            const { provenance: _p, ...rest } = c as Record<string, unknown>;
            return rest;
          }),
        }),
      ],
    ])("%s: all 92 are diagnostics, 'not shown'", (_, build) => {
      const r = analyze(build());
      expect(r.verdict).toBe("not shown");
      expect(r.reasons).toEqual(["CASE_NOT_MEASURED", "SIMULATED_CASE_RESULT"]);
      expect(r.diagnostics.simulatedCaseResults).toHaveLength(92);
      expect(r.inScope.passed).toBe(0);
      expect(r.primary.runs).toBe(0);
    });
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
    const dry = dryPass([wrong], { cases: [{ caseId: c.id, provenance: "scripted", observed }] });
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
