/**
 * #756: the Windows VM path's single-trial plumbing check, evaluated from recorded files only,
 * and plumbing rows refused as evidence on every analysis, scorecard and proof path.
 *
 * No VM, no model, no network: hand-built plumbing directories (`plumbing-fixture.ts`). The
 * live-path plumbing launch and the measured launch's refusal are in `live-launch.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBenchmark, plumbingRowsError } from "../../src/benchmark/check.ts";
import { checkPack } from "../../src/m2/evidence.ts";
import { fakeDriver, PILOT_DRY_RUN_PLANNER, virtualClock } from "../../src/pilot/dry-run.ts";
import { createActuator } from "../../src/pilot/hcu-actuator.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import {
  actionRecorder,
  evaluatePlumbingRun,
  formatPlumbingReport,
  HCU_ACTION_LOG_FILE,
  type PlumbingPropertyId,
  plumbingLaunchRefusals,
  resolveTrialBase,
} from "../../src/pilot/plumbing.ts";
import { runPilot } from "../../src/pilot/runner.ts";
import { ProofExportError } from "../../src/proof/bundle.ts";
import { pilotProofInput } from "../../src/proof/from-pilot.ts";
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

  it("resolveTrialBase: the reset script's default; names only, and MYCO_TRIAL_SNAPSHOT set refuses", () => {
    expect(resolveTrialBase(ROOT, ["PATH", "HOME"])).toEqual({ trialBase: FIXTURE_TRIAL_BASE });
    // It follows the script: another default in a copy of the script is what it returns.
    const other = tmp();
    mkdirSync(join(other, "scripts"));
    writeFileSync(
      join(other, "scripts", "reset-trial-vm.sh"),
      readFileSync(join(ROOT, "scripts", "reset-trial-vm.sh"), "utf8").replace(
        `:-${FIXTURE_TRIAL_BASE}}}`,
        ":-trial-base-v9}}",
      ),
    );
    expect(resolveTrialBase(other, [])).toEqual({ trialBase: "trial-base-v9" });
    const r = resolveTrialBase(ROOT, ["PATH", "MYCO_TRIAL_SNAPSHOT"]);
    expect("refusal" in r && r.refusal).toMatch(/MYCO_TRIAL_SNAPSHOT is set/);
    expect("refusal" in resolveTrialBase(tmp(), [])).toBe(true);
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
      actionRecorder(path, () => Date.parse("2026-11-28T10:01:00Z")),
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
    await call(3, "click", { x: "bad" }); // malformed: refused before sending, not recorded
    await call(4, "press_key", { x: 1, y: 1, key: "ctrl+s" });
    await call(5, "click", { x: 2, y: 2 }); // over budget: refused, not recorded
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

  it("the actuator CLI records into its working directory (the trial directory the transport starts claude in)", () => {
    const cli = readFileSync(join(ROOT, "scripts/myco-hcu.ts"), "utf8");
    expect(cli).toContain("actionRecorder(join(process.cwd(), HCU_ACTION_LOG_FILE))");
    // The transport's cwd for `claude` (and so for its MCP servers) is the trial directory.
    const transport = readFileSync(join(ROOT, "src/pilot/claude-transport.ts"), "utf8");
    expect(transport).toMatch(/cwd: ctx\.trialDir/);
  });

  it("a failing recorder never changes the agent's codes-only reply", async () => {
    const actuator = createActuator(
      async () => ({ execute: async () => ({ outcome: "delivered" }) }) as never,
      30,
      () => {
        throw new Error("disk full at /some/host/path");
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
