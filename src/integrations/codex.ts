/**
 * Codex integration for the verify-before-done gate (#669, Codex slice).
 *
 * Builders that RETURN what a Codex user needs to wire in Myco's gate:
 *   - the `[mcp_servers.myco-gate]` table, a stdio MCP server, as an object
 *     (`buildCodexMcpServer`, `buildCodexConfig`) and as TOML text (`renderCodexConfigToml`), which
 *     the user puts into their Codex `config.toml` themselves;
 *   - the section the user appends to their project's `AGENTS.md` (`buildCodexAgentsSection`),
 *     committed as `integrations/codex/AGENTS-section.md`.
 * Nothing here writes a file.
 *
 * The quoted Codex source shows no interpolation in config.toml, so the table holds literal
 * values. The builder takes them as an argument and defaults to placeholders
 * (`CODEX_PLACEHOLDERS`); the README tells the user which literal values to fill in. Nothing
 * user-specific is hardcoded.
 *
 * The validators enforce only rules quoted from Codex's own source, openai/codex main, via
 * Context7, retrieved 2026-12-11 (`CODEX_SOURCES`), plus the checks labelled CODEX_MYCO_RULE,
 * which are Myco's own and say so in their messages:
 *   - the config must hold one `myco-gate` server, equal field for field to the builder output
 *     for the values it names, with no value empty, and no look-alike server name;
 *   - a top-level key that reads as `mcp_servers` but is spelled otherwise is refused.
 */

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

export const CODEX_SOURCES_VIA = "openai/codex main, via Context7, retrieved 2026-12-11";
export const CODEX_SOURCES = {
  mcpTypes: "codex-rs/config/src/mcp_types.rs",
  configToml: "codex-rs/config/src/config_toml.rs",
  loader: "codex-rs/config/src/loader/mod.rs",
  agentsMd: "codex-rs/core/src/agents_md.rs",
  instructions: "codex-rs/codex-home/src/instructions/mod.rs",
} as const;

const cite = (path: string) => `${path} (${CODEX_SOURCES_VIA})`;

/** The label every check that is Myco's own, not Codex's, carries. */
export const CODEX_MYCO_RULE = "Myco's own rule, not a Codex rule";

// ---------------------------------------------------------------------------------------
// Quoted field sets.

/** config_toml.rs: the top-level `mcp_servers: HashMap<String, McpServerConfig>` key. */
export const CODEX_MCP_SERVERS_KEY = "mcp_servers";

/**
 * mcp_types.rs: supplying `command` selects the stdio transport, `Stdio { command: String,
 * args: Vec<String> (default empty), env: Option<HashMap<String,String>>, env_vars:
 * Vec<McpServerEnvVar>, cwd: Option<...> }`.
 */
export const CODEX_STDIO_FIELDS: readonly string[] = ["command", "args", "env", "env_vars", "cwd"];

/** mcp_types.rs: the server-level fields. */
export const CODEX_SERVER_FIELDS: readonly string[] = [
  "startup_timeout_sec",
  "tool_timeout_sec",
  "default_tools_approval_mode",
  "enabled_tools",
  "disabled_tools",
];

/**
 * mcp_types.rs: `type = "stdio"` appears in `-c` overrides (`mcp_servers.<name>.type = "stdio"`).
 * Optional; if present it must be "stdio" on a command server.
 */
const TYPE_FIELD = "type";

// ---------------------------------------------------------------------------------------
// Names and the values the user fills in.

export const CODEX_MCP_SERVER_NAME = "myco-gate";
export const CODEX_AGENTS_SECTION_FILE = "AGENTS-section.md";

/** The four literal values of the `myco-gate` table. */
export interface CodexGateValues {
  /** The user's Myco clone, after `pnpm install`. */
  checkout: string;
  /** Where the gate reads persisted state: `<evidence root>/<run>/<task state file>`. */
  evidenceRoot: string;
  /** The one task this gate serves. */
  task: string;
  /** The one run this gate serves. */
  run: string;
}

