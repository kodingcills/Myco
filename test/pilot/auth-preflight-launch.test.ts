/**
 * #604 F1 on every live launch path (#890 round 1, D1). Before round 2 only `stage0` ran
 * `claude auth status`; these four paths ran trials without it:
 *  - `m2-r1-pilot.ts launch`              -> `launchR1Live`
 *  - `m2-r1-pilot.ts plumbing`            -> `launchR1Plumbing`
 *  - `m2-corrections-ab-run.ts launch --stage N` -> `launchAbLive` (no `authPreflighted` seam)
 *  - `m2-hcu-shell-run.ts launch`         -> `gatedHcuLaunch`
 *
 * Each path is given every local precondition, then a `claude auth status` that fails (not
 * logged in, timeout, spawn failure). The result must be a harness REFUSAL (exit 3, the code
 * alone): no VM backend built (so no reset), no trial `claude` spawned, no run directory, no
 * heartbeat and no ledger row. The check spawns exactly `claude auth status`, stdio ignored, with
 * the agent's allowlisted environment only; it never reads a credential value.
 *
 * Nothing here starts a real trial, touches a VM or calls a model: `spawn` is a fake, and the trap
 * `claude` is first on PATH for the file in case anything ran the CLI by name.
 */
import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_HCU_GUEST_COMMAND,
  guestShellSha256,
} from "../../src/baseline/hcu-shell-live/live-vm.ts";
import {
  gatedHcuLaunch,
  LEAD_GO_FILE,
  LEAD_GO_SCHEMA,
  liveRefusals,
} from "../../src/baseline/hcu-shell-live/refusals.ts";
import {
  demoTasks,
  hcuRunPlan,
  loadFcV1,
  planSha256,
} from "../../src/baseline/hcu-shell-live/runner.ts";
import { abPlanSha256, loadPrereg } from "../../src/pilot/ab.ts";
import type { AuthPreflightCode } from "../../src/pilot/auth-preflight.ts";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { configSha256 } from "../../src/pilot/config.ts";
import { virtualClock } from "../../src/pilot/dry-run.ts";
import {
  EXIT,
  type LiveDeps,
  launchAbLive,
  launchR1Live,
  launchR1Plumbing,
} from "../../src/pilot/live-launch.ts";
import { config, PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";
import { plumbingDir } from "./plumbing-fixture.ts";

// The trap: a `claude` first on PATH that records any invocation and fails the file.
const TRAP_DIR = tmp("myco-auth-trap-");
const TRAP_MARK = join(TRAP_DIR, "INVOKED");
let savedPath: string | undefined;
beforeAll(() => {
  writeFileSync(
    join(TRAP_DIR, "claude"),
    `#!/bin/sh\necho "trap claude invoked: $*" >> "${TRAP_MARK}"\nexit 97\n`,
    { mode: 0o755 },
  );
  savedPath = process.env.PATH;
  process.env.PATH = `${TRAP_DIR}:${savedPath ?? ""}`;
});
afterAll(() => {
  process.env.PATH = savedPath;
  expect(existsSync(TRAP_MARK), "the trap `claude` was invoked").toBe(false);
});

type Failure = "not-logged-in" | "timeout" | "spawn-failed";
const FAILURES: readonly (readonly [Failure, AuthPreflightCode])[] = [
  ["not-logged-in", "AUTH_PREFLIGHT_NOT_LOGGED_IN"],
  ["timeout", "AUTH_PREFLIGHT_TIMEOUT"],
  ["spawn-failed", "AUTH_PREFLIGHT_SPAWN_FAILED"],
];

/** A marker in the parent environment that is NOT on the agent's allowlist. */
const MARKER = "MYCO_TEST_NOT_ALLOWLISTED";

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly stdio: unknown;
}

