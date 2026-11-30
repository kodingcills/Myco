/**
 * Capability track I, version 3 (GitHub #942, phase 2): the action shim both arms run
 * through, with `state_text` as the fifth `myco-state` tool.
 *
 * Lead ruling 1 of #856 (comment 7255383482), amended for i-v3 only by the #875 B1 ruling
 * (comment 7259678317) that split Writer out into i-v3: both arms run on the Ultra
 * subscription through headless Claude Code ($0 API). The shim gives `C1` exactly two tools,
 * screenshot and computer-use, and `C1+I` exactly those two plus the FIVE `myco-state` tools
 * (the four Calc reads and `state_text`). Nothing else reaches either arm. Both arms use the
 * same harness, so a parity test is mandatory: the five tools are the only difference.
 *
 * - **The shim server** `myco-osworld` serves `screenshot` and `computer` against the trial's
 *   OSWorld `DesktopEnv` (its backend, the bridge, is a PENDING pin in the pre-registration).
 *   It is bound to one trial and one step budget by its environment, and to nothing else.
 * - **`myco-state` (ruling 4 of #856)** reads the trial's live soffice, Calc or Writer,
 *   through the read-only UNO accept pipe the HOST harness opens. The pipe name reaches only
 *   the `myco-state` server's environment, never the agent's argv and never the shim. Its
 *   toolset is pinned to `sheets+text`. The server's withheld list must cover the trial's own
 *   dir and every dir the upstream grader reads (`graderInputDirs`), so no reply can carry
 *   the grader's inputs (verdict-integrity row `uno-pipe-grader-isolation`).
 * - **`--setting-sources ""`** is pinned on both arms (the gap #941 names for the shared
 *   audit): no user, project or local Claude Code settings can add tools, hooks or servers.
 * - **`iV3ShimParityProblems`** compares the two arms' launches for one task: same harness,
 *   model, step budget, wall-clock budget, instruction, argv and shim launch; the tool lists
 *   are pinned exactly and differ only by the five `myco-state` tools.
 *
 * Self-contained on purpose: i-v2's shim (#875) is a separate, Calc-only module that this
 * file neither imports nor changes. Built and checked offline: nothing here spawns a process,
 * touches a VM or calls a model. It imports nothing from the gate or the grader
 * (src/benchmark/grade/).
 */
import { isAbsolute, join, normalize } from "node:path";
import {
  type AgentLaunchPlan,
  auditAgentLaunch,
  type LaunchAudit,
  type McpServerLaunch,
  parseAgentArgv,
} from "../integrity/launch.ts";
import {
  MYCO_STATE_DOC_ENV,
  MYCO_STATE_PIPE_ENV,
  MYCO_STATE_RUN_ENV,
  MYCO_STATE_TOOLSET_ENV,
  MYCO_STATE_WITHHELD_ENV,
  STATE_SERVER_CLASS,
  STATE_SERVER_NAME,
  type SurfaceViolation,
  type ToolClass,
} from "../integrity/surface.ts";
import { withheldCoversTrial } from "./arms.ts";
import { STATE_TOOLSETS } from "./text-api.ts";

/** The one harness both arms run in. */
export const I_V3_HARNESS = "headless-claude-code-ultra/myco-osworld-shim" as const;
export const I_V3_SHIM_ARMS = ["C1", "C1+I"] as const;
export type IV3ShimArm = (typeof I_V3_SHIM_ARMS)[number];

export const I_V3_SHIM_SERVER = "myco-osworld";
/** The env keys that bind a shim server to one trial and its step budget; the only keys. */
export const I_V3_SHIM_RUN_ENV = "MYCO_OSWORLD_RUN_ID";
export const I_V3_SHIM_STEP_BUDGET_ENV = "MYCO_OSWORLD_STEP_BUDGET";
/** Exactly screenshot and computer-use. */
export const I_V3_SHIM_TOOL_NAMES = ["screenshot", "computer"] as const;
/** The `myco-state` toolset C1+I's server is launched with: the four plus `state_text`. */
export const I_V3_STATE_TOOLSET = "sheets+text" as const;

