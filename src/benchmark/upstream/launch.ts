/**
 * Operator launcher for one public-R1 trial (#745, #759): it computes the harness stamp
 * itself, from the files it then runs, and writes it into the trial's run directory before
 * the runner starts. The operator never writes a stamp.
 *
 * One launch is one trial: one task, one arm, one fresh run directory named by the trial's
 * run id (`<run prefix>-<task id>`, as the runner patch names it) under the results root. The
 * run directory must not exist yet, so upstream's runner can never skip the task as finished on
 * an old `result.txt`. Its layout is the one the grader and the plumbing check read (#1091,
 * r1-grade.ts "One trial's run directory"): the run stamp, the desktop ledger and the route
 * file at its root, and the runner's `--result_dir` at `results/` inside it.
 *
 * The runner is the patched one (#1072): the launcher writes the run's $0 model route file
 * (`plumbing.ts` `planModelRoute`, bound to this run directory, model and step budget) and
 * passes it as `--myco_model_route`, which the patch requires. It starts nothing else.
 *
 * Before anything starts, the launcher refuses any model but the pre-registered R1 model
 * (`R1_MODEL`, #1094) and, for an evidence (non-plumbing) launch, any budget but the final cap
 * pre-registered in `R1_CURRENT_PREREG` (v7, the v4 cap, #1148: `R1_FINAL_BUDGET`, 32 steps and a 100 s task
 * clock; codes `MAX_STEPS_NOT_PREREGISTERED`, `TASK_TIMEOUT_NOT_PREREGISTERED`), then:
 *  - reads the OSWorld checkout's commit and hashes every pinned harness file in it (the
 *    patched runner, `lib_run_single.py` with the task loop, the provider registry and the
 *    controllers) and every Myco fleet file (the provider and the image files), exactly the
 *    bytes the runner then executes: the runner by its path in the checkout, the Myco modules
 *    from the run's module directory and the rest from the checkout (below);
 *  - records those digests as they are, never the pinned ones: a file that differs from the
 *    pins is stamped as it is and the grader refuses the trial;
 *  - finds the task's domain in the checkout's own task list, which fixes where upstream will
 *    write `result.txt`;
 *  - writes the run stamp (`r1-grade.ts` `RunStamp`): the run id, task id, arm, that
 *    `result.txt` path, the harness and the SHA-256 of the route file it writes (#1103), bound
 *    by the SHA-256 of their canonical JSON.
 *
 * It also fixes what the runner can import (#745 B2), and stamps it (`RunStamp.imports`):
 *  - the Myco modules the runner imports (the fleet provider, the Hugging Face asset pin and
 *    any extra single-file module the caller names, such as the DONE hook) are written, from
 *    the very bytes it hashed, into a fresh module directory inside the run directory; an
 *    extra module must be one of the pinned route and capture modules
 *    (`OSWORLD_ROUTE_MODULES`) at its pin, or the one DONE hook at its digest-only pin
 *    (`r1-grade.ts` `DONE_HOOK`), or the launch is refused (#1103);
 *  - the runner starts in safe-path mode (`-P`, `PYTHONSAFEPATH`), so the script's own
 *    directory is not searched; its search path is that module directory, then the checkout;
 *    bytecode is read only under the run directory's own cache prefix, so no `__pycache__`
 *    in the checkout is loaded; every other interpreter variable of the caller is dropped;
 *  - it hashes every loadable module file in the checkout (`checkoutImportSurface`) and
 *    refuses to start when a staged module's name, `sitecustomize` or `usercustomize` is also
 *    importable from the checkout root or the runner's directory. The grader refuses a stamp
 *    whose checkout modules are not exactly the pinned checkout's.
 *
 * The runner then gets the fleet image reference (`MYCO_FLEET_IMAGE`), the desktop ledger's
 * path (`MYCO_FLEET_DESKTOP_LEDGER`) and the run stamp's SHA-256 (`MYCO_FLEET_RUN_STAMP`). The
 * fleet provider appends, for every desktop it starts, the image digest the container runtime
 * reports for that container, with that SHA-256 (#759). `r1-grade.ts` `gradeR1Run` grades
 * the trial from these two files only.
 *
 * #1177 (lead ruling 2026-12-07 17:1xZ, pre-registration v6): OSWorld's recording updater is off
 * for the live runner, as for both parity arms. The patched runner passes
 * `recording_update="off"` to its DesktopEnv explicitly; the launcher refuses a base environment
 * whose `OSWORLD_RECORDING_UPDATE` names any other mode (`RECORDING_UPDATE_MISMATCH`), sets it to
 * `off` in the runner's environment, and writes `recordingUpdate: "off"` in the run stamp.
 *
 * The runner is started through the injected `run`, so tests use a fake; nothing here starts a
 * process, reads a secret or touches the network. Errors are codes. The invocation carries the
 * trial's bound (`timeoutS`: the route's task clock plus `TRIAL_OVERHEAD_S`, #1122), which `run`
 * enforces; a runner stopped there is reported as timed out.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { release } from "node:os";
import { basename, join, resolve } from "node:path";
import { sha256Hex } from "./import.ts";
import { MYCO_FLEET, OSWORLD_HARNESS } from "./pins.ts";
import {
  type ModelRouteInput,
  PLUMBING_ARM,
  planModelRoute,
  planOsworldPlumbing,
  ROUTE_FILE,
} from "./plumbing.ts";
import { R1_ARMS, R1_FINAL_BUDGET, R1_MODEL, R2_CURRENT_PREREG } from "./prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  DONE_HOOK,
  IMPORT_LAYOUT,
  R1_RECORDING_UPDATE,
  RECORDING_UPDATE_ENV,
  ROUTE_MODULES,
  RUN_RESULTS_DIR,
  RUN_STAMP_FILE,
  RUN_STAMP_SCHEMA,
  RUNNER_USERNS_SYSCTLS,
  type RunnerHost,
  type RunStamp,
  r1RunId,
  resultTxtPath,
  runStampSha256,
  STAGED_MODULES,
  stampHarness,
} from "./r1-grade.ts";
import {
  parseR2Prereg,
  R2_KEEPER,
  R2_PATCHED_AGENT_RUNNER_SHA256,
  R2_RUNNER_RUN_DIR_ARG,
  R2_RUNNER_TASK_SHA256_ARG,
  r2RegisteredTaskFileSha256,
} from "./r2-runner.ts";

/**
 * #1122: the trial's own bound. The route's task clock (`taskTimeoutS`, ruling (b)) is the
 * agent's budget: it runs from the first `predict` and includes DONE capture and verification.
 * A trial also spends time outside that budget, and until #1122 nothing bounded
 * it, so `--task-timeout` could not end a trial (the 2026-12-03/04 plumbing trial was killed by an
 * operator watchdog at 2700 s). The launcher now gives the runner at most `taskTimeoutS` plus
 * this allowance, the sum of the documented worst cases outside the agent's clock:
 *  - two desktop starts (DesktopEnv starts one, and a clean-start provider starts a fresh one at
 *    reset), each up to the fleet provider's 180 s readiness timeout: 360 s;
 *  - the task's setup steps and OSWorld's own settles (60 s before the loop, 20 s after): 120 s;
 *  - the one action or DONE check in flight when the clock runs out: an action is up to the
 *    controller's 3 x 120 s tries with 5 s pauses plus the observation's 3 x 10 s, about 410 s;
 *    the capture's close, copy and reopen can take up to 30 + 120 + 60 s. The allowance
 *    conservatively also includes the gate's 120 s timeout, now limited by the remaining task time;
 *  - the evaluation: the setup controller's connection check (60 s) and an accessibility-tree
 *    getter (3 x 60 s with 5 s pauses): 250 s;
 *  - shutting the desktop down (one docker call, 120 s).
 * That is 1270 s; the allowance rounds it up. A runner still running at the bound is sent SIGTERM
 * (the runner's own shutdown: it closes its desktops), then SIGKILL with its process group after
 * a short grace (scripts/r1-launch.ts `spawnRunner`), and reported as `RUNNER_TIMED_OUT_EXIT`
 * whatever it exits with: the trial has no result, a harness fault, never an agent outcome.
 */
