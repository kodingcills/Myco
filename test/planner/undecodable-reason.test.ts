/**
 * #1441: an `undecodable` turn's decision record names the closed reason its reply decoded to
 * nothing (`undecodableReason`), and never any model text.
 *
 * C1 r19 (#1224) ended `two-edits` on an undecodable reply, and the trace could not tell a model
 * mistake from a decoding gap. These tests drive both model routes with fakes (no model, no
 * network, no guest): the API route is the real `createPlanner` (`liveModelClient`) over a fake
 * fetch, and the subscription route is the real `openSubscriptionModel` over a fake `claude`
 * spawn. Each reason is reached with a fake reply, the decoder's accept/refuse decision is shown
 * unchanged on a corpus against main's decoder written out below, and no reply text, typed text
 * or key name reaches the decision log.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Screenshot } from "../../src/baseline/c1.ts";
import { pixelAction, record } from "../../src/baseline/c1.ts";
import type { Action, Claim } from "../../src/baseline/index.ts";
import {
  decodedRefusalReason,
  MAX_REPLY_CHARS,
  UNDECODABLE_REASONS,
  type UndecodableReason,
  undecodableReasonOf,
} from "../../src/baseline/planner.ts";
import { liveModelClient } from "../../src/planner/live-agent.ts";
import {
  type AgentDecisionLog,
  agentDecisionRecorder,
  type ComputerUseModel,
  closedUndecodableReason,
  decisionFromReply,
  parseAgentTrace,
  RealAgentRefused,
  realAgent,
  replayBackend,
  replyUndecodableReason,
} from "../../src/planner/real-agent.ts";
import {
  openSubscriptionModel,
  subscriptionReplyDecision,
} from "../../src/planner/subscription-agent.ts";
import { fakeClaude, okReply } from "../baseline/hcu-shell-live/helpers.ts";
import { tempDir } from "../helpers/tmp.ts";

const SHOT: Screenshot = { mimeType: "image/png", data: Buffer.from("png").toString("base64") };
const DUMMY = "dummy-value-for-tests-only";
/** `DUMMY` with its first letter as a JSON escape: the raw reply text does not contain `DUMMY`. */
const ESCAPED_DUMMY = `\\u0064${DUMMY.slice(1)}`;

/** Words planted in the fake replies: none may reach a decision log. */
const SENTINELS = [
  "ProseSentinel",
  "TypedSentinel",
  "KeySentinel",
  "ClaimSentinel",
  "ToolSentinel",
];

const click = JSON.stringify({ tool: "click", arguments: { x: 3, y: 4 } });
const done = JSON.stringify({ claim: "done" });

/**
 * Fake replies, by the reason the JSON decoder (`decisionFromReply`, and `createPlanner` without a
 * key in the reply) refuses them for. Every reply holds a sentinel the log must never contain.
 */
