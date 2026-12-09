/**
 * #676: the corrections A/B's Stage 0 as one gated, resumable command (`src/pilot/ab-stage0.ts`,
 * `scripts/m2-corrections-ab-run.ts stage0`), and #604 F1 (the `claude auth status` preflight).
 * Fakes only: a fake spawn for `claude auth status`, a fake VM backend, a fake CI verdict,
 * simulated stage runs. No model, no `claude` process, no VM, no network, $0.
 *
 * A helper module, not a test file: `test/pilot/ab.test.ts` imports it, so its describes run
 * there and src/pilot/runner.ts keeps ci-plan's related-test budget (#798). It was
 * `ab-stage0.test.ts` until round 3, when main reached that budget on its own.
 */
import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AB_DRY_RUN_PLANNER,
  type AbChunk,
  type AbRunResult,
  abFakeDriver,
  abPlanSha256,
  checkedArmConfigs,
  loadPrereg,
  runAbStage,
  stageProgress,
  stageRoot,
} from "../../src/pilot/ab.ts";
import {
  AB_RUN_HEADER,
  claudeAuthPreflight,
  pauseOnTransportError,
  rewriteHeartbeat,
  runStage0,
  type Stage0Deps,
  type Stage0Seams,
  stage0DirRefusals,
  stage0PauseFiles,
  stage0TransportExit,
} from "../../src/pilot/ab-stage0.ts";
import { HarnessFault, type SpawnFn } from "../../src/pilot/claude-cli.ts";
import { fakeDriver, virtualClock } from "../../src/pilot/dry-run.ts";
import { trialLaunchPlan } from "../../src/pilot/launch.ts";
import { loadLedger, PROGRESS_FILE } from "../../src/pilot/ledger.ts";
import { EXIT, exitCodeFor, LIVE_STATUS_FILE } from "../../src/pilot/live-launch.ts";
import { PAUSE_FILE, type PilotDriver } from "../../src/pilot/runner.ts";
import type { VmBackend } from "../../src/pilot/vm-capture.ts";
import { stage0CliCases } from "./ab-stage0-cli-cases.ts";
import { PUBLISHED, ROOT, SOURCES, tmp } from "./helpers.ts";
import { plumbingDir } from "./plumbing-fixture.ts";

const LOADED = loadPrereg(ROOT);
const SHA = abPlanSha256(LOADED, 0, PUBLISHED);
const ON = checkedArmConfigs(LOADED, 0, PUBLISHED, ROOT).on;
const PLUMBING = plumbingDir(SHA);
const GREEN_SHA = "a".repeat(40);

/** A fake `claude auth status`: exit code, a signal, never closing, an error, or a throw. */
type AuthMode =
  | { readonly code: number }
  | { readonly signal: NodeJS.Signals }
  | "hang"
  | "error"
  | "throw";

function fakeAuth(mode: AuthMode = { code: 0 }) {
  const calls: { command: string; args: readonly string[]; options: unknown }[] = [];
  const kills: (string | number | undefined)[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    if (mode === "throw") throw new Error("ENOENT");
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    Object.assign(child, {
      kill: (s?: string | number) => {
        kills.push(s);
        return true;
      },
    });
    setImmediate(() => {
      if (mode === "hang") return;
      if (mode === "error") child.emit("error", new Error("EACCES"));
      else if ("signal" in mode) child.emit("close", null, mode.signal);
      else child.emit("close", mode.code, null);
    });
    return child;
  };
  return { spawn, calls, kills };
}

/**
 * A fake VM: the reset is cold; `failDeploy` makes the deploy reject (a transport-error);
 * `onDeploy` runs first in every deploy (#825: it moves fake timers past the trial deadline).
 */
function fakeVm(o: { failDeploy?: boolean; onDeploy?: () => void } = {}) {
  const events: string[] = [];
  let built = 0;
  const backend: VmBackend = {
    async reset() {
      events.push("reset");
      return { bootClass: "cold" };
    },
    async deploy() {
      events.push("deploy");
      o.onDeploy?.();
      if (o.failDeploy) throw new Error("deploy failed");
    },
    async open() {
      events.push("open");
      throw new Error("not reached in these tests");
    },
    async probeHcu() {
      events.push("hcu-probe");
    },
    async confirmHcu() {
      events.push("hcu-confirm");
    },
  };
  return {
    events,
    get built() {
      return built;
    },
    build: () => {
      built++;
      return backend;
    },
  };
}

function makeDeps(
  vm: ReturnType<typeof fakeVm>,
  auth: ReturnType<typeof fakeAuth>,
  over: Partial<Stage0Deps> = {},
) {
  const clock = virtualClock(Date.parse("2026-11-29T00:00:00Z"));
  const lines: string[] = [];
  const ci: string[] = [];
  const deps: Stage0Deps = {
    env: { PATH: process.env.PATH ?? "", HOME: "/h", NOT_ALLOWLISTED_X: "x" },
    vmLockOwned: () => true,
    vmBackend: vm.build,
    spawn: auth.spawn,
    claudeCommand: "claude",
    log: (l) => lines.push(l),
    sleep: clock.sleep,
    now: clock.now,
    heartbeatMs: 3_600_000,
    launchCommit: () => ({ sha: GREEN_SHA, clean: true }),
    ciRequiredGreen: async (sha) => {
      ci.push(sha);
      return { green: true, codes: [] };
    },
    authTimeoutMs: 5_000,
    ...over,
  };
  return { deps, lines, ci };
}

const opts = (outRoot: string, over: Record<string, unknown> = {}) => ({
  loaded: LOADED,
  published: PUBLISHED,
  outRoot,
  repoRoot: ROOT,
  oracleSources: SOURCES,
  startNew: false,
  launchRealTrials: true,
  planSha256: SHA,
  plumbingDir: PLUMBING,
  ...over,
});

const done = (over: Partial<AbRunResult> = {}): AbRunResult => ({
  status: "complete",
  reason: null,
  stage: 0,
  chunksRun: 1,
  chunksDone: 1,
  chunks: 1,
  stopCode: null,
  ...over,
});

/**
 * The committed-file preconditions stood in for (today's real ones refuse: no lead GO, the gate
 * format); the flag and the plan sha stay real. `ran` records whether the stage runner ran.
 */
function seams(run: Stage0Seams["runStage"] = async () => done()) {
  const ran: unknown[] = [];
  const s: Stage0Seams = {
    refusals: (o) =>
      [
        o.launchRealTrials !== true ? "needs --launch-real-trials" : null,
        o.liveLaunchSha256 !== SHA ? "needs liveLaunchSha256 = abPlanSha256" : null,
      ].filter((x): x is string => x !== null),
    runStage: async (o) => {
      ran.push(o);
      return (run as NonNullable<Stage0Seams["runStage"]>)(o);
    },
  };
  return { seams: s, ran };
}

/** A resumable live Stage 0 directory: the run header a live `runAbStage` wrote first. */
function liveRunDir(simulated: unknown = false): string {
  const out = tmp("myco-stage0-live-");
  mkdirSync(stageRoot(out, 0), { recursive: true });
  writeFileSync(
    join(stageRoot(out, 0), AB_RUN_HEADER),
    `${JSON.stringify({ schema: "myco.pilot.corrections-ab-run/1", stage: 0, simulated })}\n`,
  );
  return out;
}

/** The stage's heartbeat file, parsed. */
const heartbeat = (out: string) =>
  JSON.parse(readFileSync(join(stageRoot(out, 0), LIVE_STATUS_FILE), "utf8")) as Record<
    string,
    unknown
  >;

/** The runner's own exit for a stage result (`launchAbLive`'s mapping, before stage0's). */
const runnerExit = (res: Partial<AbRunResult>) =>
  exitCodeFor({ status: res.status ?? "complete", stopCode: res.stopCode ?? null });

/** Nothing outside the process was touched: no VM, no `claude`, no CI lookup, no stage run. */
function expectUntouched(
  vm: ReturnType<typeof fakeVm>,
  auth: ReturnType<typeof fakeAuth>,
  ci: string[],
  ran: unknown[],
) {
  expect(vm.built).toBe(0);
  expect(vm.events).toEqual([]);
  expect(auth.calls).toEqual([]);
  expect(ci).toEqual([]);
  expect(ran).toEqual([]);
}

