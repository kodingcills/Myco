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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { claudeDriver, type SpawnFn } from "../../src/pilot/claude-transport.ts";
import { CHILD_ENV_ALLOWLIST } from "../../src/pilot/config.ts";
import { ACTUATOR_CODES, HCU_GUEST_COMMAND } from "../../src/pilot/hcu-actuator.ts";
import { readActuatorRecord } from "../../src/pilot/hcu-actuator-record.ts";
import { type HcuSpawn, openHcuSession } from "../../src/pilot/hcu-ssh.ts";
import { hcuSshEnv } from "../../src/pilot/hcu-ssh-env.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import { realHcuProbe } from "../../src/pilot/vm-capture.ts";
import { config, PUBLISHED, ROOT } from "./helpers.ts";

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
  const spawn: SpawnFn = (_command, _args, options) => {
    got = options.env;
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    setImmediate(() => {
      out.end(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "x\nNOT DONE",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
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
