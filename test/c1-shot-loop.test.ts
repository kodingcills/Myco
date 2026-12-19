import { describe, expect, it } from "vitest";
import {
  runShotLoop,
  runShotLoopUnderLock,
  SHOT_LOOP_COUNT,
  SHOT_LOOP_TRACE_VK,
  type ShotLoopClient,
  type ShotLoopRunSeams,
  shotLoopDeployCommand,
  shotLoopPath,
  shotLoopRunId,
} from "../scripts/c1-shot-loop-core.ts";
import { redactToken } from "../src/integration/session-info-core.ts";
import { VmLockedError } from "../src/integration/vm-lock.ts";
import { AgentOpError } from "../src/win/agent-client.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const OVERFLOW = "ArgumentError: argument 1: OverflowError: int too long to convert";

/** A guest agent: saves a shot unless `failOn` names its number; records every call. */
function fakeAgent(failOn: number[] = [], options: { traceFails?: boolean } = {}) {
  const calls: string[] = [];
  const saved = new Map<string, Buffer>();
  let shot = 0;
  const client: ShotLoopClient = {
    ping: async () => {
      calls.push("ping");
      return { agent_version: "0.1.0", session_id: "s", agent_manifest: "a".repeat(64) } as never;
    },
    keyTrace: async (params) => {
      calls.push(`key_trace:${params.phase}`);
      if (options.traceFails) throw new AgentOpError("OP_FAILED", "key trace hook did not start");
      return {};
    },
    screenshotTo: async (path) => {
      calls.push("screenshot");
      shot += 1;
      if (failOn.includes(shot)) throw new AgentOpError("OP_FAILED", OVERFLOW);
      saved.set(path, PNG);
      return { path, bytes: 4096 };
    },
    readFile: async (path) => {
      calls.push("read_file");
      const data = saved.get(path);
      if (!data) throw new AgentOpError("OP_FAILED", "read_file: no such file");
      return data;
    },
  };
  return { client, calls, saved };
}

describe("c1-shot-loop (#1417 live check)", () => {
  it("passes when all 30 shots save, after a key trace, with PNGs read back", async () => {
    const { client, calls, saved } = fakeAgent();
    const report = await runShotLoop(client, { runId: "shot-loop-20261219000000" });
    expect(report).toMatchObject({
      count: 30,
      ok: 30,
      failed: 0,
      keyTraceRan: true,
      pngReadBack: true,
      pass: true,
      agentManifest: "a".repeat(64),
    });
    expect(SHOT_LOOP_COUNT).toBe(30);
    expect(saved.size).toBe(30);
    // The trace runs first (it loads uiautomation in the agent), and sends no key.
    expect(calls.slice(0, 3)).toEqual(["ping", "key_trace:start", "key_trace:stop"]);
    expect(calls.filter((c) => c === "screenshot")).toHaveLength(30);
  });

  it("fails and names each lost shot with the agent's code and message", async () => {
    const { client } = fakeAgent([3, 17]);
    const report = await runShotLoop(client, { runId: "r" });
    expect(report.pass).toBe(false);
    expect(report.failed).toBe(2);
    expect(report.shots.filter((s) => !s.ok)).toEqual([
      { n: 3, ok: false, code: "OP_FAILED", message: `agent op failed (OP_FAILED): ${OVERFLOW}` },
      { n: 17, ok: false, code: "OP_FAILED", message: `agent op failed (OP_FAILED): ${OVERFLOW}` },
    ]);
  });

  it("fails when the last shot cannot be read back as a PNG", async () => {
    const { client } = fakeAgent([30]);
    const report = await runShotLoop(client, { runId: "r" });
    expect(report.pngReadBack).toBe(false);
    expect(report.pass).toBe(false);
  });

  it("fails when the key trace did not run (the condition the bug needs was not set up)", async () => {
    const { client } = fakeAgent([], { traceFails: true });
    const report = await runShotLoop(client, { runId: "r" });
    expect(report.ok).toBe(30);
    expect(report.keyTraceRan).toBe(false);
    expect(report.pass).toBe(false);
  });

  it("fails an answer without the saved path and size", async () => {
    const { client } = fakeAgent();
    client.screenshotTo = async () => ({ path: "elsewhere.png", bytes: 4096 });
    const report = await runShotLoop(client, { runId: "r", count: 2 });
    expect(report.shots.map((s) => s.code)).toEqual(["BAD_ANSWER", "BAD_ANSWER"]);
    expect(report.pass).toBe(false);
  });

  it("saves under the plan-shots folder with only the characters save_to allows", () => {
    const runId = shotLoopRunId(new Date("2026-12-19T08:09:10.123Z"));
    expect(runId).toBe("shot-loop-20261219080910");
    const path = shotLoopPath(runId, 7);
    expect(path).toBe("C:\\myco\\plan-shots\\shot-loop-20261219080910\\shot-07.png");
    expect(path).toMatch(/^C:\\myco\\plan-shots\\[A-Za-z0-9._\\-]+\.png$/);
    expect(SHOT_LOOP_TRACE_VK).toBe(0x7e);
  });
});

