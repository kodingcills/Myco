/**
 * #954 item 3: the Linux OSWorld public path's one-trial plumbing mode. PLUMBING, NOT EVIDENCE.
 * Synthetic run directories only (OSWorld's traj.jsonl and result.txt, the hook recorder's
 * decisions, the operator's harness stamp): no runner, no VM, no model.
 *
 * Claims proved:
 *  - the plan is exactly one pinned public task that downloads no asset (ruling (c)), in the
 *    gated arm, on the $0 route (ruling (a)), labelled plumbing, within the ruled cap of 50 steps
 *    and 30 minutes per task (ruling (b)); the rulings are stated as decided (#954 comment
 *    7278713346); the claude command is one absolute path named claude; it starts nothing and
 *    refuses anything else;
 *  - the check requires the route's own record of the trial: its launch.json, audited and bound
 *    to the run id, model and step budget, and its episode record (subscription login, no
 *    harness fault), and reports the steps used and the wall time (N1, ruling (b));
 *  - the check shows (a), (b) and (c) from recorded fields only, and each fails on its own;
 *  - the run is refused as a whole when it is not one plumbing trial of a pinned task;
 *  - plumbing rows are refused by the R1 analysis and by every benchmark check and pack.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PLUMBING_GATE_CODES,
  PLUMBING_ROUTE_AUDIT,
  runOsworldPlumbingCli,
} from "../../scripts/osworld-plumbing.ts";
import { plumbingRowsError } from "../../src/benchmark/check.ts";
import * as plumbingModule from "../../src/benchmark/upstream/plumbing.ts";
import {
  DECISIONS_DIR,
  evaluateOsworldPlumbingRun,
  formatOsworldPlumbingReport,
  MANIFEST_FILE,
  META_FILE,
  OSWORLD_PLUMBING_TASKS,
  type OsworldPlumbingManifest,
  osworldPlumbingRow,
  PLUMBING_LABEL,
  PLUMBING_RULINGS,
  planOsworldPlumbing,
  RESULTS_DIR,
  ROUTE_EPISODE_FILE,
  ROUTE_FILE,
  ROUTE_LAUNCH_FILE,
  ROUTE_RECORD_DIR,
  STAMP_FILE,
} from "../../src/benchmark/upstream/plumbing.ts";
import {
  analyzePublicR1,
  R1_BUDGET_CAP,
  R1_MODEL,
  r1RegisteredRunnerImageDigest,
} from "../../src/benchmark/upstream/prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  DONE_HOOK,
  ROUTE_MODULES,
} from "../../src/benchmark/upstream/r1-grade.ts";
import {
  auditOsworldRouteRecord,
  OSWORLD_ROUTE,
  osworldRouteLaunch,
} from "../../src/integrity/osworld-shim.ts";
import { gateDecisionCodes } from "../../src/pilot/plumbing.ts";
import {
  DONE_HOOK_NAME,
  EXTRA_MODULE_PINS,
  pinnedStamp,
  writePinnedRunStamp,
} from "./upstream-fixture.ts";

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

const CLAUDE = "/opt/claude/bin/claude";
const PLAN_INPUT = {
  runPrefix: "plumb",
  modelId: "claude-sonnet-5-5",
  maxSteps: 15,
  claudeCommand: CLAUDE,
};

/** The route's launch.json for this trial, as myco_claude_code_agent.py records it. */
function launchRecord(dir: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const l = osworldRouteLaunch({
    runId: RUN,
    modelId: "claude-sonnet-5-5",
    stepBudget: 15,
    configDir: join(dir, ROUTE_RECORD_DIR, RUN),
    python: "/usr/bin/python3",
    shimFile: "/repo/src/osworld-route/myco_osworld_shim.py",
    relayPath: "/tmp/myco-shim-x/relay.sock",
    claudeExecutable: CLAUDE,
    envNames: ["HOME", "LANG", "PATH"],
  });
  return {
    ...l.plan,
    command: l.command,
    route: OSWORLD_ROUTE,
    runId: RUN,
    modelId: l.modelId,
    stepBudget: l.stepBudget,
    taskTimeoutS: 1800,
    envNames: l.envNames,
    ...over,
  };
}

