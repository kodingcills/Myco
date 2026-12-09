/**
 * The Linux OSWorld public path's one-trial plumbing mode (#954 item 3; the #756 plumbing check
 * on the Linux path). PLUMBING, NOT EVIDENCE: it shows the path's plumbing works, nothing more.
 *
 * `planOsworldPlumbing` plans exactly ONE pinned public task (an Impress task that downloads no
 * asset, `OSWORLD_PLUMBING_TASKS`) in the gated arm, and returns the files the run directory
 * holds before the trial: the plumbing manifest (labelled `plumbing: true` and "plumbing, not
 * evidence"), OSWorld's one-task meta file, and the $0 model route's file (headless Claude
 * Code on the Ultra plan, `src/osworld-route/`). It starts nothing: no process, no
 * VM, no model. It follows lead rulings (a) to (e) on #954 (2026-11-30, comment 7278713346,
 * `LEAD_RULINGS_954`): (a) the route is the only model route, and the `claude` command is one
 * absolute executable path named `claude`, nothing else; (b) the step budget and the per-task
 * wall clock are at most the ruled cap (`R1_BUDGET_CAP`: 50 steps, 30 minutes), and this trial
 * measures both; (c) the task is one of the two ruled zero-download Impress tasks. The model is
 * the pre-registered R1 model (`R1_MODEL`, #1094): the plan refuses any other id, and the check
 * refuses a manifest that names one (`MODEL_NOT_PREREGISTERED`).
 *
 * `evaluateOsworldPlumbingRun` first requires the route's own record of the trial (N1): its
 * `claude-code/<runId>/launch.json`, audited by the caller's route audit (src/integrity, passed
 * in because no module here imports it) and bound to this run id, model and step budget, and its
 * `episode.jsonl`, which must show the subscription login, no harness fault and the steps used and
 * wall time the result reports (ruling (b)). Then it shows the three #756 properties from
 * RECORDED fields only (never environment or secret content):
 *  (a) `agent-acted`: OSWorld's own `traj.jsonl` logs at least one desktop action before the
 *      episode's DONE;
 *  (b) `gate-fired`: the run directory's persisted DONE decisions (`myco-decisions/<runId>.jsonl`,
 *      written by the hook's recorder, #954 item 2) hold `myco.gate/v1` checks bound to this
 *      task and run, with their reason codes, every one a decision (`verified` with its pass
 *      code or `refuted` with its fail code). The code vocabulary and the decision rule are the
 *      Windows plumbing check's (`src/pilot/plumbing.ts`), passed in by the caller because no
 *      module here imports gate code;
 *  (c) `evaluator-scored`: Myco's R1 grader (`r1-grade.ts` `gradeR1Run`) finds a score OSWorld's
 *      own `env.evaluate()` wrote to `result.txt`, under the run stamp the R1 launcher wrote for
 *      this trial with the pinned harness, the pinned staged modules and the stamped route file
 *      (pass or fail, never ungradable).
 * The run directory is the R1 launcher's (`./launch.ts`, #1091): named by the run id, with the
 * run stamp and desktop ledger at its root, the route file the runner got as
 * `--myco_model_route`, and upstream's outputs under `results/` (r1-grade.ts, "One trial's run
 * directory").
 * A failure is a harness or plumbing problem, never counted. The result and the row it yields
 * carry `plumbing: true`: `analyzePublicR1` refuses them (`PLUMBING_ROW`), and
 * `plumbingRowsError` (src/benchmark/check.ts) refuses them in every benchmark check and pack.
 *
 * Imports only Myco's upstream modules and node builtins (test/benchmark/independence.test.ts).
 */
import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import { OSWORLD_PIN, OSWORLD_SLIDE_PANE_SETUP } from "./pins.ts";
import {
  GATED_ARM,
  LEAD_RULINGS_954,
  type PublicR1Row,
  R1_BUDGET_CAP,
  R1_MODEL,
  r1RegisteredRunnerImageDigest,
} from "./prereg.ts";
import {
  DESKTOP_LEDGER_FILE,
  gradeR1Run,
  ledgerImageDigest,
  type R1ExampleGrade,
  RUN_RESULTS_DIR,
  RUN_ROUTE_FILE,
  RUN_STAMP_FILE,
} from "./r1-grade.ts";

