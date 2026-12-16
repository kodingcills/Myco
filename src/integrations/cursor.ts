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
 * Each builder has a strict validator that enforces rules quoted from Cursor's docs,
 * via Context7 /websites/cursor, retrieved 2026-12-11:
 *   - https://cursor.com/docs/mcp                (stdio fields, remote servers, example
 *                                                 structure, interpolation)
 *   - https://cursor.com/docs/rules              (.cursor/rules, .mdc extension, frontmatter)
 *   - https://cursor.com/docs/reference/plugins  (rule frontmatter field types)
 *   - https://cursor.com/docs/sdk/typescript     (McpServerConfig: `type` optional)
 * On 2026-12-11 the live cursor.com pages answered 308 to another domain, not followed; see
 * integrations/OPEN-REQUIREMENTS.md. An unknown or misspelled field on a command (STDIO)
 * server is an error here, so a typo can never ship as a silently ignored setting. A remote
 * (`url`) server has only the fields the quoted sources cover checked; its other fields are
 * accepted unchecked.
 *
 * Three checks are not Cursor rules, and their messages say so:
 *   - the `myco-gate` entry (MYCO_REQUIREMENT): a config must hold exactly one, equal to the
 *     builder's; other servers, command or remote, are allowed and checked as such;
 *   - refusing a server with both `command` and `url` (MYCO_BOTH_COMMAND_AND_URL_RULING):
 *     the quoted sources do not say whether one entry may hold both, so the validator refuses it;
 *   - the frontmatter reader accepts only the YAML subset documented at `parseFrontmatter`,
 *     and refuses any frontmatter it cannot read with certainty instead of guessing.
 */