const ep = (event: string, steps: number, elapsedS: number, extra = {}) => ({
  event,
  runId: RUN,
  taskId: TASK,
  steps,
  elapsedS,
  ...extra,
});
/** The route's episode record for a trial that acted twice and ended in DONE. */
const EPISODE = [
  ep("start", 0, 0),
  ep("init", 0, 0.8, { apiKeySource: "none" }),
  ep("turn-end", 2, 95.5, { turn: 1 }),
  ep("turn-end", 3, 140.25, { turn: 2 }),
];

interface RunSpec {
  traj?: unknown[] | null;
  result?: string | null;
  decisions?: unknown[] | null;
  /** null leaves the run stamp out; a function edits it before it is hashed. */
  stamp?: ((s: Record<string, unknown>) => void) | null;
  manifest?: Partial<OsworldPlumbingManifest> | null;
  exampleTask?: string;
  extraExample?: boolean;
  simulated?: boolean;
  /** The route's launch.json: null leaves it out, a string is written raw, an object overrides. */
  launch?: Record<string, unknown> | string | null;
  /** The route's episode.jsonl lines: null leaves it out. */
  episode?: unknown[] | null;
}

/** A plumbing run directory as the plan, OSWorld's runner, the route and the hook's recorder leave it. */
function runDir(spec: RunSpec = {}): string {
  // Named by the run id, as the R1 launcher names it (#1091).
  const dir = join(work, `run-${n++}`, RUN);
  const plan = planOsworldPlumbing({ runDir: dir, ...PLAN_INPUT });
  if ("refusals" in plan) throw new Error(plan.refusals.join("; "));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(plan.files)) writeFileSync(join(dir, name), content);
  if (spec.manifest === null) rmSync(join(dir, MANIFEST_FILE));
  else if (spec.manifest)
    writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ ...plan.manifest, ...spec.manifest }));
  const example = join(
    dir,
    "results/claude_computer_use/screenshot/claude-sonnet-5-5/libreoffice_impress",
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
  // The R1 launcher's run stamp and the provider's ledger at the run directory's root (#1091).
  if (spec.stamp !== null)
    writePinnedRunStamp(dir, {
      runId: RUN,
      taskId: TASK,
      arm: "gate-before-done",
      model: R1_MODEL.id,
      domain: "libreoffice_impress",
      ...(spec.stamp ? { edit: spec.stamp } : {}),
    });
  if (spec.simulated) writeFileSync(join(dir, "SIMULATED"), "");
  const trial = join(dir, ROUTE_RECORD_DIR, RUN);
  mkdirSync(trial, { recursive: true });
  if (spec.launch !== null)
    writeFileSync(
      join(trial, ROUTE_LAUNCH_FILE),
      typeof spec.launch === "string"
        ? spec.launch
        : JSON.stringify(launchRecord(dir, spec.launch ?? {})),
    );
  const episode = spec.episode === undefined ? EPISODE : spec.episode;
  if (episode !== null)
    writeFileSync(
      join(trial, ROUTE_EPISODE_FILE),
      episode.map((e) => `${typeof e === "string" ? e : JSON.stringify(e)}\n`).join(""),
    );
  return dir;
}

const evaluate = (dir: string) =>
  evaluateOsworldPlumbingRun(dir, PLUMBING_GATE_CODES, PLUMBING_ROUTE_AUDIT);
const prop = (dir: string, id: string) => evaluate(dir).properties.find((p) => p.id === id)?.codes;