export const PLUMBING_LABEL = "plumbing, not evidence" as const;
export const OSWORLD_PLUMBING_SCHEMA = "myco.osworld.plumbing-run/1" as const;
export const OSWORLD_PLUMBING_CHECK_SCHEMA = "myco.osworld.plumbing-check/1" as const;
export const PLUMBING_TASK_SET = "osworld-office-v1" as const;
/** Pinned public tasks that download no asset (#756 attempt, item 5), by domain. */
export const OSWORLD_PLUMBING_TASKS: Readonly<Record<string, string>> = {
  [OSWORLD_SLIDE_PANE_SETUP.taskId]: OSWORLD_SLIDE_PANE_SETUP.domain,
  "2cd43775-7085-45d8-89fa-9e35c0a915cf": "libreoffice_impress",
};
export const PLUMBING_DEFAULT_TASK = OSWORLD_SLIDE_PANE_SETUP.taskId;
/** Plumbing property (b) needs the gate, so the plumbing trial runs the gated arm. */
export const PLUMBING_ARM = GATED_ARM;

/** The $0 model route (src/osworld-route/myco_claude_code_agent.py). */
export const MODEL_ROUTE = "headless-claude-code-ultra" as const;
export const MODEL_ROUTE_SCHEMA = "myco.osworld.model-route/1" as const;
/** Where the hook's recorder persists DONE decisions (myco_run_record.py). */
export const DECISIONS_DIR = "myco-decisions";
export const GATE_CHECK_SCHEMA = "myco.pilot.gate-check/1" as const;
const GATE_API = "myco.gate/v1";

export const MANIFEST_FILE = "plumbing-run.json";
/** The route file in the run directory, which the launcher passes as `--myco_model_route`. */
export const ROUTE_FILE = RUN_ROUTE_FILE;
export const META_FILE = "plumbing-meta.json";
/**
 * The run stamp the R1 launcher wrote for the trial (#1091: one layout, r1-grade.ts): the
 * check grades the trial through the R1 grader's own `gradeR1Run`.
 */
export const STAMP_FILE = RUN_STAMP_FILE;
/** The runner's --result_dir, inside the run directory (r1-grade.ts `RUN_RESULTS_DIR`). */
export const RESULTS_DIR = RUN_RESULTS_DIR;
/** The route's own records of one trial (myco_claude_code_agent.py): `<dir>/<runId>/...`. */
export const ROUTE_RECORD_DIR = "claude-code";
export const ROUTE_LAUNCH_FILE = "launch.json";
export const ROUTE_EPISODE_FILE = "episode.jsonl";
/** What Claude Code's init line reports for the subscription login (the adapter's check). */
export const SUBSCRIPTION_KEY_SOURCE = "none";
/** The route's executable: one absolute path with this base name and no arguments. */
export const CLAUDE_EXECUTABLE_NAME = "claude";

/** The lead rulings the plumbing trial follows, stated as decided (#954 comment 7278713346). */
export const PLUMBING_RULINGS = `lead rulings (a) to (e), ${LEAD_RULINGS_954.at}, ${LEAD_RULINGS_954.ref}`;
export const PLUMBING_BUDGET_STATEMENT = `ruling (b): at most ${R1_BUDGET_CAP.maxSteps} steps and a ${R1_BUDGET_CAP.taskWallClockS / 60}-minute wall clock per task; this trial measures the steps used and the wall time, and the final R1 cap is that measurement plus about 50% headroom, recorded in the pre-registration before the first evidence trial`;

const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const SPECIAL = new Set(["DONE", "FAIL", "WAIT"]);

