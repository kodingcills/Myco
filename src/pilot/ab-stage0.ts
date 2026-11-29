/**
 * #676: the corrections A/B's Stage 0 as ONE gated, resumable command
 * (`scripts/m2-corrections-ab-run.ts stage0`; runbook: docs/benchmark/pilot-runbook.md,
 * "Stage 0: the one command"). It wraps `launchAbLive` (`src/pilot/live-launch.ts`) and does not
 * change it: every `launch --stage 0` precondition still holds, and `launchAbLive`,
 * `runAbStage` and `runPilot` still re-check theirs. The pre-registration is not changed.
 *
 * What it adds, in this order, before any VM, guest channel or trial `claude` is touched:
 *  1. NEVER FROM 0. The first invocation needs `--start-new` on an empty or missing `--out`.
 *     Every later invocation resumes that directory and refuses `--start-new`. Without
 *     `--start-new` a directory with no live Stage 0 run header is refused (a simulated
 *     directory is never resumed live). Nothing here writes or rewrites a ledger: the runner
 *     appends to it as before.
 *  2. HOLDS. No PAUSE file (the A/B root's, the stage's or an arm's) and no unacknowledged
 *     integrity incident.
 *  3. Every `launch --stage 0` precondition (`liveAbRefusals`, `vmLaunchRefusals`, and #756's
 *     passing plumbing check for this stage's plan hash and trial snapshot), computed with the
 *     very functions and arguments `launchAbLive` uses.
 *  Only when 1-3 hold (so nothing local is left to refuse, and no API-path credential name is
 *  in the environment), the two gates that reach outside the process:
 *  4. The launch commit: the working tree matches HEAD (no staged, unstaged or untracked file;
 *     ignored files do not count), and `ci-required-green` says the required checks of HEAD's
 *     push-to-main CI run all succeeded (the CLI wires the real script and `git`; its tests run
 *     the CLI's entry point with a fake `gh` and `git` on PATH).
 *  5. Only when 4 passes, #604 F1: `claude auth status` with the agent's allowlisted environment and a timeout.
 *     Its output is never read or printed (stdio ignored); its reasons are codes only.
 *
 * Stop rules, on top of the runner's own:
 *  - the first `transport-error` fault writes the stage's PAUSE file before the runner sees
 *    the fault, so the runner records it as a harness fault (never an outcome) and re-runs
 *    nothing; the command logs `STOP transport-error` and exits 5 whatever status the runner
 *    returned (paused, incomplete, repeat-failure, halted or complete), unless the usage limit
 *    also stopped it (exit 7, `stage0TransportExit`). A later invocation is refused until the
 *    operator removes that PAUSE file. The heartbeat (`live-status.json`) is then rewritten
 *    with the command's exit, the runner's (`runnerExitCode`) and the STOP line (N7). If the
 *    PAUSE file cannot be written (any error but an existing file the runner sees, N10; an
 *    EEXIST on a dangling or looping symlink is a failed write, N1), the A/B root's PAUSE
 *    file is written instead when it can be (#825 S1), the write error is thrown to the runner
 *    and LATCHED (#825), the STOP line says `could NOT write`, and the exit is still 5. Before
 *    the trial deadline the runner stops at once. After it, the runner records the write error
 *    as a `timeout` harness fault; then either the root PAUSE file stops it before the next
 *    attempt, or the next attempt's `transport()` throws the latched error, which is fatal
 *    outside the runner's try. Either way no further VM touch, agent or attempt runs in this
 *    invocation, and a resume closes an attempt left open as a crash (never an outcome);
 *  - `auth`, `billing` and `api-key` stop the runner at once (exit 5, unchanged);
 *  - the usage limit is a pause for the lead (exit 7, unchanged);
 *  - a gate miss or a non-cold boot halts (exit 4, unchanged).
 *
 * Exit codes: 0 complete, 3 refused, 4 paused / incomplete / halted, 5 fail-closed stop
 * (transport-error, auth, billing, api-key), 6 two identical harness failures in a row,
 * 7 the usage limit.
 */
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { BenchmarkTask } from "../benchmark/taskset.ts";
import {
  AB_ARMS,
  type AbStage,
  checkedArmConfigs,
  incidentStatus,
  type LoadedPrereg,
  liveAbRefusals,
  runAbStage,
  stageRoot,
} from "./ab.ts";
import { childEnv, HarnessFault, type SpawnFn } from "./claude-cli.ts";
import {
  EXIT,
  LIVE_STATUS_FILE,
  type LiveDeps,
  type LiveLaunchResult,
  launchAbLive,
  measuredPlumbingRefusals,
  vmLaunchRefusals,
} from "./live-launch.ts";
import { PAUSE_FILE, type PilotDriver } from "./runner.ts";

