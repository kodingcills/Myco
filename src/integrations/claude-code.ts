/**
 * Claude Code integration for the verify-before-done gate (#669, slice 1).
 *
 * Typed builders that RETURN the three objects the `verify-before-done` Claude Code plugin needs:
 * the marketplace manifest (`.claude-plugin/marketplace.json`), the plugin manifest
 * (`.claude-plugin/plugin.json`) and the plugin's MCP server entry for the `myco-gate`
 * stdio server. Nothing here writes a file: the wiring files are generated from these
 * builders in a later slice (see `integrations/claude-code/README.md`).
 *
 * Every user-specific value (the Myco checkout, the evidence root, the task and the run)
 * comes from the plugin's `userConfig` through `${user_config.KEY}` substitution, which the
 * docs allow in an MCP server's `command`, `args` and `env`. Nothing user-specific is
 * hardcoded.
 *
 * Each builder has a validator that checks the object against the documented field set and
 * refuses an unknown or misspelled field. The field sets are copied from the official docs,
 * fetched 2026-12-09:
 *   - plugin manifest, `userConfig`, substitution: https://code.claude.com/docs/en/plugins-reference
 *   - marketplace manifest and plugin entries:      https://code.claude.com/docs/en/plugin-marketplaces
 *                                                   https://code.claude.com/docs/en/plugins/marketplace-reference
 *   - MCP server entries:                           https://code.claude.com/docs/en/mcp
 *   - skills:                                       https://code.claude.com/docs/en/skills
 *
 * The validators are deliberately stricter than Claude Code itself (which strips an unknown
 * top-level plugin key with a warning): a misspelled field here is an error, so a typo can
 * never ship as a silently ignored setting.
 */

/** Where these field sets come from, for error messages and tests. */
export const DOCS_FETCHED = "2026-12-09";
export const DOCS = {
  plugin: "https://code.claude.com/docs/en/plugins-reference",
  marketplace: "https://code.claude.com/docs/en/plugins/marketplace-reference",
  mcp: "https://code.claude.com/docs/en/mcp",
  skills: "https://code.claude.com/docs/en/skills",
} as const;

// ---------------------------------------------------------------------------------------
// Documented field sets (fetched 2026-12-09).

/** plugins-reference: top-level `plugin.json` keys. Only `name` is required. */
export const PLUGIN_FIELDS: readonly string[] = [
  "$schema",
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "metadata",
  "icon",
  "documentationUrl",
  "supportUrl",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
  "defaultEnabled",
  "engines",
  "dependencies",
  "network",
  "userConfig",
  "types",
  "channels",
  "skills",
  "commands",
  "agents",
  "hooks",
  "mcpServers",
  "lspServers",
  "outputStyles",
  "workflows",
  "experimental",
];

/** plugins-reference: `author` (`name` required). The marketplace `owner` has the same keys. */
export const AUTHOR_FIELDS: readonly string[] = ["name", "email", "url"];

/** plugins-reference: one `userConfig` option. "Each option is strict; an unknown key is an error." */
export const USER_CONFIG_OPTION_FIELDS: readonly string[] = [
  "type",
  "title",
  "description",
  "required",
  "default",
  "options",
  "multiple",
  "sensitive",
  "min",
  "max",
];
export const USER_CONFIG_TYPES: readonly string[] = [
  "string",
  "number",
  "boolean",
  "directory",
  "file",
];

/** marketplace-reference: top-level `marketplace.json` keys. */
export const MARKETPLACE_FIELDS: readonly string[] = [
  "$schema",
  "name",
  "owner",
  "plugins",
  "description",
  "version",
  "metadata",
  "forceRemoveDeletedPlugins",
  "allowCrossMarketplaceDependenciesOn",
  "renames",
];
export const MARKETPLACE_METADATA_FIELDS: readonly string[] = [
  "description",
  "version",
  "pluginRoot",
];

/**
 * marketplace-reference: a `plugins[]` entry. Its own keys plus every `plugin.json` key
 * except the directory-listing fields (`icon`, `documentationUrl`, `supportUrl`,
 * `privacyPolicyUrl`, `termsOfServiceUrl`).
 */
