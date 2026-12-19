import { describe, expect, it } from "vitest";
import {
  runShotLoop,
  SHOT_LOOP_COUNT,
  SHOT_LOOP_TRACE_VK,
  type ShotLoopClient,
  shotLoopPath,
  shotLoopRunId,
} from "../scripts/c1-shot-loop-core.ts";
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
