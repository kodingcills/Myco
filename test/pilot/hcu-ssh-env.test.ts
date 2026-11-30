/**
 * #750: the pre-agent HCU probe spawns `ssh` with EXACTLY the environment the agent's actuator
 * `ssh` gets: the pilot's child allowlist (`CHILD_ENV_ALLOWLIST`), through one shared helper
 * (`hcuSshEnv`, applied by `openHcuSession`, which both paths call).
 *
 * Only variable NAMES are compared; no value is compared, printed or logged. The harness
 * environment here is a fake one with harmless placeholder values, including an SSH agent
 * socket name that the probe used to inherit. No VM, no real SSH, no network: `ssh` is a fake.
 *
 *  - in process: the probe (`realHcuProbe`) and the actuator's channel (`openHcuSession` under
 *    the environment `claudeDriver` really gives `claude`) hand `ssh` the same names;
 *  - end to end: a fake `ssh` executable on PATH records the names it received, once from the
 *    real probe in this process and once from the real actuator CLI (`scripts/myco-hcu.ts`)
 *    started with Claude Code's environment; the two name lists must be identical.
 */
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { HCU_LOSS_CAUSES } from "../../src/baseline/hcu-shell/hcu-loss.ts";
import { HarnessFault } from "../../src/pilot/claude-cli.ts";
import {
  checkActuatorAccount,
  claudeDriver,
  readActuatorStateFile,
  type SpawnFn,
  transcriptToolCalls,
} from "../../src/pilot/claude-transport.ts";
import { CHILD_ENV_ALLOWLIST } from "../../src/pilot/config.ts";
import {
  ACTUATOR_CODES,
  ACTUATOR_GRANTS,
  ACTUATOR_STATE_FILE,
  HCU_GUEST_COMMAND,
} from "../../src/pilot/hcu-actuator.ts";
import {
  HCU_ACTUATOR_RECORD,
  HCU_ACTUATOR_RECORD_SCHEMA,
  readActuatorRecord,
  startActuatorRecord,
} from "../../src/pilot/hcu-actuator-record.ts";
import { HCU_FINAL_CHECK_LOG, type HcuSpawn, openHcuSession } from "../../src/pilot/hcu-ssh.ts";
import { hcuSshEnv } from "../../src/pilot/hcu-ssh-env.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import {
  assertHcuHeld,
  HCU_LOSS_LOG,
  HCU_NOT_CLOSED_CAUSE,
  HCU_UNCONFIRMED_CAUSE,
  realHcuConfirm,
  realHcuProbe,
  VM_FAULT,
} from "../../src/pilot/vm-capture.ts";
import { config, fakeActuatorState, PUBLISHED, ROOT, verboseOutput } from "./helpers.ts";

/** Placeholder values only. The point is the NAMES: what the harness has beyond the allowlist. */
function harnessEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: "/home/op",
    PATH: "/usr/bin:/bin",
    USER: "op",
    LOGNAME: "op",
    LANG: "C.UTF-8",
    TERM: "xterm",
    TMPDIR: "/tmp",
    SSH_AUTH_SOCK: "/tmp/placeholder-agent.sock",
    SSH_AGENT_PID: "1",
    MYCO_HARNESS_ONLY: "placeholder",
    DISPLAY: ":0",
    ...over,
  };
}

const names = (env: SpawnOptions["env"]) => Object.keys(env ?? {}).sort();

/** A fake `ssh` child that closes at once (no HCU); records each spawn's options. */
function capturingSpawn() {
  const seen: SpawnOptions[] = [];
  const spawn: HcuSpawn = (_command, _args, options) => {
    seen.push(options);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, { stdin, stdout, kill: () => true });
    setImmediate(() => stdout.end());
    return child;
  };
  return { spawn, seen };
}