const BY_REASON: Readonly<Record<string, readonly string[]>> = {
  empty: ["", "   \n\t "],
  "markdown-fenced-json": [
    `\`\`\`json\n{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}\n\`\`\``,
    `ProseSentinel:\n\`\`\`\n${done}\n\`\`\`\nThat is all.`,
  ],
  "multiple-objects": [
    `${click}\n{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}`,
    `{"claim":"done"} {"claim":"failure","why":"ProseSentinel"}`,
    // Braces and an escaped quote inside a string do not end an object.
    `{"tool":"type_text","arguments":{"x":1,"y":2,"text":"}}TypedSentinel\\"}"}}\n${done}`,
  ],
  "json-with-prose": [
    `ProseSentinel, so I click: ${click}`,
    `ProseSentinel: {"tool":"type_text","arguments":{"x":1,"y":2,"text":"a}}TypedSentinel"}}`,
    `{"tool":"press_key","arguments":{"x":1,"y":2,"key":"ctrl+s"}} -- KeySentinel saved`,
  ],
  "not-json": [
    "I clicked the cell because ProseSentinel.",
    '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"',
    "{ProseSentinel}",
    "```\nProseSentinel\n```",
  ],
  "json-not-object": [
    "[]",
    "null",
    '"ProseSentinel"',
    "42",
    "true",
    `[{"claim":"done"},"ProseSentinel"]`,
  ],
  "json-claim-refused": [
    '{"claim":"ClaimSentinel"}',
    '{"claim":"done","note":"ProseSentinel"}',
    '{"claim":"done","tool":"click","arguments":{"x":1,"y":2}}',
  ],
  "json-tool-unknown": [
    '{"tool":"ToolSentinel","arguments":{"x":1,"y":2}}',
    '{"tool":"drag","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}',
    '{"tool":5,"arguments":{}}',
  ],
  "json-unknown-shape": ["{}", '{"action":"click","x":1,"y":2,"why":"ProseSentinel"}'],
  "json-action-refused": [
    '{"tool":"click","arguments":{"x":1}}',
    '{"tool":"click","arguments":{"x":-1,"y":2}}',
    '{"tool":"click","arguments":{"x":"1","y":2}}',
    '{"tool":"click","arguments":{"x":1,"y":2},"why":"ProseSentinel"}',
    '{"tool":"type_text","arguments":{"x":1,"y":2}}',
    '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel","extra":1}}',
    '{"tool":"press_key","arguments":{"y":2,"key":"KeySentinel"}}',
    '{"tool":"click","arguments":"ProseSentinel"}',
  ],
  "json-text-refused": [
    JSON.stringify({
      tool: "type_text",
      arguments: { x: 1, y: 2, text: `TypedSentinel${"a".repeat(250)}` },
    }),
    '{"tool":"type_text","arguments":{"x":1,"y":2,"txt":"TypedSentinel"}}',
    '{"tool":"type_text","arguments":{"x":1,"y":2,"text":7}}',
  ],
  "json-key-refused": [
    '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"Ctrl Shift KeySentinel"}}',
    '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"KeySentinel!"}}',
    '{"tool":"press_key","arguments":{"x":1,"y":2,"key":""}}',
    `{"tool":"press_key","arguments":{"x":1,"y":2,"key":"KeySentinel${"x".repeat(30)}"}}`,
    '{"tool":"press_key","arguments":{"x":1,"y":2,"KeySentinel":"s"}}',
  ],
};

/** Replies the decoder ACCEPTS: their reason is null. */
const ACCEPTED: readonly string[] = [
  click,
  done,
  '{"claim":"failure"}',
  ' \n{"claim":"done"}\n ',
  '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}',
  '{"tool":"type_text","arguments":{"x":1,"y":2,"text":""}}',
  '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"ctrl+s"}}',
  '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"Ctrl+Shift+KeySentinel"}}',
  '{"tool":"click","arguments":{"x":0,"y":0.5}}',
  '{"arguments":{"y":2,"x":1},"tool":"click"}',
];

const REFUSED_CORPUS = Object.values(BY_REASON).flat();
const CORPUS = [...ACCEPTED, ...REFUSED_CORPUS];

// ---------------------------------------------------------------------------
// main's decoders, written out as they are on main (762bf176, the r19 commit): the
// "before" side of the corpus check. `decisionFromReply` (src/planner/real-agent.ts) and the
// tail of `createPlanner`'s `act` (src/baseline/planner.ts), with the key checks.
// ---------------------------------------------------------------------------

function mainDecisionFromReply(reply: string): Action | Claim | undefined {
  let decoded: Record<string, unknown>;
  try {
    decoded = record(JSON.parse(reply));
  } catch {
    return undefined;
  }
  if (
    Object.keys(decoded).length === 1 &&
    (decoded.claim === "done" || decoded.claim === "failure")
  )
    return decoded.claim;
  try {
    return pixelAction(decoded);
  } catch {
    return undefined;
  }
}

