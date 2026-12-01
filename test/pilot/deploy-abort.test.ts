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
import { EventEmitter, getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { SpawnFn } from "../../src/pilot/claude-cli.ts";
import { HarnessFault } from "../../src/pilot/runner.ts";
import {
  DEPLOY_INTERRUPT_SIGNALS,
  DEPLOY_KILL_GRACE_MS,
  DEPLOY_KILL_WAIT_MS,
  DEPLOY_OK_LINE,
  DEPLOY_SCRIPT,
  type InterruptHost,
  psGroupHasLiveMember,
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

/**
 * A fake `bash deploy-to-vm.sh` with a pid: prints `stdout` and exits `code`, or hangs. Its
 * process group (#966 N3) is alive while it hangs; `group` says which group signal ends it
 * ("TERM": SIGTERM does; "KILL": it ignores SIGTERM, SIGKILL does; "never": nothing does).
 * `log` records group signals, the moment the group is seen gone, and re-raised interrupts.
 */
function fakeDeploy(
  run: { stdout: string; code: number } | "hang",
  group: "TERM" | "KILL" | "never" = "KILL",
) {
  const calls: { args: readonly string[]; detached: boolean | undefined }[] = [];
  const kills: (NodeJS.Signals | number | undefined)[] = [];
  const groupKills: [number, NodeJS.Signals][] = [];
  const log: string[] = [];
  const children: (ChildProcess & EventEmitter)[] = [];
  let alive = run === "hang";
  let seenGone = false;
  const spawn: SpawnFn = (_command, args, options) => {
    calls.push({ args, detached: options.detached });
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    children.push(child);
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
    log.push(`group ${signal}`);
    if ((signal === "SIGTERM" && group === "TERM") || (signal === "SIGKILL" && group !== "never"))
      alive = false;
  };
  const groupAlive = (pgid: number) => {
    expect(pgid).toBe(FAKE_PID);
    if (!alive && !seenGone) {
      seenGone = true;
      log.push("group gone");
    }
    return alive;
  };
  return { spawn, calls, kills, groupKills, killGroup, groupAlive, log, children };
}

/** A fake pilot process for interrupts (#966 N2): listeners per signal, and re-raises. */
function fakeInterrupts(log: string[] = []) {
  const listeners = new Map<NodeJS.Signals, (() => void)[]>();
  const host: InterruptHost = {
    on: (sig, l) => listeners.set(sig, [...(listeners.get(sig) ?? []), l]),
    off: (sig, l) =>
      listeners.set(
        sig,
        (listeners.get(sig) ?? []).filter((x) => x !== l),
      ),
    listenerCount: (sig) => (listeners.get(sig) ?? []).length,
    raise: (sig) => log.push(`raise ${sig}`),
  };
  /** Deliver `sig` to the pilot: every listener runs, as Node does. */
  const send = (sig: NodeJS.Signals) => {
    for (const l of [...(listeners.get(sig) ?? [])]) l();
  };
  return { host, send, log };
}

const MARKED = `==> ping verified:\n\n${DEPLOY_OK_LINE}\n`;

const deployWith = (
  f: ReturnType<typeof fakeDeploy>,
  extra: {
    signal?: AbortSignal;
    timeoutMs?: number;
    killGraceMs?: number;
    killWaitMs?: number;
    interrupts?: InterruptHost;
  } = {},
) =>
  runDeploy({
    repoRoot: ROOT,
    spawn: f.spawn,
    tokenOut: "/h/private/agent-token",
    env: { PATH: "/bin" },
    echo: () => {},
    killGroup: f.killGroup,
    groupAlive: f.groupAlive,
    interrupts: extra.interrupts ?? fakeInterrupts().host,
    timeoutMs: extra.timeoutMs ?? FAR_BOUND_MS,
    killGraceMs: extra.killGraceMs ?? 20,
    killWaitMs: extra.killWaitMs ?? 50,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  });

/** Records "rejected"/"resolved" into `log` when `p` settles; resolves to the rejection or null. */
const settleInto = (p: Promise<void>, log: string[]) =>
  p.then(
    () => {
      log.push("resolved");
      return null;
    },
    (e: unknown) => {
      log.push("rejected");
      return e;
    },
  );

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
    // #966 N3: the group ignored SIGTERM, so it had SIGKILL before the promise rejected.
    expect(f.groupKills).toEqual([
      [FAKE_PID, "SIGTERM"],
      [FAKE_PID, "SIGKILL"],
    ]);
    expect(f.kills).toEqual(["SIGTERM"]);
  });

  it("at the bound: the whole group is killed too (SIGTERM, then SIGKILL)", async () => {
    const f = fakeDeploy("hang");
    await expect(within(deployWith(f, { timeoutMs: 15 }))).rejects.toThrow(/exceeded its bound/);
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
    const p = deployWith(f, { signal: ac.signal });
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(1);
    await expect(p).resolves.toBeUndefined();
    // #966 nit (V10): the listener itself is removed, not only made harmless.
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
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

describe("runDeploy: a stopped deploy settles only once its group is gone, bounded (#966 N3)", () => {
  it("a group that ignores SIGTERM: the abort rejects only after the SIGKILL and the group is gone", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang", "KILL");
    const settled = settleInto(deployWith(f, { signal: ac.signal, killGraceMs: 40 }), f.log);
    setTimeout(() => ac.abort(), 10);
    const error = await within(settled);
    expect(String(error)).toMatch(/killed at the trial deadline/);
    expect(f.log).toEqual(["group SIGTERM", "group SIGKILL", "group gone", "rejected"]);
  });

  it("a group that exits on SIGTERM: rejects once it is gone, well before the grace, and never gets SIGKILL", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang", "TERM");
    const settled = settleInto(deployWith(f, { signal: ac.signal, killGraceMs: 2_000 }), f.log);
    setTimeout(() => ac.abort(), 10);
    await within(settled);
    expect(f.log).toEqual(["group SIGTERM", "group gone", "rejected"]);
    await sleep(60);
    expect(f.groupKills).toEqual([[FAKE_PID, "SIGTERM"]]);
  });

  it("a group that outlives even SIGKILL: the deploy still settles, after the grace plus killWaitMs (bounded)", async () => {
    const f = fakeDeploy("hang", "never");
    const started = Date.now();
    const settled = settleInto(
      deployWith(f, { timeoutMs: 10, killGraceMs: 60, killWaitMs: 120 }),
      f.log,
    );
    const error = await within(settled, 1_000);
    const elapsed = Date.now() - started;
    expect(String(error)).toMatch(/exceeded its bound/);
    expect(f.log).toEqual(["group SIGTERM", "group SIGKILL", "rejected"]);
    // 10 ms bound + 60 ms grace + 120 ms wait; timers may fire a little early.
    expect(elapsed).toBeGreaterThanOrEqual(170);
  });

  it("the bound waits for the group the same way", async () => {
    const f = fakeDeploy("hang", "KILL");
    const settled = settleInto(deployWith(f, { timeoutMs: 10 }), f.log);
    await within(settled);
    expect(f.log).toEqual(["group SIGTERM", "group SIGKILL", "group gone", "rejected"]);
  });

  it("the default wait after SIGKILL is 1 s", () => {
    expect(DEPLOY_KILL_WAIT_MS).toBe(1_000);
  });

  it("a child error or close after the stop began settles nothing early: the deploy still rejects only once the group is gone", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang", "KILL");
    const settled = settleInto(deployWith(f, { signal: ac.signal, killGraceMs: 60 }), f.log);
    setTimeout(() => ac.abort(), 10);
    setTimeout(() => {
      f.log.push("child error");
      f.children[0]?.emit("error", new Error("spawn EPIPE"));
      f.log.push("child close");
      f.children[0]?.emit("close", null);
    }, 25);
    const error = await within(settled);
    expect(String(error)).toMatch(/killed at the trial deadline/);
    expect(f.log).toEqual([
      "group SIGTERM",
      "child error",
      "child close",
      "group SIGKILL",
      "group gone",
      "rejected",
    ]);
  });
});

