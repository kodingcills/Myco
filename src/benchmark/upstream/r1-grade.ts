/**
 * R1 ground truth for the public OSWorld subset: OSWorld's OWN evaluation path, unmodified
 * (lead ruling 2026-11-27 ~13:55Z, gap item 2).
 *
 * The path at OSWORLD_HARNESS.commit: the standard Claude runner
 * (`scripts/python/run_multienv_claude.py`) calls `lib_run_single.run_single_example`, which
 * after the agent loop calls `env.evaluate()` (`DesktopEnv.evaluate`: its postconfig through
 * the setup controller, its own getters through the in-VM controller, its own metrics, the
 * FAIL-action rule) and writes that return value to `<example_result_dir>/result.txt`.
 *
 * This module does not evaluate anything. It:
 *  - refuses a run whose recorded harness (repo, commit, SHA-256 of each pinned harness
 *    file) is not exactly OSWORLD_HARNESS, so a score from a modified or other evaluator is
 *    `ungradable`, never a pass;
 *  - refuses a run whose desktops ran an image other than the pre-registered digest, ran on
 *    more than one digest, or recorded none (#759);
 *  - grades a launched trial (`gradeR1Run`) only from the run stamp the operator launcher
 *    (`./launch.ts`) wrote into that trial's run directory at launch (#745): the stamp is
 *    bound by SHA-256 to its own content, the run id, the task id and the `result.txt` path,
 *    so a hand-edited stamp, or one copied from another run, is refused; the image digest is
 *    the one the container runtime reported for each desktop, which the fleet provider
 *    appended to the run's desktop ledger, tied to the same stamp;
 *  - refuses a launched trial whose stamp does not show the runner's import surface as pinned
 *    (`importSurfaceProblems`): the modules the launcher staged must be the pinned bytes (the
 *    fleet provider, the asset pin, the route and capture modules at their
 *    `OSWORLD_ROUTE_MODULES` pins and the DONE hook at its digest-only pin `DONE_HOOK`, #1103),
 *    and every loadable module in the checkout must be
 *    the pinned checkout's, so a module planted in, or changed in, the checkout is refused even
 *    when every pinned file is clean;
 *  - requires the route file (`model-route.json`) to be a regular file with one link and the
 *    SHA-256 the run stamp records (#1103, #1123);
 *  - refuses a run whose stamp does not record the pinned Hugging Face asset revision and the
 *    pinned runtime rewrite module (#1021, OSWORLD_HF_ASSETS), so no score rests on assets
 *    fetched from a moving branch;
 *  - reads the score upstream wrote to `result.txt` and maps it: `pass` iff exactly 1.0
 *    (lead ruling `pass-threshold`, 2026-12-06, #1148), `fail` for any other finite score, `ungradable` when
 *    the file is missing or is not one number (an errored task writes no result.txt); a
 *    missing result whose `traj.jsonl` records the shared setup's abort is `SETUP_INVALID`,
 *    not `RESULT_MISSING` (pre-registration v4, #1148);
 *  - reads the last action upstream logged to `traj.jsonl`, for the record.
 *
 * Repeated attempts (outer-loop ruling 2026-12-09 05:43Z, N8 option a; #1235, #1236): when one
 * (task, arm) has several RECORD lines in the measured-R1 results root (`<results root>/RECORD.md`,
 * written by `scripts/r1-evidence-drive.sh`), grade the last attempt that was not a usage-limit
 * pause, and exclude limit-hit attempts. This is a grading rule, not a pre-registration change:
 * the frozen v7 file is untouched and there is no v8. Enforced in `./r1-attempts.ts`
 * (`gradeMeasuredR1Root`, the entry point for the measured-R1 root): it joins each RECORD line
 * with the supervisor's `supervise/ledger.tsv` by run id for its cause, refusing the root on any
 * line that does not parse or join; excludes `USAGE_LIMIT`, `POSSIBLE_USAGE_LIMIT` and
 * `TRANSIENT_RATE_LIMIT` attempts (a completed trial that saw a 429 is `RECORDED` and graded);
 * grades the last remaining attempt by RECORD.md append order, noting any disagreement with
 * run-id suffix order; and reports a pair whose every attempt is limit-hit as ungraded
 * (`ALL_ATTEMPTS_LIMIT_HIT`), never graded from a limit-hit attempt. This module still grades
 * one run directory per call (`gradeR1Run`); `r1-attempts.ts` chooses which.
 *
 * It never runs a getter, a postconfig step or a metric itself, never imports the MOCK metric
 * runner (`./evaluate.ts`), and launches no process (test/benchmark/upstream-r1-grade.test.ts).
 * Independence: it imports nothing from src/gate or src/gate-hooks; neither imports it
 * (test/benchmark/independence.test.ts). Reasons are codes.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sha256Hex } from "./import.ts";
import {
  MYCO_FLEET,
  OSWORLD_DONE_HOOK_SHA256,
  OSWORLD_HARNESS,
  OSWORLD_HF_ASSETS,
  OSWORLD_ROUTE_MODULES,
  OSWORLD_SLIDE_PANE_SETUP,
} from "./pins.ts";

/** The grader version every R1 row must carry: the upstream evaluate path at the pin. */
export const OSWORLD_EVALUATE_GRADER = `osworld-desktopenv-evaluate@${OSWORLD_HARNESS.commit}`;
export const R1_PASS_SCORE = 1.0;