export const TRIAL_OVERHEAD_S = 1500;
/** The exit code a runner stopped at the trial's bound is reported with (coreutils' timeout's). */
export const RUNNER_TIMED_OUT_EXIT = 124;

export const IMAGE_ENV = "MYCO_FLEET_IMAGE";
export const DESKTOP_LEDGER_ENV = "MYCO_FLEET_DESKTOP_LEDGER";
export const RUN_STAMP_ENV = "MYCO_FLEET_RUN_STAMP";
/** OSWorld's task list, which the runner reads by default (relative to the checkout). */
export const OSWORLD_TASK_LIST = "evaluation_examples/test_all.json";
/** The run directory's module directory (first on the search path) and bytecode cache prefix. */
export const MODULE_DIR = "myco-modules";
export const PYCACHE_DIR = "myco-pycache";
/** Files the interpreter can load as a module from a search-path directory. */
const MODULE_FILE = /\.(?:py|pyw|pyc|pyo|so|pyd)$/;
/** Modules the interpreter imports by itself at start-up from any search-path directory. */
const STARTUP_MODULES = ["sitecustomize", "usercustomize"];
/** An extra staged module: one file, named so it cannot shadow upstream or the standard library. */
const EXTRA_MODULE = /^myco_[a-z0-9_]+\.py$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const RUNNER_IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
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
  /**
   * #1186 round 2: the Linux runner image this launch runs in, as docker resolved it
   * (`sha256:<64 hex>`; scripts/r1-evidence-drive.sh reads it with `docker image inspect` and
   * passes `--runner-image-digest`). Absent or null on a host launch. Written to the stamp's
   * `runnerImageDigest` (null when absent); any other shape is refused
   * (`RUNNER_IMAGE_DIGEST_INVALID`). Required when the launcher runs in a container
   * (`runnerHost.container`, #1186 round 3): absent there, the launch is refused
   * (`RUNNER_IMAGE_DIGEST_REQUIRED`), so a runner trial never records null.
   */
  readonly runnerImageDigest?: string | null;
  /** The gate server command for the gated arm (`{taskId}` and `{runId}` filled per task). */
  readonly gateCmd?: string | null;
  /**
   * Further single-file modules the patched runner imports (the DONE hook's module): each is
   * staged and stamped by file name, which must be `myco_<lower-case>.py`. Each is one of the
   * pinned route and capture modules at its pin (`r1-grade.ts` `ROUTE_MODULES`), or the one
   * DONE hook at its digest-only pin (`DONE_HOOK`), #1103. The grader expects all of them at
   * their pins.
   */
  readonly extraModules?: readonly string[];
  /**
   * The $0 model route (#1072): the one `claude` executable and the clocks. The launcher writes
   * the route file into the run directory (`model-route.json`, bound to the run directory,
   * `model` and `maxSteps`) and passes it as `--myco_model_route`, which the patched runner
   * requires.
   */
  readonly route: Pick<ModelRouteInput, "claudeCommand" | "turnTimeoutS" | "taskTimeoutS">;
  /**
   * A plumbing trial (#954 item 3): the run directory also gets the plumbing plan's manifest and
   * one-task meta file (`planOsworldPlumbing`), so `scripts/osworld-plumbing.ts check` reads this
   * same directory. The plan's own refusals apply, and the arm must be the gated arm.
   */
  readonly plumbing?: boolean;
  readonly python?: string;
  /**
   * #1187: reads the runner host for the stamp's `runnerHost`. Defaults to `probeRunnerHost()`
   * (this process's platform, kernel and /proc/sys); tests pass a fake.
   */
  readonly runnerHost?: () => RunnerHost;
  /**
   * R2 fidelity gap G4 (R2 mode of scripts/r1-evidence-drive.sh): the driver has already made
   * the run directory, empty, and the runner sees the results root read-only with only that
   * directory writable (scripts/r1-runner-docker.sh, MYCO_R2_RUN_DIR). The launcher then writes
   * into it instead of making it: it must be an existing directory (not a symbolic link) with no
   * entry, else `RUN_DIR_NOT_PREMADE` or `RUN_DIR_NOT_EMPTY`. Absent or false: unchanged, a run
   * directory that exists is refused (`RUN_DIR_EXISTS`).
   */
  readonly runDirPremade?: boolean;
  /**
   * R2 (#1308 open item 7, `r2-runner.ts`): the launch runs R2's runner, which calls the G1/G2
   * keeper. The checkout's runner must be R1's patched runner plus `R2_RUNNER_PATCH`
   * (`R2_PATCHED_AGENT_RUNNER_SHA256`, else `R2_RUNNER_NOT_PATCHED`); the keeper is accepted as an
   * extra module only here, at `R2_KEEPER`'s pin, and must be staged (`R2_KEEPER_NOT_STAGED`);
   * the task must be listed in the R2 pre-registration (`R2_CURRENT_PREREG`, read from
   * `repoRoot`) with its `taskFileSha256` (`R2_TASK_NOT_REGISTERED`), which the runner gets with
   * the run directory (`--myco_r2_task_sha256`, `--myco_r2_run_dir`). Absent or false: R1,
   * unchanged.
   */
  readonly r2?: boolean;
}

