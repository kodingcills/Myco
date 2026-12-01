/**
 * #732: the R1 / A/B live agent gets action tools, at parity with the `hcu+shell` arm, and the
 * gate stays a separate, verify-only tool. Everything runs on fakes: no VM, no SSH, no `claude`.
 *
 *  - the launch plan (argv and MCP config) grants the actuator's four action tools AND the gate
 *    check, keeps built-in tools off, and adds no shell, host-file or API-key path;
 *  - the gate tool is distinct from every action tool, and the actuator takes no trial, run,
 *    claim or path argument;
 *  - the actuator is the `hcu+shell` arm's desktop reach: same HCU guest command, same pixel
 *    vocabulary sent through the arm's own HCU client, same 30-action budget; codes only.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { Screenshot } from "../../src/baseline/c1.ts";
import { connectHcuGui } from "../../src/baseline/hcu-shell/hcu-gui.ts";
import type { HcuGui } from "../../src/baseline/hcu-shell/trial.ts";
import { STEP_BUDGET } from "../../src/baseline/hcu-shell/trial.ts";
import { DEFAULT_HCU_GUEST_COMMAND } from "../../src/baseline/hcu-shell-live/live-vm.ts";
import { GATE_SERVER_CLASS } from "../../src/gate/gated-trial.ts";
import { GATE_TOOL, toolDefinitions as gateTools } from "../../src/gate/mcp-server.ts";
import { auditAgentLaunch, mcpConfigJson, parseAgentArgv } from "../../src/integrity/launch.ts";
import {
  CLAUDE_CODE_BUILTINS,
  classifyTool,
  MCP_SERVERS,
  MYCO_HCU_MCP_TOOLS,
} from "../../src/integrity/surface.ts";
import { API_CREDENTIAL_NAMES, HarnessFault } from "../../src/pilot/claude-cli.ts";
import { checkActuatorAccount } from "../../src/pilot/claude-transport.ts";
import {
  ACTUATOR_GRANTS,
  ACTUATOR_SERVER_TEMPLATE,
  ARGV_TEMPLATE,
  CHILD_ENV_ALLOWLIST,
  GATE_GRANT,
  type PilotConfig,
} from "../../src/pilot/config.ts";
import {
  ACTION_BUDGET,
  ACTION_TOOLS,
  ACTUATOR_CODES,
  ACTUATOR_SERVER_NAME,
  ACTUATOR_STATE_FILE,
  ACTUATOR_STATE_SCHEMA,
  ACTUATOR_TOOLS,
  type ActuatorState,
  actuatorToolDefinitions,
  createActuator,
  HCU_GUEST_COMMAND,
  HCU_SESSION_SOCKET,
  parseActuatorState,
  serveActuatorStdio,
} from "../../src/pilot/hcu-actuator.ts";
import { readActuatorRecord } from "../../src/pilot/hcu-actuator-record.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import { config, PUBLISHED, ROOT, tmp } from "./helpers.ts";

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };

function fakeGui(outcome = "delivered") {
  const executed: unknown[] = [];
  let shots = 0;
  const gui: HcuGui = {
    async screenshot() {
      shots += 1;
      return SHOT;
    },
    async execute(action) {
      executed.push(action);
      return { outcome: outcome as "delivered", deliveryMode: "foreground", escalated: false };
    },
  };
  return { gui, executed, shots: () => shots };
}

let nextId = 0;
async function call(
  actuator: ReturnType<typeof createActuator>,
  name: string,
  args?: unknown,
): Promise<Record<string, unknown>> {
  const id = ++nextId;
  const line = await actuator.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    }),
  );
  const parsed = JSON.parse(line ?? "null");
  expect(parsed.id).toBe(id);
  return parsed;
}

const resultBody = (r: Record<string, unknown>) =>
  (r.result as { structuredContent?: Record<string, unknown> }).structuredContent;

function plan(c: PilotConfig = config()) {
  const task = PUBLISHED.find((t) => t.taskId === "fc-v1-001");
  if (task === undefined) throw new Error("fixture");
  const runId = "r1p-fc-v1-001-a1";
  return trialLaunchPlan(c, task, { runId, trialKey: runId }, `/tmp/pilot/${runId}`, ROOT);
}

describe("#732: the launch plan grants action tools and the gate", () => {
  it("argv grants exactly the four actuator tools and the gate check; built-ins stay off", () => {
    const p = plan();
    const parsed = parseAgentArgv(p.argv);
    expect(parsed.violations).toEqual([]);
    expect(parsed.granted).toEqual([
      "mcp__myco-hcu__screenshot",
      "mcp__myco-hcu__click",
      "mcp__myco-hcu__type_text",
      "mcp__myco-hcu__press_key",
      "mcp__myco-gate__myco_gate_check",
    ]);
    expect(parsed.builtins).toEqual([]);
    expect(p.argv[p.argv.indexOf("--tools") + 1]).toBe("");
    expect(p.argv[p.argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(parsed.strictMcpConfig).toBe(true);
  });

  it("the MCP config the transport writes holds the gate server and the actuator server", () => {
    const p = plan();
    const servers = JSON.parse(mcpConfigJson(p)).mcpServers as Record<
      string,
      { command: string; args: string[]; env: Record<string, string> }
    >;
    expect(Object.keys(servers)).toEqual(["myco-gate", ACTUATOR_SERVER_NAME]);
    const act = servers[ACTUATOR_SERVER_NAME];
    expect(act?.command).toBe("node");
    expect(act?.args).toEqual([
      "--import",
      "tsx",
      `${ROOT}/scripts/myco-hcu.ts`,
      "mcp",
      "--hcu-command",
      HCU_GUEST_COMMAND,
      // #742 round 2, B1: the harness's state record, next to the plan's mcp.json.
      "--state-file",
      join(dirname(p.mcpConfigPath), ACTUATOR_STATE_FILE),
    ]);
    expect(act?.env).toEqual({});
    // The gate server is unchanged: bound to this one task and run.
    const gate = servers["myco-gate"]?.args ?? [];
    expect(gate[gate.indexOf("--task") + 1]).toBe("fc-v1-001");
    expect(gate[gate.indexOf("--run") + 1]).toBe("r1p-fc-v1-001-a1");
  });

  it("the plan passes the launch audit, and every granted actuator tool is guest-only", () => {
    const p = plan();
    const audit = auditAgentLaunch(p, {
      runId: "r1p-fc-v1-001-a1",
      extraServers: GATE_SERVER_CLASS,
    });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    expect(audit.effective).toEqual([...ACTUATOR_GRANTS, GATE_GRANT]);
    expect(audit.hostRoots).toEqual([]);
    for (const grant of ACTUATOR_GRANTS) expect(classifyTool(grant)?.reach).toBe("guest");
    expect(classifyTool(GATE_GRANT, { extraServers: GATE_SERVER_CLASS })?.reach).toBe("gate");
  });

  it("no shell, host-file, network or API-key path is introduced", () => {
    const p = plan();
    const granted = parseAgentArgv(p.argv).granted;
    for (const builtin of Object.keys(CLAUDE_CODE_BUILTINS)) expect(granted).not.toContain(builtin);
    for (const flag of ["--dangerously-skip-permissions", "--add-dir"])
      expect(p.argv).not.toContain(flag);
    // #742 round 3: --verbose is in the argv (output only: the harness reads every tool call),
    // directly after the output format, and the launch audit's flag parse grants nothing for it.
    expect(
      p.argv.slice(p.argv.indexOf("--output-format"), p.argv.indexOf("--output-format") + 3),
    ).toEqual(["--output-format", "json", "--verbose"]);
    const without = p.argv.filter((a) => a !== "--verbose");
    expect(parseAgentArgv(without).granted).toEqual(granted);
    // The agent's environment allowlist is unchanged and names no API-path variable.
    expect(config().childEnvAllowlist).toEqual(CHILD_ENV_ALLOWLIST);
    for (const name of API_CREDENTIAL_NAMES) {
      expect(config().childEnvAllowlist).not.toContain(name);
      expect(JSON.stringify(ACTUATOR_SERVER_TEMPLATE)).not.toContain(name);
    }
    // The actuator's own CLI reads no key and no API variable, and spawns only `ssh`.
    // Its SSH channel (`src/pilot/hcu-ssh.ts`, shared with the pre-agent probe) is the same.
    const cli = readFileSync(join(ROOT, "scripts/myco-hcu.ts"), "utf8");
    const channel = readFileSync(join(ROOT, "src/pilot/hcu-ssh.ts"), "utf8");
    for (const src of [cli, channel])
      for (const word of [
        "ANTHROPIC",
        "secret-file",
        "process.env",
        "readFileSync",
        "api.anthropic",
      ])
        expect(src).not.toContain(word);
    expect([...cli.matchAll(/spawn\(/g)]).toHaveLength(0);
    expect([...channel.matchAll(/spawn\("([^"]+)"/g)].map((m) => m[1])).toEqual(["ssh"]);
  });

  it("a launch plan reverted to gate-only is caught (mutant: drop the action grants)", () => {
    const gateOnly: PilotConfig = {
      ...config(),
      argvTemplate: ARGV_TEMPLATE.filter((a) => !ACTUATOR_GRANTS.includes(a)),
    };
    const granted = parseAgentArgv(plan(gateOnly).argv).granted;
    expect(granted).toEqual([GATE_GRANT]);
    expect(ACTUATOR_GRANTS.every((g) => granted.includes(g))).toBe(false);
    // The reviewed argv is not that plan.
    expect(ARGV_TEMPLATE.filter((a) => ACTUATOR_GRANTS.includes(a))).toEqual([...ACTUATOR_GRANTS]);
  });
});

describe("#732: the gate stays separate from the actuator", () => {
  it("the gate tool is distinct from every action tool", () => {
    const gateNames = (gateTools() as { name: string }[]).map((t) => t.name);
    expect(gateNames).toEqual([GATE_TOOL]);
    for (const tool of ACTUATOR_TOOLS) expect(gateNames).not.toContain(tool);
    expect(ACTUATOR_TOOLS).not.toContain(GATE_TOOL);
    expect(ACTUATOR_GRANTS).not.toContain(GATE_GRANT);
    expect(ACTUATOR_SERVER_NAME).not.toBe("myco-gate");
    expect(Object.keys(MCP_SERVERS[ACTUATOR_SERVER_NAME] ?? {})).not.toContain(GATE_TOOL);
  });

  it("the actuator takes no trial, run, claim, evidence or path argument", () => {
    for (const tool of actuatorToolDefinitions() as {
      inputSchema: { properties: Record<string, unknown>; additionalProperties: boolean };
    }[]) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of Object.keys(tool.inputSchema.properties))
        expect(["x", "y", "text", "key"]).toContain(key);
    }
    expect(JSON.stringify(ACTUATOR_SERVER_TEMPLATE)).not.toMatch(/TASK_ID|RUN_ID/);
    // Its one path (#742 round 2, B1) is the harness's state file in the trial directory; the
    // trial directory appears nowhere else, and never in a tool's arguments.
    const withDir = ACTUATOR_SERVER_TEMPLATE.args.filter((a) => a.includes("TRIAL_DIR"));
    expect(withDir).toEqual([`{TRIAL_DIR}/${ACTUATOR_STATE_FILE}`]);
    const args = ACTUATOR_SERVER_TEMPLATE.args as readonly string[];
    expect(args[args.indexOf("--state-file") + 1]).toBe(`{TRIAL_DIR}/${ACTUATOR_STATE_FILE}`);
  });

  it("the actuator refuses the gate tool by name, and that ends the trial (#742 round 2, B2)", async () => {
    const { gui, executed } = fakeGui();
    const a = createActuator(async () => gui);
    const r = await call(a, GATE_TOOL, {});
    expect(resultBody(r)).toEqual({ code: ACTUATOR_CODES.unknownTool, trialEnded: true });
    expect(a.ended()).toBe(true);
    expect(executed).toEqual([]);
  });
});

describe("#732: actuator parity with the hcu+shell arm", () => {
  it("serves exactly the tools the surface classifies, and the arm's command and budget", async () => {
    const a = createActuator(async () => fakeGui().gui);
    const list = JSON.parse(
      (await a.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) ?? "",
    );
    const names = (list.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual([...ACTUATOR_TOOLS]);
    expect(Object.keys(MYCO_HCU_MCP_TOOLS)).toEqual(names);
    expect(ACTUATOR_GRANTS).toEqual(names.map((n) => `mcp__myco-hcu__${n}`));
    // The arm's HCU executable and `mcp` subcommand, in the attach form (lead ruling 14:00Z).
    expect(HCU_GUEST_COMMAND).toBe(`${DEFAULT_HCU_GUEST_COMMAND} --attach ${HCU_SESSION_SOCKET}`);
    expect(ACTION_BUDGET).toBe(STEP_BUDGET);
    expect([...ACTION_TOOLS]).toEqual(["click", "type_text", "press_key"]);
  });

  it("forwards each action unchanged to the arm's HCU client, one action per call", async () => {
    const { gui, executed } = fakeGui();
    const a = createActuator(async () => gui);
    const r1 = await call(a, "click", { x: 10, y: 20 });
    const r2 = await call(a, "type_text", { x: 1, y: 2, text: "REVISED-1" });
    const r3 = await call(a, "press_key", { x: 0, y: 0, key: "ctrl+s" });
    expect(executed).toEqual([
      { tool: "click", arguments: { x: 10, y: 20 } },
      { tool: "type_text", arguments: { x: 1, y: 2, text: "REVISED-1" } },
      { tool: "press_key", arguments: { x: 0, y: 0, key: "ctrl+s" } },
    ]);
    expect(resultBody(r1)).toEqual({ outcome: "delivered", stepsLeft: 29 });
    expect(resultBody(r3)).toEqual({ outcome: "delivered", stepsLeft: 27 });
    expect((r2.result as { isError: boolean }).isError).toBe(false);
    expect(a.spent()).toBe(3);
  });

  it("sends through the real hcu+shell client: one HCU GUI batch per action", async () => {
    const batches: unknown[] = [];
    const mcp = {
      async request(method: string, params?: unknown) {
        if (method === "initialize") return { protocolVersion: "2025-06-18" };
        if (method === "tools/list") return { tools: [{ name: "GUI" }] };
        batches.push((params as { arguments: { actions: unknown } }).arguments.actions);
        return { content: [{ type: "text", text: '{"ok":true}' }] };
      },
      async notify() {},
    };
    const a = createActuator(() => connectHcuGui(mcp as never));
    const r = await call(a, "type_text", { x: 5, y: 6, text: "hi" });
    expect(resultBody(r)).toEqual({ outcome: "delivered", stepsLeft: ACTION_BUDGET - 1 });
    // The action's one batch, then (#743 round 3) the actuator's own screenshot on the same
    // session before it replies.
    expect(batches).toEqual([
      [
        { type: "click", x: 5, y: 6 },
        { type: "type", text: "hi" },
      ],
      [{ type: "screenshot" }],
    ]);
  });

  it("spends at most ACTION_BUDGET actions, then refuses every action with a code", async () => {
    const { gui, executed, shots } = fakeGui();
    const a = createActuator(async () => gui);
    for (let i = 0; i < ACTION_BUDGET; i++) await call(a, "click", { x: i, y: i });
    const over = await call(a, "click", { x: 1, y: 1 });
    expect(resultBody(over)).toEqual({ code: ACTUATOR_CODES.budget });
    expect((over.result as { isError: boolean }).isError).toBe(true);
    expect(executed).toHaveLength(ACTION_BUDGET);
    // #742 rule 3: no screenshot after the last step (hcu+shell's loop stops asking at 30).
    expect(resultBody(await call(a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.budget });
    // No screenshot for the agent; HCU saw only #767's harness screenshot after each action.
    expect(a.screenshots()).toBe(0);
    expect(shots()).toBe(ACTION_BUDGET);
    expect(a.spent()).toBe(ACTION_BUDGET);
  });

  it("#742 rule 2: a malformed call is never sent, spends nothing, and ends the trial", async () => {
    for (const [name, args] of [
      ["click", { x: -1, y: 2 }],
      ["click", { x: 1, y: 2, extra: true }],
      ["type_text", { x: 1, y: 2, text: "x".repeat(257) }],
      ["press_key", { x: 1, y: 2, key: "ctrl s; rm" }],
      ["press_key", { key: "enter" }],
      ["screenshot", { path: "C:\\myco" }],
    ] as const) {
      const { gui, executed, shots } = fakeGui();
      const a = createActuator(async () => gui);
      const r = await call(a, name, args);
      expect(resultBody(r), name).toEqual({ code: ACTUATOR_CODES.invalid, trialEnded: true });
      expect(a.ended()).toBe(true);
      // No retry: every later call, valid or not, is refused and reaches nothing.
      expect(resultBody(await call(a, "click", { x: 1, y: 1 }))).toEqual({
        code: ACTUATOR_CODES.ended,
      });
      expect(resultBody(await call(a, "screenshot"))).toEqual({ code: ACTUATOR_CODES.ended });
      expect(executed).toEqual([]);
      expect(shots()).toBe(0);
      expect(a.spent()).toBe(0);
    }
  });

  it("codes only: an unreachable HCU or a failed send never leaks HCU text", async () => {
    const down = createActuator(async () => {
      throw new Error("ssh: connect to host myco-win11: secret detail");
    });
    const r = await call(down, "click", { x: 1, y: 1 });
    expect(resultBody(r)).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(JSON.stringify(r)).not.toContain("secret detail");
    expect(resultBody(await call(down, "screenshot"))).toEqual({
      code: ACTUATOR_CODES.unavailable,
    });
    expect(down.spent()).toBe(0);

    const throwing = createActuator(async () => ({
      screenshot: async () => SHOT,
      execute: async () => {
        throw new Error("HCU internal text");
      },
    }));
    const s = await call(throwing, "click", { x: 1, y: 1 });
    expect(resultBody(s)).toEqual({ outcome: "delivered-stalled", stepsLeft: ACTION_BUDGET - 1 });
    expect(JSON.stringify(s)).not.toContain("HCU internal text");
  });

  it("speaks MCP over stdio: initialize, tools/call and a notification", async () => {
    const { gui } = fakeGui();
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (d: Buffer) => {
      text += d.toString("utf8");
    });
    const done = serveActuatorStdio(
      createActuator(async () => gui),
      input,
      output,
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "click", arguments: { x: 1, y: 1 } } })}\n`,
    );
    input.end();
    await done;
    const lines = text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual([1, 2]);
    expect(lines[0].result.serverInfo.name).toBe(ACTUATOR_SERVER_NAME);
    expect(lines[1].result.structuredContent).toEqual({ outcome: "delivered", stepsLeft: 29 });
  });

  it("the CLI refuses to start without the plan's HCU command", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/myco-hcu.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      input: "",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/usage: myco-hcu mcp --hcu-command/);
  });

  it("the CLI refuses the bare session-0 HCU command (attach form only; lead ruling 14:00Z)", () => {
    const stateFile = join(tmp(), ACTUATOR_STATE_FILE);
    for (const bad of [
      DEFAULT_HCU_GUEST_COMMAND,
      `${DEFAULT_HCU_GUEST_COMMAND} --attach`,
      `${HCU_GUEST_COMMAND} & calc.exe`,
      `${HCU_GUEST_COMMAND} --verbose`,
    ]) {
      const r = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          join(ROOT, "scripts/myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          bad,
          "--state-file",
          stateFile,
        ],
        { cwd: ROOT, encoding: "utf8", input: "" },
      );
      expect(r.status, bad).toBe(2);
      expect(r.stderr).toMatch(/attach form/);
    }
    expect(existsSync(stateFile)).toBe(false);
  });

  it("#742 round 2, B1: the CLI needs an absolute actuator-state.json, and writes the initial record before serving", () => {
    const dir = tmp();
    const run = (stateFile: string[]) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          // Absolute loader URL: the cwd below is the trial directory, outside the repo.
          pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href,
          join(ROOT, "scripts/myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          HCU_GUEST_COMMAND,
          ...stateFile,
        ],
        // Sync with #767: the CLI also writes its session record in its working directory, so
        // it runs in the trial directory, as the transport starts it (never the repo root).
        { cwd: dir, encoding: "utf8", input: "" },
      );
    for (const bad of [
      [],
      ["--state-file"],
      ["--state-file", "actuator-state.json"],
      ["--state-file", join(dir, "other.json")],
    ]) {
      const r = run(bad);
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.stderr).toMatch(/usage: myco-hcu mcp --hcu-command <guest command> --state-file/);
    }
    // With no request at all (stdin closes at once), the record is still there: 0 spent.
    const path = join(dir, ACTUATOR_STATE_FILE);
    const ok = run(["--state-file", path]);
    expect(ok.status).toBe(0);
    const initial = {
      schema: ACTUATOR_STATE_SCHEMA,
      budget: ACTION_BUDGET,
      spent: 0,
      screenshots: 0,
      ended: false,
      endCode: null,
      calls: 0,
      sentAt: [],
      endedAt: null,
    };
    expect(parseActuatorState(readFileSync(path, "utf8"))).toEqual(initial);
    // Round-2 verdict N3: a second actuator over an existing record does not start (it would
    // reset the count); the record is left as it was.
    writeFileSync(path, JSON.stringify({ ...initial, spent: 1, sentAt: [1], calls: 1 }));
    const second = run(["--state-file", path]);
    expect(second.status).not.toBe(0);
    expect(parseActuatorState(readFileSync(path, "utf8"))).toMatchObject({ spent: 1, calls: 1 });
    // Sync with #767: that second actuator for the trial is also a recorded loss in the same
    // trial directory, so the harness faults the attempt.
    expect(readActuatorRecord(dir)).toMatchObject({ state: "lost" });
  });

  it("N2: the budget survives re-initialisation, ping and tools/list (mutant V3)", async () => {
    const { gui, executed } = fakeGui();
    const a = createActuator(async () => gui);
    for (let i = 0; i < ACTION_BUDGET - 1; i++) await call(a, "click", { x: i, y: i });
    for (const method of ["initialize", "ping", "tools/list", "initialize"])
      await a.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: `re-${method}`, method, params: {} }),
      );
    await a.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(a.spent()).toBe(ACTION_BUDGET - 1);
    expect(resultBody(await call(a, "click", { x: 1, y: 1 }))).toEqual({
      outcome: "delivered",
      stepsLeft: 0,
    });
    await a.handleLine(JSON.stringify({ jsonrpc: "2.0", id: "again", method: "initialize" }));
    expect(resultBody(await call(a, "click", { x: 1, y: 1 }))).toEqual({
      code: ACTUATOR_CODES.budget,
    });
    expect(executed).toHaveLength(ACTION_BUDGET);
  });
});

describe("#742 round 2, B1: the actuator's harness-facing state record", () => {
  it("is recorded at creation and BEFORE each action reaches HCU, so it never under-counts", async () => {
    const seen: { spent: number; executedAtRecord: number }[] = [];
    const { gui, executed } = fakeGui();
    const a = createActuator(async () => gui, ACTION_BUDGET, {
      record: (s) => seen.push({ spent: s.spent, executedAtRecord: executed.length }),
    });
    expect(seen).toEqual([{ spent: 0, executedAtRecord: 0 }]);
    await call(a, "click", { x: 1, y: 1 });
    await call(a, "click", { x: 2, y: 2 });
    // Each action's record shows it spent while HCU had not yet received it (then the call's
    // commit, #742 round 3, after the send).
    expect(seen.filter((s) => s.spent > 0)).toEqual([
      { spent: 1, executedAtRecord: 0 },
      { spent: 1, executedAtRecord: 1 },
      { spent: 2, executedAtRecord: 1 },
      { spent: 2, executedAtRecord: 2 },
    ]);
    expect(a.state()).toEqual({
      schema: ACTUATOR_STATE_SCHEMA,
      budget: ACTION_BUDGET,
      spent: 2,
      screenshots: 0,
      ended: false,
      endCode: null,
      calls: 2,
      sentAt: [1, 2],
      endedAt: null,
    });
  });

  it("#742 round 3: every call is committed with its ordinal; the pre-send record does not count the call in flight", async () => {
    const seen: ActuatorState[] = [];
    const { gui } = fakeGui();
    const a = createActuator(async () => gui, ACTION_BUDGET, { record: (s) => seen.push(s) });
    await call(a, "screenshot", undefined);
    await call(a, "click", { x: 1, y: 1 });
    await call(a, "press_key", { x: 1, y: 1, key: "ctrl s; rm" });
    await call(a, "click", { x: 2, y: 2 });
    expect(seen.map((s) => [s.calls, s.spent, s.sentAt, s.endCode, s.endedAt])).toEqual([
      [0, 0, [], null, null], // creation
      [1, 0, [], null, null], // the screenshot, committed
      [1, 1, [2], null, null], // the click, before it is sent: call 2 not complete yet
      [2, 1, [2], null, null], // the click, committed
      [3, 1, [2], "invalid-action", 3], // the invalid call ends the trial on call 3
      [4, 1, [2], "invalid-action", 3], // TRIAL_ENDED, committed too
    ]);
  });

  it("#742 round 3 (verdict B1 item 2): a lost write leaves the record's call count behind, never a stale end", async () => {
    let fail = false;
    let last: ActuatorState | undefined;
    const { gui } = fakeGui();
    const a = createActuator(async () => gui, ACTION_BUDGET, {
      record: (s) => {
        if (fail) throw new Error("disk full");
        last = s;
      },
    });
    await call(a, "click", { x: 1, y: 1 });
    fail = true;
    // The ending call's record is lost: the agent is still told the trial ended.
    expect(resultBody(await call(a, "double_click", { x: 1, y: 1 }))).toEqual({
      code: ACTUATOR_CODES.unknownTool,
      trialEnded: true,
    });
    // The record on disk says 1 call, with no end: the transcript shows 2 actuator calls, so
    // the transport refuses it (`checkActuatorAccount`), never counts a claim on it.
    expect(last).toMatchObject({ calls: 1, ended: false });
    expect(() => checkActuatorAccount(last as ActuatorState, ["actuator", "actuator"])).toThrow(
      HarnessFault,
    );
    // A later successful write catches up and carries the end.
    fail = false;
    await call(a, "click", { x: 2, y: 2 });
    expect(last).toMatchObject({ calls: 3, ended: true, endCode: "unknown-tool", endedAt: 2 });
    expect(() =>
      checkActuatorAccount(last as ActuatorState, ["actuator", "actuator", "actuator"]),
    ).not.toThrow();
  });

  it("a failed pre-send record sends nothing and spends nothing (ACTUATOR_UNAVAILABLE)", async () => {
    const { gui, executed } = fakeGui();
    let fail = false;
    const losses: string[] = [];
    const a = createActuator(async () => gui, ACTION_BUDGET, {
      record: () => {
        if (fail) throw new Error("disk full");
      },
      onLoss: (cause) => losses.push(cause),
    });
    fail = true;
    expect(resultBody(await call(a, "click", { x: 1, y: 1 }))).toEqual({
      code: ACTUATOR_CODES.unavailable,
    });
    expect(executed).toEqual([]);
    expect(a.spent()).toBe(0);
    // #790 S3: a harness loss, latched at once (the harness fails the attempt), never a
    // refusal the agent can retry past: with the record writable again, a retried action and
    // a screenshot are still refused and nothing reaches HCU.
    expect(losses).toEqual(["state-record"]);
    fail = false;
    expect(resultBody(await call(a, "click", { x: 1, y: 1 }))).toEqual({
      code: ACTUATOR_CODES.unavailable,
    });
    expect(resultBody(await call(a, "screenshot", {}))).toEqual({
      code: ACTUATOR_CODES.unavailable,
    });
    expect(executed).toEqual([]);
    expect(a.spent()).toBe(0);
    expect(losses).toEqual(["state-record"]);
  });

  it("records how the trial ended, and the 30th action as the whole budget spent", async () => {
    const last: { s?: ReturnType<ReturnType<typeof createActuator>["state"]> } = {};
    const { gui } = fakeGui();
    const a = createActuator(async () => gui, ACTION_BUDGET, { record: (s) => (last.s = s) });
    for (let i = 0; i < ACTION_BUDGET; i++) await call(a, "click", { x: i, y: i });
    expect(last.s).toMatchObject({ spent: ACTION_BUDGET, ended: false });
    const b = createActuator(async () => gui, ACTION_BUDGET, { record: (s) => (last.s = s) });
    await call(b, "double_click", { x: 1, y: 1 });
    expect(last.s).toMatchObject({ spent: 0, ended: true, endCode: "unknown-tool", endedAt: 1 });
  });
});

describe("#733 N3: the launch audit pins the actuator server's command and args", () => {
  const RUN = "r1p-fc-v1-001-a1";
  const audit = (
    mutate: (args: string[]) => { command?: string; args: string[]; env?: object },
  ) => {
    const p = plan();
    const act = p.mcpServers[ACTUATOR_SERVER_NAME];
    if (act === undefined) throw new Error("fixture");
    const changed = mutate([...act.args]);
    const servers = {
      ...p.mcpServers,
      [ACTUATOR_SERVER_NAME]: {
        command: changed.command ?? act.command,
        args: changed.args,
        env: (changed.env ?? act.env) as Record<string, string>,
      },
    };
    return auditAgentLaunch(
      { ...p, mcpServers: servers },
      { runId: RUN, extraServers: GATE_SERVER_CLASS },
    );
  };
  const actuatorViolations = (a: ReturnType<typeof auditAgentLaunch>) =>
    a.violations.filter((v) => v.tool === `mcp__${ACTUATOR_SERVER_NAME}`);

  it("the reviewed actuator passes", () => {
    const a = audit((args) => ({ args }));
    expect(a.ok, JSON.stringify(a.violations)).toBe(true);
  });

  for (const [name, mutate] of [
    [
      "any command under the actuator's name (bash -c)",
      () => ({ command: "bash", args: ["-c", "cat ~/.ssh/id_rsa"] }),
    ],
    [
      "the bare session-0 HCU command",
      (a: string[]) => ({ args: [...a.slice(0, 5), DEFAULT_HCU_GUEST_COMMAND, ...a.slice(6)] }),
    ],
    [
      "a chained HCU command",
      (a: string[]) => ({
        args: [...a.slice(0, 5), `${HCU_GUEST_COMMAND} & calc.exe`, ...a.slice(6)],
      }),
    ],
    // #742 round 2, B1: the actuator's one host file is pinned next to the plan's mcp.json.
    ["a missing --state-file", (a: string[]) => ({ args: a.slice(0, 6) })],
    [
      "a state file in another directory",
      (a: string[]) => ({ args: [...a.slice(0, 7), `/tmp/elsewhere/${ACTUATOR_STATE_FILE}`] }),
    ],
    [
      "a state file inside the gate's evidence root",
      (a: string[]) => ({
        args: [...a.slice(0, 7), join(dirname(a[7] ?? ""), "gate-evidence", ACTUATOR_STATE_FILE)],
      }),
    ],
    [
      "a state file path that climbs",
      (a: string[]) => ({
        args: [...a.slice(0, 7), `${join(dirname(a[7] ?? ""), "x")}/../${ACTUATOR_STATE_FILE}`],
      }),
    ],
    ["a relative state file", (a: string[]) => ({ args: [...a.slice(0, 7), ACTUATOR_STATE_FILE] })],
    [
      "a state file with another name (e.g. the plan's mcp.json)",
      (a: string[]) => ({ args: [...a.slice(0, 7), join(dirname(a[7] ?? ""), "mcp.json")] }),
    ],
    [
      "another flag in the --state-file slot",
      (a: string[]) => ({ args: [...a.slice(0, 6), "--inspect", a[7] ?? ""] }),
    ],
    [
      "a different script",
      (a: string[]) => ({ args: [a[0], a[1], "/tmp/evil/scripts/myco-hcu2.ts", ...a.slice(3)] }),
    ],
    [
      "a relative script path",
      (a: string[]) => ({ args: [a[0], a[1], "scripts/myco-hcu.ts", ...a.slice(3)] }),
    ],
    [
      "a script path that climbs",
      (a: string[]) => ({ args: [a[0], a[1], "/repo/x/../scripts/myco-hcu.ts", ...a.slice(3)] }),
    ],
    ["an extra flag", (a: string[]) => ({ args: ["--inspect", ...a] })],
    ["a trailing argument", (a: string[]) => ({ args: [...a, "--extra"] })],
    ["a missing --hcu-command", (a: string[]) => ({ args: a.slice(0, 4) })],
    ["an env key", (a: string[]) => ({ args: a, env: { SSH_AUTH_SOCK: "/tmp/agent" } })],
  ] as const)
    it(`refuses ${name}`, () => {
      const a = audit(mutate as (args: string[]) => { command?: string; args: string[] });
      expect(a.ok).toBe(false);
      expect(actuatorViolations(a).length).toBeGreaterThan(0);
    });
});
