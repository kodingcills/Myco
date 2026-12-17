/**
 * The operator command for one public-R1 trial (#1091, #1097): it parses its options and calls
 * the R1 launcher (src/benchmark/upstream/launch.ts `launchR1Trial`), and does nothing else.
 *
 *   npx tsx scripts/r1-launch.ts --osworld DIR --results-root DIR --run-prefix P --task ID
 *       --arm ARM --provider myco-fleet --model M --max-steps N --image NAME@sha256:<64 hex>
 *       --claude /ABS/PATH/claude [--turn-timeout S] [--task-timeout S] [--gate-cmd CMD]
 *       [--plumbing] [--python PATH] [--runner-image-digest sha256:<64 hex>]
 *
 * `--runner-image-digest` (#1186 round 2): the Linux runner image docker resolved for this
 * launch, which scripts/r1-evidence-drive.sh passes in runner mode; the launcher writes it to
 * the stamp's `runnerImageDigest` (null without it).
 *
 * `--r2` (#1308 open item 7): an R2 trial. The launcher runs R2's runner (R1's patched runner
 * plus the keeper patch, `src/benchmark/upstream/r2-runner.ts`) and stages R2's module list
 * (`R2_ROUTE_MODULES`: R1's plus the G1/G2 keeper). Without it, R1 exactly as before.
 *
 * The launcher computes and writes the run stamp, writes the run's route file (bound to the run
 * directory, model and step budget) and passes it as `--myco_model_route`, writes the plumbing
 * plan's files when `--plumbing` is given, stages the modules and starts the patched runner
 * once. The trial's run directory is `<results root>/<run id>`, and the run id is
 * `<run prefix>-<task id>`, as the runner patch names it. `scripts/osworld-plumbing.ts check
 * --run-dir` and `gradeR1Run` read that directory.
 *
 * - The route options (`--claude`, `--turn-timeout`, `--task-timeout`), `--plumbing`, the task,
 *   the arm, the image and the gate command go to the launcher unchanged. Every refusal is the
 *   launcher's own code (`REFUSED: <code>`, exit 2); this command adds no policy. The launcher
 *   starts exactly one provider, so `--provider` must name it (`myco-fleet`).
 * - The extra modules the patched runner imports, the route and the DONE hook, are one
 *   committed list (`R1_ROUTE_MODULES`), read from this checkout. The operator cannot change it.
 * - It writes nothing itself and starts nothing except through the launcher, which starts the
 *   runner once (`spawnSync` of `scripts/r1-runner-bound.mjs`, inheriting stdio) and bounds it
 *   hard (#1122): a runner still running after the trial's bound (the task clock plus
 *   `TRIAL_OVERHEAD_S`) is sent SIGTERM, then SIGKILL with its process group after a short grace,
 *   and reported as `RUNNER_TIMED_OUT`, a harness fault with no result. The runner's environment
 *   is this process's, minus every interpreter variable (the launcher drops them).
 *
 * Exit 0 when the runner exited 0, 1 when it did not or was stopped at its bound, 2 on a usage
 * error or a refusal. The
 * output is codes and paths only.
 */
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  LaunchError,
  launchR1Trial,
  type R1TrialLaunch,
  RUNNER_TIMED_OUT_EXIT,
  type RunnerInvocation,
} from "../src/benchmark/upstream/launch.ts";
import { MYCO_FLEET } from "../src/benchmark/upstream/pins.ts";
import { R2_KEEPER } from "../src/benchmark/upstream/r2-runner.ts";
import { isEntryPoint } from "./entry-point.ts";

/** This Myco checkout: the fleet files and the route and hook modules are read from it. */
export const REPO_ROOT = resolve(import.meta.dirname, "..");

/**
 * The single-file modules the patched runner imports beyond the launcher's own pinned ones
 * (docs/benchmark/upstream/gate-hook.md): the DONE hook, model route, setup and profile capture.
 * Repository-relative. Staged and stamped on every launch.
 */