function mainCreatePlannerDecode(output: unknown, apiKey: string): Action | Claim | undefined {
  if (typeof output !== "string" || output.length > 4096 || (apiKey && output.includes(apiKey)))
    return undefined;
  try {
    const decoded = record(JSON.parse(output));
    if (
      apiKey &&
      (Object.keys(decoded).some((key) => key.includes(apiKey)) ||
        Object.values(record(decoded.arguments)).some(
          (value) => typeof value === "string" && value.includes(apiKey),
        ))
    )
      return undefined;
    if (
      Object.keys(decoded).length === 1 &&
      (decoded.claim === "done" || decoded.claim === "failure")
    )
      return decoded.claim;
    return pixelAction(decoded);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** The API route: the real `createPlanner` over a fetch that answers `bodies` in order. */
function apiModel(bodies: readonly unknown[]): ComputerUseModel {
  let next = 0;
  const request = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
    const content = bodies[next] ?? [{ type: "text", text: '{"claim":"failure"}' }];
    next += 1;
    return Response.json({
      content,
      usage: { input_tokens: 1500, output_tokens: 10 },
      stop_reason: "end_turn",
    });
  }) as typeof fetch;
  return liveModelClient(DUMMY, request);
}
const textBody = (text: string) => [{ type: "text", text }];

/** The subscription route: the real `openSubscriptionModel` over a fake `claude`. */
function subscriptionModel(texts: readonly string[]): ComputerUseModel {
  const claude = fakeClaude(texts.map((t) => okReply(t)));
  return openSubscriptionModel({
    spawn: claude.spawn,
    command: "claude",
    envNames: ["HOME", "PATH"],
    childEnv: {},
    workdir: {
      make: () => tempDir("myco-undecodable-cwd-"),
      remove: (dir) => rmSync(dir, { recursive: true, force: true }),
    },
  }).model;
}

/** Run one step with `model` and a fake desktop that delivers every action; return its log. */
async function stepLog(model: ComputerUseModel) {
  const decisions = agentDecisionRecorder();
  const executed: Action[] = [];
  const agent = realAgent(
    {
      kind: "computer-use",
      model: "fake-model",
      open: () => ({
        model,
        desktop: {
          screenshot: async () => SHOT,
          execute: async (action: Action) => {
            executed.push(action);
            return { outcome: "delivered" as const, writes: [] };
          },
        },
      }),
    },
    tempDir("myco-undecodable-"),
    "run-1",
    { decisions },
  );
  let error: unknown;
  try {
    await agent.performStep({ id: "two-edits", instruction: "Edit two cells." });
  } catch (e) {
    error = e;
  }
  const log = decisions.logs()[0] as AgentDecisionLog;
  return { log, error, executed, text: JSON.stringify(decisions.logs()) };
}

function expectNoModelText(text: string, reply: string) {
  for (const word of SENTINELS) expect(text).not.toContain(word);
  expect(text).not.toContain(DUMMY);
  expect(text).not.toContain("ctrl+s");
  expect(text).not.toContain('"key"');
  expect(text).not.toContain('"text"');
  if (reply.trim().length >= 8) expect(text).not.toContain(reply.trim());
}

// ---------------------------------------------------------------------------