export const CURSOR_DOCS_RETRIEVED = "2026-12-11";
export const CURSOR_DOCS_VIA = "via Context7 /websites/cursor, retrieved 2026-12-11";
export const CURSOR_DOCS = {
  mcp: "https://cursor.com/docs/mcp",
  rules: "https://cursor.com/docs/rules",
  plugins: "https://cursor.com/docs/reference/plugins",
  sdk: "https://cursor.com/docs/sdk/typescript",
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
 * mcp, "STDIO server configuration" table: `type` (marked required, e.g. "stdio"), `command`
 * (required), `args` (array), `env`, `envFile`. The page's own STDIO example omits `type`, and
 * the SDK's McpServerConfig marks it optional, so (coordinator ruling 2026-12-11) `type` is
 * optional here, and must be "stdio" when present. `myco-gate` still carries it, as built.
 * The SDK's `cwd` row is not an mcp.json field, so it stays refused.
 */
export const CURSOR_STDIO_FIELDS: readonly string[] = ["type", "command", "args", "env", "envFile"];

/**
 * mcp, "Configure a remote MCP server over HTTP or SSE": a server with `url` ("required for
 * remote MCP") and `headers`, or with static OAuth credentials in `auth` ("Add the auth object
 * to remote server entries that use url."). sdk, McpServerConfig HTTP/SSE variant: `type`
 * ("http" | "sse", optional). Fields beyond these are accepted on a remote server unchecked.
 */
export const CURSOR_REMOTE_TYPES: readonly string[] = ["http", "sse"];

/**
 * mcp, "Config interpolation": "Cursor resolves variables in these fields". The STDIO table's
 * own `envFile` example is `"${workspaceFolder}/.env"`, so `envFile` is checked as well, and
 * the static OAuth section says "`auth` values support the same interpolation as other fields",
 * so string values inside `auth` are checked as well.
 */
export const CURSOR_INTERPOLATED_FIELDS: readonly string[] = [
  "command",
  "args",
  "env",
  "url",
  "headers",
];

/** The source of the `myco-gate` entry checks, which are Myco's requirement, not Cursor's. */
export const MYCO_REQUIREMENT =
  "Myco requirement, not a Cursor rule: coordinator ruling 2026-12-11 on PR #1275";

/** The source of refusing a server with both `command` and `url`, which is Myco's ruling, not Cursor's. */
export const MYCO_BOTH_COMMAND_AND_URL_RULING =
  "Myco ruling, not a Cursor rule: coordinator ruling 2026-12-11 on PR #1275, round 3 ruling 1";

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

// The description and the body are the Claude Code skill's
// (integrations/claude-code/skills/verify-before-done/SKILL.md); a test pins them equal.
const RULE_DESCRIPTION =
  "Use before reporting any task as done, finished or complete. You may not report done without a verified verdict from the myco-gate MCP server's myco_gate_check tool.";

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

/** `type` is optional (sdk, McpServerConfig); when present it must be one of `allowed`. */
function checkType(
  where: string,
  server: Record<string, unknown>,
  allowed: readonly string[],
  kind: string,
  problems: Problems,
): void {
  if (server.type !== undefined && !allowed.includes(server.type as string))
    problems.push(
      `${where}.type: on a ${kind} server, if present, must be ${allowed.map((t) => `"${t}"`).join(" or ")} (${cite(CURSOR_DOCS.mcp)}; ${cite(CURSOR_DOCS.sdk)})`,
    );
}

/**
 * One server: a command (STDIO) server has `command` and no `url`; a remote server has `url`
 * and no `command`. A server with both (Myco ruling, not a Cursor rule), or with neither
 * (quoted rules require `command` or `url`), is refused.
 */
function checkServer(where: string, server: unknown, problems: Problems): void {
  if (!isRecord(server)) {
    problems.push(`${where}: must be an object (${cite(CURSOR_DOCS.mcp)})`);
    return;
  }
  const hasCommand = server.command !== undefined;
  const hasUrl = server.url !== undefined;
  if (hasCommand && hasUrl)
    problems.push(
      `${where}: has both "command" and "url"; refusing rather than guessing whether it is a command (STDIO) server or a remote server (${MYCO_BOTH_COMMAND_AND_URL_RULING})`,
    );
  else if (!(hasCommand || hasUrl))
    problems.push(
      `${where}: has neither "command" nor "url"; a command (STDIO) server needs "command", a remote server needs "url" (${cite(CURSOR_DOCS.mcp)})`,
    );
  else if (hasUrl) checkRemoteServer(where, server, problems);
  else checkStdioServer(where, server, problems);
}

/** Checks `${…}` interpolation on any string (including arrays and nested objects) inside `auth`. */
function checkAuthInterpolation(where: string, value: unknown, problems: Problems): void {
  if (typeof value === "string") checkInterpolation(where, value, problems);
  else if (Array.isArray(value))
    for (const [i, item] of value.entries())
      checkAuthInterpolation(`${where}[${i}]`, item, problems);
  else if (isRecord(value))
    for (const [key, entry] of Object.entries(value))
      checkAuthInterpolation(`${where}.${key}`, entry, problems);
}

/**
 * A remote server: `url` a non-empty string, `headers` (if present) names to strings, `auth`
 * (if present) an object, `type` (if present) "http" or "sse"; `${…}` checked in `url`,
 * `headers` values, and string values inside `auth`. Its other fields are accepted unchecked.
 */
function checkRemoteServer(
  where: string,
  server: Record<string, unknown>,
  problems: Problems,
): void {
  checkType(where, server, CURSOR_REMOTE_TYPES, "remote", problems);
  if (typeof server.url !== "string" || server.url === "")
    problems.push(
      `${where}.url: required for a remote server, a non-empty string (${cite(CURSOR_DOCS.mcp)})`,
    );
  else checkInterpolation(`${where}.url`, server.url, problems);
  if (server.headers !== undefined) {
    if (
      !isRecord(server.headers) ||
      !Object.values(server.headers).every((v) => typeof v === "string")
    )
      problems.push(`${where}.headers: must map names to strings (${cite(CURSOR_DOCS.mcp)})`);
    else
      for (const [name, value] of Object.entries(server.headers))
        checkInterpolation(`${where}.headers.${name}`, value as string, problems);
  }
  if (server.auth !== undefined) {
    if (!isRecord(server.auth))
      problems.push(`${where}.auth: must be an object (${cite(CURSOR_DOCS.mcp)})`);
    else checkAuthInterpolation(`${where}.auth`, server.auth, problems);
  }
}

function checkStdioServer(
  where: string,
  server: Record<string, unknown>,
  problems: Problems,
): void {
  for (const key of Object.keys(server))
    if (!CURSOR_STDIO_FIELDS.includes(key))
      problems.push(
        `${where}: unknown field "${key}" (not in the STDIO field table: ${CURSOR_STDIO_FIELDS.join(", ")}; ${cite(CURSOR_DOCS.mcp)})`,
      );
  checkType(where, server, ["stdio"], "command (STDIO)", problems);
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
    // The STDIO table's envFile examples are ".env" and "${workspaceFolder}/.env".
    else checkInterpolation(`${where}.envFile`, server.envFile, problems);
  }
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

/** A server name that reads as `myco-gate` once case and punctuation are dropped. */
const looksLikeMycoGate = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]/g, "") === "mycogate";

