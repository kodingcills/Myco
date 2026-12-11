/**
 * #669, Codex slice: wire Myco's gate into Codex as an MCP client, so the agent may not report
 * done without a `verified` gate verdict. Pinned as code before any user writes a config file.
 *
 * Every Codex config rule checked here is what Codex itself enforces when it reads a
 * `[mcp_servers.<name>]` entry, read in openai/codex main at 114057a7 (CODEX_PIN) and cited by
 * file:line:
 *   codex-rs/config/src/mcp_types.rs     (RawMcpServerConfig :397-473; TryFrom :475-650;
 *                                         McpServerConfig's Deserialize :652-660;
 *                                         McpServerEnvVar :101-138)
 *   codex-rs/config/src/mcp_types_tests.rs:750  (unknown server fields are ignored)
 *   codex-rs/config/src/config_toml.rs:310      (the top-level `mcp_servers` key)
 * The install-step sources (loader/mod.rs, agents_md.rs, instructions/mod.rs) are cited in the
 * README. The rules live in `src/integrations/codex.ts`. The checks that are Myco's own, not
 * Codex's, say so in their messages (CODEX_MYCO_RULE).
 *
 * Offline: no network, no Codex. The only process spawned is the gate with `--help`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
  buildCodexAgentsSection,
  buildCodexConfig,
  buildCodexMcpServer,
  CODEX_AGENTS_SECTION_FILE,
  CODEX_MCP_SERVER_NAME,
  CODEX_MCP_SERVERS_KEY,
  CODEX_MYCO_RULE,
  CODEX_NOT_FOR_STDIO,
  CODEX_NOT_FOR_URL,
  CODEX_PIN,
  CODEX_PLACEHOLDERS,
  CODEX_RAW_SERVER_FIELDS,
  CODEX_SOURCES,
  CODEX_SOURCES_VIA,
  type CodexGateValues,
  renderCodexConfigToml,
  validateCodexConfig,
  validateCodexConfigToml,
  validateCodexMcpServer,
} from "../../src/integrations/codex.ts";
import { removeTempDir, tempDir } from "../helpers/tmp.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const INTEGRATIONS = join(REPO_ROOT, "integrations");
const CODEX_DIR = join(INTEGRATIONS, "codex");
const SECTION_PATH = join(CODEX_DIR, CODEX_AGENTS_SECTION_FILE);
const README = join(CODEX_DIR, "README.md");
const SKILL_PATH = join(INTEGRATIONS, "claude-code", "skills", "verify-before-done", "SKILL.md");

const cite = (path: string, lines: string) => `${path}:${lines} (${CODEX_PIN})`;
const types = (lines: string) => cite(CODEX_SOURCES.mcpTypes, lines);
const configCite = cite(CODEX_SOURCES.configToml, "310");
const joined = (problems: string[]) => problems.join("\n");
const clone = <T>(value: T): T => structuredClone(value);

/** Values a user fills in, without any absolute or home path. */
const FILLED: CodexGateValues = {
  checkout: "myco",
  evidenceRoot: "runs/gate",
  task: "df-s01",
  run: "r1",
};

/** A copy of the built config, loosely typed so a test can plant a fault. */
function looseConfig(values: CodexGateValues = CODEX_PLACEHOLDERS): {
  mcp_servers: Record<string, Record<string, unknown>>;
} {
  return clone(buildCodexConfig(values)) as unknown as {
    mcp_servers: Record<string, Record<string, unknown>>;
  };
}
function gate(config: { mcp_servers: Record<string, Record<string, unknown>> }) {
  return config.mcp_servers[CODEX_MCP_SERVER_NAME]!;
}
/** The built config plus another server, `other`. */
function withOther(other: Record<string, unknown>) {
  const config = looseConfig();
  config.mcp_servers.other = other;
  return config;
}

/** The text after a file's closing `---` frontmatter line. */
const afterFrontmatter = (text: string) => {
  const end = text.indexOf("\n---\n", 4);
  expect(text.startsWith("---\n") && end > 0, "has a frontmatter block").toBe(true);
  return text.slice(end + 5);
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    out.push(path);
    if (entry.isDirectory()) walk(path, out);
  }
  return out;
}

