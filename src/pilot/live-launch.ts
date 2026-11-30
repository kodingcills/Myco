/**
 * The live `launch` of the R1 pilot and of the corrections A/B (TIF-274), shared by
 * `scripts/m2-r1-pilot.ts` and `scripts/m2-corrections-ab-run.ts`. A launch starts real trials
 * only when every precondition holds; otherwise it refuses (exit 3) with each reason, before
 * any VM, guest channel or `claude` process is touched.
 *
 * Preconditions, both runners:
 *  - the subscription preflight: no API-path credential NAME in the environment (values are
 *    never read), and none in the agent's environment allowlist (`claudeDriver` refuses too);
 *  - the explicit `--launch-real-trials` flag and the sha256 the runner's `plan` printed;
 *  - the VM session lock is held by an ancestor (`scripts/vm-session.sh -- node --import tsx
 *    ...`), so the per-trial reset accepts it and nothing else drives the VM meanwhile;
 *  - concurrency 1 (one trial VM);
 *  - #604 F1, only once all of the above hold: `claude auth status` passes under the agent's
 *    allowlisted environment (`agentAuthRefusals`; output never read, codes only), before the
 *    run directory, the heartbeat, the VM backend or any trial.
 * The A/B adds every `liveAbRefusals` precondition (pre-registration committed, the lead's GO
 * file, the gate can read the tasks' format, #518's vocabulary, #546's cold-boot guard), and
 * `runAbStage` / `runPilot` re-check them inside the runner, so this module cannot skip them.
 *
 * A live run keeps the runner's semantics: the durable ledger and `--resume` by re-running the
 * same command, PAUSE files, the #563 sticky halts. It writes a watchdog-friendly heartbeat,
 * `<out>/live-status.json` (atomic rewrite; `pid`, `state`, `updatedAt` refreshed every
 * `heartbeatMs` and on every log line), so a detached run (`nohup ... &`) can be watched.
 *
 * Exit codes: 0 complete, 3 refused, 4 paused / incomplete / halted, 5 fail-closed stop on the
 * subscription (`auth`, `billing`, `api-key`), 6 two identical harness failures in a row,
 * 7 the subscription's usage limit (`usage-limit`; stops at once, no retry, no attempt spent;
 * the report says it must go to the lead).
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchmarkTask } from "../benchmark/taskset.ts";
import {
  type AbRunResult,
  type AbStage,
  checkedArmConfigs,
  type LoadedPrereg,
  liveAbRefusals,
  runAbStage,
  stageRoot,
} from "./ab.ts";
import { AUTH_PREFLIGHT_TIMEOUT_MS, claudeAuthPreflight } from "./auth-preflight.ts";
import { apiKeyPathRefusal, type SpawnFn } from "./claude-transport.ts";
import { configSha256, type PilotConfig } from "./config.ts";
import { COST_BASIS } from "./cost.ts";
import { preflightRefusal, subscriptionPreflight } from "./launch.ts";
import { loadLedger, PROGRESS_FILE, pilotStatus } from "./ledger.ts";
import {
  evaluatePlumbingRun,
  type PlumbingResult,
  plumbingLaunchRefusals,
  resolveTrialBase,
} from "./plumbing.ts";
import { type PilotRunResult, runPilot, type StopCode } from "./runner.ts";
import { liveVmDriver, type VmBackend } from "./vm-capture.ts";

export const LIVE_STATUS_FILE = "live-status.json";
export const LIVE_STATUS_SCHEMA = "myco.pilot.live-status/1" as const;

export const EXIT = {
  complete: 0,
  refused: 3,
  paused: 4,
  subscriptionStop: 5,
  repeatFailure: 6,
  usageLimit: 7,
} as const;

/** What the operator sees on a usage-limit stop (stderr and the heartbeat), besides exit 7. */
export const USAGE_LIMIT_REPORT =
  "USAGE LIMIT: the subscription's usage limit stopped the run (exit 7; no retry, no attempt spent). This must go to the lead: do not resume until the lead decides.";

