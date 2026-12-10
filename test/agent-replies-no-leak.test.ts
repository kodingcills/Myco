import { PassThrough, type Readable, type Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import type { Gate } from "../src/gate/gate.ts";
import { GATE_TOOL, serveStdio } from "../src/gate/mcp-server.ts";
import { HANDOFF_REQUEST_TOOL, serveHandoffStdio } from "../src/handoff/agent-server.ts";
import type { AgentHandoffChannel } from "../src/handoff/broker.ts";
import { SKILLS_TOOL, serveSkillsStdio } from "../src/skills/mcp-server.ts";
import type { SkillStore } from "../src/skills/store.ts";
import { STATE_TOOLS } from "../src/state/api.ts";
import { type StateService, serveStateStdio } from "../src/state/server.ts";

// CLAUDE.md §6: agent-facing replies are codes only, and fail closed. Each TypeScript
// MCP server the agent talks to is driven over its stdio entry point with hostile input
// that carries a marker: unknown methods and tools, unknown argument keys and values,
// broken JSON, and a backend that throws with the marker and a host path in its message.
// No reply may carry the marker or the path back to the agent.
//
// Not covered here: the Rust actuator (runtime/crates/myco-rt-mcp), which echoes agent
// input and backend error text today (a known violation, listed in docs/agent-text-audit.md),
// and the HCU actuator (src/pilot/hcu-actuator.ts), which needs a live desktop backend.

const MARK = "zzmarkerzz";
const HOST_PATH = "/home/zzmarkerzz-user/secret.key";
const THROWN = `${MARK} backend failed at ${HOST_PATH}`;

function boom(): never {
  throw new Error(THROWN);
}

async function serve(
  start: (input: Readable, output: Writable) => Promise<void>,
  lines: readonly string[],
): Promise<string[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));
  const done = start(input, output);
  for (const l of lines) input.write(`${l}\n`);
  input.end();
  await done;
  return chunks
    .join("")
    .split("\n")
    .filter((l) => l.length > 0);
}

function hostileLines(tool: string, validArgs: Record<string, unknown>): string[] {
  const call = (id: number, name: string, args: unknown) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
  return [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: `${MARK}/resolve` }),
    call(2, `${MARK}_tool`, {}),
    call(3, tool, { [`${MARK}_key`]: `${MARK} value` }),
    call(4, tool, MARK),
    call(5, tool, [MARK]),
    `{"jsonrpc":"2.0","id":6,"method":"${MARK}`,
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: MARK, params: { [MARK]: MARK } }),
    // A well-formed call, so the backend runs (and throws, for the throwing backends).
    call(8, tool, validArgs),
  ];
}

function expectNoLeak(replies: readonly string[]): void {
  // Every hostile line carries an id (or is unparseable), so each gets exactly one reply.
  expect(replies).toHaveLength(8);
  for (const r of replies) {
    expect(r.toLowerCase(), r).not.toContain(MARK);
    expect(r, r).not.toContain(HOST_PATH);
  }
}

describe("agent-facing replies carry no agent-supplied or internal text", () => {
  test("myco-gate", async () => {
    const throwing: Gate = { apiVersion: "myco.gate/v1", check: async () => boom() };
    const replies = await serve(
      (i, o) => serveStdio(throwing, i, o),
      hostileLines(GATE_TOOL, { apiVersion: "myco.gate/v1", taskId: "df-s01", runId: "r" }),
    );
    expectNoLeak(replies);
  });

  test("myco-handoff", async () => {
    const throwing: AgentHandoffChannel = {
      request: async () => boom(),
      await: async () => boom(),
    };
    const replies = await serve(
      (i, o) => serveHandoffStdio(throwing, i, o),
      hostileLines(HANDOFF_REQUEST_TOOL, { reason: "blocked", note: "need help" }),
    );
    expectNoLeak(replies);
  });

  test("myco-skills, with no store and with a store that throws", async () => {
    const lines = hostileLines(SKILLS_TOOL, { taskFamily: "calc-edit", features: [] });
    expectNoLeak(
      await serve(
        (i, o) => serveSkillsStdio({ store: null, taskFamily: "calc-edit" }, i, o),
        lines,
      ),
    );
    const throwing = new Proxy({} as SkillStore, { get: () => () => boom() });
    expectNoLeak(
      await serve(
        (i, o) => serveSkillsStdio({ store: throwing, taskFamily: "calc-edit" }, i, o),
        lines,
      ),
    );
  });

  test("myco-state", async () => {
    const throwing: StateService = { call: async () => boom() };
    const replies = await serve(
      (i, o) => serveStateStdio(throwing, i, o),
      hostileLines(STATE_TOOLS.listSheets, {}),
    );
    expectNoLeak(replies);
  });
});
