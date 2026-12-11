/**
 * #669, Codex slice: wire Myco's gate into Codex as an MCP client, so the agent may not report
 * done without a `verified` gate verdict. Pinned as code before any user writes a config file.
 *
 * Every Codex rule checked here is quoted from Codex's own source, openai/codex main, via
 * Context7, retrieved 2026-12-11:
 *   codex-rs/config/src/mcp_types.rs                (the [mcp_servers.<name>] entry, stdio transport,
 *                                                    deny_unknown_fields, server-level fields)
 *   codex-rs/config/src/config_toml.rs              (the top-level `mcp_servers` key)
 *   codex-rs/config/src/loader/mod.rs               (a project `.codex/config.toml`)
 *   codex-rs/core/src/agents_md.rs                  (project AGENTS.md files)
 *   codex-rs/codex-home/src/instructions/mod.rs     (personal instructions)
 * and lives in `src/integrations/codex.ts`. The checks that are Myco's own, not Codex's, say so
 * in their messages (CODEX_MYCO_RULE).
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
  CODEX_PLACEHOLDERS,
  CODEX_SERVER_FIELDS,
  CODEX_SOURCES,
  CODEX_SOURCES_VIA,
  CODEX_STDIO_FIELDS,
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

const cite = (path: string) => `${path} (${CODEX_SOURCES_VIA})`;
const typesCite = cite(CODEX_SOURCES.mcpTypes);
const configCite = cite(CODEX_SOURCES.configToml);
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

  it("the field lists are the quoted stdio transport and server-level fields", () => {
    expect(CODEX_MCP_SERVERS_KEY).toBe("mcp_servers");
    expect(CODEX_STDIO_FIELDS).toEqual(["command", "args", "env", "env_vars", "cwd"]);
    expect(CODEX_SERVER_FIELDS).toEqual([
      "startup_timeout_sec",
      "tool_timeout_sec",
      "default_tools_approval_mode",
      "enabled_tools",
      "disabled_tools",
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

  it("a missing `command`", () => {
    const config = looseConfig();
    delete gate(config).command;
    const problems = joined(validateCodexConfig(config));
    expect(problems).toContain("mcp_servers.myco-gate.command: missing");
    expect(problems).toContain(typesCite);
    // On another server too, when it says it is a stdio server.
    const other = joined(validateCodexConfig(withOther({ type: "stdio", args: ["x"] })));
    expect(other).toContain("mcp_servers.other.command: missing");
    expect(other).toContain(typesCite);
  });

  it("`command` that is not a string", () => {
    for (const command of [3, ["tsx"], true, { path: "x" }]) {
      const problems = joined(validateCodexConfig(withOther({ command })));
      expect(problems, JSON.stringify(command)).toContain(
        "mcp_servers.other.command: must be a string",
      );
      expect(problems).toContain(typesCite);
    }
  });

  it("`args` that is not an array, or a non-string arg", () => {
    for (const args of ["--help", { 0: "mcp" }, 3, ["ok", 4], [null], [["nested"]]]) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", args })));
      expect(problems, JSON.stringify(args)).toContain(
        "mcp_servers.other.args: must be an array of strings",
      );
      expect(problems).toContain(typesCite);
    }
  });

  it("a non-string `env` value, or `env` that is not a map", () => {
    for (const env of [{ A: 1 }, { A: true }, { A: ["x"] }, { A: { B: "c" } }, "A=1", ["A=1"]]) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", env })));
      expect(problems, JSON.stringify(env)).toContain(
        "mcp_servers.other.env: must map names to strings",
      );
      expect(problems).toContain(typesCite);
    }
  });

  it("an unknown transport field such as `arg` or `cmd`, citing deny_unknown_fields", () => {
    for (const field of ["arg", "cmd", "environment", "url_", "timeout"]) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", [field]: "x" })));
      expect(problems, field).toContain(`mcp_servers.other: unknown field "${field}"`);
      expect(problems, field).toContain("deny_unknown_fields");
      expect(problems, field).toContain(typesCite);
    }
  });

  it('`type = "stdio"` combined with an unknown key', () => {
    const problems = joined(
      validateCodexConfig(withOther({ type: "stdio", command: "node", cmd: "node" })),
    );
    expect(problems).toContain('mcp_servers.other: unknown field "cmd"');
    expect(problems).toContain("deny_unknown_fields");
    // Without the unknown key, `type = "stdio"` is accepted.
    expect(validateCodexConfig(withOther({ type: "stdio", command: "node" }))).toEqual([]);
  });

  it('`type` other than "stdio" on a command server', () => {
    for (const type of ["http", "STDIO", "", 1, ["stdio"]]) {
      const problems = joined(validateCodexConfig(withOther({ type, command: "node" })));
      expect(problems, JSON.stringify(type)).toContain(
        'mcp_servers.other.type: on a command (stdio) server, if present, must be "stdio"',
      );
      expect(problems).toContain(typesCite);
    }
  });

  it("server-level fields of the wrong type", () => {
    const cases: [string, unknown, string][] = [
      ["startup_timeout_sec", "10", "must be a number of seconds"],
      ["startup_timeout_sec", Number.NaN, "must be a number of seconds"],
      ["tool_timeout_sec", [60], "must be a number of seconds"],
      ["enabled_tools", "read", "must be an array of strings"],
      ["enabled_tools", ["read", 1], "must be an array of strings"],
      ["disabled_tools", { a: "b" }, "must be an array of strings"],
      ["env_vars", "A", "must be an array"],
    ];
    for (const [field, value, message] of cases) {
      const problems = joined(validateCodexConfig(withOther({ command: "node", [field]: value })));
      expect(problems, field).toContain(`mcp_servers.other.${field}: ${message}`);
      expect(problems, field).toContain(typesCite);
    }
    // Server-level fields are checked on a server without `command` as well.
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
  it("other stdio servers with every quoted field", () => {
    const config = withOther({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      env: { LOG_LEVEL: "debug" },
      env_vars: ["API_KEY"],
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

  it("a server without `command` (another transport) is accepted; its fields are not quoted", () => {
    expect(
      validateCodexConfig(
        withOther({ url: "https://example.test/mcp", bearer_token_env_var: "TOKEN" }),
      ),
    ).toEqual([]);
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
    expect(text).toMatch(/^### Quoted from Codex's source$/m);
    expect(text).toMatch(/^### Myco's own rules$/m);
  });
});
