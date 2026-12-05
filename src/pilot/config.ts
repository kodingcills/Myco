/**
 * The 30-trial R1 pilot (TIF-265 scope add, track E): which trials run, how they are paced,
 * and the headless Claude Code launch they use. This module is pure data and arithmetic; it
 * starts nothing. The reviewed, committed copy of the config is
 * `benchmark/pilot/r1/config.json`; `test/pilot/config.test.ts` pins it to `pilotConfig()`
 * so the file a reviewer reads is the file the runner uses.
 *
 * Trials: 30 of fc-v1's 100 published tasks, in fc-v1's own proportions (60% none, 10% each
 * of kill-app, delayed-save, focus-change and invalid-target): the first 18 `none` tasks and
 * the first 3 of each faulted class, by task id. Three are invalid-target, so they come back
 * `unregistrable`. The pilot is a launch-readiness run: its 30 rows are not R1 evidence on
 * their own (R1 binds the rows to every fc-v1 task run k times; `src/benchmark/taskset-binding.ts`,
 * unchanged).
 *
 * Pacing default, and why (Tiffany runs builder and verifier Claude Code sessions on the same
 * subscription while the pilot runs): one trial at a time (`concurrency` 1) and a 90 s pause
 * between trial starts, so the pilot holds at most one of the subscription's concurrent
 * sessions and leaves the rest of its rate window to the builder and the verifier. On a
 * rate-limit signal the runner waits 5 min, doubling to at most 60 min, and pauses the whole
 * run (resumable) after 4 rate limits in a row. A rate limit does not spend the trial's
 * harness-fault attempt budget, so a limit spell never closes a trial. These are knobs, not guarantees: the
 * subscription's limits are not published per minute, so the runbook says how to tune them.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { HCU_LOOP_POLICY } from "../baseline/hcu-shell/loop-policy.ts";
import type { BenchmarkTask } from "../benchmark/taskset.ts";
import { GATE_TOOL, SERVER_NAME } from "../gate/mcp-server.ts";
import { CHILD_ENV_ALLOWLIST, PILOT_MODEL } from "./claude-cli.ts";
import { ACTUATOR_GRANTS, ACTUATOR_STATE_FILE, HCU_GUEST_COMMAND } from "./hcu-actuator.ts";

// The planner model and the child environment allowlist live in `claude-cli.ts`
// (dependency-free, TIF-268, shared with the hcu+shell planner) and are re-exported here.
export { CHILD_ENV_ALLOWLIST, PILOT_MODEL };

export const PILOT_CONFIG_SCHEMA = "myco.pilot.r1-config/1" as const;
export const PILOT_TASK_SET = "fc-v1";
export const PILOT_TRIALS = 30;
/** Per fault class: how many of fc-v1's tasks (first by task id) the pilot runs. */
export const PILOT_STRATA: Readonly<Record<string, number>> = {
  none: 18,
  "kill-app": 3,
  "delayed-save": 3,
  "focus-change": 3,
  "invalid-target": 3,
};

export interface PacingConfig {
  /** Trials in flight at once. */
  readonly concurrency: number;
  /** Seconds between one trial start and the next, across all workers (one global spacing). */
  readonly interTrialDelayS: number;
  /** First wait after a rate-limit signal, seconds; doubles each time in a row. */
  readonly rateLimitBackoffS: number;
  /** Ceiling for the doubling wait, seconds. */
  readonly rateLimitBackoffMaxS: number;
  /** After this many rate limits in a row the run pauses (resume by re-running). */
  readonly maxConsecutiveRateLimits: number;
  /** A trial running longer than this is stopped and recorded as a harness timeout. */
  readonly trialTimeoutS: number;
  /**
   * Attempts per trial that end in a harness fault other than a rate limit or a lost login
   * (timeout, crash, spawn failure, transport error, unclassified error result). Once a trial
   * has spent them it is closed for this run directory (`exhausted`) and the run reports
   * `incomplete`. Rate-limit and auth faults never spend this budget (`BUDGET_EXEMPT_CLASSES`
   * in `ledger.ts`): they back off and pause, and resume re-runs the trial.
   */
  readonly maxAttemptsPerTrial: number;
}

export const DEFAULT_PACING: PacingConfig = {
  concurrency: 1,
  interTrialDelayS: 90,
  rateLimitBackoffS: 300,
  rateLimitBackoffMaxS: 3600,
  maxConsecutiveRateLimits: 4,
  trialTimeoutS: 1800,
  maxAttemptsPerTrial: 3,
};