/**
 * The `myco-gate` entry (MYCO_REQUIREMENT): exactly one, under that exact name, equal field for
 * field to the entry `buildCursorMcpConfig()` returns, so it starts the real gate for the task
 * and run the user set.
 */
function checkMycoGate(servers: Record<string, unknown>, problems: Problems): void {
  for (const name of Object.keys(servers))
    if (name !== CURSOR_MCP_SERVER_NAME && looksLikeMycoGate(name))
      problems.push(
        `mcpServers.${name}: reads as "${CURSOR_MCP_SERVER_NAME}" but is not that exact name; the config must hold exactly one ${CURSOR_MCP_SERVER_NAME} entry (${MYCO_REQUIREMENT})`,
      );
  if (!Object.hasOwn(servers, CURSOR_MCP_SERVER_NAME)) {
    problems.push(
      `mcp.json.mcpServers: no "${CURSOR_MCP_SERVER_NAME}" server; add the entry buildCursorMcpConfig() returns (${MYCO_REQUIREMENT})`,
    );
    return;
  }
  const server = servers[CURSOR_MCP_SERVER_NAME];
  if (!isRecord(server)) return; // checkServer has reported it.
  const expected = buildCursorMcpConfig().mcpServers[CURSOR_MCP_SERVER_NAME] as unknown as Record<
    string,
    unknown
  >;
  for (const key of new Set([...Object.keys(expected), ...Object.keys(server)]))
    if (canonical(server[key]) !== canonical(expected[key]))
      problems.push(
        `mcpServers.${CURSOR_MCP_SERVER_NAME}.${key}: must be ${key in expected ? JSON.stringify(expected[key]) : "absent"}, as in the entry buildCursorMcpConfig() returns (${MYCO_REQUIREMENT})`,
      );
}

/**
 * Validates a project `mcp.json` object. Every server is checked as a command (STDIO) or a
 * remote server, and the config must hold the one `myco-gate` entry; other servers are allowed
 * beside it.
 */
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
  for (const [name, server] of Object.entries(servers))
    checkServer(`mcpServers.${name}`, server, problems);
  checkMycoGate(servers, problems);
  return problems;
}

type Scalar = string | number | boolean | null;
type FrontmatterValue = Scalar | Scalar[];

/** The text every frontmatter syntax refusal carries. */
export const FRONTMATTER_SUBSET =
  "is outside the YAML subset this reader accepts (see parseFrontmatter in src/integrations/cursor.ts), so the frontmatter is refused rather than guessed";

class FrontmatterSyntax extends Error {}

/**
 * Plain words a YAML reader may type as a boolean, null or float, which this reader does not
 * type: yes, no, on, off, y and n are booleans in YAML 1.1 and strings in YAML 1.2; True, NULL,
 * .inf and the like are typed so by both. Refused rather than read as strings.
 */
const AMBIGUOUS_PLAIN =
  /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|True|TRUE|False|FALSE|Null|NULL|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/** Characters a plain value may not start with (YAML indicators). */
const PLAIN_FORBIDDEN_FIRST = "[]{},#&*!|>'\"%@`";

const isBlank = (ch: string | undefined) => ch === " " || ch === "\t";

/** Types a plain scalar: true, false, null, ~ and plain decimals; anything ambiguous is refused. */
function plainScalar(text: string): Scalar {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (AMBIGUOUS_PLAIN.test(text))
    throw new FrontmatterSyntax(
      `plain "${text}" may be a boolean, null or float to a YAML reader, and this reader does not type it; quote it, or write true, false or null`,
    );
  if (/^[-+]?\.?\d/.test(text)) {
    if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
    // No YAML version reads a value with a blank inside as a number; only a YAML 1.1 timestamp
    // (it starts with a date, which Psych also accepts with a leading sign) can hold one. So
    // "3 rules for done" is a string.
    if (/[ \t]/.test(text) && !/^[-+]?\d{4}-\d\d?-\d\d?/.test(text)) return text;
    throw new FrontmatterSyntax(
      `plain "${text}" starts like a number but is not a plain decimal; quote it`,
    );
  }
  return text;
}

function checkPlainStart(text: string): void {
  const first = text[0] ?? "";
  if (PLAIN_FORBIDDEN_FIRST.includes(first))
    throw new FrontmatterSyntax(`a plain value may not start with "${first}"; quote the value`);
  if ("-?:".includes(first) && (text.length === 1 || isBlank(text[1])))
    throw new FrontmatterSyntax(`a plain value may not start with "${first} "; quote the value`);
}

