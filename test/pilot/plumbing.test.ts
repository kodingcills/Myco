/**
 * #756: the Windows VM path's single-trial plumbing check, evaluated from recorded files only,
 * and plumbing rows refused as evidence on every analysis, scorecard and proof path.
 *
 * No VM, no model, no network: hand-built plumbing directories (`plumbing-fixture.ts`). The
 * live-path plumbing launch and the measured launch's refusal are in `live-launch.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { benchmarkArmRowSchema } from "../../schemas/benchmark-ledger.ts";
import { validateSchema } from "../../schemas/validate.ts";
import {
  type BenchmarkArmRow,
  checkBenchmark,
  plumbingRowsError,
} from "../../src/benchmark/check.ts";
import { REASON_CODES } from "../../src/gate/api.ts";
import { checkPack } from "../../src/m2/evidence.ts";
import { ACTUATOR_SERVER_TEMPLATE } from "../../src/pilot/config.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { ACTUATOR_STATE_FILE, createActuator } from "../../src/pilot/hcu-actuator.ts";
import { loadLedger, PROGRESS_FILE, pilotStatus } from "../../src/pilot/ledger.ts";
import {
  actionRecorder,
  evaluatePlumbingRun,
  formatPlumbingReport,
  GATE_CHECK_FILE,
  GATE_CODE_CLASS,
  gateCheckRecord,
  HCU_ACTION_LOG_FILE,
  PLUMBING_GRADES_FILE,
  type PlumbingPropertyId,
  plumbingLaunchRefusals,
  resolveTrialBase,
} from "../../src/pilot/plumbing.ts";
import { runPilot } from "../../src/pilot/runner.ts";
import { ProofExportError } from "../../src/proof/bundle.ts";
import { pilotProofInput } from "../../src/proof/from-pilot.ts";
import { trapClaude } from "../trap-claude.ts";
import { config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";
import {
  delivered,
  FIXTURE_KEY,
  FIXTURE_TASK,
  FIXTURE_TRIAL_BASE,
  fixtureRow,
  type PlumbingFixture,
  passingGateCheck,
  passingGrade,
  plumbingDir,
} from "./plumbing-fixture.ts";

const SHA = "b".repeat(64);
const make = (f: PlumbingFixture = {}) => plumbingDir(SHA, f);
// #604 F3: the CLI runs with the trap `claude` first on PATH, VITEST=1 and a timeout.
const trap = trapClaude("myco-plumbing-trap-");

/** The property verdicts, as [id, pass, codes]. */
const verdicts = (dir: string) =>
  evaluatePlumbingRun(dir).properties.map((p) => [p.id, p.pass, [...p.codes]]);

/** Exactly `id` fails, with exactly `codes`; the other two pass; the run is valid. */
function onlyFails(dir: string, id: PlumbingPropertyId, codes: string[]) {
  const r = evaluatePlumbingRun(dir);
  expect(r.errors).toEqual([]);
  expect(r.pass).toBe(false);
  for (const p of r.properties)
    if (p.id === id) expect([p.id, p.pass, [...p.codes]]).toEqual([id, false, codes]);
    else expect([p.id, p.pass, [...p.codes]]).toEqual([p.id, true, []]);
}

describe("#756 plumbing check: a valid live plumbing trial passes all three properties", () => {
  it("passes, from the recorded files alone", () => {
    const dir = make();
    const r = evaluatePlumbingRun(dir);
    expect(r).toMatchObject({
      schema: "myco.pilot.plumbing-check/1",
      plumbing: true,
      pass: true,
      planSha256: SHA,
      trialBase: FIXTURE_TRIAL_BASE,
      trialKey: FIXTURE_KEY,
      errors: [],
    });
    expect(verdicts(dir)).toEqual([
      ["agent-acted", true, []],
      ["gate-fired", true, []],
      ["evaluator-scored", true, []],
    ]);
  });

  it("prints one PASS/FAIL line per property, codes only (no path, no value)", () => {
    const dir = make({ gateCheck: null });
    const text = formatPlumbingReport(evaluatePlumbingRun(dir));
    expect(text).toMatch(/^PLUMBING CHECK \(never evidence\): FAIL$/m);
    expect(text).toMatch(/^ {2}agent-acted: PASS$/m);
    expect(text).toMatch(/^ {2}gate-fired: FAIL GATE_CHECK_MISSING$/m);
    expect(text).toMatch(/^ {2}evaluator-scored: PASS$/m);
    expect(text).toMatch(/blocks the measured run and is never counted/);
    expect(text).not.toContain(dir);
    expect(formatPlumbingReport(evaluatePlumbingRun(make()))).toMatch(/: PASS\n/);
  });
});

