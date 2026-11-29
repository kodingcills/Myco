/**
 * #740: `myco-gate` installs without cloning the repo.
 *
 * The tarball `pnpm pack:myco-gate` builds is the artifact npm would publish. These tests
 * install it with npm, offline, into a temporary directory outside the repo (the "clean
 * machine"), then start the gate from there two ways: as the package's `bin`, and as the
 * Claude Code plugin's MCP server with `userConfig` values filled in the way Claude Code fills
 * them. No network, no model, no registry.
 */
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type PackResult, packMycoGate, REPO_ROOT } from "../../scripts/pack-myco-gate.ts";
import { mcpStdio } from "../../src/baseline/mcp-stdio.ts";
import type { GateResult } from "../../src/gate/api.ts";
import { GATE_TOOL, serverInstructions, toolDefinitions } from "../../src/gate/mcp-server.ts";
import { S01_ITEMS, S02_PERSISTED, todoStore, writeState } from "../gate/helpers.ts";

const STORE = ".myco-todo.json";
const PACKAGE_JSON = JSON.parse(
  readFileSync(join(REPO_ROOT, "packages/myco-gate/package.json"), "utf8"),
) as Record<string, unknown>;

type Mcp = ReturnType<typeof mcpStdio>;
type CallResult = { structuredContent: GateResult; isError: boolean };
interface McpServerEntry {
  type: string;
  command: string;
  args: string[];
}
interface PluginManifest {
  name: string;
  version: string;
  userConfig: Record<
    string,
    { type: string; title: string; description: string; required?: boolean }
  >;
  mcpServers: Record<string, McpServerEntry>;
}

let packed: PackResult;
/** The clean machine: a directory outside the repo, with the package installed into it. */
let machine: string;
/** The installed package root (what Claude Code calls `${CLAUDE_PLUGIN_ROOT}`). */
let installed: string;
let evidence: string;

/** A minimal environment: this Node on PATH, HOME in the clean machine, nothing else. */
function machineEnv(): NodeJS.ProcessEnv {
  return {
    PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    HOME: machine,
  };
}

