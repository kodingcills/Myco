import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeGroupCount,
  isGroupAlive,
  reapAllGroups,
  spawnInGroup,
  withTmpdirEnv,
} from "./helpers/spawn-group.ts";
import { tempDir } from "./helpers/tmp.ts";

/**
 * Tests for the shared process-group spawn helper (`test/helpers/spawn-group.ts`, #1225).
 *
 * Covers:
 * - spawning in an isolated process group (`pgid === pid != test pgid`),
 * - passing `TMPDIR` through even when callers build scrubbed envs (while preserving explicit TMPDIR),
 * - bounded wait for group leadership before signaling (and failing closed on timeout),
 * - never signaling `-pid` after the child and group have been reaped,
 * - signaling the group BEFORE waiting to reap (killing leader + descendants),
 * - bounded reap wait with optional SIGTERM -> SIGKILL escalation and timeout refusal,
 * - killing all four required mutant classes:
 *   1. group not awaited before signal,
 *   2. child reaped before the group signal,
 *   3. TMPDIR not passed,
 *   4. bounded wait made unbounded or removed (both leader wait and reap wait).
 */

function pgidOf(pid: number): number | null {
  const r = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(async () => {
  await reapAllGroups({ timeoutMs: 5_000 });
  expect(activeGroupCount()).toBe(0);
});

describe("test/helpers/spawn-group.ts", () => {
  describe("TMPDIR propagation (kills mutant: TMPDIR not passed)", () => {
    it("withTmpdirEnv injects fallback TMPDIR when caller passes a scrubbed env without TMPDIR", () => {
      const scrubbed = { PATH: "/usr/bin:/bin", CUSTOM: "1" };
      const merged = withTmpdirEnv(scrubbed, () => "/sandbox/tmp");
      expect(merged).toEqual({ PATH: "/usr/bin:/bin", CUSTOM: "1", TMPDIR: "/sandbox/tmp" });
      // Never mutates the caller's object.
      expect("TMPDIR" in scrubbed).toBe(false);
    });

    it("withTmpdirEnv preserves an explicit non-empty TMPDIR", () => {
      const env = { PATH: "/usr/bin:/bin", TMPDIR: "/explicit/short" };
      const merged = withTmpdirEnv(env, () => "/sandbox/tmp");
      expect(merged.TMPDIR).toBe("/explicit/short");
    });

    it("real child spawned with a scrubbed env without TMPDIR receives the active sandbox TMPDIR", async () => {
      const expectedTmp = process.env.TMPDIR || tmpdir();
      const handle = spawnInGroup(
        process.execPath,
        ["-e", 'process.stdout.write(process.env.TMPDIR ?? "")'],
        {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      handle.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      const status = await handle.closed;
      expect(status.code).toBe(0);
      expect(stdout).toBe(expectedTmp);
      await handle.reap();
    });

    it("real child spawned with an explicit TMPDIR keeps that explicit TMPDIR", async () => {
      const customTmp = tempDir("myco-spawn-group-explicit-tmp-");
      const handle = spawnInGroup(
        process.execPath,
        ["-e", 'process.stdout.write(process.env.TMPDIR ?? "")'],
        {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: customTmp },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      handle.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      const status = await handle.closed;
      expect(status.code).toBe(0);
      expect(stdout).toBe(customTmp);
      await handle.reap();
    });
  });

  describe("process-group isolation and leader wait (kills mutant: group not awaited before signal)", () => {
    it("spawns the child as leader of its own process group distinct from the test runner", async () => {
      const handle = spawnInGroup("sleep", ["30"], { stdio: "ignore" });
      expect(handle.pid).toBeDefined();
      const pid = handle.pid as number;
      const confirmed = await handle.waitForGroupLeader({ timeoutMs: 5_000 });
      expect(confirmed).toBe(true);
      expect(handle.isGroupLeaderConfirmed).toBe(true);
      expect(isGroupAlive(pid)).toBe(true);
      expect(pgidOf(pid)).toBe(pid);
      expect(pgidOf(pid)).not.toBe(pgidOf(process.pid));

      await handle.reap();
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
    });

    it("signalGroup waits until group leadership is observed before calling kill(-pid, signal)", async () => {
      const events: string[] = [];
      let checks = 0;
      let realPid = 0;

      const handle = spawnInGroup("sleep", ["30"], {
        stdio: "ignore",
        track: false,
        leaderPollMs: 5,
        ops: {
          groupAlive: (pgid) => {
            checks += 1;
            const ready = checks >= 4 && isGroupAlive(pgid);
            events.push(`groupAlive:${checks}:${ready}`);
            return ready;
          },
          kill: (target, signal) => {
            events.push(`kill:${target}:${String(signal)}`);
            if (checks < 4) {
              const err: NodeJS.ErrnoException = new Error("ESRCH: child not yet group leader");
              err.code = "ESRCH";
              throw err;
            }
            process.kill(target, signal);
          },
        },
      });
      realPid = handle.pid as number;

      try {
        const res = await handle.signalGroup("SIGTERM", {
          waitTimeoutMs: 2_000,
          pollIntervalMs: 5,
        });
        expect(res).toEqual({ sent: true });
        expect(checks).toBeGreaterThanOrEqual(4);
        const killIdx = events.findIndex((e) => e.startsWith("kill:"));
        const readyIdx = events.findIndex((e) => e.endsWith(":true"));
        expect(readyIdx).toBeGreaterThanOrEqual(0);
        expect(killIdx).toBeGreaterThan(readyIdx);
        expect(events[killIdx]).toBe(`kill:-${realPid}:SIGTERM`);

        await handle.exited;
      } finally {
        try {
          process.kill(-realPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    });

    it("waitForGroupLeader returns false promptly when a fast child exits before leading", async () => {
      const handle = spawnInGroup("true", [], {
        stdio: "ignore",
        ops: {
          // Simulate never having observed the group before the fast child exited.
          groupAlive: () => false,
        },
      });
      await handle.exited;
      const t0 = Date.now();
      const ready = await handle.waitForGroupLeader({ timeoutMs: 5_000, pollIntervalMs: 5 });
      expect(ready).toBe(false);
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(handle.isReaped).toBe(true);
    });
  });

  describe("signal-before-reap ordering (kills mutant: child reaped before the group signal)", () => {
    it("signalGroup refuses to signal -pid after the child and group have been reaped", async () => {
      const kills: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
      const handle = spawnInGroup("sleep", ["30"], {
        stdio: "ignore",
        ops: {
          kill: (target, signal) => {
            kills.push({ target, signal });
            process.kill(target, signal);
          },
        },
      });

      await handle.reap();
      expect(handle.isReaped).toBe(true);
      const killsBefore = kills.length;

      const res = await handle.signalGroup("SIGTERM");
      expect(res).toEqual({ sent: false, reason: "already-reaped" });
      expect(kills.length).toBe(killsBefore);
    });

    it("signalGroup refuses to signal -pid after a child exited naturally and its group is empty", async () => {
      const kills: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
      const handle = spawnInGroup("true", [], {
        stdio: "ignore",
        ops: {
          kill: (target, signal) => {
            kills.push({ target, signal });
            process.kill(target, signal);
          },
        },
      });

      await handle.exited;
      // Wait for kernel to clear the group after exit.
      const pid = handle.pid as number;
      const deadline = Date.now() + 2_000;
      while (isGroupAlive(pid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }

      const res = await handle.signalGroup("SIGTERM");
      expect(res).toEqual({ sent: false, reason: "already-reaped" });
      expect(kills).toEqual([]);
      expect(handle.isReaped).toBe(true);
    });

    it("reap sends the group signal BEFORE waiting to reap, delivering SIGTERM to the group and killing descendants", async () => {
      const dir = tempDir("myco-spawn-group-order-");
      const readyFile = join(dir, "ready");
      const gotTermFile = join(dir, "got-term");
      const grandchildPidFile = join(dir, "grandchild.pid");
      const order: string[] = [];

      const script = [
        "sleep 60 &",
        'echo $! > "$1"',
        "trap 'touch \"$2\"; exit 0' TERM",
        'touch "$3"',
        "wait",
      ].join("\n");

      const handle = spawnInGroup(
        "bash",
        ["-c", script, "bash", grandchildPidFile, gotTermFile, readyFile],
        {
          stdio: "ignore",
          ops: {
            kill: (target, signal) => {
              order.push(`kill:${target}:${String(signal)}:exited=${String(handle.hasExited)}`);
              process.kill(target, signal);
            },
          },
        },
      );
      const pid = handle.pid as number;

      await waitForFile(readyFile);
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(pidAlive(grandchildPid)).toBe(true);

      // SIGTERM reaches bash (writing got-term) and its grandchild sleep 60 in the same group.
      const status = await handle.reap({
        signal: "SIGTERM",
        escalateAfterMs: 2_000,
        timeoutMs: 5_000,
        pollIntervalMs: 15,
      });

      expect(status.code).toBe(0);
      expect(existsSync(gotTermFile)).toBe(true);
      expect(order[0]).toBe(`kill:-${pid}:SIGTERM:exited=false`);
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
      expect(pidAlive(grandchildPid)).toBe(false);
    });

    it("reap still kills a surviving grandchild in the group after the leader itself has exited", async () => {
      const dir = tempDir("myco-spawn-group-orphan-");
      const grandchildPidFile = join(dir, "gc.pid");
      const handle = spawnInGroup(
        "bash",
        ["-c", 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! > "$1"', "bash", grandchildPidFile],
        { stdio: "ignore" },
      );
      const pid = handle.pid as number;
      await handle.exited;
      await waitForFile(grandchildPidFile);
      const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(pidAlive(gcPid)).toBe(true);
      expect(isGroupAlive(pid)).toBe(true);

      await handle.reap({ timeoutMs: 5_000 });
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
      expect(pidAlive(gcPid)).toBe(false);
    });
  });

  describe("bounded waits (kills mutants: bounded wait made unbounded or removed)", () => {
    it("waitForGroupLeader fails closed when the bound expires while child never leads its group", async () => {
      let fakeNow = 1_000;
      let sleeps = 0;
      const handle = spawnInGroup("sleep", ["30"], {
        stdio: "ignore",
        track: false,
        ops: {
          groupAlive: () => false,
          now: () => fakeNow,
          sleep: async (ms) => {
            sleeps += 1;
            if (sleeps > 50) throw new Error("UNBOUNDED_LEADER_WAIT");
            fakeNow += ms;
          },
        },
      });
      const pid = handle.pid as number;

      try {
        await expect(
          handle.waitForGroupLeader({ timeoutMs: 100, pollIntervalMs: 25 }),
        ).rejects.toThrow(
          /Timed out after 100 ms waiting for child pid \d+ to lead its process group/,
        );
        expect(sleeps).toBe(4);
      } finally {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
        await handle.exited;
      }
    });

    it("reap waits until a slow-exiting child and group actually drain (kills mutant: reap wait removed)", async () => {
      const dir = tempDir("myco-spawn-group-slow-exit-");
      const readyFile = join(dir, "ready");
      const doneFile = join(dir, "done");
      // Traps SIGTERM, sleeps 120 ms, writes doneFile, then exits.
      const script = `trap 'sleep 0.12; touch "$2"; exit 0' TERM; touch "$1"; while true; do sleep 0.05; done`;
      const handle = spawnInGroup("bash", ["-c", script, "bash", readyFile, doneFile], {
        stdio: "ignore",
      });
      const pid = handle.pid as number;
      await waitForFile(readyFile);

      const t0 = Date.now();
      const status = await handle.reap({
        signal: "SIGTERM",
        timeoutMs: 5_000,
        pollIntervalMs: 15,
      });
      const elapsed = Date.now() - t0;

      expect(status.code).toBe(0);
      expect(existsSync(doneFile)).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(80);
      expect(handle.hasExited).toBe(true);
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
    });

    it("reap fails closed when the group refuses to exit within timeoutMs (kills mutant: reap bound removed)", async () => {
      const dir = tempDir("myco-spawn-group-stuck-");
      const readyFile = join(dir, "ready");
      // Ignores SIGTERM completely so reap({ signal: "SIGTERM", timeoutMs: 120 }) must hit the bound.
      const script = `trap '' TERM; touch "$1"; sleep 60`;
      const handle = spawnInGroup("bash", ["-c", script, "bash", readyFile], {
        stdio: "ignore",
        track: false,
      });
      await waitForFile(readyFile);

      try {
        const t0 = Date.now();
        await expect(
          Promise.race([
            handle.reap({ signal: "SIGTERM", timeoutMs: 120, pollIntervalMs: 20 }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("OUTER_UNBOUNDED_REAP")), 2_000),
            ),
          ]),
        ).rejects.toThrow(/Timed out after 120 ms reaping process group \d+/);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
        expect(handle.isReaped).toBe(false);
      } finally {
        await handle.reap({ signal: "SIGKILL", timeoutMs: 5_000 });
      }
    });

    it("reap bound terminates with deterministic fake clock (fast kill of unbounded reap mutant)", async () => {
      let fakeNow = 5_000;
      let sleeps = 0;
      const handle = spawnInGroup("sleep", ["30"], {
        stdio: "ignore",
        track: false,
        ops: {
          groupAlive: () => true,
          kill: () => {
            // Swallow kill so group remains alive.
          },
          now: () => fakeNow,
          sleep: async (ms) => {
            sleeps += 1;
            if (sleeps > 50) throw new Error("UNBOUNDED_REAP_WAIT");
            fakeNow += ms;
          },
        },
      });
      const pid = handle.pid as number;

      try {
        await expect(
          handle.reap({ signal: "SIGTERM", timeoutMs: 100, pollIntervalMs: 25 }),
        ).rejects.toThrow(/Timed out after 100 ms reaping process group \d+/);
        expect(sleeps).toBe(4);
      } finally {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
        await handle.exited;
      }
    });

    it("reap escalates SIGTERM to SIGKILL after escalateAfterMs for a SIGTERM-ignoring process", async () => {
      const dir = tempDir("myco-spawn-group-escalate-");
      const readyFile = join(dir, "ready");
      const handle = spawnInGroup(
        "bash",
        ["-c", `trap '' TERM; touch "$1"; sleep 60`, "bash", readyFile],
        {
          stdio: "ignore",
        },
      );
      const pid = handle.pid as number;
      await waitForFile(readyFile);

      const status = await handle.reap({
        signal: "SIGTERM",
        escalateAfterMs: 100,
        timeoutMs: 5_000,
        pollIntervalMs: 20,
      });
      expect(status.signal).toBe("SIGKILL");
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
    });

    it("reapAllGroups reaps multiple tracked groups cleanly and empties activeGroupCount", async () => {
      const a = spawnInGroup("sleep", ["30"], { stdio: "ignore" });
      const b = spawnInGroup("sleep", ["30"], { stdio: "ignore" });
      expect(activeGroupCount()).toBe(2);
      await reapAllGroups({ timeoutMs: 5_000 });
      expect(activeGroupCount()).toBe(0);
      expect(isGroupAlive(a.pid as number)).toBe(false);
      expect(isGroupAlive(b.pid as number)).toBe(false);
    });

    it("reap tolerates transient macOS EPERM when re-signaling SIGKILL to a dying process group", async () => {
      let killCalls = 0;
      const handle = spawnInGroup("sleep", ["30"], {
        stdio: "ignore",
        ops: {
          kill: (target, signal) => {
            killCalls += 1;
            if (killCalls === 1) {
              const err: NodeJS.ErrnoException = new Error("kill EPERM");
              err.code = "EPERM";
              throw err;
            }
            process.kill(target, signal);
          },
        },
      });
      const pid = handle.pid as number;

      await handle.reap({ signal: "SIGKILL", timeoutMs: 5_000, pollIntervalMs: 10 });
      expect(killCalls).toBeGreaterThanOrEqual(2);
      expect(handle.isReaped).toBe(true);
      expect(isGroupAlive(pid)).toBe(false);
    });

    it("rejects non-positive or non-finite timeout bounds", () => {
      expect(() => spawnInGroup("true", [], { groupWaitTimeoutMs: 0 })).toThrow(RangeError);
      expect(() =>
        spawnInGroup("true", [], { groupWaitTimeoutMs: Number.POSITIVE_INFINITY }),
      ).toThrow(RangeError);
      const marker = join(tempDir("myco-spawn-group-range-"), "ok");
      writeFileSync(marker, "1");
      expect(existsSync(marker)).toBe(true);
    });
  });
});
