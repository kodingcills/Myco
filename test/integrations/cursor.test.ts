/**
 * #669, Cursor slice: wire Myco's gate into Cursor so the agent may not report done without a
 * `verified` gate verdict. Pinned as code before any user writes a config file.
 *
 * Every rule checked here is quoted from Cursor's docs, via Context7 /websites/cursor,
 * retrieved 2026-12-11:
 *   https://cursor.com/docs/mcp                (mcp.json, stdio fields, interpolation)
 *   https://cursor.com/docs/rules              (.cursor/rules, .mdc, frontmatter behaviour)
 *   https://cursor.com/docs/reference/plugins  (rule frontmatter field types)
 * and lives in `src/integrations/cursor.ts`.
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
  CURSOR_RULE_FILE,
  CURSOR_RULE_FRONTMATTER_FIELDS,
  CURSOR_STDIO_FIELDS,
  envRef,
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
    });
  });

  it("the stdio field list is the docs table, and the frontmatter fields are the plugins reference", () => {
    expect(CURSOR_STDIO_FIELDS).toEqual(["type", "command", "args", "env", "envFile"]);
    expect(CURSOR_RULE_FRONTMATTER_FIELDS).toEqual(["description", "alwaysApply", "globs"]);
  });
});

describe("mcp.json: the builder output passes, and starts the gate's MCP mode", () => {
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

  it('a missing `type`, or a `type` other than "stdio"', () => {
    const missing = looseConfig();
    delete looseServer(missing).type;
    const noType = joined(validateCursorMcpConfig(missing));
    expect(noType).toMatch(/mcpServers\.myco-gate\.type: required, must be "stdio"/);
    expect(noType).toContain(mcpCite);

    for (const type of ["sse", "http", "STDIO", 1]) {
      const other = looseConfig();
      looseServer(other).type = type;
      expect(joined(validateCursorMcpConfig(other)), String(type)).toMatch(
        /mcpServers\.myco-gate\.type: required, must be "stdio"/,
      );
    }
  });

  it("a missing `command`", () => {
    const config = looseConfig();
    delete looseServer(config).command;
    const problems = joined(validateCursorMcpConfig(config));
    expect(problems).toMatch(/mcpServers\.myco-gate\.command: required, a non-empty string/);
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
    for (const bad of ["${user_config.task}", "${env.NAME}", "${workspaceRoot}", "${env:}"]) {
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
    const config = looseConfig();
    (looseServer(config).args as string[]).push(
      "${env:HOME_DIR}",
      "${userHome}",
      "${workspaceFolder}",
      "${workspaceFolderBasename}",
      "${pathSeparator}",
      "${/}",
    );
    looseServer(config).env = { A: "${workspaceFolder}${/}x" };
    looseServer(config).envFile = ".env.myco";
    expect(validateCursorMcpConfig(config)).toEqual([]);
  });

  it("a variable in a field Cursor does not resolve (envFile) is refused", () => {
    const config = looseConfig();
    looseServer(config).envFile = "${workspaceFolder}/.env.myco";
    expect(joined(validateCursorMcpConfig(config))).toMatch(
      /envFile: Cursor resolves variables only in command, args, env, url and headers/,
    );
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
    for (const value of ['"true"', "yes", "1", "True", "[true]"]) {
      const problems = joined(validateCursorRule(withFrontmatter(`alwaysApply: ${value}`)));
      expect(problems, value).toContain("rule.alwaysApply: must be a boolean");
      expect(problems, value).toContain(pluginsCite);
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

  it("fails closed on malformed, empty and array-wrapped input", () => {
    for (const input of [undefined, null, "", 0, [], [rule], { rule }])
      expect(validateCursorRule(input).length, JSON.stringify(input)).toBeGreaterThan(0);
    expect(validateCursorRule(rule, "")).not.toEqual([]);
    expect(validateCursorRule(withFrontmatter("not a key value line"))).not.toEqual([]);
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

  it("an unset variable is left as is, so it can never start a different command", () => {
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
