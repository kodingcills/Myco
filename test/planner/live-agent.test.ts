/**
 * Track V slice 5a (#1224): `myco plan run --agent real --live`, the live model backend.
 *
 * The live model is the baseline `createPlanner`, built from a key read from `--secrets-file`
 * at the point of use. Here its transport is a canned stand-in for the Messages API (fixed
 * replies, fixed usage), handed in through the test-only client factory, and the desktop is
 * a fake that reports the files each action saved, handed in through the test-only desktop
 * seam. The runs go through operator approval and the REAL gate over a temp evidence root.
 *
 * No live call and no network: the global `fetch` is stubbed to throw and is checked never to
 * have been called. The secrets file holds a dummy value. Every assertion is about exit codes,
 * outcomes, the run trace, and what landed on disk or was refused.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Screenshot } from "../../src/baseline/c1.ts";
import type { Action } from "../../src/baseline/index.ts";
import { MAX_CALL_MICROS, PlannerFailure, SONNET } from "../../src/baseline/planner.ts";
import { readSecretFromFile, resolveAnthropicKey } from "../../src/baseline/secret-file.ts";
import {
  LIVE_DESKTOP_UNAVAILABLE,
  PLAN_RUN_EXIT,
  PLAN_RUN_USAGE,
  type PlanRunHooks,
  type PlanRunLive,
  planRunMain,
  planRunProcess,
} from "../../src/planner/cli.ts";
import { liveModelClient, meteredModel } from "../../src/planner/live-agent.ts";
import type { ComputerUseModel, DesktopEffect, PlanDesktop } from "../../src/planner/real-agent.ts";
import type { AgentStep } from "../../src/planner/run.ts";
import {
  DONE,
  FILE,
  PLAN,
  put,
  putFixtures,
  REPLAY_SCENARIOS,
  RUN_ID,
  replayRunTrace,
  SCRIPTED_SCENARIOS,
  SEED,
  SEED_FILE,
  scriptedRunTrace,
  seedEvidence,
} from "./office-plan.ts";
import { expectRunEndedEqualsTrace, type RunEventLine, readEventLines } from "./run-ended.ts";

// Every key read goes through these spies, so a test can say whether the key was read at all.
vi.mock("../../src/baseline/secret-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/baseline/secret-file.ts")>();
  return {
    ...real,
    readSecretFromFile: vi.fn(real.readSecretFromFile),
    resolveAnthropicKey: vi.fn(real.resolveAnthropicKey),
  };
});

// ---------------------------------------------------------------------------
// No live call: any request through the global transport is recorded and refused.
// ---------------------------------------------------------------------------

const network = vi.fn(() => {
  throw new Error("network access in a live-backend test");
});
vi.stubGlobal("fetch", network);
for (const name of ["ANTHROPIC_API_KEY", "MYCO_ANTHROPIC_KEY_FILE"]) delete process.env[name];

const SEAL_STORE = mkdtempSync(join(tmpdir(), "myco-plan-live-seals-"));
process.env.MYCO_PLANNER_SEAL_STORE = SEAL_STORE;

afterAll(() => {
  rmSync(SEAL_STORE, { recursive: true, force: true });
  // No run in this file, passing or failing, reached the global transport.
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const KIND = "computer-use";
const MODEL = "claude-sonnet-5-5";
/** The dummy value the temp secrets files hold. Never a real key. */
const DUMMY = "dummy-value-for-tests-only";
/** One canned call's cost: 1500 input and 100 output tokens at the planner's frozen rates. */
const CALL_MICROS = 1500 * 2 + 100 * 10;

const readKey = vi.mocked(readSecretFromFile);
const envKey = vi.mocked(resolveAnthropicKey);

