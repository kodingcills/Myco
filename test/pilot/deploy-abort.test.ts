/**
 * #783 item 4 (carried from #698 N2): an abort-aware deploy. `runDeploy` takes the trial
 * deadline's signal; the deploy runs as the leader of its own process group, and at the bound
 * or on abort the WHOLE group is killed (SIGTERM, then SIGKILL after a grace), so a hung deploy
 * and its grandchildren cannot outlive the trial deadline. `VmTrialStep` passes its trial
 * signal to the deploy; a deploy the deadline cut short is the same `transport-error` harness
 * fault as any failed deploy (the #825 PAUSE latch keys on it), never an agent outcome, and the
 * guest channel is never opened. Fakes only: no VM; the one real-process test runs a local
 * stand-in script.
 */
import { type ChildProcess, execFileSync, spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { HarnessFault } from "../../src/pilot/runner.ts";
import {
  DEPLOY_KILL_GRACE_MS,
  DEPLOY_OK_LINE,
  DEPLOY_SCRIPT,
  runDeploy,
  VM_FAULT,
  type VmBackend,
  VmTrialStep,
} from "../../src/pilot/vm-capture.ts";
import { PUBLISHED, ROOT, tmp } from "./helpers.ts";

/** Rejects after `ms`, so a mutant that ignores the signal fails promptly instead of hanging. */
const within = <T>(p: Promise<T>, ms = 500): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms),
    ),
  ]);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A far bound: only the abort can stop the deploy inside a test's time. */
const FAR_BOUND_MS = 60_000;
const FAKE_PID = 4242;

/** A fake `bash deploy-to-vm.sh` with a pid: prints `stdout` and exits `code`, or hangs. */
function fakeDeploy(run: { stdout: string; code: number } | "hang") {
  const calls: { args: readonly string[]; detached: boolean | undefined }[] = [];
  const kills: (NodeJS.Signals | number | undefined)[] = [];
  const groupKills: [number, NodeJS.Signals][] = [];
  const spawn: SpawnFn = (_command, args, options) => {
    calls.push({ args, detached: options.detached });
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(child, {
      pid: FAKE_PID,
      stdout: out,
      stderr: err,
      kill: (s?: NodeJS.Signals | number) => {
        kills.push(s);
        return true;
      },
    });
    if (run !== "hang")
      setImmediate(() => {
        out.write(run.stdout);
        out.end();
        err.end();
        setImmediate(() => child.emit("close", run.code));
      });
    return child;
  };
  const killGroup = (pgid: number, signal: NodeJS.Signals) => {
    groupKills.push([pgid, signal]);
  };
  return { spawn, calls, kills, groupKills, killGroup };
}

const MARKED = `==> ping verified:\n\n${DEPLOY_OK_LINE}\n`;

const deployWith = (
  f: ReturnType<typeof fakeDeploy>,
  extra: { signal?: AbortSignal; timeoutMs?: number; killGraceMs?: number } = {},
) =>
  runDeploy({
    repoRoot: ROOT,
    spawn: f.spawn,
    tokenOut: "/h/private/agent-token",
    env: { PATH: "/bin" },
    echo: () => {},
    killGroup: f.killGroup,
    timeoutMs: extra.timeoutMs ?? FAR_BOUND_MS,
    killGraceMs: extra.killGraceMs ?? 20,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  });

describe("runDeploy: abort-aware, kills the deploy's process group (#783 item 4)", () => {
  it("spawns the deploy as the leader of its own process group (detached)", async () => {
    const f = fakeDeploy({ stdout: MARKED, code: 0 });
    await expect(deployWith(f)).resolves.toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.detached).toBe(true);
    expect(f.groupKills).toEqual([]);
  });

  it("an abort during a hung deploy: rejects promptly, well inside the bound, and kills the whole group (SIGTERM, then SIGKILL)", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang");
    const p = deployWith(f, { signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await expect(within(p)).rejects.toThrow(/killed at the trial deadline/);
    expect(f.groupKills).toEqual([[FAKE_PID, "SIGTERM"]]);
    expect(f.kills).toEqual(["SIGTERM"]);
    await sleep(60); // past killGraceMs (20)
    expect(f.groupKills).toEqual([
      [FAKE_PID, "SIGTERM"],
      [FAKE_PID, "SIGKILL"],
    ]);
  });

  it("at the bound: the whole group is killed too (SIGTERM, then SIGKILL)", async () => {
    const f = fakeDeploy("hang");
    await expect(within(deployWith(f, { timeoutMs: 15 }))).rejects.toThrow(/exceeded its bound/);
    expect(f.groupKills).toEqual([[FAKE_PID, "SIGTERM"]]);
    await sleep(60);
    expect(f.groupKills).toEqual([
      [FAKE_PID, "SIGTERM"],
      [FAKE_PID, "SIGKILL"],
    ]);
  });

  it("an already-aborted signal: rejects and spawns nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    const f = fakeDeploy({ stdout: MARKED, code: 0 });
    await expect(within(deployWith(f, { signal: ac.signal }))).rejects.toThrow(
      /trial deadline had passed/,
    );
    expect(f.calls).toHaveLength(0);
  });

  it("an abort after a successful deploy kills nothing (the listener is gone)", async () => {
    const ac = new AbortController();
    const f = fakeDeploy({ stdout: MARKED, code: 0 });
    await expect(deployWith(f, { signal: ac.signal })).resolves.toBeUndefined();
    ac.abort();
    await sleep(40);
    expect(f.groupKills).toEqual([]);
    expect(f.kills).toEqual([]);
  });

  it("the default SIGKILL grace is 5 s", () => {
    expect(DEPLOY_KILL_GRACE_MS).toBe(5_000);
  });

  it("realVmBackend passes the step's signal to runDeploy (the wiring)", () => {
    const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
    const real = src.slice(src.indexOf("export function realVmBackend("));
    expect(real).toMatch(/deploy\(signal\) \{\s*return runDeploy\(\{/);
    expect(real).toMatch(
      /return runDeploy\(\{[^;]*\.\.\.\(signal === undefined \? \{\} : \{ signal \}\),\s*\}\);/,
    );
  });
});

/** Is `pid` a live (non-zombie) process? */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    return stat.trim() !== "" && !stat.trim().startsWith("Z");
  } catch {
    return false;
  }
}