describe("sources", () => {
  it("cite openai/codex main, via Context7, retrieved 2026-12-11, by file path", () => {
    expect(CODEX_SOURCES_VIA).toBe("openai/codex main, via Context7, retrieved 2026-12-11");
    expect(CODEX_SOURCES).toEqual({
      mcpTypes: "codex-rs/config/src/mcp_types.rs",
      configToml: "codex-rs/config/src/config_toml.rs",
      loader: "codex-rs/config/src/loader/mod.rs",
      agentsMd: "codex-rs/core/src/agents_md.rs",
      instructions: "codex-rs/codex-home/src/instructions/mod.rs",
    });
  });

  it("config rules are pinned to openai/codex main at 114057a7", () => {
    expect(CODEX_PIN).toBe("openai/codex main at 114057a7, committed 2026-12-11T10:29:37Z");
  });

  it("the field lists are RawMcpServerConfig and the two throw_if_set lists, at 114057a7", () => {
    expect(CODEX_MCP_SERVERS_KEY).toBe("mcp_servers");
    // mcp_types.rs:397-473, in struct order; `_name` is read from the TOML key `name`.
    expect(CODEX_RAW_SERVER_FIELDS).toEqual([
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
    ]);
    // mcp_types.rs:529-541 and :554-558.
    expect(CODEX_NOT_FOR_STDIO).toEqual([
      ["url", "529"],
      ["bearer_token_env_var", "530-534"],
      ["bearer_token", "535"],
      ["http_headers_helper", "536"],
      ["http_headers", "537"],
      ["env_http_headers", "538"],
      ["oauth", "539"],
      ["oauth_resource", "540"],
      ["auth", "541"],
    ]);
    expect(CODEX_NOT_FOR_URL).toEqual([
      ["args", "554"],
      ["env", "555"],
      ["env_vars", "556"],
      ["cwd", "557"],
      ["bearer_token", "558"],
    ]);
  });
});

describe("config.toml: the builder output passes, and the rendered TOML round-trips", () => {
  it("the [mcp_servers.myco-gate] table is one stdio server: the gate in MCP mode", () => {
    const config = buildCodexConfig();
    expect(Object.keys(config)).toEqual(["mcp_servers"]);
    expect(Object.keys(config.mcp_servers)).toEqual(["myco-gate"]);
    expect(buildCodexMcpServer(FILLED)).toEqual({
      command: "myco/node_modules/.bin/tsx",
      args: [
        "myco/scripts/myco-gate.ts",
        "mcp",
        "--evidence-root",
        "runs/gate",
        "--task",
        "df-s01",
        "--run",
        "r1",
      ],
    });
  });

  it("with the placeholders and with filled-in values, it passes its validators", () => {
    for (const values of [CODEX_PLACEHOLDERS, FILLED]) {
      expect(validateCodexMcpServer(CODEX_MCP_SERVER_NAME, buildCodexMcpServer(values))).toEqual(
        [],
      );
      expect(validateCodexConfig(buildCodexConfig(values))).toEqual([]);
      expect(validateCodexConfigToml(renderCodexConfigToml(values))).toEqual([]);
    }
  });

  it("the rendered TOML parses back to the built object", () => {
    for (const values of [CODEX_PLACEHOLDERS, FILLED]) {
      const text = renderCodexConfigToml(values);
      expect(text).toContain("[mcp_servers.myco-gate]");
      expect(JSON.parse(JSON.stringify(parseToml(text)))).toEqual(buildCodexConfig(values));
    }
  });

  it("the placeholders are the four values the user fills in", () => {
    expect(CODEX_PLACEHOLDERS).toEqual({
      checkout: "<myco-checkout>",
      evidenceRoot: "<evidence-root>",
      task: "<task-id>",
      run: "<run-id>",
    });
  });
});

