/**
 * Track E guards: the subscription-only preflight (names only, never values), the child
 * environment allowlist, and the CLI that cannot start a real trial in this change (explicit
 * flag + the printed plan's hash, then a refusal). These tests never run `claude` or a model.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHILD_ENV_ALLOWLIST } from "../../src/pilot/config.ts";
import {
  API_CREDENTIAL_NAMES,
  childEnv,
  preflightRefusal,
  subscriptionPreflight,
} from "../../src/pilot/launch.ts";
import { ROOT, tmp } from "./helpers.ts";

const CLI = join(ROOT, "scripts", "m2-r1-pilot.ts");

// PR #598 round 2, D2: these tests run the real CLI, so they must never be able to start a
// real trial or call a model, even if a launch guard regressed. Three locks, in every call:
//  - a TRAP `claude` first on PATH: it records any invocation (the last test fails) and exits 97;
//  - VITEST=1, so `realVmBackend` refuses to be built (no reset script, no guest channel);
//  - a spawnSync timeout, so a regression fails fast instead of sleeping through pacing.
const TRAP_DIR = tmp("myco-guard-trap-");
const TRAP_MARK = join(TRAP_DIR, "INVOKED");
writeFileSync(
  join(TRAP_DIR, "claude"),
  `#!/bin/sh\necho "trap claude invoked: $*" >> "${TRAP_MARK}"\nexit 97\n`,
);
chmodSync(join(TRAP_DIR, "claude"), 0o755);
const CLI_TIMEOUT_MS = 45_000;

/** A minimal child environment: no inherited variable can stand in for a credential. */
const baseEnv = () => ({
  PATH: `${TRAP_DIR}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: tmp("myco-pilot-home-"),
  VITEST: "1",
});
const cli = (args: string[], env: Record<string, string>) =>
  spawnSync("npx", ["tsx", CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });

/**
 * The argument text of every spawnSync call in `src`, in source order: from just after the
 * opening parenthesis to its matching close. The needle is assembled at run time, so this
 * helper is not one of the calls it finds.
 */
function spawnSyncCallBlocks(src: string): string[] {
  const needle = ["spawnSync", "("].join("");
  const blocks: string[] = [];
  for (let at = src.indexOf(needle); at >= 0; at = src.indexOf(needle, at + 1)) {
    const open = at + needle.length;
    let depth = 1;
    let i = open;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
    }
    blocks.push(src.slice(open, i - 1));
  }
  return blocks;
}

describe("subscription preflight (names only)", () => {
  it("refuses when any API-path credential name is configured, even empty", () => {
    // Pinned independently of the list itself (verifier round 1, V3): dropping any name from
    // API_CREDENTIAL_NAMES fails here instead of shrinking the loop below.
    const expected = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_VERTEX_BASE_URL",
      "ANTHROPIC_VERTEX_PROJECT_ID",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_PROFILE",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "AWS_BEARER_TOKEN_BEDROCK",
      "MYCO_ANTHROPIC_KEY_FILE",
    ];
    for (const name of expected) {
      expect(API_CREDENTIAL_NAMES, name).toContain(name);
      expect(subscriptionPreflight(["PATH", name]).configured, name).toEqual([name]);
    }
    for (const name of API_CREDENTIAL_NAMES) {
      const r = subscriptionPreflight(["PATH", "HOME", name]);
      expect(r.ok, name).toBe(false);
      expect(r.configured).toEqual([name]);
    }
    expect(subscriptionPreflight(["PATH", "HOME", "CLAUDE_CODE_OAUTH_TOKEN_x"]).ok).toBe(true);
  });

  it("reads names only: an environment whose values throw on access still preflights", () => {
    const env = new Proxy({ ANTHROPIC_API_KEY: "x", PATH: "y" } as Record<string, string>, {
      get() {
        throw new Error("a value was read");
      },
    });
    const r = subscriptionPreflight(Object.keys(env));
    expect(r).toEqual({ ok: false, configured: ["ANTHROPIC_API_KEY"] });
    expect(preflightRefusal(r)).toContain("ANTHROPIC_API_KEY");
  });

  it("the agent's environment carries allowlisted names only", () => {
    const parent = { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "synthetic", OTHER: "o" };
    const env = childEnv(parent, CHILD_ENV_ALLOWLIST);
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
    for (const name of API_CREDENTIAL_NAMES) expect(CHILD_ENV_ALLOWLIST).not.toContain(name);
  });
});

describe("the runner CLI refuses a real launch unless every precondition holds", () => {
  it("launch with an API-path variable set: refused, the name printed, the value never", {
    timeout: 60_000,
  }, () => {
    const r = cli(["launch", "--out", tmp(), "--launch-real-trials"], {
      ...baseEnv(),
      ANTHROPIC_API_KEY: "synthetic-value-not-a-key-7f3a",
    });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("ANTHROPIC_API_KEY");
    expect(`${r.stdout}${r.stderr}`).not.toContain("synthetic-value-not-a-key-7f3a");
  });

  it("launch without the flag or with a wrong plan hash: refused after printing the plan", {
    timeout: 60_000,
  }, () => {
    const out = tmp();
    const bare = cli(["launch", "--out", out], baseEnv());
    expect(bare.status).toBe(3);
    const plan = JSON.parse(bare.stdout) as { configSha256: string };
    expect(plan.configSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bare.stderr).toMatch(/--launch-real-trials and --plan-sha256/);
    const wrong = cli(
      ["launch", "--out", out, "--launch-real-trials", "--plan-sha256", "0".repeat(64)],
      baseEnv(),
    );
    expect(wrong.status).toBe(3);
    expect(wrong.stderr).toMatch(/--launch-real-trials and --plan-sha256/);
    // Flag and the right hash, but not under scripts/vm-session.sh: still refused (TIF-274),
    // before any VM, guest channel or `claude` is touched (test/pilot/live-launch.test.ts has
    // the trap `claude` and every other precondition).
    const right = cli(
      ["launch", "--out", out, "--launch-real-trials", "--plan-sha256", plan.configSha256],
      baseEnv(),
    );
    expect(right.status).toBe(3);
    expect(right.stderr).toMatch(/the VM session lock is not held/);
    expect(right.stderr).not.toMatch(/--launch-real-trials and --plan-sha256/);
    expect(existsSync(TRAP_MARK)).toBe(false);
  });

  it("every CLI call here carries the three locks: trap first on PATH, VITEST=1, a timeout", () => {
    const env = baseEnv();
    expect(env.PATH.split(":")[0]).toBe(TRAP_DIR);
    expect(env.VITEST).toBe("1");
    expect(CLI_TIMEOUT_MS).toBeLessThan(60_000);
    // The trap is what `claude` resolves to under that PATH, and it fails if run.
    const which = spawnSync("sh", ["-c", "command -v claude"], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(which.stdout.trim()).toBe(join(TRAP_DIR, "claude"));
    // No other spawnSync in this file: every CLI run goes through `cli`, plus the `command -v`
    // probe above. #604 N3: each call's own argument block is cut out of the source and pinned
    // to its timeout, so no pattern below can match itself (none sits inside a call block).
    const src = readFileSync(join(ROOT, "test", "pilot", "launch-guard.test.ts"), "utf8");
    const blocks = spawnSyncCallBlocks(src);
    expect(blocks).toHaveLength(2);
    const [cliCall, probeCall] = blocks as [string, string];
    expect(cliCall).toMatch(/^\s*"npx",/);
    expect(cliCall).toMatch(/\btimeout: CLI_TIMEOUT_MS,/);
    expect(probeCall).toMatch(/^\s*"sh", \["-c", "command -v claude"\]/);
    expect(probeCall).toMatch(/\btimeout: 10_000,/);
  });

  it("the CLI wires no live transport and spawns no process", () => {
    const src = readFileSync(CLI, "utf8");
    expect(src).not.toMatch(/from "[^"]*(claude-transport|child_process)[^"]*"/);
    expect(src).not.toMatch(/claudeDriver\(/);
  });

  it("no pilot test runs the claude CLI: transports are fakes", () => {
    const dir = join(ROOT, "test", "pilot");
    for (const f of ["config.test.ts", "resume.test.ts", "pacing.test.ts", "dry-run.test.ts"]) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/claudeDriver|claude-transport|["'`]claude["'`]/);
    }
    const transport = readFileSync(join(dir, "claude-transport.test.ts"), "utf8");
    // Type-only imports are fine; a value import could spawn a real process.
    expect(transport).not.toMatch(/^import (?!type )[^;]*from "node:child_process"/m);
  });
});

describe("the guard's trap claude was never run", () => {
  it("no CLI run in this file invoked a `claude` binary", () => {
    expect(existsSync(TRAP_MARK)).toBe(false);
  });
});