describe("the reasons are a closed list, and each one has a fake reply (#1441)", () => {
  it("every listed reason is reached by a fake reply below, and nothing else is listed", () => {
    const reached = new Set<string>([
      ...Object.keys(BY_REASON),
      "no-text",
      "too-long",
      "credential-echo",
      "other",
    ]);
    expect([...reached].sort()).toEqual([...UNDECODABLE_REASONS].sort());
  });

  it.each(
    Object.entries(BY_REASON).flatMap(([reason, replies]) => replies.map((r) => [reason, r])),
  )("%s: %j", (reason, reply) => {
    expect(decisionFromReply(reply)).toBeUndefined();
    expect(decodedRefusalReason(reply)).toBe(reason);
    expect(undecodableReasonOf(reply)).toBe(reason);
    expect(replyUndecodableReason(reply)).toBe(reason);
  });

  it("the route-only refusal points: no text, over the limit", () => {
    for (const output of [undefined, null, 7, {}, ["x"]])
      expect(undecodableReasonOf(output)).toBe("no-text");
    const long = `{"claim":"done"}${" ".repeat(MAX_REPLY_CHARS)}`;
    expect(undecodableReasonOf(long)).toBe("too-long");
    expect(undecodableReasonOf("ProseSentinel".repeat(400))).toBe("too-long");
    // `decisionFromReply` has no limit: the replay route keeps its own refusal point.
    expect(decisionFromReply(long)).toBe("done");
    expect(replyUndecodableReason(long)).toBeNull();
  });

  it("a model seam's reason is kept only if it is listed; any other value is `other`", () => {
    for (const reason of UNDECODABLE_REASONS) expect(closedUndecodableReason(reason)).toBe(reason);
    for (const value of [undefined, null, "", "ProseSentinel", "EMPTY", 3, { reason: "empty" }])
      expect(closedUndecodableReason(value)).toBe("other");
  });
});

describe("observation only: the decoder accepts and refuses exactly what main's did (#1441)", () => {
  it("decisionFromReply decides every corpus reply as main's decoder does", () => {
    for (const reply of CORPUS)
      expect(JSON.stringify(decisionFromReply(reply))).toBe(
        JSON.stringify(mainDecisionFromReply(reply)),
      );
  });

  it("the reason is null exactly when the decoder decides, and listed otherwise", () => {
    for (const reply of CORPUS) {
      const reason = replyUndecodableReason(reply);
      expect(reason === null).toBe(decisionFromReply(reply) !== undefined);
      if (reason !== null) expect(UNDECODABLE_REASONS).toContain(reason);
    }
    for (const reply of ACCEPTED) expect(decisionFromReply(reply)).toBeDefined();
  });

  it("createPlanner (API route) decides every corpus reply as main's createPlanner decode does", async () => {
    const replies = [
      ...CORPUS,
      `{"claim":"done","k":"${DUMMY}"}`,
      `{"tool":"type_text","arguments":{"x":1,"y":2,"text":"${DUMMY}"}}`,
      `${DUMMY} ${click}`,
      `{"tool":"type_text","arguments":{"x":1,"y":2,"text":"${ESCAPED_DUMMY}"}}`,
      `{"${ESCAPED_DUMMY}":1}`,
      `{"claim":"done"}${" ".repeat(MAX_REPLY_CHARS)}`,
    ];
    const model = apiModel(replies.map(textBody));
    for (const reply of replies) {
      const result = await model.act("Edit.", SHOT);
      expect(JSON.stringify(result.decision)).toBe(
        JSON.stringify(mainCreatePlannerDecode(reply, DUMMY)),
      );
      // A reason is set only with no decision, and is always listed.
      if (result.decision === undefined) expect(UNDECODABLE_REASONS).toContain(result.undecodable);
      else expect(result.undecodable).toBeUndefined();
    }
  });

  it("the subscription route decides every corpus reply as main's (4096 limit, then decisionFromReply)", async () => {
    const replies = [...CORPUS, `{"claim":"done"}${" ".repeat(MAX_REPLY_CHARS)}`];
    for (const reply of replies) {
      expect(JSON.stringify(subscriptionReplyDecision(reply))).toBe(
        JSON.stringify(reply.length > 4096 ? undefined : mainDecisionFromReply(reply)),
      );
    }
    const model = subscriptionModel(replies);
    for (const reply of replies) {
      const result = await model.act("Edit.", SHOT);
      expect(JSON.stringify(result.decision)).toBe(
        JSON.stringify(reply.length > 4096 ? undefined : mainDecisionFromReply(reply)),
      );
      if (result.decision === undefined) expect(UNDECODABLE_REASONS).toContain(result.undecodable);
      else expect(result.undecodable).toBeUndefined();
    }
  });

  it("what the model is shown and the desktop is asked is the same with or without a recorder", async () => {
    const replies = [click, '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"ab"}}', "```"];
    const run = async (withLog: boolean) => {
      const shown: string[] = [];
      const executed: Action[] = [];
      const model = apiModel(replies.map(textBody));
      const agent = realAgent(
        {
          kind: "computer-use",
          model: "fake-model",
          open: () => ({
            model: {
              act: (instruction, screenshot, codes) => {
                shown.push(`${instruction}|${screenshot.data}|${(codes ?? []).join(",")}`);
                return model.act(instruction, screenshot, codes);
              },
            },
            desktop: {
              screenshot: async () => SHOT,
              execute: async (action: Action) => {
                executed.push(action);
                return { outcome: "delivered" as const, writes: [] };
              },
            },
          }),
        },
        tempDir("myco-undecodable-"),
        "run-1",
        withLog ? { decisions: agentDecisionRecorder() } : {},
      );
      const error = await Promise.resolve(agent.performStep({ id: "a", instruction: "x" })).catch(
        (e: unknown) => e,
      );
      return { shown, executed, error: String(error) };
    };
    expect(await run(true)).toEqual(await run(false));
  });
});

