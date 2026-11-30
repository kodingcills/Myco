/**
 * TIF-268: the hcu+shell CLI's real-run refusals, end to end, and the refusal functions on
 * their own. The CLI is spawned with a minimal environment and a trap `claude` first on PATH;
 * `launch` always stops at its refusals here (no lead GO is committed, and no vm-session.sh
 * holds the VM lock), so no test reaches the VM or a model.
 */
import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HCU_GUEST_COMMAND,
  guestShellSha256,
} from "../../../src/baseline/hcu-shell-live/live-vm.ts";
import {
  coldBootGuardProblems,
  gatedHcuLaunch,
  LEAD_GO_FILE,
  LEAD_GO_SCHEMA,
  leadGoProblems,
  liveRefusals,
} from "../../../src/baseline/hcu-shell-live/refusals.ts";
import {
  demoTasks,
  hcuRunPlan,
  loadFcV1,
  planSha256,
} from "../../../src/baseline/hcu-shell-live/runner.ts";
import type { AuthPreflightCode } from "../../../src/pilot/auth-preflight.ts";
import type { SpawnFn } from "../../../src/pilot/claude-cli.ts";
import { useClaudeTrap } from "./helpers.ts";

const trap = useClaudeTrap();
const ROOT = resolve(".");
const SHA = planSha256(
  hcuRunPlan(demoTasks(loadFcV1(ROOT)), {
    hcuGuestCommand: DEFAULT_HCU_GUEST_COMMAND,
    guestShellSha256: guestShellSha256(ROOT),
  }),
);

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync("npx", ["tsx", "scripts/m2-hcu-shell-run.ts", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      PATH: `${trap.dir}${delimiter}${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? "/tmp",
      ...extraEnv,
      // #604 F3: VITEST=1 on every test subprocess that can reach a live launch.
      VITEST: "1",
    },
    timeout: 120_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const codes = (stderr: string) =>
  [...stderr.matchAll(/^ {2}- ([a-z0-9-]+):/gm)].map((m) => m[1]).sort();

describe("launch refuses without every real-run precondition", () => {
  it("prints the plan and refuses with every reason when nothing is given", () => {
    const r = cli(["launch", "--out", mkdtempSync(join(tmpdir(), "hcu-cli-"))]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout).planSha256).toBe(SHA);
    expect(codes(r.stderr)).toEqual(
      ["launch-flag-missing", "lead-go-missing", "plan-sha256-mismatch", "vm-lock-not-held"].sort(),
    );
  }, 120_000);
  it("the flag and the right hash still wait for the lead's GO and the VM lock", () => {
    const r = cli([
      "launch",
      "--out",
      mkdtempSync(join(tmpdir(), "hcu-cli-")),
      "--launch-real-trials",
      "--plan-sha256",
      SHA,
    ]);
    expect(r.code).toBe(3);
    expect(codes(r.stderr)).toEqual(["lead-go-missing", "vm-lock-not-held"]);
  }, 120_000);
  it("a wrong hash is refused", () => {
    const r = cli([
      "launch",
      "--out",
      "x",
      "--launch-real-trials",
      "--plan-sha256",
      "0".repeat(64),
    ]);
    expect(codes(r.stderr)).toContain("plan-sha256-mismatch");
  }, 120_000);
  it("an API-path variable is refused by name, even when empty", () => {
    const r = cli(["launch", "--out", "x", "--launch-real-trials", "--plan-sha256", SHA], {
      ANTHROPIC_API_KEY: "",
    });
    expect(r.code).toBe(3);
    expect(codes(r.stderr)).toContain("api-key-path-configured");
    expect(r.stderr).toContain("ANTHROPIC_API_KEY");
  }, 120_000);
  it("probe-planner needs --call-claude", () => {
    const r = cli(["probe-planner"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("--call-claude");
  }, 120_000);
  it("dry-run refuses an existing run directory without --resume", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcu-cli-"));
    expect(cli(["dry-run", "--out", dir, "--max-trials", "1"]).code).toBe(4);
    const again = cli(["dry-run", "--out", dir, "--max-trials", "1"]);
    expect(again.code).toBe(3);
    expect(again.stderr).toContain("run-exists");
    expect(cli(["dry-run", "--out", dir, "--resume", "--max-trials", "1"]).code).toBe(4);
  }, 180_000);
});

describe("refusal functions", () => {
  const base = {
    repoRoot: ROOT,
    planSha256: SHA,
    launchRealTrials: true,
    pinnedPlanSha256: SHA,
    envNames: ["HOME", "PATH"],
    vmLockHeld: true,
  };
  it("the committed repo has no GO yet, so a real run is refused", () => {
    expect(liveRefusals(base).map((r) => r.split(":")[0])).toEqual(["lead-go-missing"]);
  });
  it("the cold-boot guard is present on main (#546, trial-base-v4 default)", () => {
    expect(coldBootGuardProblems(ROOT)).toEqual([]);
  });
  it("a reset script without #546's guard is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcu-guard-"));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(
      join(dir, "scripts/reset-trial-vm.sh"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal bash parameter expansion.
      "#!/bin/sh\nSNAPSHOT=${1:-trial-base-v2}\n",
    );
    expect(coldBootGuardProblems(dir)).toHaveLength(2);
  });

  function goRepo(go: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "hcu-go-"));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "docs/benchmark"), { recursive: true });
    writeFileSync(join(dir, LEAD_GO_FILE), typeof go === "string" ? go : JSON.stringify(go));
    git("add", ".");
    git("commit", "-qm", "go");
    return dir;
  }
  const GO = { schema: LEAD_GO_SCHEMA, arm: "hcu+shell", planSha256: SHA, ruling: "test" };
  it("a committed GO naming this plan admits the run", () => {
    expect(leadGoProblems(goRepo(GO), SHA)).toEqual([]);
  });
  it("a GO for another plan, of another shape, or edited after commit is refused", () => {
    expect(leadGoProblems(goRepo({ ...GO, planSha256: "1".repeat(64) }), SHA)[0]).toMatch(
      /^lead-go-plan-mismatch/,
    );
    expect(leadGoProblems(goRepo({ ...GO, arm: "myco-gate" }), SHA)[0]).toMatch(/^lead-go-invalid/);
    expect(leadGoProblems(goRepo("not json"), SHA)[0]).toMatch(/^lead-go-invalid/);
    const dir = goRepo(GO);
    writeFileSync(join(dir, LEAD_GO_FILE), JSON.stringify({ ...GO, ruling: "edited" }));
    expect(leadGoProblems(dir, SHA)).toEqual([
      `lead-go-uncommitted: ${LEAD_GO_FILE} differs from the committed copy`,
    ]);
  });
  it("an uncommitted GO is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcu-go-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "docs/benchmark"), { recursive: true });
    cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
    writeFileSync(join(dir, LEAD_GO_FILE), JSON.stringify(GO));
    expect(leadGoProblems(dir, SHA)).toEqual([
      `lead-go-uncommitted: ${LEAD_GO_FILE} is not committed`,
    ]);
  });
  it("each precondition is refused on its own", () => {
    const one = (o: Partial<typeof base>) =>
      liveRefusals({ ...base, repoRoot: goRepo(GO), ...o })
        .map((r) => r.split(":")[0])
        .filter((c) => c !== "cold-boot-guard-missing");
    expect(one({})).toEqual([]);
    expect(one({ launchRealTrials: false })).toEqual(["launch-flag-missing"]);
    expect(one({ pinnedPlanSha256: undefined })).toEqual(["plan-sha256-mismatch"]);
    expect(one({ envNames: ["CLAUDE_CODE_USE_BEDROCK"] })).toEqual(["api-key-path-configured"]);
    expect(one({ vmLockHeld: false })).toEqual(["vm-lock-not-held"]);
  });
  it("the plan hash is stable for the reviewed inputs", () => {
    const r = cli(["plan"]);
    expect(JSON.parse(r.stdout).planSha256).toBe(SHA);
    expect(readFileSync(join(ROOT, "scripts/guest/hcu-shell.ps1")).length).toBeGreaterThan(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// #604 F1 on `m2-hcu-shell-run.ts launch` (#890 round 1, D1): `gatedHcuLaunch` runs
// `claude auth status` once every local refusal passes, and a failed check is a refusal (the
// code alone) before the live VM environment, the planner or any trial is built. `spawn` is a
// fake; the R1 and A/B paths are covered in `test/pilot/live-launch.test.ts` ("#604 F1").
// ---------------------------------------------------------------------------------------------

type AuthFailure = "not-logged-in" | "timeout" | "spawn-failed";
const AUTH_FAILURES: readonly (readonly [AuthFailure, AuthPreflightCode])[] = [
  ["not-logged-in", "AUTH_PREFLIGHT_NOT_LOGGED_IN"],
  ["timeout", "AUTH_PREFLIGHT_TIMEOUT"],
  ["spawn-failed", "AUTH_PREFLIGHT_SPAWN_FAILED"],
];
/** A marker in the parent environment that is NOT on the agent's allowlist. */
const MARKER = "MYCO_TEST_NOT_ALLOWLISTED";

interface AuthCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly stdio: unknown;
}

/** A fake `spawn`: `claude auth status` fails as asked; ANY other spawn is a trial and throws. */
function failingAuth(failure: AuthFailure) {
  const calls: AuthCall[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({
      command,
      args: [...args],
      env: { ...(options.env as Record<string, string | undefined>) },
      stdio: options.stdio,
    });
    if (args[0] !== "auth" || args[1] !== "status")
      throw new Error(`a trial spawn must not happen: ${command} ${args.join(" ")}`);
    if (failure === "spawn-failed") throw new Error("ENOENT");
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    Object.assign(child, { kill: () => true });
    // Not logged in: exit 1. Timeout: never closes (the preflight kills it).
    if (failure === "not-logged-in") setImmediate(() => child.emit("close", 1, null));
    return child;
  };
  return { spawn, calls };
}

/** A scratch repository with the lead's GO for this plan (committed) and the guarded reset. */
function hcuRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hcu-go-"));
  const git = (...a: string[]) =>
    spawnSync("git", a, { cwd: dir, encoding: "utf8", timeout: 30_000 });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "docs", "benchmark"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(join(ROOT, "scripts", "reset-trial-vm.sh"), join(dir, "scripts", "reset-trial-vm.sh"));
  writeFileSync(
    join(dir, LEAD_GO_FILE),
    JSON.stringify({ schema: LEAD_GO_SCHEMA, arm: "hcu+shell", planSha256: SHA, ruling: "test" }),
  );
  git("add", ".");
  git("commit", "-qm", "go");
  return dir;
}

describe("#604 F1: a failed `claude auth status` refuses m2-hcu-shell-run.ts launch (gatedHcuLaunch)", () => {
  for (const [failure, code] of AUTH_FAILURES)
    it(`${failure}: ${code} alone, one check (allowlisted env, stdio ignored), the run never starts`, async () => {
      const input = {
        repoRoot: hcuRepo(),
        planSha256: SHA,
        launchRealTrials: true,
        pinnedPlanSha256: SHA,
        envNames: ["PATH", "HOME", MARKER],
        vmLockHeld: true,
      };
      // Every local precondition holds, so only the login check stands between here and a run.
      expect(liveRefusals(input)).toEqual([]);
      const f = failingAuth(failure);
      let started = false;
      const r = await gatedHcuLaunch(
        input,
        {
          spawn: f.spawn,
          command: "claude",
          env: { PATH: "/usr/bin", HOME: "/h", [MARKER]: "x" },
          timeoutMs: 20,
        },
        async () => {
          // In the CLI this builds the live VM environment and runs `runHcuShell`. It is the
          // only thing that writes the run directory, so it not starting is the "no ledger" check.
          started = true;
          throw new Error("the run must not start");
        },
      );
      expect(r).toEqual({ refusals: [code], result: null });
      expect(f.calls).toHaveLength(1);
      const [c] = f.calls as [AuthCall];
      expect([c.command, c.args, c.stdio]).toEqual([
        "claude",
        ["auth", "status"],
        ["ignore", "ignore", "ignore"],
      ]);
      expect(Object.keys(c.env)).not.toContain(MARKER);
      expect(started).toBe(false);
    }, 60_000);

  it("#890 round 2: a hung check is cut at the configured timeout, not the 30 s default", async () => {
    const f = failingAuth("timeout");
    const gate = gatedHcuLaunch(
      {
        repoRoot: hcuRepo(),
        planSha256: SHA,
        launchRealTrials: true,
        pinnedPlanSha256: SHA,
        envNames: ["PATH", "HOME"],
        vmLockHeld: true,
      },
      { spawn: f.spawn, command: "claude", env: { PATH: "/usr/bin" }, timeoutMs: 20 },
      async () => "ran",
    );
    // Real time: the refusal must come well before a 2 s race timer (the default is 30 s).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise<"hung">((resolve) => {
      timer = setTimeout(() => resolve("hung"), 2_000);
    });
    const r = await Promise.race([gate, hung]);
    clearTimeout(timer);
    expect(r).toEqual({ refusals: ["AUTH_PREFLIGHT_TIMEOUT"], result: null });
  }, 60_000);

  it("a local refusal still comes first and spawns no `claude` at all", async () => {
    const f = failingAuth("not-logged-in");
    const r = await gatedHcuLaunch(
      {
        repoRoot: ROOT,
        planSha256: SHA,
        launchRealTrials: false,
        pinnedPlanSha256: undefined,
        envNames: ["PATH"],
        vmLockHeld: false,
      },
      { spawn: f.spawn, command: "claude", env: {} },
      async () => {
        throw new Error("the run must not start");
      },
    );
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(r.refusals.join("\n")).not.toMatch(/AUTH_PREFLIGHT/);
    expect(f.calls).toEqual([]);
  });

  it("a logged-in check lets the run start (the gate is not a dead end)", async () => {
    const calls: string[][] = [];
    const spawn: SpawnFn = (_command, args) => {
      calls.push([...args]);
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      Object.assign(child, { kill: () => true });
      setImmediate(() => child.emit("close", 0, null));
      return child;
    };
    const r = await gatedHcuLaunch(
      {
        repoRoot: hcuRepo(),
        planSha256: SHA,
        launchRealTrials: true,
        pinnedPlanSha256: SHA,
        envNames: ["PATH", "HOME"],
        vmLockHeld: true,
      },
      { spawn, command: "claude", env: { PATH: "/usr/bin" }, timeoutMs: 1_000 },
      async () => "ran",
    );
    expect(r).toEqual({ refusals: [], result: "ran" });
    expect(calls).toEqual([["auth", "status"]]);
  }, 60_000);

  it("#890 round 2: the CLI's launch gates its run on the real `claude` through node's spawn", () => {
    // The CLI cannot reach the check here (no committed GO, no VM lock), so its wiring is pinned
    // in the source: the check's spawn is node's, its command is `claude`, its env the parent's
    // (the preflight itself narrows it to the allowlist), and the run is built inside the gate.
    const src = readFileSync(join(ROOT, "scripts", "m2-hcu-shell-run.ts"), "utf8");
    expect(src).toMatch(/^import \{ spawn \} from "node:child_process";$/m);
    const launch = src.slice(src.indexOf('case "launch": {'));
    expect(launch).toMatch(
      /const gated = await gatedHcuLaunch\(\s*\{[^}]*\},\s*\{ spawn, command: "claude", env: process\.env \},\s*\(\) =>\s*runHcuShell\(/,
    );
    // No run is built before the gate in this case.
    expect(launch.slice(0, launch.indexOf("gatedHcuLaunch("))).not.toMatch(/runHcuShell\(/);
  });
});