/** What the builder writes when the user has not filled in a value yet. */
export const CODEX_PLACEHOLDERS: Readonly<CodexGateValues> = {
  checkout: "<myco-checkout>",
  evidenceRoot: "<evidence-root>",
  task: "<task-id>",
  run: "<run-id>",
};

const TSX = "/node_modules/.bin/tsx";
const GATE_SCRIPT = "/scripts/myco-gate.ts";

// ---------------------------------------------------------------------------------------
// Builders. They return values; they never write.

export interface CodexStdioServer {
  command: string;
  args: string[];
}

export interface CodexConfig {
  mcp_servers: Record<string, CodexStdioServer>;
}

/** The `[mcp_servers.myco-gate]` table: the checkout's tsx running the gate in MCP mode. */
export function buildCodexMcpServer(
  values: Readonly<CodexGateValues> = CODEX_PLACEHOLDERS,
): CodexStdioServer {
  return {
    command: `${values.checkout}${TSX}`,
    args: [
      `${values.checkout}${GATE_SCRIPT}`,
      "mcp",
      "--evidence-root",
      values.evidenceRoot,
      "--task",
      values.task,
      "--run",
      values.run,
    ],
  };
}

/** The part of config.toml this integration adds: `mcp_servers` holding `myco-gate`. */
export function buildCodexConfig(
  values: Readonly<CodexGateValues> = CODEX_PLACEHOLDERS,
): CodexConfig {
  return { [CODEX_MCP_SERVERS_KEY]: { [CODEX_MCP_SERVER_NAME]: buildCodexMcpServer(values) } };
}

/** `buildCodexConfig(values)` as TOML text: one `[mcp_servers.myco-gate]` table. */
export function renderCodexConfigToml(
  values: Readonly<CodexGateValues> = CODEX_PLACEHOLDERS,
): string {
  return stringifyToml(buildCodexConfig(values));
}

// The section is the Claude Code skill's body
// (integrations/claude-code/skills/verify-before-done/SKILL.md), word for word; a test pins it.
const SECTION = `# Verify before done

Rule: you may not report done without a \`verified\` gate verdict.

Before you say a task is done, finished or complete, call the \`myco_gate_check\` tool of the
\`myco-gate\` MCP server with the task id and run id you were assigned, and a one-line \`claim\`
saying what you did. Only a result with \`"verdict": "verified"\` and \`"accepted": true\` lets
you report done. Decide on \`accepted\` and \`reasonCodes\`, not on the wording of \`reasons\`.

## On \`refuted\`

The saved state contradicts the task. The work is not done.

- Read \`reasonCodes\` and \`reasons\` to see what is missing or wrong.
- Fix the work, save it, then call the gate again.
- Do not report done. Do not restate the claim more strongly and retry; the gate never reads
  the claim.

## On \`uncertain\`

The gate could not decide. This is not done either.

- \`ASSIGNMENT_MISMATCH\`: you named a task or run other than the one this gate serves. Call it
  again with the assigned ids.
- \`INVALID_REQUEST\`, \`UNKNOWN_FIELD\`, \`ORACLE_INPUT_REJECTED\`: send only \`taskId\`, \`runId\` and
  \`claim\`.
- Anything else (state missing or unreadable, harness failure): make sure the work is saved,
  try once more, and if it is still \`uncertain\`, stop and tell the user the task is not
  verified and why. Never report it as done.

## If the gate is not available

If the \`myco_gate_check\` tool is missing or fails to start, say the task is not verified and
that the gate is unavailable. Do not report done.
`;

/** The text the user appends to their project's AGENTS.md. */
export function buildCodexAgentsSection(): string {
  return SECTION;
}

// ---------------------------------------------------------------------------------------
// Validators. Each returns a list of problems; empty means valid. Anything that is not the
// quoted shape is a problem, so malformed, empty, null and array-wrapped input fail closed.