/** A quoted scalar starting at `text[0]`; returns its value and the text after the closing quote. */
function quoted(text: string): { value: string; rest: string } {
  const quote = text[0];
  let out = "";
  for (let i = 1; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote === "'") {
      if (ch !== "'") out += ch;
      else if (text[i + 1] === "'") {
        out += "'";
        i++;
      } else return { value: out, rest: text.slice(i + 1) };
    } else if (ch === "\\") {
      const escaped = { '"': '"', "\\": "\\", "/": "/", n: "\n", t: "\t" }[text[i + 1] ?? ""];
      if (escaped === undefined)
        throw new FrontmatterSyntax(
          `unsupported escape "\\${text[i + 1] ?? ""}" in a quoted value`,
        );
      out += escaped;
      i++;
    } else if (ch === '"') return { value: out, rest: text.slice(i + 1) };
    else out += ch;
  }
  throw new FrontmatterSyntax(`unterminated ${quote} quote`);
}

/** After a quoted value or a flow list, only blanks and a ` # comment` may follow. */
function checkTrailing(rest: string, what: string): void {
  if (!/^(?:[ \t]*|[ \t]+#.*)$/.test(rest))
    throw new FrontmatterSyntax(`text after the ${what}: "${rest.trim()}"`);
}

/** A plain value outside a flow list: no ": " inside; a " #" starts a comment. */
function plainBlock(text: string): Scalar {
  checkPlainStart(text);
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ":" && (i + 1 === text.length || isBlank(text[i + 1])))
      throw new FrontmatterSyntax(`": " or a trailing ":" inside a plain value; quote the value`);
    if (text[i] === "#" && isBlank(text[i - 1])) {
      end = i;
      break;
    }
  }
  return plainScalar(text.slice(0, end).trim());
}

/** A flow list `[a, "b", 'c']` of scalars, closed on the same line, without a trailing comma. */
function flowList(text: string): Scalar[] {
  const items: Scalar[] = [];
  let i = 1;
  const skip = () => {
    while (isBlank(text[i])) i++;
  };
  skip();
  if (text[i] === "]") {
    checkTrailing(text.slice(i + 1), "closing ]");
    return items;
  }
  for (;;) {
    skip();
    const ch = text[i];
    if (ch === undefined) throw new FrontmatterSyntax("a flow list with no closing ]");
    if (ch === '"' || ch === "'") {
      const { value, rest } = quoted(text.slice(i));
      items.push(value);
      i = text.length - rest.length;
    } else {
      let j = i;
      while (j < text.length && text[j] !== "," && text[j] !== "]") {
        const c = text[j];
        if (c === "[" || c === "{" || c === "}")
          throw new FrontmatterSyntax(`"${c}" inside a flow list; only scalars are supported`);
        if (c === ":" && (j + 1 === text.length || /[ \t,\]]/.test(text[j + 1] ?? "")))
          throw new FrontmatterSyntax(`": " inside a flow list item; quote the item`);
        if (c === "#" && isBlank(text[j - 1]))
          throw new FrontmatterSyntax("a comment inside a flow list");
        j++;
      }
      const item = text.slice(i, j).trim();
      if (item === "") throw new FrontmatterSyntax("an empty flow list item");
      checkPlainStart(item);
      items.push(plainScalar(item));
      i = j;
    }
    skip();
    if (text[i] === "]") {
      checkTrailing(text.slice(i + 1), "closing ]");
      return items;
    }
    if (text[i] !== ",") throw new FrontmatterSyntax("a flow list with no closing ]");
    i++;
    skip();
    if (text[i] === "]") throw new FrontmatterSyntax("a trailing comma in a flow list");
  }
}

/** One value: a quoted scalar, a flow list, or a plain scalar. Empty is null. */
function frontmatterValue(text: string, allowList: boolean): FrontmatterValue {
  if (text === "" || text.startsWith("#")) return null;
  if (text[0] === '"' || text[0] === "'") {
    const { value, rest } = quoted(text);
    checkTrailing(rest, "closing quote");
    return value;
  }
  if (text[0] === "[") {
    if (!allowList) throw new FrontmatterSyntax("a list inside a list; only scalars are supported");
    return flowList(text);
  }
  return plainBlock(text);
}