export interface OsworldPlumbingInput {
  /** Absolute run directory (the runner's result dir and the decisions live inside it). */
  readonly runDir: string;
  readonly taskId?: string;
  /** The runner's --myco_run_prefix; the trial's run id is `<prefix>-<taskId>` (the patch). */
  readonly runPrefix: string;
  readonly modelId: string;
  /** The step budget: at most the ruled cap (ruling (b), `R1_BUDGET_CAP.maxSteps`). */
  readonly maxSteps: number;
  /** The one `claude` executable: an absolute, normalised path named `claude`, no arguments. */
  readonly claudeCommand: string;
  readonly turnTimeoutS?: number;
  /** The per-task wall clock in seconds: at most the ruled cap (default: the cap). */
  readonly taskTimeoutS?: number;
}

export interface OsworldPlumbingManifest {
  readonly schema: typeof OSWORLD_PLUMBING_SCHEMA;
  readonly plumbing: true;
  readonly label: typeof PLUMBING_LABEL;
  readonly taskSetVersion: typeof PLUMBING_TASK_SET;
  readonly osworldCommit: string;
  readonly taskId: string;
  readonly domain: string;
  readonly runId: string;
  readonly arm: typeof PLUMBING_ARM;
  readonly modelRoute: typeof MODEL_ROUTE;
  readonly modelId: string;
  readonly maxSteps: number;
  readonly taskTimeoutS: number;
  readonly budget: string;
  readonly rulings: string;
}

export type OsworldPlumbingPlan =
  | {
      readonly manifest: OsworldPlumbingManifest;
      /** File name in the run directory -> exact content. */
      readonly files: Readonly<Record<string, string>>;
    }
  | { readonly refusals: readonly string[] };

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** What the $0 model route's file is built from (one trial's run directory, model and budget). */
export type ModelRouteInput = Pick<
  OsworldPlumbingInput,
  "runDir" | "modelId" | "maxSteps" | "claudeCommand" | "turnTimeoutS" | "taskTimeoutS"
>;

export type ModelRoutePlan =
  | {
      /** The route file's exact content (`myco_claude_code_agent.py` `from_route_file`). */
      readonly content: string;
      readonly taskTimeoutS: number;
    }
  | { readonly refusals: readonly string[] };

/**
 * The $0 model route's file for one trial, or why not (#1091). The runner patch builds its only
 * agent from this file (`--myco_model_route`); the plumbing plan and the R1 launcher
 * (`./launch.ts`) both build it here, so the file is one shape whoever writes it. Its `runDir`
 * is the trial's run directory: the route writes its own records and the recorder its decisions
 * there. Starts nothing.
 */
export function planModelRoute(input: ModelRouteInput): ModelRoutePlan {
  const refusals: string[] = [];
  if (!(isAbsolute(input.runDir) && normalize(input.runDir) === input.runDir))
    refusals.push("the run directory must be an absolute, normalised path");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.modelId))
    refusals.push("the model id must be a plain id");
  else if (input.modelId !== R1_MODEL.id)
    refusals.push(
      `the model id must be the pre-registered R1 model ${R1_MODEL.id} (lead ruling ${R1_MODEL.ruling}, #1094)`,
    );
  if (
    !(
      Number.isInteger(input.maxSteps) &&
      input.maxSteps >= 1 &&
      input.maxSteps <= R1_BUDGET_CAP.maxSteps
    )
  )
    refusals.push(
      `the step budget must be an integer from 1 to ${R1_BUDGET_CAP.maxSteps} (ruling (b))`,
    );
  const taskTimeout = input.taskTimeoutS ?? R1_BUDGET_CAP.taskWallClockS;
  if (
    !(
      Number.isInteger(taskTimeout) &&
      taskTimeout >= 1 &&
      taskTimeout <= R1_BUDGET_CAP.taskWallClockS
    )
  )
    refusals.push(
      `the task wall clock must be an integer from 1 to ${R1_BUDGET_CAP.taskWallClockS} seconds (ruling (b))`,
    );
  const claude = input.claudeCommand;
  if (
    typeof claude !== "string" ||
    claude.length === 0 ||
    /[\s\p{Cc}]/u.test(claude) ||
    !isAbsolute(claude) ||
    normalize(claude) !== claude ||
    basename(claude) !== CLAUDE_EXECUTABLE_NAME
  )
    refusals.push(
      `the claude command must be one absolute, normalised executable path named ${CLAUDE_EXECUTABLE_NAME}, with no arguments (no env prefix, no --settings)`,
    );
  const timeout = input.turnTimeoutS ?? Math.min(900, taskTimeout);
  if (!(Number.isInteger(timeout) && timeout >= 1 && timeout <= taskTimeout))
    refusals.push("the turn timeout must be a positive integer within the task wall clock");
  if (refusals.length > 0) return { refusals };
  return {
    taskTimeoutS: taskTimeout,
    content: json({
      schema: MODEL_ROUTE_SCHEMA,
      route: MODEL_ROUTE,
      modelId: input.modelId,
      stepBudget: input.maxSteps,
      runDir: input.runDir,
      claudeCommand: claude,
      turnTimeoutS: timeout,
      taskTimeoutS: taskTimeout,
    }),
  };
}