const DIRECTORY_LISTING_FIELDS = new Set([
  "icon",
  "documentationUrl",
  "supportUrl",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
]);
export const MARKETPLACE_ENTRY_FIELDS: readonly string[] = [
  ...new Set([
    "name",
    "source",
    "description",
    "version",
    "category",
    "tags",
    "strict",
    "relevance",
    "dependencies",
    "engines",
    "defaultEnabled",
    "displayName",
    "metadata",
    "headers",
    "headersHelper",
    ...PLUGIN_FIELDS.filter((field) => !DIRECTORY_LISTING_FIELDS.has(field)),
  ]),
];

/**
 * mcp: the keys of a stdio server entry. The page documents `type`, `command`, `args` and
 * `env` for stdio, plus `timeout` and `alwaysLoad` for any server; `url`, `headers`,
 * `headersHelper` and `oauth` belong to remote transports and are refused on a stdio entry.
 * `cwd` is not documented on the page and is refused.
 */
export const MCP_STDIO_FIELDS: readonly string[] = [
  "type",
  "command",
  "args",
  "env",
  "timeout",
  "alwaysLoad",
];

// ---------------------------------------------------------------------------------------
// Names and the userConfig of the verify-before-done plugin.
//
// The plugin is named after #669 ("verify-before-done plugin"), not after the `myco verify`
// CLI: the hyphenated form is the basename of that operator-only entry script, and spec #589
// §3.1 keeps every agent-facing source file from naming it or the verify module's directory
// (the `myco verify` doc under `docs/gate/`, pinned by the verify surface test). This plugin is
// agent-facing and starts only the gate (`scripts/myco-gate.ts`), never `myco verify`.

export const MARKETPLACE_NAME = "myco";
export const PLUGIN_NAME = "verify-before-done";
export const MCP_SERVER_NAME = "myco-gate";
/** The plugin root, relative to the marketplace root: the marketplace and the plugin share `integrations/claude-code/`. */
export const PLUGIN_SOURCE = "./";

/**
 * The plugin's `userConfig` keys. Claude Code asks for these at install; the MCP entry reads
 * them through `${user_config.KEY}`.
 */
export const USER_CONFIG_KEYS = {
  checkout: "myco_checkout",
  evidenceRoot: "evidence_root",
  task: "task",
  run: "run",
} as const;

/** `${user_config.KEY}`, the documented substitution form. */
export function userConfigRef(key: string): string {
  return `\${user_config.${key}}`;
}

// ---------------------------------------------------------------------------------------
// Types.

export interface Person {
  name: string;
  email?: string;
  url?: string;
}

export interface UserConfigOption {
  type: "string" | "number" | "boolean" | "directory" | "file";
  title: string;
  description: string;
  required?: boolean;
  default?: string | number | boolean | string[];
  sensitive?: boolean;
}

export interface McpStdioServer {
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  timeout?: number;
  alwaysLoad?: boolean;
}

export interface PluginManifest {
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  author?: Person;
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  userConfig?: Record<string, UserConfigOption>;
  skills?: string | string[];
  mcpServers?: Record<string, McpStdioServer>;
}

export interface MarketplaceEntry {
  name: string;
  source: string;
  description?: string;
  version?: string;
  category?: string;
  tags?: string[];
  strict?: boolean;
}

export interface MarketplaceManifest {
  name: string;
  owner: Person;
  description?: string;
  version?: string;
  plugins: MarketplaceEntry[];
}

// ---------------------------------------------------------------------------------------
// Builders. They return objects; they never write.

const DESCRIPTION =
  "Verify before done: the agent may not report a task done until Myco's gate returns verified for it.";
const REPOSITORY = "https://github.com/kodingcills/Myco";
const VERSION = "0.1.0";
const OWNER: Person = { name: "kodingcills" };

/** The `myco-gate` stdio server entry. Every path, the task and the run come from `userConfig`. */
export function buildMcpServerEntry(): McpStdioServer {
  const checkout = userConfigRef(USER_CONFIG_KEYS.checkout);
  return {
    type: "stdio",
    command: `${checkout}/node_modules/.bin/tsx`,
    args: [
      `${checkout}/scripts/myco-gate.ts`,
      "mcp",
      "--evidence-root",
      userConfigRef(USER_CONFIG_KEYS.evidenceRoot),
      "--task",
      userConfigRef(USER_CONFIG_KEYS.task),
      "--run",
      userConfigRef(USER_CONFIG_KEYS.run),
    ],
  };
}