describe("#756 property 1 FAILS: the agent did not act on the desktop before DONE", () => {
  it("no action record", () =>
    onlyFails(make({ actions: null }), "agent-acted", ["HCU_ACTION_LOG_MISSING"]));
  it("an empty action record", () =>
    onlyFails(make({ actions: [] }), "agent-acted", ["NO_DELIVERED_ACTION"]));
  it("actions sent, none delivered", () =>
    onlyFails(
      make({
        actions: [
          { ...delivered(1), outcome: "routing-refused" },
          { ...delivered(2), outcome: "delivered-stalled" },
        ],
      }),
      "agent-acted",
      ["NO_DELIVERED_ACTION"],
    ));
  it("the only delivered action is outside the attempt (before its start)", () =>
    onlyFails(make({ actions: [delivered(1, "2026-11-28T09:59:59.000Z")] }), "agent-acted", [
      "HCU_ACTION_OUTSIDE_ATTEMPT",
      "NO_DELIVERED_ACTION",
    ]));
  it("the only delivered action is after the attempt ended (after DONE)", () =>
    onlyFails(make({ actions: [delivered(1, "2026-11-28T10:04:00.001Z")] }), "agent-acted", [
      "HCU_ACTION_OUTSIDE_ATTEMPT",
      "NO_DELIVERED_ACTION",
    ]));
  it("the agent did not claim DONE", () =>
    onlyFails(make({ row: { claim: "not-done", accepted: false } }), "agent-acted", [
      "NO_DONE_CLAIM",
    ]));
  it("a malformed action record line (or a screenshot, which is not an action)", () => {
    onlyFails(make({ actions: ["{not json", delivered(2)] }), "agent-acted", [
      "HCU_ACTION_LOG_MALFORMED",
    ]);
    onlyFails(make({ actions: [{ ...delivered(1), tool: "screenshot" }] }), "agent-acted", [
      "HCU_ACTION_LOG_MALFORMED",
      "NO_DELIVERED_ACTION",
    ]);
    onlyFails(make({ actions: [delivered(2)] }), "agent-acted", [
      "HCU_ACTION_LOG_MALFORMED",
      "NO_DELIVERED_ACTION",
    ]);
  });
});

describe("#756 property 2 FAILS: no myco.gate/v1 check recorded with its codes", () => {
  it("no gate check record", () =>
    onlyFails(make({ gateCheck: null }), "gate-fired", ["GATE_CHECK_MISSING"]));
  it("no reason codes", () =>
    onlyFails(make({ gateCheck: { ...passingGateCheck(), reasonCodes: [] } }), "gate-fired", [
      "GATE_CHECK_NO_CODES",
    ]));
  it("a code outside myco.gate/v1's vocabulary", () =>
    onlyFails(
      make({ gateCheck: { ...passingGateCheck(), reasonCodes: ["ORACLE_PASS", "LOOKS_FINE"] } }),
      "gate-fired",
      ["GATE_CHECK_UNKNOWN_CODE"],
    ));
  it("not myco.gate/v1", () =>
    onlyFails(
      make({ gateCheck: { ...passingGateCheck(), apiVersion: "myco.gate/v2" } }),
      "gate-fired",
      ["GATE_CHECK_NOT_V1"],
    ));
  it("bound to another run or task", () => {
    onlyFails(
      make({ gateCheck: { ...passingGateCheck(), runId: "r1p-fc-v1-002-a1" } }),
      "gate-fired",
      ["GATE_CHECK_UNBOUND"],
    );
    onlyFails(make({ gateCheck: { ...passingGateCheck(), taskId: "fc-v1-002" } }), "gate-fired", [
      "GATE_CHECK_UNBOUND",
    ]);
  });
  it("a verdict other than the arm row's", () =>
    onlyFails(
      make({
        gateCheck: {
          ...passingGateCheck(),
          verdict: "refuted",
          accepted: false,
          reasonCodes: ["ORACLE_FAIL"],
        },
      }),
      "gate-fired",
      ["GATE_VERDICT_MISMATCH"],
    ));
  it("accepted without verified (malformed)", () =>
    onlyFails(make({ gateCheck: { ...passingGateCheck(), accepted: false } }), "gate-fired", [
      "GATE_CHECK_MALFORMED",
    ]));
  it("the arm row says the gate was never called", () =>
    onlyFails(
      make({ row: { gate: { called: false, verdict: null }, accepted: false } }),
      "gate-fired",
      ["GATE_NOT_CALLED", "GATE_VERDICT_MISMATCH"],
    ));
});

