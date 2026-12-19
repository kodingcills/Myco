/**
 * #1430: the real agent's turn loop logs each turn's decoded decision, closed values only.
 *
 * C1 runs r15 and r16 (#1224) saved the right edit and never claimed `done`, and the trace kept
 * no record of what the agent decided or was shown. These tests drive `realAgent` with a scripted
 * model and a fake desktop (no model, no network, no guest) and read the decision log: the order
 * of the decisions, a `type_text` by its length only, an undecodable reply as `undecodable`, the
 * `actionSeq` each action became, the screenshot each turn was shown by its sha256 and size, and
 * no reply text or typed text anywhere in it.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Screenshot } from "../../src/baseline/c1.ts";
import type { Action, Claim } from "../../src/baseline/index.ts";
import {
  AGENT_DECISION_KINDS,
  AGENT_DECISION_LOG_SCHEMA,
  type AgentDecisionLog,
  agentDecisionRecorder,
  decisionFromReply,
  decisionKind,
  type RealAgentBackend,
  RealAgentRefused,
  realAgent,
  shotId,
} from "../../src/planner/real-agent.ts";
import { tempDir } from "../helpers/tmp.ts";

const TYPED = "Secret-Typed-Text 4242";
const PROSE = "I will now click the cell, because the sheet looks right.";

const reply = {
  click: (x = 10, y = 20) => JSON.stringify({ tool: "click", arguments: { x, y } }),
  type: (text: string) => JSON.stringify({ tool: "type_text", arguments: { x: 1, y: 2, text } }),
  key: (key: string) => JSON.stringify({ tool: "press_key", arguments: { x: 1, y: 2, key } }),
  done: JSON.stringify({ claim: "done" }),
  failure: JSON.stringify({ claim: "failure" }),
};

/** Turn n's screenshot: distinct bytes per turn, so each turn's `shot` is its own. */
const shotFor = (n: number): Screenshot => ({
  mimeType: "image/png",
  data: Buffer.from(`png-bytes-of-turn-${n}`).toString("base64"),
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Scripted {
  readonly backend: RealAgentBackend;
  /** Each action the desktop was asked to perform, in order. */
  readonly executed: Action[];
  /** Each screenshot the model was handed, in order. */
  readonly shown: Screenshot[];
}

/** A backend whose model answers `replies` in order (decoded as a live reply is). */
function scripted(replies: readonly string[], refuseAt?: number): Scripted {
  const executed: Action[] = [];
  const shown: Screenshot[] = [];
  let next = 0;
  let shots = 0;
  return {
    executed,
    shown,
    backend: {
      kind: "computer-use",
      model: "fake-model",
      open: () => ({
        model: {
          async act(_instruction: string, screenshot: Screenshot) {
            shown.push(screenshot);
            const text = replies[next] ?? reply.failure;
            next += 1;
            const decision: Action | Claim | undefined = decisionFromReply(text);
            return { calls: [], ...(decision === undefined ? {} : { decision }) };
          },
        },
        desktop: {
          async screenshot() {
            shots += 1;
            return shotFor(shots);
          },
          async execute(action: Action) {
            executed.push(action);
            if (refuseAt !== undefined && executed.length === refuseAt)
              throw new RealAgentRefused("refused by the fake policy");
            return { outcome: "delivered" as const, writes: [] };
          },
        },
      }),
    },
  };
}

async function perform(replies: readonly string[], refuseAt?: number) {
  const s = scripted(replies, refuseAt);
  const decisions = agentDecisionRecorder();
  const agent = realAgent(s.backend, tempDir("myco-decisions-"), "run-1", { decisions });
  let error: unknown;
  let claim: string | undefined;
  try {
    claim = (await agent.performStep({ id: "name-edit", instruction: "Edit the name." })).claim;
  } catch (e) {
    error = e;
  }
  return { ...s, logs: decisions.logs(), claim, error };
}

describe("the decision log records each turn's decision in order, as closed values (#1430)", () => {
  it("a scripted agent's decisions appear in order, with the actionSeq each action became", async () => {
    const r = await perform([
      reply.click(),
      reply.type(TYPED),
      reply.key("enter"),
      reply.key("ctrl+s"),
      reply.done,
    ]);
    expect(r.claim).toBe("done");
    expect(r.logs).toHaveLength(1);
    const log = r.logs[0] as AgentDecisionLog;
    expect(log.schema).toBe(AGENT_DECISION_LOG_SCHEMA);
    expect(log.stepId).toBe("name-edit");
    expect(log.turns.map((t) => [t.turn, t.kind, t.textLength, t.actionSeq])).toEqual([
      [1, "click", null, 1],
      [2, "type_text", TYPED.length, 2],
      [3, "press_key", null, 3],
      [4, "press_key", null, 4],
      [5, "done", null, null],
    ]);
    // Every action decision reached the desktop, in the same order and number.
    expect(r.executed.map((a) => a.tool)).toEqual(["click", "type_text", "press_key", "press_key"]);
  });

  it("each turn's shot is the screenshot that turn's model was shown: sha256 and size, never the image", async () => {
    const r = await perform([reply.click(), reply.key("ctrl+s"), reply.done]);
    const turns = (r.logs[0] as AgentDecisionLog).turns;
    expect(turns).toHaveLength(r.shown.length);
    turns.forEach((t, i) => {
      const bytes = Buffer.from((r.shown[i] as Screenshot).data, "base64");
      expect(t.shot).toEqual({
        sha256: sha256(bytes),
        bytes: bytes.byteLength,
        mimeType: "image/png",
      });
    });
    expect(new Set(turns.map((t) => t.shot.sha256)).size).toBe(3);
    const text = JSON.stringify(r.logs);
    for (const shot of r.shown) expect(text).not.toContain(shot.data);
  });

  it("a type_text is recorded by its length only, never its text", async () => {
    const r = await perform([reply.type(TYPED), reply.type(""), reply.done]);
    const turns = (r.logs[0] as AgentDecisionLog).turns;
    expect(turns.map((t) => [t.kind, t.textLength])).toEqual([
      ["type_text", TYPED.length],
      ["type_text", 0],
      ["done", null],
    ]);
    expect(Object.keys(turns[0] as object).sort()).toEqual([
      "actionSeq",
      "inputCode",
      "kind",
      "shot",
      "textLength",
      "turn",
      "undecodableReason",
    ]);
    const text = JSON.stringify(r.logs);
    expect(text).not.toContain(TYPED);
    expect(text).not.toContain("Secret");
  });

  it("an undecodable reply is recorded as undecodable, with no actionSeq, and ends the step", async () => {
    const r = await perform([reply.click(), PROSE]);
    expect(r.error).toBeInstanceOf(RealAgentRefused);
    expect((r.logs[0] as AgentDecisionLog).turns.map((t) => [t.kind, t.actionSeq])).toEqual([
      ["click", 1],
      ["undecodable", null],
    ]);
    expect(JSON.stringify(r.logs)).not.toContain("click the cell");
  });

  it("a failure claim is recorded as failure", async () => {
    const r = await perform([reply.failure]);
    expect(r.claim).toBe("failure");
    expect((r.logs[0] as AgentDecisionLog).turns.map((t) => t.kind)).toEqual(["failure"]);
  });

  it("an action the desktop refuses is still logged, at its actionSeq, before the step ends", async () => {
    // r16's shape: the policy's Save budget refuses the third Save (actionSeq 3 here).
    const r = await perform([reply.key("ctrl+s"), reply.key("ctrl+s"), reply.key("ctrl+s")], 3);
    expect(r.error).toBeInstanceOf(RealAgentRefused);
    expect((r.logs[0] as AgentDecisionLog).turns.map((t) => [t.kind, t.actionSeq])).toEqual([
      ["press_key", 1],
      ["press_key", 2],
      ["press_key", 3],
    ]);
  });

  it("recording changes nothing the model is shown or the desktop is asked (control: no recorder)", async () => {
    const replies = [reply.click(), reply.type(TYPED), reply.key("ctrl+s"), PROSE];
    const run = async (record: boolean) => {
      const s = scripted(replies);
      const agent = realAgent(s.backend, tempDir("myco-decisions-"), "run-1", {
        ...(record ? { decisions: agentDecisionRecorder() } : {}),
      });
      let error: unknown;
      try {
        await agent.performStep({ id: "a", instruction: "x" });
      } catch (e) {
        error = e;
      }
      return { shown: s.shown, executed: s.executed, error: String(error) };
    };
    const without = await run(false);
    const withLog = await run(true);
    expect(withLog).toEqual(without);
    expect(without.executed).toHaveLength(3);
  });

  it("each step gets its own log, in the order the steps started", async () => {
    const s = scripted([reply.click(), reply.done, reply.failure]);
    const decisions = agentDecisionRecorder();
    const agent = realAgent(s.backend, tempDir("myco-decisions-"), "run-1", { decisions });
    await agent.performStep({ id: "first", instruction: "x" });
    await agent.performStep({ id: "second", instruction: "y" });
    expect(decisions.logs().map((l) => [l.stepId, l.turns.map((t) => [t.turn, t.kind])])).toEqual([
      [
        "first",
        [
          [1, "click"],
          [2, "done"],
        ],
      ],
      ["second", [[1, "failure"]]],
    ]);
  });
});

describe("the decision kinds are a closed list", () => {
  it("decisionKind maps every decision to a listed kind", () => {
    const cases: [Action | Claim | undefined, string, number | null][] = [
      [undefined, "undecodable", null],
      ["done", "done", null],
      ["failure", "failure", null],
      [{ tool: "click", arguments: { x: 1, y: 1 } }, "click", null],
      [{ tool: "press_key", arguments: { x: 1, y: 1, key: "a" } }, "press_key", null],
      [{ tool: "type_text", arguments: { x: 1, y: 1, text: "abc" } }, "type_text", 3],
      [{ tool: "drag", arguments: { text: "abc" } }, "other-action", null],
    ];
    for (const [decision, kind, textLength] of cases) {
      expect(decisionKind(decision)).toEqual({ kind, textLength });
      expect(AGENT_DECISION_KINDS).toContain(kind);
    }
  });

  it("shotId hashes the decoded bytes and keeps a JPEG's media type", () => {
    const bytes = Buffer.from("jpeg-bytes");
    expect(shotId({ mimeType: "image/jpeg", data: bytes.toString("base64") })).toEqual({
      sha256: sha256(bytes),
      bytes: bytes.byteLength,
      mimeType: "image/jpeg",
    });
  });
});
