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
 * The validators enforce two kinds of rule, and each message says which:
 *   - Codex's rules: on every server, only what Codex itself enforces when it reads a
 *     `[mcp_servers.<name>]` entry, i.e. what `RawMcpServerConfig` deserialization and
 *     `TryFrom<RawMcpServerConfig> for McpServerConfig` check, read in openai/codex main at
 *     114057a7 (`CODEX_PIN`) and cited by file:line. Codex ignores unknown server fields
 *     (`mcp_servers_toml_ignores_unknown_server_fields`, mcp_types_tests.rs:750), so they are
 *     accepted on servers other than `myco-gate`.
 *   - Myco's own rules, labelled CODEX_MYCO_RULE: the config must hold one `myco-gate` server,
 *     equal field for field to the builder output for the values it names, with no value empty,
 *     and no look-alike server name; a top-level key that reads as `mcp_servers` but is spelled
 *     otherwise is refused.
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

/** The Codex commit every config rule is read and cited at, by file:line. */
export const CODEX_PIN = "openai/codex main at 114057a7, committed 2026-12-11T10:29:37Z";

/** `<path>:<lines> (openai/codex main at 114057a7, ...)`. */
const cite = (path: string, lines: string) => `${path}:${lines} (${CODEX_PIN})`;
const types = (lines: string) => cite(CODEX_SOURCES.mcpTypes, lines);
const CONFIG_CITE = cite(CODEX_SOURCES.configToml, "310");

/** The label every check that is Myco's own, not Codex's, carries. */
export const CODEX_MYCO_RULE = "Myco's own rule, not a Codex rule";

// ---------------------------------------------------------------------------------------
// Codex's field sets, at CODEX_PIN.

/** config_toml.rs:310: the top-level `mcp_servers: HashMap<String, McpServerConfig>` key. */
export const CODEX_MCP_SERVERS_KEY = "mcp_servers";

/**
 * mcp_types.rs:397-473: every field of `RawMcpServerConfig`, the struct a
 * `[mcp_servers.<name>]` entry deserializes into (mcp_types.rs:652-660). The TOML key of
 * `_name` is `name` (`rename = "name"`, :469). Any other key is ignored by Codex.
 */
export const CODEX_RAW_SERVER_FIELDS: readonly string[] = [
  "command",
  "args",
  "env",
  "env_vars",
  "cwd",
  "http_headers",
  "env_http_headers",
  "url",
  "bearer_token",
  "bearer_token_env_var",
  "http_headers_helper",
  "http_headers_helper_env_vars",
  "environment_id",
  "auth",
  "startup_timeout_sec",
  "startup_timeout_ms",
  "tool_timeout_sec",
  "enabled",
  "required",
  "startup_readiness",
  "supports_parallel_tool_calls",
  "tool_input_schema_max_bytes",
  "omit_tools_from",
  "default_tools_approval_mode",
  "enabled_tools",
  "disabled_tools",
  "scopes",
  "oauth",
  "oauth_resource",
  "name",
  "tools",
];

/** mcp_types.rs:529-541: fields Codex refuses on a `command` (stdio) server, with their line. */
export const CODEX_NOT_FOR_STDIO: readonly (readonly [string, string])[] = [
  ["url", "529"],
  ["bearer_token_env_var", "530-534"],
  ["bearer_token", "535"],
  ["http_headers_helper", "536"],
  ["http_headers", "537"],
  ["env_http_headers", "538"],
  ["oauth", "539"],
  ["oauth_resource", "540"],
  ["auth", "541"],
];

/** mcp_types.rs:554-558: fields Codex refuses on a `url` (streamable_http) server. */
export const CODEX_NOT_FOR_URL: readonly (readonly [string, string])[] = [
  ["args", "554"],
  ["env", "555"],
  ["env_vars", "556"],
  ["cwd", "557"],
  ["bearer_token", "558"],
];

/** mcp_types.rs:133: the `env_vars` sources Codex accepts on a stdio server. */
const ENV_VAR_SOURCES: readonly string[] = ["local", "remote"];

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

/**
 * Shared fields Codex type-checks on any server. A duration is an f64 that
 * `Duration::try_from_secs_f64` must accept (mcp_types.rs:515 and :747): finite and not negative.
 */
function checkShared(where: string, server: Record<string, unknown>, problems: Problems) {
  const durations: [string, string][] = [
    ["startup_timeout_sec", "433, :515"],
    ["tool_timeout_sec", "436-438, :747"],
  ];
  for (const [field, lines] of durations) {
    const value = server[field];
    if (value === undefined) continue;
    if (!(typeof value === "number" && Number.isFinite(value)))
      problems.push(`${where}.${field}: must be a number of seconds, f64 (${types(lines)})`);
    else if (value < 0)
      problems.push(
        `${where}.${field}: must not be negative; Duration::try_from_secs_f64 refuses it (${types(lines)})`,
      );
  }
  const lists: [string, string][] = [
    ["enabled_tools", "459"],
    ["disabled_tools", "461"],
  ];
  for (const [field, lines] of lists)
    if (server[field] !== undefined && !isStringArray(server[field]))
      problems.push(
        `${where}.${field}: must be an array of strings, Option<Vec<String>> (${types(lines)})`,
      );
  // The other shared fields (enabled, required, scopes, ...) are not type-checked here.
}