describe("never from 0: --start-new only on an empty or missing directory", () => {
  it("a missing directory without --start-new is refused and nothing is created", async () => {
    const out = join(tmp(), "never-created");
    const vm = fakeVm();
    const auth = fakeAuth();
    const { deps, ci } = makeDeps(vm, auth);
    const { seams: s, ran } = seams();
    const r = await runStage0(opts(out), deps, s);
    expect(r.exitCode).toBe(EXIT.refused);
    expect(r.refusals.join("\n")).toMatch(/^STAGE0_NO_RUN: /m);
    expect(existsSync(out)).toBe(false);
    expectUntouched(vm, auth, ci, ran);
  });

  it("an empty directory without --start-new is refused too (no run header)", () => {
    expect(stage0DirRefusals(tmp(), false).join("\n")).toMatch(/^STAGE0_NO_RUN: /);
  });

  it("--start-new on a missing or an empty directory starts Stage 0", async () => {
    for (const out of [join(tmp(), "fresh"), tmp("myco-stage0-empty-")]) {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps, ci } = makeDeps(vm, auth);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(out, { startNew: true }), deps, s);
      expect(r.refusals).toEqual([]);
      expect(r.exitCode).toBe(EXIT.complete);
      expect(ran).toHaveLength(1);
      expect(ci).toEqual([GREEN_SHA]);
      expect(auth.calls).toHaveLength(1);
      expect(
        JSON.parse(readFileSync(join(stageRoot(out, 0), LIVE_STATUS_FILE), "utf8")),
      ).toMatchObject({ runner: "corrections-ab", state: "finished", exitCode: 0 });
    }
  });

  it("--start-new on a directory that holds anything (a run, or one stray file) is refused", async () => {
    const stray = tmp("myco-stage0-stray-");
    writeFileSync(join(stray, "notes.txt"), "x");
    for (const out of [liveRunDir(), stray]) {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps, ci } = makeDeps(vm, auth);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(out, { startNew: true }), deps, s);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(/^STAGE0_START_NEW_NOT_EMPTY: /m);
      expectUntouched(vm, auth, ci, ran);
    }
  });

  it("--start-new on a path that is a file is refused", () => {
    const f = join(tmp(), "a-file");
    writeFileSync(f, "x");
    expect(stage0DirRefusals(f, true).join("\n")).toMatch(/^STAGE0_OUT_NOT_A_DIRECTORY: /);
  });

  it("a live run directory resumes without --start-new", async () => {
    const out = liveRunDir();
    const vm = fakeVm();
    const auth = fakeAuth();
    const { deps } = makeDeps(vm, auth);
    const { seams: s, ran } = seams();
    const r = await runStage0(opts(out), deps, s);
    expect(r.refusals).toEqual([]);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(ran).toHaveLength(1);
  });

  it("a simulated (or unreadable) run header is never resumed live", async () => {
    for (const [out, code] of [
      [liveRunDir(true), /^STAGE0_NOT_LIVE_RUN: /m],
      [liveRunDir("false"), /^STAGE0_NOT_LIVE_RUN: /m],
      [
        (() => {
          const d = liveRunDir();
          writeFileSync(join(stageRoot(d, 0), AB_RUN_HEADER), '{"stage":0}\n');
          return d;
        })(),
        /^STAGE0_NOT_LIVE_RUN: /m,
      ],
      [
        (() => {
          const d = liveRunDir();
          writeFileSync(join(stageRoot(d, 0), AB_RUN_HEADER), "{torn");
          return d;
        })(),
        /^STAGE0_HEADER_UNREADABLE: /m,
      ],
    ] as const) {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps, ci } = makeDeps(vm, auth);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(out), deps, s);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(code);
      expectUntouched(vm, auth, ci, ran);
    }
  });
});

describe("holds: no PAUSE file, no unacknowledged incident", () => {
  it("a PAUSE file at the root, the stage or either arm refuses before anything runs", async () => {
    const paths = stage0PauseFiles("X");
    expect(paths).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      const out = liveRunDir();
      const p = stage0PauseFiles(out)[i] as string;
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "PAUSE\n");
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps, ci } = makeDeps(vm, auth);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(out), deps, s);
      expect(r.exitCode, p).toBe(EXIT.refused);
      expect(r.refusals.join("\n"), p).toContain(`STAGE0_PAUSED: ${p}`);
      expectUntouched(vm, auth, ci, ran);
    }
  });

  it("an unacknowledged incident refuses before anything runs", async () => {
    const out = liveRunDir();
    mkdirSync(join(stageRoot(out, 0), "incidents"));
    writeFileSync(join(stageRoot(out, 0), "incidents", "incident-x.json"), "{}\n");
    const vm = fakeVm();
    const auth = fakeAuth();
    const { deps, ci } = makeDeps(vm, auth);
    const { seams: s, ran } = seams();
    const r = await runStage0(opts(out), deps, s);
    expect(r.exitCode).toBe(EXIT.refused);
    expect(r.refusals.join("\n")).toMatch(/^STAGE0_UNACKNOWLEDGED_INCIDENT: .*incident-x\.json/m);
    expectUntouched(vm, auth, ci, ran);
  });
});

describe("every launch --stage 0 precondition, before the outside gates", () => {
  it("today's real preconditions refuse (no seam): no CI lookup, no claude, no VM", async () => {
    const vm = fakeVm();
    const auth = fakeAuth();
    const { deps, ci } = makeDeps(vm, auth);
    const r = await runStage0(opts(liveRunDir()), deps);
    expect(r.exitCode).toBe(EXIT.refused);
    expect(r.refusals.join("\n")).toMatch(/no lead GO/);
    expectUntouched(vm, auth, ci, []);
  });

  for (const [name, over, depOver, why] of [
    ["no --launch-real-trials", { launchRealTrials: false }, {}, /--launch-real-trials/],
    ["a wrong plan sha", { planSha256: "f".repeat(64) }, {}, /abPlanSha256/],
    ["the VM lock not held", {}, { vmLockOwned: () => false }, /VM session lock/],
    ["an API-path name in env", {}, { env: { ANTHROPIC_API_KEY: "" } }, /ANTHROPIC_API_KEY/],
    ["no plumbing directory", { plumbingDir: undefined }, {}, /plumbing/i],
    [
      "a plumbing check for another plan",
      { plumbingDir: plumbingDir("e".repeat(64)) },
      {},
      /the plumbing check is for plan e{64}, not this launch's plan/,
    ],
    [
      "a plumbing check on another trial snapshot",
      { plumbingDir: plumbingDir(SHA, { trialBase: "trial-base-v1" }) },
      {},
      /the plumbing check ran on trial base trial-base-v1, not this launch's trial-base-v\d+/,
    ],
    [
      "a failing plumbing check",
      { plumbingDir: plumbingDir(SHA, { faulted: true }) },
      {},
      /the plumbing check does not pass \(/,
    ],
  ] as const)
    it(`refuses on ${name}, before the commit gate and the auth preflight`, async () => {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps, ci } = makeDeps(vm, auth, depOver as Partial<Stage0Deps>);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(liveRunDir(), over), deps, s);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(why);
      expectUntouched(vm, auth, ci, ran);
    });
});

describe("the launch commit: a clean checkout whose required checks are green", () => {
  for (const [name, over, code] of [
    [
      "a dirty tree",
      { launchCommit: () => ({ sha: GREEN_SHA, clean: false }) },
      /^STAGE0_TREE_DIRTY: /m,
    ],
    [
      "an unreadable HEAD",
      { launchCommit: () => ({ sha: null, clean: true }) },
      /^STAGE0_COMMIT_UNREADABLE: /m,
    ],
    [
      "a short sha",
      { launchCommit: () => ({ sha: "abc", clean: true }) },
      /^STAGE0_COMMIT_UNREADABLE: /m,
    ],
    [
      "required checks not green",
      {
        ciRequiredGreen: async () => ({
          green: false,
          codes: ["NOT_SUCCESS check (ubuntu-latest)=failure"],
        }),
      },
      /^STAGE0_CI_NOT_GREEN: a{40}: NOT_SUCCESS check \(ubuntu-latest\)=failure$/m,
    ],
    [
      "a failed CI lookup",
      {
        ciRequiredGreen: async () => {
          throw new Error("GH_FAILED");
        },
      },
      /^STAGE0_CI_LOOKUP_FAILED: a{40}$/m,
    ],
  ] as const)
    it(`refuses on ${name}: no claude spawned (N6), no VM, no stage run`, async () => {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps } = makeDeps(vm, auth, over as Partial<Stage0Deps>);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(liveRunDir()), deps, s);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals.join("\n")).toMatch(code);
      expect(auth.calls).toEqual([]);
      expect(vm.built).toBe(0);
      expect(ran).toEqual([]);
    });
});