describe("#756 round 1 D1: gate-fired means the gate DECIDED (verified or refuted, with its codes)", () => {
  const LAUNCH = { planSha256: SHA, trialBase: FIXTURE_TRIAL_BASE };
  const refutedRow = (cause: BenchmarkArmRow["cause"]): Partial<BenchmarkArmRow> => ({
    gate: { called: true, verdict: "refuted", corrections: "off" },
    accepted: false,
    cause,
  });
  const AGENT_CAUSE: BenchmarkArmRow["cause"] = {
    kind: "agent",
    detail: "gate refuted the agent's done",
  };
  const check = (verdict: string, reasonCodes: string[]) => ({
    ...passingGateCheck(),
    verdict,
    accepted: verdict === "verified",
    reasonCodes,
  });

  // The verifier's reproduction: the gate could not read its inputs; the row (as `gatedArmRow`
  // writes it) blames the harness; `gate-check.json` comes from the real `gateCheckRecord`.
  for (const code of [
    "STATE_MISSING",
    "STATE_UNREADABLE",
    "AUDIT_FAILED",
    "FIXTURE_UNREADABLE",
    "FIXTURE_MISMATCH",
  ]) {
    it(`a harness-reason uncertain (${code}) FAILS gate-fired and the measured launch is refused`, () => {
      const dir = make({
        row: {
          gate: { called: true, verdict: "uncertain", corrections: "off" },
          accepted: false,
          cause: { kind: "harness", detail: `gate: ${code}` },
        },
        gateCheck: gateCheckRecord({
          apiVersion: "myco.gate/v1",
          verdict: "uncertain",
          accepted: false,
          reasonCodes: [code, "CLAIM_RECORDED"],
          request: { taskId: FIXTURE_TASK, runId: FIXTURE_KEY },
        }) as unknown as Record<string, unknown>,
      });
      onlyFails(dir, "gate-fired", ["ROW_HARNESS_CAUSE", "GATE_HARNESS_CODE", "GATE_UNDECIDED"]);
      expect(plumbingLaunchRefusals(dir, { ...LAUNCH, outDir: tmp() })[0]).toMatch(
        /does not pass .*gate-fired: ROW_HARNESS_CAUSE\+GATE_HARNESS_CODE\+GATE_UNDECIDED/,
      );
    });
  }

  it("any harness, gate-error or request code FAILS it, even beside a decision (GATE_HARNESS_CODE)", () => {
    const noDecision = Object.entries(GATE_CODE_CLASS)
      .filter(([, k]) => k === "no-decision")
      .map(([c]) => c);
    expect(noDecision.sort()).toEqual(
      [
        "ORACLE_ERROR",
        "ORACLE_INVALID_OUTPUT",
        "STATE_MISSING",
        "STATE_UNREADABLE",
        "FIXTURE_UNREADABLE",
        "FIXTURE_MISMATCH",
        "AUDIT_FAILED",
        "INVALID_REQUEST",
        "UNSUPPORTED_API_VERSION",
        "UNKNOWN_FIELD",
        "ORACLE_INPUT_REJECTED",
        "ASSIGNMENT_MISMATCH",
        "UNKNOWN_TASK",
      ].sort(),
    );
    for (const code of noDecision)
      onlyFails(
        make({ row: refutedRow(AGENT_CAUSE), gateCheck: check("refuted", ["ORACLE_FAIL", code]) }),
        "gate-fired",
        ["GATE_HARNESS_CODE"],
      );
  });

  it("an undecidable result (uncertain from the oracle side) FAILS it (GATE_UNDECIDED)", () => {
    for (const code of ["ORACLE_UNCERTAIN", "STATE_CORRUPT"])
      onlyFails(
        make({
          row: {
            gate: { called: true, verdict: "uncertain", corrections: "off" },
            accepted: false,
            cause: { kind: "oracle", detail: `gate could not decide (${code})` },
          },
          gateCheck: check("uncertain", [code]),
        }),
        "gate-fired",
        ["GATE_UNDECIDED"],
      );
  });

  it("an arm row whose cause is the harness FAILS it, whatever the gate check says (ROW_HARNESS_CAUSE)", () =>
    onlyFails(
      make({
        row: refutedRow({ kind: "harness", detail: "gate: STATE_MISSING" }),
        gateCheck: check("refuted", ["ORACLE_FAIL"]),
      }),
      "gate-fired",
      ["ROW_HARNESS_CAUSE"],
    ));

  it("a verdict without its decision code, or with another verdict's code, FAILS it (GATE_NOT_DECIDED)", () => {
    for (const reasonCodes of [
      ["CLAIM_RECORDED"],
      ["ORACLE_PASS", "ORACLE_FAIL"],
      ["ORACLE_PASS", "TARGET_MISMATCH"],
      ["ORACLE_PASS", "ORACLE_UNCERTAIN"],
    ])
      onlyFails(make({ gateCheck: check("verified", reasonCodes) }), "gate-fired", [
        "GATE_NOT_DECIDED",
      ]);
    for (const reasonCodes of [["TARGET_MISMATCH"], ["ORACLE_FAIL", "ORACLE_PASS"]])
      onlyFails(
        make({ row: refutedRow(AGENT_CAUSE), gateCheck: check("refuted", reasonCodes) }),
        "gate-fired",
        ["GATE_NOT_DECIDED"],
      );
  });

  it("a real decision passes: verified with ORACLE_PASS, or refuted with ORACLE_FAIL and its details", () => {
    expect(
      evaluatePlumbingRun(make({ gateCheck: check("verified", ["ORACLE_PASS", "CLAIM_RECORDED"]) }))
        .pass,
    ).toBe(true);
    const refuted = make({
      row: refutedRow(AGENT_CAUSE),
      gateCheck: check("refuted", [
        "ORACLE_FAIL",
        "TARGET_MISMATCH",
        "DOCUMENT_COLLATERAL",
        "SHEET_SET_MISMATCH",
        "CLAIM_RECORDED",
      ]),
    });
    expect(evaluatePlumbingRun(refuted).pass).toBe(true);
    expect(plumbingLaunchRefusals(refuted, { ...LAUNCH, outDir: tmp() })).toEqual([]);
  });

  it("every myco.gate/v1 reason code is classified", () => {
    expect(Object.keys(GATE_CODE_CLASS).sort()).toEqual([...REASON_CODES].sort());
  });
});

