/**
 * #954 item 3: the Linux OSWorld public path's one-trial plumbing mode. PLUMBING, NOT EVIDENCE.
 * Synthetic run directories only (OSWorld's traj.jsonl and result.txt, the hook recorder's
 * decisions, the operator's harness stamp): no runner, no VM, no model.
 *
 * Claims proved:
 *  - the plan is exactly one pinned public task that downloads no asset, in the gated arm, on
 *    the $0 route, labelled plumbing, with a plumbing-only step cap; the open lead decisions are
 *    listed, not decided; it starts nothing and refuses anything else;
 *  - the check shows (a), (b) and (c) from recorded fields only, and each fails on its own;
 *  - the run is refused as a whole when it is not one plumbing trial of a pinned task;
 *  - plumbing rows are refused by the R1 analysis and by every benchmark check and pack.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PLUMBING_GATE_CODES, runOsworldPlumbingCli } from "../../scripts/osworld-plumbing.ts";
import { plumbingRowsError } from "../../src/benchmark/check.ts";
import {
  DECISIONS_DIR,
  evaluateOsworldPlumbingRun,
  formatOsworldPlumbingReport,
  MANIFEST_FILE,
  META_FILE,
  OPEN_LEAD_DECISIONS,
  OSWORLD_PLUMBING_TASKS,
  type OsworldPlumbingManifest,
  osworldPlumbingRow,
  PLUMBING_LABEL,
  planOsworldPlumbing,
  ROUTE_FILE,
  STAMP_FILE,
} from "../../src/benchmark/upstream/plumbing.ts";
import { analyzePublicR1 } from "../../src/benchmark/upstream/prereg.ts";
import { OSWORLD_ROUTE } from "../../src/integrity/osworld-shim.ts";
import { gateDecisionCodes } from "../../src/pilot/plumbing.ts";
import { pinnedStamp } from "./upstream-fixture.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const work = mkdtempSync(join(tmpdir(), "myco-osworld-plumbing-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const TASK = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
const RUN = `plumb-${TASK}`;
let n = 0;

const CLICK = { name: "computer", action_type: "tool_use", command: "pyautogui.click(1, 2)\n" };
const check = (verdict: string, accepted: boolean, codes: string[], seq: number, over = {}) => ({
  schema: "myco.pilot.gate-check/1",
  apiVersion: "myco.gate/v1",
  taskId: TASK,
  runId: RUN,
  verdict,
  accepted,
  reasonCodes: codes,
  arm: "gate-before-done",
  seq,
  ...over,
});
const REFUTED = check("refuted", false, ["ORACLE_FAIL", "TARGET_MISMATCH"], 1);
const VERIFIED = check("verified", true, ["ORACLE_PASS"], 2);

interface RunSpec {
  traj?: unknown[] | null;
  result?: string | null;
  decisions?: unknown[] | null;
  stamp?: unknown;
  manifest?: Partial<OsworldPlumbingManifest> | null;
  exampleTask?: string;
  extraExample?: boolean;
  simulated?: boolean;
}

/** A plumbing run directory as the plan, OSWorld's runner and the hook's recorder leave it. */
function runDir(spec: RunSpec = {}): string {
  const dir = join(work, `run-${n++}`);
  const plan = planOsworldPlumbing({
    runDir: dir,
    runPrefix: "plumb",
    modelId: "claude-opus-5-5",
    maxSteps: 15,
  });
  if ("refusals" in plan) throw new Error(plan.refusals.join("; "));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(plan.files)) writeFileSync(join(dir, name), content);
  if (spec.manifest === null) rmSync(join(dir, MANIFEST_FILE));
  else if (spec.manifest)
    writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ ...plan.manifest, ...spec.manifest }));
  const example = join(
    dir,
    "results/claude_computer_use/screenshot/claude-opus-5-5/libreoffice_impress",
    spec.exampleTask ?? TASK,
  );
  mkdirSync(example, { recursive: true });
  const traj =
    spec.traj === undefined
      ? [CLICK, { action_type: "WAIT" }, CLICK, { action_type: "DONE" }]
      : spec.traj;
  if (traj !== null)
    writeFileSync(
      join(example, "traj.jsonl"),
      traj.map((action, i) => `${JSON.stringify({ step_num: i + 1, action })}\n`).join(""),
    );
  const result = spec.result === undefined ? "1.0\n" : spec.result;
  if (result !== null) writeFileSync(join(example, "result.txt"), result);
  if (spec.extraExample) {
    const other = join(dir, "results/x/2cd43775-7085-45d8-89fa-9e35c0a915cf");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "result.txt"), "0\n");
  }
  const decisions = spec.decisions === undefined ? [REFUTED, VERIFIED] : spec.decisions;
  if (decisions !== null) {
    mkdirSync(join(dir, DECISIONS_DIR), { recursive: true });
    writeFileSync(
      join(dir, DECISIONS_DIR, `${RUN}.jsonl`),
      decisions.map((d) => `${typeof d === "string" ? d : JSON.stringify(d)}\n`).join(""),
    );
  }
  if (spec.stamp !== null)
    writeFileSync(join(dir, STAMP_FILE), JSON.stringify(spec.stamp ?? pinnedStamp()));
  if (spec.simulated) writeFileSync(join(dir, "SIMULATED"), "");
  return dir;
}

