/**
 * The Linux OSWorld public path's one-trial plumbing mode (#954 item 3; the #756 plumbing check
 * on the Linux path). PLUMBING, NOT EVIDENCE: it shows the path's plumbing works, nothing more.
 *
 * `planOsworldPlumbing` plans exactly ONE pinned public task (an Impress task that downloads no
 * asset, `OSWORLD_PLUMBING_TASKS`) in the gated arm, and returns the files the run directory
 * holds before the trial: the plumbing manifest (labelled `plumbing: true` and "plumbing, not
 * evidence"), OSWorld's one-task meta file, and the $0 model route's file (headless Claude
 * Code on the Ultra plan, `src/osworld-route/`). It starts nothing: no process, no
 * VM, no model. Its step cap is an explicit plumbing-only input, never the R1 budget, which stays
 * PENDING; the lead decisions the trial waits on are listed in the manifest, not decided here.
 *
 * `evaluateOsworldPlumbingRun` shows the three #756 properties from RECORDED fields only (never
 * environment or secret content):
 *  (a) `agent-acted`: OSWorld's own `traj.jsonl` logs at least one desktop action before the
 *      episode's DONE;
 *  (b) `gate-fired`: the run directory's persisted DONE decisions (`myco-decisions/<runId>.jsonl`,
 *      written by the hook's recorder, #954 item 2) hold `myco.gate/v1` checks bound to this
 *      task and run, with their reason codes, every one a decision (`verified` with its pass
 *      code or `refuted` with its fail code). The code vocabulary and the decision rule are the
 *      Windows plumbing check's (`src/pilot/plumbing.ts`), passed in by the caller because no
 *      module here imports gate code;
 *  (c) `evaluator-scored`: Myco's R1 grader read (`r1-grade.ts`) finds a score OSWorld's own
 *      `env.evaluate()` wrote to `result.txt`, under the pinned harness stamp (pass or fail, never
 *      ungradable).
 * A failure is a harness or plumbing problem, never counted. The result and the row it yields
 * carry `plumbing: true`: `analyzePublicR1` refuses them (`PLUMBING_ROW`), and
 * `plumbingRowsError` (src/benchmark/check.ts) refuses them in every benchmark check and pack.
 *
 * Imports only Myco's upstream modules and node builtins (test/benchmark/independence.test.ts).
 */
import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import { OSWORLD_PIN } from "./pins.ts";
import { GATED_ARM, type PublicR1Row } from "./prereg.ts";
import { gradeR1ExampleDir, type HarnessStamp, type R1ExampleGrade } from "./r1-grade.ts";

export const PLUMBING_LABEL = "plumbing, not evidence" as const;
export const OSWORLD_PLUMBING_SCHEMA = "myco.osworld.plumbing-run/1" as const;
export const OSWORLD_PLUMBING_CHECK_SCHEMA = "myco.osworld.plumbing-check/1" as const;
export const PLUMBING_TASK_SET = "osworld-office-v1" as const;
/** Pinned public tasks that download no asset (#756 attempt, item 5), by domain. */
export const OSWORLD_PLUMBING_TASKS: Readonly<Record<string, string>> = {
  "ef9d12bd-bcee-4ba0-a40e-918400f43ddf": "libreoffice_impress",
  "2cd43775-7085-45d8-89fa-9e35c0a915cf": "libreoffice_impress",
};
export const PLUMBING_DEFAULT_TASK = "ef9d12bd-bcee-4ba0-a40e-918400f43ddf";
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
export const ROUTE_FILE = "model-route.json";
export const META_FILE = "plumbing-meta.json";
/** The operator's harness stamp for the run (r1-grade.ts `stampHarness`). */
export const STAMP_FILE = "harness-stamp.json";
/** The runner's --result_dir, inside the run directory. */
export const RESULTS_DIR = "results";

/** The lead decisions in #954 the plumbing trial waits on. Stated, never decided here. */
export const OPEN_LEAD_DECISIONS = [
  "(a) model access for the R1 public path: whether the Track I ruling (headless Claude Code on Ultra, $0) extends to #741/#818, and with it the runner wiring of this route",
  "(b) the R1 public path's step cap and timeout (PENDING in the pre-registration)",
  "(c) the Hugging Face asset licence (#682)",
  "(d) the gate oracle for arm (b), and a Linux runner host for arm (c)'s probe sandbox",
  "(e) the fleet desktop image (#668 / #952)",
] as const;