/** The CLI exit code for a run result (see the header). */
export function exitCodeFor(r: {
  readonly status: string;
  readonly stopCode: StopCode | null;
}): number {
  if (r.stopCode === "usage-limit") return EXIT.usageLimit;
  if (r.stopCode === "repeat-failure") return EXIT.repeatFailure;
  if (r.stopCode !== null) return EXIT.subscriptionStop;
  return r.status === "complete" ? EXIT.complete : EXIT.paused;
}

/** Everything a live launch reaches outside the process. The CLIs pass the real ones. */
export interface LiveDeps {
  /** The parent environment; only NAMES are checked, and it is passed to `claude` by allowlist. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether an ancestor holds the VM lock (`lockOwnedByAncestor`). */
  readonly vmLockOwned: () => boolean;
  /** Built only after every precondition holds. */
  readonly vmBackend: () => VmBackend;
  readonly spawn: SpawnFn;
  readonly claudeCommand: string;
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly heartbeatMs?: number;
  /** #604 F1: the `claude auth status` timeout (default `AUTH_PREFLIGHT_TIMEOUT_MS`). */
  readonly authTimeoutMs?: number;
}

export interface LiveLaunchResult {
  readonly exitCode: number;
  readonly refusals: readonly string[];
  readonly result: PilotRunResult | AbRunResult | null;
}

/** The preconditions this module adds (lock, concurrency, the allowlist); [] when all hold. */
export function vmLaunchRefusals(
  deps: Pick<LiveDeps, "env" | "vmLockOwned">,
  config: Pick<PilotConfig, "pacing" | "childEnvAllowlist">,
): string[] {
  const out: string[] = [];
  const pre = subscriptionPreflight(Object.keys(deps.env));
  if (!pre.ok) out.push(preflightRefusal(pre));
  const allow = apiKeyPathRefusal({ envAllowlist: config.childEnvAllowlist });
  if (allow !== null) out.push(allow);
  if (!deps.vmLockOwned())
    out.push(
      "the VM session lock is not held: run the launch under scripts/vm-session.sh -- node --import tsx <runner> launch ... (FD 9 must reach the runner)",
    );
  if (config.pacing.concurrency !== 1)
    out.push(`a live VM run needs concurrency 1 (one trial VM), not ${config.pacing.concurrency}`);
  return out;
}

/**
 * #604 F1 on every live launch: the agent's login (`claude auth status`, under the agent's
 * allowlisted environment, output never read). Called only once every local precondition holds,
 * so a refusal for a local reason spawns no `claude`, and before the run directory, the
 * heartbeat, the VM backend or any trial. [] when logged in; otherwise the code alone.
 */
export async function agentAuthRefusals(
  deps: Pick<LiveDeps, "env" | "spawn" | "claudeCommand" | "authTimeoutMs">,
  config: Pick<PilotConfig, "childEnvAllowlist">,
): Promise<string[]> {
  const code = await claudeAuthPreflight({
    spawn: deps.spawn,
    command: deps.claudeCommand,
    env: deps.env,
    envAllowlist: config.childEnvAllowlist,
    timeoutMs: deps.authTimeoutMs ?? AUTH_PREFLIGHT_TIMEOUT_MS,
  });
  return code === null ? [] : [code];
}

/** The heartbeat file: rewritten atomically, so a watcher never reads half a file. */
export class LiveStatus {
  private readonly path: string;
  private readonly startedAt: string;
  private lastLog: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    dir: string,
    private readonly runner: "r1-pilot" | "r1-plumbing" | "corrections-ab",
    private readonly now: () => number,
    heartbeatMs: number,
  ) {
    this.path = join(resolve(dir), LIVE_STATUS_FILE);
    this.startedAt = new Date(now()).toISOString();
    this.write({ state: "running" });
    this.timer = setInterval(() => this.write({ state: "running" }), heartbeatMs);
    this.timer.unref?.();
  }

  log(line: string): void {
    this.lastLog = line;
    this.write({ state: "running" });
  }

  finish(fields: Record<string, unknown>): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.write({ state: "finished", ...fields });
  }

  private write(fields: Record<string, unknown>): void {
    const body = {
      schema: LIVE_STATUS_SCHEMA,
      runner: this.runner,
      pid: process.pid,
      startedAt: this.startedAt,
      updatedAt: new Date(this.now()).toISOString(),
      lastLog: this.lastLog,
      costBasis: COST_BASIS,
      ...fields,
    };
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}

