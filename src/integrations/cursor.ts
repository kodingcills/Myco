/**
 * Cursor integration for the verify-before-done gate (#669, Cursor slice).
 *
 * Builders that RETURN what a Cursor project needs to wire in Myco's gate:
 *   - the project `mcp.json` object (a `myco-gate` stdio server under `mcpServers`), which the
 *     user writes into `<project>/.cursor/mcp.json` themselves;
 *   - the always-applied project rule `done-requires-verified.mdc` (frontmatter and body),
 *     committed under `integrations/cursor/rules/` and copied into `.cursor/rules/`.
 * Nothing here writes a file.
 *
 * Cursor has no install-time user config, so every user-specific value (the Myco checkout,
 * the evidence root, the task and the run) comes from Cursor's documented `${env:NAME}`
 * interpolation, which Cursor resolves in a server's `command`, `args` and `env`. Nothing
 * user-specific is hardcoded.
 *
 * Each builder has a strict validator that enforces only rules quoted from Cursor's docs,
 * via Context7 /websites/cursor, retrieved 2026-12-11:
 *   - https://cursor.com/docs/mcp                (stdio fields, example structure, interpolation)
 *   - https://cursor.com/docs/rules              (.cursor/rules, .mdc extension, frontmatter)
 *   - https://cursor.com/docs/reference/plugins  (rule frontmatter field types)
 * On 2026-12-11 the live cursor.com pages answered 308 to another domain, not followed; see
 * integrations/OPEN-REQUIREMENTS.md. An unknown or misspelled field is an error here, so a
 * typo can never ship as a silently ignored setting.
 */

export const CURSOR_DOCS_RETRIEVED = "2026-12-11";
export const CURSOR_DOCS_VIA = "via Context7 /websites/cursor, retrieved 2026-12-11";
export const CURSOR_DOCS = {
  mcp: "https://cursor.com/docs/mcp",
  rules: "https://cursor.com/docs/rules",
  plugins: "https://cursor.com/docs/reference/plugins",
} as const;

const cite = (url: string) => `${url} (${CURSOR_DOCS_VIA})`;

// ---------------------------------------------------------------------------------------
// Documented field sets.

/**
 * mcp: the example structure `{ "mcpServers": { "local-server": { … } } }`. `mcpServers` is
 * the only top-level key the page shows; any other key is refused.
 */
export const CURSOR_MCP_CONFIG_FIELDS: readonly string[] = ["mcpServers"];

/**
 * mcp, "STDIO server configuration" table: `type` (required, e.g. "stdio"), `command`
 * (required), `args` (array), `env`, `envFile`. The page's example omits `type` while the
 * table marks it required; the table is the field reference, so `type` is required here.
 */
export const CURSOR_STDIO_FIELDS: readonly string[] = ["type", "command", "args", "env", "envFile"];

/** mcp, "Config interpolation": "Cursor resolves variables in these fields". */
export const CURSOR_INTERPOLATED_FIELDS: readonly string[] = [
  "command",
  "args",
  "env",
  "url",
  "headers",
];

/** mcp, "Config interpolation": the supported variables besides `${env:NAME}`. */
export const CURSOR_INTERPOLATION_VARIABLES: readonly string[] = [
  "userHome",
  "workspaceFolder",
  "workspaceFolderBasename",
  "pathSeparator",
  "/",
];

/** plugins reference, rule frontmatter: `description` (string), `alwaysApply` (boolean), `globs` (string or array). */
export const CURSOR_RULE_FRONTMATTER_FIELDS: readonly string[] = [
  "description",
  "alwaysApply",
  "globs",
];

/** rules: "Project rules must use the `.mdc` extension." */
export const CURSOR_RULE_EXTENSION = ".mdc";

// ---------------------------------------------------------------------------------------
// Names and the variables the user sets.

export const CURSOR_MCP_SERVER_NAME = "myco-gate";
export const CURSOR_RULE_FILE = "done-requires-verified.mdc";

/** The environment variables Cursor must see; the server reads each through `${env:NAME}`. */
export const CURSOR_ENV = {
  checkout: "MYCO_CHECKOUT",
  evidenceRoot: "MYCO_EVIDENCE_ROOT",
  task: "MYCO_TASK",
  run: "MYCO_RUN",
} as const;