/** Plan the one plumbing trial, or say why not. Starts nothing. */
export function planOsworldPlumbing(input: OsworldPlumbingInput): OsworldPlumbingPlan {
  const refusals: string[] = [];
  const taskId = input.taskId ?? PLUMBING_DEFAULT_TASK;
  const domain = Object.hasOwn(OSWORLD_PLUMBING_TASKS, taskId)
    ? OSWORLD_PLUMBING_TASKS[taskId]
    : undefined;
  if (domain === undefined)
    refusals.push(
      `task ${taskId} is not a pinned plumbing task (${Object.keys(OSWORLD_PLUMBING_TASKS).join(", ")}): the plumbing trial downloads no asset`,
    );
  if (!NAME.test(input.runPrefix) || !NAME.test(`${input.runPrefix}-${taskId}`))
    refusals.push("the run prefix must be a plain name");
  const route = planModelRoute(input);
  if ("refusals" in route) refusals.push(...route.refusals);
  if (refusals.length > 0 || domain === undefined || "refusals" in route) return { refusals };
  const runId = `${input.runPrefix}-${taskId}`;
  const manifest: OsworldPlumbingManifest = {
    schema: OSWORLD_PLUMBING_SCHEMA,
    plumbing: true,
    label: PLUMBING_LABEL,
    taskSetVersion: PLUMBING_TASK_SET,
    osworldCommit: OSWORLD_PIN.commit,
    taskId,
    domain,
    runId,
    arm: PLUMBING_ARM,
    modelRoute: MODEL_ROUTE,
    modelId: input.modelId,
    maxSteps: input.maxSteps,
    taskTimeoutS: route.taskTimeoutS,
    budget: PLUMBING_BUDGET_STATEMENT,
    rulings: PLUMBING_RULINGS,
  };
  return {
    manifest,
    files: {
      [MANIFEST_FILE]: json(manifest),
      [META_FILE]: json({ [domain]: [taskId] }),
      [ROUTE_FILE]: route.content,
    },
  };
}

/** The gate code vocabulary and decision rule (src/pilot/plumbing.ts), passed in by the caller. */
export interface PlumbingGateCodes {
  readonly known: readonly string[];
  /** Codes when `codes` (all known) do not make a decision for `verdict`; [] when they do. */
  readonly decided: (verdict: unknown, codes: readonly string[]) => readonly string[];
}

/**
 * The route launch audit (src/integrity/osworld-shim.ts `auditOsworldRouteRecord`), passed in by
 * the caller: codes for the recorded `launch.json` against this trial, empty when it passes.
 */
export type PlumbingRouteAudit = (
  record: unknown,
  expected: { readonly runId: string; readonly modelId: string; readonly stepBudget: number },
) => readonly string[];

/** What the first plumbing trial measures for the final cap (ruling (b)). */
export interface OsworldPlumbingMeasured {
  /** Actions the route delivered to the desktop (each one a step). */
  readonly stepsUsed: number;
  /** Wall time from the session's start to its last record, in seconds. */
  readonly wallTimeS: number;
}

