/**
 * Perception beyond accessibility (#909): the three pb-v1 arms, as exact tool grants on the
 * Ultra harness (wiring only; nothing here spawns a process, touches a VM or calls a model).
 *
 * Design: docs/product/perception-beyond-pixels.md. The arms run on the same harness as
 * Track I's C1 / C1+I (`./c1-ultra.ts`, the $0-API ruling on #856): headless Claude Code with
 * the same argv (`ultraArgv`), the same model, step cap and timeout, and the same `myco-c1`
 * action tools. They differ ONLY in their perception tools:
 *
 *  - `pixels`  the screenshot (exactly C1's grant);
 *  - `a11y`    pixels plus the app's accessibility tree (`state_ui_tree`);
 *  - `fused`   a11y plus the app's own state through its automation API (the `myco-state`
 *              UNO readers), the saved file, process and window state, the OS event feed,
 *              and the fused observation that joins them with the screenshot behind a
 *              fallback chain (`myco-perceive`, not built yet: a queued follow-up).
 *
 * Every perception tool is classified by the sources it can carry (`PB_TOOL_SOURCES`), and
 * each arm by the sources it may see (`PB_ARM_SOURCES`). `pbArmParityProblems` proves, over
 * the declared grants, that the action tools are identical, the arms nest, no arm gets a
 * source above its tier (no tree or app-state field in `pixels`; no app-state, file, process
 * or event field in `a11y`), every arm gets each of its sources, and no tool reaches the
 * gate, the host or the network. `auditPbArmPlan` adds the TIF-274 launch audit, the exact
 * argv of the Ultra harness, the server bindings, and a fail-closed exposure rule: a server
 * whose tools are only partly granted would still list the rest to the agent, so it is
 * refused (`PB_SERVER_OVEREXPOSES`) until that server can filter what it exposes.
 *
 * No gate in any arm (the §1.3 gate-less default, as C1 and C1+I). Rows from these arms are
 * capability measurements, never R1 evidence.
 */
import { isAbsolute, join, normalize } from "node:path";
import {
  type AgentLaunchPlan,
  auditAgentLaunch,
  type LaunchAudit,
  type McpServerLaunch,
} from "../integrity/launch.ts";
import {
  MYCO_STATE_DOC_ENV,
  MYCO_STATE_PIPE_ENV,
  MYCO_STATE_RUN_ENV,
  MYCO_STATE_WITHHELD_ENV,
  STATE_SERVER_CLASS,
  STATE_SERVER_NAME,
  type SurfaceViolation,
  stateWithheldListValid,
  type ToolClass,
} from "../integrity/surface.ts";
import { STATE_TOOLS, type StateToolName } from "./api.ts";
import { withheldCoversTrial } from "./arms.ts";
import { C1_SERVER_CLASS, C1_SERVER_NAME, MYCO_C1_RUN_ENV, ultraArgv } from "./c1-ultra.ts";

export const PB_ARMS = ["pixels", "a11y", "fused"] as const;
export type PbArm = (typeof PB_ARMS)[number];

/**
 * The perception sources, in fallback-chain order (first = preferred). A fused observation
 * takes each field from the first source that has it fresh, and records every fallback.
 */
export const PERCEPTION_SOURCES = [
  "app-api",
  "accessibility",
  "file",
  "process-window",
  "os-events",
  "pixels",
] as const;
export type PerceptionSource = (typeof PERCEPTION_SOURCES)[number];

/** The sources each arm may see. Nested: pixels within a11y within fused. */
export const PB_ARM_SOURCES: Readonly<Record<PbArm, readonly PerceptionSource[]>> = {
  pixels: ["pixels"],
  a11y: ["accessibility", "pixels"],
  fused: PERCEPTION_SOURCES,
};