function driverFor(
  config: PilotConfig,
  repoRoot: string,
  deps: LiveDeps,
  log: (line: string) => void,
) {
  return liveVmDriver(
    {
      spawn: deps.spawn,
      command: deps.claudeCommand,
      env: deps.env,
      envAllowlist: config.childEnvAllowlist,
    },
    {
      backend: deps.vmBackend(),
      repoRoot,
      trialSnapshot: config.trialSnapshot,
      log,
      ...(deps.now ? { now: deps.now } : {}),
    },
  );
}

export interface R1LaunchOptions {
  readonly config: PilotConfig;
  readonly published: readonly BenchmarkTask[];
  readonly outDir: string;
  readonly repoRoot: string;
  readonly oracleSources: readonly string[];
  readonly launchRealTrials: boolean;
  readonly planSha256: string | undefined;
  /**
   * #756: the directory of a passing plumbing check for this plan and trial base
   * (`--plumbing-dir`). Required: without one the measured launch refuses.
   */
  readonly plumbingDir: string | undefined;
}

/**
 * #756: the measured run's plumbing precondition. The trial base is the plan's `trialSnapshot`
 * (#770), checked with the environment's variable NAMES; the plumbing directory is re-evaluated from its
 * recorded files (`plumbingLaunchRefusals`).
 */
export function measuredPlumbingRefusals(
  plumbingDir: string | undefined,
  o: {
    readonly planSha256: string;
    readonly trialSnapshot: string;
    readonly outDir: string;
    readonly env: LiveDeps["env"];
  },
): string[] {
  const base = resolveTrialBase(o.trialSnapshot, Object.keys(o.env));
  if ("refusal" in base) return [base.refusal];
  return plumbingLaunchRefusals(plumbingDir, {
    planSha256: o.planSha256,
    trialBase: base.trialBase,
    outDir: o.outDir,
  });
}