export const I_V3_SHIM_SERVER_CLASS: Readonly<Record<string, Readonly<Record<string, ToolClass>>>> =
  {
    [I_V3_SHIM_SERVER]: {
      screenshot: { reach: "guest", note: "i-v3 shim: a screenshot of the trial's desktop" },
      computer: {
        reach: "guest",
        note: "i-v3 shim: one computer-use action (mouse, keyboard) in the trial's desktop",
      },
    },
  };

/** C1's tool list, exactly. */
export const I_V3_C1_TOOLS: readonly string[] = I_V3_SHIM_TOOL_NAMES.map(
  (t) => `mcp__${I_V3_SHIM_SERVER}__${t}`,
);
/** The five tools C1+I adds, as the agent sees them. */
export const I_V3_STATE_TOOLS: readonly string[] = STATE_TOOLSETS[I_V3_STATE_TOOLSET].map(
  (t) => `mcp__${STATE_SERVER_NAME}__${t}`,
);
/** Exactly the tools each arm is granted. */
export const I_V3_ARM_TOOLS: Readonly<Record<IV3ShimArm, readonly string[]>> = {
  C1: I_V3_C1_TOOLS,
  "C1+I": [...I_V3_C1_TOOLS, ...I_V3_STATE_TOOLS],
};
/** Exactly the MCP servers each arm starts. No gate in either. */
export const I_V3_ARM_SERVERS: Readonly<Record<IV3ShimArm, readonly string[]>> = {
  C1: [I_V3_SHIM_SERVER],
  "C1+I": [I_V3_SHIM_SERVER, STATE_SERVER_NAME],
};

/**
 * Tools that must never reach either arm, named so a refusal says why: the tree-returning
 * `observe` (#910), any shell, any editor or file tool, and subagents.
 */
const FORBIDDEN_TOOL =
  /(^|__)(observe|bash|shell|str_replace_editor|str_replace_based_edit_tool|text_editor|edit|multiedit|write|read|notebookedit|glob|grep|ls|task|agent|webfetch|websearch|act|read_file|write_file|launch_process)$/i;

/** Why `tool` is a named forbidden tool, or null. */
export function iV3ForbiddenToolReason(tool: string): string | null {
  if (/(^|__)observe$/i.test(tool)) return `${tool}: the tree-returning observe tool (#910)`;
  if (/(^|__)(bash|shell)$/i.test(tool)) return `${tool}: a shell`;
  if (FORBIDDEN_TOOL.test(tool)) return `${tool}: an editor, file, network or subagent tool`;
  return null;
}

/** The system-prompt addition: how to end. Identical in both arms, no gate sentence. */
export const I_V3_SYSTEM_PROMPT =
  "End your final message with one line: DONE if you completed the task, NOT DONE otherwise.";

export interface IV3ShimInput {
  readonly arm: IV3ShimArm;
  readonly runId: string;
  /** The task's exact instruction (identical across arms). */
  readonly instruction: string;
  /** The pre-registered model id (identical across arms). */
  readonly modelId: string;
  /** The pre-registered step cap; the shim counts each `computer` call against it. */
  readonly stepBudget: number;
  /** The pre-registered per-trial timeout; the host harness stops the trial at it. */
  readonly wallClockBudgetS: number;
  /** Absolute, normalised directory the transport writes `mcp.json` into. */
  readonly configDir: string;
  /** How the harness starts the shim server; its args must end in `mcp`. */
  readonly shimServer: { readonly command: string; readonly args: readonly string[] };
  /** C1+I only: the `myco-state` launch on the harness-opened, read-only UNO pipe. */
  readonly state?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly pipe: string;
    readonly docUid: string;
    readonly withheld: readonly string[];
  };
}