describe("config.toml: each listed fault is refused, citing its source", () => {
  it("`mcp-servers` or `mcp_server` instead of `mcp_servers`", () => {
    for (const wrong of ["mcp-servers", "mcp_server", "mcpServers", "MCP_SERVERS"]) {
      const problems = joined(validateCodexConfig({ [wrong]: buildCodexConfig().mcp_servers }));
      expect(problems, wrong).toContain(
        `config.toml: top-level key "${wrong}" is not "mcp_servers"`,
      );
      expect(problems, wrong).toContain(configCite);
      expect(problems, wrong).toContain('config.toml: no "mcp_servers" table');
    }
  });

  it("an entry with neither `command` nor `url` (Codex: invalid transport)", () => {
    const config = looseConfig();
    delete gate(config).command;
    const problems = joined(validateCodexConfig(config));
    expect(problems).toContain(
      'mcp_servers.myco-gate: has neither `command` nor `url`; Codex refuses it as "invalid transport"',
    );
    expect(problems).toContain(types("528, :553, :583-585"));
    // On another server too: `type = "stdio"` does not stand in for `command`.
    for (const other of [{}, { type: "stdio", args: ["x"] }, { enabled: true }, { name: "x" }]) {
      const text = joined(validateCodexConfig(withOther(other)));
      expect(text, JSON.stringify(other)).toContain(
        "mcp_servers.other: has neither `command` nor `url`",
      );
      expect(text, JSON.stringify(other)).toContain(types("528, :553, :583-585"));
    }
  });

  it("`command` together with `url` (Codex: url is not supported for stdio)", () => {
    const problems = joined(
      validateCodexConfig(withOther({ command: "node", url: "https://example.test/mcp" })),
    );
    expect(problems).toContain(
      'mcp_servers.other.url: Codex refuses it on a stdio server, "url is not supported for stdio"',
    );
    expect(problems).toContain(types("529"));
  });

  it("each other field Codex refuses on a `command` server", () => {
    for (const [field, lines] of CODEX_NOT_FOR_STDIO) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", [field]: "x" })));
      expect(problems, field).toContain(
        `mcp_servers.other.${field}: Codex refuses it on a stdio server, "${field} is not supported for stdio"`,
      );
      expect(problems, field).toContain(types(lines));
    }
  });

  it("`args` on a `url` server, and each other field Codex refuses there", () => {
    const args = joined(
      validateCodexConfig(withOther({ url: "https://example.test/mcp", args: ["--x"] })),
    );
    expect(args).toContain(
      'mcp_servers.other.args: Codex refuses it on a streamable_http server, "args is not supported for streamable_http"',
    );
    expect(args).toContain(types("554"));
    for (const [field, lines] of CODEX_NOT_FOR_URL) {
      const problems = joined(
        validateCodexConfig(withOther({ url: "https://example.test/mcp", [field]: [] })),
      );
      expect(problems, field).toContain(
        `mcp_servers.other.${field}: Codex refuses it on a streamable_http server`,
      );
      expect(problems, field).toContain(types(lines));
    }
  });

  it("`url` that is not a string", () => {
    for (const url of [3, ["https://example.test"], true, { href: "x" }]) {
      const problems = joined(validateCodexConfig(withOther({ url })));
      expect(problems, JSON.stringify(url)).toContain("mcp_servers.other.url: must be a string");
      expect(problems).toContain(types("413"));
    }
  });

  it("a negative `startup_timeout_sec` or `tool_timeout_sec` (Duration::try_from_secs_f64)", () => {
    for (const [field, lines] of [
      ["startup_timeout_sec", "433, :515"],
      ["tool_timeout_sec", "436-438, :747"],
    ] as const) {
      for (const value of [-1, -0.5]) {
        const problems = joined(
          validateCodexConfig(withOther({ command: "node", [field]: value })),
        );
        expect(problems, `${field}=${value}`).toContain(
          `mcp_servers.other.${field}: must not be negative`,
        );
        expect(problems).toContain(types(lines));
      }
      // Zero is accepted, as Duration::try_from_secs_f64(0.0) is.
      expect(validateCodexConfig(withOther({ command: "node", [field]: 0 }))).toEqual([]);
    }
  });

  it("an `env_vars` element that is neither a string nor `{ name, source }`", () => {
    for (const item of [
      3,
      null,
      true,
      ["A"],
      {},
      { name: 1 },
      { source: "local" },
      { name: "A", extra: 1 },
      { name: "A", source: 1 },
    ]) {
      const problems = joined(
        validateCodexConfig(withOther({ command: "node", env_vars: ["OK", item] })),
      );
      expect(problems, JSON.stringify(item)).toContain(
        "mcp_servers.other.env_vars[1]: must be a string or { name, source }",
      );
      expect(problems).toContain(types("101-110"));
    }
  });

  it('an `env_vars` source other than "local" or "remote"', () => {
    const problems = joined(
      validateCodexConfig(
        withOther({ command: "node", env_vars: [{ name: "A", source: "cloud" }] }),
      ),
    );
    expect(problems).toContain('mcp_servers.other.env_vars[0].source: must be "local" or "remote"');
    expect(problems).toContain(types("131-138, :543-545"));
  });

  it("`command` that is not a string", () => {
    for (const command of [3, ["tsx"], true, { path: "x" }]) {
      const problems = joined(validateCodexConfig(withOther({ command })));
      expect(problems, JSON.stringify(command)).toContain(
        "mcp_servers.other.command: must be a string",
      );
      expect(problems).toContain(types("399"));
    }
  });

  it("`args` that is not an array, or a non-string arg", () => {
    for (const args of ["--help", { 0: "mcp" }, 3, ["ok", 4], [null], [["nested"]]]) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", args })));
      expect(problems, JSON.stringify(args)).toContain(
        "mcp_servers.other.args: must be an array of strings",
      );
      expect(problems).toContain(types("401"));
    }
  });

  it("a non-string `env` value, or `env` that is not a map", () => {
    for (const env of [{ A: 1 }, { A: true }, { A: ["x"] }, { A: { B: "c" } }, "A=1", ["A=1"]]) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", env })));
      expect(problems, JSON.stringify(env)).toContain(
        "mcp_servers.other.env: must map names to strings",
      );
      expect(problems).toContain(types("403"));
    }
  });

  it("server-level fields of the wrong type", () => {
    const cases: [string, unknown, string, string][] = [
      ["startup_timeout_sec", "10", "must be a number of seconds", "433, :515"],
      ["startup_timeout_sec", Number.NaN, "must be a number of seconds", "433, :515"],
      ["tool_timeout_sec", [60], "must be a number of seconds", "436-438, :747"],
      [
        "tool_timeout_sec",
        Number.POSITIVE_INFINITY,
        "must be a number of seconds",
        "436-438, :747",
      ],
      ["enabled_tools", "read", "must be an array of strings", "459"],
      ["enabled_tools", ["read", 1], "must be an array of strings", "459"],
      ["disabled_tools", { a: "b" }, "must be an array of strings", "461"],
      ["env_vars", "A", "must be an array", "405"],
    ];
    for (const [field, value, message, lines] of cases) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", [field]: value })));
      expect(problems, field).toContain(`mcp_servers.other.${field}: ${message}`);
      expect(problems, field).toContain(types(lines));
    }
    // Server-level fields are checked on a `url` server as well.
    expect(
      joined(validateCodexConfig(withOther({ url: "https://example.test/mcp", enabled_tools: 1 }))),
    ).toContain("mcp_servers.other.enabled_tools: must be an array of strings");
  });

  it("a myco-gate entry that differs from the builder output (Myco's rule)", () => {
    const changes: [string, (server: Record<string, unknown>) => void][] = [
      ["command", (s) => (s.command = "npx")],
      ["args", (s) => (s.args as string[]).push("--extra")],
      ["args", (s) => ((s.args as string[])[1] = "serve")],
      ["args", (s) => ((s.args as string[])[0] = "<myco-checkout>/scripts/other.ts")],
      ["args", (s) => (s.args as string[]).splice(2, 2)],
      ["env", (s) => (s.env = { A: "b" })],
      ["cwd", (s) => (s.cwd = "x")],
      ["startup_timeout_sec", (s) => (s.startup_timeout_sec = 20)],
      ["type", (s) => (s.type = "stdio")],
      // Fields Codex accepts or ignores on other servers are still refused on myco-gate.
      ["enabled", (s) => (s.enabled = false)],
      ["required", (s) => (s.required = true)],
      ["trust_level", (s) => (s.trust_level = "trusted")],
      ["type", (s) => (s.type = "http")],
      ["disabled_tools", (s) => (s.disabled_tools = ["myco_gate_check"])],
    ];
    for (const [field, change] of changes) {
      const config = looseConfig();
      change(gate(config));
      const problems = joined(validateCodexConfig(config));
      expect(problems, field).toContain(`mcp_servers.myco-gate.${field}: must be`);
      expect(problems, field).toContain(CODEX_MYCO_RULE);
    }
    // The checkout in `command` and in the script path must be the same one.
    const split = looseConfig(FILLED);
    (gate(split).args as string[])[0] = "elsewhere/scripts/myco-gate.ts";
    expect(joined(validateCodexConfig(split))).toContain(
      'mcp_servers.myco-gate.args: must be ["myco/scripts/myco-gate.ts"',
    );
  });

  it("a myco-gate entry with `--task` and `--run` swapped: args order matters (Myco's rule)", () => {
    // The pairs swapped: the gate would start with the task and run ids exchanged.
    const pairs = looseConfig(FILLED);
    const a = gate(pairs).args as string[];
    [a[4], a[5], a[6], a[7]] = [a[6]!, a[7]!, a[4]!, a[5]!];
    expect(a.slice(4)).toEqual(["--run", "r1", "--task", "df-s01"]);
    // Only the flags swapped.
    const flags = looseConfig(FILLED);
    const b = gate(flags).args as string[];
    [b[4], b[6]] = [b[6]!, b[4]!];
    expect(b.slice(4)).toEqual(["--run", "df-s01", "--task", "r1"]);
    for (const config of [pairs, flags]) {
      const problems = joined(validateCodexConfig(config));
      expect(problems).toContain("mcp_servers.myco-gate.args: must be");
      expect(problems).toContain(CODEX_MYCO_RULE);
    }
  });

  it("a myco-gate entry with an empty value (Myco's rule)", () => {
    for (const key of ["checkout", "evidenceRoot", "task", "run"] as const) {
      const problems = joined(
        validateCodexMcpServer(
          CODEX_MCP_SERVER_NAME,
          buildCodexMcpServer({ ...FILLED, [key]: "" }),
        ),
      );
      expect(problems, key).toContain(`mcp_servers.myco-gate: the ${key} value is empty`);
      expect(problems, key).toContain(CODEX_MYCO_RULE);
    }
  });

  it("a config without myco-gate, or with a look-alike name (Myco's rule)", () => {
    const none = joined(validateCodexConfig({ mcp_servers: { other: { command: "node" } } }));
    expect(none).toContain('mcp_servers: no "myco-gate" server');
    expect(none).toContain(CODEX_MYCO_RULE);
    expect(joined(validateCodexConfig({ mcp_servers: {} }))).toContain(
      'mcp_servers: no "myco-gate" server',
    );
    for (const name of ["myco_gate", "Myco-Gate", "mycogate"]) {
      const config = looseConfig();
      config.mcp_servers[name] = clone(gate(config));
      const problems = joined(validateCodexConfig(config));
      expect(problems, name).toContain(`mcp_servers.${name}: reads as "myco-gate"`);
      expect(problems, name).toContain(CODEX_MYCO_RULE);
    }
  });

  it("TOML that does not parse is refused", () => {
    for (const text of ["[mcp_servers.myco-gate", 'command = "unterminated', "a = 1\na = 2"]) {
      const problems = joined(validateCodexConfigToml(text));
      expect(problems, text).toContain("config.toml: not valid TOML");
    }
  });

  it("each validator check fails closed on malformed, empty, null and array-wrapped input", () => {
    for (const input of [undefined, null, "", 0, true, [], [buildCodexConfig()]])
      expect(joined(validateCodexConfig(input)), JSON.stringify(input)).toContain(
        'config.toml: must be a table with "mcp_servers"',
      );
    expect(joined(validateCodexConfig({}))).toContain('config.toml: no "mcp_servers" table');
    for (const servers of [null, [], "x", 3, [buildCodexConfig().mcp_servers]]) {
      const problems = joined(validateCodexConfig({ mcp_servers: servers }));
      expect(problems, JSON.stringify(servers)).toContain(
        'config.toml: "mcp_servers" must be a table of servers',
      );
      expect(problems).toContain(configCite);
    }
    for (const entry of [undefined, null, "", [], [buildCodexMcpServer()], 3]) {
      const problems = joined(validateCodexMcpServer("other", entry));
      expect(problems, JSON.stringify(entry)).toContain("mcp_servers.other: must be a table");
      expect(validateCodexMcpServer(CODEX_MCP_SERVER_NAME, entry).length).toBeGreaterThan(0);
    }
    expect(validateCodexMcpServer(CODEX_MCP_SERVER_NAME, {}).length).toBeGreaterThan(0);
    for (const text of [undefined, null, 3, [], { mcp_servers: {} }] as unknown[])
      expect(joined(validateCodexConfigToml(text)), JSON.stringify(text)).toContain(
        "config.toml: must be the file's text",
      );
    expect(joined(validateCodexConfigToml(""))).toContain('config.toml: no "mcp_servers" table');
  });
});