beforeAll(async () => {
  packed = await packMycoGate({ outDir: mkdtempSync(join(tmpdir(), "myco-gate-tgz-")) });
  machine = mkdtempSync(join(tmpdir(), "myco-gate-clean-"));
  execFileSync(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--prefix",
      machine,
      packed.tarball,
    ],
    {
      cwd: machine,
      env: {
        ...machineEnv(),
        npm_config_offline: "true",
        npm_config_cache: join(machine, ".npm-cache"),
        npm_config_userconfig: join(machine, ".npmrc"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  installed = join(machine, "node_modules", "myco-gate");
  evidence = join(machine, "evidence");
  writeState(evidence, "run-ok", STORE, todoStore(S01_ITEMS));
  writeState(evidence, "run-dropped", STORE, todoStore(S02_PERSISTED));
}, 120_000);

/** Start a server on the clean machine, run `body` against it, and expect a clean exit. */
async function withServer(
  command: string,
  args: readonly string[],
  body: (client: Mcp) => Promise<void>,
): Promise<void> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    cwd: machine,
    env: machineEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const client = mcpStdio(child.stdin, child.stdout);
  try {
    await body(client);
  } finally {
    client.close();
    child.stdin.end();
  }
  expect({ code: await exited, stderr }).toEqual({ code: 0, stderr: "" });
}

async function call(client: Mcp, taskId: string, runId: string): Promise<CallResult> {
  return (await client.request("tools/call", {
    name: GATE_TOOL,
    arguments: { taskId, runId },
  })) as CallResult;
}

/** Claude Code's substitution syntax, `${NAME}`, built so it is not mistaken for a template. */
function placeholder(name: string): string {
  return `$\{${name}}`;
}

/** Fill `${CLAUDE_PLUGIN_ROOT}` and `${user_config.KEY}` as Claude Code does; unknown names throw. */
function expand(value: string, root: string, userConfig: Record<string, string>): string {
  return value.replace(/\$\{([^}]*)\}/g, (_, name: string) => {
    if (name === "CLAUDE_PLUGIN_ROOT") return root;
    const key = name.startsWith("user_config.") ? name.slice("user_config.".length) : undefined;
    const filled = key === undefined ? undefined : userConfig[key];
    if (filled === undefined) throw new Error(`no value for \${${name}}`);
    return filled;
  });
}

describe("the myco-gate package (#740)", () => {
  it("holds the bundle, the plugin manifest, README, LICENSE and package.json, and nothing else", () => {
    expect(packed.files).toEqual([
      ".claude-plugin/plugin.json",
      "LICENSE",
      "README.md",
      "dist/myco-gate.mjs",
      "package.json",
    ]);
    expect(PACKAGE_JSON.name).toBe("myco-gate");
    expect(PACKAGE_JSON.bin).toEqual({ "myco-gate": "dist/myco-gate.mjs" });
    // Installs offline and runs nothing at install time (Claude Code never runs install scripts).
    expect(PACKAGE_JSON).not.toHaveProperty("dependencies");
    expect(PACKAGE_JSON).not.toHaveProperty("scripts");
    // Not published by this change: npm publish refuses a private package.
    expect(PACKAGE_JSON.private).toBe(true);
  });

  it("bundles the repo's gate entry, inlines every import but node: builtins, and has no grader code", () => {
    expect(packed.inputs).toEqual(
      expect.arrayContaining([
        "scripts/myco-gate.ts",
        "src/gate/cli.ts",
        "src/gate/gate.ts",
        "src/gate/mcp-server.ts",
        "src/gate/stdio-frame.ts",
      ]),
    );
    expect(packed.inputs.filter((input) => input.startsWith("src/benchmark/"))).toEqual([]);
    expect(packed.imports.length).toBeGreaterThan(0);
    expect(packed.imports.filter((path) => !path.startsWith("node:"))).toEqual([]);
  });

  it("refuses to pack a bundle that reaches grader code", async () => {
    await expect(
      packMycoGate({
        outDir: mkdtempSync(join(tmpdir(), "myco-gate-tgz-")),
        entry: join(REPO_ROOT, "test/packaging/fixtures/imports-grader.ts"),
      }),
    ).rejects.toThrow("may not contain grader code: src/benchmark/grade/row.ts");
  });

  it.each([["package.json"], [".claude-plugin/plugin.json"]])(
    "refuses to pack when %s has a version other than the server's",
    async (file) => {
      const copy = mkdtempSync(join(tmpdir(), "myco-gate-src-"));
      cpSync(join(REPO_ROOT, "packages/myco-gate"), copy, { recursive: true });
      const path = join(copy, file);
      const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify({ ...manifest, version: "9.9.9" }));
      await expect(
        packMycoGate({ outDir: mkdtempSync(join(tmpdir(), "myco-gate-tgz-")), packageDir: copy }),
      ).rejects.toThrow("must both equal the server's");
    },
  );
});