export const R1_ROUTE_MODULES: readonly string[] = [
  "src/gate-hooks/osworld/myco_done_gate.py",
  "src/osworld-route/myco_claude_code_agent.py",
  "src/osworld-route/myco_document_capture.py",
  "src/osworld-route/myco_document_targets.py",
  "src/osworld-route/myco_impress_setup.py",
  "src/osworld-route/myco_osworld_shim.py",
  "src/osworld-route/myco_profile_capture.py",
  "src/osworld-route/myco_run_record.py",
];

/**
 * R2's own list (#1308 open item 7): R1's, plus the G1/G2 keeper R2's runner imports
 * (`r2-runner.ts` `R2_KEEPER`). Staged only with `--r2`; R1's list above is unchanged.
 */
export const R2_ROUTE_MODULES: readonly string[] = [...R1_ROUTE_MODULES, R2_KEEPER.repoPath];

const VALUE_OPTIONS = {
  "--osworld": "osworldDir",
  "--results-root": "resultsRoot",
  "--run-prefix": "runPrefix",
  "--task": "taskId",
  "--arm": "arm",
  "--provider": "provider",
  "--model": "model",
  "--max-steps": "maxSteps",
  "--image": "imageRef",
  "--claude": "claudeCommand",
  "--turn-timeout": "turnTimeoutS",
  "--task-timeout": "taskTimeoutS",
  "--gate-cmd": "gateCmd",
  "--python": "python",
  "--runner-image-digest": "runnerImageDigest",
} as const;
type Key = (typeof VALUE_OPTIONS)[keyof typeof VALUE_OPTIONS];
const REQUIRED: readonly Key[] = [
  "osworldDir",
  "resultsRoot",
  "runPrefix",
  "taskId",
  "arm",
  "provider",
  "model",
  "maxSteps",
  "imageRef",
  "claudeCommand",
];

const USAGE =
  "usage: r1-launch.ts --osworld DIR --results-root DIR --run-prefix P --task ID --arm ARM " +
  `--provider ${MYCO_FLEET.provider} --model M --max-steps N --image NAME@sha256:<64 hex> ` +
  "--claude /ABS/PATH/claude [--turn-timeout S] [--task-timeout S] [--gate-cmd CMD] " +
  "[--plumbing] [--python PATH] [--runner-image-digest sha256:<64 hex>] [--run-dir-premade] [--r2]\n";

/** The launch the options name, or null on a usage error (unknown, repeated or missing option). */
export function parseR1LaunchArgs(argv: readonly string[]): R1TrialLaunch | null {
  const v: Partial<Record<Key, string>> = {};
  let plumbing = false;
  let runDirPremade = false;
  let r2 = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--r2") {
      if (r2) return null;
      r2 = true;
      continue;
    }
    if (a === "--plumbing") {
      if (plumbing) return null;
      plumbing = true;
      continue;
    }
    if (a === "--run-dir-premade") {
      if (runDirPremade) return null;
      runDirPremade = true;
      continue;
    }
    if (!Object.hasOwn(VALUE_OPTIONS, a)) return null;
    const key = VALUE_OPTIONS[a as keyof typeof VALUE_OPTIONS];
    const value = argv[i + 1];
    if (!value || value.startsWith("--") || key in v) return null;
    v[key] = value;
    i++;
  }
  if (REQUIRED.some((k) => v[k] === undefined)) return null;
  if (v.provider !== MYCO_FLEET.provider) return null;
  return {
    osworldDir: v.osworldDir as string,
    repoRoot: REPO_ROOT,
    resultsRoot: v.resultsRoot as string,
    runPrefix: v.runPrefix as string,
    taskId: v.taskId as string,
    arm: v.arm as string,
    model: v.model as string,
    maxSteps: Number(v.maxSteps),
    imageRef: v.imageRef as string,
    ...(v.gateCmd !== undefined ? { gateCmd: v.gateCmd } : {}),
    extraModules: (r2 ? R2_ROUTE_MODULES : R1_ROUTE_MODULES).map((rel) => join(REPO_ROOT, rel)),
    route: {
      claudeCommand: v.claudeCommand as string,
      ...(v.turnTimeoutS !== undefined ? { turnTimeoutS: Number(v.turnTimeoutS) } : {}),
      ...(v.taskTimeoutS !== undefined ? { taskTimeoutS: Number(v.taskTimeoutS) } : {}),
    },
    plumbing,
    ...(v.python !== undefined ? { python: v.python } : {}),
    ...(v.runnerImageDigest !== undefined ? { runnerImageDigest: v.runnerImageDigest } : {}),
    ...(runDirPremade ? { runDirPremade } : {}),
    ...(r2 ? { r2 } : {}),
  };
}