/**
 * #1187: the runner host as the stamp records it. `readSysctl` takes a `/proc/sys`-relative path
 * and returns the file's text or null; `exists` checks a path. Both default to the real files.
 */
export function probeRunnerHost(
  readSysctl: (rel: string) => string | null = (rel) => {
    const b = readOrNull(join("/proc/sys", rel));
    return b === null ? null : Buffer.from(b).toString("utf8");
  },
  exists: (p: string) => boolean = existsSync,
): RunnerHost {
  const userns = Object.fromEntries(
    Object.entries(RUNNER_USERNS_SYSCTLS).map(([key, rel]) => {
      const raw = readSysctl(rel);
      return [key, raw === null ? null : raw.trim()];
    }),
  ) as RunnerHost["userns"];
  return {
    os: process.platform,
    kernel: release(),
    arch: process.arch,
    container: exists("/.dockerenv"),
    userns,
  };
}

export interface RunnerInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /**
   * #1122: the runner's bound in seconds, the route's task clock plus `TRIAL_OVERHEAD_S`. The
   * caller's `run` stops a runner still running then and returns `RUNNER_TIMED_OUT_EXIT`.
   */
  readonly timeoutS: number;
}

export interface R1TrialLaunched {
  readonly runId: string;
  readonly runDir: string;
  readonly stamp: RunStamp;
  readonly exitCode: number;
  /** #1122: the runner was stopped at the trial's bound (`RUNNER_TIMED_OUT_EXIT`). */
  readonly timedOut: boolean;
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

/**
 * Every file in the checkout the interpreter could load as a module (path -> SHA-256), and
 * every symbolic link that names a module file or reaches a directory (path -> `symlink:` and
 * its target; it is never followed). `.git` is skipped, and so are `__pycache__` directories,
 * which the runner never reads: its bytecode cache is the run directory's own.
 */
export function checkoutImportSurface(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const names = readdirSync(rel === "" ? dir : join(dir, rel)).sort();
    for (const name of names) {
      const r = rel === "" ? name : `${rel}/${name}`;
      if (r === ".git") continue;
      const abs = join(dir, r);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        let toDir = false;
        try {
          toDir = statSync(abs).isDirectory();
        } catch {
          toDir = false;
        }
        if (toDir || MODULE_FILE.test(name)) out[r] = `symlink:${readlinkSync(abs)}`;
      } else if (st.isDirectory()) {
        if (name !== "__pycache__") walk(r);
      } else if (st.isFile() && MODULE_FILE.test(name)) {
        out[r] = sha256Hex(readFileSync(abs));
      }
    }
  };
  walk("");
  return out;
}

