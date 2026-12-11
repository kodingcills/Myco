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
  FRONTMATTER_SUBSET,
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
    });
  });

  it("the stdio field list is the docs table, and the frontmatter fields are the plugins reference", () => {
    expect(CURSOR_STDIO_FIELDS).toEqual(["type", "command", "args", "env", "envFile"]);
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

  it("validates every server's fields against the STDIO table", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ cwd: "." }, 'mcpServers.other: unknown field "cwd"'],
      [{ url: "http://localhost:3000/mcp" }, 'mcpServers.other: unknown field "url"'],
      [{ type: "sse" }, 'mcpServers.other.type: required, must be "stdio"'],
      [{ type: undefined }, 'mcpServers.other.type: required, must be "stdio"'],
      [{ command: "" }, "mcpServers.other.command: required, a non-empty string"],
      [{ args: "server.py" }, "mcpServers.other.args: must be an array of strings"],
      [{ env: { A: 1 } }, "mcpServers.other.env: must map names to strings"],
      [{ envFile: "" }, "mcpServers.other.envFile: must be a non-empty path"],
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
    // Words that YAML 1.1 reads as booleans and YAML 1.2 does not are refused as syntax.
    for (const value of ["yes", "True", "on", "OFF"]) {
      const problems = joined(validateCursorRule(withFrontmatter(`alwaysApply: ${value}`)));
      expect(problems, value).toContain(`rule: frontmatter line 1 ${FRONTMATTER_SUBSET}`);
      expect(problems, value).toContain("has a different type in different YAML versions");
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
      ["description: {a", 'a plain value may not start with "{"'],
      ["description: *alias", 'a plain value may not start with "*"'],
      ["description: @x", 'a plain value may not start with "@"'],
      ["description: %x", 'a plain value may not start with "%"'],
      ["not a key value line", 'not a "key: value" line'],
      ["alwaysApply:true", 'not a "key: value" line'],
      ["  description: indented", 'not a "key: value" line'],
      ["description: 'it's'", "text after the closing quote"],
      ['description: "bad \\q escape"', 'unsupported escape "\\q"'],
      ["globs: [a, ]", "a trailing comma in a flow list"],
      ["globs: [a, [b]]", '"[" inside a flow list'],
      ["globs: [a] b", "text after the closing ]"],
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