/** One arm's launch for one trial: the plan plus the budgets the harness enforces. */
export interface IV3ShimLaunch {
  readonly harness: string;
  readonly arm: IV3ShimArm;
  readonly modelId: string;
  readonly stepBudget: number;
  readonly wallClockBudgetS: number;
  readonly plan: AgentLaunchPlan;
}

export function iV3ShimLaunch(input: IV3ShimInput): IV3ShimLaunch {
  if (!(I_V3_SHIM_ARMS as readonly string[]).includes(input.arm))
    throw new Error(`unknown arm ${input.arm}`);
  const mcpConfigPath = normalize(join(input.configDir, "mcp.json"));
  const servers: Record<string, McpServerLaunch> = {
    [I_V3_SHIM_SERVER]: {
      command: input.shimServer.command,
      args: [...input.shimServer.args],
      env: {
        [I_V3_SHIM_RUN_ENV]: input.runId,
        [I_V3_SHIM_STEP_BUDGET_ENV]: String(input.stepBudget),
      },
    },
  };
  if (input.arm === "C1+I") {
    const s = input.state;
    if (!s) throw new Error("the C1+I arm needs the myco-state launch (pipe, document, withheld)");
    servers[STATE_SERVER_NAME] = {
      command: s.command,
      args: [...s.args],
      env: {
        [MYCO_STATE_RUN_ENV]: input.runId,
        [MYCO_STATE_PIPE_ENV]: s.pipe,
        [MYCO_STATE_DOC_ENV]: s.docUid,
        [MYCO_STATE_WITHHELD_ENV]: JSON.stringify(s.withheld),
        [MYCO_STATE_TOOLSET_ENV]: I_V3_STATE_TOOLSET,
      },
    };
  } else if (input.state) throw new Error("the C1 arm starts no myco-state server");
  return {
    harness: I_V3_HARNESS,
    arm: input.arm,
    modelId: input.modelId,
    stepBudget: input.stepBudget,
    wallClockBudgetS: input.wallClockBudgetS,
    plan: {
      argv: [
        "-p",
        input.instruction,
        "--model",
        input.modelId,
        "--output-format",
        "json",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        mcpConfigPath,
        "--tools",
        "",
        "--allowedTools",
        I_V3_ARM_TOOLS[input.arm].join(","),
        "--permission-mode",
        "dontAsk",
        "--append-system-prompt",
        I_V3_SYSTEM_PROMPT,
      ],
      mcpConfigPath,
      mcpServers: servers,
    },
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && a.length === b.length && [...x].every((v) => y.has(v));
}

const looksLikeOption = (a: string) => a.length > 1 && a.startsWith("-");
const positiveInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1;

/**
 * A tool list against an exact pinned list: every forbidden tool named, every extra and
 * missing tool named, duplicates refused. Empty means the list is exactly `want`.
 */
export function iV3ExactToolListProblems(
  label: string,
  got: unknown,
  want: readonly string[],
): string[] {
  if (!Array.isArray(got) || !got.every((x) => typeof x === "string"))
    return [`${label} tool list is not a list of strings`];
  const out: string[] = [];
  if (new Set(got).size !== got.length) out.push(`${label} tool list has a duplicate`);
  const w = new Set(want);
  const g = new Set(got);
  for (const t of got) {
    if (w.has(t)) continue;
    const why = iV3ForbiddenToolReason(t);
    out.push(why ? `${label} has a forbidden tool, ${why}` : `${label} has an extra tool ${t}`);
  }
  for (const t of want) if (!g.has(t)) out.push(`${label} lacks ${t}`);
  return out;
}

/**
 * Every `--setting-sources` value in `argv` (`--setting-sources <v>` or
 * `--setting-sources=<v>`). Claude Code adds repeated flags together, so the arm is pinned
 * only when there is exactly one value and it is empty.
 */
export function settingSourcesValues(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--setting-sources") {
      out.push(argv[i + 1] ?? "<missing>");
      i += 1;
    } else if (a.startsWith("--setting-sources=")) out.push(a.slice("--setting-sources=".length));
  }
  return out;
}