/** `${env:NAME}`, the documented interpolation form. */
export function envRef(name: string): string {
  return `\${env:${name}}`;
}

// ---------------------------------------------------------------------------------------
// Types.

export interface CursorStdioServer {
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  envFile?: string;
}

export interface CursorMcpConfig {
  mcpServers: Record<string, CursorStdioServer>;
}

// ---------------------------------------------------------------------------------------
// Builders. They return values; they never write.

/** The project `mcp.json` object: one `myco-gate` stdio server, every path from `${env:…}`. */
export function buildCursorMcpConfig(): CursorMcpConfig {
  const checkout = envRef(CURSOR_ENV.checkout);
  return {
    mcpServers: {
      [CURSOR_MCP_SERVER_NAME]: {
        type: "stdio",
        command: `${checkout}/node_modules/.bin/tsx`,
        args: [
          `${checkout}/scripts/myco-gate.ts`,
          "mcp",
          "--evidence-root",
          envRef(CURSOR_ENV.evidenceRoot),
          "--task",
          envRef(CURSOR_ENV.task),
          "--run",
          envRef(CURSOR_ENV.run),
        ],
      },
    },
  };
}

const RULE_DESCRIPTION =
  "Before reporting any task as done, call the myco-gate MCP server's myco_gate_check tool; only a verified verdict allows done.";