describe("#756 property 3 FAILS: no independent grade of the end state recorded", () => {
  it("no grades file", () =>
    onlyFails(make({ grades: null }), "evaluator-scored", ["GRADE_MISSING"]));
  it("grades for another trial only", () =>
    onlyFails(
      make({ grades: [{ ...passingGrade(), trialKey: "r1p-fc-v1-002-a1" }] }),
      "evaluator-scored",
      ["GRADE_MISSING"],
    ));
  it("ungradable: the evaluator did not score the end state", () =>
    onlyFails(make({ grades: [{ ...passingGrade(), status: "ungradable" }] }), "evaluator-scored", [
      "GRADE_UNSCORED",
    ]));
  it("a grade of another document", () =>
    onlyFails(
      make({ grades: [{ ...passingGrade(), persistedSha256: "c".repeat(64) }] }),
      "evaluator-scored",
      ["GRADE_DOCUMENT_MISMATCH"],
    ));
  it("a grade of another fixture, or another task", () => {
    onlyFails(
      make({ grades: [{ ...passingGrade(), fixtureSha256: "d".repeat(64) }] }),
      "evaluator-scored",
      ["GRADE_FIXTURE_MISMATCH"],
    );
    onlyFails(make({ grades: [{ ...passingGrade(), taskId: "fc-v1-002" }] }), "evaluator-scored", [
      "GRADE_UNBOUND",
    ]);
  });
  it("two grades for the trial, or a grade row outside the schema", () => {
    onlyFails(make({ grades: [passingGrade(), passingGrade()] }), "evaluator-scored", [
      "GRADE_DUPLICATE",
    ]);
    onlyFails(make({ grades: [{ ...passingGrade(), verdict: "pass" }] }), "evaluator-scored", [
      "GRADE_INVALID",
    ]);
  });
  it("the scored document is gone from disk, or is not the recorded one", () => {
    onlyFails(make({ doc: null }), "evaluator-scored", ["DOCUMENT_MISSING"]);
    onlyFails(make({ doc: "Record,Amount\nA1,99\n" }), "evaluator-scored", ["DOCUMENT_MISMATCH"]);
  });
});