export const STAGE0: AbStage = 0;
/** The run header `runAbStage` writes first into a stage directory. */
export const AB_RUN_HEADER = "ab-run.json";
export const AUTH_PREFLIGHT_TIMEOUT_MS = 30_000;

/** #604 F1's refusal codes (the only text the auth preflight ever produces). */
export type AuthPreflightCode =
  | "AUTH_PREFLIGHT_NOT_LOGGED_IN"
  | "AUTH_PREFLIGHT_TIMEOUT"
  | "AUTH_PREFLIGHT_SPAWN_FAILED";

export interface Stage0Options {
  readonly loaded: LoadedPrereg;
  readonly published: readonly BenchmarkTask[];
  /** The A/B root; Stage 0 runs in `<outRoot>/stage0`. */
  readonly outRoot: string;
  readonly repoRoot: string;
  readonly oracleSources: readonly string[];
  /** `--start-new`: allowed only on an empty or missing `outRoot`. */
  readonly startNew: boolean;
  readonly launchRealTrials: boolean;
  readonly planSha256: string | undefined;
  readonly plumbingDir: string | undefined;
}

/** The commit gate's view of the repository. */
export interface LaunchCommit {
  /** HEAD's sha, or null when it cannot be read. */
  readonly sha: string | null;
  /** Whether the working tree matches HEAD (no staged, unstaged or untracked file). */
  readonly clean: boolean;
}

export interface Stage0Deps extends LiveDeps {
  readonly launchCommit: () => LaunchCommit;
  /** `ci-required-green`'s verdict for the commit: codes only. A throw is a failed lookup. */
  readonly ciRequiredGreen: (
    sha: string,
  ) => Promise<{ readonly green: boolean; readonly codes: readonly string[] }>;
  readonly authTimeoutMs?: number;
}

/** Test seams (the CLI passes none): the committed-file preconditions and the stage runner. */
export interface Stage0Seams {
  readonly refusals?: typeof liveAbRefusals;
  readonly runStage?: typeof runAbStage;
  /** The PAUSE-file writer (default: an exclusive `writeFileSync`); tests inject `EACCES`. */
  readonly writePause?: PauseWriter;
}

export interface Stage0Result extends LiveLaunchResult {
  /** The trial whose `transport-error` fault stopped the run, when one did. */
  readonly transportStop: string | null;
}

/** Rule 1: `--start-new` only on an empty or missing directory; otherwise resume a live run. */
export function stage0DirRefusals(outRoot: string, startNew: boolean): string[] {
  const root = resolve(outRoot);
  if (startNew) {
    if (!existsSync(root)) return [];
    let entries: string[];
    try {
      if (!statSync(root).isDirectory())
        return [`STAGE0_OUT_NOT_A_DIRECTORY: ${root} exists and is not a directory`];
      entries = readdirSync(root);
    } catch {
      return [`STAGE0_OUT_UNREADABLE: ${root}`];
    }
    return entries.length === 0
      ? []
      : [
          `STAGE0_START_NEW_NOT_EMPTY: --start-new needs an empty or missing --out, and ${root} is not empty. A Stage 0 run is resumed by the same command without --start-new; it never starts again from 0`,
        ];
  }
  const header = join(stageRoot(root, STAGE0), AB_RUN_HEADER);
  if (!existsSync(header))
    return [
      `STAGE0_NO_RUN: no Stage 0 run in ${root} (${header} is missing). The first invocation needs --start-new on an empty or missing directory`,
    ];
  let simulated: unknown;
  try {
    simulated = (JSON.parse(readFileSync(header, "utf8")) as { simulated?: unknown }).simulated;
  } catch {
    return [`STAGE0_HEADER_UNREADABLE: ${header}`];
  }
  if (simulated !== false)
    return [
      `STAGE0_NOT_LIVE_RUN: ${header} is not a live run's header (simulated: ${JSON.stringify(simulated ?? null)}); a simulated directory is never resumed live`,
    ];
  return [];
}

/** The PAUSE files that hold Stage 0: the A/B root's, the stage's and each arm's. */
export function stage0PauseFiles(outRoot: string): string[] {
  const root = stageRoot(outRoot, STAGE0);
  return [
    join(resolve(outRoot), PAUSE_FILE),
    join(root, PAUSE_FILE),
    ...AB_ARMS.map((arm) => join(root, arm, PAUSE_FILE)),
  ];
}