/** A fake `spawn`: `claude auth status` fails as asked; ANY other spawn is a trial and throws. */
function failingAuth(failure: Failure) {
  const calls: Call[] = [];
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

function deps(spawn: SpawnFn): LiveDeps & { built: () => number; lines: string[] } {
  const clock = virtualClock(Date.parse("2026-11-29T00:00:00Z"));
  let built = 0;
  const lines: string[] = [];
  return {
    env: { PATH: process.env.PATH ?? "", HOME: "/h", [MARKER]: "x" },
    vmLockOwned: () => true,
    vmBackend: () => {
      built++;
      throw new Error("the VM backend must not be built (no reset)");
    },
    spawn,
    claudeCommand: "claude",
    log: (l) => lines.push(l),
    sleep: clock.sleep,
    now: clock.now,
    heartbeatMs: 3_600_000,
    authTimeoutMs: 20,
    built: () => built,
    lines,
  };
}

/** The check ran once, as exactly `claude auth status`, output ignored, allowlisted env only. */
function expectOnlyTheCheck(calls: readonly Call[]) {
  expect(calls).toHaveLength(1);
  const [c] = calls as [Call];
  expect(c.command).toBe("claude");
  expect(c.args).toEqual(["auth", "status"]);
  expect(c.stdio).toEqual(["ignore", "ignore", "ignore"]);
  expect(Object.keys(c.env)).not.toContain(MARKER);
}

describe("#604 F1: a failed `claude auth status` refuses every live launch, before anything runs", () => {
  for (const [failure, code] of FAILURES) {
    it(`m2-r1-pilot.ts launch (launchR1Live), ${failure}: exit 3, ${code}, no VM, no trial, no ledger`, async () => {
      const cfg = config();
      const parent = tmp();
      const out = join(parent, "run");
      const f = failingAuth(failure);
      const d = deps(f.spawn);
      const r = await launchR1Live(
        {
          config: cfg,
          published: PUBLISHED,
          outDir: out,
          repoRoot: ROOT,
          oracleSources: SOURCES,
          launchRealTrials: true,
          planSha256: configSha256(cfg),
          plumbingDir: plumbingDir(configSha256(cfg), { trialBase: cfg.trialSnapshot }),
        },
        d,
      );
      expect(r).toEqual({ exitCode: EXIT.refused, refusals: [code], result: null });
      expectOnlyTheCheck(f.calls);
      expect(d.built()).toBe(0);
      expect(existsSync(out), "no run directory, heartbeat or ledger").toBe(false);
      expect(readdirSync(parent)).toEqual([]);
    });

    it(`m2-r1-pilot.ts plumbing (launchR1Plumbing), ${failure}: exit 3, ${code}, no VM, no trial, no ledger`, async () => {
      const cfg = config();
      const parent = tmp();
      const out = join(parent, "pdir");
      const f = failingAuth(failure);
      const d = deps(f.spawn);
      const r = await launchR1Plumbing(
        {
          config: cfg,
          published: PUBLISHED,
          outDir: out,
          repoRoot: ROOT,
          oracleSources: SOURCES,
          launchRealTrials: true,
          planSha256: configSha256(cfg),
        },
        d,
      );
      expect(r).toEqual({
        exitCode: EXIT.refused,
        refusals: [code],
        result: null,
        plumbing: null,
      });
      expectOnlyTheCheck(f.calls);
      expect(d.built()).toBe(0);
      expect(existsSync(out)).toBe(false);
      expect(readdirSync(parent)).toEqual([]);
    });

    it(`m2-corrections-ab-run.ts launch --stage 0 (launchAbLive), ${failure}: exit 3, ${code}, no VM, no stage run, no ledger`, async () => {
      const loaded = loadPrereg(ROOT);
      const sha = abPlanSha256(loaded, 0, PUBLISHED);
      const outRoot = tmp();
      const f = failingAuth(failure);
      const d = deps(f.spawn);
      let ran = false;
      const r = await launchAbLive(
        {
          loaded,
          stage: 0,
          published: PUBLISHED,
          outRoot,
          repoRoot: ROOT,
          oracleSources: SOURCES,
          launchRealTrials: true,
          planSha256: sha,
          plumbingDir: plumbingDir(sha),
        },
        d,
        {
          // Only the committed-file preconditions (the lead's GO, the format) are stood in for,
          // as in live-launch.test.ts; `launch` passes no `authPreflighted`, so the check runs.
          refusals: () => [],
          runStage: async () => {
            ran = true;
            throw new Error("the stage must not run");
          },
        },
      );
      expect(r).toEqual({ exitCode: EXIT.refused, refusals: [code], result: null });
      expectOnlyTheCheck(f.calls);
      expect(ran).toBe(false);
      expect(d.built()).toBe(0);
      expect(readdirSync(outRoot), "no stage directory, heartbeat or ledger").toEqual([]);
    });

    it(`m2-hcu-shell-run.ts launch (gatedHcuLaunch), ${failure}: exit 3, ${code}, no VM, no trial, no ledger`, async () => {
      const repo = hcuRepo();
      const input = {
        repoRoot: repo,
        planSha256: HCU_SHA,
        launchRealTrials: true,
        pinnedPlanSha256: HCU_SHA,
        envNames: ["PATH", "HOME", MARKER],
        vmLockHeld: true,
      };
      // Every local precondition holds, so only the login check stands between here and a run.
      expect(liveRefusals(input)).toEqual([]);
      const out = tmp();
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
          // In the CLI this builds the live VM environment and runs `runHcuShell` into `out`.
          started = true;
          throw new Error("the run must not start");
        },
      );
      expect(r).toEqual({ refusals: [code], result: null });
      expectOnlyTheCheck(f.calls);
      expect(started).toBe(false);
      expect(readdirSync(out)).toEqual([]);
    });
  }

  it("a local refusal still comes first and spawns no `claude` at all (all four paths)", async () => {
    const cfg = config();
    const f = failingAuth("not-logged-in");
    const r1 = await launchR1Live(
      {
        config: cfg,
        published: PUBLISHED,
        outDir: join(tmp(), "run"),
        repoRoot: ROOT,
        oracleSources: SOURCES,
        launchRealTrials: false,
        planSha256: configSha256(cfg),
        plumbingDir: undefined,
      },
      deps(f.spawn),
    );
    const plumb = await launchR1Plumbing(
      {
        config: cfg,
        published: PUBLISHED,
        outDir: join(tmp(), "pdir"),
        repoRoot: ROOT,
        oracleSources: SOURCES,
        launchRealTrials: false,
        planSha256: undefined,
      },
      deps(f.spawn),
    );
    const loaded = loadPrereg(ROOT);
    const ab = await launchAbLive(
      {
        loaded,
        stage: 0,
        published: PUBLISHED,
        outRoot: tmp(),
        repoRoot: ROOT,
        oracleSources: SOURCES,
        launchRealTrials: false,
        planSha256: undefined,
        plumbingDir: undefined,
      },
      deps(f.spawn),
    );
    const hcu = await gatedHcuLaunch(
      {
        repoRoot: ROOT,
        planSha256: HCU_SHA,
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
    for (const r of [r1, plumb, ab, hcu]) {
      expect(r.refusals.length).toBeGreaterThan(0);
      expect(r.refusals.join("\n")).not.toMatch(/AUTH_PREFLIGHT/);
    }
    expect(f.calls).toEqual([]);
  });

  it("a logged-in check lets the hcu+shell run start (the gate is not a dead end)", async () => {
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
        planSha256: HCU_SHA,
        launchRealTrials: true,
        pinnedPlanSha256: HCU_SHA,
        envNames: ["PATH", "HOME"],
        vmLockHeld: true,
      },
      { spawn, command: "claude", env: { PATH: "/usr/bin" }, timeoutMs: 1_000 },
      async () => "ran",
    );
    expect(r).toEqual({ refusals: [], result: "ran" });
    expect(calls).toEqual([["auth", "status"]]);
  });
});

// The hcu+shell gate's committed-file preconditions, met in a scratch repository: the lead's GO
// for this plan (committed) and the cold-boot-guarded reset script.
const HCU_SHA = planSha256(
  hcuRunPlan(demoTasks(loadFcV1(ROOT)), {
    hcuGuestCommand: DEFAULT_HCU_GUEST_COMMAND,
    guestShellSha256: guestShellSha256(ROOT),
  }),
);

function hcuRepo(): string {
  const dir = tmp("myco-hcu-go-");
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
    JSON.stringify({
      schema: LEAD_GO_SCHEMA,
      arm: "hcu+shell",
      planSha256: HCU_SHA,
      ruling: "test",
    }),
  );
  git("add", ".");
  git("commit", "-qm", "go");
  return dir;
}