/** The environment `claudeDriver` really hands the `claude` process (the actuator's parent). */
async function claudeEnvFor(env: Record<string, string>): Promise<Record<string, string>> {
  let got: SpawnOptions["env"];
  const spawn: SpawnFn = (_command, args, options) => {
    got = options.env;
    // #769 (sync): the actuator the real `claude` would start leaves its state record, and
    // `claude` prints its verbose message list (#742 round 3).
    fakeActuatorState(args);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    setImmediate(() => {
      out.end(
        verboseOutput(
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "x\nNOT DONE",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        ),
      );
      err.end();
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
  const trialDir = mkdtempSync(join(tmpdir(), "hcu-env-trial-"));
  const task = PUBLISHED.find((t) => t.taskId === "fc-v1-001");
  if (task === undefined) throw new Error("fixture");
  const plan = trialLaunchPlan(config(), task, { runId: "k", trialKey: "k" }, trialDir, ROOT);
  const driver = claudeDriver({
    spawn,
    command: "claude",
    env,
    envAllowlist: config().childEnvAllowlist,
    capture: async () => ({}),
  });
  await driver
    .transport({ task, runId: "k", trialKey: "k", trialDir, signal: new AbortController().signal })
    .runAgent(plan, null);
  return { ...(got as Record<string, string>) };
}

describe("#750: one ssh environment for the probe and the actuator (names only)", () => {
  it("hcuSshEnv keeps exactly the child allowlist's names and drops everything else", () => {
    expect(names(hcuSshEnv(harnessEnv()))).toEqual([...CHILD_ENV_ALLOWLIST].sort());
    expect(names(hcuSshEnv({ PATH: "/bin", SSH_AUTH_SOCK: "/x" }))).toEqual(["PATH"]);
    // The allowlist is the one the agent's `claude` runs under.
    expect(config().childEnvAllowlist).toEqual(CHILD_ENV_ALLOWLIST);
  });

  it("in process: the probe's ssh and the actuator's ssh get the same names, all allowlisted", async () => {
    const env = harnessEnv();
    const probe = capturingSpawn();
    await expect(
      realHcuProbe(probe.spawn, "/home/op", () => {}, 2000, undefined, env),
    ).rejects.toThrow("hcu-unreachable");
    // The actuator runs inside Claude Code: its environment is what claudeDriver gives claude,
    // plus whatever Claude Code itself adds for its MCP servers (modelled by two extra names).
    const actuatorProcess = { ...(await claudeEnvFor(env)), CLAUDECODE: "1", MCP_EXTRA: "1" };
    const actuator = capturingSpawn();
    openHcuSession(actuator.spawn, HCU_GUEST_COMMAND, "/home/op", actuatorProcess).close();
    expect(probe.seen).toHaveLength(1);
    expect(actuator.seen).toHaveLength(1);
    const probeNames = names(probe.seen[0]?.env);
    expect(probeNames).toEqual(names(actuator.seen[0]?.env));
    expect(probeNames).toEqual([...CHILD_ENV_ALLOWLIST].sort());
    expect(probeNames).not.toContain("SSH_AUTH_SOCK");
    // stdio is unchanged: HCU's stderr is still dropped.
    expect(probe.seen[0]?.stdio).toEqual(["pipe", "pipe", "ignore"]);
  });

  it("the probe never passes a harness-only name, whatever the harness has", async () => {
    const env = harnessEnv({ ANYTHING_ELSE: "1", NODE_OPTIONS: "--x" });
    const probe = capturingSpawn();
    await realHcuProbe(probe.spawn, "/h", () => {}, 2000, undefined, env).catch(() => {});
    for (const name of names(probe.seen[0]?.env)) expect(CHILD_ENV_ALLOWLIST).toContain(name);
    expect(names(probe.seen[0]?.env)).not.toContain("NODE_OPTIONS");
  });

  it("the only environment read on either HCU path is hcuSshEnv's allowlist copy", () => {
    const helper = readFileSync(join(ROOT, "src/pilot/hcu-ssh-env.ts"), "utf8");
    const code = helper.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code.match(/process\.env/g)).toHaveLength(1);
    expect(code).toMatch(/childEnv\(source, CHILD_ENV_ALLOWLIST\)/);
    const channel = readFileSync(join(ROOT, "src/pilot/hcu-ssh.ts"), "utf8");
    expect(channel).toMatch(/env: hcuSshEnv\(envSource\),/);
    // The comment the issue names is true now, and says why.
    const capture = readFileSync(join(ROOT, "src/pilot/vm-capture.ts"), "utf8");
    expect(capture).toMatch(/the probe sees what the\s+\* agent will see/);
    expect(capture).toMatch(/#750/);
  });
});

describe("#750 end to end: the names a fake ssh received from the real probe and the real actuator CLI", () => {
  it("are identical, and the actuator CLI records the loss it then saw (#743)", {
    timeout: 60_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "hcu-env-e2e-"));
    const bin = join(root, "bin");
    const home = join(root, "home");
    const trialDir = join(root, "trial");
    for (const d of [bin, join(home, "VMs", "myco-win11"), trialDir])
      mkdirSync(d, { recursive: true });
    // The fake `ssh`: appends the sorted NAMES of its environment next to its -F config, then
    // exits without speaking MCP (so HCU is unreachable). It never prints a value.
    const fakeSsh = join(bin, "ssh");
    writeFileSync(
      fakeSsh,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const cfg = process.argv[process.argv.indexOf("-F") + 1];',
        'const out = path.join(path.dirname(cfg), "ssh-env-names.jsonl");',
        'fs.appendFileSync(out, JSON.stringify(Object.keys(process.env).sort()) + "\\n");',
        "",
      ].join("\n"),
    );
    chmodSync(fakeSsh, 0o755);
    const recorded = () =>
      readFileSync(join(home, "VMs", "myco-win11", "ssh-env-names.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[]);

    const env = harnessEnv({
      HOME: home,
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      TMPDIR: tmpdir(),
    });

    // 1. The real probe, in this (harness) process, with the harness environment.
    await expect(
      realHcuProbe(nodeSpawn as unknown as HcuSpawn, home, () => {}, 20_000, undefined, env),
    ).rejects.toThrow("hcu-unreachable");

    // 2. The real actuator CLI, started as Claude Code starts it: in the trial directory, with
    //    the environment claudeDriver gives `claude` (plus a name Claude Code may add).
    const actuatorEnv = { ...(await claudeEnvFor(env)), CLAUDECODE: "1" };
    const tsx = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const cli = nodeSpawn(
      process.execPath,
      [
        "--import",
        tsx,
        join(ROOT, "scripts", "myco-hcu.ts"),
        "mcp",
        "--hcu-command",
        HCU_GUEST_COMMAND,
        // #769 (sync): the plan's --state-file, in the same trial directory.
        "--state-file",
        join(trialDir, ACTUATOR_STATE_FILE),
      ],
      { cwd: trialDir, env: actuatorEnv, stdio: ["pipe", "pipe", "ignore"] },
    );
    let stdout = "";
    const replies = new Promise<Record<string, unknown>[]>((resolve) => {
      cli.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
        const lines = stdout.split("\n").filter((l) => l.trim() !== "");
        if (lines.length >= 2) resolve(lines.map((l) => JSON.parse(l)));
      });
    });
    const exited = new Promise<number | null>((r) => cli.on("close", (code) => r(code)));
    cli.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
    );
    cli.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "screenshot" } })}\n`,
    );
    const got = await replies;
    cli.stdin.end();
    expect(await exited).toBe(0);

    const [probeNames, actuatorNames] = recorded();
    expect(recorded()).toHaveLength(2);
    expect(probeNames).toEqual(actuatorNames);
    // Inside the receiving process, macOS's runtime adds `__CF_USER_TEXT_ENCODING` to every
    // process it starts, on both paths alike; `spawn` is never handed it (the in-process test
    // above pins exactly the names `spawn` gets). That one OS-added name is set aside here.
    const OS_ADDED = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
    expect(probeNames?.filter((n) => !OS_ADDED.includes(n))).toEqual(
      [...CHILD_ENV_ALLOWLIST].sort(),
    );
    expect(harnessEnv()).not.toHaveProperty("__CF_USER_TEXT_ENCODING");
    expect(probeNames).not.toContain("SSH_AUTH_SOCK");
    // The agent saw a code; the CLI recorded the loss (connect) for the harness (#743).
    expect(
      (got[1]?.result as { structuredContent?: unknown } | undefined)?.structuredContent,
    ).toEqual({ code: ACTUATOR_CODES.unavailable });
    expect(readActuatorRecord(trialDir)).toEqual({ state: "lost", cause: "connect" });
  });
});

/**
 * #743 round 2, B2, end to end with the REAL actuator CLI: an `ssh` that cannot be spawned at
 * all (none on PATH: `spawn ssh ENOENT`) no longer crashes the actuator with the record still
 * `serving`. The spawn error closes the HCU session, the connect fails, the agent sees codes
 * only, the CLI records `lost` (connect) and exits 0. Round 1's repro: the first `screenshot`
 * or `click` got no reply, the actuator died with exit 1 (an unhandled `error` event on the
 * `ssh` child) and the record said `serving`. PATH holds one empty directory: no SSH, no VM.
 * (Kept in this file, which already drives the CLI, so CI's related-test set stays narrow.)
 */
describe("#743 round 2, B2: the real actuator CLI with no ssh to spawn", () => {
  for (const first of ["screenshot", "click"] as const)
    it(`the first ${first} is answered with a code, the record says lost (connect), exit 0`, {
      timeout: 60_000,
    }, async () => {
      const root = mkdtempSync(join(tmpdir(), "hcu-cli-enoent-"));
      const bin = join(root, "empty-bin");
      const home = join(root, "home");
      const trialDir = join(root, "trial");
      for (const d of [bin, home, trialDir]) mkdirSync(d, { recursive: true });
      const tsx = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
      const cli = nodeSpawn(
        process.execPath,
        [
          "--import",
          tsx,
          join(ROOT, "scripts", "myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          HCU_GUEST_COMMAND,
          // #769 (sync): the plan's --state-file, in the same trial directory.
          "--state-file",
          join(trialDir, ACTUATOR_STATE_FILE),
        ],
        // Names only, no value from the harness: an empty PATH directory, so `ssh` is ENOENT.
        { cwd: trialDir, env: { PATH: bin, HOME: home }, stdio: ["pipe", "pipe", "ignore"] },
      );
      let stdout = "";
      const parsed = () =>
        stdout
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
      const exited = new Promise<number | null>((r) => cli.on("close", (code) => r(code)));
      // Settles on 3 replies OR on the actuator exiting first (a crash fails at once, not by
      // the test timeout).
      const replies = new Promise<Record<string, unknown>[]>((resolve) => {
        cli.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
          if (parsed().length >= 3) resolve(parsed());
        });
        void exited.then(() => resolve(parsed()));
      });
      const call = (id: number, name: string, args?: object) =>
        cli.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: args === undefined ? { name } : { name, arguments: args },
          })}\n`,
        );
      cli.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
      );
      if (first === "screenshot") call(2, "screenshot");
      else call(2, "click", { x: 1, y: 1 });
      call(3, "click", { x: 2, y: 2 });
      const got = await replies;
      cli.stdin.end();
      expect(await exited).toBe(0);
      expect(got).toHaveLength(3);
      for (const reply of got.slice(1))
        expect(
          (reply.result as { structuredContent?: unknown } | undefined)?.structuredContent,
        ).toEqual({ code: ACTUATOR_CODES.unavailable });
      expect(stdout).not.toMatch(/ENOENT|spawn/);
      expect(readActuatorRecord(trialDir)).toEqual({ state: "lost", cause: "connect" });
    });
});