describe("#604 F1: claude auth status preflight (codes only, output never read)", () => {
  it("runs `claude auth status` with the agent's allowlisted environment and stdio ignored", async () => {
    const auth = fakeAuth({ code: 0 });
    const vm = fakeVm();
    const { deps } = makeDeps(vm, auth);
    const { seams: s } = seams();
    const r = await runStage0(opts(liveRunDir()), deps, s);
    expect(r.exitCode).toBe(EXIT.complete);
    expect(auth.calls).toHaveLength(1);
    const call = auth.calls[0] as { command: string; args: string[]; options: never };
    expect(call.command).toBe("claude");
    expect(call.args).toEqual(["auth", "status"]);
    const o = call.options as { env: Record<string, string>; stdio: unknown };
    expect(o.stdio).toEqual(["ignore", "ignore", "ignore"]);
    expect(Object.keys(o.env).sort()).toEqual(["HOME", "PATH"]);
    for (const k of Object.keys(o.env)) expect(ON.childEnvAllowlist).toContain(k);
  });

  for (const [name, mode, code] of [
    ["a non-zero exit", { code: 1 }, "AUTH_PREFLIGHT_NOT_LOGGED_IN"],
    ["a kill by signal", { signal: "SIGTERM" }, "AUTH_PREFLIGHT_NOT_LOGGED_IN"],
    ["a spawn error event", "error", "AUTH_PREFLIGHT_SPAWN_FAILED"],
    ["a spawn that throws", "throw", "AUTH_PREFLIGHT_SPAWN_FAILED"],
  ] as const)
    it(`refuses with the bare code on ${name}: no VM, no stage run`, async () => {
      const auth = fakeAuth(mode as AuthMode);
      const vm = fakeVm();
      const { deps, lines } = makeDeps(vm, auth);
      const { seams: s, ran } = seams();
      const r = await runStage0(opts(liveRunDir()), deps, s);
      expect(r.exitCode).toBe(EXIT.refused);
      expect(r.refusals).toEqual([code]);
      expect(lines).toEqual([]);
      expect(vm.built).toBe(0);
      expect(ran).toEqual([]);
    });

  it("a preflight that never answers times out promptly, is killed, and refuses", async () => {
    const auth = fakeAuth("hang");
    const vm = fakeVm();
    const { deps } = makeDeps(vm, auth, { authTimeoutMs: 25 });
    const { seams: s, ran } = seams();
    const t0 = Date.now();
    const r = await runStage0(opts(liveRunDir()), deps, s);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.refusals).toEqual(["AUTH_PREFLIGHT_TIMEOUT"]);
    expect(auth.kills).toEqual(["SIGKILL"]);
    expect(vm.built).toBe(0);
    expect(ran).toEqual([]);
  });

  it("the preflight alone: exit 0 passes, and only the allowlisted names reach the child", async () => {
    const auth = fakeAuth({ code: 0 });
    const code = await claudeAuthPreflight({
      spawn: auth.spawn,
      command: "claude",
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-not-a-key" },
      envAllowlist: ["PATH"],
      timeoutMs: 1_000,
    });
    expect(code).toBeNull();
    expect(auth.calls).toHaveLength(1);
    expect(auth.calls[0]?.options).toMatchObject({ env: { PATH: "/bin" } });
    expect(Object.keys((auth.calls[0]?.options ?? {}) as object)).toContain("env");
    expect(
      Object.keys((auth.calls[0]?.options as { env?: object } | undefined)?.env ?? {}),
    ).toEqual(["PATH"]);
  });
});