/** The `verify-before-done` plugin manifest, with the MCP server entry inline under `mcpServers`. */
export function buildPluginManifest(): PluginManifest {
  return {
    name: PLUGIN_NAME,
    version: VERSION,
    description: DESCRIPTION,
    author: { ...OWNER },
    repository: REPOSITORY,
    license: "Apache-2.0",
    keywords: ["verification", "mcp", "gate"],
    userConfig: {
      [USER_CONFIG_KEYS.checkout]: {
        type: "directory",
        title: "Myco checkout",
        description:
          "Your clone of the Myco repository, with dependencies installed (pnpm install). The gate is started from it.",
        required: true,
      },
      [USER_CONFIG_KEYS.evidenceRoot]: {
        type: "directory",
        title: "Evidence root",
        description:
          "Directory the gate reads persisted state from: <evidence root>/<run>/<task state file>.",
        required: true,
      },
      [USER_CONFIG_KEYS.task]: {
        type: "string",
        title: "Task id",
        description: "The one task this gate serves (for example df-s01).",
        required: true,
      },
      [USER_CONFIG_KEYS.run]: {
        type: "string",
        title: "Run id",
        description: "The one run this gate serves. Any other task or run is ASSIGNMENT_MISMATCH.",
        required: true,
      },
    },
    mcpServers: { [MCP_SERVER_NAME]: buildMcpServerEntry() },
  };
}

