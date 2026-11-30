/**
 * The `myco-osworld` action shim's contract and launch audit, shared by the OSWorld paths that
 * run headless Claude Code on the Ultra subscription ($0 API) instead of OSWorld's stock
 * `AnthropicAgent`, which bills the API.
 *
 * One design, not two (#954 item 1; Track I's ruling 1 on #856, PR #875): an MCP server named
 * `myco-osworld` serves exactly `screenshot` and `computer` (computer-use) against the trial's
 * OSWorld desktop. It is bound to one trial and one step budget by exactly two environment keys
 * and started with positional arguments that end in `mcp`. Track I's C1 arm gets exactly these
 * two tools; the R1 public path's model route (`src/osworld-route/`, every arm
 * alike) gets exactly the same two. The names and keys here are the ones #875 pins
 * (test/benchmark/osworld-claude-code.test.ts holds them to its literal values), so whichever
 * of the two lands second imports them from here.
 *
 * `osworldRouteLaunch` builds the R1 route's launch (Claude Code's argv and the one MCP server)
 * and `auditOsworldRouteLaunch` checks one: the TIF-274 launch audit (`auditAgentLaunch`: no
 * settings or MCP source but the plan's, `--tools ""`, `dontAsk`, nothing unclassified) plus
 * the exact tool list, the exact server set, the shim's binding (this run id, the step budget,
 * nothing else), one `--model` that is the launch's model, the multi-turn stream-json
 * transport the DONE gate's feedback needs, no settings source, and the one system-prompt
 * addition. The Python
 * adapter writes the launch it actually used to `launch.json`; the test audits that record.
 *
 * Pure: nothing here spawns a process, reads a file, touches a VM or calls a model.
 */
import { isAbsolute, join, normalize } from "node:path";
import {
  type AgentLaunchPlan,
  auditAgentLaunch,
  type LaunchAudit,
  type McpServerLaunch,
} from "./launch.ts";
import type { SurfaceViolation, ToolClass } from "./surface.ts";

export const SHIM_SERVER_NAME = "myco-osworld";
/** The env keys that bind a shim server to one trial and its step budget; the only keys. */
export const MYCO_OSWORLD_RUN_ENV = "MYCO_OSWORLD_RUN_ID";
export const MYCO_OSWORLD_STEP_BUDGET_ENV = "MYCO_OSWORLD_STEP_BUDGET";
/** Exactly screenshot and computer-use (#856 ruling 1). */
export const SHIM_TOOL_NAMES = ["screenshot", "computer"] as const;

export const SHIM_SERVER_CLASS: Readonly<Record<string, Readonly<Record<string, ToolClass>>>> = {
  [SHIM_SERVER_NAME]: {
    screenshot: { reach: "guest", note: "OSWorld shim: a screenshot of the trial's desktop" },
    computer: {
      reach: "guest",
      note: "OSWorld shim: one computer-use action (mouse, keyboard) in the trial's desktop",
    },
  },
};

/** The shim's tools as the agent sees them: Track I's C1 list, and the R1 route's. */
export const SHIM_TOOLS: readonly string[] = SHIM_TOOL_NAMES.map(
  (t) => `mcp__${SHIM_SERVER_NAME}__${t}`,
);

/** The R1 public path's model route (#954): headless Claude Code on the Ultra plan. */
export const OSWORLD_ROUTE = "headless-claude-code-ultra" as const;
/**
 * The route's one system-prompt addition, identical in every arm: how to end, in
 * `AnthropicAgent`'s terms (a turn without a tool call is DONE). It names no gate.
 */
export const OSWORLD_ROUTE_SYSTEM_PROMPT =
  "Use the screenshot and computer tools to do the task on the desktop. When the task is complete, end your turn with a short summary and no tool call.";

export interface OsworldRouteInput {
  readonly runId: string;
  readonly modelId: string;
  readonly stepBudget: number;
  /** Absolute, normalised directory the adapter writes `mcp.json` into (the trial dir). */
  readonly configDir: string;
  /** The interpreter and shim file that start the server; then the relay socket, then `mcp`. */
  readonly python: string;
  readonly shimFile: string;
  readonly relayPath: string;
}

export interface OsworldRouteLaunch {
  readonly route: typeof OSWORLD_ROUTE;
  readonly modelId: string;
  readonly stepBudget: number;
  readonly plan: AgentLaunchPlan;
}

/** The launch the route runs for one trial (the same in every arm). */
export function osworldRouteLaunch(input: OsworldRouteInput): OsworldRouteLaunch {
  const mcpConfigPath = normalize(join(input.configDir, "mcp.json"));
  const server: McpServerLaunch = {
    command: input.python,
    args: [input.shimFile, input.relayPath, "mcp"],
    env: {
      [MYCO_OSWORLD_RUN_ENV]: input.runId,
      [MYCO_OSWORLD_STEP_BUDGET_ENV]: String(input.stepBudget),
    },
  };
  return {
    route: OSWORLD_ROUTE,
    modelId: input.modelId,
    stepBudget: input.stepBudget,
    plan: {
      argv: [
        "-p",
        "--model",
        input.modelId,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        mcpConfigPath,
        "--tools",
        "",
        "--allowedTools",
        SHIM_TOOLS.join(","),
        "--permission-mode",
        "dontAsk",
        "--append-system-prompt",
        OSWORLD_ROUTE_SYSTEM_PROMPT,
      ],
      mcpConfigPath,
      mcpServers: { [SHIM_SERVER_NAME]: server },
    },
  };
}