describe("stop rules", () => {
  it("the first transport-error writes the stage's PAUSE file and exits 5; the next run is refused", async () => {
    const out = liveRunDir();
    const vm = fakeVm({ failDeploy: true });
    const auth = fakeAuth();
    const { deps, lines } = makeDeps(vm, auth);
    const task = PUBLISHED.find((t) => t.taskId === ON.trials[0]);
    if (task === undefined) throw new Error("no first task");
    const { seams: s } = seams(async (o) => {
      // Drive one attempt of the live VM driver the launch built: its deploy fails.
      const ctx = {
        task,
        runId: "ab-s0-on-k-a1",
        trialKey: "ab-s0-on-k-a1",
        trialDir: tmp(),
        signal: new AbortController().signal,
      };
      mkdirSync(join(ctx.trialDir, "gate-evidence"));
      const t = o.driver.transport(ctx);
      const fault = await t.runAgent(trialLaunchPlan(ON, task, ctx, ctx.trialDir, ROOT), null).then(
        () => null,
        (e: unknown) => e,
      );
      expect(fault).toBeInstanceOf(HarnessFault);
      expect((fault as HarnessFault).harnessClass).toBe("transport-error");
      // The PAUSE file is there before the runner sees the fault.
      expect(existsSync(join(stageRoot(out, 0), PAUSE_FILE))).toBe(true);
      return done({ status: "paused", reason: "paused: PAUSE file present", stopCode: null });
    });
    const r = await runStage0(opts(out), deps, s);
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.transportStop).toBe("ab-s0-on-k-a1");
    expect(vm.events).toEqual(["reset", "deploy"]);
    const pause = readFileSync(join(stageRoot(out, 0), PAUSE_FILE), "utf8");
    expect(pause).toMatch(/transport-error/);
    expect(lines.join("\n")).toMatch(/^STOP transport-error: ab-s0-on-k-a1; .* exit 5$/m);

    const vm2 = fakeVm();
    const auth2 = fakeAuth();
    const again = makeDeps(vm2, auth2);
    const { seams: s2, ran } = seams();
    const r2 = await runStage0(opts(out), again.deps, s2);
    expect(r2.exitCode).toBe(EXIT.refused);
    expect(r2.refusals.join("\n")).toMatch(/^STAGE0_PAUSED: .*stage0\/PAUSE/m);
    expectUntouched(vm2, auth2, again.ci, ran);
  });

  // D1 (round 2): whatever the runner makes of a transport-error stop, the command exits 5 and
  // logs the STOP line; only the usage limit (7) outranks it. The fault here is real: one attempt
  // of the live VM driver the launch built, through the real wrapper, whose deploy fails.
  for (const [name, res, exit] of [
    ["paused (the PAUSE file)", { status: "paused", reason: "paused: PAUSE" }, 5],
    [
      "incomplete (the faulted attempt was its trial's last, no trial queued after it)",
      { status: "incomplete", reason: "1 trial(s) hit maxAttemptsPerTrial" },
      5,
    ],
    [
      "repeat-failure (it repeated the previous fault after a resume)",
      { status: "paused", stopCode: "repeat-failure" },
      5,
    ],
    ["halted", { status: "halted" }, 5],
    ["complete", { status: "complete" }, 5],
    ["an auth stop in the same run", { status: "paused", stopCode: "auth" }, 5],
    [
      "the usage limit in the same run (it goes to the lead first)",
      { status: "paused", stopCode: "usage-limit" },
      7,
    ],
  ] as const)
    it(`a transport-error, then the runner returns ${name}: exit ${exit}, STOP logged, PAUSE kept`, async () => {
      const out = liveRunDir();
      const vm = fakeVm({ failDeploy: true });
      const { deps, lines } = makeDeps(vm, fakeAuth());
      const task = PUBLISHED.find((t) => t.taskId === ON.trials[0]);
      if (task === undefined) throw new Error("no first task");
      const { seams: s } = seams(async (o) => {
        const ctx = {
          task,
          runId: "ab-s0-on-k-a3",
          trialKey: "ab-s0-on-k-a3",
          trialDir: tmp(),
          signal: new AbortController().signal,
        };
        mkdirSync(join(ctx.trialDir, "gate-evidence"));
        const fault = await o.driver
          .transport(ctx)
          .runAgent(trialLaunchPlan(ON, task, ctx, ctx.trialDir, ROOT), null)
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect((fault as HarnessFault).harnessClass).toBe("transport-error");
        return done(res as Partial<AbRunResult>);
      });
      const r = await runStage0(opts(out), deps, s);
      expect(r.exitCode).toBe(exit);
      expect(r.transportStop).toBe("ab-s0-on-k-a3");
      expect(existsSync(join(stageRoot(out, 0), PAUSE_FILE))).toBe(true);
      expect(lines.join("\n")).toMatch(
        new RegExp(`^STOP transport-error: ab-s0-on-k-a3; wrote .*PAUSE; exit ${exit}$`, "m"),
      );
      // N7: the heartbeat carries the command's exit, the runner's, and the STOP line.
      const hb = heartbeat(out);
      expect(hb.state).toBe("finished");
      expect(hb.exitCode).toBe(exit);
      expect(hb.runnerExitCode).toBe(runnerExit(res as Partial<AbRunResult>));
      expect(hb.transportStop).toBe("ab-s0-on-k-a3");
      expect(hb.lastLog).toMatch(/^STOP transport-error: ab-s0-on-k-a3; wrote .*PAUSE; exit \d$/);
      expect(hb.lastLog).toBe(lines.at(-1));
      expect(hb.runner).toBe("corrections-ab");
      expect(hb.result).toMatchObject({ status: res.status });
    });

  it("N10: a PAUSE file that cannot be written (not EEXIST) stops the runner and exits 5, never 1", async () => {
    const out = liveRunDir();
    const vm = fakeVm({ failDeploy: true });
    const { deps, lines } = makeDeps(vm, fakeAuth());
    const task = PUBLISHED.find((t) => t.taskId === ON.trials[0]);
    if (task === undefined) throw new Error("no first task");
    let thrown: unknown = null;
    const { seams: s } = seams(async (o) => {
      const ctx = {
        task,
        runId: "ab-s0-on-k-a1",
        trialKey: "ab-s0-on-k-a1",
        trialDir: tmp(),
        signal: new AbortController().signal,
      };
      mkdirSync(join(ctx.trialDir, "gate-evidence"));
      // The stage directory is gone when the PAUSE file is written: ENOENT, not EEXIST.
      const stage = stageRoot(out, 0);
      rmSync(stage, { recursive: true, force: true });
      thrown = await o.driver
        .transport(ctx)
        .runAgent(trialLaunchPlan(ON, task, ctx, ctx.trialDir, ROOT), null)
        .then(
          () => null,
          (e: unknown) => e,
        );
      mkdirSync(stage, { recursive: true });
      // As the runner does with anything but a HarnessFault: stop, and let it propagate.
      throw thrown;
    });
    const r = await runStage0(opts(out), deps, s);
    expect(thrown).not.toBeInstanceOf(HarnessFault);
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.transportStop).toBe("ab-s0-on-k-a1");
    expect(r.result).toBeNull();
    expect(existsSync(join(stageRoot(out, 0), PAUSE_FILE))).toBe(false);
    // #825 S1: the A/B root's PAUSE file holds the run instead.
    expect(readFileSync(join(out, PAUSE_FILE), "utf8")).toMatch(/could NOT be written \(ENOENT\)/);
    const stopLine =
      /^STOP transport-error: ab-s0-on-k-a1; could NOT write .*stage0\/PAUSE \(ENOENT\); wrote .*\/PAUSE; exit 5$/;
    expect(lines.at(-1)).toMatch(stopLine);
    const hb = heartbeat(out);
    expect(hb.exitCode).toBe(EXIT.subscriptionStop);
    expect(hb.runnerExitCode).toBeNull();
    expect(hb.lastLog).toMatch(stopLine);
  });

  it("N10: any other throw from the stage, with no transport stop, still propagates", async () => {
    const { deps } = makeDeps(fakeVm(), fakeAuth());
    const { seams: s } = seams(async () => {
      throw new Error("a harness bug");
    });
    await expect(runStage0(opts(liveRunDir()), deps, s)).rejects.toThrow("a harness bug");
  });

  it("N7: rewriteHeartbeat keeps the other fields, and a failed rewrite is reported, never thrown", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, LIVE_STATUS_FILE),
      `${JSON.stringify({ pid: 1, state: "finished", exitCode: 4, costBasis: "x" })}\n`,
    );
    const fields = { exitCode: 5, runnerExitCode: 4, transportStop: "k", lastLog: "STOP k" };
    expect(rewriteHeartbeat(dir, () => 0, fields)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, LIVE_STATUS_FILE), "utf8"))).toEqual({
      pid: 1,
      state: "finished",
      costBasis: "x",
      updatedAt: "1970-01-01T00:00:00.000Z",
      ...fields,
    });
    expect(rewriteHeartbeat(join(dir, "missing"), () => 0, fields)).toBe(false);
  });

  /**
   * The real `runAbStage` and runner (simulated planner, one chunk), with a driver that sends the
   * chosen attempt to the live VM driver the launch built (through the real wrapper; its deploy
   * fails: a transport-error) and every other attempt to the simulated fake.
   */
  async function realRunnerStop(
    pick: (chunk: AbChunk, taskId: string, arm: string, attempt: number) => string | null,
  ) {
    const out = join(tmp(), "ab");
    const vm = fakeVm({ failDeploy: true });
    const { deps, lines } = makeDeps(vm, fakeAuth());
    const { seams: s } = seams(async (o) => {
      const choose = (ctx: { task: { taskId: string }; trialKey: string }) => {
        const schedule = JSON.parse(
          readFileSync(join(stageRoot(out, 0), "schedule.json"), "utf8"),
        ) as AbChunk[];
        const m = /^ab-s0-(on|off)-.*-a(\d+)$/.exec(ctx.trialKey);
        if (m === null) return null;
        return pick(schedule[0] as AbChunk, ctx.task.taskId, m[1] as string, Number(m[2]));
      };
      const fake = abFakeDriver(
        fakeDriver({
          beforeAgent: (ctx) => {
            const p = choose(ctx);
            if (p === "spawn-failed") throw new HarnessFault("spawn-failed", "first");
            if (p === "timeout") throw new HarnessFault("timeout", "second");
          },
        }),
      );
      const driver: PilotDriver = {
        simulated: true,
        transport: (ctx) => (choose(ctx) === "live" ? o.driver : fake).transport(ctx),
      };
      return runAbStage({
        ...o,
        driver,
        plannerModelId: AB_DRY_RUN_PLANNER,
        maxChunks: 1,
        load1m: () => 0.25,
      });
    });
    const r = await runStage0(opts(out, { startNew: true }), deps, s);
    return { r, out, vm, lines };
  }

  it("on the real runner: a transport-error on its trial's LAST attempt (runner: incomplete) exits 5", async () => {
    const { r, out, vm, lines } = await realRunnerStop((chunk, taskId, arm, attempt) => {
      if (arm !== chunk.armOrder[0] || taskId !== chunk.tasks.at(-1)) return null;
      return attempt === 1 ? "spawn-failed" : attempt === 2 ? "timeout" : "live";
    });
    expect(r.result?.status).toBe("incomplete");
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.transportStop).toMatch(/-a3$/);
    // N7: on the real runner, the heartbeat says 5 (the runner's 4 is kept apart).
    expect(heartbeat(out)).toMatchObject({
      state: "finished",
      exitCode: EXIT.subscriptionStop,
      runnerExitCode: EXIT.paused,
      transportStop: r.transportStop,
    });
    expect(heartbeat(out).lastLog).toMatch(/^STOP transport-error: .*-a3; wrote .*; exit 5$/);
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(existsSync(join(stageRoot(out, 0), PAUSE_FILE))).toBe(true);
    expect(lines.join("\n")).toMatch(/^STOP transport-error: ab-s0-(on|off)-.*-a3; .* exit 5$/m);
  }, 120_000);

  it("on the real runner: a transport-error on a first attempt (runner: paused) exits 5", async () => {
    const { r, vm, lines } = await realRunnerStop((chunk, taskId, arm, attempt) =>
      arm === chunk.armOrder[0] && taskId === chunk.tasks[0] && attempt === 1 ? "live" : null,
    );
    expect(r.result?.status).toBe("paused");
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.transportStop).toMatch(/-a1$/);
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(lines.join("\n")).toMatch(/^STOP transport-error: .*-a1; .* exit 5$/m);
  }, 120_000);

  it("stage0TransportExit: 5 for every runner exit but the usage limit's 7", () => {
    for (const e of [0, 3, 4, 5, 6]) expect(stage0TransportExit(e)).toBe(5);
    expect(stage0TransportExit(7)).toBe(7);
  });

  for (const [name, res, exit] of [
    ["auth", { status: "paused", stopCode: "auth" }, EXIT.subscriptionStop],
    ["billing", { status: "paused", stopCode: "billing" }, EXIT.subscriptionStop],
    ["api-key", { status: "paused", stopCode: "api-key" }, EXIT.subscriptionStop],
    [
      "the usage limit (a pause for the lead)",
      { status: "paused", stopCode: "usage-limit" },
      EXIT.usageLimit,
    ],
    [
      "two identical failures",
      { status: "paused", stopCode: "repeat-failure" },
      EXIT.repeatFailure,
    ],
    ["a gate miss or non-cold boot (halt)", { status: "halted" }, EXIT.paused],
    ["the per-invocation chunk budget", { status: "paused" }, EXIT.paused],
  ] as const)
    it(`${name}: exit ${exit}, and no transport stop is claimed`, async () => {
      const vm = fakeVm();
      const auth = fakeAuth();
      const { deps } = makeDeps(vm, auth);
      const { seams: s } = seams(async () => done(res as Partial<AbRunResult>));
      const r = await runStage0(opts(liveRunDir()), deps, s);
      expect(r.exitCode).toBe(exit);
      expect(r.transportStop).toBeNull();
    });
});