describe("the plumbing plan: exactly one pinned public task, labelled plumbing, starting nothing (#954 item 3)", () => {
  it("plans the pinned no-download Impress task in the gated arm on the $0 route, within the ruled cap, with the rulings stated as decided", () => {
    const dir = join(work, "plan-only");
    const plan = planOsworldPlumbing({ runDir: dir, ...PLAN_INPUT });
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
      taskTimeoutS: 1800,
    });
    expect(plan.manifest.rulings).toBe(PLUMBING_RULINGS);
    expect(PLUMBING_RULINGS).toBe(
      "lead rulings (a) to (e), 2026-11-30T12:38Z, https://github.com/kodingcills/Myco/issues/954#issuecomment-7278713346",
    );
    expect(plan.manifest.budget).toMatch(
      /^ruling \(b\): at most 50 steps and a 30-minute wall clock per task; this trial measures the steps used and the wall time/,
    );
    // B3: nothing in the plan, the manifest or the module says a ruling is still open.
    const text = JSON.stringify(plan);
    expect(text).not.toMatch(/PENDING|lead decision|open ?Lead|waits on|whether the Track I/i);
    expect(Object.keys(plumbingModule)).not.toContain("OPEN_LEAD_DECISIONS");
    expect(Object.keys(plan.files).sort()).toEqual([MANIFEST_FILE, ROUTE_FILE, META_FILE].sort());
    expect(JSON.parse(plan.files[META_FILE] as string)).toEqual({ libreoffice_impress: [TASK] });
    expect(JSON.parse(plan.files[ROUTE_FILE] as string)).toEqual({
      schema: "myco.osworld.model-route/1",
      route: OSWORLD_ROUTE,
      modelId: "claude-sonnet-5-5",
      stepBudget: 15,
      runDir: dir,
      claudeCommand: CLAUDE,
      turnTimeoutS: 900,
      taskTimeoutS: 1800,
    });
    // The cap itself is accepted; one more is not.
    const at = planOsworldPlumbing({
      runDir: dir,
      ...PLAN_INPUT,
      maxSteps: 50,
      taskTimeoutS: 1800,
    });
    expect("manifest" in at).toBe(true);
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

  it("refuses any other task, a relative run dir, an unplain prefix or model, a step budget over the ruled 50, a task clock over the ruled 1800 s, and a claude command that is not one absolute path named claude", () => {
    const base = {
      runDir: "/runs/p",
      runPrefix: "plumb",
      modelId: R1_MODEL.id,
      maxSteps: 10,
      claudeCommand: CLAUDE,
    };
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
    // #1094: only the pre-registered R1 model, claude-sonnet-5-5; any other plain id is refused.
    for (const modelId of ["claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-5-x", "m"])
      expect(refused({ modelId }), modelId).toBe(
        "the model id must be the pre-registered R1 model claude-sonnet-5-5 (lead ruling 2026-12-01T21:15Z, #1094)",
      );
    expect(R1_BUDGET_CAP).toEqual({ maxSteps: 50, taskWallClockS: 1800 });
    for (const maxSteps of [0, 51, 100, 1.5, Number.NaN])
      expect(refused({ maxSteps })).toMatch(
        /step budget must be an integer from 1 to 50 \(ruling \(b\)\)/,
      );
    for (const taskTimeoutS of [0, 1801, 3600, 2.5])
      expect(refused({ taskTimeoutS })).toMatch(/task wall clock .* 1800 seconds \(ruling \(b\)\)/);
    expect(refused({ turnTimeoutS: 1801 })).toMatch(/turn timeout/);
    // B2: the verifier's probes and their variants.
    for (const claudeCommand of [
      "/usr/bin/env ANTHROPIC_API_KEY=x /opt/claude/bin/claude",
      "/usr/bin/env",
      "claude",
      "bin/claude",
      "/opt/claude/../claude/bin/claude",
      "/opt/claude/bin/claude-wrapper",
      "/opt/my claude/claude",
      "/opt/claude/bin/claude\n",
      "",
    ])
      expect(refused({ claudeCommand }), claudeCommand).toMatch(
        /claude command must be one absolute, normalised executable path named claude/,
      );
    for (const claudeCommand of [
      ["/usr/bin/env", "ANTHROPIC_API_KEY=x", CLAUDE],
      [CLAUDE, "--settings", '{"env":{}}'],
      [CLAUDE],
    ])
      expect(refused({ claudeCommand: claudeCommand as unknown as string })).toMatch(
        /claude command must be one absolute/,
      );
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
      "claude-sonnet-5-5",
      "--max-steps",
      "15",
      "--claude",
      CLAUDE,
    ];
    expect(runOsworldPlumbingCli(args, (s) => out.push(s))).toBe(0);
    expect(out.join("")).toMatch(/PLANNED \(plumbing, not evidence\).*nothing was started/s);
    expect(out.join("")).toContain(`follows ${PLUMBING_RULINGS}`);
    expect(out.join("")).toContain("budget: 15 steps, 1800 s per task");
    expect(out.join("")).not.toMatch(/waits on|lead decision|PENDING/);
    expect(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")).plumbing).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, ROUTE_FILE), "utf8")).claudeCommand).toBe(CLAUDE);
    // B2: --claude takes one path; an env prefix, a bare name or a missing flag is refused.
    for (const claude of ["/usr/bin/env ANTHROPIC_API_KEY=x /opt/claude/bin/claude", "claude"]) {
      const refusedOut: string[] = [];
      const fresh = join(work, `cli-claude-${n++}`);
      const a = [...args.slice(0, 2), fresh, ...args.slice(3, -1), claude];
      expect(
        runOsworldPlumbingCli(a, (s) => refusedOut.push(s)),
        claude,
      ).toBe(2);
      expect(refusedOut.join(""), claude).toMatch(/REFUSED: .*claude command must be one absolute/);
    }
    expect(
      runOsworldPlumbingCli(
        [...args.slice(0, 2), join(work, "cli-noclaude"), ...args.slice(3, -2)],
        () => {},
      ),
    ).toBe(2);
    expect(
      runOsworldPlumbingCli(
        [
          ...args.slice(0, 2),
          join(work, "cli-steps51"),
          ...args.slice(3, 8),
          "51",
          ...args.slice(9),
        ],
        () => {},
      ),
    ).toBe(2);
    // #1094: without --model the launcher reads the pre-registered R1 model; another is refused.
    const noModel = join(work, "cli-nomodel");
    const withoutModel = [...args.slice(0, 2), noModel, ...args.slice(3, 5), ...args.slice(7)];
    expect(withoutModel).not.toContain("--model");
    expect(runOsworldPlumbingCli(withoutModel, () => {})).toBe(0);
    expect(JSON.parse(readFileSync(join(noModel, ROUTE_FILE), "utf8")).modelId).toBe(
      "claude-sonnet-5-5",
    );
    expect(JSON.parse(readFileSync(join(noModel, MANIFEST_FILE), "utf8")).modelId).toBe(
      "claude-sonnet-5-5",
    );
    const otherOut: string[] = [];
    const otherDir = join(work, "cli-othermodel");
    expect(
      runOsworldPlumbingCli(
        [...args.slice(0, 2), otherDir, ...args.slice(3, 6), "claude-opus-5-5", ...args.slice(7)],
        (s) => otherOut.push(s),
      ),
    ).toBe(2);
    expect(otherOut.join("")).toMatch(/REFUSED: .*pre-registered R1 model claude-sonnet-5-5/);
    expect(existsSync(otherDir)).toBe(false);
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
          "--claude",
          CLAUDE,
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

  it("ruling (b): reports the steps used and the wall time the route recorded, which the first plumbing trial measures", () => {
    const r = evaluate(runDir());
    expect(r.measured).toEqual({ stepsUsed: 3, wallTimeS: 140.25 });
    expect(formatOsworldPlumbingReport(r)).toContain(
      "  measured: 3 steps used, 140.25 s wall time (ruling (b): the final cap is this plus about 50%, within 50 steps and 1800 s)",
    );
    // A trial that ran out of its clock is still measured (the agent's budget, not a fault).
    const timedOut = evaluate(
      runDir({
        episode: [
          ...EPISODE.slice(0, 3),
          ep("budget-exhausted", 2, 1800, { code: "TASK_TIME_EXHAUSTED" }),
        ],
      }),
    );
    expect(timedOut.errors).toEqual([]);
    expect(timedOut.measured).toEqual({ stepsUsed: 2, wallTimeS: 1800 });
    expect(formatOsworldPlumbingReport(evaluate(runDir({ episode: null })))).toContain(
      "  measured: none (no episode record)",
    );
  });

  it("N1: requires the route's recorded launch.json, audits it and binds it to the run id, model and step budget; a run directory without one fails", () => {
    const errors = (spec: RunSpec) => evaluate(runDir(spec)).errors;
    expect(PLUMBING_ROUTE_AUDIT).toBe(auditOsworldRouteRecord);
    // The verifier's probe: no claude-code/<run>/launch.json and no episode.jsonl.
    const bare = evaluate(runDir({ launch: null, episode: null }));
    expect(bare.pass).toBe(false);
    expect(bare.errors).toEqual(["ROUTE_LAUNCH_MISSING", "EPISODE_RECORD_MISSING"]);
    expect(errors({ launch: null })).toEqual(["ROUTE_LAUNCH_MISSING"]);
    expect(errors({ launch: "{not json" })).toEqual(["ROUTE_LAUNCH_MALFORMED"]);
    expect(errors({ launch: { argv: "x" } })).toEqual(["ROUTE_LAUNCH_MALFORMED"]);
    // B2's probes, in the record: an env prefix, --settings, another executable.
    const base = launchRecord("/x");
    const argv = base.argv as string[];
    expect(
      errors({ launch: { command: ["/usr/bin/env", "ANTHROPIC_API_KEY=x", CLAUDE, ...argv] } }),
    ).toEqual(["ROUTE_LAUNCH_REFUSED"]);
    expect(errors({ launch: { command: [CLAUDE, "--settings", '{"env":{}}', ...argv] } })).toEqual([
      "ROUTE_LAUNCH_REFUSED",
    ]);
    expect(errors({ launch: { command: ["/usr/bin/node", ...argv] } })).toEqual([
      "ROUTE_LAUNCH_REFUSED",
    ]);
    expect(errors({ launch: { envNames: ["HOME", "ANTHROPIC_API_KEY"] } })).toEqual([
      "ROUTE_LAUNCH_REFUSED",
    ]);
    // Bound to this trial: another run id (in the record and the shim's binding), model, budget.
    expect(errors({ launch: { runId: "plumb-other" } })).toEqual(["ROUTE_LAUNCH_UNBOUND"]);
    expect(errors({ launch: { modelId: "claude-haiku-5-5" } })).toEqual([
      "ROUTE_LAUNCH_UNBOUND",
      "ROUTE_LAUNCH_REFUSED",
    ]);
    expect(errors({ launch: { stepBudget: 50 } })).toEqual([
      "ROUTE_LAUNCH_UNBOUND",
      "ROUTE_LAUNCH_REFUSED",
    ]);
    const otherShim = launchRecord("/x");
    const servers = otherShim.mcpServers as Record<string, { env: Record<string, string> }>;
    const shim = servers["myco-osworld"] as { env: Record<string, string> };
    expect(
      errors({
        launch: {
          mcpServers: {
            "myco-osworld": { ...shim, env: { ...shim.env, MYCO_OSWORLD_RUN_ID: "plumb-other" } },
          },
        },
      }),
    ).toEqual(["ROUTE_LAUNCH_REFUSED"]);
  });

  it("N1 and N2: requires the route's episode record, showing the subscription login and no harness fault", () => {
    const errors = (spec: RunSpec) => evaluate(runDir(spec)).errors;
    expect(errors({ episode: null })).toEqual(["EPISODE_RECORD_MISSING"]);
    expect(errors({ episode: ["{not json"] })).toEqual(["EPISODE_RECORD_MALFORMED"]);
    expect(errors({ episode: [{ ...EPISODE[0], runId: "plumb-other" }] })).toEqual([
      "EPISODE_RECORD_MALFORMED",
    ]);
    expect(
      errors({ episode: [EPISODE[0], ep("init", 0, 1, { apiKeySource: "ANTHROPIC_API_KEY" })] }),
    ).toEqual(["KEY_SOURCE_NOT_SUBSCRIPTION"]);
    expect(errors({ episode: [EPISODE[0], EPISODE[2]] })).toEqual(["KEY_SOURCE_NOT_SUBSCRIPTION"]);
    expect(
      errors({
        episode: [...EPISODE.slice(0, 2), ep("harness-fault", 1, 9, { code: "RELAY_UNAVAILABLE" })],
      }),
    ).toEqual(["HARNESS_FAULT:RELAY_UNAVAILABLE"]);
  });

  it("ruling (b): a manifest over the ruled cap is refused", () => {
    const errors = (spec: RunSpec) => evaluate(runDir(spec)).errors;
    expect(errors({ manifest: { maxSteps: 51 }, launch: { stepBudget: 51 } })).toEqual(
      expect.arrayContaining(["BUDGET_OVER_RULED_CAP"]),
    );
    expect(errors({ manifest: { taskTimeoutS: 1801 } })).toEqual(["BUDGET_OVER_RULED_CAP"]);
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

  it("(b) requires a real gate decision after an unsaved Impress close refusal", () => {
    const refusal = check("refuted", false, ["IMPRESS_UNSAVED_CLOSE_TIMEOUT"], 1);
    const gate = (...decisions: unknown[]) => prop(runDir({ decisions }), "gate-fired");

    expect(gate(refusal, VERIFIED)).toEqual([]);
    expect(gate(refusal)).toEqual(["NO_GATE_CHECK"]);
    expect(gate(refusal, { ...VERIFIED, reasonCodes: ["CLAIM_RECORDED"] })).toEqual([
      "GATE_NOT_DECIDED",
    ]);
    expect(gate(refusal, { ...VERIFIED, reasonCodes: ["NOT_A_CODE"] })).toEqual([
      "GATE_CHECK_UNKNOWN_CODE",
    ]);

    for (const invalid of [
      { verdict: "verified", accepted: true },
      { verdict: "uncertain" },
      { accepted: true },
      { reasonCodes: ["CLOSE_TIMEOUT"] },
      { reasonCodes: refusal.reasonCodes[0] },
      { reasonCodes: [...refusal.reasonCodes, "ORACLE_PASS"] },
      { reasonCodes: [...refusal.reasonCodes, ...refusal.reasonCodes] },
      { reasonCodes: [...refusal.reasonCodes, null] },
      { apiVersion: "myco.gate/v2" },
      { schema: "myco.osworld.self-check/1" },
      { seq: 2 },
      { taskId: "other" },
      { runId: "plumb-other" },
      { arm: "no-gate" },
      { probe: "ok" },
    ]) {
      expect(gate({ ...refusal, ...invalid }, VERIFIED), JSON.stringify(invalid)).not.toEqual([]);
    }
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
      prop(
        runDir({
          stamp: (s) => {
            (s.harness as Record<string, unknown>).commit = "f".repeat(40);
          },
        }),
        "evaluator-scored",
      ),
    ).toEqual(["HARNESS_COMMIT_MISMATCH"]);
    const noStamp = evaluate(runDir({ stamp: null }));
    expect(noStamp.errors).toContain("STAMP_MISSING");
    expect(noStamp.properties.find((p) => p.id === "evaluator-scored")?.codes).toEqual([
      "STAMP_MISSING",
    ]);
  });

  it("#1198 round 3 (N9): the grader's runner check runs in production: (c) refuses a null-digest runner stamp and a runner digest that is not v7's registered one", () => {
    const runner = (digest: unknown, container: unknown) => (s: Record<string, unknown>) => {
      s.runnerImageDigest = digest;
      s.runnerHost = { ...(s.runnerHost as Record<string, unknown>), container };
    };
    // A host launch (null, not in a container) passes.
    expect(prop(runDir(), "evaluator-scored")).toEqual([]);
    // A trial in the runner image that recorded no digest (the B3 shape) is refused.
    expect(prop(runDir({ stamp: runner(null, true) }), "evaluator-scored")).toEqual([
      "RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED",
    ]);
    // A runner digest is held to the current pre-registration's runnerImageDigest: while v7
    // holds the placeholder, every runner trial is refused; once filled, any other digest is.
    const registered = r1RegisteredRunnerImageDigest();
    const other =
      registered === `sha256:${"9".repeat(64)}`
        ? `sha256:${"8".repeat(64)}`
        : `sha256:${"9".repeat(64)}`;
    expect(prop(runDir({ stamp: runner(other, true) }), "evaluator-scored")).toEqual([
      "RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED",
    ]);
    // Contradictions and malformed shapes refuse too.
    for (const edit of [runner(other, false), runner(null, "false"), runner([other], true)])
      expect(prop(runDir({ stamp: edit }), "evaluator-scored")).toEqual([
        "RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED",
      ]);
  });

  it("#1091: (c) reads the R1 launcher's run stamp through the R1 grader, so the stamp stays bound to its run, task, result path and desktop ledger", () => {
    // The pre-#1091 flat harness stamp is not a run stamp: alone, the run has no stamp.
    const legacy = runDir({ stamp: null });
    writeFileSync(join(legacy, "harness-stamp.json"), JSON.stringify(pinnedStamp()));
    expect(evaluate(legacy).errors).toContain("STAMP_MISSING");
    // Another run's or another task's stamp, an edited stamp, or another result path.
    const scored = (edit: (s: Record<string, unknown>) => void) =>
      prop(runDir({ stamp: edit }), "evaluator-scored");
    expect(
      scored((s) => {
        s.runId = "plumb-other";
      }),
    ).toEqual(["RUN_STAMP_OTHER_RUN"]);
    expect(
      scored((s) => {
        s.taskId = "2cd43775-7085-45d8-89fa-9e35c0a915cf";
      }),
    ).toEqual(expect.arrayContaining(["RUN_STAMP_OTHER_TASK"]));
    expect(
      scored((s) => {
        s.resultTxt = "claude_computer_use/screenshot/claude-opus-5-5/other/x/result.txt";
      }),
    ).toEqual(["RUN_STAMP_RESULT_PATH"]);
    const edited = runDir();
    const p = join(edited, STAMP_FILE);
    writeFileSync(p, readFileSync(p, "utf8").replace('"gate-before-done"', '"no-gate"'));
    expect(prop(edited, "evaluator-scored")).toEqual(["RUN_STAMP_DIGEST_MISMATCH"]);
    // The desktop ledger must hold one digest bound to this stamp.
    const noLedger = runDir();
    rmSync(join(noLedger, DESKTOP_LEDGER_FILE));
    expect(prop(noLedger, "evaluator-scored")).toEqual(
      expect.arrayContaining(["IMAGE_DIGEST_MISSING"]),
    );
    const otherLedger = runDir();
    writeFileSync(
      join(otherLedger, DESKTOP_LEDGER_FILE),
      readFileSync(join(otherLedger, DESKTOP_LEDGER_FILE), "utf8").replace(
        /"runStamp":"[0-9a-f]+"/,
        `"runStamp":"${"0".repeat(64)}"`,
      ),
    );
    expect(prop(otherLedger, "evaluator-scored")).toEqual(
      expect.arrayContaining(["DESKTOP_LEDGER_OTHER_RUN"]),
    );
    // Upstream's outputs at the run directory's root (the pre-#1091 --result_dir) are no trial.
    const atRoot = runDir();
    renameSync(
      join(atRoot, RESULTS_DIR, "claude_computer_use"),
      join(atRoot, "claude_computer_use"),
    );
    expect(evaluate(atRoot).errors).toContain("NO_TRIAL");
    // A run directory not named by its run id (a copied or renamed directory).
    const renamed = runDir();
    const moved = join(dirname(renamed), "plumb-renamed");
    renameSync(renamed, moved);
    expect(prop(moved, "evaluator-scored")).toEqual(["RUN_STAMP_OTHER_RUN"]);
    // Every staged module is checked against its pin (#1103): none is taken as stamped.
    expect(
      scored((s) => {
        (s.imports as { staged: Record<string, string> }).staged["hf_asset_pin.py"] = "0".repeat(
          64,
        );
      }),
    ).toEqual(["IMPORT_STAGED_MODIFIED:hf_asset_pin.py"]);
    // The pinned fleet provider is named myco_*.py too: it is still checked, never stood in.
    expect(
      scored((s) => {
        (s.imports as { staged: Record<string, string> }).staged["myco_fleet_provider.py"] =
          "3".repeat(64);
      }),
    ).toEqual(["IMPORT_STAGED_MODIFIED:myco_fleet_provider.py"]);
    expect(
      scored((s) => {
        Object.assign((s.imports as { staged: Record<string, string> }).staged, {
          "myco_done_gate.py": "1".repeat(64),
          "sitecustomize.py": "2".repeat(64),
        });
      }),
    ).toEqual(["IMPORT_STAGED_UNEXPECTED:sitecustomize.py", "IMPORT_STAGED_MODIFIED:done-hook"]);
  });

  it("#1103: (c) holds the route, DONE hook and capture modules to their pins, never to the stamp's digest (#1097 N2)", () => {
    expect(prop(runDir(), "evaluator-scored")).toEqual([]);
    // The route and capture modules by name, and the DONE hook (pinned by digest only) under
    // its neutral label.
    expect(Object.keys(EXTRA_MODULE_PINS)).toHaveLength(Object.keys(ROUTE_MODULES).length + 1);
    for (const [name, label] of Object.keys(EXTRA_MODULE_PINS).map(
      (n) => [n, n === DONE_HOOK_NAME ? DONE_HOOK.label : n] as const,
    )) {
      const staged = (s: Record<string, unknown>) =>
        (s.imports as { staged: Record<string, string> }).staged;
      // The stamp records the module at another digest: a plumbing PASS must prove the
      // committed module ran, so the check fails (c) and the run.
      const changed = runDir({
        stamp: (s) => {
          staged(s)[name] = "1".repeat(64);
        },
      });
      expect(prop(changed, "evaluator-scored"), name).toEqual([`IMPORT_STAGED_MODIFIED:${label}`]);
      expect(evaluate(changed).pass, name).toBe(false);
      const dropped = runDir({ stamp: (s) => Reflect.deleteProperty(staged(s), name) });
      expect(prop(dropped, "evaluator-scored"), name).toEqual([`IMPORT_STAGED_MISSING:${label}`]);
    }
  });

  it("#1103 F3: (c) fails when the route file on disk is not the one the run stamp records", () => {
    const dir = runDir();
    const route = join(dir, ROUTE_FILE);
    const original = readFileSync(route, "utf8");
    // The stamp binds the plan's own route file, as the launcher writes it.
    const stamp = JSON.parse(readFileSync(join(dir, STAMP_FILE), "utf8"));
    expect(stamp.routeSha256).toBe(createHash("sha256").update(original).digest("hex"));
    writeFileSync(route, original.replace('"stepBudget": 15', '"stepBudget": 50'));
    expect(readFileSync(route, "utf8")).not.toBe(original);
    expect(prop(dir, "evaluator-scored")).toEqual(["ROUTE_FILE_MODIFIED"]);
    expect(evaluate(dir).pass).toBe(false);
    rmSync(route);
    expect(prop(dir, "evaluator-scored")).toEqual(["ROUTE_FILE_MISSING"]);
    writeFileSync(route, original);
    expect(evaluate(dir).pass).toBe(true);
    // A stamp without the route digest is refused, even re-signed.
    expect(
      prop(runDir({ stamp: (s) => Reflect.deleteProperty(s, "routeSha256") }), "evaluator-scored"),
    ).toEqual(["RUN_STAMP_NO_ROUTE"]);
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
    // #1094: a manifest on any model but the pre-registered R1 model is refused, even when the
    // route's launch record is bound to that same model.
    expect(
      errors({
        manifest: { modelId: "claude-opus-5-5" },
        launch: { modelId: "claude-opus-5-5" },
      }),
    ).toContain("MODEL_NOT_PREREGISTERED");
    expect(errors({ manifest: { modelId: "claude-opus-5-5" } })).toContain(
      "MODEL_NOT_PREREGISTERED",
    );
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