/** The R1 pilot's live launch: a measured run, so it needs a passing plumbing check (#756). */
export async function launchR1Live(
  opts: R1LaunchOptions,
  deps: LiveDeps,
): Promise<LiveLaunchResult> {
  const refusals: string[] = [];
  if (!opts.launchRealTrials || opts.planSha256 !== configSha256(opts.config))
    refusals.push(
      "a real launch needs --launch-real-trials and --plan-sha256 <the configSha256 printed above>",
    );
  refusals.push(...vmLaunchRefusals(deps, opts.config));
  refusals.push(
    ...measuredPlumbingRefusals(opts.plumbingDir, {
      planSha256: configSha256(opts.config),
      trialSnapshot: opts.config.trialSnapshot,
      outDir: opts.outDir,
      env: deps.env,
    }),
  );
  if (refusals.length > 0) return { exitCode: EXIT.refused, refusals, result: null };
  const auth = await agentAuthRefusals(deps, opts.config);
  if (auth.length > 0) return { exitCode: EXIT.refused, refusals: auth, result: null };

  const now = deps.now ?? Date.now;
  // The heartbeat is the first write into the run directory, so a fresh `--out` must exist
  // before it (TIF-274). Recursive mkdir is a no-op on an existing directory: a resume keeps
  // its ledger untouched.
  mkdirSync(opts.outDir, { recursive: true });
  const status = new LiveStatus(opts.outDir, "r1-pilot", now, deps.heartbeatMs ?? 60_000);
  const runLog = (l: string) => {
    status.log(l);
    deps.log(l);
  };
  let result: PilotRunResult | null = null;
  try {
    result = await runPilot({
      config: opts.config,
      published: opts.published,
      outDir: opts.outDir,
      repoRoot: opts.repoRoot,
      oracleSources: opts.oracleSources,
      driver: driverFor(opts.config, opts.repoRoot, deps, runLog),
      plannerModelId: opts.config.model,
      liveLaunchSha256: configSha256(opts.config),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      now,
      log: runLog,
    });
    const exitCode = exitCodeFor(result);
    if (exitCode === EXIT.usageLimit) {
      status.log(USAGE_LIMIT_REPORT);
      deps.log(USAGE_LIMIT_REPORT);
    }
    const progress = pilotStatus(loadLedger(join(opts.outDir, PROGRESS_FILE)));
    status.finish({ exitCode, result, costEstimate: progress.costEstimate });
    return { exitCode, refusals: [], result };
  } catch (error) {
    status.finish({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

export interface R1PlumbingLaunchOptions {
  readonly config: PilotConfig;
  readonly published: readonly BenchmarkTask[];
  /** A fresh directory for the one plumbing trial (never a measured run's directory). */
  readonly outDir: string;
  readonly repoRoot: string;
  readonly oracleSources: readonly string[];
  readonly launchRealTrials: boolean;
  readonly planSha256: string | undefined;
}

/**
 * #756: the Windows VM path's plumbing check, live: exactly ONE trial (the plan's first), serial,
 * under every precondition of the measured launch except the plumbing one. It records the plan
 * hash and the trial base in the ledger header, labels its row `plumbing: true`, and returns
 * the check evaluated from the recorded files. The grade is added afterwards by the separate
 * grader (`grades.jsonl`), then `plumbing-check` gives the verdict the measured launch needs.
 */
export async function launchR1Plumbing(
  opts: R1PlumbingLaunchOptions,
  deps: LiveDeps,
): Promise<LiveLaunchResult & { readonly plumbing: PlumbingResult | null }> {
  const refusals: string[] = [];
  if (!opts.launchRealTrials || opts.planSha256 !== configSha256(opts.config))
    refusals.push(
      "a real launch needs --launch-real-trials and --plan-sha256 <the configSha256 printed above>",
    );
  refusals.push(...vmLaunchRefusals(deps, opts.config));
  const base = resolveTrialBase(opts.config.trialSnapshot, Object.keys(deps.env));
  if ("refusal" in base) refusals.push(base.refusal);
  if (refusals.length > 0 || "refusal" in base)
    return { exitCode: EXIT.refused, refusals, result: null, plumbing: null };
  const auth = await agentAuthRefusals(deps, opts.config);
  if (auth.length > 0)
    return { exitCode: EXIT.refused, refusals: auth, result: null, plumbing: null };

  const now = deps.now ?? Date.now;
  mkdirSync(opts.outDir, { recursive: true });
  const status = new LiveStatus(opts.outDir, "r1-plumbing", now, deps.heartbeatMs ?? 60_000);
  const runLog = (l: string) => {
    status.log(l);
    deps.log(l);
  };
  try {
    const result = await runPilot({
      config: opts.config,
      published: opts.published,
      outDir: opts.outDir,
      repoRoot: opts.repoRoot,
      oracleSources: opts.oracleSources,
      driver: driverFor(opts.config, opts.repoRoot, deps, runLog),
      plannerModelId: opts.config.model,
      liveLaunchSha256: configSha256(opts.config),
      plumbing: { trialBase: base.trialBase },
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      now,
      log: runLog,
    });
    const exitCode = exitCodeFor(result);
    const plumbing = evaluatePlumbingRun(opts.outDir);
    status.finish({ exitCode, result, plumbingPass: plumbing.pass });
    return { exitCode, refusals: [], result, plumbing };
  } catch (error) {
    status.finish({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

export interface AbLaunchOptions {
  readonly loaded: LoadedPrereg;
  readonly stage: AbStage;
  readonly published: readonly BenchmarkTask[];
  readonly outRoot: string;
  readonly repoRoot: string;
  readonly oracleSources: readonly string[];
  readonly launchRealTrials: boolean;
  readonly planSha256: string | undefined;
  /**
   * #756: a passing plumbing check for THIS stage's plan hash and the trial base. The A/B runs
   * live trials on the Windows VM path, so it is held to the same precondition as the R1
   * measured launch; no A/B plumbing mode exists yet, so a live A/B is refused until one does.
   */
  readonly plumbingDir: string | undefined;
}

/**
 * Seams for the A/B launch. `launch` passes none; #676's `stage0` (`src/pilot/ab-stage0.ts`)
 * passes `runStage` only, the real `runAbStage` with its driver wrapped (transport-error stop),
 * and never `refusals`. Tests pass either.
 */
export interface AbLaunchSeams {
  readonly refusals?: typeof liveAbRefusals;
  readonly runStage?: typeof runAbStage;
  /**
   * #604 F1: set only by `stage0`, which has just run the same `agentAuthRefusals` check itself
   * (after its commit gate). Every other caller leaves it unset, so `launch --stage N` runs it.
   */
  readonly authPreflighted?: true;
}

/** The corrections A/B's live launch (one stage). */
export async function launchAbLive(
  opts: AbLaunchOptions,
  deps: LiveDeps,
  seams: AbLaunchSeams = {},
): Promise<LiveLaunchResult> {
  const { on } = checkedArmConfigs(opts.loaded, opts.stage, opts.published, opts.repoRoot);
  const refusals = (seams.refusals ?? liveAbRefusals)({
    repoRoot: opts.repoRoot,
    loaded: opts.loaded,
    stage: opts.stage,
    published: opts.published,
    launchRealTrials: opts.launchRealTrials,
    ...(opts.planSha256 === undefined ? {} : { liveLaunchSha256: opts.planSha256 }),
  });
  refusals.push(...vmLaunchRefusals(deps, on));
  refusals.push(
    ...measuredPlumbingRefusals(opts.plumbingDir, {
      planSha256: opts.planSha256 ?? "",
      trialSnapshot: on.trialSnapshot,
      outDir: stageRoot(opts.outRoot, opts.stage),
      env: deps.env,
    }),
  );
  if (refusals.length > 0) return { exitCode: EXIT.refused, refusals, result: null };
  if (seams.authPreflighted !== true) {
    const auth = await agentAuthRefusals(deps, on);
    if (auth.length > 0) return { exitCode: EXIT.refused, refusals: auth, result: null };
  }

  const now = deps.now ?? Date.now;
  const root = stageRoot(opts.outRoot, opts.stage);
  mkdirSync(root, { recursive: true });
  const status = new LiveStatus(root, "corrections-ab", now, deps.heartbeatMs ?? 60_000);
  const runLog = (l: string) => {
    status.log(l);
    deps.log(l);
  };
  try {
    const result = await (seams.runStage ?? runAbStage)({
      repoRoot: opts.repoRoot,
      published: opts.published,
      loaded: opts.loaded,
      stage: opts.stage,
      outRoot: opts.outRoot,
      driver: driverFor(on, opts.repoRoot, deps, runLog),
      plannerModelId: on.model,
      oracleSources: opts.oracleSources,
      ...(opts.planSha256 === undefined ? {} : { liveLaunchSha256: opts.planSha256 }),
      launchRealTrials: true,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      now,
      log: runLog,
    });
    const exitCode = exitCodeFor(result);
    if (exitCode === EXIT.usageLimit) {
      status.log(USAGE_LIMIT_REPORT);
      deps.log(USAGE_LIMIT_REPORT);
    }
    status.finish({ exitCode, result });
    return { exitCode, refusals: [], result };
  } catch (error) {
    status.finish({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