describe("config.toml: realistic configs a user may already have are accepted", () => {
  it("other stdio servers with the stdio and shared fields", () => {
    const config = withOther({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      env: { LOG_LEVEL: "debug" },
      env_vars: [
        "API_KEY",
        { name: "B" },
        { name: "C", source: "local" },
        { name: "D", source: "remote" },
      ],
      cwd: "tools",
      startup_timeout_sec: 20,
      tool_timeout_sec: 60.5,
      default_tools_approval_mode: "prompt",
      enabled_tools: ["read_file", "list_directory"],
      disabled_tools: ["write_file"],
    });
    config.mcp_servers.docs = { command: "docs-server" };
    config.mcp_servers.typed = { type: "stdio", command: "node", args: [] };
    expect(validateCodexConfig(config)).toEqual([]);
  });

  it("each newly accepted field beside a valid myco-gate (Codex accepts or ignores it)", () => {
    const cases: Record<string, unknown>[] = [
      { command: "docs-server", enabled: false },
      { command: "docs-server", required: true },
      // mcp_types_tests.rs:750, mcp_servers_toml_ignores_unknown_server_fields.
      { command: "docs-server", trust_level: "trusted" },
      // `type` is not a RawMcpServerConfig field, so Codex ignores it.
      { command: "docs-server", type: "http" },
      {
        url: "https://example.test/mcp",
        bearer_token_env_var: "DOCS_TOKEN_VAR",
        http_headers: { "X-Client": "myco" },
        env_http_headers: { "X-Team": "TEAM_VAR" },
      },
    ];
    for (const other of cases)
      expect(validateCodexConfig(withOther(other)), JSON.stringify(other)).toEqual([]);
  });

  it("every other RawMcpServerConfig shared field on a command server", () => {
    expect(
      validateCodexConfig(
        withOther({
          command: "docs-server",
          startup_timeout_ms: 5000,
          supports_parallel_tool_calls: true,
          environment_id: "local",
          startup_readiness: "cached",
          tool_input_schema_max_bytes: 8000,
          omit_tools_from: ["code_mode"],
          scopes: ["read"],
          name: "Docs",
          tools: { search: { approval_mode: "approve" } },
        }),
      ),
    ).toEqual([]);
  });

  it("a remote server with its fields, and any unknown field", () => {
    expect(
      validateCodexConfig(
        withOther({
          url: "https://example.test/mcp",
          bearer_token_env_var: "TOKEN_VAR",
          enabled: true,
          required: false,
          scopes: ["read"],
          oauth_resource: "https://example.test",
          startup_timeout_ms: 1000,
          trust_level: "trusted",
        }),
      ),
    ).toEqual([]);
  });

  it("the upstream TOML for an unknown field and a disabled server, beside myco-gate", () => {
    const text = [
      "[mcp_servers.docs]",
      'command = "docs-server"',
      'trust_level = "trusted"',
      "",
      "[mcp_servers.off]",
      'command = "off-server"',
      "enabled = false",
      "",
      renderCodexConfigToml(FILLED),
    ].join("\n");
    expect(validateCodexConfigToml(text)).toEqual([]);
  });

  it("other top-level keys of config.toml are left alone", () => {
    const config = { model: "some-model", approval_policy: "on-request", ...buildCodexConfig() };
    expect(validateCodexConfig(config)).toEqual([]);
  });

  it("a whole config.toml text with comments, other tables and the myco-gate table", () => {
    const text = [
      "# my Codex config",
      'model = "some-model"',
      "",
      "[mcp_servers.docs]",
      'command = "docs-server"',
      'args = ["--port", "0"]',
      'env = { LOG_LEVEL = "info" }',
      "startup_timeout_sec = 15",
      "",
      renderCodexConfigToml(FILLED),
    ].join("\n");
    expect(validateCodexConfigToml(text)).toEqual([]);
  });

  it("the myco-gate keys may come in any order", () => {
    const { command, args } = buildCodexMcpServer(FILLED);
    expect(validateCodexMcpServer(CODEX_MCP_SERVER_NAME, { args, command })).toEqual([]);
  });
});