/**
 * What a run used: the OSWorld checkout's files, the provider and its Myco files, and the
 * image its desktops ran. For a launched R1 trial the launcher computes everything but the
 * image digest from the files it executes, and the digest comes from the desktop ledger
 * (`gradeR1Run`); a caller never supplies it.
 */
export interface HarnessStamp {
  readonly repo: string;
  readonly commit: string;
  /** Path relative to the checkout root -> SHA-256 of the bytes the run used. */
  readonly files: Readonly<Record<string, string>>;
  /** The DesktopEnv provider the run used (lead ruling 14:05Z: the Myco fleet, every arm). */
  readonly provider: string;
  /** The fleet image's digest (`sha256:<64 hex>`); null for the parity reference. */
  readonly imageDigest: string | null;
  /** Myco repo path -> SHA-256 of the provider and image files the run used. */
  readonly fleetFiles: Readonly<Record<string, string>>;
  /**
   * The Hugging Face asset pin the run fetched by (#1021): the dataset, its revision and the
   * SHA-256 of the runtime rewrite module the patched runner loaded (null if absent).
   */
  readonly hfAssets?: HfAssetsStamp;
}

export interface HfAssetsStamp {
  readonly repo: string;
  readonly revision: string;
  readonly moduleSha256: string | null;
}

export type StampProvider = typeof MYCO_FLEET.provider | typeof MYCO_FLEET.referenceProvider;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface R1ExampleGrade {
  readonly graderVersion: typeof OSWORLD_EVALUATE_GRADER;
  readonly taskId: string;
  /** The image digest the run's desktops ran, as stamped (null when none was recorded). */
  readonly imageDigest: string | null;
  readonly status: "pass" | "fail" | "ungradable";
  /** The score `DesktopEnv.evaluate()` returned, or null when none was read. */
  readonly upstreamScore: number | null;
  /** The last action upstream logged (`DONE`, `FAIL`, `WAIT` or a command), or null. */
  readonly lastAction: string | null;
  readonly codes: readonly string[];
}

/** Stamp a checkout: the commit plus the SHA-256 of every pinned harness file (null if absent). */
export function stampHarness(
  commit: string,
  readFile: (rel: string) => Uint8Array | null,
  run: {
    readonly provider: string;
    readonly imageDigest: string | null;
    readonly readRepoFile: (rel: string) => Uint8Array | null;
  },
): HarnessStamp {
  const files: Record<string, string> = {};
  for (const rel of Object.keys(OSWORLD_HARNESS.files)) {
    const bytes = readFile(rel);
    if (bytes !== null) files[rel] = sha256Hex(bytes);
  }
  const fleetFiles: Record<string, string> = {};
  const pinned =
    run.provider === MYCO_FLEET.referenceProvider ? MYCO_FLEET.referenceFiles : MYCO_FLEET.files;
  for (const rel of Object.keys(pinned)) {
    const bytes = run.readRepoFile(rel);
    if (bytes !== null) fleetFiles[rel] = sha256Hex(bytes);
  }
  const hfModule = run.readRepoFile(OSWORLD_HF_ASSETS.module);
  return {
    repo: OSWORLD_HARNESS.repo,
    commit,
    files,
    provider: run.provider,
    imageDigest: run.imageDigest,
    fleetFiles,
    hfAssets: {
      repo: OSWORLD_HF_ASSETS.repo,
      revision: OSWORLD_HF_ASSETS.revision,
      moduleSha256: hfModule === null ? null : sha256Hex(hfModule),
    },
  };
}

/**
 * Codes for every way a stamp differs from the pinned harness; empty when it matches. R1 rows
 * need the `myco-fleet` provider (every arm, 14:05Z); the parity reference passes
 * `utm-reference`. With `registeredImageDigest` (the pre-registration's
 * `harness.provider.imageDigest`, #759), a fleet stamp must also carry exactly that digest.
 */
export function harnessStampProblems(
  stamp: HarnessStamp,
  provider: StampProvider = MYCO_FLEET.provider,
  registeredImageDigest?: string,
): string[] {
  const out: string[] = [];
  if (stamp.repo !== OSWORLD_HARNESS.repo) out.push("HARNESS_REPO_MISMATCH");
  if (stamp.commit !== OSWORLD_HARNESS.commit) out.push("HARNESS_COMMIT_MISMATCH");
  for (const [rel, upstreamDigest] of Object.entries(OSWORLD_HARNESS.files)) {
    // Patched files (runner: gate hook and fleet choice; provider registration) carry their
    // documented patched digest; every other file its upstream digest.
    const digest = OSWORLD_HARNESS.patchedFiles[rel] ?? upstreamDigest;
    const got = stamp.files?.[rel];
    if (got === undefined) out.push(`HARNESS_FILE_MISSING:${rel}`);
    else if (got !== digest) out.push(`HARNESS_FILE_MODIFIED:${rel}`);
  }
  if (stamp.provider !== provider) out.push("HARNESS_PROVIDER_MISMATCH");
  if (provider === MYCO_FLEET.provider && !IMAGE_DIGEST.test(String(stamp.imageDigest)))
    out.push("HARNESS_IMAGE_NOT_PINNED");
  if (
    provider === MYCO_FLEET.provider &&
    registeredImageDigest !== undefined &&
    IMAGE_DIGEST.test(String(stamp.imageDigest)) &&
    stamp.imageDigest !== registeredImageDigest
  )
    out.push("HARNESS_IMAGE_NOT_REGISTERED");
  const pinned =
    provider === MYCO_FLEET.referenceProvider ? MYCO_FLEET.referenceFiles : MYCO_FLEET.files;
  for (const [rel, digest] of Object.entries(pinned)) {
    const got = stamp.fleetFiles?.[rel];
    if (got === undefined) out.push(`FLEET_FILE_MISSING:${rel}`);
    else if (got !== digest) out.push(`FLEET_FILE_MODIFIED:${rel}`);
  }
  // #1021: every run fetches its Hugging Face assets by the pinned revision, never `main`.
  const hf = stamp.hfAssets;
  if (hf === undefined || hf === null) out.push("HF_ASSET_PIN_MISSING");
  else {
    if (hf.repo !== OSWORLD_HF_ASSETS.repo || hf.revision !== OSWORLD_HF_ASSETS.revision)
      out.push("HF_ASSET_PIN_MISMATCH");
    if (hf.moduleSha256 !== OSWORLD_HF_ASSETS.moduleSha256) out.push("HF_ASSET_MODULE_MODIFIED");
  }
  return out;
}