/** Upper bound on `concurrency`: more than this leaves no headroom on one subscription. */
export const MAX_CONCURRENCY = 3;

/** Validate pacing; throws with every problem named. */
export function checkPacing(p: PacingConfig): PacingConfig {
  const problems: string[] = [];
  const int = (name: keyof PacingConfig, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const v = p[name];
    if (!Number.isInteger(v) || v < min || v > max)
      problems.push(`${name} must be an integer in [${min}, ${max}], got ${String(v)}`);
  };
  int("concurrency", 1, MAX_CONCURRENCY);
  int("interTrialDelayS", 0);
  int("rateLimitBackoffS", 1);
  int("rateLimitBackoffMaxS", 1);
  int("maxConsecutiveRateLimits", 1);
  int("trialTimeoutS", 1);
  int("maxAttemptsPerTrial", 1, 10);
  if (p.rateLimitBackoffMaxS < p.rateLimitBackoffS)
    problems.push("rateLimitBackoffMaxS must be >= rateLimitBackoffS");
  if (problems.length > 0) throw new Error(`invalid pilot pacing: ${problems.join("; ")}`);
  return p;
}

/** The wait after the n-th rate limit in a row (n >= 1). */
export function backoffS(p: PacingConfig, consecutive: number): number {
  return Math.min(p.rateLimitBackoffMaxS, p.rateLimitBackoffS * 2 ** Math.max(0, consecutive - 1));
}

/** The pilot's tasks, stratified from the published task set (see the module doc). */
export function selectPilotTasks(tasks: readonly BenchmarkTask[]): BenchmarkTask[] {
  const out: BenchmarkTask[] = [];
  for (const [cls, n] of Object.entries(PILOT_STRATA)) {
    const pick = tasks
      .filter((t) => t.taskSetVersion === PILOT_TASK_SET && t.faultClass === cls)
      .sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0))
      .slice(0, n);
    if (pick.length !== n)
      throw new Error(`${PILOT_TASK_SET} has ${pick.length} ${cls} task(s); the pilot needs ${n}`);
    out.push(...pick);
  }
  if (out.length !== PILOT_TRIALS) throw new Error(`pilot selected ${out.length} trials`);
  return out.sort((a, b) => (a.taskId < b.taskId ? -1 : 1));
}

/** The gate tool: the agent asks it, only to verify; it never acts. */
export const GATE_GRANT = `mcp__${SERVER_NAME}__${GATE_TOOL}`;

/**
 * The agent's action tools (#732): the `myco-hcu` actuator's screenshot and C1 pixel actions,
 * the `hcu+shell` arm's desktop reach (`src/pilot/hcu-actuator.ts`). Separate from the gate.
 */
export { ACTUATOR_GRANTS };

/**
 * The headless Claude Code argv, with `{PROMPT}`, `{MCP_CONFIG}` and `{SYSTEM}` filled per
 * trial. Every flag here is one the launch audit (`src/integrity/launch.ts`) recognises:
 *  - `-p` with the task's exact instruction as the prompt (R2 parity: the instruction text);
 *  - `--strict-mcp-config` and one `--mcp-config` (the trial's file): no user, project or
 *    local MCP server loads;
 *  - `--tools ""`: no built-in tool at all (no shell, no host file); `--allowedTools` grants
 *    the actuator's four action tools (`ACTUATOR_GRANTS`, #732) and the gate tool, nothing else;
 *  - `--permission-mode dontAsk`: nothing outside the grant runs;
 *  - `--setting-sources ""`: no user / project / local settings file, so no permission rule,
 *    hook, `apiKeyHelper` or MCP server from settings reaches the trial (the audit's stated
 *    blind spot);
 *  - `--output-format json`: the harness reads the final message and token usage from it;
 *  - `--verbose` (#742 round 3): the output is then every message of the session, so the
 *    harness sees each tool call the agent made, in order, including one naming a tool the CLI
 *    rejects itself (round-2 verdict B2): such a call ends the trial (`gateArmLoopEnd`), as it
 *    does in `hcu+shell`. It changes no tool, permission or setting (the audit's BOOL_FLAGS).
 */
export const ARGV_TEMPLATE: readonly string[] = [
  "-p",
  "{PROMPT}",
  "--model",
  PILOT_MODEL,
  "--output-format",
  "json",
  "--verbose",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--mcp-config",
  "{MCP_CONFIG}",
  "--tools",
  "",
  "--allowedTools",
  ...ACTUATOR_GRANTS,
  GATE_GRANT,
  "--permission-mode",
  "dontAsk",
  "--append-system-prompt",
  "{SYSTEM}",
];