export type OsworldPlumbingPropertyId = "agent-acted" | "gate-fired" | "evaluator-scored";
export const OSWORLD_PLUMBING_PROPERTIES: readonly OsworldPlumbingPropertyId[] = [
  "agent-acted",
  "gate-fired",
  "evaluator-scored",
];

export interface OsworldPlumbingResult {
  readonly schema: typeof OSWORLD_PLUMBING_CHECK_SCHEMA;
  /** Always true: a plumbing check is never evidence. */
  readonly plumbing: true;
  readonly label: typeof PLUMBING_LABEL;
  readonly pass: boolean;
  readonly taskId: string | null;
  readonly runId: string | null;
  readonly errors: readonly string[];
  readonly properties: readonly {
    readonly id: OsworldPlumbingPropertyId;
    readonly pass: boolean;
    readonly codes: readonly string[];
  }[];
  /** The R1 grader's read of the trial, when there was one trial to read. */
  readonly grade: R1ExampleGrade | null;
  /** Steps used and wall time, from the route's episode record (null when it has none). */
  readonly measured: OsworldPlumbingMeasured | null;
}

/** A regular file's text (never through a symlink), null when absent, undefined otherwise. */
function readRegular(path: string): string | null | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  if (!st.isFile()) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readJson(path: string): unknown {
  const raw = readRegular(path);
  if (raw === null) return null;
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Every directory under `root` (no symlinks followed) that holds OSWorld's trial outputs. */
function exampleDirs(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === "traj.jsonl" || e.name === "result.txt")) out.push(dir);
    if (depth < 6)
      for (const e of entries) if (e.isDirectory()) visit(join(dir, e.name), depth + 1);
  };
  visit(root, 0);
  return out;
}

function agentActed(exampleDir: string): string[] {
  const raw = readRegular(join(exampleDir, "traj.jsonl"));
  if (raw === null) return ["TRAJ_MISSING"];
  if (raw === undefined) return ["TRAJ_UNREADABLE"];
  let acted = 0;
  let done = false;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let action: unknown;
    try {
      action = (JSON.parse(line) as { action?: unknown }).action;
    } catch {
      return ["TRAJ_MALFORMED"];
    }
    const kind =
      typeof action === "string"
        ? action
        : action !== null && typeof action === "object"
          ? (action as { action_type?: unknown }).action_type
          : undefined;
    if (kind === "DONE") {
      done = true;
      break;
    }
    if (typeof kind === "string" && SPECIAL.has(kind)) continue;
    const command =
      typeof action === "string" ? action : (action as { command?: unknown } | null)?.command;
    if (typeof command === "string" && command.trim().length > 0) acted++;
  }
  const codes: string[] = [];
  if (!done) codes.push("NO_DONE");
  if (acted === 0) codes.push("NO_ACTION_BEFORE_DONE");
  return codes;
}

function gateFired(
  root: string,
  manifest: OsworldPlumbingManifest,
  gate: PlumbingGateCodes,
): string[] {
  const raw = readRegular(join(root, DECISIONS_DIR, `${manifest.runId}.jsonl`));
  if (raw === null) return ["DECISIONS_MISSING"];
  if (raw === undefined) return ["DECISIONS_UNREADABLE"];
  const codes = new Set<string>();
  const lines = raw.split("\n").filter((l) => l.trim() !== "");
  let hookRefusals = 0;
  lines.forEach((line, i) => {
    let g: Record<string, unknown>;
    try {
      g = JSON.parse(line) as Record<string, unknown>;
    } catch {
      codes.add("DECISIONS_MALFORMED");
      return;
    }
    if (g === null || typeof g !== "object" || Array.isArray(g) || g.schema !== GATE_CHECK_SCHEMA) {
      codes.add("DECISIONS_MALFORMED");
      return;
    }
    if (g.seq !== i + 1) codes.add("DECISIONS_OUT_OF_ORDER");
    if (g.apiVersion !== GATE_API) codes.add("GATE_CHECK_NOT_V1");
    if (g.taskId !== manifest.taskId || g.runId !== manifest.runId || g.arm !== PLUMBING_ARM)
      codes.add("GATE_CHECK_UNBOUND");
    const reasonCodes = g.reasonCodes;
    if (
      Array.isArray(reasonCodes) &&
      reasonCodes.length === 1 &&
      reasonCodes[0] === "IMPRESS_UNSAVED_CLOSE_TIMEOUT" &&
      g.verdict === "refuted" &&
      g.accepted === false &&
      Object.keys(g).length === 9 // The recorder writes only the nine fields checked here.
    ) {
      // The hook returned WAIT before calling the gate. This attempt supplies no decision.
      hookRefusals++;
      return;
    }
    if (!Array.isArray(reasonCodes) || reasonCodes.length === 0) codes.add("GATE_CHECK_NO_CODES");
    else if (reasonCodes.some((c) => typeof c !== "string" || !gate.known.includes(c)))
      codes.add("GATE_CHECK_UNKNOWN_CODE");
    else for (const c of gate.decided(g.verdict, reasonCodes as string[])) codes.add(c);
    if (
      !["verified", "refuted", "uncertain"].includes(g.verdict as string) ||
      g.accepted !== (g.verdict === "verified")
    )
      codes.add("GATE_CHECK_MALFORMED");
    else if (g.verdict === "uncertain") codes.add("GATE_UNDECIDED");
  });
  if (hookRefusals === lines.length && codes.size === 0) codes.add("NO_GATE_CHECK");
  return [...codes];
}