const RULE_BODY = `# Verify before done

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

/**
 * The rule file text. `alwaysApply: true`: "Always included. Globs and description are
 * ignored." (rules). The description is kept for a human reading the file.
 */
export function buildCursorRule(): string {
  return `---\ndescription: ${RULE_DESCRIPTION}\nalwaysApply: true\n---\n\n${RULE_BODY}`;
}

// ---------------------------------------------------------------------------------------
// Validators. Each returns a list of problems; empty means valid. Anything that is not the
// documented shape is a problem, so malformed, empty and array-wrapped input fail closed.

type Problems = string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ENV_VARIABLE = /^env:[^}\s]+$/;

/** Problems with the `${…}` references in one interpolated string. */
function checkInterpolation(where: string, text: string, problems: Problems): void {
  const refs = [...text.matchAll(/\$\{([^}]*)\}/g)];
  for (const [whole, name = ""] of refs)
    if (!(ENV_VARIABLE.test(name) || CURSOR_INTERPOLATION_VARIABLES.includes(name)))
      problems.push(
        `${where}: "${whole}" is not a documented interpolation variable (\${env:NAME}, ${CURSOR_INTERPOLATION_VARIABLES.map((v) => `\${${v}}`).join(", ")}; ${cite(CURSOR_DOCS.mcp)})`,
      );
  if (text.split("${").length - 1 !== refs.length)
    problems.push(`${where}: unclosed "\${" (${cite(CURSOR_DOCS.mcp)})`);
}

function checkStdioServer(where: string, server: unknown, problems: Problems): void {
  if (!isRecord(server)) {
    problems.push(`${where}: must be an object (${cite(CURSOR_DOCS.mcp)})`);
    return;
  }
  for (const key of Object.keys(server))
    if (!CURSOR_STDIO_FIELDS.includes(key))
      problems.push(
        `${where}: unknown field "${key}" (not in the STDIO field table: ${CURSOR_STDIO_FIELDS.join(", ")}; ${cite(CURSOR_DOCS.mcp)})`,
      );
  if (server.type !== "stdio")
    problems.push(`${where}.type: required, must be "stdio" (${cite(CURSOR_DOCS.mcp)})`);
  if (typeof server.command !== "string" || server.command === "")
    problems.push(`${where}.command: required, a non-empty string (${cite(CURSOR_DOCS.mcp)})`);
  else checkInterpolation(`${where}.command`, server.command, problems);
  if (server.args !== undefined) {
    if (!(Array.isArray(server.args) && server.args.every((a) => typeof a === "string")))
      problems.push(`${where}.args: must be an array of strings (${cite(CURSOR_DOCS.mcp)})`);
    else
      for (const [i, arg] of (server.args as string[]).entries())
        checkInterpolation(`${where}.args[${i}]`, arg, problems);
  }
  if (server.env !== undefined) {
    if (!isRecord(server.env) || !Object.values(server.env).every((v) => typeof v === "string"))
      problems.push(`${where}.env: must map names to strings (${cite(CURSOR_DOCS.mcp)})`);
    else
      for (const [name, value] of Object.entries(server.env))
        checkInterpolation(`${where}.env.${name}`, value as string, problems);
  }
  if (server.envFile !== undefined) {
    if (typeof server.envFile !== "string" || server.envFile === "")
      problems.push(`${where}.envFile: must be a non-empty path (${cite(CURSOR_DOCS.mcp)})`);
    else if (server.envFile.includes("${"))
      problems.push(
        `${where}.envFile: Cursor resolves variables only in ${CURSOR_INTERPOLATED_FIELDS.slice(0, -1).join(", ")} and ${CURSOR_INTERPOLATED_FIELDS.at(-1)} (${cite(CURSOR_DOCS.mcp)})`,
      );
  }
}

/** Validates a project `mcp.json` object holding stdio servers only. */
export function validateCursorMcpConfig(config: unknown): Problems {
  if (!isRecord(config))
    return [`mcp.json: must be an object with "mcpServers" (${cite(CURSOR_DOCS.mcp)})`];
  const problems: Problems = [];
  for (const key of Object.keys(config))
    if (!CURSOR_MCP_CONFIG_FIELDS.includes(key))
      problems.push(
        `mcp.json: unknown field "${key}" (the documented structure is { "mcpServers": { … } }; ${cite(CURSOR_DOCS.mcp)})`,
      );
  const servers = config.mcpServers;
  if (servers === undefined) {
    problems.push(`mcp.json.mcpServers: missing (${cite(CURSOR_DOCS.mcp)})`);
    return problems;
  }
  if (!isRecord(servers)) {
    problems.push(`mcp.json.mcpServers: must be an object of servers (${cite(CURSOR_DOCS.mcp)})`);
    return problems;
  }
  if (Object.keys(servers).length === 0)
    problems.push(`mcp.json.mcpServers: names no server (${cite(CURSOR_DOCS.mcp)})`);
  for (const [name, server] of Object.entries(servers))
    checkStdioServer(`mcpServers.${name}`, server, problems);
  return problems;
}

type Scalar = string | number | boolean | null;
type FrontmatterValue = Scalar | Scalar[];

function unquote(text: string): string | undefined {
  const match = text.match(/^"(.*)"$|^'(.*)'$/);
  return match ? (match[1] ?? match[2] ?? "") : undefined;
}

function scalar(text: string): Scalar {
  const quoted = unquote(text);
  if (quoted !== undefined) return quoted;
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "" || text === "null" || text === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function value(text: string): FrontmatterValue {
  const flow = text.match(/^\[(.*)\]$/);
  if (!flow) return scalar(text);
  const inner = (flow[1] ?? "").trim();
  return inner === "" ? [] : inner.split(",").map((item) => scalar(item.trim()));
}

/** A strict reader for the flat `key: value` frontmatter the docs show. */
function parseFrontmatter(
  block: string,
  problems: Problems,
): Map<string, FrontmatterValue> | undefined {
  const fields = new Map<string, FrontmatterValue>();
  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const match = line.match(/^([A-Za-z_$][\w$-]*):(?:[ \t]+(.*?))?[ \t]*$/);
    if (!match) {
      problems.push(
        `rule: frontmatter line ${i + 1} is not "key: value" (${cite(CURSOR_DOCS.rules)})`,
      );
      return undefined;
    }
    const key = match[1] as string;
    if (fields.has(key)) {
      problems.push(`rule: frontmatter field "${key}" appears twice (${cite(CURSOR_DOCS.rules)})`);
      return undefined;
    }
    let parsed: FrontmatterValue = value(match[2] ?? "");
    if (parsed === null) {
      // A block list: `key:` followed by indented `- item` lines.
      const items: Scalar[] = [];
      while ((lines[i + 1] ?? "").match(/^\s+-\s+/)) {
        i++;
        items.push(scalar((lines[i] ?? "").replace(/^\s+-\s+/, "").trim()));
      }
      if (items.length > 0) parsed = items;
    }
    fields.set(key, parsed);
  }
  return fields;
}

/**
 * Validates a project rule: its file name (`.mdc`) and its frontmatter against the
 * documented fields and types. The body is free text.
 */
export function validateCursorRule(text: unknown, fileName: unknown = CURSOR_RULE_FILE): Problems {
  const problems: Problems = [];
  if (
    typeof fileName !== "string" ||
    !fileName.endsWith(CURSOR_RULE_EXTENSION) ||
    fileName.length <= CURSOR_RULE_EXTENSION.length
  )
    problems.push(
      `rule file "${String(fileName)}": must use the ${CURSOR_RULE_EXTENSION} extension; a plain .md file in .cursor/rules is ignored (${cite(CURSOR_DOCS.rules)})`,
    );
  if (typeof text !== "string") {
    problems.push(`rule: must be the file's text (${cite(CURSOR_DOCS.rules)})`);
    return problems;
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const rest = normalized.startsWith("---\n") ? normalized.slice(4) : undefined;
  const end =
    rest === undefined
      ? -1
      : rest.startsWith("---\n") || rest === "---"
        ? 0
        : rest.indexOf("\n---\n") !== -1
          ? rest.indexOf("\n---\n") + 1
          : rest.endsWith("\n---")
            ? rest.length - 3
            : -1;
  if (rest === undefined || end === -1) {
    problems.push(
      `rule: no frontmatter; a rule needs a --- block with description, globs and alwaysApply (${cite(CURSOR_DOCS.rules)})`,
    );
    return problems;
  }
  const fields = parseFrontmatter(rest.slice(0, end), problems);
  if (!fields) return problems;
  if (fields.size === 0) {
    problems.push(`rule: the frontmatter is empty (${cite(CURSOR_DOCS.rules)})`);
    return problems;
  }
  for (const key of fields.keys())
    if (!CURSOR_RULE_FRONTMATTER_FIELDS.includes(key))
      problems.push(
        `rule: unknown frontmatter field "${key}" (documented: ${CURSOR_RULE_FRONTMATTER_FIELDS.join(", ")}; ${cite(CURSOR_DOCS.plugins)})`,
      );
  if (fields.has("description") && typeof fields.get("description") !== "string")
    problems.push(`rule.description: must be a string (${cite(CURSOR_DOCS.plugins)})`);
  if (fields.has("alwaysApply") && typeof fields.get("alwaysApply") !== "boolean")
    problems.push(`rule.alwaysApply: must be a boolean (${cite(CURSOR_DOCS.plugins)})`);
  if (fields.has("globs")) {
    const globs = fields.get("globs");
    if (
      !(
        typeof globs === "string" ||
        (Array.isArray(globs) && globs.length > 0 && globs.every((g) => typeof g === "string"))
      )
    )
      problems.push(
        `rule.globs: must be a string or an array of strings (${cite(CURSOR_DOCS.plugins)})`,
      );
  }
  return problems;
}

/** What Cursor substitutes for each documented variable. Unknown values stay unresolved. */
export interface CursorVariableContext {
  env: Readonly<Record<string, string | undefined>>;
  userHome?: string;
  workspaceFolder?: string;
  workspaceFolderBasename?: string;
  pathSeparator?: string;
}

/**
 * Replaces each documented `${…}` reference with its value, the way Cursor does at server
 * start. A reference with no value is left as is. Used by the test to resolve the server
 * against this checkout; never by a shipped path.
 */
export function resolveCursorVariables(text: string, context: CursorVariableContext): string {
  return text.replace(/\$\{([^}]*)\}/g, (whole, name: string) => {
    if (ENV_VARIABLE.test(name)) return context.env[name.slice(4)] ?? whole;
    if (name === "/" || name === "pathSeparator") return context.pathSeparator ?? whole;
    if (name === "userHome" || name === "workspaceFolder" || name === "workspaceFolderBasename")
      return context[name] ?? whole;
    return whole;
  });
}