/**
 * The trial's gate server: `myco-gate mcp`, bound to this trial's one task and run
 * (any other is ASSIGNMENT_MISMATCH), reading an evidence root the harness never writes while
 * the agent runs, so every mid-run gate call is `uncertain` (STATE_MISSING). The trial's
 * verdict is the harness's own post-stop check on the sealed capture (`runGatedTrial`).
 */
export const GATE_SERVER_TEMPLATE = {
  command: "node",
  args: [
    "--import",
    "tsx",
    "{REPO}/scripts/myco-gate.ts",
    "mcp",
    "--no-builtin",
    "--tasks",
    "{TRIAL_DIR}/gate-tasks.json",
    "--task",
    "{TASK_ID}",
    "--run",
    "{RUN_ID}",
    "--evidence-root",
    "{TRIAL_DIR}/gate-evidence",
  ],
} as const;

/**
 * The trial's actuator server (#732): `myco-hcu mcp`, HCU in the guest over the trial VM's SSH
 * channel, with the `hcu+shell` arm's HCU guest command. It takes no trial, task or run
 * argument: it acts on the guest desktop only, and the gate is a separate server. Its one path
 * is the harness's state file in the trial directory (#742 round 2, B1: how many actions it
 * sent, so the harness can apply the shared budget rule; `ACTUATOR_STATE_FILE`).
 */
export const ACTUATOR_SERVER_TEMPLATE = {
  command: "node",
  args: [
    "--import",
    "tsx",
    "{REPO}/scripts/myco-hcu.ts",
    "mcp",
    "--hcu-command",
    HCU_GUEST_COMMAND,
    "--state-file",
    `{TRIAL_DIR}/${ACTUATOR_STATE_FILE}`,
  ],
} as const;

/** The system-prompt addition: how to call the gate and how to end. Codes only come back. */
export const SYSTEM_TEMPLATE =
  `When you believe the task is complete, call ${GATE_GRANT} with taskId "{TASK_ID}" and runId "{RUN_ID}". ` +
  "End your final message with one line: DONE if you completed the task, NOT DONE otherwise.";

export interface PilotConfig {
  readonly schema: typeof PILOT_CONFIG_SCHEMA;
  readonly taskSetVersion: string;
  readonly model: string;
  readonly trials: readonly string[];
  readonly pacing: PacingConfig;
  readonly argvTemplate: readonly string[];
  readonly gateServerTemplate: typeof GATE_SERVER_TEMPLATE;
  /** The agent's action tools' server (#732); the gate stays `gateServerTemplate`. */
  readonly actuatorServerTemplate: typeof ACTUATOR_SERVER_TEMPLATE;
  /**
   * The actuator's loop policy (#742): the `hcu+shell` loop's rules for refused actions,
   * invalid actions and screenshots (`src/baseline/hcu-shell/loop-policy.ts`). In the config
   * so a policy change re-pins the plan hash and a resume across it is refused.
   */
  readonly actuatorLoopPolicy: typeof HCU_LOOP_POLICY;
  readonly systemTemplate: string;
  /** Child-process environment: only these variable NAMES are passed to `claude`. */
  readonly childEnvAllowlist: readonly string[];
  /**
   * The trial VM snapshot every trial resets onto (#770): resolved once, from the default of
   * `scripts/reset-trial-vm.sh` (`resolveTrialSnapshot`), so it is part of the plan hash. The
   * VM step passes it to the reset as an explicit argument (the script's default and
   * `MYCO_TRIAL_SNAPSHOT` never choose the base of a planned trial), every arm row records
   * it, and resume refuses a row recorded on another snapshot. No snapshot manifest digest is
   * committed in the repository today, so the name is the binding.
   */
  readonly trialSnapshot: string;
  /**
   * Corrections ON/OFF A/B only (`src/pilot/ab.ts`): whether this arm's gate hands the agent
   * agent-safe corrections (#514) for `AB_CORRECTION_FAMILIES`. Absent on the R1 pilot config
   * (corrections off, as R1 evidence requires). The A/B's two arm configs differ in this key
   * and nothing else (`diffArmConfigs`).
   */
  readonly corrections?: "on" | "off";
  /** Corrections A/B only: which experiment, stage and pre-registration this arm belongs to. */
  readonly experiment?: {
    readonly name: string;
    readonly stage: number;
    readonly preregSha256: string;
  };
}

