/**
 * Operator launcher for one public-R1 trial (#745, #759): it computes the harness stamp
 * itself, from the files it then runs, and writes it into the trial's run directory before
 * the runner starts. The operator never writes a stamp.
 *
 * One launch is one trial: one task, one arm, one fresh run directory named by the trial's
 * run id (`<run prefix>-<task id>`, as the runner patch names it) under the results root. The
 * run directory is the runner's `--result_dir`; it must not exist yet, so upstream's runner
 * can never skip the task as finished on an old `result.txt`.
 *
 * Before anything starts, the launcher:
 *  - reads the OSWorld checkout's commit and hashes every pinned harness file in it (the
 *    patched runner, `lib_run_single.py` with the task loop, the provider registry and the
 *    controllers) and every Myco fleet file (the provider and the image files), exactly the
 *    paths the runner then executes: the runner by its path in the checkout, the checkout and
 *    the fleet directory first on `PYTHONPATH`;
 *  - records those digests as they are, never the pinned ones: a file that differs from the
 *    pins is stamped as it is and the grader refuses the trial;
 *  - finds the task's domain in the checkout's own task list, which fixes where upstream will
 *    write `result.txt`;
 *  - writes the run stamp (`r1-grade.ts` `RunStamp`): the run id, task id, arm, that
 *    `result.txt` path and the harness, bound by the SHA-256 of their canonical JSON.
 *
 * The runner then gets the fleet image reference (`MYCO_FLEET_IMAGE`), the desktop ledger's
 * path (`MYCO_FLEET_DESKTOP_LEDGER`) and the run stamp's SHA-256 (`MYCO_FLEET_RUN_STAMP`). The
 * fleet provider appends, for every desktop it starts, the image digest the container runtime
 * reports for that container, with that SHA-256 (#759). `r1-grade.ts` `gradeR1Run` grades
 * the trial from these two files only.
 *
 * The runner is started through the injected `run`, so tests use a fake; nothing here starts a
 * process, reads a secret or touches the network. Errors are codes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MYCO_FLEET, OSWORLD_HARNESS } from "./pins.ts";
import { R1_ARMS } from "./prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  RUN_STAMP_FILE,
  RUN_STAMP_SCHEMA,
  type RunStamp,
  r1RunId,
  resultTxtPath,
  runStampSha256,
  stampHarness,
} from "./r1-grade.ts";

export const IMAGE_ENV = "MYCO_FLEET_IMAGE";
export const DESKTOP_LEDGER_ENV = "MYCO_FLEET_DESKTOP_LEDGER";
export const RUN_STAMP_ENV = "MYCO_FLEET_RUN_STAMP";
/** OSWorld's task list, which the runner reads by default (relative to the checkout). */
export const OSWORLD_TASK_LIST = "evaluation_examples/test_all.json";
export const FLEET_DIR = "src/benchmark/upstream/fleet";
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

/** The launch cannot go ahead. The message is a code. */
export class LaunchError extends Error {}

export interface R1TrialLaunch {
  /** The OSWorld checkout at the pin, with the documented patches applied. */
  readonly osworldDir: string;
  /** This Myco checkout (the fleet provider and image files are read and run from here). */
  readonly repoRoot: string;
  /** Run directories are created under it, one per trial. */
  readonly resultsRoot: string;
  readonly runPrefix: string;
  readonly taskId: string;
  readonly arm: string;
  readonly model: string;
  readonly maxSteps: number;
  /** The fleet image, pinned by digest (`name@sha256:<64 hex>`). */
  readonly imageRef: string;
  /** The gate server command for the gated arm (`{taskId}` and `{runId}` filled per task). */
  readonly gateCmd?: string | null;
  /** Further `PYTHONPATH` entries the patched runner imports from (the DONE hook's directory). */
  readonly pythonPath?: readonly string[];
  readonly python?: string;
}

export interface RunnerInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface R1TrialLaunched {
  readonly runId: string;
  readonly runDir: string;
  readonly stamp: RunStamp;
  readonly exitCode: number;
}

const readOrNull = (p: string): Uint8Array | null => (existsSync(p) ? readFileSync(p) : null);

/** The checkout's HEAD commit (a detached SHA, or the SHA its branch ref names), or null. */
export function checkoutCommit(dir: string): string | null {
  const head = readOrNull(join(dir, ".git", "HEAD"));
  if (head === null) return null;
  const text = Buffer.from(head).toString("utf8").trim();
  if (COMMIT.test(text)) return text;
  const ref = /^ref: (refs\/[A-Za-z0-9._/-]+)$/.exec(text)?.[1];
  if (ref === undefined || ref.includes("..")) return null;
  const sha = readOrNull(join(dir, ".git", ref));
  const value = sha === null ? "" : Buffer.from(sha).toString("utf8").trim();
  return COMMIT.test(value) ? value : null;
}