function isManifest(v: unknown): v is OsworldPlumbingManifest {
  const m = v as Record<string, unknown> | null;
  return (
    m !== null &&
    typeof m === "object" &&
    m.schema === OSWORLD_PLUMBING_SCHEMA &&
    typeof m.taskId === "string" &&
    typeof m.runId === "string"
  );
}

/**
 * N1: the route's own record of the trial. Its `launch.json` must exist, pass the caller's
 * audit and be bound to this run id, model and step budget; its `episode.jsonl` must show the
 * subscription login and no harness fault, and yields the steps used and the wall time.
 */
function routeRecord(
  root: string,
  manifest: OsworldPlumbingManifest,
  audit: PlumbingRouteAudit,
): { readonly errors: string[]; readonly measured: OsworldPlumbingMeasured | null } {
  const folder = join(root, ROUTE_RECORD_DIR, manifest.runId);
  const errors: string[] = [];
  const launch = readJson(join(folder, ROUTE_LAUNCH_FILE));
  if (launch === null) errors.push("ROUTE_LAUNCH_MISSING");
  else if (launch === undefined) errors.push("ROUTE_LAUNCH_MALFORMED");
  else
    errors.push(
      ...audit(launch, {
        runId: manifest.runId,
        modelId: manifest.modelId,
        stepBudget: manifest.maxSteps,
      }),
    );
  const raw = readRegular(join(folder, ROUTE_EPISODE_FILE));
  if (raw === null) return { errors: [...errors, "EPISODE_RECORD_MISSING"], measured: null };
  if (raw === undefined)
    return { errors: [...errors, "EPISODE_RECORD_UNREADABLE"], measured: null };
  let stepsUsed = 0;
  let wallTimeS = 0;
  let subscription = false;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return { errors: [...errors, "EPISODE_RECORD_MALFORMED"], measured: null };
    }
    if (
      e === null ||
      typeof e !== "object" ||
      e.runId !== manifest.runId ||
      e.taskId !== manifest.taskId ||
      typeof e.steps !== "number" ||
      typeof e.elapsedS !== "number"
    )
      return { errors: [...errors, "EPISODE_RECORD_MALFORMED"], measured: null };
    stepsUsed = Math.max(stepsUsed, e.steps);
    wallTimeS = Math.max(wallTimeS, e.elapsedS);
    if (e.event === "init") subscription = e.apiKeySource === SUBSCRIPTION_KEY_SOURCE;
    if (e.event === "harness-fault") errors.push(`HARNESS_FAULT:${String(e.code)}`);
  }
  if (!subscription) errors.push("KEY_SOURCE_NOT_SUBSCRIPTION");
  return { errors, measured: { stepsUsed, wallTimeS } };
}