export interface OsworldRouteAudit {
  readonly ok: boolean;
  readonly launch: LaunchAudit;
  readonly violations: readonly SurfaceViolation[];
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));

/** Every value given to `flag` in `argv` (separate-entry form; `--flag=value` is refused). */
function flagValues(argv: readonly string[], flag: string): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) out.push(argv[i + 1]);
    else if (argv[i]?.startsWith(`${flag}=`)) out.push(undefined);
  }
  return out;
}

/**
 * Audit one route launch for one trial. `ok` only when the TIF-274 audit passes and the launch
 * is exactly the shim design: tools exactly `SHIM_TOOLS`, servers exactly `myco-osworld`, its
 * env exactly this run id and the step budget, its args `<shim> <relay> mcp` with no flag, one
 * `--model` equal to the launch's, stream-json in and out (the hook's feedback reaches the live
 * session over stdin), print mode, and the one system-prompt addition.
 */
export function auditOsworldRouteLaunch(l: OsworldRouteLaunch, runId: string): OsworldRouteAudit {
  const plan = l.plan;
  const launch = auditAgentLaunch(plan, { runId, extraServers: SHIM_SERVER_CLASS });
  const violations: SurfaceViolation[] = [...launch.violations];
  const v = (tool: string, detail: string) => violations.push({ tool, reach: "unknown", detail });
  if (l.route !== OSWORLD_ROUTE) v("route", `the route is not ${OSWORLD_ROUTE}`);
  if (!sameSet(launch.granted, SHIM_TOOLS))
    v("--allowedTools", "the granted tools are not exactly the shim's screenshot and computer");
  if (launch.effective === "unbounded" || !sameSet(launch.effective, SHIM_TOOLS))
    v("--tools", "the effective tool surface is not exactly the shim's two tools");
  if (!sameSet(Object.keys(plan.mcpServers), [SHIM_SERVER_NAME]))
    v("mcpServers", `the launch must start exactly the ${SHIM_SERVER_NAME} server`);
  const shim = Object.hasOwn(plan.mcpServers, SHIM_SERVER_NAME)
    ? plan.mcpServers[SHIM_SERVER_NAME]
    : undefined;
  const env = shim?.env ?? {};
  if (
    !shim ||
    runId.length === 0 ||
    !sameSet(Object.keys(env), [MYCO_OSWORLD_RUN_ENV, MYCO_OSWORLD_STEP_BUDGET_ENV]) ||
    env[MYCO_OSWORLD_RUN_ENV] !== runId ||
    env[MYCO_OSWORLD_STEP_BUDGET_ENV] !== String(l.stepBudget)
  )
    v(
      `mcp__${SHIM_SERVER_NAME}`,
      `${MYCO_OSWORLD_RUN_ENV} and ${MYCO_OSWORLD_STEP_BUDGET_ENV} must be its only env keys and pin this run and the step budget`,
    );
  if (
    shim &&
    (shim.args.length !== 3 ||
      shim.args.at(-1) !== "mcp" ||
      shim.args.some((a) => a.startsWith("-")) ||
      !shim.args.slice(0, 2).every((a) => isAbsolute(a)))
  )
    v(
      `mcp__${SHIM_SERVER_NAME}`,
      "server args must be the absolute shim file and relay socket, then `mcp`, and carry no flag",
    );
  if (!(Number.isInteger(l.stepBudget) && l.stepBudget >= 1))
    v("stepBudget", "the step budget must be a positive integer");
  const one = (flag: string, want: string, why: string) => {
    const got = flagValues(plan.argv, flag);
    if (got.length !== 1 || got[0] !== want) v(flag, why);
  };
  one("--model", l.modelId, "exactly one --model, the launch's model");
  one("--input-format", "stream-json", "the session reads its turns as stream-json on stdin");
  one("--output-format", "stream-json", "the session reports its turns as stream-json");
  one("--append-system-prompt", OSWORLD_ROUTE_SYSTEM_PROMPT, "the one system-prompt addition");
  one("--permission-mode", "dontAsk", "exactly one --permission-mode dontAsk");
  // The launch audit cannot see permission rules in Claude Code's settings files; the route
  // loads none.
  one("--setting-sources", "", "no settings source: no permission rule from a settings file");
  if (plan.argv.filter((a) => a === "-p" || a === "--print").length !== 1)
    v("-p", "print mode exactly once");
  if (!plan.argv.includes("--verbose")) v("--verbose", "stream-json output needs --verbose");
  if (plan.argv.includes("--system-prompt"))
    v("--system-prompt", "the route never replaces the system prompt");
  if (plan.argv.includes("--session-id") || plan.argv.includes("--max-turns"))
    v("argv", "the route sets no session id and no turn cap of its own");
  return { ok: violations.length === 0, launch, violations };
}