/** The fused-perception server (queued follow-up; its tool names and bindings are fixed here). */
export const PERCEIVE_SERVER_NAME = "myco-perceive";
/** Binds a `myco-perceive` server to one trial. */
export const MYCO_PERCEIVE_RUN_ENV = "MYCO_PERCEIVE_RUN_ID";
/** Host paths no `myco-perceive` reply may contain (the same rule as `MYCO_STATE_WITHHELD`). */
export const MYCO_PERCEIVE_WITHHELD_ENV = "MYCO_PERCEIVE_WITHHELD";
/** The only env keys a `myco-perceive` server may be launched with. */
export const MYCO_PERCEIVE_ENV_KEYS = [MYCO_PERCEIVE_RUN_ENV, MYCO_PERCEIVE_WITHHELD_ENV] as const;

export const PERCEIVE_TOOLS = {
  observe: "perceive_observe",
  documentFile: "perceive_document_file",
  windows: "perceive_windows",
  events: "perceive_events",
} as const;
export type PerceiveToolName = (typeof PERCEIVE_TOOLS)[keyof typeof PERCEIVE_TOOLS];

export const PERCEIVE_SERVER_CLASS: Readonly<Record<string, Readonly<Record<string, ToolClass>>>> =
  {
    [PERCEIVE_SERVER_NAME]: {
      perceive_observe: {
        reach: "app-state",
        note: "pb-v1: one fused observation of the trial's own app (screenshot + structured state, source-tagged, budgeted)",
      },
      perceive_document_file: {
        reach: "app-state",
        note: "pb-v1: read-only summary of the trial document's saved bytes, the path taken from the app itself",
      },
      perceive_windows: {
        reach: "guest",
        note: "pb-v1: the trial guest's top-level windows, dialogs and app processes (read-only)",
      },
      perceive_events: {
        reach: "guest",
        note: "pb-v1: the trial guest's file, window, process and dialog events since a cursor (read-only)",
      },
    },
  };

const grant = (server: string, tool: string) => `mcp__${server}__${tool}`;

/** The action tools: identical in every arm (C1's computer-use vocabulary). */
export const PB_ACTION_TOOLS: readonly string[] = (
  ["click", "type_text", "press_key"] as const
).map((t) => grant(C1_SERVER_NAME, t));

/**
 * Every `myco-state` tool's source. A `Record` over `StateToolName`, so a new state tool (for
 * example Writer's `state_text`) does not typecheck until it is classified here.
 */
export const STATE_TOOL_SOURCE: Readonly<Record<StateToolName, PerceptionSource>> = {
  [STATE_TOOLS.listSheets]: "app-api",
  [STATE_TOOLS.readRange]: "app-api",
  [STATE_TOOLS.documentStatus]: "app-api",
  [STATE_TOOLS.uiTree]: "accessibility",
};

const PERCEIVE_TOOL_SOURCES: Readonly<Record<PerceiveToolName, readonly PerceptionSource[]>> = {
  perceive_observe: PERCEPTION_SOURCES,
  perceive_document_file: ["file"],
  perceive_windows: ["process-window"],
  perceive_events: ["os-events"],
};

/** Every perception tool a pb-v1 arm may be granted, with the sources its replies can carry. */
export const PB_TOOL_SOURCES: Readonly<Record<string, readonly PerceptionSource[]>> = {
  [grant(C1_SERVER_NAME, "screenshot")]: ["pixels"],
  ...Object.fromEntries(
    Object.entries(STATE_TOOL_SOURCE).map(([t, s]) => [grant(STATE_SERVER_NAME, t), [s]]),
  ),
  ...Object.fromEntries(
    Object.entries(PERCEIVE_TOOL_SOURCES).map(([t, s]) => [grant(PERCEIVE_SERVER_NAME, t), s]),
  ),
};

const stateGrant = (t: StateToolName) => grant(STATE_SERVER_NAME, t);
const perceiveGrant = (t: PerceiveToolName) => grant(PERCEIVE_SERVER_NAME, t);