const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const ITEM_LINE = /^( *)-(?:[ \t]+(.*))?$/;
const SKIPPED_LINE = /^[ \t]*(?:#.*)?$/;

/**
 * A strict reader for a documented subset of YAML, enough for the frontmatter the docs show.
 * It accepts, and nothing else:
 *   - blank lines, and comment lines starting with `#`;
 *   - `key: value` at column 0, the key matching [A-Za-z_][A-Za-z0-9_-]*, unique, with one or
 *     more blanks after the colon, or `key:` alone;
 *   - a value that is: a double-quoted string (escapes \" \\ \/ \n \t only); a single-quoted
 *     string ('' for a quote); a flow list `[…]` of such scalars on one line, with no trailing
 *     comma; or a plain scalar that does not start with an indicator ([ ] { } , # & * ! | > ' " % @ `,
 *     or "- ", "? ", ": "), holds no ": " and does not end in ":";
 *   - after `key:` alone, a block list of `- scalar` lines, all at the same indent of spaces;
 *   - a trailing ` # comment` after any value.
 * Plain scalars are typed as YAML 1.2 core does for true, false, null, ~ and plain decimals.
 * A plain word that a YAML reader may type as a boolean, null or float (yes and on in YAML
 * 1.1; True, NULL, .inf in both 1.1 and 1.2) is refused, since this reader does not type it.
 * A plain value that starts like a number but is not a plain decimal is refused when it has no
 * blank inside (0x1F, 1e3, 2026-12-11) or starts with a date (a possible YAML 1.1 or Psych
 * timestamp, such as 2026-12-11 10:00:00 or -2026-12-11 10:00:00); with a blank inside
 * otherwise it is a string in every YAML version ("3 rules for done").
 */
function parseFrontmatter(
  block: string,
  problems: Problems,
): Map<string, FrontmatterValue> | undefined {
  const fields = new Map<string, FrontmatterValue>();
  const lines = block.split("\n");
  const refuse = (index: number, reason: string) => {
    problems.push(`rule: frontmatter line ${index + 1} ${FRONTMATTER_SUBSET}: ${reason}`);
    return undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (SKIPPED_LINE.test(line)) continue;
    const match = line.match(KEY_LINE);
    if (!match)
      return refuse(
        i,
        ITEM_LINE.test(line)
          ? "a list item that does not follow a `key:` line"
          : 'not a "key: value" line',
      );
    const key = match[1] as string;
    if (fields.has(key)) {
      problems.push(`rule: frontmatter field "${key}" appears twice (${cite(CURSOR_DOCS.rules)})`);
      return undefined;
    }
    const raw = (match[2] ?? "").replace(/[ \t]+$/, "");
    let parsed: FrontmatterValue;
    try {
      parsed = frontmatterValue(raw, true);
    } catch (error) {
      if (error instanceof FrontmatterSyntax) return refuse(i, error.message);
      throw error;
    }
    if (parsed === null) {
      // A block list: `key:` followed by `- item` lines at one indent.
      const items: Scalar[] = [];
      let indent: string | undefined;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? "";
        if (SKIPPED_LINE.test(next)) continue;
        const item = next.match(ITEM_LINE);
        if (!item) break;
        if (indent !== undefined && item[1] !== indent)
          return refuse(j, "list items at different indents");
        indent = item[1];
        try {
          const itemValue = frontmatterValue((item[2] ?? "").replace(/[ \t]+$/, ""), false);
          items.push(itemValue as Scalar);
        } catch (error) {
          if (error instanceof FrontmatterSyntax) return refuse(j, error.message);
          throw error;
        }
        i = j;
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
  const baseName = typeof fileName === "string" ? (fileName.split(/[\\/]/).pop() ?? "") : "";
  // A file named exactly ".mdc" is a dotfile with no extension (Node's extname(".mdc") is ""),
  // so it does not "use the .mdc extension".
  if (
    typeof fileName !== "string" ||
    !baseName.endsWith(CURSOR_RULE_EXTENSION) ||
    baseName.length <= CURSOR_RULE_EXTENSION.length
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
    // plugins reference: `globs` (string or array). An empty array is an array; each element
    // is a glob, so it must be a string.
    const globs = fields.get("globs");
    if (
      !(
        typeof globs === "string" ||
        (Array.isArray(globs) && globs.every((g) => typeof g === "string"))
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
 * Replaces each documented `${…}` reference with its value from `context`. A reference with no
 * value in `context` is left as is; what Cursor itself does with an unset variable is not in
 * the quoted sources (integrations/OPEN-REQUIREMENTS.md). Used by the test to resolve the
 * server against this checkout; never by a shipped path.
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