/** #1433 (N5): the script takes the VM lock once and holds it across the deploy and the loop. */
describe("c1-shot-loop under one VM lock (#1433)", () => {
  const TOKEN = "fresh-token-from-the-deploy-0123456789";

  function seams(options: { locked?: boolean; deployFails?: boolean; loopThrows?: boolean } = {}) {
    const steps: string[] = [];
    const said: string[] = [];
    let held = false;
    const run: ShotLoopRunSeams = {
      acquireLock: () => {
        steps.push("lock");
        if (options.locked) throw new VmLockedError("4242 m1-sweep.sh");
        held = true;
        return {
          release: () => {
            steps.push("release");
            held = false;
          },
        };
      },
      deploy: () => {
        steps.push(held ? "deploy (locked)" : "deploy (UNLOCKED)");
        if (options.deployFails) throw new Error("deploy-to-vm: ping failed");
      },
      readToken: () => {
        steps.push(held ? "token (locked)" : "token (UNLOCKED)");
        return TOKEN;
      },
      loop: async (token) => {
        steps.push(held ? "loop (locked)" : "loop (UNLOCKED)");
        if (options.loopThrows) throw new Error(`tunnel refused for ${token}`);
        const { client } = fakeAgent();
        return runShotLoop(client, { runId: "r", count: 2 });
      },
      say: (text) => said.push(text),
    };
    return { run, steps, said };
  }

  it("locks, deploys, reads the fresh token and loops, all under one lock, then releases", async () => {
    const { run, steps, said } = seams();
    expect(await runShotLoopUnderLock(run)).toBe(0);
    expect(steps).toEqual([
      "lock",
      "deploy (locked)",
      "token (locked)",
      "loop (locked)",
      "release",
    ]);
    expect(said.join("\n")).toContain('"pass": true');
  });

  it("refuses with exit 10 and deploys nothing when another driver holds the lock", async () => {
    const { run, steps, said } = seams({ locked: true });
    expect(await runShotLoopUnderLock(run)).toBe(10);
    expect(steps).toEqual(["lock"]);
    expect(said).toEqual(["REFUSED_VM_LOCKED: holder 4242 m1-sweep.sh"]);
  });

  it("stops with exit 4 after a failed deploy, never loops, and releases the lock", async () => {
    const { run, steps, said } = seams({ deployFails: true });
    expect(await runShotLoopUnderLock(run)).toBe(4);
    expect(steps).toEqual(["lock", "deploy (locked)", "release"]);
    expect(said).toEqual(["DEPLOY_FAILED: deploy-to-vm: ping failed"]);
  });

  it("exits 3 when the agent cannot be reached, printing only through say, and releases", async () => {
    const { run, steps, said } = seams({ loopThrows: true });
    // The script's `say` passes every line through `redactToken`.
    run.say = (text) => said.push(redactToken(text, TOKEN));
    expect(await runShotLoopUnderLock(run)).toBe(3);
    expect(steps.at(-1)).toBe("release");
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^tunnel refused for /);
    expect(said.join("\n")).not.toContain(TOKEN);
  });

  it("deploys and loops with no lock to release when an ancestor already holds it, exit 0", async () => {
    // Production's acquireLock is acquireVmLockUnlessOwnedByAncestor: it answers undefined
    // when an ancestor (a sweep driver) holds the VM lock, and the run must go ahead under it.
    const steps: string[] = [];
    const said: string[] = [];
    const run: ShotLoopRunSeams = {
      acquireLock: () => {
        steps.push("lock");
        return undefined;
      },
      deploy: () => {
        steps.push("deploy");
      },
      readToken: () => {
        steps.push("token");
        return TOKEN;
      },
      loop: async () => {
        steps.push("loop");
        return runShotLoop(fakeAgent().client, { runId: "r", count: 2 });
      },
      say: (text) => said.push(text),
    };
    expect(await runShotLoopUnderLock(run)).toBe(0);
    expect(steps).toEqual(["lock", "deploy", "token", "loop"]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('"pass": true');
  });

  it("exits 1 when a shot fails", async () => {
    const { run } = seams();
    run.loop = async () => runShotLoop(fakeAgent([2]).client, { runId: "r", count: 2 });
    expect(await runShotLoopUnderLock(run)).toBe(1);
  });

  it("deploys this checkout's agent in full, writing the token to the file the loop reads", () => {
    expect(shotLoopDeployCommand("/repo", "/home/op/.myco-token")).toEqual({
      file: "bash",
      args: ["/repo/agent/bootstrap/deploy-to-vm.sh", "/repo/agent"],
      env: { MYCO_TOKEN_OUT: "/home/op/.myco-token" },
    });
  });
});