/** Exactly the tools each pb-v1 arm is granted. */
export const PB_ARM_TOOLS: Readonly<Record<PbArm, readonly string[]>> = {
  pixels: [grant(C1_SERVER_NAME, "screenshot"), ...PB_ACTION_TOOLS],
  a11y: [grant(C1_SERVER_NAME, "screenshot"), ...PB_ACTION_TOOLS, stateGrant(STATE_TOOLS.uiTree)],
  fused: [
    grant(C1_SERVER_NAME, "screenshot"),
    ...PB_ACTION_TOOLS,
    stateGrant(STATE_TOOLS.uiTree),
    stateGrant(STATE_TOOLS.listSheets),
    stateGrant(STATE_TOOLS.readRange),
    stateGrant(STATE_TOOLS.documentStatus),
    perceiveGrant(PERCEIVE_TOOLS.observe),
    perceiveGrant(PERCEIVE_TOOLS.documentFile),
    perceiveGrant(PERCEIVE_TOOLS.windows),
    perceiveGrant(PERCEIVE_TOOLS.events),
  ],
};

/** Exactly the MCP servers each pb-v1 arm starts. No gate server in any arm. */
export const PB_ARM_SERVERS: Readonly<Record<PbArm, readonly string[]>> = {
  pixels: [C1_SERVER_NAME],
  a11y: [C1_SERVER_NAME, STATE_SERVER_NAME],
  fused: [C1_SERVER_NAME, STATE_SERVER_NAME, PERCEIVE_SERVER_NAME],
};

/** The tool classes every pb-v1 server is audited with. */
export const PB_SERVER_CLASSES: Readonly<Record<string, Readonly<Record<string, ToolClass>>>> = {
  ...C1_SERVER_CLASS,
  ...STATE_SERVER_CLASS,
  ...PERCEIVE_SERVER_CLASS,
};

/** The only reaches a pb-v1 tool may have: the trial guest, or the trial's own app state. */
const ALLOWED_REACH: ReadonlySet<string> = new Set(["guest", "app-state"]);

export const PB_PARITY_CODES = [
  "PB_UNKNOWN_ARM",
  "PB_DUPLICATE_TOOL",
  "PB_UNCLASSIFIED_TOOL",
  "PB_REACH_FORBIDDEN",
  "PB_ACTIONS_DIFFER",
  "PB_SOURCE_OUTSIDE_ARM",
  "PB_SOURCE_NOT_COVERED",
  "PB_NOT_NESTED",
] as const;
export type PbParityCode = (typeof PB_PARITY_CODES)[number];

export interface PbParityProblem {
  readonly code: PbParityCode;
  readonly arm: string;
  readonly tool?: string;
}

type ServerClasses = Readonly<Record<string, Readonly<Record<string, ToolClass>>>>;

function classOf(tool: string, classes: ServerClasses): ToolClass | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return undefined;
  const server = Object.hasOwn(classes, m[1] ?? "") ? classes[m[1] ?? ""] : undefined;
  return server && Object.hasOwn(server, m[2] ?? "") ? server[m[2] ?? ""] : undefined;
}

/**
 * The parity proof over a grant table (the real one is `PB_ARM_TOOLS`): the arms differ only
 * in perception tools, nest in order, and each sees exactly its tier's sources. Empty = parity.
 * `classes` is the tool classification (default `PB_SERVER_CLASSES`); a test passes another to
 * show that a reach other than the guest or the trial's app state is refused.
 */