function settingSourcesProblem(label: string, argv: readonly string[]): string | null {
  const values = settingSourcesValues(argv);
  return values.length === 1 && values[0] === ""
    ? null
    : `${label} must carry exactly one --setting-sources "" (got ${JSON.stringify(values)}): no user, project or local settings`;
}

export interface IV3ShimAudit {
  readonly ok: boolean;
  readonly arm: IV3ShimArm;
  readonly launch: LaunchAudit;
  readonly violations: readonly SurfaceViolation[];
}

/**
 * The shared launch audit plus: the harness, the arm's exact tool and server allowlist,
 * every forbidden tool named, `--setting-sources ""` exactly once, the shim's binding (two
 * env keys: this run id and the step budget; args end in `mcp`, no flags), one `--model` that
 * is the launch's model, positive budgets, and for C1+I the `sheets+text` toolset and the
 * UNO-pipe isolation: the pipe name appears nowhere but the `myco-state` server's
 * environment, and its withheld list covers the trial's dir and every grader input dir.
 */
export function auditIV3ShimLaunch(
  l: IV3ShimLaunch,
  opts: {
    readonly runId: string;
    readonly trialDir: string;
    /** Every host dir the upstream grader reads (result files, gold and cache files). */
    readonly graderInputDirs: readonly string[];
  },
): IV3ShimAudit {
  const plan = l.plan;
  const arm = l.arm;
  const extra =
    arm === "C1+I" ? { ...I_V3_SHIM_SERVER_CLASS, ...STATE_SERVER_CLASS } : I_V3_SHIM_SERVER_CLASS;
  const launch = auditAgentLaunch(plan, { runId: opts.runId, extraServers: extra });
  const violations: SurfaceViolation[] = [...launch.violations];
  const v = (tool: string, detail: string) => violations.push({ tool, reach: "unknown", detail });
  if (l.harness !== I_V3_HARNESS) v("harness", `the harness is not ${I_V3_HARNESS}`);
  if (!(I_V3_SHIM_ARMS as readonly string[]).includes(arm)) {
    v("arm", `unknown arm ${String(arm)}`);
    return { ok: false, arm, launch, violations };
  }
  const want = I_V3_ARM_TOOLS[arm];
  for (const p of iV3ExactToolListProblems(arm, launch.granted, want)) v("--allowedTools", p);
  if (launch.effective === "unbounded" || !sameSet(launch.effective, want))
    v("--tools", `effective tool surface is not exactly the ${arm} arm's allowlist`);
  if (!sameSet(Object.keys(plan.mcpServers), I_V3_ARM_SERVERS[arm]))
    v("mcpServers", `MCP servers are not exactly the ${arm} arm's`);
  const settings = settingSourcesProblem(arm, plan.argv);
  if (settings !== null) v("--setting-sources", settings);
  const shim = plan.mcpServers[I_V3_SHIM_SERVER];
  const env = shim?.env ?? {};
  if (
    !shim ||
    Object.keys(env).length !== 2 ||
    env[I_V3_SHIM_RUN_ENV] !== opts.runId ||
    opts.runId.length === 0 ||
    env[I_V3_SHIM_STEP_BUDGET_ENV] !== String(l.stepBudget)
  )
    v(
      `mcp__${I_V3_SHIM_SERVER}`,
      `${I_V3_SHIM_RUN_ENV} and ${I_V3_SHIM_STEP_BUDGET_ENV} must be its only env keys and pin this run and the step budget`,
    );
  if (shim && (shim.args.at(-1) !== "mcp" || shim.args.some(looksLikeOption)))
    v(`mcp__${I_V3_SHIM_SERVER}`, "server args must end in `mcp` and carry no flags");
  const models = plan.argv.flatMap((a, i) => (a === "--model" ? [plan.argv[i + 1]] : []));
  if (models.length !== 1 || models[0] !== l.modelId)
    v("--model", "exactly one --model, the launch's model");
  if (!positiveInt(l.stepBudget)) v("stepBudget", "the step budget must be a positive integer");
  if (!positiveInt(l.wallClockBudgetS))
    v("wallClockBudgetS", "the wall-clock budget must be a positive integer");

  // Ruling 4 of #856: the UNO pipe is the host harness's, read-only, and never the agent's.
  const state = plan.mcpServers[STATE_SERVER_NAME];
  const pipe = state?.env?.[MYCO_STATE_PIPE_ENV];
  if (typeof pipe === "string" && pipe.length > 0) {
    if (plan.argv.some((a) => a.includes(pipe)))
      v(STATE_SERVER_NAME, "the UNO pipe name reaches the agent's argv");
    if (
      Object.values(env).some((x) => x.includes(pipe)) ||
      shim?.args.some((a) => a.includes(pipe))
    )
      v(STATE_SERVER_NAME, "the UNO pipe name reaches the shim server");
  }
  if (arm === "C1+I") {
    if (state?.env?.[MYCO_STATE_TOOLSET_ENV] !== I_V3_STATE_TOOLSET)
      v(STATE_SERVER_NAME, `${MYCO_STATE_TOOLSET_ENV} must be ${I_V3_STATE_TOOLSET}`);
    if (!(isAbsolute(opts.trialDir) && withheldCoversTrial(plan, opts.trialDir)))
      v(STATE_SERVER_NAME, "the withheld list does not cover this trial's dir");
    if (opts.graderInputDirs.length === 0)
      v(STATE_SERVER_NAME, "no grader input dir named: the isolation cannot be checked");
    for (const dir of opts.graderInputDirs)
      if (!(isAbsolute(dir) && withheldCoversTrial(plan, dir)))
        v(STATE_SERVER_NAME, `the withheld list does not cover the grader input ${dir}`);
  }
  return { ok: violations.length === 0, arm, launch, violations };
}

