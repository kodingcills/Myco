/**
 * #669, Cursor slice: wire Myco's gate into Cursor so the agent may not report done without a
 * `verified` gate verdict. Pinned as code before any user writes a config file.
 *
 * Every Cursor rule checked here is quoted from Cursor's docs, via Context7 /websites/cursor,
 * retrieved 2026-12-11:
 *   https://cursor.com/docs/mcp                (mcp.json, stdio and remote servers, interpolation)
 *   https://cursor.com/docs/rules              (.cursor/rules, .mdc, frontmatter behaviour)
 *   https://cursor.com/docs/reference/plugins  (rule frontmatter field types)
 *   https://cursor.com/docs/sdk/typescript     (McpServerConfig: `type` optional)
 * and lives in `src/integrations/cursor.ts`. Three checks are Myco's, not Cursor's, and their
 * messages say so: the one `myco-gate` entry (MYCO_REQUIREMENT), refusing a server with both
 * `command` and `url` (MYCO_BOTH_COMMAND_AND_URL_RULING), and the frontmatter reader's YAML subset
 * (FRONTMATTER_SUBSET).
 *
 * Offline: no network, no Cursor. The only process spawned is the gate with `--help`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCursorMcpConfig,
  buildCursorRule,
  CURSOR_DOCS,
  CURSOR_DOCS_RETRIEVED,
  CURSOR_DOCS_VIA,
  CURSOR_ENV,
  CURSOR_MCP_SERVER_NAME,
  CURSOR_REMOTE_TYPES,
  CURSOR_RULE_FILE,
  CURSOR_RULE_FRONTMATTER_FIELDS,
  CURSOR_STDIO_FIELDS,
  envRef,
  FRONTMATTER_SUBSET,
  MYCO_BOTH_COMMAND_AND_URL_RULING,
  MYCO_REQUIREMENT,
  resolveCursorVariables,
  validateCursorMcpConfig,
  validateCursorRule,
} from "../../src/integrations/cursor.ts";
import { removeTempDir, tempDir } from "../helpers/tmp.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const INTEGRATIONS = join(REPO_ROOT, "integrations");
const CURSOR_DIR = join(INTEGRATIONS, "cursor");
const RULE_PATH = join(CURSOR_DIR, "rules", CURSOR_RULE_FILE);
const README = join(CURSOR_DIR, "README.md");
const SKILL_PATH = join(INTEGRATIONS, "claude-code", "skills", "verify-before-done", "SKILL.md");

/** The text after a file's closing `---` frontmatter line. */
const afterFrontmatter = (text: string) => {
  const end = text.indexOf("\n---\n", 4);
  expect(text.startsWith("---\n") && end > 0, "has a frontmatter block").toBe(true);
  return text.slice(end + 5);
};

const clone = <T>(value: T): T => structuredClone(value);
const joined = (problems: string[]) => problems.join("\n");

/** A copy of the built config, loosely typed so a test can plant a fault. */
function looseConfig(): { mcpServers: Record<string, Record<string, unknown>> } {
  return clone(buildCursorMcpConfig()) as unknown as {
    mcpServers: Record<string, Record<string, unknown>>;
  };
}
function looseServer(config = looseConfig()): Record<string, unknown> {
  return config.mcpServers[CURSOR_MCP_SERVER_NAME]!;
}
/** The built config plus a second stdio server, `other`, shaped like the docs' example row. */
function withOther(fields: Record<string, unknown> = {}) {
  const config = looseConfig();
  config.mcpServers.other = { type: "stdio", command: "python", args: ["server.py"], ...fields };
  return config;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    out.push(path);
    if (entry.isDirectory()) walk(path, out);
  }
  return out;
}

describe("sources", () => {
  it("cite the cursor.com pages via Context7, retrieved 2026-12-11", () => {
    expect(CURSOR_DOCS_RETRIEVED).toBe("2026-12-11");
    expect(CURSOR_DOCS_VIA).toBe("via Context7 /websites/cursor, retrieved 2026-12-11");
    expect(CURSOR_DOCS).toEqual({
      mcp: "https://cursor.com/docs/mcp",
      rules: "https://cursor.com/docs/rules",
      plugins: "https://cursor.com/docs/reference/plugins",
      sdk: "https://cursor.com/docs/sdk/typescript",
    });
  });

  it("the stdio field list is the docs table, and the frontmatter fields are the plugins reference", () => {
    expect(CURSOR_STDIO_FIELDS).toEqual(["type", "command", "args", "env", "envFile"]);
    expect(CURSOR_REMOTE_TYPES).toEqual(["http", "sse"]);
    expect(CURSOR_RULE_FRONTMATTER_FIELDS).toEqual(["description", "alwaysApply", "globs"]);
  });
});

