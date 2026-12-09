/**
 * #669 slice 1 (M2 R8 reach): the Claude Code `verify-before-done` plugin's contract, pinned as
 * code before any wiring file is written.
 *
 * Field lists are the documented ones, fetched 2026-12-09 from
 *   https://code.claude.com/docs/en/plugins-reference        (plugin.json, userConfig)
 *   https://code.claude.com/docs/en/plugins/marketplace-reference (marketplace.json)
 *   https://code.claude.com/docs/en/mcp                      (MCP server entries)
 * and live in `src/integrations/claude-code.ts`.
 *
 * Offline: no network, no Claude Code. The gate is spawned directly by this test.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMarketplaceManifest,
  buildMcpServerEntry,
  buildPluginManifest,
  DOCS,
  DOCS_FETCHED,
  MARKETPLACE_ENTRY_FIELDS,
  MARKETPLACE_FIELDS,
  MCP_SERVER_NAME,
  MCP_STDIO_FIELDS,
  PLUGIN_FIELDS,
  PLUGIN_NAME,
  substituteUserConfig,
  USER_CONFIG_KEYS,
  USER_CONFIG_OPTION_FIELDS,
  userConfigRef,
  validateMarketplaceManifest,
  validateMcpServerEntry,
  validatePluginManifest,
} from "../../src/integrations/claude-code.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const INTEGRATIONS = join(REPO_ROOT, "integrations");
const SKILL = join(INTEGRATIONS, "claude-code/skills/verify-before-done/SKILL.md");

const clone = <T>(value: T): T => structuredClone(value);

describe("documented field lists (source and fetch date)", () => {
  it("cite the official docs fetched 2026-12-09", () => {
    expect(DOCS_FETCHED).toBe("2026-12-09");
    for (const url of Object.values(DOCS))
      expect(url).toMatch(/^https:\/\/code\.claude\.com\/docs\/en\//);
  });

  it("hold the fields the builders use and not the classic misspellings", () => {
    expect(PLUGIN_FIELDS).toEqual(expect.arrayContaining(["name", "userConfig", "mcpServers"]));
    expect(PLUGIN_FIELDS).not.toContain("user_config");
    expect(MARKETPLACE_FIELDS).toEqual(expect.arrayContaining(["name", "owner", "plugins"]));
    expect(MARKETPLACE_ENTRY_FIELDS).toEqual(expect.arrayContaining(["name", "source"]));
    expect(MARKETPLACE_ENTRY_FIELDS).not.toContain("icon"); // directory-listing field
    expect(MCP_STDIO_FIELDS).toEqual(["type", "command", "args", "env", "timeout", "alwaysLoad"]);
    expect(USER_CONFIG_OPTION_FIELDS).toEqual(
      expect.arrayContaining(["type", "title", "description", "required", "sensitive"]),
    );
  });
});

describe("each builder's output passes its validator", () => {
  it("MCP server entry", () => {
    expect(validateMcpServerEntry(buildMcpServerEntry())).toEqual([]);
  });
  it("plugin manifest", () => {
    const manifest = buildPluginManifest();
    expect(manifest.name).toBe(PLUGIN_NAME);
    expect(manifest.mcpServers?.[MCP_SERVER_NAME]).toEqual(buildMcpServerEntry());
    expect(validatePluginManifest(manifest)).toEqual([]);
  });
  it("marketplace manifest", () => {
    const manifest = buildMarketplaceManifest();
    expect(manifest.plugins.map((p) => p.name)).toEqual([PLUGIN_NAME]);
    expect(validateMarketplaceManifest(manifest)).toEqual([]);
  });
});

describe("spec #589 §3.1: the plugin reaches the gate only, never `myco verify`", () => {
  // The generated manifests will live under `integrations/`, outside the roots the verify
  // surface test scans, so the boundary is pinned on the builders' output here as well.
  const VERIFY_NAMES = /verify-run|myco-verify/;
  const outputs = {
    entry: buildMcpServerEntry(),
    plugin: buildPluginManifest(),
    marketplace: buildMarketplaceManifest(),
  };

  it("the plugin is named after #669, not after the operator-only verify entry", () => {
    expect(PLUGIN_NAME).toBe("verify-before-done");
  });

  it("no builder output names the verify entry script or the verify module", () => {
    for (const [name, value] of Object.entries(outputs))
      expect(JSON.stringify(value), name).not.toMatch(VERIFY_NAMES);
  });

  it("the server entry launches the gate's MCP mode and passes no `verify` argument", () => {
    const { args } = outputs.entry;
    expect(args?.[0]).toMatch(/\/scripts\/myco-gate\.ts$/);
    expect(args?.[1]).toBe("mcp");
    expect(args).not.toContain("verify");
  });

  it("the check bites: a plugin named after the verify entry is reported", () => {
    const planted = { ...outputs.plugin, name: ["myco", "verify"].join("-") };
    expect(JSON.stringify(planted)).toMatch(VERIFY_NAMES);
  });
});

describe("a misspelled or unknown field fails, cited against the documented list", () => {
  const cite = new RegExp(`documented field list, .*fetched ${DOCS_FETCHED}`);

  it("MCP entry: `arg` for `args`, and undocumented `cwd`", () => {
    const { args, ...rest } = buildMcpServerEntry();
    const misspelled = validateMcpServerEntry({ ...rest, arg: args });
    expect(misspelled.join("\n")).toMatch(/unknown field "arg"/);
    expect(misspelled.join("\n")).toContain(DOCS.mcp);
    expect(misspelled.join("\n")).toMatch(cite);
    const cwd = validateMcpServerEntry({ ...buildMcpServerEntry(), cwd: "." });
    expect(cwd.join("\n")).toMatch(/unknown field "cwd"/);
  });

  it("plugin: `user_config` for `userConfig`, and `mcp_servers` for `mcpServers`", () => {
    const { userConfig, mcpServers, ...rest } = buildPluginManifest();
    const problems = validatePluginManifest({
      ...rest,
      user_config: userConfig,
      mcp_servers: mcpServers,
    }).join("\n");
    expect(problems).toMatch(/plugin: unknown field "user_config"/);
    expect(problems).toMatch(/plugin: unknown field "mcp_servers"/);
    expect(problems).toContain(DOCS.plugin);
    expect(problems).toMatch(cite);
  });

  it("plugin: a userConfig option with `titel` (options are strict)", () => {
    const manifest = clone(buildPluginManifest()) as unknown as {
      userConfig: Record<string, Record<string, unknown>>;
    };
    const option = manifest.userConfig[USER_CONFIG_KEYS.task]!;
    option.titel = option.title;
    delete option.title;
    const problems = validatePluginManifest(manifest).join("\n");
    expect(problems).toMatch(/userConfig\.task: unknown field "titel"/);
    expect(problems).toMatch(/userConfig\.task\.title: must be a non-empty string/);
  });

  it("plugin: a server reading an undeclared user_config key", () => {
    const manifest = clone(buildPluginManifest());
    manifest.mcpServers![MCP_SERVER_NAME]!.args.push("--audit", userConfigRef("audit_log"));
    expect(validatePluginManifest(manifest).join("\n")).toMatch(
      /\$\{user_config\.audit_log\} is not a declared userConfig option/,
    );
  });

  it("marketplace: `plugin` for `plugins`, and an entry with `souce`", () => {
    const { plugins, ...rest } = buildMarketplaceManifest();
    const top = validateMarketplaceManifest({ ...rest, plugin: plugins }).join("\n");
    expect(top).toMatch(/marketplace: unknown field "plugin"/);
    expect(top).toContain(DOCS.marketplace);

    const manifest = clone(buildMarketplaceManifest()) as unknown as {
      plugins: Record<string, unknown>[];
    };
    const entry = manifest.plugins[0]!;
    entry.souce = entry.source;
    delete entry.source;
    const problems = validateMarketplaceManifest(manifest).join("\n");
    expect(problems).toMatch(/plugins\[0\]: unknown field "souce"/);
    expect(problems).toMatch(cite);
  });

  it("reserved names and a parent-directory source are refused", () => {
    expect(
      validatePluginManifest({ ...buildPluginManifest(), name: "claude-verify" }).join("\n"),
    ).toMatch(/reserved plugin name/);
    expect(
      validateMarketplaceManifest({
        ...buildMarketplaceManifest(),
        name: "claude-plugins-official",
      }).join("\n"),
    ).toMatch(/is reserved/);
    const manifest = clone(buildMarketplaceManifest());
    manifest.plugins[0]!.source = "./../elsewhere";
    expect(validateMarketplaceManifest(manifest).join("\n")).toMatch(/\.source/);
  });
});

describe("the MCP entry resolves to the real gate in this repo, and it starts", () => {
  const values = {
    [USER_CONFIG_KEYS.checkout]: REPO_ROOT,
    [USER_CONFIG_KEYS.evidenceRoot]: join(REPO_ROOT, "runs/gate"),
    [USER_CONFIG_KEYS.task]: "df-s01",
    [USER_CONFIG_KEYS.run]: "r1",
  };
  const entry = buildMcpServerEntry();
  const command = substituteUserConfig(entry.command, values);
  const args = entry.args.map((arg) => substituteUserConfig(arg, values));

  it("every user_config reference is filled from the plugin's userConfig", () => {
    const declared = Object.keys(buildPluginManifest().userConfig ?? {});
    expect(declared.sort()).toEqual(Object.values(USER_CONFIG_KEYS).sort());
    expect([command, ...args].join(" ")).not.toContain("${");
  });

  it("command is this checkout's tsx and the script is scripts/myco-gate.ts in `mcp` mode", () => {
    expect(command).toBe(join(REPO_ROOT, "node_modules/.bin/tsx"));
    expect(existsSync(command)).toBe(true);
    expect(args[0]).toBe(join(REPO_ROOT, "scripts/myco-gate.ts"));
    expect(statSync(args[0]!).isFile()).toBe(true);
    expect(args.slice(1)).toEqual([
      "mcp",
      "--evidence-root",
      values.evidence_root,
      "--task",
      "df-s01",
      "--run",
      "r1",
    ]);
  });

  it("the gate exits 0 with --help within a bounded time, spawned directly", () => {
    // Same command and args Claude Code would run, plus the gate's documented --help.
    const child = spawnSync(command, [...args, "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(child.error).toBeUndefined();
    expect(child.signal).toBeNull();
    expect(child.status).toBe(0);
    expect(child.stdout).toContain("myco-gate mcp   --evidence-root <dir> --task <id> --run <id>");
  }, 40_000);
});

describe("no absolute or home paths", () => {
  const ABSOLUTE_OR_HOME =
    /(^|[\s"'`(=])(\/(Users|home|root|tmp|private|var|opt)\/|~\/|\$HOME\b|[A-Za-z]:\\)/;

  /** Every string in a JSON-like value. */
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(strings)
        : value !== null && typeof value === "object"
          ? Object.entries(value).flatMap(([k, v]) => [k, ...strings(v)])
          : [];

  it("in any builder output: no string starts at / and none names a home dir", () => {
    for (const output of [
      buildMcpServerEntry(),
      buildPluginManifest(),
      buildMarketplaceManifest(),
    ]) {
      for (const text of strings(output)) {
        expect(isAbsolute(text) && !/^https?:/.test(text), text).toBe(false);
        expect(text, text).not.toMatch(ABSOLUTE_OR_HOME);
      }
    }
  });

  it("in any file under integrations/", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, name.name);
        if (name.isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(INTEGRATIONS);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const offenders = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          ABSOLUTE_OR_HOME.test(line) ? [`${relative(REPO_ROOT, file)}:${i + 1}: ${line}`] : [],
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("the matcher catches the paths it is meant to catch", () => {
    // A macOS home sample is assembled so this file never matches test/no-home-paths.test.ts.
    const macHome = `"${["", "Users", "x", ""].join("/")}"`;
    for (const bad of ["/home/x/Myco", "see ~/.claude", "$HOME/Myco", macHome, "C:\\Myco"])
      expect(bad, bad).toMatch(ABSOLUTE_OR_HOME);
    for (const ok of [
      "./integrations/claude-code",
      `${userConfigRef("myco_checkout")}/scripts`,
      "https://code.claude.com/docs/en/mcp",
    ])
      expect(ok, ok).not.toMatch(ABSOLUTE_OR_HOME);
  });
});

describe("integration files", () => {
  it("SKILL.md carries the done-requires-verified rule", () => {
    const text = readFileSync(SKILL, "utf8");
    expect(text).toMatch(/^---\nname: verify-before-done\ndescription: .+\n---\n/);
    expect(text).toContain("you may not report done without a `verified` gate verdict");
    expect(text).toMatch(/## On `refuted`/);
    expect(text).toMatch(/## On `uncertain`/);
    expect(text).toContain("myco_gate_check");
  });

  it("no MCP wiring or manifest file is committed in this slice", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, name.name);
        if (name.isDirectory()) walk(path);
        else if (/^(\.mcp\.json|plugin\.json|marketplace\.json)$/.test(name.name)) found.push(path);
      }
    };
    walk(INTEGRATIONS);
    expect(found).toEqual([]);
  });
});