const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const SPECIAL = new Set(["DONE", "FAIL", "WAIT"]);

export interface OsworldPlumbingInput {
  /** Absolute run directory (the runner's result dir and the decisions live inside it). */
  readonly runDir: string;
  readonly taskId?: string;
  /** The runner's --myco_run_prefix; the trial's run id is `<prefix>-<taskId>` (the patch). */
  readonly runPrefix: string;
  readonly modelId: string;
  /** Plumbing-only step cap (the R1 budget is PENDING, lead decision (b)). */
  readonly maxSteps: number;
  readonly claudeCommand?: readonly string[];
  readonly turnTimeoutS?: number;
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
  readonly budget: string;
  readonly openLeadDecisions: readonly string[];
}

export type OsworldPlumbingPlan =
  | {
      readonly manifest: OsworldPlumbingManifest;
      /** File name in the run directory -> exact content. */
      readonly files: Readonly<Record<string, string>>;
    }
  | { readonly refusals: readonly string[] };

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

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
  if (!(isAbsolute(input.runDir) && normalize(input.runDir) === input.runDir))
    refusals.push("the run directory must be an absolute, normalised path");
  if (!NAME.test(input.runPrefix) || !NAME.test(`${input.runPrefix}-${taskId}`))
    refusals.push("the run prefix must be a plain name");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.modelId))
    refusals.push("the model id must be a plain id");
  if (!(Number.isInteger(input.maxSteps) && input.maxSteps >= 1 && input.maxSteps <= 100))
    refusals.push("the plumbing step cap must be an integer from 1 to 100");
  const claude = input.claudeCommand ?? ["claude"];
  if (claude.length === 0 || claude.some((a) => a.length === 0))
    refusals.push("the claude command must be given");
  const timeout = input.turnTimeoutS ?? 900;
  if (!(Number.isInteger(timeout) && timeout >= 1))
    refusals.push("the turn timeout must be a positive integer");
  if (refusals.length > 0 || domain === undefined) return { refusals };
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
    budget:
      "plumbing only: this step cap is not the R1 budget; the R1 step cap and timeout are PENDING (lead decision (b))",
    openLeadDecisions: [...OPEN_LEAD_DECISIONS],
  };
  return {
    manifest,
    files: {
      [MANIFEST_FILE]: json(manifest),
      [META_FILE]: json({ [domain]: [taskId] }),
      [ROUTE_FILE]: json({
        schema: MODEL_ROUTE_SCHEMA,
        route: MODEL_ROUTE,
        modelId: input.modelId,
        stepBudget: input.maxSteps,
        runDir: input.runDir,
        claudeCommand: [...claude],
        turnTimeoutS: timeout,
      }),
    },
  };
}

/** The gate code vocabulary and decision rule (src/pilot/plumbing.ts), passed in by the caller. */
export interface PlumbingGateCodes {
  readonly known: readonly string[];
  /** Codes when `codes` (all known) do not make a decision for `verdict`; [] when they do. */
  readonly decided: (verdict: unknown, codes: readonly string[]) => readonly string[];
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
  if (lines.length === 0) codes.add("NO_GATE_CHECK");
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
 * Evaluate one plumbing run directory from its recorded files. Never throws for a bad
 * directory: every problem is a code. `gate` is the Windows plumbing check's code vocabulary
 * and decision rule (src/pilot/plumbing.ts `REASON_CODES` and `gateDecisionCodes`).
 */
export function evaluateOsworldPlumbingRun(
  dir: string,
  gate: PlumbingGateCodes,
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
    if (!manifest.runId.endsWith(`-${manifest.taskId}`) || !NAME.test(manifest.runId))
      errors.push("RUN_ID_UNBOUND");
  }
  if (readRegular(join(root, "SIMULATED")) !== null) errors.push("SIMULATED_RUN");
  const stampRaw = readJson(join(root, STAMP_FILE));
  const stamp =
    stampRaw !== null && typeof stampRaw === "object" ? (stampRaw as HarnessStamp) : null;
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
      grade = gradeR1ExampleDir(example, manifest.taskId, stamp);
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
  if (!r.pass)
    lines.push("  A failure is a harness or plumbing problem: it is never counted as a result.");
  return `${lines.join("\n")}\n`;
}