const SCORE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

/**
 * v4 (#1148): the code for a task whose shared setup could not be proved
 * (`src/osworld-route/myco_impress_setup.py` raises `SetupInvalid("SETUP_INVALID: <stage>")`
 * before trial binding). Distinct from RESULT_MISSING: the analysis counts it per arm and treats
 * any occurrence as a protocol failure (`prereg.ts` `SETUP_INVALID_PROTOCOL_FAILURE`).
 */
export const SETUP_INVALID_CODE = "SETUP_INVALID";

/**
 * Whether upstream's runner recorded a SETUP_INVALID abort for this task in `traj.jsonl`. The
 * pinned runner's task handler (`run_multienv_claude.py`, `except Exception as e:`) appends
 * `{"Error": "<domain>/<task id> - <exception text>"}`; the setup's exception text is
 * `SETUP_INVALID: <stage>`. The record must be the file's last line (the setup runs before any
 * step, so nothing follows it) and name this task.
 */
export function setupInvalidRecorded(trajJsonl: string | null, taskId: string): boolean {
  const setup = OSWORLD_SLIDE_PANE_SETUP;
  if (trajJsonl === null || taskId !== setup.taskId) return false;
  const last = trajJsonl
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .at(-1);
  if (last === undefined) return false;
  // Match the sole property before parsing, since JSON.parse collapses duplicate keys.
  if (!/^\s*\{\s*"Error"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/.test(last)) return false;
  try {
    const { Error: error } = JSON.parse(last) as { Error: string };
    const prefix = `${setup.domain}/${setup.taskId} - ${SETUP_INVALID_CODE}: `;
    return error.startsWith(prefix) && setup.stages.has(error.slice(prefix.length));
  } catch {
    return false;
  }
}

function lastActionOf(trajJsonl: string | null): string | null {
  if (trajJsonl === null) return null;
  const lines = trajJsonl.split("\n").filter((l) => l.trim().length > 0);
  const last = lines.at(-1);
  if (last === undefined) return null;
  try {
    const action = (JSON.parse(last) as { action?: unknown }).action;
    if (typeof action === "string") return action.split("\n")[0] ?? "";
    if (action && typeof action === "object") {
      const type = (action as { action_type?: unknown }).action_type;
      if (typeof type === "string") return type;
      const command = (action as { command?: unknown }).command;
      if (typeof command === "string") return command.split("\n")[0] ?? "";
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Grade one example from what OSWorld's runner wrote into its example result directory.
 * `files` holds the raw text of `result.txt` and `traj.jsonl` (null when absent).
 */
export function gradeR1Example(input: {
  readonly taskId: string;
  readonly stamp: HarnessStamp;
  readonly files: { readonly resultTxt: string | null; readonly trajJsonl: string | null };
  /** The pre-registration's `harness.provider.imageDigest` (#759). */
  readonly registeredImageDigest: string;
}): R1ExampleGrade {
  const base = {
    graderVersion: OSWORLD_EVALUATE_GRADER,
    taskId: input.taskId,
    imageDigest: typeof input.stamp.imageDigest === "string" ? input.stamp.imageDigest : null,
    lastAction: lastActionOf(input.files.trajJsonl),
  } as const;
  const harness = harnessStampProblems(
    input.stamp,
    MYCO_FLEET.provider,
    input.registeredImageDigest,
  );
  if (!IMAGE_DIGEST.test(String(input.registeredImageDigest)))
    harness.push("REGISTERED_IMAGE_NOT_PINNED");
  if (harness.length > 0)
    return { ...base, status: "ungradable", upstreamScore: null, codes: harness };
  const raw = input.files.resultTxt;
  if (raw === null)
    return {
      ...base,
      status: "ungradable",
      upstreamScore: null,
      codes: [
        setupInvalidRecorded(input.files.trajJsonl, input.taskId)
          ? SETUP_INVALID_CODE
          : "RESULT_MISSING",
      ],
    };
  const text = raw.trim();
  const score = SCORE.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(score))
    return { ...base, status: "ungradable", upstreamScore: null, codes: ["RESULT_UNPARSEABLE"] };
  return score === R1_PASS_SCORE
    ? { ...base, status: "pass", upstreamScore: score, codes: ["UPSTREAM_EVALUATE_PASS"] }
    : { ...base, status: "fail", upstreamScore: score, codes: ["UPSTREAM_EVALUATE_FAIL"] };
}

/** Raw `result.txt` and `traj.jsonl` from an example result directory (null when absent). */
export function readExampleFiles(dir: string): {
  readonly resultTxt: string | null;
  readonly trajJsonl: string | null;
} {
  return {
    resultTxt: readText(join(dir, "result.txt")),
    trajJsonl: readText(join(dir, "traj.jsonl")),
  };
}

const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);

/**
 * One trial's run directory (#1091): the one layout the launcher (`./launch.ts`) writes, this
 * grader (`gradeR1Run`) reads and the plumbing check (`./plumbing.ts`) reads.
 *
 *   <results root>/<run id>/            the run directory, named by the trial's run id
 *     myco-run-stamp.json               the run stamp (`RUN_STAMP_FILE`)
 *     myco-fleet-desktops.jsonl         the desktop ledger (`DESKTOP_LEDGER_FILE`)
 *     model-route.json                  the route file, passed as `--myco_model_route`
 *                                       (`RUN_ROUTE_FILE`; its SHA-256 is in the stamp)
 *     results/                          the runner's `--result_dir` (`RUN_RESULTS_DIR`)
 *       <stamp.resultTxt>               where upstream writes `result.txt` and `traj.jsonl`
 *     claude-code/<run id>/, myco-decisions/   the route's and the recorder's own records
 *
 * The run stamp (#745). The operator launcher writes it at the root of the run directory
 * before it starts the runner: outside the runner's `--result_dir`, so upstream's runner,
 * which empties an example directory that has no `result.txt`, never touches it.
 */
export const RUN_STAMP_FILE = "myco-run-stamp.json";
/** The run's $0 model route file, passed as `--myco_model_route`; the stamp records its SHA-256. */
export const RUN_ROUTE_FILE = "model-route.json";
/** The runner's `--result_dir`, inside the run directory; the stamp's `resultTxt` is relative to it. */
export const RUN_RESULTS_DIR = "results";
export const RUN_STAMP_SCHEMA = "myco.r1.run-stamp/1";
/**
 * #1177 (lead ruling 2026-12-07 17:1xZ, pre-registration v6): OSWorld's recording updater is off
 * for every live R1 runner, as for both parity arms (`parity.ts` `PARITY_RECORDING_UPDATE`, #1176).
 */
export const R1_RECORDING_UPDATE = "off";
/** The variable upstream's DesktopEnv falls back to when no `recording_update` is passed. */
export const RECORDING_UPDATE_ENV = "OSWORLD_RECORDING_UPDATE";
/**
 * The desktop ledger (#759): the fleet provider appends one line per desktop it starts, with
 * the image digest the container runtime reports for that container and the run stamp's
 * SHA-256 (both passed by the launcher through the environment, as a path and a digest).
 */
export const DESKTOP_LEDGER_FILE = "myco-fleet-desktops.jsonl";
export const DESKTOP_LEDGER_SCHEMA = "myco.fleet.desktop/1";
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * #1187: the user-namespace sysctls the self-check sandbox depends on (`/proc/sys/<path>`), by
 * stamp key. Each value is the file's trimmed text, or `null` when the file does not exist.
 */
export const RUNNER_USERNS_SYSCTLS = {
  apparmorRestrictUnprivilegedUserns: "kernel/apparmor_restrict_unprivileged_userns",
  unprivilegedUsernsClone: "kernel/unprivileged_userns_clone",
  maxUserNamespaces: "user/max_user_namespaces",
} as const;

/**
 * #1190, registered in pre-registration v7 (`harness.runner.runnerHost`): an arm-(c) run stamp
 * must show where its self-check sandbox could be built: a `runnerHost` (else
 * `RUN_STAMP_RUNNER_HOST_MISSING`) on Linux (else `RUN_STAMP_RUNNER_HOST_NOT_LINUX`) with
 * unprivileged user namespaces allowed: `apparmorRestrictUnprivilegedUserns` "0" or null,
 * `unprivilegedUsernsClone` "1" or null, and `maxUserNamespaces` a positive integer (else
 * `RUN_STAMP_RUNNER_USERNS_BLOCKED`). Other arms record it and are not held to it. `gradeR1Run`
 * applies it; it is kept out of `runStampProblems`, which the evidence driver's stamp check maps
 * to its own exit codes.
 */
export function runnerHostProblems(stamp: {
  readonly arm?: unknown;
  readonly runnerHost?: unknown;
}): string[] {
  if (stamp.arm !== "self-check") return [];
  const host = stamp.runnerHost;
  if (!host || typeof host !== "object" || Array.isArray(host))
    return ["RUN_STAMP_RUNNER_HOST_MISSING"];
  const h = host as { os?: unknown; userns?: unknown };
  if (h.os !== "linux") return ["RUN_STAMP_RUNNER_HOST_NOT_LINUX"];
  const u = h.userns;
  if (!u || typeof u !== "object" || Array.isArray(u)) return ["RUN_STAMP_RUNNER_USERNS_BLOCKED"];
  const userns = u as Record<string, unknown>;
  const apparmor = userns.apparmorRestrictUnprivilegedUserns;
  const clone = userns.unprivilegedUsernsClone;
  const maxNs = userns.maxUserNamespaces;
  if (
    (apparmor !== null && apparmor !== "0") ||
    (clone !== null && clone !== "1") ||
    typeof maxNs !== "string" ||
    !/^[1-9][0-9]*$/.test(maxNs)
  )
    return ["RUN_STAMP_RUNNER_USERNS_BLOCKED"];
  return [];
}

/** The refusal `runnerImageProblems` returns (the stamp check's exit 33 maps to it). */
export const RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED = "RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED";

/**
 * #1186 round 2, pre-registration v7 (`harness.runner.runnerImageDigest`): the runner image a
 * trial ran in is the registered one, as `harness.provider.imageDigest` holds the fleet image.
 * Fail closed: first `runnerLaunchProblems` (the digest bound to where the launcher ran: null
 * only for a proven host launch, `runnerHost.container === false`, of arm (a) or (b); a digest
 * only in a container). Then, when `driver` is given (the evidence driver's own result: `host`,
 * or the digest it resolved), the stamp must match it exactly: null for `host`, that digest
 * otherwise. Then any non-null value must equal `registered`, which must itself be a
 * `sha256:<64 hex>` string, so the placeholder `PENDING_REBUILD_FROM_MAIN`, an array-wrapped
 * digest or a missing registration refuses every trial that ran in the runner. Returns
 * `[RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED]` or `[]`. scripts/r1-stamp-check.ts applies it with the
 * driver's result (exit 33, `RUNNER_IMAGE_DIGEST_NOT_REGISTERED`), and `gradeR1Run` when given
 * the registered digest (it applies `runnerLaunchProblems` to every run).
 */
export function runnerImageProblems(
  stamp: {
    readonly arm?: unknown;
    readonly runnerImageDigest?: unknown;
    readonly runnerHost?: unknown;
  },
  registered: unknown,
  driver?: { readonly launched: unknown },
): string[] {
  const no = [RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED];
  if (runnerLaunchProblems(stamp).length > 0) return no;
  const used = stamp.runnerImageDigest;
  // #1186 round 3 (B3): the driver binds what it actually did. `host` for a host launch (the
  // stamp must record null), else the digest it resolved with `docker image inspect` (the stamp
  // must record exactly it). Any other value, or a mismatch either way, refuses.
  if (driver !== undefined) {
    const launched = driver.launched;
    if (launched === "host") {
      if (used !== null) return no;
    } else if (typeof launched !== "string" || !IMAGE_DIGEST.test(launched) || used !== launched)
      return no;
  }
  if (used === null) return [];
  if (typeof registered !== "string" || !IMAGE_DIGEST.test(registered) || used !== registered)
    return no;
  return [];
}

/**
 * #1186 round 3 (B3, outer-loop ruling 2026-12-08): the stamp's runner digest is bound to where
 * the launcher ran. Fail closed: the stamp must carry `runnerImageDigest` and a `runnerHost`
 * object whose `container` is a boolean. `null` is accepted only with `runnerHost.container`
 * `false` (a launch proven on the host) and only for arm (a) or (b); a non-null value must be a
 * `sha256:<64 hex>` string with `container` `true` (the runner image). So `container: true` with
 * null (a runner trial labelled as a host arm) and `container: false` with a digest refuse, as
 * do a missing, array, string or otherwise malformed `runnerHost`. Returns
 * `[RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED]` or `[]`. It needs no registered digest, so
 * `gradeR1Run` applies it to every run; `runnerImageProblems` applies it first.
 */
export function runnerLaunchProblems(stamp: {
  readonly arm?: unknown;
  readonly runnerImageDigest?: unknown;
  readonly runnerHost?: unknown;
}): string[] {
  const no = [RUN_STAMP_RUNNER_IMAGE_NOT_REGISTERED];
  if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return no;
  if (!Object.hasOwn(stamp, "runnerImageDigest")) return no;
  const host = stamp.runnerHost;
  if (!host || typeof host !== "object" || Array.isArray(host)) return no;
  const container = (host as { container?: unknown }).container;
  if (typeof container !== "boolean") return no;
  const used = stamp.runnerImageDigest;
  if (used === null) {
    if (container !== false) return no;
    return stamp.arm === "no-gate" || stamp.arm === "gate-before-done" ? [] : no;
  }
  if (typeof used !== "string" || !IMAGE_DIGEST.test(used) || container !== true) return no;
  return [];
}

export interface RunnerHost {
  /** `process.platform` of the launcher (`linux` for the Linux runner, #1187). */
  readonly os: string;
  /** `os.release()`: the kernel release. */
  readonly kernel: string;
  /** `process.arch`. */
  readonly arch: string;
  /** Inside a container (`/.dockerenv` exists): the runner image of #1187. */
  readonly container: boolean;
  readonly userns: { readonly [K in keyof typeof RUNNER_USERNS_SYSCTLS]: string | null };
}

export interface RunStamp {
  readonly schema: typeof RUN_STAMP_SCHEMA;
  /** The trial's run id, as the runner patch builds it: `<run prefix>-<task id>`. */
  readonly runId: string;
  readonly taskId: string;
  readonly arm: string;
  /** Where upstream writes this trial's `result.txt`, relative to the runner's `--result_dir`. */
  readonly resultTxt: string;
  /** What the launcher hashed from the files it ran; the image digest comes from the ledger. */
  readonly harness: Omit<HarnessStamp, "imageDigest">;
  /** Every module the runner can import from the search path the launcher set (#745 B2). */
  readonly imports: ImportSurfaceStamp;
  /** SHA-256 of the route file the launcher wrote (`RUN_ROUTE_FILE`), as written (#1103). */
  readonly routeSha256: string;
  /**
   * The route's effective turn timeout (the route file's `turnTimeoutS`) and whether the launch
   * passed it (`explicit`) or the route defaulted it (`defaulted`: the smaller of 900 s and the
   * task clock, so 100 s on an evidence launch). Lead ruling 2026-12-06: the run record logs
   * both. Stamps written before this field have none.
   */
  readonly turnTimeout?: { readonly seconds: number; readonly source: "explicit" | "defaulted" };
  /**
   * OSWorld's guest recording updater mode the runner's DesktopEnv used (#1177, pre-registration
   * v6): always `R1_RECORDING_UPDATE` ("off"), the mode parity passed under (#1176). The patched
   * runner passes `recording_update="off"` explicitly; the launcher refuses a conflicting
   * `OSWORLD_RECORDING_UPDATE` and writes this field. `runStampProblems` refuses a stamp without
   * it (`RUN_STAMP_RECORDING_UPDATE_MISSING`) or with another value
   * (`RUN_STAMP_RECORDING_UPDATE_WRONG`).
   */
  readonly recordingUpdate?: string;
  /**
   * #1187: where the runner ran, so the evidence shows where arm (c)'s self-check sandbox was
   * (or could not be) built: the launcher's OS, kernel release and architecture, and the kernel's
   * user-namespace settings as read from /proc/sys (`null` when the file does not exist, as on
   * macOS). Pre-registration v7 (#1186) registers it: `runnerHostProblems` (applied by
   * `gradeR1Run`, not by `runStampProblems`) requires it for arm (c), on Linux with user
   * namespaces allowed. Stamps written before #1187 have none.
   */
  readonly runnerHost?: RunnerHost;
  /**
   * #1186 round 2 (pre-registration v7 `harness.runner.runnerImageDigest`): the Linux runner
   * image the trial ran in, as docker resolved it (`sha256:<64 hex>`, the digest of the
   * requested repository's `RepoDigests` entry, read by scripts/r1-evidence-drive.sh with
   * `docker image inspect` and passed to the launcher as `--runner-image-digest`), or `null` for
   * a launch on the host (no runner image; arms (a) and (b) only). `runnerImageProblems` holds it
   * to the registered digest. Stamps written before it have none, and are refused.
   */
  readonly runnerImageDigest?: string | null;
  /** SHA-256 of the canonical JSON of every other field: an edited stamp no longer matches. */
  readonly sha256: string;
}

/**
 * The launch layout `launch.ts` uses, by version: the runner starts in safe-path mode (no
 * script-directory entry), its search path is exactly the launcher's fresh module directory
 * in the run directory and then the checkout, bytecode is read and written only under the
 * run directory's own cache prefix, and every other interpreter variable is dropped.
 */
export const IMPORT_LAYOUT = "myco.r1.imports/1";

/**
 * What the runner could import, as the launcher found it just before it started the runner:
 * the modules it wrote into the run's module directory (file name -> SHA-256 of the bytes
 * written) and every loadable module file in the checkout (path -> SHA-256), which must be
 * the pinned checkout's (OSWORLD_HARNESS.importSurfaceSha256).
 */
export interface ImportSurfaceStamp {
  readonly layout: string;
  readonly staged: Readonly<Record<string, string>>;
  readonly checkout: Readonly<Record<string, string>>;
}

/** The modules the launcher stages from this repository: file name -> repo path, pinned digest. */
export const STAGED_MODULES: Readonly<
  Record<string, { readonly repoPath: string; readonly sha256: string }>
> = {
  "myco_fleet_provider.py": {
    repoPath: MYCO_FLEET.adapter,
    sha256: MYCO_FLEET.files[MYCO_FLEET.adapter] as string,
  },
  "hf_asset_pin.py": { repoPath: OSWORLD_HF_ASSETS.module, sha256: OSWORLD_HF_ASSETS.moduleSha256 },
};

/**
 * The route and capture modules every R1 launch stages as extra modules (#1103): file name ->
 * repo path and its `OSWORLD_ROUTE_MODULES` pin. The launcher refuses one at any other digest;
 * the grader expects exactly these digests, whatever its caller or the stamp says.
 */
export const ROUTE_MODULES: Readonly<
  Record<string, { readonly repoPath: string; readonly sha256: string }>
> = Object.fromEntries(
  Object.entries(OSWORLD_ROUTE_MODULES).map(([repoPath, sha256]) => [
    basename(repoPath),
    { repoPath, sha256 },
  ]),
);

/**
 * The DONE hook every R1 launch stages as its one further extra module (#1103), pinned by
 * digest only (`OSWORLD_DONE_HOOK_SHA256`): this module never names it. The launcher stages
 * exactly one `myco_*.py` module beyond `ROUTE_MODULES`, and only at this digest; the grader
 * expects exactly one such staged module at this digest, and reports it under `label`.
 */
export const DONE_HOOK = { label: "done-hook", sha256: OSWORLD_DONE_HOOK_SHA256 } as const;

/** The file names an extra staged module may have (the launcher's own rule, `launch.ts`). */
const EXTRA_MODULE_NAME = /^myco_[a-z0-9_]+\.py$/;

/** SHA-256 of the canonical JSON of a checkout's module map (path -> SHA-256). */
export const importSurfaceSha256 = (files: Readonly<Record<string, string>>) =>
  sha256Hex(canonical(files));

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Codes for every way a run stamp's import record is not the pinned one: another layout, a
 * staged module other than the pinned bytes (`STAGED_MODULES`, `ROUTE_MODULES` and `DONE_HOOK`,
 * from `pins.ts` only: no caller and no stamp supplies an expected digest, #1103), a staged module
 * missing or unexpected, or a checkout whose loadable modules are not exactly the pinned
 * checkout's (a planted, shadowing, modified or missing module). Empty when it is.
 */
export function importSurfaceProblems(imports: unknown): string[] {
  if (!isRecord(imports)) return ["IMPORTS_MISSING"];
  const out: string[] = [];
  if (imports.layout !== IMPORT_LAYOUT) out.push("IMPORT_LAYOUT_MISMATCH");
  const staged = isRecord(imports.staged) ? imports.staged : {};
  if (!isRecord(imports.staged)) out.push("IMPORT_STAGED_MISSING");
  const want: Record<string, string> = {};
  for (const [name, pin] of Object.entries(ROUTE_MODULES)) want[name] = pin.sha256;
  for (const [name, pin] of Object.entries(STAGED_MODULES)) want[name] = pin.sha256;
  // The DONE hook, by digest only: exactly one further `myco_*.py` staged module, at its pin.
  // A lone further module at another digest is the hook modified; none at all is it missing.
  const further = Object.keys(staged)
    .filter((name) => !Object.hasOwn(want, name) && EXTRA_MODULE_NAME.test(name))
    .sort();
  const offPin = further.length === 1 ? further[0] : undefined;
  const hook = further.find((name) => staged[name] === DONE_HOOK.sha256) ?? offPin;
  for (const name of [...new Set([...Object.keys(want), ...Object.keys(staged)])].sort()) {
    if (name === hook) continue;
    if (!Object.hasOwn(staged, name)) out.push(`IMPORT_STAGED_MISSING:${name}`);
    else if (!Object.hasOwn(want, name)) out.push(`IMPORT_STAGED_UNEXPECTED:${name}`);
    else if (staged[name] !== want[name]) out.push(`IMPORT_STAGED_MODIFIED:${name}`);
  }
  if (hook === undefined) out.push(`IMPORT_STAGED_MISSING:${DONE_HOOK.label}`);
  else if (staged[hook] !== DONE_HOOK.sha256) out.push(`IMPORT_STAGED_MODIFIED:${DONE_HOOK.label}`);
  if (!isRecord(imports.checkout)) out.push("IMPORT_SURFACE_MISSING");
  else if (
    importSurfaceSha256(imports.checkout as Record<string, string>) !==
    OSWORLD_HARNESS.importSurfaceSha256
  )
    out.push("IMPORT_SURFACE_MODIFIED");
  return out;
}

/** Canonical JSON (keys sorted at every level), the same form as prereg.ts `canonicalJson`. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** The binding digest of a run stamp: SHA-256 of the canonical JSON of all but `sha256`. */
export function runStampSha256(stamp: Omit<RunStamp, "sha256"> | RunStamp): string {
  const { sha256: _ignored, ...rest } = stamp as RunStamp;
  return sha256Hex(canonical(rest));
}

/** The run id the runner patch gives one trial (`f"{args.myco_run_prefix}-{example_id}"`). */
export const r1RunId = (runPrefix: string, taskId: string) => `${runPrefix}-${taskId}`;

/** Where upstream's runner writes one task's `result.txt`, relative to its `--result_dir`. */
export const resultTxtPath = (model: string, domain: string, taskId: string) =>
  [
    OSWORLD_HARNESS.actionSpace,
    OSWORLD_HARNESS.observationType,
    model,
    domain,
    taskId,
    "result.txt",
  ].join("/");

/**
 * Codes for every way a parsed run stamp is not the one the launcher wrote for this trial:
 * not a run stamp, edited after it was written, from another run or task, or naming a
 * `result.txt` other than upstream's path for its task. Empty when it is.
 */
export function runStampProblems(
  stamp: unknown,
  expected: { readonly runId: string; readonly taskId: string; readonly runDirName: string },
): string[] {
  if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return ["RUN_STAMP_UNPARSEABLE"];
  const s = stamp as Partial<RunStamp>;
  const out: string[] = [];
  if (s.schema !== RUN_STAMP_SCHEMA) out.push("RUN_STAMP_SCHEMA");
  if (typeof s.sha256 !== "string" || s.sha256 !== runStampSha256(s as RunStamp))
    out.push("RUN_STAMP_DIGEST_MISMATCH");
  if (s.runId !== expected.runId || expected.runDirName !== expected.runId)
    out.push("RUN_STAMP_OTHER_RUN");
  if (s.taskId !== expected.taskId) out.push("RUN_STAMP_OTHER_TASK");
  const parts = typeof s.resultTxt === "string" ? s.resultTxt.split("/") : [];
  if (
    parts.length !== 6 ||
    parts[0] !== OSWORLD_HARNESS.actionSpace ||
    parts[1] !== OSWORLD_HARNESS.observationType ||
    !parts.slice(2, 5).every((p) => SEGMENT.test(p) && p !== "..") ||
    parts[4] !== s.taskId ||
    parts[5] !== "result.txt"
  )
    out.push("RUN_STAMP_RESULT_PATH");
  if (!s.harness || typeof s.harness !== "object") out.push("RUN_STAMP_NO_HARNESS");
  if (typeof s.routeSha256 !== "string" || !SHA256.test(s.routeSha256))
    out.push("RUN_STAMP_NO_ROUTE");
  // #1177 (v6): the runner ran with the recording updater off, as parity did.
  if (!Object.hasOwn(s, "recordingUpdate") || typeof s.recordingUpdate !== "string")
    out.push("RUN_STAMP_RECORDING_UPDATE_MISSING");
  else if (s.recordingUpdate !== R1_RECORDING_UPDATE) out.push("RUN_STAMP_RECORDING_UPDATE_WRONG");
  return out;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** Checks the launcher's route file and its stamped digest for both grading and plumbing. */
export function routeFileProblems(runDir: string, stamp: RunStamp): string[] {
  const path = join(runDir, RUN_ROUTE_FILE);
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) return ["ROUTE_FILE_INVALID"];
    // Refuse a symlink swapped in after lstat and avoid waiting for a writer on a swapped-in FIFO.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino)
        return ["ROUTE_FILE_INVALID"];
      if (stat.nlink !== 1) return ["ROUTE_FILE_INVALID"];
      return sha256Hex(readFileSync(fd)) === stamp.routeSha256 ? [] : ["ROUTE_FILE_MODIFIED"];
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return [
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "ROUTE_FILE_MISSING"
        : "ROUTE_FILE_INVALID",
    ];
  }
}

/**
 * The one image digest a run's desktops ran, from the desktop ledger (#759): every line must
 * carry a runtime digest and this run stamp's SHA-256, and all digests must agree.
 */
export function ledgerImageDigest(
  ledger: string | null,
  runStampDigest: string,
): { readonly digest: string | null; readonly codes: readonly string[] } {
  const lines = (ledger ?? "").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { digest: null, codes: ["IMAGE_DIGEST_MISSING"] };
  const digests = new Set<string>();
  const codes = new Set<string>();
  for (const line of lines) {
    let entry: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") entry = parsed as Record<string, unknown>;
    } catch {
      entry = {};
    }
    if (entry.schema !== DESKTOP_LEDGER_SCHEMA || !IMAGE_DIGEST.test(String(entry.imageDigest)))
      codes.add("IMAGE_DIGEST_MISSING");
    else digests.add(entry.imageDigest as string);
    if (entry.runStamp !== runStampDigest) codes.add("DESKTOP_LEDGER_OTHER_RUN");
  }
  if (digests.size > 1) codes.add("IMAGE_DIGEST_MIXED");
  const [only] = [...digests];
  return codes.size === 0 && only !== undefined
    ? { digest: only, codes: [] }
    : { digest: null, codes: [...codes] };
}

/** One launched trial's grade, with the run id and the arm its stamp recorded (null if refused). */
export interface R1RunGrade extends R1ExampleGrade {
  readonly runId: string;
  readonly arm: string | null;
}

/**
 * Grade one launched trial from its run directory: the run stamp the launcher wrote there,
 * the desktop ledger the fleet provider appended to, and the `result.txt` and `traj.jsonl`
 * upstream wrote at the path the stamp names, under the run's `results/`. The route file must
 * be the one the stamp records (#1103). The caller names the trial (run id, task id) and the
 * pre-registered image digest; it never supplies a stamp or a module digest: the staged
 * modules are held to their pins (`importSurfaceProblems`).
 */
export function gradeR1Run(
  runDir: string,
  expected: {
    readonly runId: string;
    readonly taskId: string;
    readonly registeredImageDigest: string;
    /**
     * v7's `harness.runner.runnerImageDigest`. When given (key present), the stamp's runner
     * image is held to it (`runnerImageProblems`); callers grading pre-v7 runs omit it.
     */
    readonly registeredRunnerImageDigest?: unknown;
  },
): R1RunGrade {
  const refused = (codes: readonly string[]): R1RunGrade => ({
    graderVersion: OSWORLD_EVALUATE_GRADER,
    taskId: expected.taskId,
    runId: expected.runId,
    arm: null,
    imageDigest: null,
    status: "ungradable",
    upstreamScore: null,
    lastAction: null,
    codes,
  });
  const raw = readText(join(runDir, RUN_STAMP_FILE));
  if (raw === null) return refused(["RUN_STAMP_MISSING"]);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refused(["RUN_STAMP_UNPARSEABLE"]);
  }
  const problems = runStampProblems(parsed, {
    runId: expected.runId,
    taskId: expected.taskId,
    runDirName: basename(resolve(runDir)),
  });
  if (problems.length > 0) return refused(problems);
  const stamp = parsed as RunStamp;
  const ledger = ledgerImageDigest(readText(join(runDir, DESKTOP_LEDGER_FILE)), stamp.sha256);
  const imports = importSurfaceProblems(stamp.imports);
  const route = routeFileProblems(runDir, stamp);
  const grade: R1RunGrade = {
    ...gradeR1Example({
      taskId: expected.taskId,
      stamp: { ...stamp.harness, imageDigest: ledger.digest },
      files: readExampleFiles(join(runDir, RUN_RESULTS_DIR, dirname(stamp.resultTxt))),
      registeredImageDigest: expected.registeredImageDigest,
    }),
    runId: stamp.runId,
    arm: stamp.arm,
  };
  // #1190 (v7): an arm-(c) run must have run on Linux with user namespaces allowed.
  // #1186 round 2 (v7): and in the registered runner image, when the caller names it.
  // #1186 round 3 (B3): the runner digest is bound to where the launcher ran on every run, given
  // a registered digest or not.
  const runnerImage = Object.hasOwn(expected, "registeredRunnerImageDigest")
    ? runnerImageProblems(stamp, expected.registeredRunnerImageDigest)
    : runnerLaunchProblems(stamp);
  const before = [
    ...ledger.codes,
    ...imports,
    ...route,
    ...runnerHostProblems(stamp),
    ...runnerImage,
  ];
  if (before.length === 0) return grade;
  const harness = grade.status === "ungradable" ? grade.codes : [];
  return {
    ...grade,
    status: "ungradable",
    upstreamScore: null,
    codes: [...before, ...harness.filter((c) => !before.includes(c))],
  };
}