/** The top-level module or package names a directory of the checkout provides. */
function moduleNamesIn(surface: Readonly<Record<string, string>>, prefix: string): Set<string> {
  const names = new Set<string>();
  for (const rel of Object.keys(surface)) {
    if (prefix !== "" && !rel.startsWith(`${prefix}/`)) continue;
    const first = (prefix === "" ? rel : rel.slice(prefix.length + 1)).split("/")[0] as string;
    names.add(first.split(".")[0] as string);
  }
  return names;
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
 * Stamp and launch one trial. Writes `<resultsRoot>/<runId>/myco-run-stamp.json` and the run's
 * route file, then runs the patched runner once through `run` and returns its exit code with
 * the stamp.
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
  // #1094: every arm runs on the pre-registered R1 model; any other is refused before anything
  // starts.
  if (opts.model !== R1_MODEL.id) throw new LaunchError("MODEL_NOT_PREREGISTERED");
  if (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1)
    throw new LaunchError("MAX_STEPS_INVALID");
  if (!IMAGE_REF.test(opts.imageRef)) throw new LaunchError("IMAGE_NOT_DIGEST_PINNED");
  if (
    opts.runnerImageDigest !== undefined &&
    opts.runnerImageDigest !== null &&
    !RUNNER_IMAGE_DIGEST.test(opts.runnerImageDigest)
  )
    throw new LaunchError("RUNNER_IMAGE_DIGEST_INVALID");
  // #1186 round 3 (B3): read where this launch runs before anything starts. In a container (the
  // runner image) the stamp must name the runner digest, so the launcher never writes null
  // there: a container launch without --runner-image-digest is refused.
  const host = (opts.runnerHost ?? probeRunnerHost)();
  if (host.container !== false && (opts.runnerImageDigest ?? null) === null)
    throw new LaunchError("RUNNER_IMAGE_DIGEST_REQUIRED");
  // #1177: the recording updater is off; an operator environment naming another mode is refused
  // before anything starts (the variable's value is compared, never printed).
  const recordingEnv = baseEnv[RECORDING_UPDATE_ENV];
  if (recordingEnv !== undefined && recordingEnv !== R1_RECORDING_UPDATE)
    throw new LaunchError("RECORDING_UPDATE_MISMATCH");

  const osworldDir = resolve(opts.osworldDir);
  const repoRoot = resolve(opts.repoRoot);
  const commit = checkoutCommit(osworldDir);
  if (commit !== OSWORLD_HARNESS.commit) throw new LaunchError("OSWORLD_NOT_AT_PIN");
  // Each repo file is read once: the bytes hashed into the stamp are the bytes staged.
  const repoBytes = new Map<string, Uint8Array | null>();
  const readRepo = (rel: string) => {
    if (!repoBytes.has(rel)) repoBytes.set(rel, readOrNull(join(repoRoot, rel)));
    return repoBytes.get(rel) ?? null;
  };
  const { imageDigest: _fromConfig, ...harness } = stampHarness(
    commit,
    (rel) => readOrNull(join(osworldDir, rel)),
    { provider: MYCO_FLEET.provider, imageDigest: null, readRepoFile: readRepo },
  );
  const domain = domainOf(osworldDir, opts.taskId);
  if (domain === null) throw new LaunchError("TASK_NOT_IN_TASK_LIST");
  // R2 (#1308 item 7): R2's runner only (it calls the keeper), and the task's registered digest,
  // which the keeper checks before setup.
  const r2 = opts.r2 === true;
  let r2TaskSha256: string | null = null;
  if (r2) {
    const runner = readOrNull(join(osworldDir, OSWORLD_HARNESS.agentRunner));
    if (runner === null || sha256Hex(runner) !== R2_PATCHED_AGENT_RUNNER_SHA256)
      throw new LaunchError("R2_RUNNER_NOT_PATCHED");
    r2TaskSha256 = r2RegisteredTaskFileSha256(
      parseR2Prereg(readRepo(R2_CURRENT_PREREG)),
      opts.taskId,
    );
    if (r2TaskSha256 === null) throw new LaunchError("R2_TASK_NOT_REGISTERED");
  }

  // The modules staged into the run's module directory, by file name.
  const staged = new Map<string, Uint8Array>();
  for (const [name, pin] of Object.entries(STAGED_MODULES)) {
    const bytes = readRepo(pin.repoPath);
    if (bytes === null) throw new LaunchError(`MODULE_MISSING:${name}`);
    staged.set(name, bytes);
  }
  let hookStaged = false;
  for (const path of opts.extraModules ?? []) {
    const name = basename(path);
    if (!EXTRA_MODULE.test(name) || staged.has(name)) throw new LaunchError("EXTRA_MODULE_INVALID");
    const bytes = readOrNull(resolve(path));
    if (bytes === null) throw new LaunchError(`MODULE_MISSING:${name}`);
    // #1103: an extra module is one of the pinned route and capture modules, at its pin, or
    // the one DONE hook, pinned by digest only.
    // R2: the keeper too, at its pin, in an R2 launch only.
    const pin = Object.hasOwn(ROUTE_MODULES, name)
      ? ROUTE_MODULES[name]
      : r2 && name === R2_KEEPER.name
        ? R2_KEEPER
        : undefined;
    if (pin !== undefined) {
      if (sha256Hex(bytes) !== pin.sha256) throw new LaunchError(`MODULE_NOT_AT_PIN:${name}`);
    } else {
      if (hookStaged) throw new LaunchError(`EXTRA_MODULE_NOT_PINNED:${name}`);
      if (sha256Hex(bytes) !== DONE_HOOK.sha256)
        throw new LaunchError(`MODULE_NOT_AT_PIN:${DONE_HOOK.label}`);
      hookStaged = true;
    }
    staged.set(name, bytes);
  }
  if (r2 && !staged.has(R2_KEEPER.name)) throw new LaunchError("R2_KEEPER_NOT_STAGED");
  // A staged or start-up module the checkout root or the runner's directory also provides.
  const checkout = checkoutImportSurface(osworldDir);
  const runnerDir = OSWORLD_HARNESS.agentRunner.split("/").slice(0, -1).join("/");
  const watched = [...[...staged.keys()].map((n) => n.slice(0, -".py".length)), ...STARTUP_MODULES];
  for (const where of ["", runnerDir]) {
    const names = moduleNamesIn(checkout, where);
    for (const name of watched)
      if (names.has(name)) throw new LaunchError(`IMPORT_COLLISION:${name}`);
  }

  const runId = r1RunId(opts.runPrefix, opts.taskId);
  const runDir = join(resolve(opts.resultsRoot), runId);
  // The run's route file (#1072, #1091): built where the plumbing plan builds it, bound to this
  // run directory, model and step budget. A plumbing trial also gets the plan's manifest and
  // one-task meta file, so the plumbing check reads this same directory.
  // Named fields only: nothing on `opts.route` can rebind the run directory, model or budget.
  const routeInput: ModelRouteInput = {
    claudeCommand: opts.route?.claudeCommand ?? "",
    ...(opts.route?.turnTimeoutS !== undefined ? { turnTimeoutS: opts.route.turnTimeoutS } : {}),
    ...(opts.route?.taskTimeoutS !== undefined ? { taskTimeoutS: opts.route.taskTimeoutS } : {}),
    runDir,
    modelId: opts.model,
    maxSteps: opts.maxSteps,
  };
  let runFiles: Readonly<Record<string, string>>;
  // #1103: the route file's bytes, which the stamp binds by SHA-256.
  let routeContent: string;
  // #1122: the route's task clock, from the route file the run gets: the trial's bound adds
  // TRIAL_OVERHEAD_S to it.
  let taskTimeoutS: number;
  if (opts.plumbing === true) {
    if (opts.arm !== PLUMBING_ARM) throw new LaunchError("PLUMBING_ARM_NOT_GATED");
    const plan = planOsworldPlumbing({
      ...routeInput,
      runPrefix: opts.runPrefix,
      taskId: opts.taskId,
    });
    if ("refusals" in plan) throw new LaunchError("PLUMBING_PLAN_REFUSED");
    const planned = plan.files[ROUTE_FILE];
    if (planned === undefined) throw new LaunchError("PLUMBING_PLAN_REFUSED");
    runFiles = plan.files;
    routeContent = planned;
    taskTimeoutS = plan.manifest.taskTimeoutS;
  } else {
    const route = planModelRoute(routeInput);
    if ("refusals" in route) throw new LaunchError("MODEL_ROUTE_INVALID");
    // Pre-registration v4 (#1148, lead ruling 2026-12-06): an evidence launch runs on exactly
    // the final cap, 32 steps and 100 s per task, in every arm. A plumbing launch keeps the
    // plumbing plan's own limits (within the 50-step, 1800 s cap).
    if (opts.maxSteps !== R1_FINAL_BUDGET.maxSteps)
      throw new LaunchError("MAX_STEPS_NOT_PREREGISTERED");
    if (route.taskTimeoutS !== R1_FINAL_BUDGET.taskWallClockS)
      throw new LaunchError("TASK_TIMEOUT_NOT_PREREGISTERED");
    runFiles = { [ROUTE_FILE]: route.content };
    routeContent = route.content;
    taskTimeoutS = route.taskTimeoutS;
  }
  if (opts.runDirPremade === true) {
    let premade: ReturnType<typeof lstatSync> | null = null;
    try {
      premade = lstatSync(runDir);
    } catch {
      premade = null;
    }
    if (premade === null || !premade.isDirectory()) throw new LaunchError("RUN_DIR_NOT_PREMADE");
    if (readdirSync(runDir).length !== 0) throw new LaunchError("RUN_DIR_NOT_EMPTY");
  } else {
    if (existsSync(runDir)) throw new LaunchError("RUN_DIR_EXISTS");
    mkdirSync(resolve(opts.resultsRoot), { recursive: true });
    mkdirSync(runDir);
  }
  const moduleDir = join(runDir, MODULE_DIR);
  mkdirSync(moduleDir);
  for (const [name, bytes] of staged) writeFileSync(join(moduleDir, name), bytes, { flag: "wx" });
  const unsigned: Omit<RunStamp, "sha256"> = {
    schema: RUN_STAMP_SCHEMA,
    runId,
    taskId: opts.taskId,
    arm: opts.arm,
    resultTxt: resultTxtPath(opts.model, domain, opts.taskId),
    harness,
    imports: {
      layout: IMPORT_LAYOUT,
      staged: Object.fromEntries([...staged].map(([name, bytes]) => [name, sha256Hex(bytes)])),
      checkout,
    },
    // #1103: the route file is bound into the stamp; the grader refuses one edited after launch.
    routeSha256: sha256Hex(routeContent),
    // Lead ruling 2026-12-06: log the effective turn timeout and whether it was passed or
    // defaulted. The value is the route file's own; the default itself is planModelRoute's.
    turnTimeout: {
      seconds: (JSON.parse(routeContent) as { turnTimeoutS: number }).turnTimeoutS,
      source: opts.route?.turnTimeoutS !== undefined ? "explicit" : "defaulted",
    },
    // #1177 (v6): the patched runner's DesktopEnv runs with the recording updater off.
    recordingUpdate: R1_RECORDING_UPDATE,
    // #1187: where the runner ran (OS, kernel, user-namespace settings), for arm (c)'s sandbox.
    runnerHost: host,
    // #1186 round 2 (v7): the runner image docker resolved, or null on a host launch.
    runnerImageDigest: opts.runnerImageDigest ?? null,
  };
  const stamp: RunStamp = { ...unsigned, sha256: runStampSha256(unsigned) };
  writeFileSync(join(runDir, RUN_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`, {
    flag: "wx",
  });
  for (const [name, content] of Object.entries(runFiles))
    writeFileSync(join(runDir, name), content, { flag: "wx" });

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv))
    if (v !== undefined && !k.startsWith("PYTHON")) env[k] = v;
  env.PYTHONPATH = [moduleDir, osworldDir].join(":");
  env.PYTHONSAFEPATH = "1";
  env.PYTHONPYCACHEPREFIX = join(runDir, PYCACHE_DIR);
  env[IMAGE_ENV] = opts.imageRef;
  env[DESKTOP_LEDGER_ENV] = join(runDir, DESKTOP_LEDGER_FILE);
  env[RUN_STAMP_ENV] = stamp.sha256;
  env[RECORDING_UPDATE_ENV] = R1_RECORDING_UPDATE;
  const args = [
    "-P",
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
    join(runDir, RUN_RESULTS_DIR),
    "--specific_task_id",
    opts.taskId,
    "--num_envs",
    "1",
    "--myco_arm",
    opts.arm,
    "--myco_run_prefix",
    opts.runPrefix,
    "--myco_model_route",
    join(runDir, ROUTE_FILE),
    ...(opts.gateCmd ? ["--myco_gate_cmd", opts.gateCmd] : []),
    ...(r2 && r2TaskSha256 !== null
      ? [R2_RUNNER_RUN_DIR_ARG, runDir, R2_RUNNER_TASK_SHA256_ARG, r2TaskSha256]
      : []),
  ];
  const exitCode = run({
    command: opts.python ?? "python3",
    args,
    cwd: osworldDir,
    env,
    timeoutS: taskTimeoutS + TRIAL_OVERHEAD_S,
  });
  return { runId, runDir, stamp, exitCode, timedOut: exitCode === RUNNER_TIMED_OUT_EXIT };
}