/** The domain OSWorld's own task list files the task under, or null. */
function domainOf(osworldDir: string, taskId: string): string | null {
  const raw = readOrNull(join(osworldDir, OSWORLD_TASK_LIST));
  if (raw === null) return null;
  let list: unknown;
  try {
    list = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return null;
  }
  if (!list || typeof list !== "object") return null;
  const hits = Object.entries(list as Record<string, unknown>).filter(
    ([, ids]) => Array.isArray(ids) && ids.includes(taskId),
  );
  const domain = hits.length === 1 ? hits[0]?.[0] : undefined;
  return domain !== undefined && SEGMENT.test(domain) ? domain : null;
}

/**
 * Stamp and launch one trial. Writes `<resultsRoot>/<runId>/myco-run-stamp.json`, then runs
 * the patched runner once through `run` and returns its exit code with the stamp.
 */
export function launchR1Trial(
  opts: R1TrialLaunch,
  run: (invocation: RunnerInvocation) => number,
  baseEnv: Readonly<Record<string, string | undefined>> = {},
): R1TrialLaunched {
  if (!(R1_ARMS as readonly string[]).includes(opts.arm))
    throw new LaunchError("ARM_NOT_REGISTERED");
  if (!SEGMENT.test(opts.runPrefix)) throw new LaunchError("RUN_PREFIX_INVALID");
  if (!SEGMENT.test(opts.taskId)) throw new LaunchError("TASK_ID_INVALID");
  if (!SEGMENT.test(opts.model)) throw new LaunchError("MODEL_INVALID");
  if (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1)
    throw new LaunchError("MAX_STEPS_INVALID");
  if (!IMAGE_REF.test(opts.imageRef)) throw new LaunchError("IMAGE_NOT_DIGEST_PINNED");

  const osworldDir = resolve(opts.osworldDir);
  const repoRoot = resolve(opts.repoRoot);
  const commit = checkoutCommit(osworldDir);
  if (commit !== OSWORLD_HARNESS.commit) throw new LaunchError("OSWORLD_NOT_AT_PIN");
  const { imageDigest: _fromConfig, ...harness } = stampHarness(
    commit,
    (rel) => readOrNull(join(osworldDir, rel)),
    {
      provider: MYCO_FLEET.provider,
      imageDigest: null,
      readRepoFile: (rel) => readOrNull(join(repoRoot, rel)),
    },
  );
  const domain = domainOf(osworldDir, opts.taskId);
  if (domain === null) throw new LaunchError("TASK_NOT_IN_TASK_LIST");

  const runId = r1RunId(opts.runPrefix, opts.taskId);
  const runDir = join(resolve(opts.resultsRoot), runId);
  if (existsSync(runDir)) throw new LaunchError("RUN_DIR_EXISTS");
  mkdirSync(resolve(opts.resultsRoot), { recursive: true });
  mkdirSync(runDir);
  const unsigned: Omit<RunStamp, "sha256"> = {
    schema: RUN_STAMP_SCHEMA,
    runId,
    taskId: opts.taskId,
    arm: opts.arm,
    resultTxt: resultTxtPath(opts.model, domain, opts.taskId),
    harness,
  };
  const stamp: RunStamp = { ...unsigned, sha256: runStampSha256(unsigned) };
  writeFileSync(join(runDir, RUN_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`, {
    flag: "wx",
  });

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) env[k] = v;
  env.PYTHONPATH = [osworldDir, join(repoRoot, FLEET_DIR), ...(opts.pythonPath ?? [])].join(":");
  env[IMAGE_ENV] = opts.imageRef;
  env[DESKTOP_LEDGER_ENV] = join(runDir, DESKTOP_LEDGER_FILE);
  env[RUN_STAMP_ENV] = stamp.sha256;
  const args = [
    join(osworldDir, OSWORLD_HARNESS.agentRunner),
    "--provider_name",
    MYCO_FLEET.provider,
    "--headless",
    "--action_space",
    OSWORLD_HARNESS.actionSpace,
    "--observation_type",
    OSWORLD_HARNESS.observationType,
    "--model",
    opts.model,
    "--max_steps",
    String(opts.maxSteps),
    "--result_dir",
    runDir,
    "--specific_task_id",
    opts.taskId,
    "--num_envs",
    "1",
    "--myco_arm",
    opts.arm,
    "--myco_run_prefix",
    opts.runPrefix,
    ...(opts.gateCmd ? ["--myco_gate_cmd", opts.gateCmd] : []),
  ];
  const exitCode = run({ command: opts.python ?? "python3", args, cwd: osworldDir, env });
  return { runId, runDir, stamp, exitCode };
}