describe("psGroupHasLiveMember: a group left with only zombies is gone (#966 N3)", () => {
  const table = [" 4242 Ss", " 4242 Z", "  77 R+", " 5000 Z+", " 5000 Z", "42420 S", ""].join("\n");

  it("a group with a live member (any state but Z) is alive", () => {
    expect(psGroupHasLiveMember(table, 4242)).toBe(true);
    expect(psGroupHasLiveMember(table, 77)).toBe(true);
  });

  it("a group whose only members are zombies is gone", () => {
    expect(psGroupHasLiveMember(table, 5000)).toBe(false);
    expect(psGroupHasLiveMember(" 4242 Z\n 4242 Zs\n", 4242)).toBe(false);
  });

  it("a group with no row is gone, and only the exact group id matches", () => {
    expect(psGroupHasLiveMember(table, 9999)).toBe(false);
    expect(psGroupHasLiveMember(" 42420 S\n 424 S\n", 4242)).toBe(false);
    expect(psGroupHasLiveMember("", 4242)).toBe(false);
  });

  it("the default group probe reads ps through this parser (the wiring)", () => {
    const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
    const probe = src.slice(src.indexOf("function processGroupAlive("));
    expect(probe).toMatch(
      /execFileSync\("ps", \["-A", "-o", "pgid=,stat="\][^;]*;\s*return psGroupHasLiveMember\(table, pgid\);/,
    );
  });
});

describe("runDeploy: an interrupt of the pilot reaches the deploy's group (#966 N2)", () => {
  it("the interrupt signals are the terminal's: SIGINT, SIGQUIT and SIGHUP", () => {
    expect([...DEPLOY_INTERRUPT_SIGNALS]).toEqual(["SIGINT", "SIGQUIT", "SIGHUP"]);
  });

  for (const sig of DEPLOY_INTERRUPT_SIGNALS)
    it(`${sig} during a deploy: forwarded to the group, the deploy stopped, and once the group is gone ${sig} is re-raised on the pilot`, async () => {
      const f = fakeDeploy("hang", "KILL");
      const pilot = fakeInterrupts(f.log);
      const settled = settleInto(deployWith(f, { interrupts: pilot.host }), f.log);
      setTimeout(() => pilot.send(sig), 10);
      const error = await within(settled);
      expect(String(error)).toMatch(new RegExp(`was interrupted \\(${sig}\\)`));
      // The re-raise comes before any handler of the rejection runs, so the pilot ends on the
      // interrupt instead of treating the stopped deploy as a fault to re-run.
      expect(f.log).toEqual([
        `group ${sig}`,
        "group SIGTERM",
        "group SIGKILL",
        "group gone",
        `raise ${sig}`,
        "rejected",
      ]);
      expect(f.kills).toEqual(["SIGTERM"]);
    });

  it("another listener handles the interrupt: it is still forwarded, but not re-raised", async () => {
    const f = fakeDeploy("hang", "TERM");
    const pilot = fakeInterrupts(f.log);
    const other = () => {};
    pilot.host.on("SIGINT", other);
    const settled = settleInto(deployWith(f, { interrupts: pilot.host }), f.log);
    setTimeout(() => pilot.send("SIGINT"), 10);
    await within(settled);
    expect(f.log).toEqual(["group SIGINT", "group SIGTERM", "group gone", "rejected"]);
    expect(pilot.host.listenerCount("SIGINT")).toBe(1);
  });

  it("listens only while the deploy runs: none before, one per signal during, none after success or failure", async () => {
    const pilot = fakeInterrupts();
    const counts = () => DEPLOY_INTERRUPT_SIGNALS.map((s) => pilot.host.listenerCount(s));
    expect(counts()).toEqual([0, 0, 0]);
    const ok = deployWith(fakeDeploy({ stdout: MARKED, code: 0 }), { interrupts: pilot.host });
    expect(counts()).toEqual([1, 1, 1]);
    await ok;
    expect(counts()).toEqual([0, 0, 0]);
    const bad = deployWith(fakeDeploy({ stdout: "", code: 1 }), { interrupts: pilot.host });
    expect(counts()).toEqual([1, 1, 1]);
    await expect(bad).rejects.toThrow(/exited 1$/);
    expect(counts()).toEqual([0, 0, 0]);
  });

  it("an interrupt after the deploy finished reaches nothing", async () => {
    const f = fakeDeploy({ stdout: MARKED, code: 0 });
    const pilot = fakeInterrupts(f.log);
    await expect(deployWith(f, { interrupts: pilot.host })).resolves.toBeUndefined();
    pilot.send("SIGINT");
    await sleep(20);
    expect(f.log).toEqual([]);
  });

  for (const sig of DEPLOY_INTERRUPT_SIGNALS)
    it(`#1041 B1: ${sig} while an aborted deploy is stopping: not forwarded again, but re-raised on the pilot once the group is gone`, async () => {
      const ac = new AbortController();
      const f = fakeDeploy("hang", "KILL");
      const pilot = fakeInterrupts(f.log);
      const settled = settleInto(
        deployWith(f, { signal: ac.signal, interrupts: pilot.host, killGraceMs: 60 }),
        f.log,
      );
      setTimeout(() => ac.abort(), 10);
      setTimeout(() => {
        f.log.push(`send ${sig}`);
        pilot.send(sig);
      }, 30);
      const error = await within(settled);
      expect(String(error)).toMatch(/killed at the trial deadline/);
      expect(f.log).toEqual([
        "group SIGTERM",
        `send ${sig}`,
        "group SIGKILL",
        "group gone",
        `raise ${sig}`,
        "rejected",
      ]);
    });

  it("#1041 B1: an interrupt while the deploy is stopping at the bound (60 s in production) is re-raised too", async () => {
    const f = fakeDeploy("hang", "KILL");
    const pilot = fakeInterrupts(f.log);
    const settled = settleInto(
      deployWith(f, { timeoutMs: 10, interrupts: pilot.host, killGraceMs: 60 }),
      f.log,
    );
    setTimeout(() => {
      f.log.push("send SIGHUP");
      pilot.send("SIGHUP");
    }, 30);
    const error = await within(settled);
    expect(String(error)).toMatch(/exceeded its bound/);
    expect(f.log).toEqual([
      "group SIGTERM",
      "send SIGHUP",
      "group SIGKILL",
      "group gone",
      "raise SIGHUP",
      "rejected",
    ]);
  });

  it("#1041 B1: an interrupt during the stop that another listener handles is not re-raised", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang", "KILL");
    const pilot = fakeInterrupts(f.log);
    pilot.host.on("SIGINT", () => {});
    const settled = settleInto(
      deployWith(f, { signal: ac.signal, interrupts: pilot.host, killGraceMs: 60 }),
      f.log,
    );
    setTimeout(() => ac.abort(), 10);
    setTimeout(() => pilot.send("SIGINT"), 30);
    await within(settled);
    expect(f.log).toEqual(["group SIGTERM", "group SIGKILL", "group gone", "rejected"]);
  });

  it("#1041 B1: several interrupts during the deploy and its stop: the first is forwarded once and re-raised once", async () => {
    const f = fakeDeploy("hang", "KILL");
    const pilot = fakeInterrupts(f.log);
    const settled = settleInto(deployWith(f, { interrupts: pilot.host, killGraceMs: 60 }), f.log);
    setTimeout(() => pilot.send("SIGINT"), 10);
    setTimeout(() => pilot.send("SIGHUP"), 25);
    setTimeout(() => pilot.send("SIGQUIT"), 40);
    const error = await within(settled);
    expect(String(error)).toMatch(/was interrupted \(SIGINT\)/);
    expect(f.log).toEqual([
      "group SIGINT",
      "group SIGTERM",
      "group SIGKILL",
      "group gone",
      "raise SIGINT",
      "rejected",
    ]);
  });

  it("by default the pilot process itself is listened to, only while the deploy runs", async () => {
    const before = DEPLOY_INTERRUPT_SIGNALS.map((s) => process.listenerCount(s));
    const f = fakeDeploy({ stdout: MARKED, code: 0 });
    const p = runDeploy({
      repoRoot: ROOT,
      spawn: f.spawn,
      tokenOut: "/h/private/agent-token",
      env: { PATH: "/bin" },
      echo: () => {},
      killGroup: f.killGroup,
      groupAlive: f.groupAlive,
      timeoutMs: FAR_BOUND_MS,
    });
    expect(DEPLOY_INTERRUPT_SIGNALS.map((s) => process.listenerCount(s))).toEqual(
      before.map((n) => n + 1),
    );
    await expect(p).resolves.toBeUndefined();
    expect(DEPLOY_INTERRUPT_SIGNALS.map((s) => process.listenerCount(s))).toEqual(before);
  });

  it("the default re-raise delivers the signal to the pilot's own pid (the wiring)", () => {
    const src = readFileSync(join(ROOT, "src", "pilot", "vm-capture.ts"), "utf8");
    const host = src.slice(src.indexOf("const processInterrupts: InterruptHost = {"));
    expect(host).toMatch(/raise: \(signal\) => \{\s*process\.kill\(process\.pid, signal\);\s*\}/);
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

  it("#966 N3: a grandchild that ignores SIGTERM is already dead when the abort rejects", async () => {
    // As above, but the grandchild ignores SIGTERM (as a stuck ssh might), so only the
    // SIGKILL after the grace ends it; the deploy must not settle before that.
    const repo = tmp("myco-deploy-abort-");
    const script = join(repo, ...DEPLOY_SCRIPT);
    mkdirSync(join(repo, ...DEPLOY_SCRIPT.slice(0, -1)), { recursive: true });
    const pidFile = join(repo, "grandchild.pid");
    writeFileSync(script, '(trap \'\' TERM; exec sleep 30) &\necho "$!" > "$PID_FILE"\nwait\n');
    chmodSync(script, 0o755);
    const ac = new AbortController();
    const graceMs = 300;
    const p = runDeploy({
      repoRoot: repo,
      spawn: nodeSpawn as unknown as SpawnFn,
      tokenOut: join(repo, "token"),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PID_FILE: pidFile },
      echo: () => {},
      signal: ac.signal,
      timeoutMs: FAR_BOUND_MS,
      killGraceMs: graceMs,
    });
    let pid = 0;
    let aliveAtSettle: boolean | undefined;
    const settled = p.then(
      () => null,
      (e: unknown) => {
        aliveAtSettle = pid > 0 && alive(pid);
        return e;
      },
    );
    for (let i = 0; i < 100 && pid === 0; i++) {
      if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8").trim()) || 0;
      if (pid === 0) await sleep(20);
    }
    expect(pid).toBeGreaterThan(0);
    leftovers.push(pid);
    await sleep(50); // let the subshell install its trap before the abort
    expect(alive(pid)).toBe(true);
    const abortedAt = Date.now();
    ac.abort();
    const error = await within(settled, graceMs + DEPLOY_KILL_WAIT_MS + 1_500);
    expect(String(error)).toMatch(/killed at the trial deadline/);
    // It survived SIGTERM, so the deploy waited out the grace, and it was dead at the reject.
    expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(graceMs - 20);
    expect(aliveAtSettle).toBe(false);
  });
});

/**
 * #966 N2 / #1041 B1 over real processes: a stand-in pilot (`deploy-interrupt-child.ts`) runs
 * the real `runDeploy` with every default on a local stand-in deploy, and the test signals the
 * pilot's pid only. The stand-in's leader logs the interrupts that reach it; its group ignores
 * SIGTERM, so a stop waits out the grace.
 */
describe("runDeploy over real processes: an interrupt of the pilot is never swallowed (#966 N2, #1041 B1)", () => {
  const CHILD = join(ROOT, "test", "pilot", "deploy-interrupt-child.ts");
  const GRACE_MS = 800;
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

  /** Start the stand-in pilot; resolves its outcome once it exits. */
  function startPilot(mode: "run" | "abort" | "bound", stopAtMs: number) {
    const repo = tmp("myco-deploy-interrupt-");
    const script = join(repo, ...DEPLOY_SCRIPT);
    mkdirSync(join(repo, ...DEPLOY_SCRIPT.slice(0, -1)), { recursive: true });
    const pidFile = join(repo, "grandchild.pid");
    const sigLog = join(repo, "signals.log");
    writeFileSync(
      script,
      [
        `trap 'echo SIGINT >> "${sigLog}"' INT`,
        `trap 'echo SIGQUIT >> "${sigLog}"' QUIT`,
        `trap 'echo SIGHUP >> "${sigLog}"' HUP`,
        // The whole group ignores SIGTERM (as a stuck ssh might), so the leader lives until the
        // SIGKILL after the grace and surely runs the forwarded interrupt's trap first.
        "trap '' TERM",
        "sleep 30 &",
        `echo "$!" > "${pidFile}"`,
        'while kill -0 "$!" 2>/dev/null; do wait; done',
        "",
      ].join("\n"),
    );
    chmodSync(script, 0o755);
    const pilot = nodeSpawn(
      process.execPath,
      ["--import", "tsx", CHILD, repo, mode, String(stopAtMs), String(GRACE_MS)],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    if (pilot.pid !== undefined) leftovers.push(pilot.pid);
    let stdout = "";
    pilot.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    pilot.stderr?.resume();
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      pilot.on("exit", (code, signal) => r({ code, signal })),
    );
    const grandchild = async (): Promise<number> => {
      for (let i = 0; i < 250; i++) {
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8").trim()) || 0;
          if (pid > 0) {
            leftovers.push(pid);
            return pid;
          }
        }
        await sleep(20);
      }
      throw new Error("the stand-in deploy never started");
    };
    const printed = async (line: string): Promise<void> => {
      for (let i = 0; i < 250; i++) {
        if (stdout.split("\n").includes(line)) return;
        await sleep(20);
      }
      throw new Error(`the pilot never printed ${line}`);
    };
    const signals = () => (existsSync(sigLog) ? readFileSync(sigLog, "utf8").split("\n") : []);
    return { pilot, exited, grandchild, printed, signals, stdout: () => stdout };
  }

  for (const sig of ["SIGINT", "SIGHUP"] as const)
    it(`${sig} while the deploy runs: it reaches the deploy's group, the group is gone, and the pilot dies of ${sig}`, async () => {
      const p = startPilot("run", 0);
      const pid = await p.grandchild();
      await sleep(100); // let the stand-in install its traps
      p.pilot.kill(sig);
      const end = await within(p.exited, GRACE_MS + DEPLOY_KILL_WAIT_MS + 4_000);
      expect(end.signal).toBe(sig);
      expect(p.stdout()).not.toMatch(/ALIVE/);
      expect(p.signals()).toContain(sig);
      expect(alive(pid)).toBe(false);
    }, 15_000);

  for (const [mode, sig] of [
    ["abort", "SIGINT"],
    ["abort", "SIGHUP"],
    ["bound", "SIGINT"],
  ] as const)
    it(`#1041 B1: ${sig} while the deploy is stopping after the ${mode === "bound" ? "bound (60 s in production)" : "abort"}: the pilot still dies of ${sig} once the group is gone, never re-running in place`, async () => {
      const p = startPilot(mode, 300);
      const pid = await p.grandchild();
      await p.printed("STOPPING");
      await sleep(100); // well inside the grace: the group is still being stopped
      expect(alive(pid)).toBe(true);
      p.pilot.kill(sig);
      const end = await within(p.exited, GRACE_MS + DEPLOY_KILL_WAIT_MS + 4_000);
      expect(end.signal).toBe(sig);
      expect(p.stdout()).not.toMatch(/ALIVE/);
      expect(alive(pid)).toBe(false);
    }, 15_000);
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

  it("#966 N3: the step's fault comes only after the deploy's group is gone, so a re-run's reset cannot overlap it", async () => {
    const ac = new AbortController();
    const f = fakeDeploy("hang", "KILL");
    const { backend, events } = fakeBackend((signal) => {
      setTimeout(() => ac.abort(), 10);
      return deployWith(f, { ...(signal === undefined ? {} : { signal }), killGraceMs: 40 });
    });
    const fault = await prepare(backend, ac.signal);
    expect((fault as HarnessFault).harnessClass).toBe("transport-error");
    expect((fault as HarnessFault).message).toBe(VM_FAULT.deploy);
    expect(f.log).toEqual(["group SIGTERM", "group SIGKILL", "group gone"]);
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