describe("AGENTS.md section: the committed file is the builder output, pinned to the skill", () => {
  const section = buildCodexAgentsSection();

  it("the committed section equals buildCodexAgentsSection() (drift)", () => {
    expect(CODEX_AGENTS_SECTION_FILE).toBe("AGENTS-section.md");
    expect(readFileSync(SECTION_PATH, "utf8")).toBe(section);
  });

  it("its body is the Claude Code SKILL.md body, word for word", () => {
    const skillBody = afterFrontmatter(readFileSync(SKILL_PATH, "utf8"));
    expect(skillBody.startsWith("\n# Verify before done\n")).toBe(true);
    expect(`\n${section}`).toBe(skillBody);
  });

  it("carries the requirement: no done without verified, and what to do otherwise", () => {
    expect(section).toContain("you may not report done without a `verified` gate verdict");
    expect(section).toContain("myco_gate_check");
    expect(section).toContain("`myco-gate` MCP server");
    const part = (heading: string) => {
      const start = section.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      const next = section.indexOf("\n## ", start + heading.length);
      return section.slice(start, next === -1 ? undefined : next);
    };
    expect(part("## On `refuted`")).toContain("Do not report done.");
    const uncertain = part("## On `uncertain`");
    expect(uncertain).toContain("`ASSIGNMENT_MISMATCH`");
    expect(uncertain).toContain("Never report it as done.");
    expect(part("## If the gate is not available")).toContain(
      "the gate is unavailable. Do not report done.",
    );
  });

  it("is short, because Codex truncates AGENTS.md files at project_doc_max_bytes", () => {
    // Myco's own budget for the section; Codex's default byte budget is not in the quoted source.
    expect(Buffer.byteLength(section, "utf8")).toBeLessThan(2048);
  });
});