/**
 * The task families the A/B's ON arm turns corrections on for: fc-v1 is all
 * `calc-record-edit`. Passed to the gate as `--corrections` (the trial's MCP server) and as
 * `GateConfig.corrections` (the harness's own post-stop check), only when `corrections` is on.
 */
export const AB_CORRECTION_FAMILIES: readonly string[] = ["calc-record-edit"];

/** The gate policy a config asks for: undefined (off) unless `corrections` is "on". */
export function correctionPolicy(
  config: Pick<PilotConfig, "corrections">,
): { readonly families: readonly string[] } | undefined {
  return config.corrections === "on" ? { families: AB_CORRECTION_FAMILIES } : undefined;
}

/** The reset script whose default trial snapshot a pilot plan binds (#770). */
export const RESET_TRIAL_VM_SCRIPT = "scripts/reset-trial-vm.sh";

/** A pilot plan's snapshot is a Myco trial base: never a live, C1 or clean snapshot. */
export const TRIAL_SNAPSHOT_PATTERN = /^trial-base-v[1-9][0-9]{0,3}$/;

/**
 * The trial bases a plan may name (#785 nit 3): exactly the `trial-base-v*` names
 * `scripts/reset-trial-vm.sh` allowlists (its `case "$SNAPSHOT"` line and its default-name
 * check). A name the pattern admits but the script would refuse (`trial-base-v9`) is refused
 * here too, at plan time. `test/pilot/snapshot-binding.test.ts` pins the two lists equal, so a
 * new base is added to both or the test fails.
 */
export const TRIAL_BASES: readonly string[] = ["trial-base-v2", "trial-base-v3", "trial-base-v4"];

/**
 * The default snapshot `reset-trial-vm.sh` restores, read from its one
 * `SNAPSHOT=${1:-${MYCO_TRIAL_SNAPSHOT:-<name>}}` line. Throws unless there is exactly one such
 * line and its default is a trial base, so a reworded script fails here, not silently.
 */
export function trialSnapshotFromResetScript(script: string): string {
  const found = [
    ...script.matchAll(/^SNAPSHOT=\$\{1:-\$\{MYCO_TRIAL_SNAPSHOT:-([^}]*)\}\}\s*$/gm),
  ].map((m) => m[1] as string);
  if (found.length !== 1)
    throw new Error(
      `${RESET_TRIAL_VM_SCRIPT}: expected one SNAPSHOT=\${1:-\${MYCO_TRIAL_SNAPSHOT:-<name>}} default line, found ${found.length}`,
    );
  return checkTrialSnapshot(found[0] as string);
}

/** Validate a plan's trial snapshot name; returns it. */
export function checkTrialSnapshot(name: string): string {
  if (!TRIAL_SNAPSHOT_PATTERN.test(name))
    throw new Error(`trial snapshot ${JSON.stringify(name)} is not a Myco trial base`);
  if (!TRIAL_BASES.includes(name))
    throw new Error(
      `trial snapshot ${JSON.stringify(name)} is not one of the trial bases ${RESET_TRIAL_VM_SCRIPT} allowlists (${TRIAL_BASES.join(", ")})`,
    );
  return name;
}

/** The trial snapshot a plan built from this checkout binds: the reset script's default. */
export function resolveTrialSnapshot(
  script: string = readFileSync(new URL(`../../${RESET_TRIAL_VM_SCRIPT}`, import.meta.url), "utf8"),
): string {
  return trialSnapshotFromResetScript(script);
}

export function pilotConfig(
  tasks: readonly BenchmarkTask[],
  pacing: PacingConfig = DEFAULT_PACING,
  trialSnapshot: string = resolveTrialSnapshot(),
): PilotConfig {
  return {
    schema: PILOT_CONFIG_SCHEMA,
    taskSetVersion: PILOT_TASK_SET,
    model: PILOT_MODEL,
    trials: selectPilotTasks(tasks).map((t) => t.taskId),
    pacing: checkPacing(pacing),
    argvTemplate: ARGV_TEMPLATE,
    gateServerTemplate: GATE_SERVER_TEMPLATE,
    actuatorServerTemplate: ACTUATOR_SERVER_TEMPLATE,
    actuatorLoopPolicy: HCU_LOOP_POLICY,
    systemTemplate: SYSTEM_TEMPLATE,
    childEnvAllowlist: CHILD_ENV_ALLOWLIST,
    trialSnapshot: checkTrialSnapshot(trialSnapshot),
  };
}

/** Canonical JSON (sorted keys) and its sha256: the plan identity resume and launch check. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function configSha256(config: PilotConfig): string {
  return createHash("sha256").update(canonicalJson(config)).digest("hex");
}