/** The value after `flag` in `argv`, or undefined. */
const flagValue = (argv: readonly string[], flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i < 0 ? undefined : argv[i + 1];
};

/** The flags whose values are arm-specific: the tool allowlist and the mcp-config path. */
const ARM_FLAGS = new Set(["--allowedTools", "--allowed-tools", "--mcp-config"]);

/**
 * The argv with every arm-specific flag and all its values (variadic and repeated, or one
 * `--flag=value`, as `parseAgentArgv` reads them) replaced by one `<arm>` marker per flag.
 */
function armNeutralArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const flag = a.startsWith("--") && a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (!ARM_FLAGS.has(flag)) {
      out.push(a);
      continue;
    }
    out.push(`${flag}=<arm>`);
    if (flag !== a) continue;
    if (i + 1 < argv.length) i += 1;
    while (i + 1 < argv.length && !looksLikeOption(argv[i + 1] ?? "")) i += 1;
  }
  return out;
}

/**
 * One arm's effective tool surface, read from its whole argv the way the launch audit reads
 * it (`parseAgentArgv`): every `--allowedTools` value, repeated or variadic, the built-ins
 * `--tools` enables, and `--disallowedTools`. Every problem is named under `label`.
 */
function surfaceProblems(label: IV3ShimArm, argv: readonly string[]): string[] {
  const parsed = parseAgentArgv(argv);
  const out = parsed.violations.map((v) => `${label} argv: ${v.tool}: ${v.detail}`);
  out.push(...iV3ExactToolListProblems(label, parsed.granted, I_V3_ARM_TOOLS[label]));
  if (parsed.builtins === "all")
    out.push(`${label} enables every built-in tool: --tools "" must be given`);
  else
    for (const t of parsed.builtins)
      out.push(`${label} enables a built-in through --tools, ${iV3ForbiddenToolReason(t) ?? t}`);
  if (parsed.disallowed.length > 0)
    out.push(
      `${label} carries --disallowedTools ${parsed.disallowed.join(",")}: the ruled surface is exact, nothing is removed`,
    );
  const settings = settingSourcesProblem(label, argv);
  if (settings !== null) out.push(settings);
  return out;
}