export function pbArmParityProblems(
  table: Readonly<Record<string, readonly string[]>>,
  classes: ServerClasses = PB_SERVER_CLASSES,
): PbParityProblem[] {
  const out: PbParityProblem[] = [];
  const arms = Object.keys(table);
  for (const arm of arms)
    if (!(PB_ARMS as readonly string[]).includes(arm)) out.push({ code: "PB_UNKNOWN_ARM", arm });
  for (const arm of PB_ARMS)
    if (!Object.hasOwn(table, arm)) out.push({ code: "PB_UNKNOWN_ARM", arm });
  if (out.length > 0) return out;
  const actions = new Set(PB_ACTION_TOOLS);
  for (const arm of PB_ARMS) {
    const tools = table[arm] ?? [];
    if (new Set(tools).size !== tools.length) out.push({ code: "PB_DUPLICATE_TOOL", arm });
    const allowed = new Set(PB_ARM_SOURCES[arm]);
    const seen = new Set<PerceptionSource>();
    for (const tool of tools) {
      const cls = classOf(tool, classes);
      const isAction = actions.has(tool);
      if (!cls || (!isAction && !Object.hasOwn(PB_TOOL_SOURCES, tool))) {
        out.push({ code: "PB_UNCLASSIFIED_TOOL", arm, tool });
        continue;
      }
      if (!ALLOWED_REACH.has(cls.reach)) out.push({ code: "PB_REACH_FORBIDDEN", arm, tool });
      if (isAction) continue;
      const sources = PB_TOOL_SOURCES[tool] ?? [];
      if (sources.some((s) => !allowed.has(s)))
        out.push({ code: "PB_SOURCE_OUTSIDE_ARM", arm, tool });
      for (const s of sources) seen.add(s);
    }
    const acts = tools.filter((t) => actions.has(t));
    if (acts.length !== actions.size || new Set(acts).size !== actions.size)
      out.push({ code: "PB_ACTIONS_DIFFER", arm });
    for (const s of allowed)
      if (!seen.has(s)) out.push({ code: "PB_SOURCE_NOT_COVERED", arm, tool: s });
  }
  for (let i = 0; i + 1 < PB_ARMS.length; i += 1) {
    const lower = PB_ARMS[i] as PbArm;
    const upper = PB_ARMS[i + 1] as PbArm;
    const up = new Set(table[upper]);
    for (const tool of table[lower] ?? [])
      if (!up.has(tool)) out.push({ code: "PB_NOT_NESTED", arm: upper, tool });
  }
  return out;
}

export interface PbArmPlanInput {
  readonly arm: PbArm;
  readonly runId: string;
  /** The task's exact instruction (identical across arms). */
  readonly instruction: string;
  /** The pre-registered model id (identical across arms). */
  readonly modelId: string;
  /** Absolute, normalised directory the transport writes `mcp.json` into. */
  readonly configDir: string;
  /** How the harness starts the `myco-c1` server; its args must end in `mcp`. */
  readonly c1Server: { readonly command: string; readonly args: readonly string[] };
  /** a11y and fused only: the `myco-state` launch over the host's read-only UNO accept pipe. */
  readonly state?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly pipe: string;
    readonly docUid: string;
    readonly withheld: readonly string[];
  };
  /** fused only: the `myco-perceive` launch. */
  readonly perceive?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly withheld: readonly string[];
  };
}

export function pbArmPlan(input: PbArmPlanInput): AgentLaunchPlan {
  if (!(PB_ARMS as readonly string[]).includes(input.arm))
    throw new Error(`unknown arm ${input.arm}`);
  const wants = PB_ARM_SERVERS[input.arm];
  const mcpConfigPath = normalize(join(input.configDir, "mcp.json"));
  const servers: Record<string, McpServerLaunch> = {
    [C1_SERVER_NAME]: {
      command: input.c1Server.command,
      args: [...input.c1Server.args],
      env: { [MYCO_C1_RUN_ENV]: input.runId },
    },
  };
  if (wants.includes(STATE_SERVER_NAME)) {
    const s = input.state;
    if (!s) throw new Error(`the ${input.arm} arm needs the myco-state launch`);
    servers[STATE_SERVER_NAME] = {
      command: s.command,
      args: [...s.args],
      env: {
        [MYCO_STATE_RUN_ENV]: input.runId,
        [MYCO_STATE_PIPE_ENV]: s.pipe,
        [MYCO_STATE_DOC_ENV]: s.docUid,
        [MYCO_STATE_WITHHELD_ENV]: JSON.stringify(s.withheld),
      },
    };
  } else if (input.state) throw new Error(`the ${input.arm} arm starts no myco-state server`);
  if (wants.includes(PERCEIVE_SERVER_NAME)) {
    const p = input.perceive;
    if (!p) throw new Error(`the ${input.arm} arm needs the myco-perceive launch`);
    servers[PERCEIVE_SERVER_NAME] = {
      command: p.command,
      args: [...p.args],
      env: {
        [MYCO_PERCEIVE_RUN_ENV]: input.runId,
        [MYCO_PERCEIVE_WITHHELD_ENV]: JSON.stringify(p.withheld),
      },
    };
  } else if (input.perceive) throw new Error(`the ${input.arm} arm starts no myco-perceive server`);
  return {
    argv: ultraArgv({
      instruction: input.instruction,
      modelId: input.modelId,
      mcpConfigPath,
      tools: PB_ARM_TOOLS[input.arm],
    }),
    mcpConfigPath,
    mcpServers: servers,
  };
}