/** The marketplace manifest: one plugin, `verify-before-done`, rooted next to the manifest. */
export function buildMarketplaceManifest(): MarketplaceManifest {
  return {
    name: MARKETPLACE_NAME,
    owner: { ...OWNER },
    description: "Myco's Claude Code plugins.",
    version: VERSION,
    plugins: [
      {
        name: PLUGIN_NAME,
        source: PLUGIN_SOURCE,
        description: DESCRIPTION,
        version: VERSION,
        category: "verification",
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------
// Validators. Each returns a list of problems; empty means valid.

type Problems = string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(
  where: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
  source: string,
  problems: Problems,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      problems.push(
        `${where}: unknown field "${key}" (not in the documented field list, ${source}, fetched ${DOCS_FETCHED})`,
      );
  }
}

function needString(where: string, value: unknown, problems: Problems): void {
  if (typeof value !== "string" || value === "")
    problems.push(`${where}: must be a non-empty string`);
}

function optString(where: string, value: unknown, problems: Problems): void {
  if (value !== undefined && typeof value !== "string") problems.push(`${where}: must be a string`);
}

function optStringArray(where: string, value: unknown, problems: Problems): void {
  if (value !== undefined && !(Array.isArray(value) && value.every((v) => typeof v === "string")))
    problems.push(`${where}: must be an array of strings`);
}

function checkPerson(where: string, value: unknown, source: string, problems: Problems): void {
  if (!isRecord(value)) {
    problems.push(`${where}: must be an object`);
    return;
  }
  unknownKeys(where, value, AUTHOR_FIELDS, source, problems);
  needString(`${where}.name`, value.name, problems);
  optString(`${where}.email`, value.email, problems);
  optString(`${where}.url`, value.url, problems);
}

/** plugins-reference: kebab-case, no spaces, `@`, `:` or path separators. */
const PLUGIN_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** plugins-reference: reserved plugin name prefixes and exact names (errors). */
const RESERVED_PLUGIN_PREFIXES = ["claude-", "anthropic-", "anthropics-", "cc-plugin-"];
const RESERVED_PLUGIN_NAMES = ["claude", "anthropic", "anthropics", "claude-code", "claude-mods"];
/** marketplace-reference: letters, digits, `.`, `_`, `-`; starts with a letter or digit; no `..`. */
const MARKETPLACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** plugins-reference: userConfig keys are letters, digits and underscores, not starting with a digit. */
const USER_CONFIG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkPluginName(where: string, name: unknown, problems: Problems): void {
  if (typeof name !== "string" || !PLUGIN_NAME_RE.test(name)) {
    problems.push(`${where}: must be kebab-case (${DOCS.plugin})`);
    return;
  }
  if (
    RESERVED_PLUGIN_NAMES.includes(name) ||
    RESERVED_PLUGIN_PREFIXES.some((prefix) => name.startsWith(prefix))
  )
    problems.push(`${where}: "${name}" is a reserved plugin name (${DOCS.plugin})`);
}

/** Validates a stdio MCP server entry against the documented field set. */
export function validateMcpServerEntry(entry: unknown, where = "mcpServer"): Problems {
  const problems: Problems = [];
  if (!isRecord(entry)) return [`${where}: must be an object`];
  unknownKeys(where, entry, MCP_STDIO_FIELDS, DOCS.mcp, problems);
  if (entry.type !== "stdio") problems.push(`${where}.type: must be "stdio"`);
  needString(`${where}.command`, entry.command, problems);
  if (!(Array.isArray(entry.args) && entry.args.every((a) => typeof a === "string")))
    problems.push(`${where}.args: must be an array of strings`);
  if (entry.env !== undefined) {
    if (!isRecord(entry.env) || !Object.values(entry.env).every((v) => typeof v === "string"))
      problems.push(`${where}.env: must map names to strings`);
  }
  if (entry.timeout !== undefined && !(typeof entry.timeout === "number" && entry.timeout > 0))
    problems.push(`${where}.timeout: must be a positive number of milliseconds`);
  if (entry.alwaysLoad !== undefined && typeof entry.alwaysLoad !== "boolean")
    problems.push(`${where}.alwaysLoad: must be a boolean`);
  return problems;
}

function checkUserConfig(where: string, value: unknown, problems: Problems): void {
  if (!isRecord(value)) {
    problems.push(`${where}: must be an object`);
    return;
  }
  for (const [key, option] of Object.entries(value)) {
    const at = `${where}.${key}`;
    if (!USER_CONFIG_KEY_RE.test(key))
      problems.push(
        `${at}: key must be letters, digits and underscores, not starting with a digit`,
      );
    if (!isRecord(option)) {
      problems.push(`${at}: must be an object`);
      continue;
    }
    unknownKeys(at, option, USER_CONFIG_OPTION_FIELDS, DOCS.plugin, problems);
    if (typeof option.type !== "string" || !USER_CONFIG_TYPES.includes(option.type))
      problems.push(`${at}.type: must be one of ${USER_CONFIG_TYPES.join(", ")}`);
    needString(`${at}.title`, option.title, problems);
    needString(`${at}.description`, option.description, problems);
    for (const flag of ["required", "sensitive", "multiple"] as const)
      if (option[flag] !== undefined && typeof option[flag] !== "boolean")
        problems.push(`${at}.${flag}: must be a boolean`);
  }
}

/** `${user_config.KEY}` references in a string. */
function userConfigRefs(text: string): string[] {
  return [...text.matchAll(/\$\{user_config\.([^}]*)\}/g)].map((match) => match[1] ?? "");
}

/** Validates a `plugin.json` object against the documented field set. */
export function validatePluginManifest(manifest: unknown): Problems {
  const problems: Problems = [];
  if (!isRecord(manifest)) return ["plugin: must be an object"];
  unknownKeys("plugin", manifest, PLUGIN_FIELDS, DOCS.plugin, problems);
  checkPluginName("plugin.name", manifest.name, problems);
  for (const field of [
    "displayName",
    "version",
    "description",
    "homepage",
    "repository",
    "license",
  ] as const)
    optString(`plugin.${field}`, manifest[field], problems);
  optStringArray("plugin.keywords", manifest.keywords, problems);
  if (manifest.author !== undefined)
    checkPerson("plugin.author", manifest.author, DOCS.plugin, problems);
  if (manifest.userConfig !== undefined)
    checkUserConfig("plugin.userConfig", manifest.userConfig, problems);
  const skills = manifest.skills;
  if (skills !== undefined) {
    const list = typeof skills === "string" ? [skills] : skills;
    if (!(Array.isArray(list) && list.every((p) => typeof p === "string")))
      problems.push("plugin.skills: must be a path or an array of paths");
    else
      for (const path of list as string[])
        if (!(path === "." || path.startsWith("./")))
          problems.push(`plugin.skills: "${path}" must start with ./ (${DOCS.plugin})`);
  }
  if (manifest.mcpServers !== undefined) {
    if (!isRecord(manifest.mcpServers))
      problems.push("plugin.mcpServers: must be an inline map of servers");
    else {
      const declared = isRecord(manifest.userConfig) ? Object.keys(manifest.userConfig) : [];
      for (const [name, server] of Object.entries(manifest.mcpServers)) {
        const at = `plugin.mcpServers.${name}`;
        problems.push(...validateMcpServerEntry(server, at));
        // Every ${user_config.KEY} the server reads must be a declared option.
        if (isRecord(server)) {
          const strings = [
            server.command,
            ...(Array.isArray(server.args) ? server.args : []),
            ...(isRecord(server.env) ? Object.values(server.env) : []),
          ].filter((s): s is string => typeof s === "string");
          for (const key of strings.flatMap(userConfigRefs))
            if (!declared.includes(key))
              problems.push(`${at}: \${user_config.${key}} is not a declared userConfig option`);
        }
      }
    }
  }
  return problems;
}

const RESERVED_MARKETPLACE_NAMES = [
  "claude-code-marketplace",
  "claude-code-plugins",
  "claude-plugins-official",
  "anthropic-marketplace",
  "anthropic-plugins",
  "agent-skills",
  "anthropic-agent-skills",
  "life-sciences",
  "knowledge-work-plugins",
  "claude-for-legal",
  "claude-for-financial-services",
  "financial-services-plugins",
  "first-party-plugins",
  "claude-tag-plugins",
  "claude-community",
  "claude-plugins-community",
  "healthcare",
  "anthropic-plugin-directory",
  "claude-plugin-directory",
  "inline",
  "builtin",
  "skills-dir",
  "synced",
  "claude-plugin-test",
];

/** Validates a `marketplace.json` object against the documented field set. */
export function validateMarketplaceManifest(manifest: unknown): Problems {
  const problems: Problems = [];
  if (!isRecord(manifest)) return ["marketplace: must be an object"];
  unknownKeys("marketplace", manifest, MARKETPLACE_FIELDS, DOCS.marketplace, problems);
  const name = manifest.name;
  if (typeof name !== "string" || !MARKETPLACE_NAME_RE.test(name) || name.includes(".."))
    problems.push(`marketplace.name: letters, digits, ".", "_", "-" only (${DOCS.marketplace})`);
  else if (RESERVED_MARKETPLACE_NAMES.includes(name) || name.startsWith("claudeai-"))
    problems.push(`marketplace.name: "${name}" is reserved (${DOCS.marketplace})`);
  checkPerson("marketplace.owner", manifest.owner, DOCS.marketplace, problems);
  optString("marketplace.description", manifest.description, problems);
  optString("marketplace.version", manifest.version, problems);
  if (manifest.metadata !== undefined) {
    if (!isRecord(manifest.metadata)) problems.push("marketplace.metadata: must be an object");
    else
      unknownKeys(
        "marketplace.metadata",
        manifest.metadata,
        MARKETPLACE_METADATA_FIELDS,
        DOCS.marketplace,
        problems,
      );
  }
  if (!Array.isArray(manifest.plugins) || manifest.plugins.length === 0) {
    problems.push("marketplace.plugins: must be a non-empty array");
    return problems;
  }
  manifest.plugins.forEach((entry, index) => {
    const at = `marketplace.plugins[${index}]`;
    if (!isRecord(entry)) {
      problems.push(`${at}: must be an object`);
      return;
    }
    unknownKeys(at, entry, MARKETPLACE_ENTRY_FIELDS, DOCS.marketplace, problems);
    checkPluginName(`${at}.name`, entry.name, problems);
    // This marketplace uses only relative sources: "./…" (or "."), never "..".
    const source = entry.source;
    if (
      typeof source !== "string" ||
      !(source === "." || source.startsWith("./")) ||
      source.split("/").includes("..")
    )
      problems.push(`${at}.source: must be a relative path starting with ./ and without ..`);
    optString(`${at}.description`, entry.description, problems);
    optString(`${at}.version`, entry.version, problems);
    optString(`${at}.category`, entry.category, problems);
    optStringArray(`${at}.tags`, entry.tags, problems);
    if (entry.strict !== undefined && typeof entry.strict !== "boolean")
      problems.push(`${at}.strict: must be a boolean`);
  });
  return problems;
}

/**
 * Replaces each `${user_config.KEY}` with `values[KEY]`, the way Claude Code does at server
 * start. A reference with no value is left as is. Used by the test to resolve the entry
 * against this checkout; never by a shipped path.
 */
export function substituteUserConfig(
  text: string,
  values: Readonly<Record<string, string>>,
): string {
  return text.replace(/\$\{user_config\.([^}]*)\}/g, (whole, key: string) => values[key] ?? whole);
}