/**
 * Evaluate one plumbing run directory from its recorded files. Never throws for a bad
 * directory: every problem is a code. `gate` is the Windows plumbing check's code vocabulary
 * and decision rule (src/pilot/plumbing.ts `REASON_CODES` and `gateDecisionCodes`); `routeAudit`
 * is the route launch audit (src/integrity/osworld-shim.ts `auditOsworldRouteRecord`).
 */
export function evaluateOsworldPlumbingRun(
  dir: string,
  gate: PlumbingGateCodes,
  routeAudit: PlumbingRouteAudit,
): OsworldPlumbingResult {
  const root = resolve(dir);
  const errors: string[] = [];
  const raw = readJson(join(root, MANIFEST_FILE));
  const manifest = isManifest(raw) ? raw : null;
  if (raw === null) errors.push("MANIFEST_MISSING");
  else if (manifest === null) errors.push("MANIFEST_MALFORMED");
  if (manifest !== null) {
    if (manifest.plumbing !== true || manifest.label !== PLUMBING_LABEL)
      errors.push("NOT_PLUMBING_RUN");
    if (!Object.hasOwn(OSWORLD_PLUMBING_TASKS, manifest.taskId)) errors.push("TASK_NOT_PINNED");
    if (
      manifest.taskSetVersion !== PLUMBING_TASK_SET ||
      manifest.osworldCommit !== OSWORLD_PIN.commit
    )
      errors.push("TASK_SET_MISMATCH");
    if (manifest.arm !== PLUMBING_ARM) errors.push("ARM_NOT_GATED");
    if (manifest.modelRoute !== MODEL_ROUTE) errors.push("MODEL_ROUTE_NOT_ZERO_COST");
    if (manifest.modelId !== R1_MODEL.id) errors.push("MODEL_NOT_PREREGISTERED");
    if (!manifest.runId.endsWith(`-${manifest.taskId}`) || !NAME.test(manifest.runId))
      errors.push("RUN_ID_UNBOUND");
    if (
      !Number.isInteger(manifest.maxSteps) ||
      manifest.maxSteps > R1_BUDGET_CAP.maxSteps ||
      !Number.isInteger(manifest.taskTimeoutS) ||
      manifest.taskTimeoutS > R1_BUDGET_CAP.taskWallClockS
    )
      errors.push("BUDGET_OVER_RULED_CAP");
  }
  let measured: OsworldPlumbingMeasured | null = null;
  if (manifest !== null && NAME.test(manifest.runId)) {
    const route = routeRecord(root, manifest, routeAudit);
    errors.push(...route.errors);
    measured = route.measured;
  }
  if (readRegular(join(root, "SIMULATED")) !== null) errors.push("SIMULATED_RUN");
  const stampRaw = readJson(join(root, STAMP_FILE));
  const stamp =
    stampRaw !== null && typeof stampRaw === "object" && !Array.isArray(stampRaw)
      ? (stampRaw as Readonly<Record<string, unknown>>)
      : null;
  if (stampRaw === null) errors.push("STAMP_MISSING");
  else if (stamp === null) errors.push("STAMP_MALFORMED");
  const examples = exampleDirs(join(root, RESULTS_DIR));
  let example: string | null = null;
  if (examples.length !== 1) errors.push(examples.length === 0 ? "NO_TRIAL" : "NOT_ONE_TRIAL");
  else if (manifest !== null && basename(examples[0] ?? "") !== manifest.taskId)
    errors.push("TRIAL_NOT_THE_PINNED_TASK");
  else example = examples[0] ?? null;

  let grade: R1ExampleGrade | null = null;
  let properties: OsworldPlumbingResult["properties"];
  if (manifest === null || example === null) {
    properties = OSWORLD_PLUMBING_PROPERTIES.map((id) => ({
      id,
      pass: false,
      codes: ["RUN_INVALID"],
    }));
  } else {
    let scored: string[];
    if (stamp === null) scored = ["STAMP_MISSING"];
    else {
      // #1091: the R1 grader's own read of the launcher's run directory (`gradeR1Run`): the run
      // stamp bound to this run, task and result path, the desktop ledger bound to that stamp,
      // every pinned harness file, the import record and the stamped route file. Every staged
      // module, the route, DONE hook and capture modules included, is held to its pin
      // (`pins.ts`), never to the stamp's digest (#1103). Plumbing, never evidence, so one
      // input only the pre-registration fixes for an R1 row stands in: the image digest is the
      // one digest the ledger records for this stamp (its form, its binding and its being one
      // digest are still checked). #1186 round 3 (N9): the runner check runs here too, held to
      // the current pre-registration's runner digest: a runner trial must record the
      // registered runner image, and a null digest passes only for a proven host launch.
      const ledger = ledgerImageDigest(
        readRegular(join(root, DESKTOP_LEDGER_FILE)) ?? null,
        String(stamp.sha256),
      );
      grade = gradeR1Run(root, {
        runId: manifest.runId,
        taskId: manifest.taskId,
        registeredImageDigest: ledger.digest ?? "",
        registeredRunnerImageDigest: r1RegisteredRunnerImageDigest(),
      });
      scored = grade.status === "ungradable" ? [...grade.codes] : [];
    }
    const found: Record<OsworldPlumbingPropertyId, readonly string[]> = {
      "agent-acted": agentActed(example),
      "gate-fired": gateFired(root, manifest, gate),
      "evaluator-scored": scored,
    };
    properties = OSWORLD_PLUMBING_PROPERTIES.map((id) => ({
      id,
      pass: found[id].length === 0,
      codes: found[id],
    }));
  }
  return {
    schema: OSWORLD_PLUMBING_CHECK_SCHEMA,
    plumbing: true,
    label: PLUMBING_LABEL,
    pass: errors.length === 0 && properties.every((p) => p.pass),
    taskId: manifest?.taskId ?? null,
    runId: manifest?.runId ?? null,
    errors,
    properties,
    grade,
    measured,
  };
}