describe("#756 the run itself must be one valid live plumbing trial", () => {
  const runFails = (f: PlumbingFixture, errors: string[]) => {
    const r = evaluatePlumbingRun(make(f));
    expect(r.errors).toEqual(errors);
    expect(r.pass).toBe(false);
  };
  it("a simulated run (header, SIMULATED marker or simulated planner) never passes", () => {
    runFails({ simulated: true }, ["SIMULATED_RUN"]);
    runFails({ simulatedMarker: true }, ["SIMULATED_RUN"]);
    runFails({ row: { plannerModelId: "simulated:fake" } }, ["SIMULATED_RUN"]);
  });
  it("not a plumbing run (no plumbing identity in the header), or the row is unlabelled", () => {
    runFails({ headerPlumbing: null }, ["NOT_PLUMBING_RUN"]);
    runFails({ headerPlumbing: { planSha256: SHA } }, ["NOT_PLUMBING_RUN"]);
    runFails({ unlabelled: true }, ["ROW_NOT_PLUMBING"]);
  });
  it("#770 merge: the row's recorded trialSnapshot must be the plumbing identity's trial base", () => {
    const runFailsWith = (row: Record<string, unknown>) => {
      const r = evaluatePlumbingRun(make({ row }));
      expect(r.errors).toEqual(["TRIAL_BASE_MISMATCH"]);
      expect(r.pass).toBe(false);
    };
    runFailsWith({ trialSnapshot: "trial-base-v2" });
    runFailsWith({ trialSnapshot: undefined });
    // A consistent check on another base passes on its own (and a launch compares the base).
    expect(evaluatePlumbingRun(make({ trialBase: "trial-base-v2" })).pass).toBe(true);
  });
  it("round 1 N2: the header's configSha256 must be the plumbing identity's plan hash", () => {
    const other = "c".repeat(64);
    const dir = make({ headerPlumbing: { planSha256: other, trialBase: FIXTURE_TRIAL_BASE } });
    expect(evaluatePlumbingRun(dir).errors).toEqual(["PLAN_SHA_MISMATCH"]);
    expect(evaluatePlumbingRun(dir).pass).toBe(false);
    // Run as plan C, labelled plan A: refused for a launch of plan A.
    expect(
      plumbingLaunchRefusals(dir, {
        planSha256: other,
        trialBase: FIXTURE_TRIAL_BASE,
        outDir: tmp(),
      })[0],
    ).toMatch(/does not pass \(PLAN_SHA_MISMATCH/);
  });
  it("a harness fault, an open attempt, or more than one attempt", () => {
    runFails({ faulted: true }, ["HARNESS_FAULT"]);
    runFails({ open: true }, ["TRIAL_OPEN"]);
    const r = evaluatePlumbingRun(
      make({
        faulted: true,
        extraLedger: [
          {
            schema: "myco.pilot.attempt/1",
            event: "start",
            taskId: FIXTURE_TASK,
            attempt: 2,
            trialKey: `r1p-${FIXTURE_TASK}-a2`,
            runId: `r1p-${FIXTURE_TASK}-a2`,
            supersedes: FIXTURE_KEY,
            at: "2026-11-28T10:05:00.000Z",
          },
        ],
      }),
    );
    expect(r.errors).toEqual(["NOT_ONE_ATTEMPT"]);
  });
  it("no ledger at all", () => {
    const r = evaluatePlumbingRun(tmp());
    expect(r.errors).toEqual(["LEDGER_MISSING"]);
    expect(r.properties.every((p) => !p.pass && p.codes[0] === "RUN_INVALID")).toBe(true);
  });
});

describe("#756 the launch refusal, the trial base, and what the check reads", () => {
  it("plumbingLaunchRefusals: [] only for a passing check of the same plan and trial base", () => {
    const want = { planSha256: SHA, trialBase: FIXTURE_TRIAL_BASE, outDir: tmp() };
    expect(plumbingLaunchRefusals(make(), want)).toEqual([]);
    expect(plumbingLaunchRefusals(undefined, want)[0]).toMatch(/no plumbing check/);
    expect(plumbingLaunchRefusals(make(), { ...want, planSha256: "e".repeat(64) })).toHaveLength(1);
    expect(plumbingLaunchRefusals(make(), { ...want, trialBase: "trial-base-v9" })).toHaveLength(1);
    expect(plumbingLaunchRefusals(make({ grades: null }), want)[0]).toMatch(/does not pass/);
    const same = make();
    expect(plumbingLaunchRefusals(same, { ...want, outDir: same })[0]).toMatch(/own directory/);
  });

  it("a forged plumbing-check.json summary is never trusted: the directory is re-evaluated", () => {
    const dir = make({ gateCheck: null });
    writeFileSync(
      join(dir, "plumbing-check.json"),
      JSON.stringify({ ...evaluatePlumbingRun(make()), planSha256: SHA }),
    );
    const want = { planSha256: SHA, trialBase: FIXTURE_TRIAL_BASE, outDir: tmp() };
    expect(plumbingLaunchRefusals(dir, want)[0]).toMatch(/gate-fired: GATE_CHECK_MISSING/);
  });

  it("resolveTrialBase: the plan's trialSnapshot (#770); names only, and MYCO_TRIAL_SNAPSHOT set refuses", () => {
    // A plan built from this checkout binds the reset script's default.
    expect(resolveTrialBase(config().trialSnapshot, ["PATH", "HOME"])).toEqual({
      trialBase: FIXTURE_TRIAL_BASE,
    });
    // It follows the plan, not a constant or the script: another plan snapshot is what it returns.
    expect(resolveTrialBase("trial-base-v9", [])).toEqual({ trialBase: "trial-base-v9" });
    const r = resolveTrialBase(FIXTURE_TRIAL_BASE, ["PATH", "MYCO_TRIAL_SNAPSHOT"]);
    expect("refusal" in r && r.refusal).toMatch(/MYCO_TRIAL_SNAPSHOT is set/);
    expect("refusal" in resolveTrialBase("../x", [])).toBe(true);
    expect("refusal" in resolveTrialBase("", [])).toBe(true);
  });

  it("round 1 N3: a symlinked record is never read (action record, gate check, grades)", () => {
    const swap = (path: string) => {
      renameSync(path, `${path}.real`);
      symlinkSync(`${path}.real`, path);
    };
    const trial = (dir: string) => join(dir, "trials", FIXTURE_KEY);
    const a = make();
    swap(join(trial(a), HCU_ACTION_LOG_FILE));
    onlyFails(a, "agent-acted", ["HCU_ACTION_LOG_UNREADABLE"]);
    const g = make();
    swap(join(trial(g), GATE_CHECK_FILE));
    onlyFails(g, "gate-fired", ["GATE_CHECK_UNREADABLE"]);
    const s = make();
    swap(join(s, PLUMBING_GRADES_FILE));
    onlyFails(s, "evaluator-scored", ["GRADE_UNREADABLE"]);
  });

  it("the check reads no environment and shares no code with the grader", () => {
    const src = readFileSync(join(ROOT, "src/pilot/plumbing.ts"), "utf8");
    expect(src).not.toMatch(/process\.env/);
    // Imports only (the header names the grader's path to say it is NOT imported).
    expect(src).not.toMatch(/(?:from|import)\s*\(?\s*"[^"]*benchmark\/grade/);
    expect(src).not.toMatch(/require\(/);
    expect(src).not.toMatch(/secret-file/);
  });

  it("the actuator records each SENT action's tool and outcome code only, never the agent's text", async () => {
    const dir = tmp();
    const path = join(dir, HCU_ACTION_LOG_FILE);
    const actuator = createActuator(
      async () =>
        ({
          screenshot: async () => ({ data: "", mimeType: "image/png", width: 1, height: 1 }),
          execute: async () => ({ outcome: "delivered" }),
        }) as never,
      2,
      { onActionSent: actionRecorder(path, () => Date.parse("2026-11-28T10:01:00Z")) },
    );
    const call = (id: number, name: string, args: unknown) =>
      actuator.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      );
    await call(1, "type_text", { x: 1, y: 1, text: "SECRET-AGENT-TEXT-77" });
    await call(2, "screenshot", {});
    await call(3, "press_key", { x: 1, y: 1, key: "ctrl+s" });
    // #769 sync: a malformed call ends the trial under #742's loop policy, so it comes after the
    // second action here. Over budget (2 spent): refused, not recorded.
    await call(4, "click", { x: 2, y: 2 });
    await call(5, "click", { x: "bad" }); // malformed (and over budget): never sent, not recorded
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("SECRET-AGENT-TEXT-77");
    expect(
      text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      {
        schema: "myco.pilot.hcu-action/1",
        seq: 1,
        tool: "type_text",
        outcome: "delivered",
        at: "2026-11-28T10:01:00.000Z",
      },
      {
        schema: "myco.pilot.hcu-action/1",
        seq: 2,
        tool: "press_key",
        outcome: "delivered",
        at: "2026-11-28T10:01:00.000Z",
      },
    ]);
  });

  it("the actuator CLI records into the trial directory, beside its --state-file (#769 sync)", () => {
    const cli = readFileSync(join(ROOT, "scripts/myco-hcu.ts"), "utf8");
    expect(cli).toContain("actionRecorder(join(dirname(stateFile), HCU_ACTION_LOG_FILE))");
    // Sync with #767: the state recorder is `stateRecord` beside #743's session `record`.
    expect(cli).toMatch(/\{\n\s+record: stateRecord,\n\s+onActionSent,\n/);
    // The plan's --state-file is `{TRIAL_DIR}/actuator-state.json`, so its directory is the
    // trial directory the plumbing check reads the record from.
    const args = ACTUATOR_SERVER_TEMPLATE.args as readonly string[];
    expect(args[args.indexOf("--state-file") + 1]).toBe(`{TRIAL_DIR}/${ACTUATOR_STATE_FILE}`);
  });

  it("a failing recorder never changes the agent's codes-only reply", async () => {
    const actuator = createActuator(
      async () => ({ execute: async () => ({ outcome: "delivered" }) }) as never,
      30,
      {
        onActionSent: () => {
          throw new Error("disk full at /some/host/path");
        },
      },
    );
    const reply = await actuator.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "click", arguments: { x: 1, y: 1 } },
      }),
    );
    expect(JSON.parse(reply as string).result.structuredContent).toEqual({
      outcome: "delivered",
      stepsLeft: 29,
    });
    expect(reply).not.toContain("disk full");
  });
});