describe("runDeploy over a real process: no grandchild outlives the abort (#783 item 4)", () => {
  const leftovers: number[] = [];
  afterEach(() => {
    for (const pid of leftovers.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  it("a stand-in deploy whose grandchild hangs: the abort kills the grandchild too", async () => {
    // A local stand-in for deploy-to-vm.sh (no VM, no network): it starts a long-running
    // grandchild (as the real script's ssh/scp), records its pid, and waits on it.
    const repo = tmp("myco-deploy-abort-");
    const script = join(repo, ...DEPLOY_SCRIPT);
    mkdirSync(join(repo, ...DEPLOY_SCRIPT.slice(0, -1)), { recursive: true });
    const pidFile = join(repo, "grandchild.pid");
    writeFileSync(script, 'sleep 30 &\necho "$!" > "$PID_FILE"\nwait\n');
    chmodSync(script, 0o755);
    const ac = new AbortController();
    const p = runDeploy({
      repoRoot: repo,
      spawn: nodeSpawn as unknown as SpawnFn,
      tokenOut: join(repo, "token"),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PID_FILE: pidFile },
      echo: () => {},
      signal: ac.signal,
      timeoutMs: FAR_BOUND_MS,
      killGraceMs: 200,
    });
    const settled = p.then(
      () => null,
      (e: unknown) => e,
    );
    let pid = 0;
    for (let i = 0; i < 100 && pid === 0; i++) {
      if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8").trim()) || 0;
      if (pid === 0) await sleep(20);
    }
    expect(pid).toBeGreaterThan(0);
    leftovers.push(pid);
    expect(alive(pid)).toBe(true);
    ac.abort();
    const error = await within(settled, 1_000);
    expect(String(error)).toMatch(/killed at the trial deadline/);
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      gone = !alive(pid);
      if (!gone) await sleep(20);
    }
    expect(gone).toBe(true);
  });
});

/** A backend whose deploy is `deploy`; records events. */
function fakeBackend(deploy: VmBackend["deploy"]) {
  const events: string[] = [];
  const backend: VmBackend = {
    async reset() {
      events.push("reset");
      return { bootClass: "cold" };
    },
    deploy(signal) {
      events.push("deploy");
      return deploy(signal);
    },
    async probeHcu() {
      events.push("hcu-probe");
    },
    async confirmHcu() {
      events.push("hcu-confirm");
    },
    async open() {
      events.push("open");
      throw new Error("the channel is not under test here");
    },
  };
  return { backend, events };
}

const task1 = () => {
  const t = PUBLISHED.find((x) => x.taskId === "fc-v1-001");
  if (t === undefined) throw new Error("fixture");
  return t;
};

const prepare = async (backend: VmBackend, signal: AbortSignal) => {
  const step = new VmTrialStep(
    { backend, repoRoot: ROOT, trialSnapshot: "trial-base-v4" },
    { task: task1(), runId: "k", trialKey: "r1p-fc-v1-001-a1", trialDir: tmp(), signal },
  );
  try {
    return await within(
      step.prepare().then(
        () => null,
        (e: unknown) => e,
      ),
      1_000,
    );
  } finally {
    await step.close();
  }
};

describe("VmTrialStep: the deadline stops a hung deploy promptly; still a harness fault (#783 item 4)", () => {
  it("the step passes its own trial signal to the deploy", async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const { backend } = fakeBackend(async (signal) => {
      seen = signal;
    });
    await prepare(backend, ac.signal);
    expect(seen).toBe(ac.signal);
  });

  it("the deadline passes during a hung deploy (real runDeploy, 60 s bound): the step settles promptly with the deploy harness fault, the group killed, the channel never opened", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang");
    const { backend, events } = fakeBackend((signal) => {
      setTimeout(() => ac.abort(), 10);
      return deployWith(f, signal === undefined ? {} : { signal });
    });
    const fault = await prepare(backend, ac.signal);
    expect(fault).toBeInstanceOf(HarnessFault);
    expect((fault as HarnessFault).harnessClass).toBe("transport-error");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.deploy);
    expect(f.groupKills[0]).toEqual([FAKE_PID, "SIGTERM"]);
    expect(events).toEqual(["reset", "deploy"]);
  });

  it("a deploy failure with the deadline not passed is the same transport-error (VM_FAULT.deploy)", async () => {
    const ac = new AbortController();
    const { backend, events } = fakeBackend(async () => {
      throw new Error("deploy-to-vm.sh exited 1");
    });
    const fault = await prepare(backend, ac.signal);
    expect((fault as HarnessFault).harnessClass).toBe("transport-error");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.deploy);
    expect(events).toEqual(["reset", "deploy"]);
  });
});