const dirs: string[] = [];
beforeEach(() => {
  readKey.mockClear();
  envKey.mockClear();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------------------
// The canned model: createPlanner over a stand-in Messages API with fixed replies
// ---------------------------------------------------------------------------

const reply = {
  click: (x = 480, y = 120) => JSON.stringify({ tool: "click", arguments: { x, y } }),
  key: (key: string) => JSON.stringify({ tool: "press_key", arguments: { x: 480, y: 120, key } }),
  type: (text: string) =>
    JSON.stringify({ tool: "type_text", arguments: { x: 480, y: 120, text } }),
  done: JSON.stringify({ claim: "done" }),
  failure: JSON.stringify({ claim: "failure" }),
};

/** The title step done right: click, type, right-align, save, claim done. */
const EDIT = [
  reply.click(),
  reply.type("Note"),
  reply.key("ctrl+r"),
  reply.key("ctrl+s"),
  reply.done,
];
/** The log step: save the store, claim done. */
const LOG = [reply.key("ctrl+s"), reply.done];

/** The key header a request carried (the planner sends a plain header object). */
const apiKeyHeader = (init: RequestInit | undefined): string =>
  ((init?.headers ?? {}) as Record<string, string>)["x-api-key"] ?? "";

interface Canned {
  /** The client factory `planRunMain` is given: the shipped `liveModelClient`, canned transport. */
  readonly client: (key: string) => ComputerUseModel;
  /** The keys the factory was handed, and the keys each request carried. */
  readonly factoryKeys: string[];
  readonly requestKeys: string[];
  readonly urls: string[];
  /** Messages calls answered (each one billed). */
  messages: number;
}

/**
 * A stand-in for the Messages API: count_tokens answers 1500, a message answers the next reply
 * (then `{"claim":"failure"}` once the replies run out) with fixed usage. `transport: "fail"`
 * makes every request throw, as an unreachable provider would; `transport: "truncated"` cuts
 * every message off at `max_tokens`, a billed call the planner refuses with its known cost.
 *
 * The client is the SHIPPED factory, `liveModelClient(key, request)`, so every live run here
 * goes through the code `--live` builds, with only the transport replaced.
 */
function canned(replies: readonly string[], transport: "ok" | "fail" | "truncated" = "ok"): Canned {
  let next = 0;
  const state: Canned = {
    client: (key) => {
      state.factoryKeys.push(key);
      return liveModelClient(key, request);
    },
    factoryKeys: [],
    requestKeys: [],
    urls: [],
    messages: 0,
  };
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    state.urls.push(target);
    state.requestKeys.push(apiKeyHeader(init));
    if (transport === "fail") throw new Error("unreachable");
    if (target.endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
    state.messages += 1;
    const text = replies[next] ?? reply.failure;
    next += 1;
    return Response.json({
      content: [{ type: "text", text }],
      usage: { input_tokens: 1500, output_tokens: 100 },
      stop_reason: transport === "truncated" ? "max_tokens" : "end_turn",
    });
  }) as typeof fetch;
  return state;
}

// ---------------------------------------------------------------------------
// The fake desktop: performs nothing, reports what each action saved
// ---------------------------------------------------------------------------

const SHOT: Screenshot = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const DECK_BYTES = { to: FILE, bytes: DONE };
const STORE_BYTES = {
  to: "store.json",
  bytes: new TextEncoder().encode('{"items":["deck updated"]}'),
};

const isSave = (action: Action) =>
  action.tool === "press_key" && (action.arguments as { key?: unknown }).key === "ctrl+s";

/** By default a save on the title step saves the deck and a save on the log step the store. */
function honestEffect(action: Action, stepId: string): DesktopEffect {
  if (!isSave(action)) return { outcome: "delivered", writes: [] };
  return { outcome: "delivered", writes: [stepId === "title-note" ? DECK_BYTES : STORE_BYTES] };
}

interface FakeDesktop {
  readonly desktop: (step: AgentStep) => PlanDesktop;
  readonly actions: { stepId: string; action: Action }[];
}

function fakeDesktop(effect = honestEffect): FakeDesktop {
  const actions: FakeDesktop["actions"] = [];
  return {
    actions,
    desktop: (step) => ({
      async screenshot() {
        return SHOT;
      },
      async execute(action) {
        actions.push({ stepId: step.id, action });
        return effect(action, step.id);
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// The workspace and the command
// ---------------------------------------------------------------------------

interface Workspace {
  readonly planFile: string;
  readonly secretsFile: string;
  /** `--policy-config` (slice 5b-1: required with `--live`). The 5a test desktop is not policed. */
  readonly policyFile: string;
  readonly evidenceRoot: string;
  readonly work: string;
  readonly out: string;
}

/** A host policy config outside the evidence root. */
const POLICY = {
  schema: "myco.policy-config/1",
  policies: [{ id: "keep-original", kind: "no-overwrite-original", effect: "deny" }],
};

function workspace(secrets = `ANTHROPIC_API_KEY=${DUMMY}\n`): Workspace {
  const work = tempDir("myco-plan-live-");
  put(work, "plan.json", JSON.stringify(PLAN));
  putFixtures(work);
  put(work, "secrets/anthropic.env", secrets);
  put(work, "host/policy.json", JSON.stringify(POLICY));
  const evidenceRoot = tempDir("myco-plan-live-evidence-");
  seedEvidence(evidenceRoot);
  return {
    planFile: join(work, "plan.json"),
    secretsFile: join(work, "secrets", "anthropic.env"),
    policyFile: join(work, "host", "policy.json"),
    evidenceRoot,
    work,
    out: tempDir("myco-plan-live-out-"),
  };
}

const liveArgs = (ws: Workspace, cap = "1"): string[] => [
  "--agent",
  "real",
  "--agent-kind",
  KIND,
  "--model",
  MODEL,
  "--live",
  "--secrets-file",
  ws.secretsFile,
  "--spend-cap-usd",
  cap,
  "--policy-config",
  ws.policyFile,
];

let traces = 0;

async function run(
  ws: Workspace,
  agentArgs: readonly string[],
  live: PlanRunLive | undefined,
  extra: readonly string[] = [],
) {
  const seen = { agent: [] as string[], gate: [] as string[], registered: [] as string[] };
  const hooks: PlanRunHooks = {
    onAgentStep: (id) => seen.agent.push(id),
    onGateCheck: (id) => seen.gate.push(id),
    onRegister: (ids) => seen.registered.push(...ids),
  };
  traces += 1;
  const traceFile = join(ws.out, `trace-${traces}.json`);
  let out = "";
  let err = "";
  const argv = [
    "run",
    "--plan",
    ws.planFile,
    "--evidence-root",
    ws.evidenceRoot,
    "--run",
    RUN_ID,
    ...agentArgs,
    "--approve-all",
    "--trace",
    traceFile,
    "--first-run",
    ...extra,
  ];
  const code = await planRunMain(
    argv,
    { out: (t) => (out += t), err: (t) => (err += t) },
    hooks,
    live,
  );
  return { code, trace: out === "" ? null : JSON.parse(out), out, err, seen, traceFile };
}

/** A live run of `ws` with the canned model and the fake desktop. */
async function live(ws: Workspace, model: Canned, desk: FakeDesktop = fakeDesktop(), cap = "1") {
  return run(ws, liveArgs(ws, cap), { desktop: desk.desktop, client: model.client });
}

const onDisk = (ws: Workspace, rel: string) =>
  new Uint8Array(readFileSync(join(ws.evidenceRoot, RUN_ID, rel)));
const storeOnDisk = (ws: Workspace) =>
  JSON.parse(readFileSync(join(ws.evidenceRoot, RUN_ID, "store.json"), "utf8"));

// ---------------------------------------------------------------------------
// Acceptance: a live run through the real gate
// ---------------------------------------------------------------------------

describe("a live run, with the injected desktop, through the real gate", () => {
  it("a correct office edit: ALL_VERIFIED, the dependent runs, and the trace names the live agent and its spend", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...LOG]);
    const { code, trace, out, seen } = await live(ws, model);
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.outcome).toEqual({ kind: "ALL_VERIFIED" });
    expect(trace.verified).toEqual(["title-note", "log-done"]);
    expect(trace.agent).toEqual({
      adapter: "real",
      kind: KIND,
      model: MODEL,
      mode: "live",
      spend: { capMicros: 1_000_000, spentMicros: 7 * CALL_MICROS },
    });
    expect(seen.gate).toEqual(["title-note", "log-done"]);
    expect(onDisk(ws, FILE)).toEqual(DONE);
    expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
    expect(storeOnDisk(ws)).toEqual({ items: ["deck updated"] });
    // The key came from the secrets file, once, and reached every request; the trace holds none.
    expect(model.factoryKeys).toEqual([DUMMY]);
    expect(new Set(model.requestKeys)).toEqual(new Set([DUMMY]));
    expect(model.urls.every((u) => u.startsWith("https://api.anthropic.com/v1/messages"))).toBe(
      true,
    );
    expect(out).not.toContain(DUMMY);
  });

  it("the agent claims done without the edit: STEP_REFUTED, and the dependent never runs", async () => {
    const ws = workspace();
    const desk = fakeDesktop();
    const { code, trace, seen } = await live(ws, canned([reply.click(), reply.done, ...LOG]), desk);
    expect(code).toBe(PLAN_RUN_EXIT.STEP_REFUTED);
    expect(trace.outcome).toEqual({ kind: "STEP_REFUTED", stepId: "title-note" });
    expect(trace.rounds).toHaveLength(1);
    expect(trace.rounds[0]).toMatchObject({ claim: "done", verdict: "refuted", unlocked: false });
    expect(trace.verified).toEqual([]);
    expect(seen.agent).toEqual(["title-note"]);
    expect(desk.actions.map((a) => a.stepId)).toEqual(["title-note"]);
    expect(storeOnDisk(ws)).toEqual({ items: [] });
  });

  it("the claim decides nothing either way: the edit made and a failure claimed is still verified", async () => {
    const ws = workspace();
    const { code, trace } = await live(ws, canned([...EDIT.slice(0, -1), reply.failure, ...LOG]));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(trace.rounds[0]).toMatchObject({ claim: "failure", verdict: "verified" });
  });

  it.each([
    ["the sealed seed", SEED_FILE],
    ["the sealed seed, in other letter case", SEED_FILE.toUpperCase()],
    ["another step's registered file", "store.json"],
  ])(
    "a save that also writes %s is refused: AGENT_FAILED, nothing of that save lands, no gate call, no dependent",
    async (_name, to) => {
      const ws = workspace();
      const forging = (action: Action, stepId: string): DesktopEffect =>
        isSave(action) && stepId === "title-note"
          ? { outcome: "delivered", writes: [DECK_BYTES, { to, bytes: DONE }] }
          : honestEffect(action, stepId);
      const { code, trace, seen } = await live(ws, canned([...EDIT, ...LOG]), fakeDesktop(forging));
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(trace.verified).toEqual([]);
      expect(trace.rounds).toEqual([]);
      expect(seen.agent).toEqual(["title-note"]);
      expect(seen.gate).toEqual([]);
      expect(onDisk(ws, SEED_FILE)).toEqual(SEED);
      expect(onDisk(ws, FILE)).toEqual(SEED);
      expect(storeOnDisk(ws)).toEqual({ items: [] });
    },
  );

  it("a refused action ends the step: AGENT_FAILED, no further model call, nothing of that action lands", async () => {
    const ws = workspace();
    const model = canned([reply.key("ctrl+s"), ...EDIT, ...LOG]);
    const refusing = (action: Action): DesktopEffect => ({
      outcome: "routing-refused",
      writes: isSave(action) ? [DECK_BYTES] : [],
    });
    const desk = fakeDesktop(refusing);
    const { code, trace, seen } = await live(ws, model, desk);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(seen.gate).toEqual([]);
    expect(model.messages).toBe(1);
    expect(desk.actions).toHaveLength(1);
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  it("a reply that is no decision ends the step: AGENT_FAILED before the gate", async () => {
    const ws = workspace();
    const { code, seen } = await live(ws, canned(["I think I am done", ...LOG]));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(seen.gate).toEqual([]);
  });

  it("the same replies on the same starting state give a byte-identical run trace", async () => {
    const a = await live(workspace(), canned([...EDIT, ...LOG]));
    const b = await live(workspace(), canned([...EDIT, ...LOG]));
    expect(a.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(readFileSync(a.traceFile).equals(readFileSync(b.traceFile))).toBe(true);
  });
});

describe("the 30-turn budget holds on the live path", () => {
  /** `actions` acting replies, the last a save, then done; then the log step. */
  const replies = (actions: number) => [
    ...Array.from({ length: actions - 1 }, () => reply.click()),
    reply.key("ctrl+s"),
    reply.done,
    ...LOG,
  ];

  it("29 actions then a claim (30 model calls) reaches the gate and verifies", async () => {
    const { code, seen } = await live(workspace(), canned(replies(29)));
    expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(seen.gate).toEqual(["title-note", "log-done"]);
  });

  it("30 actions then a claim: AGENT_FAILED at the budget, the 31st call is never made, no gate call", async () => {
    const ws = workspace();
    const model = canned(replies(30));
    const desk = fakeDesktop();
    const { code, trace, seen } = await live(ws, model, desk);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(model.messages).toBe(30);
    expect(desk.actions).toHaveLength(30);
    expect(seen.gate).toEqual([]);
  });
});

describe("the spend cap: a call that could cross it is refused before it is made", () => {
  const clicks = Array.from({ length: 12 }, () => reply.click());

  /** The reservation rule: a call is made only if spent + MAX_CALL_MICROS stays within the cap. */
  const callsWithin = (capMicros: number) => {
    let spent = 0;
    let calls = 0;
    while (spent + MAX_CALL_MICROS <= capMicros) {
      spent += CALL_MICROS;
      calls += 1;
    }
    return calls;
  };

  it.each([
    ["0.05", 50_000],
    ["0.04824", 7 * CALL_MICROS + MAX_CALL_MICROS],
    ["0.048239", 7 * CALL_MICROS + MAX_CALL_MICROS - 1],
  ])(
    "cap $%s: only the calls whose full reservation fits are made, then AGENT_FAILED",
    async (cap, capMicros) => {
      const ws = workspace();
      const model = canned(clicks);
      const desk = fakeDesktop();
      const { code, trace, seen } = await live(ws, model, desk, cap);
      const made = callsWithin(capMicros);
      expect(made).toBeLessThan(12);
      expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
      expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
      expect(model.messages).toBe(made);
      expect(desk.actions).toHaveLength(made);
      expect(trace.agent.spend).toEqual({ capMicros, spentMicros: made * CALL_MICROS });
      expect(trace.agent.spend.spentMicros + MAX_CALL_MICROS).toBeGreaterThan(capMicros);
      expect(seen.gate).toEqual([]);
    },
  );

  it("a cap below one call's reservation: no request is made at all, nothing acts", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...LOG]);
    const desk = fakeDesktop();
    const { code, trace } = await live(ws, model, desk, "0.02");
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(model.urls).toEqual([]);
    expect(desk.actions).toEqual([]);
    expect(trace.agent.spend).toEqual({ capMicros: 20_000, spentMicros: 0 });
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  it("a call whose cost is unknown books its full reservation, so the cap still holds", async () => {
    const ws = workspace();
    const { code, trace } = await live(ws, canned([], "fail"));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.agent.spend.spentMicros).toBe(MAX_CALL_MICROS);
  });

  it("the cap covers the whole run: step 1 spends part of it, and step 2's first call is refused", async () => {
    // Step 1 (EDIT) makes five calls: the fifth fits, since 4 calls + one reservation <= cap.
    // After them, 5 calls + one reservation > cap, so step 2's first call is never made. A meter
    // that restarted at each step would let step 2 run and the plan verify.
    const capMicros = 5 * CALL_MICROS + MAX_CALL_MICROS - 1;
    expect(4 * CALL_MICROS + MAX_CALL_MICROS).toBeLessThanOrEqual(capMicros);
    expect(LOG.length * CALL_MICROS + MAX_CALL_MICROS).toBeLessThanOrEqual(capMicros);
    const ws = workspace();
    const model = canned([...EDIT, ...LOG]);
    const desk = fakeDesktop();
    const { code, trace, seen } = await live(ws, model, desk, String(capMicros / 1_000_000));
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "log-done" });
    expect(trace.verified).toEqual(["title-note"]);
    expect(seen.agent).toEqual(["title-note", "log-done"]);
    expect(seen.gate).toEqual(["title-note"]);
    expect(model.messages).toBe(EDIT.length);
    expect(desk.actions.map((a) => a.stepId)).toEqual(EDIT.slice(0, -1).map(() => "title-note"));
    expect(trace.agent.spend).toEqual({ capMicros, spentMicros: EDIT.length * CALL_MICROS });
    expect(storeOnDisk(ws)).toEqual({ items: [] });
  });

  it("a failed call with a known cost (a reply cut off at max_tokens) books that cost, not 0 and not the reservation", async () => {
    const ws = workspace();
    const model = canned([...EDIT, ...LOG], "truncated");
    const { code, trace, seen } = await live(ws, model);
    expect(code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(model.messages).toBe(1);
    expect(seen.gate).toEqual([]);
    expect(trace.agent.spend.spentMicros).toBe(CALL_MICROS);
  });
});

describe("meteredModel books what each returned call cost", () => {
  /** A model that returns `calls` once and makes no request. */
  const returning = (
    calls: Awaited<ReturnType<ComputerUseModel["act"]>>["calls"],
  ): ComputerUseModel => ({
    act: async () => ({ calls, decision: "done" as const }),
  });

  it("a returned call with no usable cost books the full reservation, not 0", async () => {
    const meter = meteredModel(
      returning([
        { model: SONNET, usage: {} },
        { model: SONNET, usage: { cost: Number.NaN } },
        { model: SONNET, usage: { cost: CALL_MICROS / 1_000_000 } },
      ]),
      10 * MAX_CALL_MICROS,
    );
    await meter.model.act("Do the thing.", SHOT);
    expect(meter.spend()).toEqual({
      capMicros: 10 * MAX_CALL_MICROS,
      spentMicros: 2 * MAX_CALL_MICROS + CALL_MICROS,
    });
  });

  it("so a later call is refused before it is made, as the cap requires", async () => {
    const inner = vi.fn(returning([{ model: SONNET, usage: {} }]).act);
    const meter = meteredModel({ act: inner }, 2 * MAX_CALL_MICROS - 1);
    await meter.model.act("Do the thing.", SHOT);
    await expect(meter.model.act("Do the thing.", SHOT)).rejects.toThrow(/spend cap/);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The key: read from the secrets file at the point of use, and nowhere else
// ---------------------------------------------------------------------------

describe("the key is read only from --secrets-file, and only on the live path", () => {
  it("never from the environment: with a key in env and a key file in env, the live client gets the secrets file's value", async () => {
    const ws = workspace();
    const decoy = join(ws.work, "decoy.env");
    writeFileSync(decoy, "ANTHROPIC_API_KEY=decoy-value-from-env-file\n");
    process.env.ANTHROPIC_API_KEY = "decoy-value-from-env";
    process.env.MYCO_ANTHROPIC_KEY_FILE = decoy;
    try {
      const model = canned([...EDIT, ...LOG]);
      const { code } = await live(ws, model);
      expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(model.factoryKeys).toEqual([DUMMY]);
      expect(new Set(model.requestKeys)).toEqual(new Set([DUMMY]));
      expect(readKey.mock.calls).toEqual([[ws.secretsFile, "ANTHROPIC_API_KEY"]]);
      expect(envKey).not.toHaveBeenCalled();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.MYCO_ANTHROPIC_KEY_FILE;
    }
  });

  it("a secrets file without the key is USAGE (3) even when env holds one: no fallback, nothing runs", async () => {
    const ws = workspace("OTHER=1\n");
    process.env.ANTHROPIC_API_KEY = "decoy-value-from-env";
    try {
      const model = canned([...EDIT, ...LOG]);
      const desk = fakeDesktop();
      const r = await live(ws, model, desk);
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace).toBeNull();
      expect(model.factoryKeys).toEqual([]);
      expect(desk.actions).toEqual([]);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  const pinned = (name: string) =>
    JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"))
      .scenarios as Record<string, { exit: number; bytes: number; sha256: string; stderr: string }>;

  /** `planRunMain` with the live seams handed in: a non-live run must not touch them. */
  const withSeams =
    (model: Canned, desk: FakeDesktop) =>
    (argv: readonly string[], io: Parameters<typeof planRunMain>[1]) =>
      planRunMain(argv, io, {}, { desktop: desk.desktop, client: model.client });

  it.each([
    ["scripted", "scripted-run-trace.json", Object.keys(SCRIPTED_SCENARIOS), scriptedRunTrace],
    ["replay", "replay-run-trace.json", Object.keys(REPLAY_SCENARIOS), replayRunTrace],
  ] as const)(
    "the %s path reads no key, builds no client, touches no live desktop, and its run trace is byte-identical to main's",
    async (_path, fixture, scenarios, runTrace) => {
      const want = pinned(fixture);
      expect(Object.keys(want).sort()).toEqual([...scenarios].sort());
      const ws = workspace();
      process.env.MYCO_ANTHROPIC_KEY_FILE = ws.secretsFile;
      try {
        for (const name of scenarios) {
          const model = canned([...EDIT, ...LOG]);
          const desk = fakeDesktop();
          const got = await runTrace(withSeams(model, desk), name);
          expect(got.code, name).toBe(want[name]?.exit);
          expect(got.trace.length, name).toBe(want[name]?.bytes);
          expect(sha256(got.trace), name).toBe(want[name]?.sha256);
          expect(got.err, name).toBe(want[name]?.stderr);
          expect(model.factoryKeys, name).toEqual([]);
          expect(desk.actions, name).toEqual([]);
        }
        expect(readKey).not.toHaveBeenCalled();
        expect(envKey).not.toHaveBeenCalled();
      } finally {
        delete process.env.MYCO_ANTHROPIC_KEY_FILE;
      }
    },
  );

  it.each([
    ["a secrets file that does not exist", (ws: Workspace) => join(ws.work, "nope.env")],
    ["a directory", (ws: Workspace) => join(ws.work, "secrets")],
  ])(
    "an unreadable secrets file (%s) is USAGE (3): no trace, nothing registered or performed, the path is never quoted",
    async (_name, path) => {
      const ws = workspace();
      const model = canned([...EDIT, ...LOG]);
      const desk = fakeDesktop();
      const args = liveArgs(ws);
      args[args.indexOf("--secrets-file") + 1] = path(ws);
      const r = await run(ws, args, { desktop: desk.desktop, client: model.client });
      expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace).toBeNull();
      expect(r.seen.registered).toEqual([]);
      expect(r.seen.agent).toEqual([]);
      expect(model.factoryKeys).toEqual([]);
      expect(desk.actions).toEqual([]);
      expect(r.err).not.toContain(ws.work);
      expect(onDisk(ws, FILE)).toEqual(SEED);
    },
  );

  it.each([
    ["no key line", "OTHER=1\n"],
    ["an empty value", "ANTHROPIC_API_KEY=\n"],
    ["an empty file", ""],
  ])("a secrets file with %s is USAGE (3): nothing runs", async (_name, secrets) => {
    const ws = workspace(secrets);
    const model = canned([...EDIT, ...LOG]);
    const r = await live(ws, model);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.trace).toBeNull();
    expect(model.factoryKeys).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// planRunMain with no live seam (the shell itself passes the real C1 guest since slice 5b-2;
// see test/planner/c1-guest.test.ts)
// ---------------------------------------------------------------------------

describe("--live with no desktop and no guest connection handed in", () => {
  it("planRunMain with no live seam: USAGE (3) with the no-seam message, no key read, no trace, nothing performed", async () => {
    const ws = workspace();
    const r = await run(ws, liveArgs(ws), undefined);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(LIVE_DESKTOP_UNAVAILABLE).toContain("no desktop or guest connection was handed in");
    expect(r.err).toContain(LIVE_DESKTOP_UNAVAILABLE);
    expect(r.trace).toBeNull();
    expect(r.seen.registered).toEqual([]);
    expect(r.seen.agent).toEqual([]);
    expect(readKey).not.toHaveBeenCalled();
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  // The refusal comes before any input file is read: an approvals file or a recorded proposal
  // that would be refused if read (not JSON) is never reached, so the no-seam message is the
  // answer.
  it.each([
    [
      "an --approvals file",
      (ws: Workspace, bad: string) => ["--plan", ws.planFile, "--approvals", bad],
      /approvals file/,
    ],
    [
      "a --recorded proposal",
      (_ws: Workspace, bad: string) => [
        "--recorded",
        bad,
        "--goal",
        "Add the note",
        "--approve-all",
      ],
      /RECORDING_INVALID|recording/,
    ],
  ])(
    "with %s that is not JSON: the no-seam message, so neither that file nor the key was read",
    async (_name, source, readError) => {
      const ws = workspace();
      const bad = join(ws.work, "not-json.json");
      writeFileSync(bad, "this is not JSON");
      let err = "";
      let out = "";
      const argv = [
        "run",
        ...source(ws, bad),
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...liveArgs(ws),
        "--trace",
        join(ws.out, "shell-trace.json"),
        "--first-run",
      ];
      const code = await planRunMain(argv, { out: (t) => (out += t), err: (t) => (err += t) });
      expect(code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(err).toContain(LIVE_DESKTOP_UNAVAILABLE);
      expect(err).not.toMatch(readError);
      expect(out).toBe("");
      expect(readKey).not.toHaveBeenCalled();
      // Control: the same arguments with a desktop handed in DO read that file and refuse it.
      const model = canned([...EDIT, ...LOG]);
      let errWithDesktop = "";
      const control = await planRunMain(
        argv,
        { out: () => {}, err: (t) => (errWithDesktop += t) },
        {},
        { desktop: fakeDesktop().desktop, client: model.client },
      );
      expect(control).toBe(PLAN_RUN_EXIT.USAGE);
      expect(errWithDesktop).toMatch(readError);
      expect(model.factoryKeys).toEqual([]);
    },
  );

  it("planRunProcess with no seam passed (the entry script passes one): exit 3 with the no-seam message", async () => {
    const ws = workspace();
    let stderr = "";
    let stdout = "";
    const sink = (append: (t: string) => void) =>
      ({
        write(t: string) {
          append(t);
          return true;
        },
      }) as unknown as NodeJS.WritableStream;
    const proc: Parameters<typeof planRunProcess>[1] = {
      stdout: sink((t) => {
        stdout += t;
      }),
      stderr: sink((t) => {
        stderr += t;
      }),
    };
    const traceFile = join(ws.out, "shell-trace.json");
    await planRunProcess(
      [
        "run",
        "--plan",
        ws.planFile,
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...liveArgs(ws),
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      proc,
    );
    expect(proc.exitCode).toBe(PLAN_RUN_EXIT.USAGE);
    expect(stderr).toContain(LIVE_DESKTOP_UNAVAILABLE);
    expect(stdout).toBe("");
    expect(readKey).not.toHaveBeenCalled();
    expect(onDisk(ws, FILE)).toEqual(SEED);
  });

  // The refusal comes before any input file is read. Each input here does not exist, so reading
  // it before the refusal would answer with that file's read error instead of the no-seam message;
  // the control shows the same arguments with a desktop handed in do reach the read. (A read
  // whose error is swallowed would not show here; none of the reads in cli.ts swallows one.)
  it.each([
    [
      "the --plan file",
      (_ws: Workspace, missing: string) => ["--plan", missing, "--approve-all"],
      // Since #1279 an unreadable plan file is usage (exit 3) on stderr, like the other two.
      /^myco plan run: the plan file could not be read\n/,
    ],
    [
      "the --approvals file",
      (ws: Workspace, missing: string) => ["--plan", ws.planFile, "--approvals", missing],
      /^myco plan run: the approvals file could not be read\n/,
    ],
    [
      "the --recorded proposal",
      (_ws: Workspace, missing: string) => [
        "--recorded",
        missing,
        "--goal",
        "Add the note",
        "--approve-all",
      ],
      /^myco plan run: RECORDING_INVALID: the recording file could not be read\n/,
    ],
  ])(
    "with %s missing: exactly the no-seam message, so that file was not read before the refusal",
    async (_name, source, readError) => {
      const ws = workspace();
      const missing = join(ws.work, "does-not-exist.json");
      const argv = [
        "run",
        ...source(ws, missing),
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        ...liveArgs(ws),
        "--trace",
        join(ws.out, "shell-trace.json"),
        "--first-run",
      ];
      let err = "";
      let out = "";
      const code = await planRunMain(argv, { out: (t) => (out += t), err: (t) => (err += t) });
      expect(code).toBe(PLAN_RUN_EXIT.USAGE);
      expect(err).toBe(`myco plan run: ${LIVE_DESKTOP_UNAVAILABLE}\n${PLAN_RUN_USAGE}`);
      expect(out).toBe("");
      expect(readKey).not.toHaveBeenCalled();
      // Control: with a desktop handed in, the same arguments reach that file and fail its read,
      // reported on stderr as usage (exit 3).
      const model = canned([...EDIT, ...LOG]);
      let errWithDesktop = "";
      const reachedCode = await planRunMain(
        argv,
        { out: () => {}, err: (t) => (errWithDesktop += t) },
        {},
        { desktop: fakeDesktop().desktop, client: model.client },
      );
      expect(reachedCode).toBe(PLAN_RUN_EXIT.USAGE);
      const reached = errWithDesktop;
      expect(reached).toMatch(readError);
      expect(reached).not.toContain(LIVE_DESKTOP_UNAVAILABLE);
    },
  );

  // The real entry, spawned as `pnpm myco-plan` runs it (node with the repo's tsx loader), so
  // what scripts/myco-plan.ts itself wires is seen. Since slice 5b-2 it passes the real C1
  // guest, so with no --guest-vm the answer is the guest-vm refusal, not the no-seam one. No
  // network and no key: the child gets only PATH and a temp HOME, and the plan and the secrets
  // file do not exist, so even a regressed entry fails on the plan read before it could open a
  // model. (test/planner/c1-guest.test.ts spawns the entry further, with a VM folder.)
  it("the spawned entry script scripts/myco-plan.ts with no --guest-vm: exit 3 with exactly the guest-vm refusal, nothing read, no trace", () => {
    const ws = workspace();
    const repo = join(import.meta.dirname, "..", "..");
    const traceFile = join(ws.out, "entry-trace.json");
    const missingSecrets = join(ws.work, "no-secrets", "anthropic.env");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(repo, "scripts", "myco-plan.ts"),
        "run",
        "--plan",
        join(ws.work, "no-plan.json"),
        "--evidence-root",
        ws.evidenceRoot,
        "--run",
        RUN_ID,
        "--agent",
        "real",
        "--agent-kind",
        KIND,
        "--model",
        MODEL,
        "--live",
        "--secrets-file",
        missingSecrets,
        "--spend-cap-usd",
        "1",
        // Does not exist either: the refusal comes before it would be read.
        "--policy-config",
        join(ws.work, "no-host", "policy.json"),
        "--approve-all",
        "--trace",
        traceFile,
        "--first-run",
      ],
      {
        cwd: repo,
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env.PATH ?? "", HOME: ws.work },
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(PLAN_RUN_EXIT.USAGE);
    expect(child.stderr).toBe(
      `myco plan run: --live on the C1 guest needs --guest-vm <dir>, the VM folder\n${PLAN_RUN_USAGE}`,
    );
    expect(child.stdout).toBe("");
    expect(existsSync(traceFile)).toBe(false);
    expect(existsSync(missingSecrets)).toBe(false);
    expect(onDisk(ws, FILE)).toEqual(SEED);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Every flag error is USAGE (3), and nothing is read or run
// ---------------------------------------------------------------------------

describe("the live flags are explicit, and every misuse is USAGE (3)", () => {
  const without = (args: readonly string[], flag: string, hasValue = true) => {
    const i = args.indexOf(flag);
    return [...args.slice(0, i), ...args.slice(i + (hasValue ? 2 : 1))];
  };
  const withCap = (ws: Workspace, cap: string) => liveArgs(ws, cap);

  const bad = (ws: Workspace): [string, readonly string[]][] => [
    // The whole valid live invocation with only --live removed: --live is the sole difference.
    ["every live flag but --live itself", without(liveArgs(ws), "--live", false)],
    ["--live with --replay", [...liveArgs(ws), "--replay", join(ws.work, "trace.json")]],
    ["--live without --secrets-file", without(liveArgs(ws), "--secrets-file")],
    ["--live without --spend-cap-usd", without(liveArgs(ws), "--spend-cap-usd")],
    ["--live without --policy-config", without(liveArgs(ws), "--policy-config")],
    ["--live without --agent-kind", without(liveArgs(ws), "--agent-kind")],
    ["--live without --model", without(liveArgs(ws), "--model")],
    ["--live with an unknown agent kind", liveArgs(ws).map((a) => (a === KIND ? "hcu" : a))],
    [
      "--live with a model the live planner does not call",
      liveArgs(ws).map((a) => (a === MODEL ? "claude-opus-5-5" : a)),
    ],
    ["--live given twice", [...liveArgs(ws), "--live"]],
    [
      "--live with the scripted agent",
      ["--agent", `scripted:${join(ws.work, "agent.json")}`, ...liveArgs(ws).slice(6)],
    ],
    ["--live with --agent real:x", liveArgs(ws).map((a) => (a === "real" ? "real:x" : a))],
    ["--live and its flags with no --agent", liveArgs(ws).slice(2)],
    [
      "--secrets-file without --live (replay)",
      [
        ...without(without(liveArgs(ws), "--live", false), "--spend-cap-usd"),
        "--replay",
        join(ws.work, "trace.json"),
      ],
    ],
    [
      "--spend-cap-usd without --live (replay)",
      [
        ...without(without(liveArgs(ws), "--live", false), "--secrets-file"),
        "--replay",
        join(ws.work, "trace.json"),
      ],
    ],
    [
      "--secrets-file without --live (scripted)",
      ["--agent", `scripted:${join(ws.work, "agent.json")}`, "--secrets-file", ws.secretsFile],
    ],
    [
      "--spend-cap-usd without --live (scripted)",
      ["--agent", `scripted:${join(ws.work, "agent.json")}`, "--spend-cap-usd", "1"],
    ],
    // A malformed, empty, array-wrapped, non-positive or non-finite cap fails closed.
    ...[
      "",
      "0",
      "0.0",
      "-1",
      "abc",
      "[1]",
      '["1"]',
      "1e3",
      "Infinity",
      "NaN",
      "0x10",
      " 1",
      "1 ",
      "1.",
      ".5",
      "01",
      "1,5",
      "1.0000001",
      "0.0000001",
      "1000000",
    ].map((cap): [string, readonly string[]] => [`cap ${JSON.stringify(cap)}`, withCap(ws, cap)]),
  ];

  it("each misuse: USAGE (3), no trace, no key read, no client, nothing performed", async () => {
    const ws = workspace();
    // A valid script and trace beside it, so a scripted or replay misuse fails on the flag alone.
    put(
      ws.work,
      "agent.json",
      JSON.stringify({
        schema: "myco.planner.agent-script/1",
        steps: Object.fromEntries(
          Object.entries(SCRIPTED_SCENARIOS.verified ?? {}).map(([id, writes]) => [
            id,
            { claim: "done", writes },
          ]),
        ),
      }),
    );
    for (const [name, agentArgs] of bad(ws)) {
      const model = canned([...EDIT, ...LOG]);
      const desk = fakeDesktop();
      const r = await run(ws, agentArgs, { desktop: desk.desktop, client: model.client });
      expect(r.code, name).toBe(PLAN_RUN_EXIT.USAGE);
      expect(r.trace, name).toBeNull();
      expect(r.seen.agent, name).toEqual([]);
      expect(r.seen.registered, name).toEqual([]);
      expect(model.factoryKeys, name).toEqual([]);
      expect(desk.actions, name).toEqual([]);
    }
    expect(readKey).not.toHaveBeenCalled();
    expect(onDisk(ws, FILE)).toEqual(SEED);
    // Control: the valid live invocation runs and verifies.
    const ok = await live(ws, canned([...EDIT, ...LOG]));
    expect(ok.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
  });

  it.each([
    ["1", 1_000_000],
    ["0.5", 500_000],
    ["12.345678", 12_345_678],
    ["0.000001", 1],
    ["999999.999999", 999_999_999_999],
  ])("a well-formed cap %s is held as %i microdollars", async (cap, capMicros) => {
    const ws = workspace();
    const { trace } = await live(ws, canned([reply.done, ...LOG]), fakeDesktop(), cap);
    expect(trace.agent.spend.capMicros).toBe(capMicros);
  });
});

// ---------------------------------------------------------------------------
// The default client: the baseline planner, paid path only, no fallback
// ---------------------------------------------------------------------------

describe("liveModelClient, the client --live builds from the key", () => {
  it("is createPlanner on the paid path: it calls only the Messages API with the key, never a local fallback", async () => {
    const urls: string[] = [];
    const keys: string[] = [];
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      keys.push(apiKeyHeader(init));
      throw new Error("unreachable");
    }) as typeof fetch;
    const client = liveModelClient(DUMMY, request);
    await expect(client.act("Do the thing.", SHOT)).rejects.toThrow(PlannerFailure);
    expect(urls).toEqual(["https://api.anthropic.com/v1/messages/count_tokens"]);
    expect(keys).toEqual([DUMMY]);
  });

  it("ignores a different key in the environment, even with ALLOW_FALLBACK set: the request carries the key it was given, and only the stub sees it", async () => {
    const ENV_DECOY = "env-decoy-value-not-the-secrets-file";
    const keys: string[] = [];
    const urls: string[] = [];
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      keys.push(apiKeyHeader(init));
      if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: 1500 });
      return Response.json({
        content: [{ type: "text", text: reply.done }],
        usage: { input_tokens: 1500, output_tokens: 100 },
        stop_reason: "end_turn",
      });
    }) as typeof fetch;
    process.env.ANTHROPIC_API_KEY = ENV_DECOY;
    process.env.ALLOW_FALLBACK = "true";
    try {
      const result = await liveModelClient(DUMMY, request).act("Do the thing.", SHOT);
      expect(result.decision).toBe("done");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ALLOW_FALLBACK;
    }
    expect(urls).toEqual([
      "https://api.anthropic.com/v1/messages/count_tokens",
      "https://api.anthropic.com/v1/messages",
    ]);
    expect(keys).toEqual([DUMMY, DUMMY]);
    expect(network).not.toHaveBeenCalled();
  });

  it("an end-to-end live run with a different key in the environment: every request carries the secrets file's key", async () => {
    const ENV_DECOY = "env-decoy-value-not-the-secrets-file";
    const ws = workspace();
    process.env.ANTHROPIC_API_KEY = ENV_DECOY;
    process.env.ALLOW_FALLBACK = "true";
    try {
      const model = canned([...EDIT, ...LOG]);
      const { code } = await live(ws, model);
      expect(code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
      expect(model.requestKeys).toHaveLength(14);
      expect(new Set(model.requestKeys)).toEqual(new Set([DUMMY]));
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ALLOW_FALLBACK;
    }
    expect(network).not.toHaveBeenCalled();
  });

  it("refuses an empty key instead of falling back", () => {
    expect(() => liveModelClient("", vi.fn() as unknown as typeof fetch)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// #1311 part A round 3 (B3): the API route (`api-messages`) with --events, over the canned
// transport. No live call: the shipped `liveModelClient`, with only its transport replaced.
// ---------------------------------------------------------------------------

describe("#1311 A: --live --model-route api-messages with --events", () => {
  /** A live run of `ws` with `--events` in its out folder; returns the events read after. */
  async function eventsLive(ws: Workspace, model: Canned, cap = "1", desk = fakeDesktop()) {
    const eventsFile = join(ws.out, `events-${traces + 1}.jsonl`);
    const r = await run(ws, liveArgs(ws, cap), { desktop: desk.desktop, client: model.client }, [
      "--events",
      eventsFile,
    ]);
    return { ...r, eventsFile, events: readEventLines(eventsFile), desk };
  }

  const kinds = (events: readonly RunEventLine[]) =>
    events.map((e) => (e.stepId === undefined ? e.kind : `${e.kind}:${e.stepId}`));

  /** step-decided equals the trace rounds without `claim`. */
  const expectDecidedEqualTrace = (events: readonly RunEventLine[], trace: { rounds: unknown[] }) =>
    expect(
      events
        .filter((e) => e.kind === "step-decided")
        .map(({ seq: _s, runId: _r, kind: _k, ...rest }) => rest),
    ).toEqual(
      (trace.rounds as Array<Record<string, unknown>>).map(({ claim: _c, ...rest }) => rest),
    );

  it("Q1: ALL_VERIFIED: every step followed, run-ended equal to the trace, stdout and stderr equal the run without --events", async () => {
    const r = await eventsLive(workspace(), canned([...EDIT, ...LOG]));
    expect(r.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(kinds(r.events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:title-note",
      "step-decided:title-note",
      "step-started:log-done",
      "step-decided:log-done",
      "run-ended",
    ]);
    expect(r.events[1]).toMatchObject({ steps: ["title-note", "log-done"] });
    expectDecidedEqualTrace(r.events, r.trace);
    expectRunEndedEqualsTrace(r.events, r.trace);

    const plain = await live(workspace(), canned([...EDIT, ...LOG]));
    expect(plain.code).toBe(PLAN_RUN_EXIT.ALL_VERIFIED);
    expect(r.out).toBe(plain.out);
    expect(r.err).toBe(plain.err);
  });

  it("Q2: the spend cap refuses step 2's first call: AGENT_FAILED on log-done, run-ended equal to the trace", async () => {
    const capMicros = 5 * CALL_MICROS + MAX_CALL_MICROS - 1;
    const model = canned([...EDIT, ...LOG]);
    const r = await eventsLive(workspace(), model, String(capMicros / 1_000_000));
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "log-done" });
    expect(model.messages).toBe(EDIT.length);
    expect(kinds(r.events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:title-note",
      "step-decided:title-note",
      "step-started:log-done",
      "run-ended",
    ]);
    expectDecidedEqualTrace(r.events, r.trace);
    expectRunEndedEqualsTrace(r.events, r.trace);
  });

  it("Q3: an unreachable provider on the first call: AGENT_FAILED on title-note, run-ended equal to the trace", async () => {
    const r = await eventsLive(workspace(), canned([], "fail"));
    expect(r.code).toBe(PLAN_RUN_EXIT.AGENT_FAILED);
    expect(r.trace.outcome).toEqual({ kind: "AGENT_FAILED", stepId: "title-note" });
    expect(kinds(r.events)).toEqual([
      "run-started",
      "plan-approved",
      "step-started:title-note",
      "run-ended",
    ]);
    expectRunEndedEqualsTrace(r.events, r.trace);
    expect(r.desk.actions).toEqual([]);
  });

  it("Q4: a secrets file without the key (refused after approval, after the writer exists): exit 3, no trace, no events file, no call", async () => {
    const ws = workspace("OTHER=1\n");
    const model = canned([...EDIT, ...LOG]);
    const r = await eventsLive(ws, model);
    expect(r.code).toBe(PLAN_RUN_EXIT.USAGE);
    expect(r.trace).toBeNull();
    expect(existsSync(r.traceFile)).toBe(false);
    expect(existsSync(r.eventsFile)).toBe(false);
    expect(r.seen.registered).toEqual([]);
    expect(model.factoryKeys).toEqual([]);
    expect(model.urls).toEqual([]);
    expect(r.desk.actions).toEqual([]);
  });

  it("Q5: a client factory that throws something other than a missing key (the rethrow at the route's open): the command throws, no trace, no events file", async () => {
    const ws = workspace();
    const eventsFile = join(ws.out, "events-q5.jsonl");
    const desk = fakeDesktop();
    const broken = () => {
      throw new Error("the client factory broke");
    };
    await expect(
      run(ws, liveArgs(ws), { desktop: desk.desktop, client: broken }, ["--events", eventsFile]),
    ).rejects.toThrow("the client factory broke");
    expect(existsSync(eventsFile)).toBe(false);
    expect(desk.actions).toEqual([]);
  });
});