export function runR1LaunchCli(
  argv: readonly string[],
  out: (s: string) => void,
  run: (invocation: RunnerInvocation) => number,
  baseEnv: Readonly<Record<string, string | undefined>>,
): 0 | 1 | 2 {
  const opts = parseR1LaunchArgs(argv);
  if (opts === null) {
    out(USAGE);
    return 2;
  }
  let launched: ReturnType<typeof launchR1Trial>;
  try {
    launched = launchR1Trial(opts, run, baseEnv);
  } catch (e) {
    if (e instanceof LaunchError) {
      out(`REFUSED: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  out(
    [
      `LAUNCHED: run ${launched.runId}, arm ${launched.stamp.arm}, task ${launched.stamp.taskId}${opts.plumbing ? " (plumbing, not evidence)" : ""}`,
      `  run dir ${launched.runDir}`,
      `  run stamp ${launched.stamp.sha256}`,
      `  runner exit ${launched.exitCode}`,
      ...(launched.timedOut
        ? [
            "  RUNNER_TIMED_OUT: stopped at the trial's bound (task clock + allowance); no result, a harness fault",
          ]
        : []),
      "",
    ].join("\n"),
  );
  return launched.exitCode === 0 ? 0 : 1;
}

/** The hard bound's helper (#1122 round 2, B3): plain JavaScript, run by this process's node. */
export const RUNNER_BOUND_SCRIPT = join(import.meta.dirname, "r1-runner-bound.mjs");
/** What the helper writes on fd 3 when it stopped the runner at the bound. */
const TIMED_OUT_LINE = "RUNNER_TIMED_OUT";

/**
 * The grace between SIGTERM at the bound and SIGKILL (B3): a tenth of the bound, at least 1 s
 * and at most 30 s. A real trial's bound (task clock plus `TRIAL_OVERHEAD_S`) gets 30 s for the
 * runner's own shutdown (it closes its desktops); a test's half-second bound gets 1 s.
 */
export function runnerKillGraceS(timeoutS: number): number {
  return Math.min(30, Math.max(1, timeoutS / 10));
}

/**
 * The real runner: started once, in the foreground, with the launcher's argv, cwd and env, and
 * stopped at the trial's bound, hard (#1122; round 2, B3). `scripts/r1-runner-bound.mjs` starts
 * it in its own process group; a runner still running after `timeoutS` is sent SIGTERM (the
 * runner's own graceful shutdown: it closes its desktops), and SIGKILL with its whole group
 * `runnerKillGraceS` later. A runner stopped at the bound is reported as `RUNNER_TIMED_OUT_EXIT`
 * whatever it exits with, never with its own exit code (the helper's `RUNNER_TIMED_OUT` line on
 * fd 3 decides, before the exit code is read).
 */
export function spawnRunner(inv: RunnerInvocation): number {
  const graceS = runnerKillGraceS(inv.timeoutS);
  const r = spawnSync(
    process.execPath,
    [RUNNER_BOUND_SCRIPT, String(inv.timeoutS), String(graceS), inv.command, ...inv.args],
    { cwd: inv.cwd, env: inv.env, stdio: ["inherit", "inherit", "inherit", "pipe"] },
  );
  if (String(r.output?.[3] ?? "").includes(TIMED_OUT_LINE)) return RUNNER_TIMED_OUT_EXIT;
  return r.status ?? 1;
}

if (isEntryPoint(import.meta.url))
  process.exit(
    runR1LaunchCli(process.argv.slice(2), (s) => process.stdout.write(s), spawnRunner, process.env),
  );