/** Rule 2: no PAUSE file and no unacknowledged integrity incident. */
export function stage0HoldRefusals(outRoot: string): string[] {
  const out = stage0PauseFiles(outRoot)
    .filter((p) => existsSync(p))
    .map(
      (p) => `STAGE0_PAUSED: ${p} is present; read it, deal with the cause, remove it, then re-run`,
    );
  const pending = incidentStatus(stageRoot(outRoot, STAGE0)).filter((i) => !i.acknowledged);
  if (pending.length > 0)
    out.push(
      `STAGE0_UNACKNOWLEDGED_INCIDENT: ${pending.map((i) => i.path).join(", ")} (review each, then ack-incident)`,
    );
  return out;
}

/**
 * #604 F1: `claude auth status` under the agent's allowlisted environment, with a timeout. Exit
 * 0 within the timeout passes (null); anything else is a code. stdio is ignored, so the CLI's
 * output is never read, kept or printed.
 */
export function claudeAuthPreflight(o: {
  readonly spawn: SpawnFn;
  readonly command: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envAllowlist: readonly string[];
  readonly timeoutMs: number;
}): Promise<AuthPreflightCode | null> {
  return new Promise((done) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: AuthPreflightCode | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(code);
    };
    let child: ChildProcess;
    try {
      child = o.spawn(o.command, ["auth", "status"], {
        env: childEnv(o.env, o.envAllowlist),
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      finish("AUTH_PREFLIGHT_SPAWN_FAILED");
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone: the code below is the answer either way.
      }
      finish("AUTH_PREFLIGHT_TIMEOUT");
    }, o.timeoutMs);
    child.once("error", () => finish("AUTH_PREFLIGHT_SPAWN_FAILED"));
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code === 0 && signal === null ? null : "AUTH_PREFLIGHT_NOT_LOGGED_IN"),
    );
  });
}

/** Rule 4: the tracked tree is HEAD, and HEAD's required checks are green (codes only). */
export async function launchCommitRefusals(
  deps: Pick<Stage0Deps, "launchCommit" | "ciRequiredGreen">,
): Promise<string[]> {
  const commit = deps.launchCommit();
  if (commit.sha === null || !/^[0-9a-f]{40}$/.test(commit.sha))
    return ["STAGE0_COMMIT_UNREADABLE: HEAD's sha could not be read"];
  const out: string[] = [];
  if (!commit.clean)
    out.push(
      `STAGE0_TREE_DIRTY: the working tree differs from ${commit.sha} (a staged, unstaged or untracked file); launch from a clean checkout of a commit on main`,
    );
  try {
    const v = await deps.ciRequiredGreen(commit.sha);
    if (!v.green)
      out.push(
        `STAGE0_CI_NOT_GREEN: ${commit.sha}: ${v.codes.length > 0 ? v.codes.join("; ") : "NOT_GREEN"}`,
      );
  } catch {
    out.push(`STAGE0_CI_LOOKUP_FAILED: ${commit.sha}`);
  }
  return out;
}

/** Writes one PAUSE file; it must fail when the file already exists (`EEXIST`). */
export type PauseWriter = (path: string, body: string) => void;

const writePauseFile: PauseWriter = (path, body) => writeFileSync(path, body, { flag: "wx" });

/**
 * The errno code of a failed PAUSE write to `path`, or null when the file already existed (it
 * holds). An EEXIST counts as existing only when `existsSync` sees the file, as the runner and
 * the gate do: a dangling or looping symlink there holds nothing, so that write failed (N1).
 * Anything thrown counts, even a bare `undefined` or `null` (UNKNOWN, N2).
 */
function pauseWriteFailure(
  path: string,
  write: () => void,
): { code: string; error: unknown } | null {
  try {
    write();
    return null;
  } catch (e) {
    const code =
      typeof e === "object" && e !== null ? (e as NodeJS.ErrnoException).code : undefined;
    if (code === "EEXIST" && existsSync(path)) return null;
    return { code: typeof code === "string" ? code : "UNKNOWN", error: e };
  }
}

/**
 * Wrap a driver so the FIRST `transport-error` fault writes `pausePath` before the fault reaches
 * the runner. The runner records the attempt as a harness fault (never an outcome), then finds
 * the PAUSE file before any further attempt, so it re-runs nothing. `onStop` gets the trial key,
 * the errno code when the PAUSE file could not be written (an existing one is no failure), and
 * the second hold it wrote instead (`holdPath`, #825 S1), if any.
 *
 * #825: a failed write is LATCHED. The write error reaches the runner instead of the fault, and
 * every later `transport()` call of this wrapper throws that same error before the inner driver
 * is asked for anything. The runner calls `transport()` outside its try, so that throw is fatal:
 * no further VM touch, agent or attempt in this invocation, even when the trial deadline had
 * already passed and the runner recorded the write error as a `timeout` harness fault.
 */