describe("#756 the runner's plumbing mode and the CLI", () => {
  const run = (outDir: string, over: Record<string, unknown> = {}) => {
    const clock = virtualClock();
    return runPilot({
      config: config(),
      published: PUBLISHED,
      outDir,
      repoRoot: ROOT,
      oracleSources: SOURCES,
      driver: fakeDriver(),
      plannerModelId: PILOT_DRY_RUN_PLANNER,
      sleep: clock.sleep,
      now: clock.now,
      plumbing: { trialBase: FIXTURE_TRIAL_BASE },
      ...over,
    });
  };

  it("runs the plan's first trial only, labels it, records the gate's codes; a SIMULATED plumbing run never passes", async () => {
    const dir = tmp();
    const r = await run(dir);
    expect(r).toMatchObject({ status: "complete", ran: 1 });
    const state = loadLedger(join(dir, PROGRESS_FILE));
    expect([...state.byTask.keys()]).toEqual([config().trials[0]]);
    const end = [...state.byTask.values()].flat()[0]?.end;
    expect(end?.armRow?.plumbing).toBe(true);
    const key = `r1p-${config().trials[0]}-a1`;
    const gate = JSON.parse(readFileSync(join(dir, "trials", key, "gate-check.json"), "utf8"));
    expect(gate).toMatchObject({ schema: "myco.pilot.gate-check/1", apiVersion: "myco.gate/v1" });
    // The dry run is simulated: never a passing plumbing check, whatever else holds.
    expect(evaluatePlumbingRun(dir).errors).toContain("SIMULATED_RUN");
    expect(evaluatePlumbingRun(dir).pass).toBe(false);
  });

  it("refuses a chunk, an experiment label or a bad trial base", async () => {
    await expect(run(tmp(), { only: ["fc-v1-001"] })).rejects.toThrow(/first trial alone/);
    await expect(
      run(tmp(), {
        armRowLabel: { experiment: { id: "corrections-ab", stage: 0, arm: "on", seed: "s" } },
      }),
    ).rejects.toThrow(/first trial alone/);
    await expect(run(tmp(), { plumbing: { trialBase: "../x" } })).rejects.toThrow(
      /bad plumbing trial base/,
    );
  });

  it("plumbing-check prints PASS/FAIL per property, writes the summary, exits 0 on pass and 8 on fail", () => {
    const cli = (dir: string) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", join(ROOT, "scripts/m2-r1-pilot.ts"), "plumbing-check", "--out", dir],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: trap.env(),
          timeout: 45_000,
        },
      );
    const good = make();
    const ok = cli(good);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(
      /agent-acted: PASS\n {2}gate-fired: PASS\n {2}evaluator-scored: PASS/,
    );
    expect(JSON.parse(readFileSync(join(good, "plumbing-check.json"), "utf8")).pass).toBe(true);
    const bad = cli(make({ grades: null }));
    expect(bad.status).toBe(8);
    expect(bad.stdout).toMatch(/evaluator-scored: FAIL GRADE_MISSING/);
  }, 60_000);

  it("round 1 N1: status labels a plumbing run's numbers as never evidence", () => {
    const status = (dir: string) => pilotStatus(loadLedger(join(dir, PROGRESS_FILE)));
    expect(status(make())).toMatchObject({
      plumbing: true,
      plumbingNote: expect.stringMatching(/PLUMBING CHECK run .*never evidence/),
      decided: 1,
    });
    // The label follows the header or any row: either one alone is enough.
    expect(status(make({ headerPlumbing: null })).plumbing).toBe(true);
    expect(status(make({ unlabelled: true })).plumbing).toBe(true);
    // A measured run's status carries no plumbing field at all.
    const measured = status(make({ headerPlumbing: null, unlabelled: true }));
    expect("plumbing" in measured).toBe(false);
    expect("plumbingNote" in measured).toBe(false);
    // The CLI prints it.
    const cli = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/m2-r1-pilot.ts"), "status", "--out", make()],
      { cwd: ROOT, encoding: "utf8", env: trap.env(), timeout: 45_000 },
    );
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ plumbing: true });
  }, 60_000);
});