describe("on a clean machine with no Myco checkout (#740 acceptance)", () => {
  it("installs outside the repo, with no path back into it", () => {
    expect(relative(REPO_ROOT, machine).startsWith("..")).toBe(true);
    const bundle = readFileSync(join(installed, "dist/myco-gate.mjs"), "utf8");
    expect(bundle.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(bundle).not.toContain(REPO_ROOT);
  });

  it("the installed bin starts the gate, which answers tool calls for its one assigned trial", async () => {
    const bin = join(machine, "node_modules", ".bin", "myco-gate");
    await withServer(
      bin,
      ["mcp", "--evidence-root", evidence, "--task", "df-s01", "--run", "run-ok"],
      async (client) => {
        const init = (await client.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
        })) as { serverInfo: { name: string; version: string }; instructions: string };
        expect(init.serverInfo).toEqual({ name: "myco-gate", version: PACKAGE_JSON.version });
        // The packaged server is the repo's gate, not a copy that drifted.
        expect(init.instructions).toBe(serverInstructions());
        await client.notify("notifications/initialized");
        const listed = (await client.request("tools/list", {})) as { tools: unknown[] };
        expect(listed.tools).toEqual(JSON.parse(JSON.stringify(toolDefinitions())));

        const verified = await call(client, "df-s01", "run-ok");
        expect(verified.structuredContent).toMatchObject({ verdict: "verified", accepted: true });
        expect(verified.isError).toBe(false);
        // Bound to one trial: any other task is refused, exactly as from a checkout.
        const other = await call(client, "df-s02", "run-dropped");
        expect(other.structuredContent.reasonCodes).toContain("ASSIGNMENT_MISMATCH");
        expect(other.isError).toBe(true);
      },
    );
  }, 60_000);

  it("the installed bin has no task or run baked in: without --task and --run it refuses to start", () => {
    const bin = join(machine, "node_modules", ".bin", "myco-gate");
    let status: number | null = null;
    try {
      execFileSync(bin, ["mcp", "--evidence-root", evidence], {
        cwd: machine,
        env: machineEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      status = 0;
    } catch (error) {
      status = (error as { status: number | null }).status;
    }
    expect(status).toBe(3);
  });
});

describe("the Claude Code marketplace and plugin (#740)", () => {
  const marketplace = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin/marketplace.json"), "utf8"),
  ) as {
    name: string;
    owner: { name: string };
    plugins: { name: string; source: unknown }[];
  };

  it("the repo marketplace entry installs the npm package, not a path in a checkout", () => {
    expect(marketplace.name).toBe("myco");
    expect(marketplace.owner.name).toBe("kodingcills");
    const plugin = JSON.parse(
      readFileSync(join(installed, ".claude-plugin/plugin.json"), "utf8"),
    ) as PluginManifest;
    expect(marketplace.plugins).toEqual([
      {
        name: plugin.name,
        description: expect.any(String),
        source: { source: "npm", package: PACKAGE_JSON.name, version: PACKAGE_JSON.version },
      },
    ]);
  });

  it("the plugin's server takes the evidence root, task and run from userConfig, not from the package", () => {
    const plugin = JSON.parse(
      readFileSync(join(installed, ".claude-plugin/plugin.json"), "utf8"),
    ) as PluginManifest;
    expect(plugin.version).toBe(PACKAGE_JSON.version);
    expect(Object.keys(plugin.userConfig).sort()).toEqual(["evidence_root", "run_id", "task_id"]);
    for (const option of Object.values(plugin.userConfig)) {
      expect(option.required).toBe(true);
      expect(option.title.length).toBeGreaterThan(0);
      expect(option.description.length).toBeGreaterThan(0);
    }
    expect(plugin.userConfig.evidence_root?.type).toBe("directory");
    expect(Object.keys(plugin.mcpServers)).toEqual(["myco-gate"]);
    const server = plugin.mcpServers["myco-gate"] as McpServerEntry;
    expect(server.type).toBe("stdio");
    // Every path comes from a variable: nothing points into a checkout or this machine.
    expect(server.args.filter((arg) => isAbsolute(arg))).toEqual([]);
    expect(server.args[0]).toBe(`${placeholder("CLAUDE_PLUGIN_ROOT")}/dist/myco-gate.mjs`);
    expect(server.args.slice(1)).toEqual([
      "mcp",
      "--evidence-root",
      placeholder("user_config.evidence_root"),
      "--task",
      placeholder("user_config.task_id"),
      "--run",
      placeholder("user_config.run_id"),
    ]);
  });

  it.each([
    ["df-s01", "run-ok", "verified"],
    ["df-s02", "run-dropped", "refuted"],
  ])(
    "the plugin's server, launched from the installed package as Claude Code launches it, serves %s/%s (%s)",
    async (taskId, runId, verdict) => {
      const plugin = JSON.parse(
        readFileSync(join(installed, ".claude-plugin/plugin.json"), "utf8"),
      ) as PluginManifest;
      const server = plugin.mcpServers["myco-gate"] as McpServerEntry;
      const userConfig = { evidence_root: evidence, task_id: taskId, run_id: runId };
      const command = expand(server.command, installed, userConfig);
      const args = server.args.map((arg) => expand(arg, installed, userConfig));
      await withServer(command, args, async (client) => {
        await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
        await client.notify("notifications/initialized");
        expect((await call(client, taskId, runId)).structuredContent.verdict).toBe(verdict);
        const otherTask = taskId === "df-s01" ? "df-s02" : "df-s01";
        expect((await call(client, otherTask, runId)).structuredContent.reasonCodes).toContain(
          "ASSIGNMENT_MISMATCH",
        );
      });
    },
    60_000,
  );

  it("expanding the plugin's arguments fails on a variable Claude Code would not fill", () => {
    expect(() => expand(placeholder("user_config.audit"), "/root", { task_id: "t" })).toThrow(
      `no value for ${placeholder("user_config.audit")}`,
    );
  });
});