/** Fields Codex refuses on this transport (`throw_if_set`, mcp_types.rs:521-526). */
function checkNotSet(
  where: string,
  transport: string,
  fields: readonly (readonly [string, string])[],
  server: Record<string, unknown>,
  problems: Problems,
) {
  for (const [field, lines] of fields)
    if (server[field] !== undefined)
      problems.push(
        `${where}.${field}: Codex refuses it on a ${transport} server, "${field} is not supported for ${transport}" (${types(lines)})`,
      );
}

/** One `env_vars` element: a name, or `{ name, source? }` with no other key (mcp_types.rs:101-110). */
function isEnvVar(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!isRecord(value)) return false;
  return (
    typeof value.name === "string" &&
    (value.source === undefined || typeof value.source === "string") &&
    Object.keys(value).every((key) => key === "name" || key === "source")
  );
}

/** A `command` (stdio) server (mcp_types.rs:528-552). */
function checkStdio(where: string, server: Record<string, unknown>, problems: Problems) {
  if (typeof server.command !== "string")
    problems.push(`${where}.command: must be a string, Option<String> (${types("399")})`);
  checkNotSet(where, "stdio", CODEX_NOT_FOR_STDIO, server, problems);
  if (server.args !== undefined && !isStringArray(server.args))
    problems.push(
      `${where}.args: must be an array of strings, Option<Vec<String>> (${types("401")})`,
    );
  if (
    server.env !== undefined &&
    !(isRecord(server.env) && Object.values(server.env).every((v) => typeof v === "string"))
  )
    problems.push(
      `${where}.env: must map names to strings, Option<HashMap<String, String>> (${types("403")})`,
    );
  if (server.env_vars !== undefined) {
    if (!Array.isArray(server.env_vars))
      problems.push(
        `${where}.env_vars: must be an array, Option<Vec<McpServerEnvVar>> (${types("405")})`,
      );
    else
      server.env_vars.forEach((item, i) => {
        if (!isEnvVar(item))
          problems.push(
            `${where}.env_vars[${i}]: must be a string or { name, source }, McpServerEnvVar is #[serde(untagged, deny_unknown_fields)] (${types("101-110")})`,
          );
        else if (
          isRecord(item) &&
          item.source !== undefined &&
          !ENV_VAR_SOURCES.includes(item.source as string)
        )
          problems.push(
            `${where}.env_vars[${i}].source: must be "local" or "remote" (${types("131-138, :543-545")})`,
          );
      });
  }
  // cwd: Option<LegacyAppPathString> (:407); not checked here.
}

/** A `url` (streamable_http) server (mcp_types.rs:553-582). */
function checkUrl(where: string, server: Record<string, unknown>, problems: Problems) {
  if (typeof server.url !== "string")
    problems.push(`${where}.url: must be a string, Option<String> (${types("413")})`);
  checkNotSet(where, "streamable_http", CODEX_NOT_FOR_URL, server, problems);
  // Codex's http_headers_helper and oauth checks (:559-626) are not repeated here.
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
 * Validates one `[mcp_servers.<name>]` entry the way Codex reads it (mcp_types.rs:475-660): a
 * `command` selects stdio, else a `url` selects streamable_http, else Codex refuses the entry as
 * "invalid transport". Keys Codex does not know are ignored, as Codex ignores them. The
 * `myco-gate` entry must also equal the builder output (CODEX_MYCO_RULE).
 */
export function validateCodexMcpServer(name: string, entry: unknown): Problems {
  const where = `${CODEX_MCP_SERVERS_KEY}.${name}`;
  if (!isRecord(entry))
    return [`${where}: must be a table, RawMcpServerConfig (${types("397, :652-660")})`];
  const problems: Problems = [];
  if (entry.command !== undefined) checkStdio(where, entry, problems);
  else if (entry.url !== undefined) checkUrl(where, entry, problems);
  else
    problems.push(
      `${where}: has neither \`command\` nor \`url\`; Codex refuses it as "invalid transport" (${types("528, :553, :583-585")})`,
    );
  checkShared(where, entry, problems);
  if (name === CODEX_MCP_SERVER_NAME) checkMycoGate(where, entry, problems);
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
 * alone.
 */
export function validateCodexConfig(config: unknown): Problems {
  if (!isRecord(config))
    return [`config.toml: must be a table with "${CODEX_MCP_SERVERS_KEY}" (${CONFIG_CITE})`];
  const problems: Problems = [];
  for (const key of Object.keys(config))
    if (key !== CODEX_MCP_SERVERS_KEY && looksLikeMcpServers(key))
      problems.push(
        `config.toml: top-level key "${key}" is not "${CODEX_MCP_SERVERS_KEY}", the key Codex reads (${CONFIG_CITE}); a look-alike is refused (${CODEX_MYCO_RULE})`,
      );
  const servers = config[CODEX_MCP_SERVERS_KEY];
  if (servers === undefined) {
    problems.push(
      `config.toml: no "${CODEX_MCP_SERVERS_KEY}" table, so no "${CODEX_MCP_SERVER_NAME}" server (${CONFIG_CITE}; ${CODEX_MYCO_RULE})`,
    );
    return problems;
  }
  if (!isRecord(servers)) {
    problems.push(
      `config.toml: "${CODEX_MCP_SERVERS_KEY}" must be a table of servers, HashMap<String, McpServerConfig> (${CONFIG_CITE})`,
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