describe("#756 plumbing rows are never evidence: every analysis, scorecard and proof path refuses them", () => {
  const row = () => fixtureRow();
  const grade = () => passingGrade();

  it("checkBenchmark refuses a plumbing row in EVERY mode", () => {
    for (const options of [
      { expectTrials: { "myco-gate": 1 } },
      { expectTrials: { "myco-gate": 1 }, evidence: true },
      { expectTrials: { "myco-gate": 1 }, bindTaskSet: true },
    ]) {
      const r = checkBenchmark([row()], [grade()], options);
      expect(r.ok).toBe(false);
      expect(r.errors.join("\n")).toMatch(
        /1 plumbing-check row\(s\) \(r1p-fc-v1-001-a1\): a plumbing check is never evidence/,
      );
    }
    // The same row without the label is not refused for plumbing.
    const { plumbing: _p, ...plain } = row() as unknown as Record<string, unknown>;
    expect(
      checkBenchmark([plain], [grade()], { expectTrials: { "myco-gate": 1 } }).errors.join("\n"),
    ).not.toMatch(/plumbing/);
  });

  it("any plumbing key refuses the row, even one outside the schema (plumbing: false)", () => {
    const r = checkBenchmark([{ ...row(), plumbing: false }], [grade()], {
      expectTrials: { "myco-gate": 1 },
    });
    expect(r.errors.join("\n")).toMatch(/plumbing-check row/);
    expect(plumbingRowsError([{ trialKey: "k", plumbing: "yes" }])).toMatch(/1 plumbing-check row/);
    expect(plumbingRowsError([{ trialKey: "k" }, null, 3])).toBeNull();
  });

  it("round 1 N3: the arm-row schema admits only plumbing: true", () => {
    expect(validateSchema(row(), benchmarkArmRowSchema)).toEqual([]);
    for (const plumbing of [false, "true", 1, {}, null, [true]])
      expect(validateSchema({ ...row(), plumbing }, benchmarkArmRowSchema)).not.toEqual([]);
  });

  it("checkPack (the M2 scorecard's recompute path) refuses plumbing rows, arm ledger and superseded alike", () => {
    const base = { manifest: {}, grades: [grade()], ops: [], readErrors: [], runs: null };
    const viaArm = checkPack({ ...base, arm: [row()] });
    expect(viaArm.errors.join("\n")).toMatch(/ledger: 1 plumbing-check row/);
    const { plumbing: _p, ...plain } = row() as unknown as Record<string, unknown>;
    const viaSuperseded = checkPack({
      ...base,
      arm: [plain],
      superseded: [
        { schema: "myco.m2.superseded/1", replacedBy: "x", reason: "r", arm: row(), ops: {} },
      ],
    });
    expect(viaSuperseded.errors.join("\n")).toMatch(/superseded: 1 plumbing-check row/);
  });

  it("the proof export refuses a plumbing run", () => {
    const dir = make();
    let thrown: unknown;
    try {
      pilotProofInput(dir, FIXTURE_KEY);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProofExportError);
    expect((thrown as ProofExportError).code).toBe("PROOF_PILOT_PLUMBING");
  });
});