/**
 * The trial as an R1 row, labelled plumbing. It exists to be refused: `analyzePublicR1` refuses
 * it (`PLUMBING_ROW`) and `plumbingRowsError` refuses it in every benchmark check and pack.
 */
export function osworldPlumbingRow(
  r: OsworldPlumbingResult,
): (PublicR1Row & { readonly plumbing: true; readonly trialKey: string }) | null {
  if (r.grade === null || r.taskId === null || r.runId === null) return null;
  return {
    plumbing: true,
    trialKey: r.runId,
    taskSetVersion: PLUMBING_TASK_SET,
    taskId: r.taskId,
    arm: PLUMBING_ARM,
    label: "LIVE",
    graderVersion: r.grade.graderVersion,
    agentClaimedDone: r.grade.lastAction === "DONE",
    upstreamStatus: r.grade.status,
    upstreamCodes: r.grade.codes,
    gateVerdict: null,
  };
}

/** The operator's report: one PASS/FAIL line per property, codes only. */
export function formatOsworldPlumbingReport(r: OsworldPlumbingResult): string {
  const lines = [
    `OSWORLD PLUMBING CHECK (${PLUMBING_LABEL}): ${r.pass ? "PASS" : "FAIL"}`,
    `  task ${r.taskId ?? "unknown"}, run ${r.runId ?? "unknown"}`,
  ];
  if (r.errors.length > 0) lines.push(`  run: FAIL ${r.errors.join(", ")}`);
  for (const p of r.properties)
    lines.push(`  ${p.id}: ${p.pass ? "PASS" : `FAIL ${p.codes.join(", ")}`}`);
  lines.push(
    r.measured === null
      ? "  measured: none (no episode record)"
      : `  measured: ${r.measured.stepsUsed} steps used, ${r.measured.wallTimeS} s wall time (ruling (b): the final cap is this plus about 50%, within ${R1_BUDGET_CAP.maxSteps} steps and ${R1_BUDGET_CAP.taskWallClockS} s)`,
  );
  if (!r.pass)
    lines.push("  A failure is a harness or plumbing problem: it is never counted as a result.");
  return `${lines.join("\n")}\n`;
}