describe("mcp.json: the builder output passes, and is the gate's MCP-mode command", () => {
  const config = buildCursorMcpConfig();
  const server = config.mcpServers[CURSOR_MCP_SERVER_NAME]!;

  it("passes its validator", () => {
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it("is one myco-gate stdio server under mcpServers", () => {
    expect(Object.keys(config)).toEqual(["mcpServers"]);
    expect(Object.keys(config.mcpServers)).toEqual([CURSOR_MCP_SERVER_NAME]);
    expect(CURSOR_MCP_SERVER_NAME).toBe("myco-gate");
    expect(server.type).toBe("stdio");
  });

  it("takes every user-specific value from ${env:NAME} interpolation", () => {
    expect(server.command).toBe(`${envRef(CURSOR_ENV.checkout)}/node_modules/.bin/tsx`);
    expect(server.args).toEqual([
      `${envRef(CURSOR_ENV.checkout)}/scripts/myco-gate.ts`,
      "mcp",
      "--evidence-root",
      envRef(CURSOR_ENV.evidenceRoot),
      "--task",
      envRef(CURSOR_ENV.task),
      "--run",
      envRef(CURSOR_ENV.run),
    ]);
    expect(CURSOR_ENV).toEqual({
      checkout: "MYCO_CHECKOUT",
      evidenceRoot: "MYCO_EVIDENCE_ROOT",
      task: "MYCO_TASK",
      run: "MYCO_RUN",
    });
  });
});

describe("mcp.json: each listed fault is refused, citing the docs", () => {
  const mcpCite = `${CURSOR_DOCS.mcp} (${CURSOR_DOCS_VIA})`;

  it("`mcp_servers` or `mcpServer` instead of `mcpServers`", () => {
    for (const wrong of ["mcp_servers", "mcpServer"]) {
      const { mcpServers } = buildCursorMcpConfig();
      const problems = joined(validateCursorMcpConfig({ [wrong]: mcpServers }));
      expect(problems, wrong).toContain(`mcp.json: unknown field "${wrong}"`);
      expect(problems, wrong).toContain("mcp.json.mcpServers: missing");
      expect(problems, wrong).toContain(mcpCite);
    }
  });

  it('a myco-gate missing `type`, or with a `type` other than "stdio"', () => {
    // `type` is optional for Cursor (ruling 2026-12-11), but the myco-gate entry must equal the
    // builder's, which carries `type: "stdio"`.
    const missing = looseConfig();
    delete looseServer(missing).type;
    const noType = joined(validateCursorMcpConfig(missing));
    expect(noType).toContain('mcpServers.myco-gate.type: must be "stdio"');
    expect(noType).toContain(MYCO_REQUIREMENT);

    for (const type of ["sse", "http", "STDIO", 1]) {
      const other = looseConfig();
      looseServer(other).type = type;
      const problems = joined(validateCursorMcpConfig(other));
      expect(problems, String(type)).toContain(
        'mcpServers.myco-gate.type: on a command (STDIO) server, if present, must be "stdio"',
      );
      expect(problems, String(type)).toContain(mcpCite);
    }
  });

  it("a missing `command`", () => {
    const config = looseConfig();
    delete looseServer(config).command;
    const problems = joined(validateCursorMcpConfig(config));
    expect(problems).toContain('mcpServers.myco-gate: has neither "command" nor "url"');
    expect(problems).toContain(mcpCite);
  });

  it("`args` that is not an array", () => {
    for (const args of ["--help", { 0: "mcp" }, 3, ["ok", 4]]) {
      const config = looseConfig();
      looseServer(config).args = args;
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems, JSON.stringify(args)).toMatch(
        /mcpServers\.myco-gate\.args: must be an array of strings/,
      );
      expect(problems).toContain(mcpCite);
    }
  });

  it("an unknown stdio field such as `cwd` or `arg`", () => {
    const cwd = looseConfig();
    looseServer(cwd).cwd = ".";
    const cwdProblems = joined(validateCursorMcpConfig(cwd));
    expect(cwdProblems).toContain('mcpServers.myco-gate: unknown field "cwd"');
    expect(cwdProblems).toContain(mcpCite);

    const arg = looseConfig();
    const server = looseServer(arg);
    server.arg = server.args;
    delete server.args;
    expect(joined(validateCursorMcpConfig(arg))).toContain(
      'mcpServers.myco-gate: unknown field "arg"',
    );
  });

  it("an interpolation variable not in the documented list", () => {
    for (const bad of [
      "${user_config.task}",
      "${env.NAME}",
      "${workspaceRoot}",
      "${env:}",
      "${}",
    ]) {
      const config = looseConfig();
      (looseServer(config).args as string[]).push(bad);
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems, bad).toContain(`not a documented interpolation variable`);
      expect(problems, bad).toContain(bad);
      expect(problems, bad).toContain(mcpCite);
    }
    // The same in `command` and in an `env` value, and an unclosed reference.
    const inCommand = looseConfig();
    looseServer(inCommand).command = "${user_config.myco_checkout}/node_modules/.bin/tsx";
    expect(joined(validateCursorMcpConfig(inCommand))).toMatch(/command: .*not a documented/);
    const inEnv = looseConfig();
    looseServer(inEnv).env = { MYCO: "${env.MYCO_TASK}" };
    expect(joined(validateCursorMcpConfig(inEnv))).toMatch(/env\.MYCO: .*not a documented/);
    const unclosed = looseConfig();
    (looseServer(unclosed).args as string[]).push("${env:MYCO_TASK");
    expect(joined(validateCursorMcpConfig(unclosed))).toMatch(/unclosed "\$\{"/);
  });

  it("every documented variable is accepted", () => {
    const config = withOther({
      command: "${userHome}/bin/server",
      args: [
        "${env:HOME_DIR}",
        "${env:api-key}",
        "${userHome}",
        "${workspaceFolder}",
        "${workspaceFolderBasename}",
        "${pathSeparator}",
        "${/}",
      ],
      env: { A: "${workspaceFolder}${/}x" },
      envFile: ".env.myco",
    });
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it("a padded variable such as `${ env:X }` is refused", () => {
    for (const bad of [
      "${ env:X }",
      "${env:X }",
      "${env: X}",
      "${ env:X}",
      "${ workspaceFolder }",
    ]) {
      const problems = joined(validateCursorMcpConfig(withOther({ args: [bad] })));
      expect(problems, bad).toContain(
        `mcpServers.other.args[0]: "${bad}" is not a documented interpolation variable`,
      );
      expect(problems, bad).toContain(mcpCite);
    }
  });

  it("variable names are case-sensitive", () => {
    for (const bad of [
      "${ENV:X}",
      "${Env:X}",
      "${WorkspaceFolder}",
      "${workspacefolder}",
      "${USERHOME}",
      "${PathSeparator}",
    ]) {
      expect(joined(validateCursorMcpConfig(withOther({ args: [bad] }))), bad).toContain(
        `mcpServers.other.args[0]: "${bad}" is not a documented interpolation variable`,
      );
    }
  });

  it('`envFile`: the STDIO table\'s example ".env" is accepted', () => {
    expect(validateCursorMcpConfig(withOther({ envFile: ".env" }))).toEqual([]);
  });

  it('`envFile`: the STDIO table\'s example "${workspaceFolder}/.env" is accepted', () => {
    expect(validateCursorMcpConfig(withOther({ envFile: "${workspaceFolder}/.env" }))).toEqual([]);
  });

  it("`envFile`: an undocumented or unclosed variable is refused", () => {
    const problems = joined(
      validateCursorMcpConfig(withOther({ envFile: "${workspaceRoot}/.env" })),
    );
    expect(problems).toContain(
      'mcpServers.other.envFile: "${workspaceRoot}" is not a documented interpolation variable',
    );
    expect(problems).toContain(mcpCite);
    expect(
      joined(validateCursorMcpConfig(withOther({ envFile: "${workspaceFolder/.env" }))),
    ).toMatch(/mcpServers\.other\.envFile: unclosed "\$\{"/);
  });

  it("fails closed on malformed, empty and array-wrapped input", () => {
    for (const input of [undefined, null, "", "{}", 0, true, [], [buildCursorMcpConfig()], {}])
      expect(validateCursorMcpConfig(input).length, JSON.stringify(input)).toBeGreaterThan(0);
    expect(validateCursorMcpConfig({ mcpServers: {} })).not.toEqual([]);
    expect(validateCursorMcpConfig({ mcpServers: [] })).not.toEqual([]);
    expect(validateCursorMcpConfig({ mcpServers: { "myco-gate": null } })).not.toEqual([]);
    expect(validateCursorMcpConfig({ mcpServers: { "myco-gate": [] } })).not.toEqual([]);
    const emptyCommand = looseConfig();
    looseServer(emptyCommand).command = "";
    expect(validateCursorMcpConfig(emptyCommand)).not.toEqual([]);
    const badEnv = looseConfig();
    looseServer(badEnv).env = { A: 1 };
    expect(validateCursorMcpConfig(badEnv)).not.toEqual([]);
    const badEnvFile = looseConfig();
    looseServer(badEnvFile).envFile = 1;
    expect(validateCursorMcpConfig(badEnvFile)).not.toEqual([]);
  });
});

describe("mcp.json: other servers and the one myco-gate entry (coordinator ruling 2026-12-11)", () => {
  const mcpCite = `${CURSOR_DOCS.mcp} (${CURSOR_DOCS_VIA})`;

  it("accepts other stdio servers beside myco-gate", () => {
    const config = withOther({ env: { API_KEY: "${env:API_KEY}" }, envFile: ".env" });
    config.mcpServers.third = { type: "stdio", command: "docker" };
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it("validates every command server's fields against the STDIO table", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ cwd: "." }, 'mcpServers.other: unknown field "cwd"'],
      [{ headers: {} }, 'mcpServers.other: unknown field "headers"'],
      [
        { type: "sse" },
        'mcpServers.other.type: on a command (STDIO) server, if present, must be "stdio"',
      ],
      [{ command: "" }, "mcpServers.other.command: required, a non-empty string"],
      [{ command: 3 }, "mcpServers.other.command: required, a non-empty string"],
      [{ command: null }, "mcpServers.other.command: required, a non-empty string"],
      [{ command: ["python"] }, "mcpServers.other.command: required, a non-empty string"],
      [{ args: "server.py" }, "mcpServers.other.args: must be an array of strings"],
      [{ env: { A: 1 } }, "mcpServers.other.env: must map names to strings"],
      [{ env: "A=1" }, "mcpServers.other.env: must map names to strings"],
      [{ env: [] }, "mcpServers.other.env: must map names to strings"],
      [{ env: null }, "mcpServers.other.env: must map names to strings"],
      [{ envFile: "" }, "mcpServers.other.envFile: must be a non-empty path"],
      [{ envFile: 3 }, "mcpServers.other.envFile: must be a non-empty path"],
      [{ envFile: null }, "mcpServers.other.envFile: must be a non-empty path"],
      [{ envFile: [".env"] }, "mcpServers.other.envFile: must be a non-empty path"],
    ];
    for (const [fields, message] of cases) {
      const config = withOther(fields);
      const other = config.mcpServers.other!;
      for (const [key, value] of Object.entries(fields)) if (value === undefined) delete other[key];
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems, message).toContain(message);
      expect(problems, message).toContain(mcpCite);
    }
    const notObject = looseConfig();
    (notObject.mcpServers as Record<string, unknown>).other = "node";
    expect(joined(validateCursorMcpConfig(notObject))).toContain(
      "mcpServers.other: must be an object",
    );
  });

  it("the docs' STDIO example, which has no `type`, is accepted as another server", () => {
    // mcp, the STDIO example `local-server`; its `env` value is elided in the quote, so a
    // documented `${env:NAME}` stands in for it.
    const config = looseConfig();
    config.mcpServers["local-server"] = {
      command: "python",
      args: ["${workspaceFolder}/tools/mcp_server.py"],
      env: { API_KEY: "${env:API_KEY}" },
    };
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it('a `type` other than "stdio" on a command server is refused', () => {
    for (const type of ["http", "sse", "STDIO", "", 1, null, ["stdio"]]) {
      const problems = joined(validateCursorMcpConfig(withOther({ type })));
      expect(problems, JSON.stringify(type)).toContain(
        'mcpServers.other.type: on a command (STDIO) server, if present, must be "stdio"',
      );
      expect(problems, JSON.stringify(type)).toContain(mcpCite);
      expect(problems, JSON.stringify(type)).toContain(`${CURSOR_DOCS.sdk} (${CURSOR_DOCS_VIA})`);
    }
  });

  it("a server with both `command` and `url`, or with neither, is refused", () => {
    const both = withOther({ url: "http://localhost:3000/mcp" });
    const bothProblems = joined(validateCursorMcpConfig(both));
    expect(bothProblems).toContain('mcpServers.other: has both "command" and "url"');
    expect(bothProblems).toContain(MYCO_BOTH_COMMAND_AND_URL_RULING);
    expect(bothProblems).toContain("Myco ruling, not a Cursor rule");
    expect(bothProblems).not.toContain(mcpCite);

    for (const fields of [{}, { type: "stdio", args: ["server.py"] }, { headers: { A: "b" } }]) {
      const config = looseConfig();
      config.mcpServers.other = fields;
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems, JSON.stringify(fields)).toContain(
        'mcpServers.other: has neither "command" nor "url"',
      );
      expect(problems, JSON.stringify(fields)).toContain(mcpCite);
    }
  });
});