/**
 * Servers that can restrict the tools they list to the ones granted. Empty today: neither
 * `myco-state` nor `myco-perceive` filters yet, so an arm that grants only part of a server's
 * tools is refused (`PB_SERVER_OVEREXPOSES`). The a11y arm (one of `myco-state`'s four
 * tools) stays refused until the queued exposure-filter follow-up adds `myco-state` here.
 */
export const PB_FILTERING_SERVERS: ReadonlySet<string> = new Set<string>();

export interface PbArmAudit {
  readonly ok: boolean;
  readonly arm: PbArm;
  readonly launch: LaunchAudit;
  readonly violations: readonly SurfaceViolation[];
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  return x.size === new Set(b).size && a.length === b.length && b.every((v) => x.has(v));
}

const looksLikeOption = (a: string) => a.startsWith("-");

function withheldCovers(raw: string | undefined, trialDir: string): boolean {
  if (!stateWithheldListValid(raw)) return false;
  return withheldCoversTrial(
    {
      argv: [],
      mcpConfigPath: "/",
      mcpServers: {
        [STATE_SERVER_NAME]: {
          command: "",
          args: [],
          env: { [MYCO_STATE_WITHHELD_ENV]: raw as string },
        },
      },
    },
    trialDir,
  );
}

/**
 * The TIF-274 launch audit plus: the arm's exact tool and server lists, the Ultra harness's
 * exact argv (only `--allowedTools` differs between arms), the pre-registered model, the
 * `myco-c1` and `myco-perceive` bindings, withheld lists covering the trial's own dir, and the
 * fail-closed exposure rule. Each extra violation's detail starts with its code.
 */