/** Every reason the API route can reach, with the response body that reaches it. */
const API_CASES: readonly (readonly [UndecodableReason, unknown, string])[] = [
  ...Object.entries(BY_REASON).flatMap(([reason, replies]) =>
    replies.map((r) => [reason as UndecodableReason, textBody(r), r] as const),
  ),
  ["no-text", [], ""],
  ["no-text", [{ type: "tool_use", name: "ToolSentinel" }], ""],
  ["no-text", [{ type: "text", text: 7 }], ""],
  ["too-long", textBody(`ProseSentinel ${"x".repeat(MAX_REPLY_CHARS)}`), "ProseSentinel"],
  ["too-long", textBody(`{"claim":"done"}${" ".repeat(MAX_REPLY_CHARS)}`), '{"claim":"done"}'],
  ["credential-echo", textBody(`ProseSentinel ${DUMMY}`), "ProseSentinel"],
  ["credential-echo", textBody(`{"claim":"done","k":"${DUMMY}"}`), DUMMY],
  [
    "credential-echo",
    textBody(`{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel${DUMMY}"}}`),
    DUMMY,
  ],
  // The key JSON-escaped, so the raw text does not hold it and only the decoded check finds it:
  // in an argument's value, and in a key name.
  [
    "credential-echo",
    textBody(`{"tool":"type_text","arguments":{"x":1,"y":2,"text":"${ESCAPED_DUMMY}"}}`),
    ESCAPED_DUMMY,
  ],
  ["credential-echo", textBody(`{"${ESCAPED_DUMMY}":"ProseSentinel"}`), ESCAPED_DUMMY],
];

describe("API route (createPlanner): each reason lands in the decision record, and no model text (#1441)", () => {
  it.each(API_CASES)("%s", async (reason, body, reply) => {
    const r = await stepLog(apiModel([textBody(click), body]));
    expect(r.error).toBeInstanceOf(RealAgentRefused);
    expect(r.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["click", null],
      ["undecodable", reason],
    ]);
    expectNoModelText(r.text, reply);
  });

  it("the reason is null on every other turn kind", async () => {
    const r = await stepLog(
      apiModel(
        [
          click,
          '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}',
          '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"ctrl+s"}}',
          done,
        ].map(textBody),
      ),
    );
    expect(r.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["click", null],
      ["type_text", null],
      ["press_key", null],
      ["done", null],
    ]);
    const failure = await stepLog(apiModel([textBody('{"claim":"failure"}')]));
    expect(failure.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["failure", null],
    ]);
    expectNoModelText(r.text, "");
  });
});