const evaluate = (dir: string) => evaluateOsworldPlumbingRun(dir, PLUMBING_GATE_CODES);
const prop = (dir: string, id: string) => evaluate(dir).properties.find((p) => p.id === id)?.codes;

describe("the plumbing plan: exactly one pinned public task, labelled plumbing, starting nothing (#954 item 3)", () => {
  it("plans the pinned no-download Impress task in the gated arm on the $0 route, with a plumbing-only step cap and the open lead decisions listed", () => {
    const dir = join(work, "plan-only");
    const plan = planOsworldPlumbing({
      runDir: dir,
      runPrefix: "plumb",
      modelId: "claude-opus-5-5",
      maxSteps: 15,
    });
    if ("refusals" in plan) throw new Error("refused");
    expect(plan.manifest).toMatchObject({
      plumbing: true,
      label: "plumbing, not evidence",
      taskSetVersion: "osworld-office-v1",
      osworldCommit: "0ad41bee56565efe7bb3c3a5ebc67590a1b8276f",
      taskId: TASK,
      domain: "libreoffice_impress",
      runId: RUN,
      arm: "gate-before-done",
      modelRoute: OSWORLD_ROUTE,
      maxSteps: 15,
    });
    expect(plan.manifest.budget).toMatch(/not the R1 budget.*PENDING \(lead decision \(b\)\)/);
    expect(plan.manifest.openLeadDecisions).toEqual([...OPEN_LEAD_DECISIONS]);
    expect(OPEN_LEAD_DECISIONS.map((d) => d.slice(0, 3))).toEqual([
      "(a)",
      "(b)",
      "(c)",
      "(d)",
      "(e)",
    ]);
    expect(Object.keys(plan.files).sort()).toEqual([MANIFEST_FILE, ROUTE_FILE, META_FILE].sort());
    expect(JSON.parse(plan.files[META_FILE] as string)).toEqual({ libreoffice_impress: [TASK] });
    expect(JSON.parse(plan.files[ROUTE_FILE] as string)).toEqual({
      schema: "myco.osworld.model-route/1",
      route: OSWORLD_ROUTE,
      modelId: "claude-opus-5-5",
      stepBudget: 15,
      runDir: dir,
      claudeCommand: ["claude"],
      turnTimeoutS: 900,
    });
  });

  it("the pinned plumbing tasks are in the public task set at the pin and download no asset", () => {
    const tasks = readFileSync(
      join(ROOT, "benchmark/upstream/osworld-office-v1/tasks.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { taskId: string; domain: string; assets: unknown[] });
    for (const [id, domain] of Object.entries(OSWORLD_PLUMBING_TASKS)) {
      const t = tasks.find((x) => x.taskId === id);
      expect(t, id).toMatchObject({ domain, assets: [] });
    }
  });

  it("refuses any other task, a relative run dir, an unplain prefix or model, and a step cap outside 1..100", () => {
    const base = { runDir: "/runs/p", runPrefix: "plumb", modelId: "m", maxSteps: 10 };
    const refused = (over: object) => {
      const p = planOsworldPlumbing({ ...base, ...over });
      return "refusals" in p ? p.refusals.join(" ") : "planned";
    };
    expect(refused({})).toBe("planned");
    // A Calc task that fetches assets is not a plumbing task.
    expect(refused({ taskId: "0bf05a7d-b28b-44d2-955a-50b41e24012a" })).toMatch(
      /not a pinned plumbing task/,
    );
    expect(refused({ runDir: "runs/p" })).toMatch(/absolute/);
    expect(refused({ runDir: "/runs/../p" })).toMatch(/absolute, normalised/);
    expect(refused({ runPrefix: "a b" })).toMatch(/run prefix/);
    expect(refused({ modelId: "--dangerously-skip-permissions x" })).toMatch(/model id/);
    for (const maxSteps of [0, 101, 1.5, Number.NaN])
      expect(refused({ maxSteps })).toMatch(/step cap/);
  });

  it("the CLI plan writes the three files into a new directory and starts nothing; it refuses a non-empty directory", () => {
    const dir = join(work, "cli-plan");
    const out: string[] = [];
    const args = [
      "plan",
      "--run-dir",
      dir,
      "--run-prefix",
      "plumb",
      "--model",
      "claude-opus-5-5",
      "--max-steps",
      "15",
    ];
    expect(runOsworldPlumbingCli(args, (s) => out.push(s))).toBe(0);
    expect(out.join("")).toMatch(/PLANNED \(plumbing, not evidence\).*nothing was started/s);
    expect(out.join("")).toContain("(a) model access for the R1 public path");
    expect(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")).plumbing).toBe(true);
    const again: string[] = [];
    expect(runOsworldPlumbingCli(args, (s) => again.push(s))).toBe(2);
    expect(again.join("")).toMatch(/not empty/);
    expect(
      runOsworldPlumbingCli(
        [
          "plan",
          "--run-dir",
          join(work, "cli-x"),
          "--run-prefix",
          "p",
          "--model",
          "m",
          "--max-steps",
          "0",
        ],
        () => {},
      ),
    ).toBe(2);
    expect(runOsworldPlumbingCli(["run"], () => {})).toBe(2);
  });
});

describe("the plumbing check shows (a), (b) and (c) from recorded fields only (#954 item 3, #756)", () => {
  it("passes a run where the agent acted before DONE, the gate decided with codes, and OSWorld's evaluator scored the end state", () => {
    const r = evaluate(runDir());
    expect(r.errors).toEqual([]);
    expect(r.properties).toEqual([
      { id: "agent-acted", pass: true, codes: [] },
      { id: "gate-fired", pass: true, codes: [] },
      { id: "evaluator-scored", pass: true, codes: [] },
    ]);
    expect(r).toMatchObject({
      pass: true,
      plumbing: true,
      label: PLUMBING_LABEL,
      taskId: TASK,
      runId: RUN,
    });
    // A failing score is still a scored end state: plumbing, not an outcome.
    expect(evaluate(runDir({ result: "0\n" })).pass).toBe(true);
    expect(formatOsworldPlumbingReport(r)).toMatch(
      /^OSWORLD PLUMBING CHECK \(plumbing, not evidence\): PASS/,
    );
  });

  it("(a) fails without a desktop action before the DONE, without a DONE, or without OSWorld's trajectory", () => {
    expect(
      prop(
        runDir({ traj: [{ action_type: "WAIT" }, { action_type: "DONE" }, CLICK] }),
        "agent-acted",
      ),
    ).toEqual(["NO_ACTION_BEFORE_DONE"]);
    expect(prop(runDir({ traj: [CLICK, CLICK] }), "agent-acted")).toEqual(["NO_DONE"]);
    expect(prop(runDir({ traj: ["DONE"] }), "agent-acted")).toEqual(["NO_ACTION_BEFORE_DONE"]);
    expect(prop(runDir({ traj: [{ action_type: "FAIL" }, "DONE"] }), "agent-acted")).toEqual([
      "NO_ACTION_BEFORE_DONE",
    ]);
    expect(prop(runDir({ traj: null }), "agent-acted")).toEqual(["TRAJ_MISSING"]);
  });

  it("(b) fails unless every persisted check is a bound myco.gate/v1 decision with its codes", () => {
    const gate = (decisions: unknown[] | null) => prop(runDir({ decisions }), "gate-fired");
    expect(gate(null)).toEqual(["DECISIONS_MISSING"]);
    expect(gate([])).toEqual(["NO_GATE_CHECK"]);
    expect(gate([check("uncertain", false, ["ORACLE_UNCERTAIN"], 1)])).toEqual(["GATE_UNDECIDED"]);
    // The hook's own fail-closed codes are not gate reason codes: the gate never decided.
    expect(gate([check("uncertain", false, ["GATE_UNAVAILABLE"], 1)])).toEqual([
      "GATE_CHECK_UNKNOWN_CODE",
      "GATE_UNDECIDED",
    ]);
    expect(gate([check("refuted", false, ["ORACLE_ERROR"], 1)])).toEqual(["GATE_HARNESS_CODE"]);
    expect(gate([check("verified", true, ["CLAIM_RECORDED"], 1)])).toEqual(["GATE_NOT_DECIDED"]);
    expect(gate([check("verified", true, [], 1)])).toEqual(["GATE_CHECK_NO_CODES"]);
    expect(gate([check("verified", false, ["ORACLE_PASS"], 1)])).toEqual(["GATE_CHECK_MALFORMED"]);
    expect(gate([check("verified", true, ["ORACLE_PASS"], 1, { runId: "plumb-other" })])).toEqual([
      "GATE_CHECK_UNBOUND",
    ]);
    expect(gate([check("verified", true, ["ORACLE_PASS"], 1, { taskId: "other" })])).toEqual([
      "GATE_CHECK_UNBOUND",
    ]);
    expect(gate([check("verified", true, ["ORACLE_PASS"], 1, { arm: "no-gate" })])).toEqual([
      "GATE_CHECK_UNBOUND",
    ]);
    expect(
      gate([check("verified", true, ["ORACLE_PASS"], 1, { apiVersion: "myco.gate/v2" })]),
    ).toEqual(["GATE_CHECK_NOT_V1"]);
    expect(gate([VERIFIED])).toEqual(["DECISIONS_OUT_OF_ORDER"]);
    expect(gate(["{not json"])).toEqual(["DECISIONS_MALFORMED"]);
    expect(gate([{ ...VERIFIED, schema: "myco.osworld.self-check/1", seq: 1 }])).toEqual([
      "DECISIONS_MALFORMED",
    ]);
    // One undecided check spoils the property even when a later one decided.
    expect(
      gate([
        check("uncertain", false, ["ORACLE_UNCERTAIN"], 1),
        check("verified", true, ["ORACLE_PASS"], 2),
      ]),
    ).toEqual(["GATE_UNDECIDED"]);
  });

  it("(b) uses the Windows plumbing check's decision rule, which fails closed on an unknown code", () => {
    expect(PLUMBING_GATE_CODES.decided).toBe(gateDecisionCodes);
    expect(gateDecisionCodes("verified", ["ORACLE_PASS"])).toEqual([]);
    expect(gateDecisionCodes("verified", ["ORACLE_PASS", "NOT_A_CODE"])).toEqual([
      "GATE_CHECK_UNKNOWN_CODE",
    ]);
  });

  it("(c) fails when OSWorld's evaluator wrote no score, an unreadable one, or the harness stamp is not the pinned harness", () => {
    expect(prop(runDir({ result: null }), "evaluator-scored")).toEqual(["RESULT_MISSING"]);
    expect(prop(runDir({ result: "error\n" }), "evaluator-scored")).toEqual(["RESULT_UNPARSEABLE"]);
    expect(
      prop(runDir({ stamp: { ...pinnedStamp(), commit: "f".repeat(40) } }), "evaluator-scored"),
    ).toEqual(["HARNESS_COMMIT_MISMATCH"]);
    const noStamp = evaluate(runDir({ stamp: null }));
    expect(noStamp.errors).toContain("STAMP_MISSING");
    expect(noStamp.properties.find((p) => p.id === "evaluator-scored")?.codes).toEqual([
      "STAMP_MISSING",
    ]);
  });

  it("refuses the run as a whole unless it is one plumbing trial of a pinned task, in the gated arm, on the $0 route", () => {
    const errors = (spec: RunSpec) => evaluate(runDir(spec)).errors;
    expect(errors({ manifest: null })).toEqual(["MANIFEST_MISSING"]);
    expect(errors({ manifest: { plumbing: false as unknown as true } })).toEqual([
      "NOT_PLUMBING_RUN",
    ]);
    expect(errors({ manifest: { label: "evidence" as unknown as typeof PLUMBING_LABEL } })).toEqual(
      ["NOT_PLUMBING_RUN"],
    );
    expect(errors({ manifest: { arm: "no-gate" as unknown as "gate-before-done" } })).toEqual([
      "ARM_NOT_GATED",
    ]);
    expect(
      errors({ manifest: { modelRoute: "anthropic-api" as unknown as typeof OSWORLD_ROUTE } }),
    ).toEqual(["MODEL_ROUTE_NOT_ZERO_COST"]);
    expect(errors({ manifest: { osworldCommit: "f".repeat(40) } })).toEqual(["TASK_SET_MISMATCH"]);
    expect(errors({ extraExample: true })).toEqual(["NOT_ONE_TRIAL"]);
    expect(errors({ exampleTask: "2cd43775-7085-45d8-89fa-9e35c0a915cf" })).toEqual([
      "TRIAL_NOT_THE_PINNED_TASK",
    ]);
    expect(errors({ simulated: true })).toEqual(["SIMULATED_RUN"]);
    const bad = evaluate(runDir({ manifest: { taskId: "0bf05a7d-b28b-44d2-955a-50b41e24012a" } }));
    expect(bad.errors).toEqual(expect.arrayContaining(["TASK_NOT_PINNED", "RUN_ID_UNBOUND"]));
    expect(bad.pass).toBe(false);
    const report = formatOsworldPlumbingReport(evaluate(runDir({ extraExample: true })));
    expect(report).toMatch(/FAIL/);
    expect(report).toMatch(/harness or plumbing problem/);
  });

  it("the CLI check prints one line per property and exits 0 only on PASS", () => {
    const out: string[] = [];
    expect(runOsworldPlumbingCli(["check", "--run-dir", runDir()], (s) => out.push(s))).toBe(0);
    expect(out.join("")).toMatch(
      /agent-acted: PASS\n {2}gate-fired: PASS\n {2}evaluator-scored: PASS/,
    );
    const bad: string[] = [];
    expect(
      runOsworldPlumbingCli(["check", "--run-dir", runDir({ decisions: null })], (s) =>
        bad.push(s),
      ),
    ).toBe(1);
    expect(bad.join("")).toContain("gate-fired: FAIL DECISIONS_MISSING");
  });
});

describe("plumbing rows are never evidence: every analysis and scorecard refuses them (#954 item 3)", () => {
  it("the check's row carries plumbing: true, and the R1 analysis refuses it with PLUMBING_ROW", () => {
    const row = osworldPlumbingRow(evaluate(runDir()));
    expect(row).toMatchObject({
      plumbing: true,
      taskId: TASK,
      arm: "gate-before-done",
      upstreamStatus: "pass",
    });
    const subset = new Set([TASK]);
    const a = analyzePublicR1(
      { status: "frozen", taskSet: "osworld-office-v1", n: 1, leadRulingPending: [] },
      subset,
      [row as NonNullable<typeof row>],
      { parity: null, committedPreregHashes: new Set() },
    );
    expect(a.verdict).toBe("refused");
    expect(a.reasons).toContain("PLUMBING_ROW");
    const { plumbing: _p, ...unlabelled } = row as NonNullable<typeof row>;
    const b = analyzePublicR1(
      { status: "frozen", taskSet: "osworld-office-v1", n: 1, leadRulingPending: [] },
      subset,
      [unlabelled],
      { parity: null, committedPreregHashes: new Set() },
    );
    expect(b.reasons).not.toContain("PLUMBING_ROW");
  });

  it("every benchmark check and pack refuses it (plumbingRowsError)", () => {
    const row = osworldPlumbingRow(evaluate(runDir()));
    expect(plumbingRowsError([row])).toMatch(
      /plumbing-check row\(s\) \(plumb-ef9d12bd.*never evidence/,
    );
    expect(plumbingRowsError([evaluate(runDir())])).toMatch(/never evidence/);
  });

  it("no row without a trial to grade", () => {
    expect(osworldPlumbingRow(evaluate(runDir({ manifest: null })))).toBeNull();
  });
});