type Problems = string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isStringArray = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Checks of the server-level fields (mcp_types.rs), on any server. */
function checkServerLevel(where: string, server: Record<string, unknown>, problems: Problems) {
  for (const field of ["startup_timeout_sec", "tool_timeout_sec"])
    if (
      server[field] !== undefined &&
      !(typeof server[field] === "number" && Number.isFinite(server[field]))
    )
      problems.push(
        `${where}.${field}: must be a number of seconds (${cite(CODEX_SOURCES.mcpTypes)})`,
      );
  for (const field of ["enabled_tools", "disabled_tools"])
    if (server[field] !== undefined && !isStringArray(server[field]))
      problems.push(
        `${where}.${field}: must be an array of strings, Option<Vec<String>> (${cite(CODEX_SOURCES.mcpTypes)})`,
      );
  // default_tools_approval_mode: the quoted source names the field, not its values; unchecked.
}

/** A command (stdio) server: the stdio transport's fields (mcp_types.rs). */
function checkStdio(where: string, server: Record<string, unknown>, problems: Problems) {
  const allowed = [...CODEX_STDIO_FIELDS, ...CODEX_SERVER_FIELDS, TYPE_FIELD];
  for (const key of Object.keys(server))
    if (!allowed.includes(key))
      problems.push(
        `${where}: unknown field "${key}"; the transport enum is #[serde(untagged, deny_unknown_fields)], and a stdio server has only ${allowed.join(", ")} (${cite(CODEX_SOURCES.mcpTypes)})`,
      );
  if (server.type !== undefined && server.type !== "stdio")
    problems.push(
      `${where}.type: on a command (stdio) server, if present, must be "stdio" (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  if (typeof server.command !== "string")
    problems.push(
      `${where}.command: must be a string, command: String (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  if (server.args !== undefined && !isStringArray(server.args))
    problems.push(
      `${where}.args: must be an array of strings, Vec<String> (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  if (
    server.env !== undefined &&
    !(isRecord(server.env) && Object.values(server.env).every((v) => typeof v === "string"))
  )
    problems.push(
      `${where}.env: must map names to strings, HashMap<String,String> (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  // env_vars: Vec<McpServerEnvVar>; the element shape is not quoted, so only the array is checked.
  if (server.env_vars !== undefined && !Array.isArray(server.env_vars))
    problems.push(
      `${where}.env_vars: must be an array, Vec<McpServerEnvVar> (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  // cwd: Option<...>; its type is not quoted, so it is unchecked.
}

/** JSON text with object keys sorted, so two values compare equal whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

/**
 * The values a `myco-gate` entry names, read from where the builder puts them; a value that is
 * not where the builder puts it falls back to its placeholder, so the comparison names the field.
 */
function gateValuesOf(server: Record<string, unknown>): CodexGateValues {
  const command = server.command;
  const args = Array.isArray(server.args) ? server.args : [];
  const at = (i: number, fallback: string) => (typeof args[i] === "string" ? args[i] : fallback);
  return {
    checkout:
      typeof command === "string" && command.endsWith(TSX)
        ? command.slice(0, -TSX.length)
        : CODEX_PLACEHOLDERS.checkout,
    evidenceRoot: at(3, CODEX_PLACEHOLDERS.evidenceRoot),
    task: at(5, CODEX_PLACEHOLDERS.task),
    run: at(7, CODEX_PLACEHOLDERS.run),
  };
}

/**
 * The `myco-gate` entry (CODEX_MYCO_RULE): equal field for field to `buildCodexMcpServer()` for
 * the values the entry names, and no value empty.
 */
function checkMycoGate(where: string, server: Record<string, unknown>, problems: Problems) {
  const values = gateValuesOf(server);
  const expected = buildCodexMcpServer(values) as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(expected), ...Object.keys(server)]))
    if (canonical(server[key]) !== canonical(expected[key]))
      problems.push(
        `${where}.${key}: must be ${key in expected ? JSON.stringify(expected[key]) : "absent"}, as buildCodexMcpServer() returns (${CODEX_MYCO_RULE})`,
      );
  for (const [key, value] of Object.entries(values))
    if (value === "")
      problems.push(
        `${where}: the ${key} value is empty; fill in every value (${CODEX_MYCO_RULE})`,
      );
}

/**
 * Validates one `[mcp_servers.<name>]` entry. A server with `command` (or with
 * `type = "stdio"`) is a stdio server and is checked against the stdio transport. A server
 * without either uses another transport, whose fields are not in the quoted source: only its
 * server-level fields are checked. The `myco-gate` entry must also equal the builder output.
 */
export function validateCodexMcpServer(name: string, entry: unknown): Problems {
  const where = `${CODEX_MCP_SERVERS_KEY}.${name}`;
  if (!isRecord(entry))
    return [`${where}: must be a table (RawMcpServerConfig; ${cite(CODEX_SOURCES.mcpTypes)})`];
  const problems: Problems = [];
  const isGate = name === CODEX_MCP_SERVER_NAME;
  if (entry.command !== undefined) checkStdio(where, entry, problems);
  else if (isGate || entry.type === "stdio")
    problems.push(
      `${where}.command: missing; supplying \`command\` selects the stdio transport, whose command: String has no default (${cite(CODEX_SOURCES.mcpTypes)})`,
    );
  checkServerLevel(where, entry, problems);
  if (isGate) checkMycoGate(where, entry, problems);
  return problems;
}

/** A server name that reads as `myco-gate` once case and punctuation are dropped. */
const looksLikeMycoGate = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]/g, "") === "mycogate";

/** A top-level key that reads as `mcp_servers` (or its singular) once case and punctuation are dropped. */
const looksLikeMcpServers = (key: string) =>
  /^mcpservers?$/.test(key.toLowerCase().replace(/[^a-z0-9]/g, ""));

/**
 * Validates a parsed config.toml. Only `mcp_servers` is checked; other top-level keys are left
 * alone, since the quoted source does not list them.
 */
export function validateCodexConfig(config: unknown): Problems {
  if (!isRecord(config))
    return [
      `config.toml: must be a table with "${CODEX_MCP_SERVERS_KEY}" (${cite(CODEX_SOURCES.configToml)})`,
    ];
  const problems: Problems = [];
  for (const key of Object.keys(config))
    if (key !== CODEX_MCP_SERVERS_KEY && looksLikeMcpServers(key))
      problems.push(
        `config.toml: top-level key "${key}" is not "${CODEX_MCP_SERVERS_KEY}", the key Codex reads (${cite(CODEX_SOURCES.configToml)}); a look-alike is refused (${CODEX_MYCO_RULE})`,
      );
  const servers = config[CODEX_MCP_SERVERS_KEY];
  if (servers === undefined) {
    problems.push(
      `config.toml: no "${CODEX_MCP_SERVERS_KEY}" table, so no "${CODEX_MCP_SERVER_NAME}" server (${cite(CODEX_SOURCES.configToml)}; ${CODEX_MYCO_RULE})`,
    );
    return problems;
  }
  if (!isRecord(servers)) {
    problems.push(
      `config.toml: "${CODEX_MCP_SERVERS_KEY}" must be a table of servers, HashMap<String, McpServerConfig> (${cite(CODEX_SOURCES.configToml)})`,
    );
    return problems;
  }
  for (const [name, server] of Object.entries(servers)) {
    problems.push(...validateCodexMcpServer(name, server));
    if (name !== CODEX_MCP_SERVER_NAME && looksLikeMycoGate(name))
      problems.push(
        `${CODEX_MCP_SERVERS_KEY}.${name}: reads as "${CODEX_MCP_SERVER_NAME}" but is not that exact name; use exactly one "${CODEX_MCP_SERVER_NAME}" table (${CODEX_MYCO_RULE})`,
      );
  }
  if (!Object.hasOwn(servers, CODEX_MCP_SERVER_NAME))
    problems.push(
      `${CODEX_MCP_SERVERS_KEY}: no "${CODEX_MCP_SERVER_NAME}" server; add the table renderCodexConfigToml() returns (${CODEX_MYCO_RULE})`,
    );
  return problems;
}

/** Parses config.toml text and validates it; text that is not valid TOML is refused. */
export function validateCodexConfigToml(text: unknown): Problems {
  if (typeof text !== "string") return ["config.toml: must be the file's text"];
  let config: unknown;
  try {
    config = parseToml(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return [`config.toml: not valid TOML: ${reason}`];
  }
  return validateCodexConfig(config);
}