/** Every reason the subscription route can reach, with the result text that reaches it. */
const SUBSCRIPTION_CASES: readonly (readonly [UndecodableReason, string])[] = [
  ...Object.entries(BY_REASON).flatMap(([reason, replies]) =>
    replies.map((r) => [reason as UndecodableReason, r] as const),
  ),
  ["too-long", `ProseSentinel ${"x".repeat(MAX_REPLY_CHARS)}`],
  ["too-long", `{"claim":"done"}${" ".repeat(MAX_REPLY_CHARS)}`],
];

describe("subscription route: each reason lands in the decision record, and no model text (#1441)", () => {
  it.each(SUBSCRIPTION_CASES)("%s", async (reason, reply) => {
    const r = await stepLog(subscriptionModel([click, reply]));
    expect(r.error).toBeInstanceOf(RealAgentRefused);
    expect(r.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["click", null],
      ["undecodable", reason],
    ]);
    expectNoModelText(r.text, reply);
  });

  it("the reason is null on every other turn kind", async () => {
    const r = await stepLog(
      subscriptionModel([
        click,
        '{"tool":"type_text","arguments":{"x":1,"y":2,"text":"TypedSentinel"}}',
        '{"tool":"press_key","arguments":{"x":1,"y":2,"key":"ctrl+s"}}',
        '{"claim":"failure"}',
      ]),
    );
    expect(r.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["click", null],
      ["type_text", null],
      ["press_key", null],
      ["failure", null],
    ]);
    expectNoModelText(r.text, "");
  });
});

describe("docs/planner/plan-run.md lists the reasons (#1441)", () => {
  it("the decision-trace section's reason table holds every listed reason, in order, once", () => {
    const doc = readFileSync(join(import.meta.dirname, "../../docs/planner/plan-run.md"), "utf8");
    const start = doc.indexOf("#### Why a reply was undecodable (#1441)");
    expect(start).toBeGreaterThan(doc.indexOf("### The agent's decisions (#1430)"));
    const section = doc.slice(start, doc.indexOf("\n### ", start));
    const rows = [...section.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
    expect(rows).toEqual([...UNDECODABLE_REASONS]);
    expect(doc).toContain("- `undecodableReason` (#1441");
  });
});

describe("replay and other model seams (#1441)", () => {
  it("a replayed trace's undecodable last turn records the decoder's reason", async () => {
    const trace = parseAgentTrace(
      JSON.stringify({
        schema: "myco.planner.agent-trace/1",
        agent: { kind: "computer-use", model: "m" },
        steps: {
          "two-edits": {
            instruction: "Edit two cells.",
            turns: [
              { reply: click, outcome: "delivered", writes: [] },
              { reply: `\`\`\`json\n${done}\n\`\`\`` },
            ],
          },
        },
      }),
      () => new Uint8Array(),
    );
    const decisions = agentDecisionRecorder();
    const agent = realAgent(replayBackend(trace), tempDir("myco-undecodable-"), "run-1", {
      decisions,
    });
    await expect(
      agent.performStep({ id: "two-edits", instruction: "Edit two cells." }),
    ).rejects.toBeInstanceOf(RealAgentRefused);
    expect(decisions.logs()[0]?.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
      ["click", null],
      ["undecodable", "markdown-fenced-json"],
    ]);
  });

  it("a seam that gives no reason, or free text as one, is logged `other`, never the text", async () => {
    for (const undecodable of [undefined, "ProseSentinel: I clicked it"]) {
      const model: ComputerUseModel = {
        act: async () =>
          ({ calls: [], undecodable }) as Awaited<ReturnType<ComputerUseModel["act"]>>,
      };
      const r = await stepLog(model);
      expect(r.log.turns.map((t) => [t.kind, t.undecodableReason])).toEqual([
        ["undecodable", "other"],
      ]);
      expectNoModelText(r.text, "");
    }
  });
});