/**
 * The mandatory parity test: `c1` and `cap` are the two arms' launches for the same task.
 * Empty means they differ only in the five `myco-state` tools (and the server serving them).
 * Every check is named: same harness, model, step budget and wall-clock budget; the same argv
 * but for the allowlist and config path; the same instruction; `--setting-sources ""` once
 * in each; the same shim server launch but for the run id; C1's tools exactly screenshot
 * and computer; C1+I's exactly those plus the five. The tool lists are the effective surface
 * read from the whole argv the way the launch audit reads it, so a tool added to both arms
 * in a second `--allowedTools`, a built-in enabled by `--tools`, or a ruled tool removed by
 * `--disallowedTools` fails parity, not only the audit. The C1+I state server must serve
 * the `sheets+text` toolset, so the five granted tools are the five it serves.
 */
export function iV3ShimParityProblems(c1: IV3ShimLaunch, cap: IV3ShimLaunch): string[] {
  const out: string[] = [];
  if (c1?.arm !== "C1") out.push("the baseline launch is not the C1 arm");
  if (cap?.arm !== "C1+I") out.push("the capability launch is not the C1+I arm");
  if (c1?.harness !== I_V3_HARNESS || cap?.harness !== c1?.harness)
    out.push(`both arms must run the one harness ${I_V3_HARNESS}`);
  if (c1?.modelId !== cap?.modelId) out.push("the arms run different models");
  if (c1?.stepBudget !== cap?.stepBudget) out.push("the arms have different step budgets");
  if (c1?.wallClockBudgetS !== cap?.wallClockBudgetS)
    out.push("the arms have different wall-clock budgets");
  const a = c1?.plan?.argv ?? [];
  const b = cap?.plan?.argv ?? [];
  if (flagValue(a, "-p") !== flagValue(b, "-p")) out.push("the arms have different instructions");
  if (JSON.stringify(armNeutralArgv(a)) !== JSON.stringify(armNeutralArgv(b)))
    out.push("the arms' argv differ beyond the tool allowlist and config path");
  out.push(...surfaceProblems("C1", a), ...surfaceProblems("C1+I", b));
  const ta = parseAgentArgv(a).granted;
  const tb = parseAgentArgv(b).granted;
  const extraInCap = tb.filter((t) => !ta.includes(t));
  if (
    extraInCap.length !== I_V3_STATE_TOOLS.length ||
    !sameSet(extraInCap, I_V3_STATE_TOOLS) ||
    ta.some((t) => !tb.includes(t))
  )
    out.push("the tool lists differ by something other than exactly the five myco-state tools");
  const sa = Object.keys(c1?.plan?.mcpServers ?? {});
  const sb = Object.keys(cap?.plan?.mcpServers ?? {});
  if (!sameSet(sa, I_V3_ARM_SERVERS.C1) || !sameSet(sb, I_V3_ARM_SERVERS["C1+I"]))
    out.push("the servers differ by something other than myco-state");
  if (
    cap?.plan?.mcpServers?.[STATE_SERVER_NAME]?.env?.[MYCO_STATE_TOOLSET_ENV] !== I_V3_STATE_TOOLSET
  )
    out.push(`the C1+I myco-state server must serve the ${I_V3_STATE_TOOLSET} toolset`);
  const shimA = c1?.plan?.mcpServers?.[I_V3_SHIM_SERVER];
  const shimB = cap?.plan?.mcpServers?.[I_V3_SHIM_SERVER];
  const neutral = (s: McpServerLaunch | undefined) =>
    s === undefined
      ? null
      : JSON.stringify({
          command: s.command,
          args: s.args,
          env: Object.fromEntries(
            Object.entries(s.env ?? {})
              .filter(([k]) => k !== I_V3_SHIM_RUN_ENV)
              .sort(([x], [y]) => x.localeCompare(y)),
          ),
        });
  if (neutral(shimA) === null || neutral(shimA) !== neutral(shimB))
    out.push("the arms' shim servers differ beyond the run id");
  return out;
}