/**
 * #743 round 3, B1 (round-2 verdict), end to end: the REAL actuator CLI, the REAL harness check
 * (`assertHcuHeld` with `realHcuConfirm`), and one fake `ssh` on PATH that speaks HCU's MCP.
 * The FIRST `ssh` process (the agent's own session) dies mid-session; every LATER one (the
 * harness's fresh-session backstop) is healthy. Round 2 accepted cases A, B and C as the
 * agent's outcome, because the backstop's new session worked. Each must now be a harness fault
 * (`transport-error`, `VM_FAULT.hcuLost`) decided by the agent's OWN session; D and E are the
 * controls. No VM, no real SSH, no network. The fake records environment NAMES only.
 */
describe("#743 round 3: the agent's OWN session dies while a new one works (real CLI, real check)", () => {
  /**
   * The fake `ssh`. Its plan (`ssh-plan.json` next to its -F config) says when the FIRST process
   * dies: `afterGui` = after answering that many GUI calls, or `afterConnect` = right after the
   * MCP handshake. Before dying it writes `ssh-1-died`. Every process appends its environment
   * NAMES (never a value) to `ssh-env-names.jsonl` and its GUI batches to `ssh-<n>-gui.jsonl`,
   * each with the state the trial's session record held when the batch arrived.
   */
  const FAKE_SSH = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const readline = require("node:readline");',
    'const dir = path.dirname(process.argv[process.argv.indexOf("-F") + 1]);',
    'fs.appendFileSync(path.join(dir, "ssh-count"), "x");',
    'const n = fs.readFileSync(path.join(dir, "ssh-count"), "utf8").length;',
    'fs.appendFileSync(path.join(dir, "ssh-env-names.jsonl"), JSON.stringify(Object.keys(process.env).sort()) + "\\n");',
    'const planFile = path.join(dir, "ssh-plan.json");',
    'const plan = n === 1 && fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, "utf8")) : {};',
    "let gui = 0;",
    "const die = () => {",
    '  fs.writeFileSync(path.join(dir, "ssh-1-died"), "");',
    "  process.exit(255);",
    "};",
    'const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
    'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const m = JSON.parse(line);",
    "  if (m.id === undefined) return;",
    '  if (m.method === "initialize") return send(m.id, { protocolVersion: "2025-06-18" });',
    '  if (m.method === "tools/list") {',
    '    send(m.id, { tools: [{ name: "GUI" }] });',
    "    if (plan.afterConnect) die();",
    "    return;",
    "  }",
    "  const actions = m.params.arguments.actions;",
    // The actuator's `ssh` runs in the trial directory: the record's state when the batch came.
    "  let r = null;",
    '  try { r = JSON.parse(fs.readFileSync("hcu-actuator.json", "utf8")).state; } catch {}',
    '  fs.appendFileSync(path.join(dir, "ssh-" + n + "-gui.jsonl"), JSON.stringify({ a: actions, r }) + "\\n");',
    // #796: `hangAction` never answers an action (the actuator is killed with it in flight);
    // `failGuiAfter` answers every GUI call after that many with an HCU error while `ssh` and
    // stdout stay up (a session that died silently).
    '  if (plan.hangAction && actions[0].type !== "screenshot") return;',
    // #799 round 2, B1: `holdProbe` holds every screenshot that arrives after the test wrote
    // `stdin-closed` (the actuator's shutdown probe) until it writes `release-probe`;
    // `holdAction` holds every non-screenshot action until it writes `release-action`. A
    // deterministic stand-in for a slow HCU call while a second actuator starts.
    "  const gate = (file, reply) => {",
    "    const poll = () => (fs.existsSync(path.join(dir, file)) ? reply() : setTimeout(poll, 10));",
    "    poll();",
    "  };",
    '  if (plan.holdProbe && actions[0].type === "screenshot" && fs.existsSync(path.join(dir, "stdin-closed")))',
    '    return gate("release-probe", () => send(m.id, { content: [{ type: "text", text: "{\\"ok\\":true}" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] }));',
    '  if (plan.holdAction && actions[0].type !== "screenshot")',
    '    return gate("release-action", () => send(m.id, { content: [{ type: "text", text: "{\\"ok\\":true}" }] }));',
    "  if (plan.failGuiAfter !== undefined && gui >= plan.failGuiAfter) {",
    "    gui += 1;",
    '    return send(m.id, { content: [{ type: "text", text: "{\\"ok\\":false}" }], isError: true });',
    "  }",
    '  if (actions[0].type === "screenshot")',
    '    send(m.id, { content: [{ type: "text", text: "{\\"ok\\":true}" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });',
    '  else send(m.id, { content: [{ type: "text", text: "{\\"ok\\":true}" }] });',
    "  gui += 1;",
    "  if (plan.afterGui !== undefined && gui >= plan.afterGui) die();",
    // #797 item 1: after that many GUI calls, one non-JSON line on stdout; `ssh` stays up.
    "  if (plan.garbageAfter !== undefined && gui === plan.garbageAfter) {",
    '    process.stdout.write("not json\\n");',
    '    fs.writeFileSync(path.join(dir, "ssh-1-died"), "");',
    "  }",
    "});",
    "",
  ].join("\n");

  type Step =
    | { readonly call: string; readonly args?: object }
    /** Wait until the first `ssh` died, then a little longer (the agent is "thinking"). */
    | { readonly waitDeath: true }
    /**
     * #796: send this action and do NOT wait for its reply; wait only until the first `ssh`
     * received it (with `hangAction` it is never answered: the action is in flight).
     */
    | { readonly inflight: string; readonly args: object }
    /**
     * #799 round 2, B1: Claude Code starts a SECOND actuator (same arguments, same trial
     * directory) while this one is still alive; wait until that second process exited.
     */
    | { readonly restart: true }
    /** #799 round 2: create this gate file next to the fake's config (see `holdAction`). */
    | { readonly release: string };

  /**
   * #799 round 2, B1: when the second actuator starts relative to the first one's clean end.
   * `during-probe`: once the first one's shutdown probe reached `ssh` (held by `holdProbe`);
   * `200ms`: 200 ms after its stdin closed (the round-1 verifier's reproduction), the probe
   * held until the second exited; `after-exit`: after the first one exited.
   */
  type RestartAtEnd = "during-probe" | "200ms" | "after-exit";

  /**
   * #796: how the agent's end reaches the actuator. `close`: Claude Code closes its stdin (a
   * clean MCP shutdown). `SIGTERM` / `SIGKILL`: the actuator process is killed instead, and its
   * input never ends cleanly.
   */
  type End = "close" | "SIGTERM" | "SIGKILL";

  /** One trial: the real CLI driven by `steps`, then the real harness check. */
  async function trial(
    plan: object | null,
    steps: readonly Step[],
    o: {
      readonly end?: End;
      readonly listTools?: boolean;
      readonly restartAtEnd?: RestartAtEnd;
      /** #799 round 2: SIGKILL the actuator while its shutdown probe is held (`holdProbe`). */
      readonly killDuringProbe?: boolean;
    } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "hcu-own-"));
    const bin = join(root, "bin");
    const home = join(root, "home");
    const vmDir = join(home, "VMs", "myco-win11");
    const trialDir = join(root, "trial");
    for (const d of [bin, vmDir, trialDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "ssh"), FAKE_SSH);
    chmodSync(join(bin, "ssh"), 0o755);
    if (plan !== null) writeFileSync(join(vmDir, "ssh-plan.json"), JSON.stringify(plan));
    const env = harnessEnv({
      HOME: home,
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      TMPDIR: tmpdir(),
    });
    const actuatorEnv = { ...(await claudeEnvFor(env)), CLAUDECODE: "1" };
    const tsx = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const startCli = () =>
      nodeSpawn(
        process.execPath,
        [
          "--import",
          tsx,
          join(ROOT, "scripts", "myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          HCU_GUEST_COMMAND,
          // #769 (sync): the plan's --state-file, in the same trial directory.
          "--state-file",
          join(trialDir, ACTUATOR_STATE_FILE),
        ],
        { cwd: trialDir, env: actuatorEnv, stdio: ["pipe", "pipe", "ignore"] },
      );
    /** The state field of the record file itself (not the harness's reading, which reads the marker first). */
    const rawRecordState = (): unknown => {
      try {
        return (
          JSON.parse(readFileSync(join(trialDir, HCU_ACTUATOR_RECORD), "utf8")) as {
            state?: unknown;
          }
        ).state;
      } catch {
        return null;
      }
    };
    const cli = startCli();
    let cliDone = false;
    const exited = new Promise<number | null>((r) =>
      cli.on("close", (code) => {
        cliDone = true;
        r(code);
      }),
    );
    /** #799 round 2: what each second actuator did: its exit code, and whether the first was alive. */
    const restarts: { code: number | null; firstAlive: boolean; record: unknown }[] = [];
    const restart = async () => {
      const second = startCli();
      const code = await new Promise<number | null>((r) => second.on("close", (c) => r(c)));
      restarts.push({ code, firstAlive: !cliDone, record: rawRecordState() });
    };
    let buffer = "";
    const waiting: ((reply: Record<string, unknown>) => void)[] = [];
    cli.stdout.on("data", (d: Buffer) => {
      buffer += d.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() !== "") waiting.shift()?.(JSON.parse(line));
        nl = buffer.indexOf("\n");
      }
    });
    let id = 0;
    const request = (method: string, params: object) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        waiting.push(resolve);
        void exited.then(() => reject(new Error("the actuator exited before replying")));
        cli.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
      });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await request("initialize", {});
    // Claude Code takes the server's tools before the agent starts (#796: an actuator whose
    // tools were never listed never writes `closed`).
    if (o.listTools !== false) await request("tools/list", {});
    const seen: unknown[] = [];
    const gui1 = join(vmDir, "ssh-1-gui.jsonl");
    for (const step of steps) {
      if ("restart" in step) {
        await restart();
        continue;
      }
      if ("release" in step) {
        writeFileSync(join(vmDir, step.release), "");
        continue;
      }
      if ("inflight" in step) {
        cli.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: step.inflight, arguments: step.args } })}\n`,
        );
        const sent = () =>
          existsSync(gui1) &&
          readFileSync(gui1, "utf8")
            .trim()
            .split("\n")
            .some((l) => (JSON.parse(l) as { a: { type: string }[] }).a[0]?.type !== "screenshot");
        for (let i = 0; i < 200 && !sent(); i++) await sleep(25);
        expect(sent()).toBe(true);
        continue;
      }
      if ("waitDeath" in step) {
        for (let i = 0; i < 200 && !existsSync(join(vmDir, "ssh-1-died")); i++) await sleep(25);
        expect(existsSync(join(vmDir, "ssh-1-died"))).toBe(true);
        await sleep(500);
        continue;
      }
      const reply = await request(
        "tools/call",
        step.args === undefined ? { name: step.call } : { name: step.call, arguments: step.args },
      );
      const result = reply.result as {
        structuredContent?: { outcome?: string; code?: string };
        content?: { type: string }[];
      };
      seen.push(
        result.structuredContent?.outcome ??
          result.structuredContent?.code ??
          result.content?.[0]?.type,
      );
    }
    // The agent stopped: Claude Code closes the actuator's stdin (a clean MCP shutdown), or
    // (#796) the actuator process is killed instead.
    const end = o.end ?? "close";
    const guiLines = () =>
      existsSync(gui1) ? readFileSync(gui1, "utf8").trim().split("\n").length : 0;
    if (end === "close" && (o.restartAtEnd !== undefined || o.killDuringProbe === true)) {
      // #799 round 2: the fake holds the shutdown probe (`holdProbe`) from here on.
      const before = guiLines();
      writeFileSync(join(vmDir, "stdin-closed"), "");
      cli.stdin.end();
      const probeArrived = async () => {
        for (let i = 0; i < 400 && guiLines() === before; i++) await sleep(25);
        expect(guiLines()).toBe(before + 1);
      };
      if (o.killDuringProbe === true) {
        await probeArrived();
        cli.kill("SIGKILL");
        expect(await exited).toBe(null);
        await sleep(300);
      } else if (o.restartAtEnd === "after-exit") {
        writeFileSync(join(vmDir, "release-probe"), "");
        expect(await exited).toBe(0);
        await restart();
      } else {
        if (o.restartAtEnd === "during-probe") await probeArrived();
        else await sleep(200);
        await restart();
        writeFileSync(join(vmDir, "release-probe"), "");
        expect(await exited).toBe(0);
      }
    } else if (end === "close") {
      cli.stdin.end();
      expect(await exited).toBe(0);
    } else {
      cli.kill(end);
      expect(await exited).toBe(null);
      // Its `ssh` child got end-of-input and exited; nothing is left to write anything.
      await sleep(300);
    }
    const record = readActuatorRecord(trialDir);
    // The harness, after `claude` exited: the REAL check, with the REAL fresh-session backstop
    // through the same fake `ssh` (a LATER process, so healthy).
    const lines: string[] = [];
    let verdict: "accepted" | HarnessFault;
    try {
      await assertHcuHeld(
        trialDir,
        null,
        {
          confirmHcu: (log) =>
            realHcuConfirm(nodeSpawn as unknown as HcuSpawn, home, log, 20_000, env),
        },
        (l) => lines.push(l),
      );
      verdict = "accepted";
    } catch (error) {
      if (!(error instanceof HarnessFault)) throw error;
      verdict = error;
    }
    const namesFile = join(vmDir, "ssh-env-names.jsonl");
    const sshNames = existsSync(namesFile)
      ? readFileSync(namesFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as string[])
      : [];
    /** Each GUI batch session `n` received: its first action's type, and the record's state then. */
    const guiOf = (n: number): { type: string; record: string | null }[] =>
      existsSync(join(vmDir, `ssh-${n}-gui.jsonl`))
        ? readFileSync(join(vmDir, `ssh-${n}-gui.jsonl`), "utf8")
            .trim()
            .split("\n")
            .map((l) => {
              const b = JSON.parse(l) as { a: { type: string }[]; r: string | null };
              return { type: b.a[0]?.type ?? "", record: b.r };
            })
        : [];
    return {
      seen,
      record,
      verdict,
      lines,
      sshNames,
      guiOf,
      trialDir,
      restarts,
      finalRawState: rawRecordState(),
    };
  }

  const isOwnSessionFault = (v: "accepted" | HarnessFault) =>
    v !== "accepted" && v.harnessClass === "transport-error" && v.message === VM_FAULT.hcuLost;
  const click = (x: number) => ({ call: "click", args: { x, y: x } });
  const T = { timeout: 60_000 };

  it(
    "A: one screenshot, then the agent's ssh exits; click, click, NOT DONE: a harness fault",
    T,
    async () => {
      const r = await trial({ afterGui: 1 }, [
        { call: "screenshot" },
        { waitDeath: true },
        click(1),
        click(2),
      ]);
      expect(r.seen).toEqual(["image", ACTUATOR_CODES.unavailable, ACTUATOR_CODES.unavailable]);
      expect(r.record).toEqual({ state: "lost", cause: "session-exit" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.lines).toEqual([HCU_LOSS_LOG("session-exit")]);
      // The fault came from the agent's own session: the fresh backstop was never consulted.
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "A, racing: the agent clicks at once after the screenshot (no wait): still a harness fault",
    T,
    async () => {
      const r = await trial({ afterGui: 1 }, [{ call: "screenshot" }, click(1), click(2)]);
      expect(r.record.state).toBe("lost");
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "B: ssh exits right after the connect; click, click, NOT DONE: a harness fault",
    T,
    async () => {
      const r = await trial({ afterConnect: true }, [
        { call: "screenshot" },
        { waitDeath: true },
        click(1),
        click(2),
      ]);
      // The handshake finished, then the session died. Whether the death or the first GUI call
      // won the race, the agent's own session reported it, and every later call was refused.
      expect(r.seen.slice(1)).toEqual([ACTUATOR_CODES.unavailable, ACTUATOR_CODES.unavailable]);
      expect(r.record.state).toBe("lost");
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "B, without a screenshot first: connect, ssh exits, click, click: a harness fault",
    T,
    async () => {
      const r = await trial({ afterConnect: true }, [click(1), click(2)]);
      expect(r.record.state).toBe("lost");
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "C: type delivered, ssh exits, the save key, DONE: the DONE is never scored (harness fault)",
    T,
    async () => {
      // GUI calls on the first session: the agent's screenshot, the type, the actuator's own
      // screenshot after the type. Then it dies.
      const r = await trial({ afterGui: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { waitDeath: true },
        { call: "press_key", args: { x: 0, y: 0, key: "ctrl+s" } },
      ]);
      expect(r.seen).toEqual(["image", "delivered", ACTUATOR_CODES.unavailable]);
      expect(r.record).toEqual({ state: "lost", cause: "session-exit" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      // The save key was never sent: the first session saw the type and its confirming screenshot.
      expect(r.guiOf(1).map((b) => b.type)).toEqual(["screenshot", "click", "screenshot"]);
    },
  );

  it(
    "C, racing: the save key is sent at once after the type (no wait): still a harness fault",
    T,
    async () => {
      const r = await trial({ afterGui: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { call: "press_key", args: { x: 0, y: 0, key: "ctrl+s" } },
      ]);
      expect(r.record.state).toBe("lost");
      expect(isOwnSessionFault(r.verdict)).toBe(true);
    },
  );

  it(
    "F: the session dies after the last action was confirmed, and the agent claims DONE with no further call: a harness fault",
    T,
    async () => {
      // Nothing the agent did after the death: only the session's own end can report it.
      const r = await trial({ afterGui: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { waitDeath: true },
      ]);
      expect(r.seen).toEqual(["image", "delivered"]);
      expect(r.record).toEqual({ state: "lost", cause: "session-exit" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
    },
  );

  it("D (control): the session dies, three clicks: a harness fault", T, async () => {
    const r = await trial({ afterConnect: true }, [click(1), click(2), click(3)]);
    expect(r.record.state).toBe("lost");
    expect(isOwnSessionFault(r.verdict)).toBe(true);
    expect(r.sshNames).toHaveLength(1);
  });

  it(
    "E (control): healthy; screenshot, type, screenshot: the agent's outcome, with the backstop passing",
    T,
    async () => {
      const r = await trial(null, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { call: "screenshot" },
      ]);
      expect(r.seen).toEqual(["image", "delivered", "image"]);
      // #796: the clean shutdown wrote the final state; only that is accepted.
      expect(r.record).toEqual({ state: "closed" });
      expect(r.verdict).toBe("accepted");
      expect(r.lines).toEqual([HCU_FINAL_CHECK_LOG.ok]);
      // Every call of the agent ran on ONE session; the type was followed by its own screenshot.
      // The record each batch found: `unconfirmed` was on disk BEFORE anything was sent (the
      // first screenshot, then the type), `held` after each screenshot that succeeded. The last
      // batch is the #796 shutdown screenshot on the same session, after the input ended.
      expect(r.guiOf(1)).toEqual([
        { type: "screenshot", record: "unconfirmed" },
        { type: "click", record: "unconfirmed" },
        { type: "screenshot", record: "unconfirmed" },
        { type: "screenshot", record: "held" },
        { type: "screenshot", record: "held" },
      ]);
      // The backstop was a second, NEW session (one screenshot). Round-2 X2: its `ssh` got the
      // same allowlisted NAMES as the agent's actuator `ssh`.
      expect(r.guiOf(2)).toHaveLength(1);
      expect(r.sshNames).toHaveLength(2);
      expect(r.sshNames[1]).toEqual(r.sshNames[0]);
      const OS_ADDED = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
      expect(r.sshNames[1]?.filter((n) => !OS_ADDED.includes(n))).toEqual(
        [...CHILD_ENV_ALLOWLIST].sort(),
      );
    },
  );

  it(
    "E2 (control): the agent never touched the GUI, clean shutdown: closed, the backstop decides, accepted",
    T,
    async () => {
      const r = await trial(null, []);
      expect(r.record).toEqual({ state: "closed" });
      expect(r.verdict).toBe("accepted");
      expect(r.lines).toEqual([HCU_FINAL_CHECK_LOG.ok]);
      // No session of the agent's was opened, so no shutdown screenshot: only the backstop's ssh.
      expect(r.sshNames).toHaveLength(1);
      expect(r.guiOf(1)).toHaveLength(1);
    },
  );

  // #796 (#767 round-3 B3, the verifier's H12-H15): the actuator PROCESS dies. Before #796 the
  // record kept the last state a live actuator wrote (`held`, `idle`) and the harness accepted
  // it. Now only the clean-shutdown `closed` is accepted, and nothing writes it on a kill.
  const isNotClosedFault = (r: { verdict: "accepted" | HarnessFault; lines: string[] }) =>
    isOwnSessionFault(r.verdict) && r.lines.join("|") === HCU_LOSS_LOG(HCU_NOT_CLOSED_CAUSE);

  it(
    "H12: screenshot, type (confirmed), then the actuator gets SIGTERM: held, a harness fault",
    T,
    async () => {
      const r = await trial(
        null,
        [{ call: "screenshot" }, { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } }],
        { end: "SIGTERM" },
      );
      expect(r.seen).toEqual(["image", "delivered"]);
      expect(r.record).toEqual({ state: "held" });
      expect(isNotClosedFault(r)).toBe(true);
      // Decided by the record alone: the fresh-session backstop never ran.
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it("H13: the same with SIGKILL: held, a harness fault", T, async () => {
    const r = await trial(
      null,
      [{ call: "screenshot" }, { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } }],
      { end: "SIGKILL" },
    );
    expect(r.seen).toEqual(["image", "delivered"]);
    expect(r.record).toEqual({ state: "held" });
    expect(isNotClosedFault(r)).toBe(true);
    expect(r.sshNames).toHaveLength(1);
  });

  it(
    "H14 (still a fault): SIGKILL while an action is in flight: unconfirmed, a harness fault",
    T,
    async () => {
      const r = await trial(
        { hangAction: true },
        [{ call: "screenshot" }, { inflight: "press_key", args: { x: 0, y: 0, key: "ctrl+s" } }],
        { end: "SIGKILL" },
      );
      expect(r.record).toEqual({ state: "unconfirmed" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.lines).toEqual([HCU_LOSS_LOG(HCU_UNCONFIRMED_CAUSE)]);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it("H15: the actuator gets SIGTERM before any GUI call: idle, a harness fault", T, async () => {
    const r = await trial(null, [], { end: "SIGTERM" });
    expect(r.record).toEqual({ state: "idle" });
    expect(isNotClosedFault(r)).toBe(true);
    // No ssh at all: neither the agent's (never opened) nor the backstop's (never reached).
    expect(r.sshNames).toEqual([]);
  });

  it(
    "H15, SIGKILL: the actuator killed before any GUI call: idle, a harness fault",
    T,
    async () => {
      const r = await trial(null, [], { end: "SIGKILL" });
      expect(r.record).toEqual({ state: "idle" });
      expect(isNotClosedFault(r)).toBe(true);
      expect(r.sshNames).toEqual([]);
    },
  );

  it(
    "#796: an actuator whose tools were never listed (Claude Code never took them) closes its input cleanly: idle, a harness fault",
    T,
    async () => {
      const r = await trial(null, [], { listTools: false });
      expect(r.record).toEqual({ state: "idle" });
      expect(isNotClosedFault(r)).toBe(true);
      expect(r.sshNames).toEqual([]);
    },
  );

  it(
    "#796 shutdown probe: the agent's session dies silently after its last confirming screenshot (ssh up, no further call): a harness fault",
    T,
    async () => {
      // GUI calls 1-3 (screenshot, the type, its confirming screenshot) are answered; from then
      // on every GUI call gets an HCU error while `ssh` and its stdout stay up. Nothing the agent
      // did can see it: only the shutdown screenshot on its own session does.
      const r = await trial({ failGuiAfter: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
      ]);
      expect(r.seen).toEqual(["image", "delivered"]);
      expect(r.record).toEqual({ state: "lost", cause: "screenshot" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.lines).toEqual([HCU_LOSS_LOG("screenshot")]);
      expect(r.guiOf(1).map((b) => b.type)).toEqual([
        "screenshot",
        "click",
        "screenshot",
        "screenshot",
      ]);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "#797 item 1, H10: the MCP client closes itself (a non-JSON line from HCU) after the last confirming screenshot, no further call: latched at once (session-exit), a harness fault",
    T,
    async () => {
      const r = await trial({ garbageAfter: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { waitDeath: true },
      ]);
      expect(r.seen).toEqual(["image", "delivered"]);
      // Latched by the session's end, not by the shutdown probe: no fourth GUI batch was sent.
      expect(r.record).toEqual({ state: "lost", cause: "session-exit" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.lines).toEqual([HCU_LOSS_LOG("session-exit")]);
      expect(r.guiOf(1).map((b) => b.type)).toEqual(["screenshot", "click", "screenshot"]);
      expect(r.sshNames).toHaveLength(1);
    },
  );

  it(
    "#797 item 1, H11: the same, then one more call: ACTUATOR_UNAVAILABLE, a harness fault",
    T,
    async () => {
      const r = await trial({ garbageAfter: 3 }, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
        { waitDeath: true },
        { call: "press_key", args: { x: 0, y: 0, key: "ctrl+s" } },
      ]);
      expect(r.seen).toEqual(["image", "delivered", ACTUATOR_CODES.unavailable]);
      expect(r.record).toEqual({ state: "lost", cause: "session-exit" });
      expect(isOwnSessionFault(r.verdict)).toBe(true);
      expect(r.guiOf(1).map((b) => b.type)).toEqual(["screenshot", "click", "screenshot"]);
    },
  );

  /**
   * #796 with #769's transcript-accounting rule: an actuator call made AFTER the actuator
   * process died. The real CLI handles two calls, then is killed; the agent's third actuator
   * call never reaches it (Claude Code answers it with an error of its own), so the transcript
   * shows three actuator calls and the actuator's state file accounts for two. Two independent
   * defences each fault the attempt: #769's account check (`checkActuatorAccount`, the
   * transport's rule) and #796's missing clean-shutdown marker (`assertHcuHeld`).
   */
  const grant = (tool: string) => {
    const name = ACTUATOR_GRANTS.find((g) => g.endsWith(`__${tool}`));
    if (name === undefined) throw new Error(tool);
    return name;
  };
  const transcript = (tools: readonly string[]) =>
    verboseOutput(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "NOT DONE" }),
      tools.map(grant),
    );
  const account = (trialDir: string, tools: readonly string[]) => {
    try {
      checkActuatorAccount(
        readActuatorStateFile(join(trialDir, ACTUATOR_STATE_FILE)),
        transcriptToolCalls(transcript(tools)),
      );
      return "accounted";
    } catch (error) {
      if (!(error instanceof HarnessFault)) throw error;
      return error;
    }
  };

  for (const end of ["SIGTERM", "SIGKILL"] as const)
    it(
      `#796 + #769: an actuator call after the actuator died (${end}) is a harness fault twice over: the transcript outruns the record, and no closed marker`,
      T,
      async () => {
        const r = await trial(
          null,
          [{ call: "screenshot" }, { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } }],
          { end },
        );
        expect(r.seen).toEqual(["image", "delivered"]);
        // The agent then clicked once more: the call the dead actuator never saw.
        const fault = account(r.trialDir, ["screenshot", "type_text", "click"]);
        expect(fault).toBeInstanceOf(HarnessFault);
        expect((fault as HarnessFault).harnessClass).toBe("transport-error");
        expect((fault as HarnessFault).message).toBe(
          "the actuator's record accounts for 2 call(s), the transcript shows 3",
        );
        // Independently, the session record never says closed.
        expect(r.record).toEqual({ state: "held" });
        expect(isNotClosedFault(r)).toBe(true);
      },
    );

  it(
    "#796 + #769 (control): a clean shutdown whose record accounts for every transcript call is accepted by both checks",
    T,
    async () => {
      const r = await trial(null, [
        { call: "screenshot" },
        { call: "type_text", args: { x: 1, y: 1, text: "REVISED-1" } },
      ]);
      expect(account(r.trialDir, ["screenshot", "type_text"])).toBe("accounted");
      expect(r.record).toEqual({ state: "closed" });
      expect(r.verdict).toBe("accepted");
      // The shutdown probe is the harness's own screenshot, never a counted agent call.
      expect(readActuatorStateFile(join(r.trialDir, ACTUATOR_STATE_FILE))).toMatchObject({
        calls: 2,
        screenshots: 1,
      });
    },
  );

  /**
   * #799 round 2, B1 (round-1 verdict): Claude Code restarts the actuator. The first one (A)
   * served a screenshot and a click (`held`); a second one (B) starts in the same trial
   * directory, records `lost` (`restart`, then `crash` when its state file already exists) and
   * exits 1: the agent has no GUI tools from then on. A's later writes (its clean end's
   * `closed`, or `held` for a call it answers after B started) must never replace B's loss:
   * the record file ITSELF ends `lost`, and the trial is a harness fault decided before the
   * backstop. `checkActuatorAccount` alone would pass (the agent, toolless, made no more
   * calls), so the record is the only defence here. The probe gate (`holdProbe`) makes the
   * timing deterministic; nothing is live.
   */
  const assertRestartIsFault = (
    r: Awaited<ReturnType<typeof trial>>,
    firstAliveWhenSecondExited: boolean,
  ) => {
    expect(r.restarts).toHaveLength(1);
    expect(r.restarts[0]).toEqual({
      code: 1,
      firstAlive: firstAliveWhenSecondExited,
      record: "lost",
    });
    expect(r.finalRawState).toBe("lost");
    expect(r.record).toEqual({ state: "lost", cause: "restart" });
    expect(isOwnSessionFault(r.verdict)).toBe(true);
    expect(r.lines).toEqual([HCU_LOSS_LOG("restart")]);
    // Decided by the record: the fresh-session backstop was never consulted.
    expect(r.sshNames).toHaveLength(1);
    expect(account(r.trialDir, ["screenshot", "click"])).toBe("accounted");
  };

  for (const at of ["200ms", "during-probe", "after-exit"] as const)
    it(
      `B1: a second actuator starts ${at === "200ms" ? "200 ms after the first one's stdin closed (the verifier's reproduction)" : at === "during-probe" ? "while the first one's shutdown probe is in flight" : "after the first one wrote closed and exited"}: the record ends lost, a harness fault`,
      T,
      async () => {
        const r = await trial({ holdProbe: true }, [{ call: "screenshot" }, click(1)], {
          restartAtEnd: at,
        });
        expect(r.seen).toEqual(["image", "delivered"]);
        assertRestartIsFault(r, at !== "after-exit");
      },
    );

  it(
    "B1: a second actuator starts BEFORE the first one's input ends: the record ends lost, a harness fault",
    T,
    async () => {
      const r = await trial(null, [{ call: "screenshot" }, click(1), { restart: true }]);
      expect(r.seen).toEqual(["image", "delivered"]);
      assertRestartIsFault(r, true);
    },
  );

  it(
    "B1: the first actuator answers a call that was in flight when the second one started: its held never replaces the loss",
    T,
    async () => {
      const r = await trial({ holdAction: true }, [
        { call: "screenshot" },
        { inflight: "click", args: { x: 1, y: 1 } },
        { restart: true },
        { release: "release-action" },
      ]);
      expect(r.seen).toEqual(["image"]);
      assertRestartIsFault(r, true);
      // A's own post-action screenshot did run on its session after B's loss was recorded.
      expect(r.guiOf(1).map((g) => g.type)).toEqual([
        "screenshot",
        "click",
        "screenshot",
        "screenshot",
      ]);
    },
  );

  it(
    "round-1 death point: the actuator is killed while its shutdown probe is in flight: held, a harness fault",
    T,
    async () => {
      const r = await trial({ holdProbe: true }, [{ call: "screenshot" }, click(1)], {
        killDuringProbe: true,
      });
      expect(r.seen).toEqual(["image", "delivered"]);
      expect(r.record).toEqual({ state: "held" });
      expect(r.finalRawState).toBe("held");
      expect(isNotClosedFault(r)).toBe(true);
    },
  );

  it(
    "round-2 X9: a restarted actuator (its record already there) refuses every call and never opens ssh",
    T,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "hcu-restart-"));
      const bin = join(root, "bin");
      const home = join(root, "home");
      const vmDir = join(home, "VMs", "myco-win11");
      const trialDir = join(root, "trial");
      for (const d of [bin, vmDir, trialDir]) mkdirSync(d, { recursive: true });
      writeFileSync(join(bin, "ssh"), FAKE_SSH);
      chmodSync(join(bin, "ssh"), 0o755);
      startActuatorRecord(trialDir).markHeld();
      const tsx = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
      const cli = nodeSpawn(
        process.execPath,
        [
          "--import",
          tsx,
          join(ROOT, "scripts", "myco-hcu.ts"),
          "mcp",
          "--hcu-command",
          HCU_GUEST_COMMAND,
          // #769 (sync): the plan's --state-file, in the same trial directory.
          "--state-file",
          join(trialDir, ACTUATOR_STATE_FILE),
        ],
        {
          cwd: trialDir,
          env: {
            HOME: home,
            PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      let stdout = "";
      const exited = new Promise<number | null>((r) => cli.on("close", (code) => r(code)));
      const replies = new Promise<Record<string, unknown>[]>((resolve) => {
        const parsed = () =>
          stdout
            .split("\n")
            .filter((l) => l.trim() !== "")
            .map((l) => JSON.parse(l) as Record<string, unknown>);
        cli.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
          if (parsed().length >= 3) resolve(parsed());
        });
        void exited.then(() => resolve(parsed()));
      });
      for (const [i, params] of [
        { name: "screenshot" },
        { name: "click", arguments: { x: 1, y: 1 } },
        { name: "screenshot" },
      ].entries())
        cli.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params })}\n`,
        );
      const got = await replies;
      cli.stdin.end();
      expect(await exited).toBe(0);
      expect(
        got.map((g) => (g.result as { structuredContent?: unknown }).structuredContent),
      ).toEqual([
        { code: ACTUATOR_CODES.unavailable },
        { code: ACTUATOR_CODES.unavailable },
        { code: ACTUATOR_CODES.unavailable },
      ]);
      expect(existsSync(join(vmDir, "ssh-count"))).toBe(false);
      expect(readActuatorRecord(trialDir)).toEqual({ state: "lost", cause: "restart" });
    },
  );

  it("the runbook says what is enforced: no 'agent's own channel' claim for the fresh-session backstop", () => {
    const runbook = readFileSync(join(ROOT, "docs/benchmark/pilot-runbook.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    // Round-2 verdict: these two claims were false (the backstop opens a NEW session).
    expect(runbook).not.toContain("ONE screenshot over the agent's own channel");
    expect(runbook).not.toMatch(/hcu-loss: final-check`\)\. This matches `hcu\+shell`/);
    // What is enforced, each pinned by a test above.
    expect(runbook).toContain("over a NEW session");
    expect(runbook).toContain("It is NOT a check of the agent's own session");
    expect(runbook).toContain("(`session-exit`");
    // #796: the open residual #767 stated is closed, and the runbook says what is enforced now.
    expect(runbook).not.toContain("OPEN RESIDUAL (#767 round-3 B3");
    expect(runbook).not.toMatch(/OPEN RESIDUAL[^.]*#796/);
    expect(runbook).not.toContain("only if the record says exactly `held`, or exactly `idle`");
    expect(runbook).not.toMatch(/Until #796 merges, no measured Windows trial counts/);
    expect(runbook).toContain(
      "accepts the agent's outcome only if the record says exactly `closed`",
    );
    expect(runbook).toContain("No signal or exit handler writes it");
    expect(runbook).toContain("`held` or `idle` (`not-closed`");
    expect(runbook).toContain("The gate on measured Windows trials that #767 left open is closed");
    expect(runbook).toContain("EVERY trial, healthy ones included, is a harness fault");
    expect(runbook).toContain("(the shutdown probe; a failure records `lost`, `screenshot`)");
    // #799 round 2, B1 (round-1 verdict): "`lost` is final" and "never over `lost`" held only
    // in one process's memory. The runbook now states the on-disk rule the B1 tests above run.
    expect(runbook).not.toContain("`lost` is final.");
    expect(runbook).not.toContain(
      "never over `unconfirmed` or `lost`, and nothing is written after it",
    );
    expect(runbook).toContain("A loss is final on disk, across actuator processes (#799 round 2)");
    expect(runbook).toContain(
      "an older actuator's later `held` or `closed` never replaces a newer one's `lost`",
    );
    expect(runbook).toContain(
      "`closed` and there is no loss marker (a marker in any form is `lost`)",
    );
    // Round-1 verdict N2: the one direction that does not fail closed is stated, not hidden.
    expect(runbook).toContain("One direction does NOT fail closed: an EARLY close.");
  });

  it("round-2 X3, #796: every record but closed is the fault, without the backstop (held, idle, lost of every cause, unconfirmed, missing)", async () => {
    /** #799 round 2: a plain state is well formed only with exactly one valid `instance`. */
    const fixture = (state: string) =>
      JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state, instance: "1-0123456789abcdef" });
    const records: [string | null, string][] = [
      ...HCU_LOSS_CAUSES.map((cause): [string, string] => [
        JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "lost", cause }),
        cause,
      ]),
      [fixture("unconfirmed"), "unconfirmed"],
      // #796: the last states a LIVE actuator wrote, with no clean end after them.
      [fixture("held"), "not-closed"],
      [fixture("idle"), "not-closed"],
      // #799 round 2: a closed record without its writer's instance is not closed.
      [JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "closed" }), "unknown"],
      [JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "serving" }), "unknown"],
      [JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "CLOSED" }), "unknown"],
      [
        JSON.stringify({ schema: HCU_ACTUATOR_RECORD_SCHEMA, state: "closed", after: "held" }),
        "unknown",
      ],
      [JSON.stringify({ schema: "other/1", state: "closed" }), "unknown"],
      [null, "no-record"],
    ];
    for (const [text, cause] of records) {
      const d = mkdtempSync(join(tmpdir(), "hcu-held-"));
      if (text !== null) writeFileSync(join(d, HCU_ACTUATOR_RECORD), text);
      let confirms = 0;
      const lines: string[] = [];
      const usage = { inputTokens: 3, outputTokens: 2 } as never;
      const fault = await assertHcuHeld(
        d,
        usage,
        {
          confirmHcu: async () => {
            confirms += 1;
          },
        },
        (l) => lines.push(l),
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(fault, String(text)).toBeInstanceOf(HarnessFault);
      expect((fault as HarnessFault).harnessClass).toBe("transport-error");
      expect((fault as HarnessFault).message).toBe(
        text === null ? VM_FAULT.actuatorRecord : VM_FAULT.hcuLost,
      );
      expect((fault as HarnessFault).usage).toBe(usage);
      expect(lines).toEqual([HCU_LOSS_LOG(cause)]);
      expect(confirms).toBe(0);
    }
    // Only closed reaches the backstop, and its failure is the same fault.
    for (const state of ["closed"]) {
      const d = mkdtempSync(join(tmpdir(), "hcu-held-"));
      writeFileSync(join(d, HCU_ACTUATOR_RECORD), fixture(state));
      await expect(
        assertHcuHeld(d, null, { confirmHcu: async () => {} }, () => {}),
      ).resolves.toBeUndefined();
      await expect(
        assertHcuHeld(
          d,
          null,
          { confirmHcu: async () => Promise.reject(new Error("x")) },
          () => {},
        ),
      ).rejects.toThrow(VM_FAULT.hcuLost);
    }
  });
});