/**
 * #825 (#788 round-3 D4): a PAUSE write that fails must never let a further attempt start, even
 * when the transport-error lands after the trial deadline (the runner then recasts the write error
 * as a `timeout` harness fault and would otherwise go on). The real `runStage0`, `runAbStage` and
 * runner; every attempt goes through the wrapper `runStage0` built, to the live VM driver the
 * launch built, whose fake deploy fails (a transport-error). Fake `setTimeout` only: the deploy
 * moves it past the runner's own trial deadline timer when `afterDeadline` is set.
 */
describe("#825: a failed PAUSE write never lets a further attempt start", () => {
  const TRIAL_TIMEOUT_MS = ON.pacing.trialTimeoutS * 1000;
  const errno = (code: string, what: string, path: string) =>
    Object.assign(new Error(`${code}: ${what}, open '${path}'`), { code });
  const eacces = (path: string) => errno("EACCES", "permission denied", path);
  /**
   * A genuine ENOENT from a `wx` `writeFileSync` (the PAUSE file's directory is gone), made here
   * and thrown through the `writePause` seam. The product's default writer is not called (#843 N3).
   */
  const realEnoent = (path: string): unknown => {
    try {
      writeFileSync(join(path, "gone", PAUSE_FILE), "", { flag: "wx" });
    } catch (e) {
      return e;
    }
    throw new Error(`expected ENOENT under ${path}`);
  };
  /**
   * D1 (round 1): the latch holds for ANY failed write but EEXIST, not just EACCES. A full disk
   * and a read-only remount are the likelier causes in a real run; a writer error may carry no
   * code at all (reported as UNKNOWN). Each one, before and after the deadline, must latch: the
   * real-runner tests below run each of them on both sides of the deadline (#843 N2).
   */
  const OTHER_WRITE_FAILURES: readonly {
    readonly name: string;
    readonly code: string;
    readonly error: (path: string) => unknown;
  }[] = [
    {
      name: "ENOSPC (a full disk)",
      code: "ENOSPC",
      error: (p) => errno("ENOSPC", "no space left on device", p),
    },
    {
      name: "EROFS (a read-only remount)",
      code: "EROFS",
      error: (p) => errno("EROFS", "read-only file system", p),
    },
    {
      name: "an error with no code",
      code: "UNKNOWN",
      error: (p) => new Error(`the write failed: ${p}`),
    },
    { name: "a genuine ENOENT from a wx write", code: "ENOENT", error: realEnoent },
  ];
  /** What `fn` threw (it must throw). */
  const thrownBy = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    throw new Error("expected a throw");
  };

  /** Every attempt line of every arm's ledger, in order: [event, trialKey, outcome/class]. */
  function ledgerOf(out: string): string[][] {
    const schedule = JSON.parse(
      readFileSync(join(stageRoot(out, 0), "schedule.json"), "utf8"),
    ) as AbChunk[];
    return (schedule[0] as AbChunk).armOrder.flatMap((arm) => {
      const p = join(stageRoot(out, 0), arm, PROGRESS_FILE);
      if (!existsSync(p)) return [];
      return readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === "start" || l.event === "end")
        .map((l) =>
          l.event === "start"
            ? ["start", String(l.trialKey)]
            : [
                "end",
                String(l.trialKey),
                `${String(l.outcome)}/${String(l.harnessClass)}${l.recovered === true ? "/recovered" : ""}`,
              ],
        );
    });
  }

  /**
   * One `runStage0` invocation; `fail` picks the PAUSE paths whose write fails, with `error`'s
   * error (EACCES by default). Every write goes through the `writePause` seam (#843 N3): a path
   * that does not fail gets a `wx` `writeFileSync` like the product's default writer, but the
   * default writer itself is never called here. Only the latch unit tests that pass no
   * `writePause` (the two N1 ones) go through it.
   */
  async function pauseFailRun(o: {
    afterDeadline: boolean;
    fail: "all" | "stage" | "none";
    error?: (path: string) => unknown;
    /** Runs during the faulted attempt's deploy, before the fault reaches the wrapper. */
    onDeploy?: (paths: { stagePause: string; rootPause: string }) => void;
  }) {
    const failWith = o.error ?? eacces;
    const out = join(tmp(), "ab");
    const stagePause = join(stageRoot(out, 0), PAUSE_FILE);
    const rootPause = join(out, PAUSE_FILE);
    const vm = fakeVm({
      failDeploy: true,
      onDeploy: () => {
        o.onDeploy?.({ stagePause, rootPause });
        if (o.afterDeadline) vi.advanceTimersByTime(TRIAL_TIMEOUT_MS + 1);
      },
    });
    const { deps, lines } = makeDeps(vm, fakeAuth());
    const writes: string[] = [];
    const writePause = (path: string, body: string) => {
      writes.push(path);
      if (o.fail === "all" || (o.fail === "stage" && path === stagePause)) throw failWith(path);
      writeFileSync(path, body, { flag: "wx" });
    };
    const transports: string[] = [];
    const { seams: s } = seams(async (so) =>
      runAbStage({
        ...so,
        // Every attempt goes through the wrapper (so.driver), never around it.
        driver: {
          simulated: true,
          transport: (ctx) => {
            transports.push(ctx.trialKey);
            return so.driver.transport(ctx);
          },
        },
        plannerModelId: AB_DRY_RUN_PLANNER,
        maxChunks: 1,
        load1m: () => 0.25,
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let r: Awaited<ReturnType<typeof runStage0>>;
    try {
      r = await runStage0(opts(out, { startNew: true }), deps, { ...s, writePause });
    } finally {
      vi.useRealTimers();
    }
    const ledger = ledgerOf(out);
    return { r, out, vm, lines, writes, transports, ledger, stagePause, rootPause };
  }

  it("after the deadline, EACCES on PAUSE: one attempt touches the VM, exit 5, `could NOT write`, nothing further starts", async () => {
    const run = await pauseFailRun({ afterDeadline: true, fail: "all" });
    const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.result).toBeNull();
    expect(r.transportStop).toMatch(/^ab-s0-(on|off)-.*-a1$/);
    const key = r.transportStop as string;
    // Exactly one attempt reached the VM. The runner asked the wrapper once more (a2, the same
    // trial re-run in place), and that `transport()` threw the latched write error: fatal, so
    // the inner driver never saw it and no agent, VM step or further attempt followed.
    expect(vm.built).toBe(1);
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(transports).toEqual([key, key.replace(/-a1$/, "-a2")]);
    // The runner recorded the write error as a `timeout` harness fault (never an outcome); a2's
    // start line is left open, so a resume closes it as a crash. Nothing after it.
    expect(ledger).toEqual([
      ["start", key],
      ["end", key, "harness-fault/timeout"],
      ["start", key.replace(/-a1$/, "-a2")],
    ]);
    // Both holds were tried and neither could be written.
    expect(writes).toEqual([stagePause, rootPause]);
    expect(existsSync(stagePause)).toBe(false);
    expect(existsSync(rootPause)).toBe(false);
    const stopLine = new RegExp(
      `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(EACCES\\); exit 5$`,
    );
    expect(lines.at(-1)).toMatch(stopLine);
    expect(heartbeat(run.out)).toMatchObject({
      exitCode: EXIT.subscriptionStop,
      runnerExitCode: null,
      transportStop: key,
    });
    expect(heartbeat(run.out).lastLog).toMatch(stopLine);

    // The run header is simulated here (the stand-in planner), so `stage0` itself refuses to
    // resume it live. The runner's resume of this directory, with a writable PAUSE: a2's open
    // start is closed as a crash (`recovered`, never an outcome), a3 is the re-run, and its
    // transport-error writes the PAUSE file.
    const a = (n: number) => key.replace(/-a1$/, `-a${n}`);
    const resumed: string[] = [];
    const c = virtualClock(0);
    const res = await runAbStage({
      repoRoot: ROOT,
      published: PUBLISHED,
      loaded: LOADED,
      stage: 0,
      outRoot: run.out,
      driver: pauseOnTransportError(
        abFakeDriver(
          fakeDriver({
            beforeAgent: (ctx) => {
              resumed.push(ctx.trialKey);
              throw new HarnessFault("transport-error", "deploy failed");
            },
          }),
        ),
        stagePause,
        () => {},
      ),
      plannerModelId: AB_DRY_RUN_PLANNER,
      oracleSources: SOURCES,
      maxChunks: 1,
      sleep: c.sleep,
      now: c.now,
      load1m: () => 0.25,
    });
    expect(res.status).toBe("paused");
    expect(resumed).toEqual([a(3)]);
    expect(ledgerOf(run.out)).toEqual([
      ["start", key],
      ["end", key, "harness-fault/timeout"],
      ["start", a(2)],
      ["end", a(2), "harness-fault/crash/recovered"],
      ["start", a(3)],
      ["end", a(3), "harness-fault/transport-error"],
    ]);
    expect(existsSync(stagePause)).toBe(true);
  }, 120_000);

  it("before the deadline, EACCES on PAUSE: the write error stops the runner at once, exit 5", async () => {
    const run = await pauseFailRun({ afterDeadline: false, fail: "all" });
    const { r, vm, lines, transports, ledger, stagePause, rootPause } = run;
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    const key = r.transportStop as string;
    expect(key).toMatch(/^ab-s0-(on|off)-.*-a1$/);
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(transports).toEqual([key]);
    expect(ledger).toEqual([["start", key]]);
    expect(existsSync(stagePause)).toBe(false);
    expect(existsSync(rootPause)).toBe(false);
    expect(lines.at(-1)).toMatch(
      new RegExp(
        `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(EACCES\\); exit 5$`,
      ),
    );
    expect(heartbeat(run.out)).toMatchObject({ exitCode: 5, runnerExitCode: null });
  }, 120_000);

  for (const w of OTHER_WRITE_FAILURES)
    it(`after the deadline, ${w.name} on PAUSE: latched like EACCES, one attempt touches the VM, nothing further starts`, async () => {
      const run = await pauseFailRun({ afterDeadline: true, fail: "all", error: w.error });
      const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
      expect(r.exitCode).toBe(EXIT.subscriptionStop);
      expect(r.result).toBeNull();
      expect(r.transportStop).toMatch(/^ab-s0-(on|off)-.*-a1$/);
      const key = r.transportStop as string;
      const a2 = key.replace(/-a1$/, "-a2");
      // a2's transport() threw the latched error: the inner driver never saw it.
      expect(vm.built).toBe(1);
      expect(vm.events).toEqual(["reset", "deploy"]);
      expect(transports).toEqual([key, a2]);
      expect(ledger).toEqual([
        ["start", key],
        ["end", key, "harness-fault/timeout"],
        ["start", a2],
      ]);
      expect(writes).toEqual([stagePause, rootPause]);
      expect(existsSync(stagePause)).toBe(false);
      expect(existsSync(rootPause)).toBe(false);
      const stopLine = new RegExp(
        `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(${w.code}\\); exit 5$`,
      );
      expect(lines.at(-1)).toMatch(stopLine);
      expect(heartbeat(run.out)).toMatchObject({
        exitCode: EXIT.subscriptionStop,
        runnerExitCode: null,
        transportStop: key,
      });
    }, 120_000);

  // #843 N2: the same failures before the deadline. The write error is not a HarnessFault, so the
  // runner stops at once: one attempt touches the VM, its start line is left open (a resume
  // closes it as a crash), no second `transport()` call, exit 5.
  for (const w of OTHER_WRITE_FAILURES)
    it(`before the deadline, ${w.name} on PAUSE: the write error stops the runner at once, one attempt touches the VM, exit 5`, async () => {
      const run = await pauseFailRun({ afterDeadline: false, fail: "all", error: w.error });
      const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
      expect(r.exitCode).toBe(EXIT.subscriptionStop);
      expect(r.result).toBeNull();
      expect(r.transportStop).toMatch(/^ab-s0-(on|off)-.*-a1$/);
      const key = r.transportStop as string;
      expect(vm.built).toBe(1);
      expect(vm.events).toEqual(["reset", "deploy"]);
      expect(transports).toEqual([key]);
      expect(ledger).toEqual([["start", key]]);
      expect(writes).toEqual([stagePause, rootPause]);
      expect(existsSync(stagePause)).toBe(false);
      expect(existsSync(rootPause)).toBe(false);
      const stopLine = new RegExp(
        `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(${w.code}\\); exit 5$`,
      );
      expect(lines.at(-1)).toMatch(stopLine);
      expect(heartbeat(run.out)).toMatchObject({
        exitCode: EXIT.subscriptionStop,
        runnerExitCode: null,
        transportStop: key,
      });
      expect(heartbeat(run.out).lastLog).toMatch(stopLine);
    }, 120_000);

  it("control, after the deadline with a writable PAUSE: one attempt, a transport-error fault, PAUSE written, exit 5", async () => {
    const run = await pauseFailRun({ afterDeadline: true, fail: "none" });
    const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.result?.status).toBe("paused");
    const key = r.transportStop as string;
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(transports).toEqual([key]);
    expect(ledger).toEqual([
      ["start", key],
      ["end", key, "harness-fault/transport-error"],
    ]);
    expect(writes).toEqual([stagePause]);
    expect(existsSync(stagePause)).toBe(true);
    expect(existsSync(rootPause)).toBe(false);
    expect(lines.at(-1)).toMatch(
      new RegExp(`^STOP transport-error: ${key}; wrote .*stage0/PAUSE; exit 5$`),
    );
    expect(heartbeat(run.out)).toMatchObject({ exitCode: 5, runnerExitCode: EXIT.paused });
  }, 120_000);

  it("S1, after the deadline with only the stage PAUSE unwritable: the A/B root's PAUSE holds this run and the next", async () => {
    const run = await pauseFailRun({ afterDeadline: true, fail: "stage" });
    const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    // The runner returned: it found the root PAUSE before a2 and started nothing more.
    expect(r.result?.status).toBe("paused");
    const key = r.transportStop as string;
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(transports).toEqual([key]);
    expect(ledger).toEqual([
      ["start", key],
      ["end", key, "harness-fault/timeout"],
    ]);
    expect(writes).toEqual([stagePause, rootPause]);
    expect(existsSync(stagePause)).toBe(false);
    expect(readFileSync(rootPause, "utf8")).toMatch(/could NOT be written \(EACCES\)/);
    const stopLine = new RegExp(
      `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(EACCES\\); wrote .*ab/PAUSE; exit 5$`,
    );
    expect(lines.at(-1)).toMatch(stopLine);
    expect(heartbeat(run.out)).toMatchObject({ exitCode: 5, runnerExitCode: EXIT.paused });

    // The next invocation is refused by the root PAUSE before anything outside is touched.
    const vm2 = fakeVm();
    const auth2 = fakeAuth();
    const again = makeDeps(vm2, auth2);
    const { seams: s2, ran } = seams();
    const r2 = await runStage0(opts(run.out), again.deps, s2);
    expect(r2.exitCode).toBe(EXIT.refused);
    expect(r2.refusals.join("\n")).toMatch(/^STAGE0_PAUSED: .*ab\/PAUSE is present/m);
    expectUntouched(vm2, auth2, again.ci, ran);
  }, 120_000);

  for (const w of [
    { name: "EACCES", code: "EACCES", error: eacces },
    ...OTHER_WRITE_FAILURES,
    // N2 (round 1): a writer that throws a bare undefined or null latches too (UNKNOWN).
    { name: "a thrown undefined", code: "UNKNOWN", error: (): unknown => undefined },
    { name: "a thrown null", code: "UNKNOWN", error: (): unknown => null },
  ])
    it(`the latch alone, ${w.name}: after the failed write, every later transport() throws that error and never reaches the inner driver`, async () => {
      let built = 0;
      const inner: PilotDriver = {
        simulated: true,
        transport: () => {
          built++;
          return {
            runAgent: async () => {
              throw new HarnessFault("transport-error", "deploy failed");
            },
            captureAfterStop: async () => ({}),
            report: () => ({ claim: "no-claim", usage: null }),
          };
        },
      };
      // A temporary path, so even a wrapper that ignored the writer would write nothing in the repo.
      const pause = join(tmp(), PAUSE_FILE);
      const err = w.error(pause);
      const stops: [string, string | null, string | null][] = [];
      const wrapped = pauseOnTransportError(inner, pause, (k, e, h) => stops.push([k, e, h]), {
        writePause: () => {
          throw err;
        },
      });
      const ctx = (k: string) => ({
        task: PUBLISHED[0] as never,
        runId: k,
        trialKey: k,
        trialDir: tmp(),
        signal: new AbortController().signal,
      });
      await expect(wrapped.transport(ctx("k-a1")).runAgent({} as never, null)).rejects.toBe(err);
      expect(built).toBe(1);
      for (const k of ["k-a2", "k-a3", "other-a1"])
        expect(thrownBy(() => wrapped.transport(ctx(k)))).toBe(err);
      expect(built).toBe(1);
      expect(stops).toEqual([["k-a1", w.code, null]]);
      expect(existsSync(pause)).toBe(false);
    });

  it("no latch without a failed write: a written (or existing) PAUSE leaves transport() working", async () => {
    let built = 0;
    const inner: PilotDriver = {
      simulated: true,
      transport: () => {
        built++;
        return {
          runAgent: async () => {
            throw new HarnessFault("transport-error", "deploy failed");
          },
          captureAfterStop: async () => ({}),
          report: () => ({ claim: "no-claim", usage: null }),
        };
      },
    };
    const pause = join(tmp(), PAUSE_FILE);
    const wrapped = pauseOnTransportError(inner, pause, () => {});
    const ctx = {
      task: PUBLISHED[0] as never,
      runId: "k",
      trialKey: "k",
      trialDir: tmp(),
      signal: new AbortController().signal,
    };
    await expect(wrapped.transport(ctx).runAgent({} as never, null)).rejects.toBeInstanceOf(
      HarnessFault,
    );
    await expect(wrapped.transport(ctx).runAgent({} as never, null)).rejects.toBeInstanceOf(
      HarnessFault,
    );
    expect(built).toBe(2);
  });

  // N1 (round 1): `wx` fails with EEXIST on a dangling or looping symlink named PAUSE, but the
  // runner and the gate (existsSync) see no PAUSE file there, so it holds nothing. Such an
  // EEXIST is a failed write: the root hold is written and the failure is latched.
  it("N1, after the deadline, a dangling symlink at the stage PAUSE (a wx write through the writePause seam): the root PAUSE holds, nothing further starts", async () => {
    const run = await pauseFailRun({
      afterDeadline: true,
      fail: "none",
      onDeploy: ({ stagePause }) => symlinkSync(join(tmp(), "nowhere"), stagePause),
    });
    const { r, vm, lines, writes, transports, ledger, stagePause, rootPause } = run;
    expect(r.exitCode).toBe(EXIT.subscriptionStop);
    expect(r.result?.status).toBe("paused");
    const key = r.transportStop as string;
    expect(vm.events).toEqual(["reset", "deploy"]);
    expect(transports).toEqual([key]);
    expect(ledger).toEqual([
      ["start", key],
      ["end", key, "harness-fault/timeout"],
    ]);
    expect(writes).toEqual([stagePause, rootPause]);
    expect(lstatSync(stagePause).isSymbolicLink()).toBe(true);
    expect(existsSync(stagePause)).toBe(false);
    expect(readFileSync(rootPause, "utf8")).toMatch(/could NOT be written \(EEXIST\)/);
    expect(lines.at(-1)).toMatch(
      new RegExp(
        `^STOP transport-error: ${key}; could NOT write .*stage0/PAUSE \\(EEXIST\\); wrote .*ab/PAUSE; exit 5$`,
      ),
    );
    expect(heartbeat(run.out)).toMatchObject({ exitCode: 5, runnerExitCode: EXIT.paused });
  }, 120_000);

  it("N1, the latch alone: a looping symlink at PAUSE and a dangling one at the hold (the product's default writer) latch, never hold", async () => {
    let built = 0;
    const inner: PilotDriver = {
      simulated: true,
      transport: () => {
        built++;
        return {
          runAgent: async () => {
            throw new HarnessFault("transport-error", "deploy failed");
          },
          captureAfterStop: async () => ({}),
          report: () => ({ claim: "no-claim", usage: null }),
        };
      },
    };
    const dir = tmp();
    const pause = join(dir, PAUSE_FILE);
    const hold = join(dir, "ROOT-PAUSE");
    symlinkSync(pause, pause);
    symlinkSync(join(dir, "nowhere"), hold);
    const stops: [string, string | null, string | null][] = [];
    const wrapped = pauseOnTransportError(inner, pause, (k, e, h) => stops.push([k, e, h]), {
      holdPath: hold,
    });
    const ctx = (k: string) => ({
      task: PUBLISHED[0] as never,
      runId: k,
      trialKey: k,
      trialDir: tmp(),
      signal: new AbortController().signal,
    });
    const err = await wrapped
      .transport(ctx("k-a1"))
      .runAgent({} as never, null)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).not.toBeInstanceOf(HarnessFault);
    expect((err as NodeJS.ErrnoException).code).toBe("EEXIST");
    expect(stops).toEqual([["k-a1", "EEXIST", null]]);
    for (const k of ["k-a2", "other-a1"])
      expect(thrownBy(() => wrapped.transport(ctx(k)))).toBe(err);
    expect(built).toBe(1);
    expect(existsSync(pause)).toBe(false);
    expect(existsSync(hold)).toBe(false);
  });

  // #843 N1 (mutant W10): the failure is latched even when the root hold WAS written. The
  // product's default writer (no `writePause`): the stage PAUSE's directory is missing (ENOENT),
  // the hold's is writable. On the real runner the root PAUSE would stop the run anyway; the latch
  // must not depend on that.
  it("N1, the latch with a written hold (the product's default writer): the hold is written, and every later transport() still throws the write error", async () => {
    let built = 0;
    const inner: PilotDriver = {
      simulated: true,
      transport: () => {
        built++;
        return {
          runAgent: async () => {
            throw new HarnessFault("transport-error", "deploy failed");
          },
          captureAfterStop: async () => ({}),
          report: () => ({ claim: "no-claim", usage: null }),
        };
      },
    };
    const dir = tmp();
    const pause = join(dir, "missing", PAUSE_FILE);
    const hold = join(dir, "ROOT-PAUSE");
    const stops: [string, string | null, string | null][] = [];
    const wrapped = pauseOnTransportError(inner, pause, (k, e, h) => stops.push([k, e, h]), {
      holdPath: hold,
    });
    const ctx = (k: string) => ({
      task: PUBLISHED[0] as never,
      runId: k,
      trialKey: k,
      trialDir: tmp(),
      signal: new AbortController().signal,
    });
    const err = await wrapped
      .transport(ctx("k-a1"))
      .runAgent({} as never, null)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).not.toBeInstanceOf(HarnessFault);
    expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    // The hold was written, and the stop names it.
    expect(stops).toEqual([["k-a1", "ENOENT", hold]]);
    expect(readFileSync(hold, "utf8")).toMatch(
      /^PAUSE: Stage 0 stopped on a transport-error harness fault \(k-a1\), and the stage's PAUSE file .* could NOT be written \(ENOENT\)/,
    );
    expect(existsSync(pause)).toBe(false);
    // Latched all the same: every later transport() throws that same error, before the inner
    // driver is asked for anything.
    for (const k of ["k-a2", "k-a3", "other-a1"])
      expect(thrownBy(() => wrapped.transport(ctx(k)))).toBe(err);
    expect(built).toBe(1);
    expect(stops).toHaveLength(1);
  });
});