export function auditPbArmPlan(
  plan: AgentLaunchPlan,
  opts: {
    readonly arm: PbArm;
    readonly runId: string;
    readonly trialDir: string;
    readonly modelId: string;
  },
): PbArmAudit {
  const launch = auditAgentLaunch(plan, { runId: opts.runId, extraServers: PB_SERVER_CLASSES });
  const violations: SurfaceViolation[] = [...launch.violations];
  const v = (tool: string, code: string, detail: string) =>
    violations.push({ tool, reach: "unknown", detail: `${code}: ${detail}` });
  const want = Object.hasOwn(PB_ARM_TOOLS, opts.arm) ? PB_ARM_TOOLS[opts.arm] : undefined;
  if (!want) {
    v("arm", "PB_UNKNOWN_ARM", "not a pb-v1 arm");
    return { ok: false, arm: opts.arm, launch, violations };
  }
  if (!sameList(launch.granted, want))
    v(
      "--allowedTools",
      "PB_TOOLS_NOT_EXACT",
      `granted tools are not exactly the ${opts.arm} arm's`,
    );
  if (launch.effective === "unbounded" || !sameList(launch.effective, want))
    v("--tools", "PB_TOOLS_NOT_EXACT", `effective surface is not exactly the ${opts.arm} arm's`);
  const servers = Object.keys(plan.mcpServers);
  if (!sameList(servers, PB_ARM_SERVERS[opts.arm]))
    v("mcpServers", "PB_SERVERS_NOT_EXACT", `MCP servers are not exactly the ${opts.arm} arm's`);
  const expectedArgv = ultraArgv({
    instruction: plan.argv[1] ?? "",
    modelId: opts.modelId,
    mcpConfigPath: plan.mcpConfigPath,
    tools: want,
  });
  if (
    plan.argv.length !== expectedArgv.length ||
    plan.argv.some((a, i) => a !== expectedArgv[i]) ||
    plan.argv[0] !== "-p" ||
    opts.modelId.length === 0
  )
    v("argv", "PB_ARGV_NOT_HARNESS", "argv is not the Ultra harness's argv for this arm and model");
  for (const server of servers) {
    const cls = PB_SERVER_CLASSES[server];
    if (!cls) continue;
    const listed = Object.keys(cls).map((t) => grant(server, t));
    const granted = want.filter((t) => t.startsWith(`mcp__${server}__`));
    if (!PB_FILTERING_SERVERS.has(server) && !sameList(granted, listed))
      v(
        `mcp__${server}`,
        "PB_SERVER_OVEREXPOSES",
        "the server would list tools this arm is not granted, and it cannot filter them",
      );
  }
  const c1 = plan.mcpServers[C1_SERVER_NAME];
  const c1Env = c1?.env ?? {};
  if (
    !c1 ||
    Object.keys(c1Env).length !== 1 ||
    c1Env[MYCO_C1_RUN_ENV] !== opts.runId ||
    opts.runId.length === 0
  )
    v(
      `mcp__${C1_SERVER_NAME}`,
      "PB_C1_BINDING",
      `${MYCO_C1_RUN_ENV} must be its only key and pin this run`,
    );
  if (c1 && (c1.args.at(-1) !== "mcp" || c1.args.some(looksLikeOption)))
    v(
      `mcp__${C1_SERVER_NAME}`,
      "PB_C1_BINDING",
      "server args must end in `mcp` and carry no flags",
    );
  if (
    servers.includes(STATE_SERVER_NAME) &&
    !(isAbsolute(opts.trialDir) && withheldCoversTrial(plan, opts.trialDir))
  )
    v(
      STATE_SERVER_NAME,
      "PB_WITHHELD_UNCOVERED",
      "the withheld list does not cover this trial's dir",
    );
  const p = plan.mcpServers[PERCEIVE_SERVER_NAME];
  if (p) {
    const env = p.env;
    const keys = Object.keys(env);
    if (
      keys.length !== MYCO_PERCEIVE_ENV_KEYS.length ||
      !MYCO_PERCEIVE_ENV_KEYS.every((k) => Object.hasOwn(env, k)) ||
      env[MYCO_PERCEIVE_RUN_ENV] !== opts.runId
    )
      v(
        `mcp__${PERCEIVE_SERVER_NAME}`,
        "PB_PERCEIVE_BINDING",
        "env must be exactly the run id pin and the withheld list",
      );
    if (p.args.at(-1) !== "mcp" || p.args.some(looksLikeOption))
      v(
        `mcp__${PERCEIVE_SERVER_NAME}`,
        "PB_PERCEIVE_BINDING",
        "server args must end in `mcp` and carry no flags",
      );
    if (
      !(isAbsolute(opts.trialDir) && withheldCovers(env[MYCO_PERCEIVE_WITHHELD_ENV], opts.trialDir))
    )
      v(
        `mcp__${PERCEIVE_SERVER_NAME}`,
        "PB_WITHHELD_UNCOVERED",
        "the withheld list is invalid or does not cover this trial's dir",
      );
  }
  return { ok: violations.length === 0, arm: opts.arm, launch, violations };
}