describe("mcp.json: remote servers beside myco-gate (coordinator ruling 2026-12-11)", () => {
  const mcpCite = `${CURSOR_DOCS.mcp} (${CURSOR_DOCS_VIA})`;
  /** The built config plus a remote server, `remote`. */
  const withRemote = (server: unknown) => {
    const config = looseConfig() as { mcpServers: Record<string, unknown> };
    config.mcpServers.remote = server;
    return config;
  };

  it("the docs' remote example (`url` and `headers`) is accepted", () => {
    const config = looseConfig() as { mcpServers: Record<string, unknown> };
    config.mcpServers["server-name"] = {
      url: "http://localhost:3000/mcp",
      headers: { API_KEY: "value" },
    };
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it("the docs' static OAuth example (`url` and `auth`) is accepted", () => {
    const config = looseConfig() as { mcpServers: Record<string, unknown> };
    config.mcpServers["oauth-server"] = {
      url: "https://api.example.com/mcp",
      auth: { CLIENT_ID: "...", CLIENT_SECRET: "...", scopes: ["read", "write"] },
    };
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it('`type` "http" or "sse" is accepted on a remote server, and any other `type` refused', () => {
    for (const type of CURSOR_REMOTE_TYPES)
      expect(validateCursorMcpConfig(withRemote({ type, url: "https://x/mcp" })), type).toEqual([]);
    for (const type of ["stdio", "HTTP", "", 1, null, ["http"]]) {
      const problems = joined(validateCursorMcpConfig(withRemote({ type, url: "https://x/mcp" })));
      expect(problems, JSON.stringify(type)).toContain(
        'mcpServers.remote.type: on a remote server, if present, must be "http" or "sse"',
      );
      expect(problems, JSON.stringify(type)).toContain(mcpCite);
    }
  });

  it("the STDIO table is not applied to a remote server: its other fields are accepted unchecked", () => {
    expect(
      validateCursorMcpConfig(
        withRemote({ url: "https://x/mcp", envFile: 3, timeout: "soon", cwd: ["."] }),
      ),
    ).toEqual([]);
  });

  it("documented variables in `url` and `headers` are accepted", () => {
    expect(
      validateCursorMcpConfig(
        withRemote({
          url: "https://${env:MCP_HOST}/mcp",
          headers: { Authorization: "Bearer ${env:MCP_TOKEN}", X: "${workspaceFolderBasename}" },
        }),
      ),
    ).toEqual([]);
  });

  it("a bad interpolation in `url` or in a `headers` value is refused", () => {
    for (const bad of ["${env.HOST}", "${workspaceRoot}", "${ env:HOST }", "${ENV:HOST}"]) {
      const inUrl = joined(validateCursorMcpConfig(withRemote({ url: `https://${bad}/mcp` })));
      expect(inUrl, bad).toContain(
        `mcpServers.remote.url: "${bad}" is not a documented interpolation variable`,
      );
      expect(inUrl, bad).toContain(mcpCite);
      const inHeader = joined(
        validateCursorMcpConfig(withRemote({ url: "https://x/mcp", headers: { API_KEY: bad } })),
      );
      expect(inHeader, bad).toContain(
        `mcpServers.remote.headers.API_KEY: "${bad}" is not a documented interpolation variable`,
      );
    }
    expect(
      joined(validateCursorMcpConfig(withRemote({ url: "https://${env:HOST/mcp" }))),
    ).toContain('mcpServers.remote.url: unclosed "${"');
    expect(
      joined(
        validateCursorMcpConfig(withRemote({ url: "https://x/mcp", headers: { A: "${env:A" } })),
      ),
    ).toContain('mcpServers.remote.headers.A: unclosed "${"');
  });

  it("a non-string header value, or `headers` that is not an object, is refused", () => {
    for (const headers of [{ API_KEY: 1 }, { A: "b", C: null }, { A: ["b"] }, [], "x", null]) {
      const problems = joined(
        validateCursorMcpConfig(withRemote({ url: "https://x/mcp", headers })),
      );
      expect(problems, JSON.stringify(headers)).toContain(
        "mcpServers.remote.headers: must map names to strings",
      );
      expect(problems, JSON.stringify(headers)).toContain(mcpCite);
    }
  });

  it("`auth` that is not an object is refused", () => {
    for (const auth of ["token", [], ["CLIENT_ID"], null, 1]) {
      const problems = joined(validateCursorMcpConfig(withRemote({ url: "https://x/mcp", auth })));
      expect(problems, JSON.stringify(auth)).toContain("mcpServers.remote.auth: must be an object");
      expect(problems, JSON.stringify(auth)).toContain(mcpCite);
    }
  });

  it("documented variables in `auth` are accepted and bad interpolation in `auth` is refused", () => {
    expect(
      validateCursorMcpConfig(
        withRemote({
          url: "https://api.example.com/mcp",
          auth: {
            CLIENT_ID: "${env:MCP_CLIENT_ID}",
            CLIENT_SECRET: "${env:MCP_CLIENT_SECRET}",
            scopes: ["${workspaceFolderBasename}", "read"],
            extra: 1,
            flag: true,
          },
        }),
      ),
    ).toEqual([]);

    const cases: [Record<string, unknown>, string][] = [
      [
        { CLIENT_ID: "${env.CLIENT_ID}" },
        'mcpServers.remote.auth.CLIENT_ID: "${env.CLIENT_ID}" is not a documented interpolation variable',
      ],
      [
        { CLIENT_SECRET: "${workspaceRoot}" },
        'mcpServers.remote.auth.CLIENT_SECRET: "${workspaceRoot}" is not a documented interpolation variable',
      ],
      [
        { scopes: ["${ env:SCOPE }"] },
        'mcpServers.remote.auth.scopes[0]: "${ env:SCOPE }" is not a documented interpolation variable',
      ],
      [{ CLIENT_SECRET: "${env:SECRET" }, 'mcpServers.remote.auth.CLIENT_SECRET: unclosed "${"'],
    ];
    for (const [auth, message] of cases) {
      const problems = joined(validateCursorMcpConfig(withRemote({ url: "https://x/mcp", auth })));
      expect(problems, JSON.stringify(auth)).toContain(message);
      expect(problems, JSON.stringify(auth)).toContain(mcpCite);
    }
  });

  it("fails closed on an empty, null, non-string or array-wrapped `url`", () => {
    for (const url of ["", null, 3, [], ["http://localhost:3000/mcp"], {}]) {
      const problems = joined(validateCursorMcpConfig(withRemote({ url })));
      expect(problems, JSON.stringify(url)).toContain(
        "mcpServers.remote.url: required for a remote server, a non-empty string",
      );
      expect(problems, JSON.stringify(url)).toContain(mcpCite);
    }
  });

  it("a remote server named myco-gate is refused by the myco-gate requirement", () => {
    const config = looseConfig() as { mcpServers: Record<string, unknown> };
    config.mcpServers[CURSOR_MCP_SERVER_NAME] = { url: "http://localhost:3000/mcp" };
    const problems = joined(validateCursorMcpConfig(config));
    expect(problems).toContain("mcpServers.myco-gate.url: must be absent");
    expect(problems).toContain("mcpServers.myco-gate.command: must be");
    expect(problems).toContain(MYCO_REQUIREMENT);
  });
});

describe("mcp.json: the myco-gate requirement (coordinator ruling 2026-12-11)", () => {
  it("refuses a config with no myco-gate", () => {
    const only = withOther();
    delete only.mcpServers[CURSOR_MCP_SERVER_NAME];
    for (const config of [only, { mcpServers: {} }]) {
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems).toContain('mcp.json.mcpServers: no "myco-gate" server');
      expect(problems).toContain(MYCO_REQUIREMENT);
    }
  });

  it("requires exactly one myco-gate entry: a look-alike name is refused, beside it or instead of it", () => {
    for (const name of ["Myco-Gate", "myco_gate", "mycogate", "MYCO GATE"]) {
      const beside = looseConfig();
      beside.mcpServers[name] = looseServer();
      const besideProblems = joined(validateCursorMcpConfig(beside));
      expect(besideProblems, name).toContain(
        `mcpServers.${name}: reads as "myco-gate" but is not that exact name`,
      );
      expect(besideProblems, name).toContain(MYCO_REQUIREMENT);

      const instead = looseConfig();
      instead.mcpServers[name] = looseServer();
      delete instead.mcpServers[CURSOR_MCP_SERVER_NAME];
      const insteadProblems = joined(validateCursorMcpConfig(instead));
      expect(insteadProblems, name).toContain(`mcpServers.${name}: reads as "myco-gate"`);
      expect(insteadProblems, name).toContain('no "myco-gate" server');
    }
  });

  it("validates the myco-gate entry strictly: every field equals the builder's", () => {
    const cases: [(server: Record<string, unknown>) => void, string][] = [
      [(s) => (s.command = "node"), "mcpServers.myco-gate.command: must be"],
      [(s) => (s.args as string[]).push("--verbose"), "mcpServers.myco-gate.args: must be"],
      [(s) => (s.args as string[]).reverse(), "mcpServers.myco-gate.args: must be"],
      [
        (s) => ((s.args as string[])[6] = "${env:OTHER_TASK}"),
        "mcpServers.myco-gate.args: must be",
      ],
      [
        (s) => (s.env = { NODE_OPTIONS: "--require x" }),
        "mcpServers.myco-gate.env: must be absent",
      ],
      [(s) => (s.envFile = ".env"), "mcpServers.myco-gate.envFile: must be absent"],
    ];
    for (const [plant, message] of cases) {
      const config = looseConfig();
      plant(looseServer(config));
      const problems = joined(validateCursorMcpConfig(config));
      expect(problems, message).toContain(message);
      expect(problems, message).toContain(MYCO_REQUIREMENT);
    }
    // Key order does not matter.
    const reordered = looseConfig();
    const { type, command, args } = looseServer(reordered);
    reordered.mcpServers[CURSOR_MCP_SERVER_NAME] = { args, command, type };
    expect(validateCursorMcpConfig(reordered)).toEqual([]);
  });
});

describe("rule file: the builder output passes, and the committed file is the builder output", () => {
  const rule = buildCursorRule();

  it("passes its validator under the committed filename", () => {
    expect(CURSOR_RULE_FILE).toBe("done-requires-verified.mdc");
    expect(validateCursorRule(rule, CURSOR_RULE_FILE)).toEqual([]);
  });

  it("is always applied", () => {
    expect(rule).toMatch(/^---\n(?:.*\n)*?alwaysApply: true\n(?:.*\n)*?---\n/);
  });

  it("the committed rule file equals buildCursorRule() (drift)", () => {
    expect(readFileSync(RULE_PATH, "utf8")).toBe(rule);
  });

  it("carries the done-requires-verified requirement of the Claude Code skill", () => {
    expect(rule).toContain("you may not report done without a `verified` gate verdict");
    expect(rule).toContain("myco_gate_check");
    expect(rule).toContain("`myco-gate` MCP server");
    expect(rule).toContain('Only a result with `"verdict": "verified"` and `"accepted": true`');
    const section = (heading: string) => {
      const start = rule.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      const next = rule.indexOf("\n## ", start + heading.length);
      return rule.slice(start, next === -1 ? undefined : next);
    };
    const refuted = section("## On `refuted`");
    expect(refuted).toContain("The work is not done.");
    expect(refuted).toContain("Do not report done.");
    const uncertain = section("## On `uncertain`");
    expect(uncertain).toContain("This is not done either.");
    expect(uncertain).toContain("`ASSIGNMENT_MISMATCH`");
    expect(uncertain).toContain("Never report it as done.");
    const missing = section("## If the gate is not available");
    expect(missing).toContain("the gate is unavailable. Do not report done.");
  });

  it("the rule body equals the Claude Code SKILL.md body", () => {
    const skillBody = afterFrontmatter(readFileSync(SKILL_PATH, "utf8"));
    expect(skillBody.startsWith("\n# Verify before done\n")).toBe(true);
    expect(afterFrontmatter(rule)).toBe(skillBody);
  });

  it("the rule description equals the Claude Code SKILL.md description", () => {
    const description = (text: string) =>
      text.slice(0, text.indexOf("\n---\n", 4)).match(/^description: (.*)$/m)?.[1];
    const skillDescription = description(readFileSync(SKILL_PATH, "utf8"));
    expect(skillDescription).toContain("You may not report done without a verified verdict");
    expect(description(rule)).toBe(skillDescription);
  });

  it("keeps each instruction the gate relies on, and grants no exception", () => {
    const flat = afterFrontmatter(rule).replace(/\s+/g, " ").trim();
    for (const sentence of [
      "Decide on `accepted` and `reasonCodes`, not on the wording of `reasons`.",
      "Fix the work, save it, then call the gate again.",
      "if it is still `uncertain`, stop and tell the user the task is not verified and why. Never report it as done.",
      "## If the gate is not available If the `myco_gate_check` tool is missing or fails to start, say the task is not verified and that the gate is unavailable. Do not report done.",
    ])
      expect(flat, sentence).toContain(sentence);
    // The last section is the gate-missing one, and nothing follows its last sentence.
    expect(flat.endsWith("the gate is unavailable. Do not report done.")).toBe(true);
    expect(flat).not.toMatch(/\bmay report done\b|\bexception\b|\bunless\b|\bwithout a verdict\b/i);
  });
});

describe("rule file: each listed fault is refused, citing the docs", () => {
  const rule = buildCursorRule();
  const body = rule.slice(rule.indexOf("\n---\n", 4) + 5);
  const rulesCite = `${CURSOR_DOCS.rules} (${CURSOR_DOCS_VIA})`;
  const pluginsCite = `${CURSOR_DOCS.plugins} (${CURSOR_DOCS_VIA})`;
  const withFrontmatter = (lines: string) => `---\n${lines}\n---\n${body}`;

  it("a rule with no frontmatter", () => {
    const problems = joined(validateCursorRule(body, CURSOR_RULE_FILE));
    expect(problems).toContain("rule: no frontmatter");
    expect(problems).toContain(rulesCite);
    // An unclosed block is not frontmatter either.
    expect(joined(validateCursorRule(`---\nalwaysApply: true\n${body}`))).toContain(
      "rule: no frontmatter",
    );
  });

  it("`alwaysApply` that is not a boolean", () => {
    for (const value of ['"true"', "'false'", "1", "[true]", "null", "", "truthy"]) {
      const problems = joined(validateCursorRule(withFrontmatter(`alwaysApply: ${value}`)));
      expect(problems, value).toContain("rule.alwaysApply: must be a boolean");
      expect(problems, value).toContain(pluginsCite);
    }
    // Words a YAML reader may type as booleans, null or floats (yes, no, on, off, y, n in YAML
    // 1.1; True, False, NULL, .inf, .nan in 1.1 and 1.2 alike), which this reader does not type,
    // are refused as syntax on both alwaysApply and description.
    for (const value of [
      "yes",
      "no",
      "No",
      "NO",
      "on",
      "OFF",
      "y",
      "Y",
      "n",
      "N",
      "True",
      "False",
      "FALSE",
      "NULL",
      ".inf",
      "-.inf",
      "+.inf",
      ".Inf",
      ".INF",
      ".nan",
      ".NaN",
      ".NAN",
    ]) {
      const alwaysProblems = joined(validateCursorRule(withFrontmatter(`alwaysApply: ${value}`)));
      expect(alwaysProblems, value).toContain(`rule: frontmatter line 1 ${FRONTMATTER_SUBSET}`);
      expect(alwaysProblems, value).toContain(
        `plain "${value}" may be a boolean, null or float to a YAML reader, and this reader does not type it`,
      );
      const descProblems = joined(
        validateCursorRule(withFrontmatter(`alwaysApply: true\ndescription: ${value}`)),
      );
      expect(descProblems, `description: ${value}`).toContain(
        `rule: frontmatter line 2 ${FRONTMATTER_SUBSET}`,
      );
      expect(descProblems, `description: ${value}`).toContain(
        `plain "${value}" may be a boolean, null or float to a YAML reader, and this reader does not type it`,
      );
    }
  });

  it("an unknown frontmatter key", () => {
    for (const key of ["always_apply", "alwaysapply", "name", "glob"]) {
      const problems = joined(
        validateCursorRule(withFrontmatter(`alwaysApply: true\n${key}: true`)),
      );
      expect(problems, key).toContain(`rule: unknown frontmatter field "${key}"`);
      expect(problems, key).toContain(pluginsCite);
    }
  });

  it("a rule with an `.md` extension", () => {
    const problems = joined(validateCursorRule(rule, "done-requires-verified.md"));
    expect(problems).toContain(
      'rule file "done-requires-verified.md": must use the .mdc extension',
    );
    expect(problems).toContain(rulesCite);
  });

  it("a file named exactly `.mdc` is refused", () => {
    for (const name of [".mdc", "rules/.mdc", ".cursor\\rules\\.mdc"]) {
      const problems = joined(validateCursorRule(rule, name));
      expect(problems, name).toContain(`rule file "${name}": must use the .mdc extension`);
      expect(problems, name).toContain(rulesCite);
    }
    expect(validateCursorRule(rule, "rules/x.mdc")).toEqual([]);
  });

  it("a name that only contains `.mdc`, such as `x.mdc.md`, is refused", () => {
    for (const name of ["x.mdc.md", "x.mdcx", "rules/x.mdc/rule.md"]) {
      const problems = joined(validateCursorRule(rule, name));
      expect(problems, name).toContain(`rule file "${name}": must use the .mdc extension`);
    }
  });

  it("`globs`: any array is accepted, including [], and every element must be a string", () => {
    expect(validateCursorRule(withFrontmatter("globs: []"))).toEqual([]);
    expect(validateCursorRule(withFrontmatter("globs: [src/**]"))).toEqual([]);
    for (const globs of [
      "globs: [1]",
      'globs: ["src/**", 2]',
      "globs: [true]",
      "globs: [null]",
      "globs:\n  - src/**\n  - 3",
      "globs:\n  -",
    ]) {
      const problems = joined(validateCursorRule(withFrontmatter(globs)));
      expect(problems, globs).toContain("rule.globs: must be a string or an array of strings");
      expect(problems, globs).toContain(pluginsCite);
    }
  });

  it("documented field types are accepted and wrong ones refused", () => {
    expect(
      validateCursorRule(
        withFrontmatter('description: "Gate rule"\nalwaysApply: false\nglobs: ["src/**", "*.ts"]'),
      ),
    ).toEqual([]);
    expect(validateCursorRule(withFrontmatter("globs:\n  - src/**\n  - test/**"))).toEqual([]);
    expect(validateCursorRule(withFrontmatter("globs: src/**/*.ts"))).toEqual([]);
    expect(joined(validateCursorRule(withFrontmatter("description: [a, b]")))).toContain(
      "rule.description: must be a string",
    );
    expect(joined(validateCursorRule(withFrontmatter("globs: true")))).toContain(
      "rule.globs: must be a string or an array of strings",
    );
  });

  it("frontmatter that is not valid YAML is refused for its syntax, on its line", () => {
    // The verifier's eight malformed values (round 1), each rejected by a YAML parser, then the
    // bare text line and other malformed lines. Each sits on line 2, after a valid line 1, so
    // no other check (empty frontmatter, types) can refuse it in the syntax check's place.
    const malformed: [string, string][] = [
      ["description: a: b", '": " or a trailing ":" inside a plain value'],
      ['description: "unterminated', 'unterminated " quote'],
      ['description: "a" b', 'text after the closing quote: "b"'],
      ["globs: [a, b", "a flow list with no closing ]"],
      ["globs: [a,", "a flow list with no closing ]"],
      ["globs: [", "a flow list with no closing ]"],
      ["description: {a", 'a plain value may not start with "{"'],
      ["description: ]a", 'a plain value may not start with "]"'],
      ["description: }a", 'a plain value may not start with "}"'],
      ["description: ,a", 'a plain value may not start with ","'],
      ["description: *alias", 'a plain value may not start with "*"'],
      ["description: &a b", 'a plain value may not start with "&"'],
      ["description: !tag a", 'a plain value may not start with "!"'],
      ["description: |", 'a plain value may not start with "|"'],
      ["description: >", 'a plain value may not start with ">"'],
      ["description: `a", 'a plain value may not start with "`"'],
      ["description: @x", 'a plain value may not start with "@"'],
      ["description: %x", 'a plain value may not start with "%"'],
      ["globs: [#a]", 'a plain value may not start with "#"'],
      ["globs: [a #c, b]", "a comment inside a flow list"],
      ["description: ? a", 'a plain value may not start with "? "'],
      ["description: ?", 'a plain value may not start with "? "'],
      ["not a key value line", 'not a "key: value" line'],
      ["alwaysApply:true", 'not a "key: value" line'],
      ["  description: indented", 'not a "key: value" line'],
      ["description: 'it's'", "text after the closing quote"],
      ['description: "bad \\q escape"', 'unsupported escape "\\q"'],
      ["globs: [a, ]", "a trailing comma in a flow list"],
      ["globs: [a, [b]]", '"[" inside a flow list'],
      ["globs: [a] b", "text after the closing ]"],
      ["globs: [a: b]", '": " inside a flow list item'],
      ["globs: [a:]", '": " inside a flow list item'],
      [
        "description: Verify before done: call the gate",
        '": " or a trailing ":" inside a plain value',
      ],
      ["description: trailing:", '": " or a trailing ":" inside a plain value'],
      ["description: - item", 'a plain value may not start with "- "'],
      [
        "description: 2026-12-11",
        'plain "2026-12-11" starts like a number but is not a plain decimal',
      ],
      ["- item", "a list item that does not follow a `key:` line"],
    ];
    for (const [line, reason] of malformed) {
      const problems = joined(validateCursorRule(withFrontmatter(`alwaysApply: true\n${line}`)));
      expect(problems, line).toContain(`rule: frontmatter line 2 ${FRONTMATTER_SUBSET}: ${reason}`);
    }
    // A block list at two indents.
    expect(
      joined(validateCursorRule(withFrontmatter("alwaysApply: true\nglobs:\n  - a\n    - b"))),
    ).toContain(`rule: frontmatter line 4 ${FRONTMATTER_SUBSET}: list items at different indents`);
  });

  it("a plain `description` that starts with a digit and has a blank inside is a string", () => {
    for (const description of [
      "3 rules for done",
      "2-space indentation for TypeScript",
      "100% of tasks need a verdict",
      "1.5 checks per task",
    ])
      expect(
        validateCursorRule(withFrontmatter(`description: ${description}\nalwaysApply: true`)),
        description,
      ).toEqual([]);
    // Still refused: no blank inside (a YAML reader may type it), or a leading date (a YAML 1.1
    // timestamp may hold a blank).
    for (const description of [
      "1e3",
      "0x1F",
      "100%",
      "2026-12-11 10:00:00",
      "2026-12-11T10:00:00 Z",
      "2026-12-11 notes",
      "2026-1-1 10:00:00",
      "2026-12-1 10:00:00",
      "2026-1-12 10:00:00",
      "-2026-12-11 10:00:00",
      "+2026-12-11 10:00:00",
      "-2026-1-1 10:00:00",
    ]) {
      const problems = joined(
        validateCursorRule(withFrontmatter(`alwaysApply: true\ndescription: ${description}`)),
      );
      expect(problems, description).toContain(
        `rule: frontmatter line 2 ${FRONTMATTER_SUBSET}: plain "${description}" starts like a number but is not a plain decimal`,
      );
    }
  });

  it("valid YAML inside the subset is read as YAML reads it", () => {
    for (const lines of [
      "# a comment\nalwaysApply: true # trailing comment",
      "description: 'it''s quoted'\nalwaysApply: false",
      'description: "say \\"done\\" only when verified"\nalwaysApply: true',
      "description: fix #123 later\nalwaysApply: true",
      "globs:\n- src/**\n- '*.ts'",
      "globs: src/**/*.{ts,tsx}",
      "globs: [\"a,b\", 'c']",
      "description: ''",
      "description: use the [x] tool, then stop",
    ])
      expect(validateCursorRule(withFrontmatter(lines)), lines).toEqual([]);
  });

  it("fails closed on malformed, empty and array-wrapped input", () => {
    for (const input of [undefined, null, "", 0, [], [rule], { rule }])
      expect(validateCursorRule(input).length, JSON.stringify(input)).toBeGreaterThan(0);
    expect(validateCursorRule(rule, "")).not.toEqual([]);
    expect(validateCursorRule(withFrontmatter("alwaysApply: true\nalwaysApply: true"))).not.toEqual(
      [],
    );
    expect(validateCursorRule("---\n---\n")).not.toEqual([]);
  });
});

describe("the resolved gate command starts, with this checkout substituted", () => {
  const env = {
    [CURSOR_ENV.checkout]: REPO_ROOT,
    [CURSOR_ENV.evidenceRoot]: join(REPO_ROOT, "runs/gate"),
    [CURSOR_ENV.task]: "df-s01",
    [CURSOR_ENV.run]: "r1",
  };
  const server = buildCursorMcpConfig().mcpServers[CURSOR_MCP_SERVER_NAME]!;
  const context = { env, workspaceFolder: REPO_ROOT };
  const command = resolveCursorVariables(server.command, context);
  const args = server.args.map((arg) => resolveCursorVariables(arg, context));

  it("every reference resolves", () => {
    expect([command, ...args].join(" ")).not.toContain("${");
    expect(command).toBe(join(REPO_ROOT, "node_modules/.bin/tsx"));
    expect(existsSync(command)).toBe(true);
    expect(args[0]).toBe(join(REPO_ROOT, "scripts/myco-gate.ts"));
    expect(statSync(args[0]!).isFile()).toBe(true);
    expect(args.slice(1)).toEqual([
      "mcp",
      "--evidence-root",
      env.MYCO_EVIDENCE_ROOT,
      "--task",
      "df-s01",
      "--run",
      "r1",
    ]);
  });

  it("the test's resolve helper leaves an unset variable as is (what Cursor does is open)", () => {
    expect(resolveCursorVariables(server.command, { env: {} })).toBe(server.command);
  });

  it("the gate exits 0 with --help, showing its usage, within 30 s", () => {
    // tsx keeps its IPC pipe under $TMPDIR; give the child its own short temp dir.
    const childTmp = tempDir("cur-");
    try {
      const child = spawnSync(command, [...args, "--help"], {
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

  it("in the builder output: no absolute path, no home directory, no ${userHome}", () => {
    for (const text of [...strings(buildCursorMcpConfig()), ...buildCursorRule().split("\n")]) {
      expect(isAbsolute(text) && !/^https?:/.test(text), text).toBe(false);
      expect(text, text).not.toMatch(ABSOLUTE_OR_HOME);
      expect(text, text).not.toContain("${userHome}");
    }
  });

  it("in any file under integrations/", () => {
    const files = walk(INTEGRATIONS).filter((path) => statSync(path).isFile());
    expect(files).toEqual(expect.arrayContaining([RULE_PATH, README]));
    const offenders = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          ABSOLUTE_OR_HOME.test(line) ? [`${relative(REPO_ROOT, file)}:${i + 1}: ${line}`] : [],
        ),
    );
    expect(offenders).toEqual([]);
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

  it("the builder outputs name neither", () => {
    expect(JSON.stringify(buildCursorMcpConfig())).not.toMatch(VERIFY_NAMES);
    expect(buildCursorRule()).not.toMatch(VERIFY_NAMES);
    expect(CURSOR_RULE_FILE).not.toMatch(VERIFY_NAMES);
  });

  it("the check bites", () => {
    expect(["myco", "verify.mdc"].join("-")).toMatch(VERIFY_NAMES);
  });
});

describe("integration files", () => {
  it("no mcp.json is committed under integrations/ or at the repo's .cursor/", () => {
    const found = walk(INTEGRATIONS)
      .filter((path) => /^\.?mcp\.json$/.test(path.split(/[\\/]/).pop() ?? ""))
      .map((path) => relative(REPO_ROOT, path));
    expect(found).toEqual([]);
    expect(existsSync(join(REPO_ROOT, ".cursor", "mcp.json"))).toBe(false);
  });

  it("the README's mcp.json block is the builder output", () => {
    const text = readFileSync(README, "utf8");
    const block = text.match(/```json\n([\s\S]*?)\n```/);
    expect(block, "README has a ```json block").not.toBeNull();
    expect(JSON.parse(block![1]!)).toEqual(buildCursorMcpConfig());
  });

  it("the README gives the install steps, the variables and the sources", () => {
    const text = readFileSync(README, "utf8");
    expect(text).toContain(`.cursor/rules/${CURSOR_RULE_FILE}`);
    expect(text).toContain("<project>/.cursor/mcp.json");
    for (const name of Object.values(CURSOR_ENV)) expect(text, name).toContain(name);
    expect(text).toMatch(/^## Sources$/m);
    for (const url of Object.values(CURSOR_DOCS)) expect(text, url).toContain(url);
    expect(text).toContain(CURSOR_DOCS_VIA);
    expect(text).toContain("AGENTS.md");
  });
});