describe("the resolved gate command starts, with this checkout filled in", () => {
  const values: CodexGateValues = {
    checkout: REPO_ROOT,
    evidenceRoot: join(REPO_ROOT, "runs/gate"),
    task: "df-s01",
    run: "r1",
  };
  const server = buildCodexMcpServer(values);

  it("passes the validator, and points at this checkout's tsx and gate script", () => {
    expect(validateCodexMcpServer(CODEX_MCP_SERVER_NAME, server)).toEqual([]);
    expect(server.command).toBe(join(REPO_ROOT, "node_modules/.bin/tsx"));
    expect(existsSync(server.command)).toBe(true);
    expect(server.args[0]).toBe(join(REPO_ROOT, "scripts/myco-gate.ts"));
    expect(statSync(server.args[0]!).isFile()).toBe(true);
  });

  it("the gate exits 0 with --help, showing its usage, within 30 s", () => {
    // tsx keeps its IPC pipe under $TMPDIR; give the child its own short temp dir.
    const childTmp = tempDir("cdx-");
    try {
      const child = spawnSync(server.command, [...server.args, "--help"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, TMPDIR: childTmp },
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(0);
      expect(child.stdout).toContain(
        "myco-gate mcp   --evidence-root <dir> --task <id> --run <id>",
      );
    } finally {
      removeTempDir(childTmp);
    }
  }, 40_000);
});

describe("no absolute or home paths", () => {
  const ABSOLUTE_OR_HOME =
    /(^|[\s"'`(=])(\/(Users|home|root|tmp|private|var|opt)\/|~\/|\$HOME\b|[A-Za-z]:\\)/;
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(strings)
        : value !== null && typeof value === "object"
          ? Object.entries(value).flatMap(([k, v]) => [k, ...strings(v)])
          : [];

  it("in the builder output", () => {
    for (const text of [
      ...strings(buildCodexConfig()),
      ...renderCodexConfigToml().split("\n"),
      ...buildCodexAgentsSection().split("\n"),
    ]) {
      expect(isAbsolute(text), text).toBe(false);
      expect(text, text).not.toMatch(ABSOLUTE_OR_HOME);
    }
  });

  it("in any file under integrations/", () => {
    const files = walk(INTEGRATIONS).filter((path) => statSync(path).isFile());
    expect(files).toEqual(expect.arrayContaining([SECTION_PATH, README]));
    const offenders = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          ABSOLUTE_OR_HOME.test(line) ? [`${relative(REPO_ROOT, file)}:${i + 1}: ${line}`] : [],
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("the check bites", () => {
    expect(["~", ".codex/config.toml"].join("/")).toMatch(ABSOLUTE_OR_HOME);
  });
});

describe("filename rule (outer-loop ruling 2026-12-10): no basename names the verify entry", () => {
  // `myco-verify` is the basename of the operator-only entry script; spec #589 §3.1 keeps every
  // agent-facing file from naming it. Content in `src/` is pinned by test/verify-run/surface.test.ts.
  const VERIFY_NAMES = /verify-run|myco-verify/;
  const roots = [
    INTEGRATIONS,
    join(REPO_ROOT, "src/integrations"),
    join(REPO_ROOT, "test/integrations"),
  ];

  it("no file or directory under the integration roots matches", () => {
    const offenders = roots
      .flatMap((root) => walk(root))
      .filter((path) => VERIFY_NAMES.test(path.split(/[\\/]/).pop() ?? ""))
      .map((path) => relative(REPO_ROOT, path));
    expect(offenders).toEqual([]);
  });

  it("the builder outputs and the section file name match neither", () => {
    expect(renderCodexConfigToml()).not.toMatch(VERIFY_NAMES);
    expect(buildCodexAgentsSection()).not.toMatch(VERIFY_NAMES);
    expect(CODEX_AGENTS_SECTION_FILE).not.toMatch(VERIFY_NAMES);
  });

  it("the check bites", () => {
    expect(["myco", "verify.toml"].join("-")).toMatch(VERIFY_NAMES);
  });
});

describe("integration files", () => {
  it("no config.toml and no .codex/ is committed under integrations/ or at the repo root", () => {
    const found = walk(INTEGRATIONS)
      .filter((path) => /^(config\.toml|\.codex)$/.test(path.split(/[\\/]/).pop() ?? ""))
      .map((path) => relative(REPO_ROOT, path));
    expect(found).toEqual([]);
    expect(existsSync(join(REPO_ROOT, ".codex"))).toBe(false);
  });

  it("the README's TOML block is renderCodexConfigToml() with the placeholders", () => {
    const text = readFileSync(README, "utf8");
    const block = text.match(/```toml\n([\s\S]*?)```/);
    expect(block, "README has a ```toml block").not.toBeNull();
    expect(block![1]).toBe(renderCodexConfigToml());
  });

  it("the README gives the values, the install steps, the sources and the two kinds of rule", () => {
    const text = readFileSync(README, "utf8");
    for (const placeholder of Object.values(CODEX_PLACEHOLDERS))
      expect(text, placeholder).toContain(placeholder);
    expect(text).toContain(".codex/config.toml");
    expect(text).toContain("AGENTS.md");
    expect(text).toContain(CODEX_AGENTS_SECTION_FILE);
    expect(text).toContain("project_doc_max_bytes");
    expect(text).toMatch(/^## Sources$/m);
    for (const path of Object.values(CODEX_SOURCES)) expect(text, path).toContain(path);
    expect(text).toContain(CODEX_SOURCES_VIA);
    expect(text).toMatch(/^## What the validators check$/m);
    expect(text).toMatch(/^### What Codex enforces$/m);
    expect(text).toMatch(/^### Myco's own rules$/m);
    expect(text).toContain("openai/codex main at 114057a7");
    // Round 1's two rules that Codex does not have are gone from the README.
    expect(text).not.toContain('must be `"stdio"`');
    expect(text).not.toMatch(/any other key is refused/);
  });
});