describe("pauseOnTransportError on a simulated stage: the fault is never an outcome, nothing re-runs", () => {
  const clock = () => virtualClock(0);
  const stage = (out: string, driver: PilotDriver, maxChunks = 1) => {
    const c = clock();
    return runAbStage({
      repoRoot: ROOT,
      published: PUBLISHED,
      loaded: LOADED,
      stage: 0,
      outRoot: out,
      driver,
      plannerModelId: AB_DRY_RUN_PLANNER,
      oracleSources: SOURCES,
      maxChunks,
      sleep: c.sleep,
      now: c.now,
      load1m: () => 0.25,
    });
  };
  const firstArmDir = (out: string) => {
    const schedule = JSON.parse(
      readFileSync(join(stageRoot(out, 0), "schedule.json"), "utf8"),
    ) as AbChunk[];
    return join(stageRoot(out, 0), (schedule[0] as AbChunk).armOrder[0] as string);
  };
  const ends = (armDir: string) =>
    [...loadLedger(join(armDir, PROGRESS_FILE)).byTask.values()]
      .flat()
      .map((r) => r.end)
      .filter((e) => e !== undefined && e !== null);

  it("one transport-error attempt, recorded as a harness fault; resume re-runs nothing until PAUSE is removed", async () => {
    const out = tmp("myco-stage0-sim-");
    const pause = join(stageRoot(out, 0), PAUSE_FILE);
    const stops: string[] = [];
    let faults = 0;
    const faulty = abFakeDriver(
      fakeDriver({
        beforeAgent: () => {
          faults++;
          throw new HarnessFault("transport-error", "the guest channel did not open");
        },
      }),
    );
    const r1 = await stage(
      out,
      pauseOnTransportError(faulty, pause, (k) => stops.push(k)),
    );
    expect(r1.status).toBe("paused");
    expect(r1.reason).toMatch(/PAUSE/);
    expect(faults).toBe(1);
    expect(stops).toHaveLength(1);
    expect(existsSync(pause)).toBe(true);
    const arm = firstArmDir(out);
    const e1 = ends(arm);
    expect(e1.map((e) => [e?.outcome, e?.harnessClass])).toEqual([
      ["harness-fault", "transport-error"],
    ]);
    expect(stageProgress(out, 0)).toMatchObject({ decided: 0, faultedAttempts: 1 });
    const ledger = readFileSync(join(arm, PROGRESS_FILE), "utf8");

    // A resume with the PAUSE file still there starts no attempt and leaves the ledger as is.
    const r2 = await stage(
      out,
      pauseOnTransportError(faulty, pause, (k) => stops.push(k)),
    );
    expect(r2.status).toBe("paused");
    expect(faults).toBe(1);
    expect(readFileSync(join(arm, PROGRESS_FILE), "utf8")).toBe(ledger);

    // The operator removes it: the run continues, appending; the fault stays a fault.
    rmSync(pause);
    const healthy = abFakeDriver(fakeDriver());
    const r3 = await stage(
      out,
      pauseOnTransportError(healthy, pause, (k) => stops.push(k)),
    );
    expect(r3.status).not.toBe("halted");
    expect(readFileSync(join(arm, PROGRESS_FILE), "utf8").startsWith(ledger)).toBe(true);
    const e3 = ends(arm);
    expect(e3[0]).toMatchObject({ outcome: "harness-fault", harnessClass: "transport-error" });
    expect(e3.filter((e) => e?.outcome === "decided").length).toBeGreaterThan(0);
    expect(stageProgress(out, 0).faultedAttempts).toBe(1);
    expect(stops).toHaveLength(1);
  }, 120_000);

  for (const [name, err] of [
    ["another harness class", new HarnessFault("spawn-failed", "x")],
    ["a plain error (a harness bug)", new Error("bug")],
  ] as const)
    it(`${name} writes no PAUSE file and claims no transport stop`, async () => {
      const dir = tmp();
      const pause = join(dir, PAUSE_FILE);
      const stops: string[] = [];
      const inner: PilotDriver = {
        simulated: true,
        transport: () => ({
          runAgent: async () => {
            throw err;
          },
          captureAfterStop: async () => {
            throw err;
          },
          report: () => ({ claim: "no-claim", usage: null }),
        }),
      };
      const t = pauseOnTransportError(inner, pause, (k) => stops.push(k)).transport({
        task: PUBLISHED[0] as never,
        runId: "k",
        trialKey: "k",
        trialDir: dir,
        signal: new AbortController().signal,
      });
      await expect(t.runAgent({} as never, null)).rejects.toBe(err);
      await expect(t.captureAfterStop()).rejects.toBe(err);
      expect(existsSync(pause)).toBe(false);
      expect(stops).toEqual([]);
    });

  it("a transport-error after capture writes the PAUSE file too, and an existing one is kept", async () => {
    const dir = tmp();
    const pause = join(dir, PAUSE_FILE);
    writeFileSync(pause, "operator's own PAUSE\n");
    const stops: string[] = [];
    const inner: PilotDriver = {
      simulated: true,
      transport: () => ({
        runAgent: async () => {},
        captureAfterStop: async () => {
          throw new HarnessFault("transport-error", "read back failed");
        },
        report: () => ({ claim: "no-claim", usage: null }),
      }),
    };
    const t = pauseOnTransportError(inner, pause, (k) => stops.push(k)).transport({
      task: PUBLISHED[0] as never,
      runId: "k",
      trialKey: "k",
      trialDir: dir,
      signal: new AbortController().signal,
    });
    await expect(t.captureAfterStop()).rejects.toBeInstanceOf(HarnessFault);
    expect(readFileSync(pause, "utf8")).toBe("operator's own PAUSE\n");
    expect(stops).toEqual(["k"]);
  });

  it("N10: a PAUSE write that fails (not EEXIST) reports its code and throws the write error, not the fault", async () => {
    const pause = join(tmp(), "missing-dir", PAUSE_FILE);
    const stops: [string, string | null][] = [];
    const inner: PilotDriver = {
      simulated: true,
      transport: () => ({
        runAgent: async () => {
          throw new HarnessFault("transport-error", "deploy failed");
        },
        captureAfterStop: async () => ({}),
        report: () => ({ claim: "no-claim", usage: null }),
      }),
    };
    const t = pauseOnTransportError(inner, pause, (k, e) => stops.push([k, e])).transport({
      task: PUBLISHED[0] as never,
      runId: "k",
      trialKey: "k",
      trialDir: tmp(),
      signal: new AbortController().signal,
    });
    const thrown = await t.runAgent({} as never, null).then(
      () => null,
      (e: unknown) => e,
    );
    expect(thrown).not.toBeInstanceOf(HarnessFault);
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(stops).toEqual([["k", "ENOENT"]]);
    expect(existsSync(pause)).toBe(false);
  });
});