export function pauseOnTransportError(
  inner: PilotDriver,
  pausePath: string,
  onStop: (trialKey: string, pauseError: string | null, heldBy: string | null) => void,
  o: { readonly writePause?: PauseWriter; readonly holdPath?: string } = {},
): PilotDriver {
  const write = o.writePause ?? writePauseFile;
  let latched: { readonly error: unknown } | null = null;
  return {
    simulated: inner.simulated,
    transport(ctx) {
      if (latched !== null) throw latched.error;
      const t = inner.transport(ctx);
      const phases = t.phases;
      const guard = async <T>(step: () => Promise<T>): Promise<T> => {
        try {
          return await step();
        } catch (error) {
          if (error instanceof HarnessFault && error.harnessClass === "transport-error") {
            // An existing PAUSE file holds the run just the same. Anything else (N10), or an
            // EEXIST on a path that holds nothing (a dangling symlink, N1), fails.
            const failed = pauseWriteFailure(pausePath, () =>
              write(
                pausePath,
                `PAUSE: Stage 0 stopped on a transport-error harness fault (${ctx.trialKey}); the runner re-runs nothing. Find the cause, remove this file, then re-run the same stage0 command (this invocation exits 5, or 7 if the usage limit also stopped it)\n`,
              ),
            );
            if (failed === null) {
              onStop(ctx.trialKey, null, null);
              throw error;
            }
            // #825 S1: hold the run in a second place the runner and the gate both read.
            const holdPath = o.holdPath;
            const held =
              holdPath !== undefined &&
              pauseWriteFailure(holdPath, () =>
                write(
                  holdPath,
                  `PAUSE: Stage 0 stopped on a transport-error harness fault (${ctx.trialKey}), and the stage's PAUSE file ${pausePath} could NOT be written (${failed.code}), so this file holds the run instead. Find both causes, remove this file, then re-run the same stage0 command (this invocation exits 5, or 7 if the usage limit also stopped it)\n`,
                ),
              ) === null;
            onStop(ctx.trialKey, failed.code, held ? (holdPath as string) : null);
            // #825: latch it, then throw it to the runner. Before the trial deadline the runner
            // stops at once (not a HarnessFault). After it, the runner records it as a `timeout`
            // harness fault, and the next `transport()` call throws the latched error (fatal).
            latched ??= { error: failed.error };
            throw failed.error;
          }
          throw error;
        }
      };
      return {
        runAgent: (plan, gate) => guard(() => t.runAgent(plan, gate)),
        captureAfterStop: () => guard(() => t.captureAfterStop()),
        report: () => t.report(),
        ...(phases === undefined ? {} : { phases: () => phases.call(t) }),
      };
    },
  };
}