describe("the stage0 CLI (trap claude first on PATH, VITEST=1, a timeout)", () => {
  const TRAP_DIR = tmp("myco-stage0-trap-");
  const TRAP_MARK = join(TRAP_DIR, "INVOKED");
  writeFileSync(join(TRAP_DIR, "claude"), `#!/bin/sh\necho invoked >> "${TRAP_MARK}"\nexit 97\n`);
  chmodSync(join(TRAP_DIR, "claude"), 0o755);
  const env = () => ({
    PATH: `${TRAP_DIR}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: tmp("myco-stage0-home-"),
    VITEST: "1",
  });
  const cli = (args: string[]) =>
    spawnSync("npx", ["tsx", join(ROOT, "scripts", "m2-corrections-ab-run.ts"), ...args], {
      cwd: ROOT,
      env: env(),
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
    });

  it("stage0 on a missing directory without --start-new: refused (3) with the code, nothing created", {
    timeout: 60_000,
  }, () => {
    const out = join(tmp(), "missing");
    const r = cli(["stage0", "--out", out, "--launch-real-trials", "--plan-sha256", SHA]);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/STAGE0_NO_RUN: /);
    expect(r.stderr).toMatch(/the VM session lock is not held/);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(TRAP_MARK)).toBe(false);
  });

  it("stage0 refuses --stage (usage, 2)", { timeout: 60_000 }, () => {
    const r = cli(["stage0", "--stage", "1", "--out", tmp()]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/stage0 takes no --stage \(it is Stage 0\)/);
    expect(existsSync(TRAP_MARK)).toBe(false);
  });
});

// D2: the commit gate's wiring, through the CLI's own entry point (`ab-stage0-cli-cases.ts`).
stage0CliCases();