/** Stage 0, gated and resumable (see the header). Nothing outside the process is touched on a refusal. */
export async function runStage0(
  opts: Stage0Options,
  deps: Stage0Deps,
  seams: Stage0Seams = {},
): Promise<Stage0Result> {
  const refused = (refusals: string[]): Stage0Result => ({
    exitCode: EXIT.refused,
    refusals,
    result: null,
    transportStop: null,
  });
  const refusalsFn = seams.refusals ?? liveAbRefusals;
  // 1-3: local checks only (no process, no network).
  const local = [...stage0DirRefusals(opts.outRoot, opts.startNew)];
  local.push(...stage0HoldRefusals(opts.outRoot));
  const { on } = checkedArmConfigs(opts.loaded, STAGE0, opts.published, opts.repoRoot);
  local.push(
    ...refusalsFn({
      repoRoot: opts.repoRoot,
      loaded: opts.loaded,
      stage: STAGE0,
      published: opts.published,
      launchRealTrials: opts.launchRealTrials,
      ...(opts.planSha256 === undefined ? {} : { liveLaunchSha256: opts.planSha256 }),
    }),
  );
  local.push(...vmLaunchRefusals(deps, on));
  local.push(
    ...measuredPlumbingRefusals(opts.plumbingDir, {
      planSha256: opts.planSha256 ?? "",
      trialSnapshot: on.trialSnapshot,
      outDir: stageRoot(opts.outRoot, STAGE0),
      env: deps.env,
    }),
  );
  if (local.length > 0) return refused(local);

  // 4-5: the commit's required checks, then the agent's login (#604 F1). A refused commit
  // spawns no `claude` at all.
  const outside = await launchCommitRefusals(deps);
  if (outside.length > 0) return refused(outside);
  const auth = await claudeAuthPreflight({
    spawn: deps.spawn,
    command: deps.claudeCommand,
    env: deps.env,
    envAllowlist: on.childEnvAllowlist,
    timeoutMs: deps.authTimeoutMs ?? AUTH_PREFLIGHT_TIMEOUT_MS,
  });
  if (auth !== null) return refused([auth]);

  const stop: { key: string | null; pauseError: string | null; heldBy: string | null } = {
    key: null,
    pauseError: null,
    heldBy: null,
  };
  const pausePath = join(stageRoot(opts.outRoot, STAGE0), PAUSE_FILE);
  // #825 S1: the A/B root's PAUSE, which the runner (`pauseFiles`) and the gate both read.
  const holdPath = join(resolve(opts.outRoot), PAUSE_FILE);
  const inner = seams.runStage ?? runAbStage;
  const launched = launchAbLive(
    {
      loaded: opts.loaded,
      stage: STAGE0,
      published: opts.published,
      outRoot: opts.outRoot,
      repoRoot: opts.repoRoot,
      oracleSources: opts.oracleSources,
      launchRealTrials: opts.launchRealTrials,
      planSha256: opts.planSha256,
      plumbingDir: opts.plumbingDir,
    },
    deps,
    {
      ...(seams.refusals === undefined ? {} : { refusals: seams.refusals }),
      runStage: (o) =>
        inner({
          ...o,
          driver: pauseOnTransportError(
            o.driver,
            pausePath,
            (key, pauseError, heldBy) => {
              if (stop.key === null) {
                stop.key = key;
                stop.pauseError = pauseError;
                stop.heldBy = heldBy;
              }
            },
            {
              holdPath,
              ...(seams.writePause === undefined ? {} : { writePause: seams.writePause }),
            },
          ),
        }),
    },
  );
  let r: LiveLaunchResult;
  let runnerReturned = true;
  try {
    r = await launched;
  } catch (error) {
    // N10: the PAUSE file could not be written, so the write error (or, #825, its latched rethrow
    // at the next attempt's `transport()`) stopped the runner. That is the transport stop's
    // documented exit 5, never an undocumented exit 1; any other throw is not.
    if (stop.key === null || stop.pauseError === null) throw error;
    r = { exitCode: EXIT.subscriptionStop, refusals: [], result: null };
    runnerReturned = false;
  }
  if (stop.key === null) return { ...r, transportStop: null };
  const exitCode = stage0TransportExit(r.exitCode);
  const line =
    stop.pauseError === null
      ? `STOP transport-error: ${stop.key}; wrote ${pausePath}; exit ${exitCode}`
      : `STOP transport-error: ${stop.key}; could NOT write ${pausePath} (${stop.pauseError})${stop.heldBy === null ? "" : `; wrote ${stop.heldBy}`}; exit ${exitCode}`;
  deps.log(line);
  rewriteHeartbeat(stageRoot(opts.outRoot, STAGE0), deps.now ?? Date.now, {
    exitCode,
    runnerExitCode: runnerReturned ? r.exitCode : null,
    transportStop: stop.key,
    lastLog: line,
  });
  return { ...r, exitCode, transportStop: stop.key };
}

/**
 * N7: after a transport stop, `live-status.json` (written by `launchAbLive` with the runner's
 * exit) is rewritten atomically with the command's exit, the runner's, the stopped trial and the
 * STOP line, keeping every other field. Best effort: a failed rewrite never changes the exit.
 */
export function rewriteHeartbeat(
  stageDir: string,
  now: () => number,
  fields: {
    readonly exitCode: number;
    readonly runnerExitCode: number | null;
    readonly transportStop: string;
    readonly lastLog: string;
  },
): boolean {
  const path = join(stageDir, LIVE_STATUS_FILE);
  try {
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
        body = parsed as Record<string, unknown>;
    } catch {
      // Missing or unreadable: the fields below are written on their own.
    }
    const next = {
      ...body,
      state: "finished",
      updatedAt: new Date(now()).toISOString(),
      ...fields,
    };
    const tmp = `${path}.${process.pid}.stop.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The exit code once a `transport-error` fault stopped the run (its PAUSE file is written): 5,
 * whatever the runner made of the stop (paused, or incomplete when the faulted attempt was its
 * trial's last, or repeat-failure when it repeated the previous fault, or halted, or complete).
 * The one exception is the usage limit (7): it must reach the lead before anything else.
 */
export function stage0TransportExit(runnerExit: number): number {
  return runnerExit === EXIT.usageLimit ? EXIT.usageLimit : EXIT.subscriptionStop;
}
